/**
 * The chat composer (DESIGN §3.6): the queued-messages tray sits on top of a card that holds image
 * attachments, an auto-growing text box with `@file` mentions across the card's full width, and under
 * it a toolbar row: plus menu (files, prompts, Shell and Python mode, dictation) on the left, the mic and the
 * action buttons on the right (stop while omp works; send, or "Send now" plus "Queue message" while omp
 * works). The settings for the chat sit in a quiet row under the card: the folder chip and the
 * permission button on the left, the model and thinking buttons and the context ring on the right
 * (every `composerTools` slot; order below 50 goes left). The action toolbar may wrap; the settings
 * stay on one line, with horizontal scrolling when compact labels cannot fit.
 *
 * Keys: Enter sends, or adds the message (images included) to the end of the queue while omp is busy
 * (`SessionController.busy`); Shift+Enter adds a line, Cmd/Ctrl+Enter sends now (steers the running
 * turn), Esc stops omp when the box is empty. Typing `!` or `$` into an empty box switches to the Shell /
 * Python quick mode, like omp's own editor; Backspace in an empty box leaves it.
 */
import type { ComposerModelItem } from "@shared/contracts/composer";
import type { PromptHistoryItem } from "@shared/ipc";
import type { TspHostSnapshot } from "@shared/tsp-host";
import { type ClipboardEvent, type KeyboardEvent, memo, type ReactNode, useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { shallow } from "zustand/shallow";
import { useApp } from "../../state/app";
import { isApprovalRequest, type SessionController } from "../../state/session";
import { useTspSelection } from "../../state/tsp/useTsp";
import { useVisualSelection } from "../../state/visualSnapshot";
import { Button, cn, toast, Tooltip } from "../../ui";
import { useBranchEntries } from "../branch";
import { formatFileMention } from "../fileMentions";
import { attachFiles, attachPaths } from "./attach";
import { AttachmentTray, EMPTY_ATTACHMENTS } from "./AttachmentChip";
import { composerPlaceholder, handleComposerKeyDown, resolveScheduledState, sameMention, sameSlash, submitComposerMessage } from "./composerActions";
import { ComposerMirror, modelTagAtCaret, useCompactModes, useComposerAssist } from "./ComposerTags";
import { ComposerModeBadge, ComposerPopupMenu, ComposerSettingsFooter, ComposerToolbar } from "./ComposerToolbar";
import { appendWithSpace, composerText, registerComposerEditor, takePendingFocus, useComposerDrafts } from "./drafts";
import { ComposerDropVeil, useDropVeil } from "./DropVeil";
import { fuzzyFiles, mentionAtCaret } from "./fuzzy";
import { type HistoryDraft, promptHistory, PromptHistoryCursor } from "./history";
import { useProjectFiles } from "./MentionPicker";
import { PredictionRecovery } from "./PredictionRecovery";
import { useGhostText } from "./predictions";
import { lazyView, LoadFailedDialog } from "../../registry/lazy";
import type { LibraryTab } from "./PromptLibrary";

const PromptLibrary = lazyView(
	() => import("./PromptLibrary").then((m) => m.PromptLibrary),
	null,
	({ retry, onClose, open }) => <LoadFailedDialog retry={retry} onClose={onClose} open={open} />,
);
import { QueueTray } from "./QueueTray";
import { composerSelection } from "./selection";
import { tspComposerReason } from "./send";
import { type SlashContext, type SlashItem, slashAtCaret, slashOptions, useSlashCommands } from "./SlashMenu";
import { useComposerQuestionDisplay } from "./useComposerQuestionDisplay";
import { boxTextLayout, textLayout, useComposerSizer } from "./useComposerSizer";
import { useKeywordHover } from "./useKeywordHover";

export { AttachmentChip } from "./AttachmentChip";

const selectTspAvailability = (snapshot: TspHostSnapshot | null) => snapshot?.availability;

export const Composer = memo(function Composer({ session }: { session: SessionController }): ReactNode {
	const { t } = useTranslation("composer");
	const tabId = session.tabId;
	const projectPath = session.projectPath;
	const view = useVisualSelection(session.subscribe, session.getSnapshot, composerSelection, shallow);
	const draft = useComposerDrafts(state => composerText(state, tabId));
	const draftRevision = useComposerDrafts(state => state.draftRevisions[tabId] ?? 0);
	const draftEditKey = `${tabId}:${draftRevision}:${draft}`;
	const attachments = useComposerDrafts(state => state.attachments[tabId] ?? EMPTY_ATTACHMENTS);
	const mode = useComposerDrafts(state => state.modes[tabId] ?? null);
	const sendBlocked = useComposerDrafts(state => !!state.sendBlocks[tabId]);
	const entries = useBranchEntries(view.entries, view.displayLeaf, view.history);
	const scheduled = useMemo(
		() =>
			resolveScheduledState({
				readOnly: view.readOnly,
				hostRunning: view.hostRunning,
				followOwnership: view.follow?.ownership,
				scheduledPrompts: view.scheduledPrompts,
				scheduledPromptsTotal: view.scheduledPromptsTotal,
				history: view.history,
			}),
		[view.hostRunning, view.readOnly, view.follow?.ownership, view.scheduledPrompts, view.scheduledPromptsTotal, view.history],
	);
	const sessionId = view.sessionId;
	const [storedHistory, setStoredHistory] = useState<{ sessionId: string; items: PromptHistoryItem[] } | null>(null);
	const historyCursor = useRef(new PromptHistoryCursor());
	const history = useMemo(
		() => promptHistory(entries, view.inputHistory, storedHistory?.sessionId === sessionId ? storedHistory.items : [], mode),
		[entries, view.inputHistory, storedHistory, sessionId, mode],
	);
	useEffect(() => {
		historyCursor.current.reset();
		useComposerDrafts.getState().setPreview(tabId, null);
		if (!sessionId) return;
		let current = true;
		void window.vomp.invoke("sessions:promptHistory", sessionId).then(items => {
			if (current) setStoredHistory({ sessionId, items });
		}).catch(() => { /* The transcript and this window's sends still provide history. */ });
		return () => { current = false; };
	}, [sessionId, tabId]);

	const [root, setRoot] = useState<HTMLDivElement | null>(null);
	const textarea = useRef<HTMLTextAreaElement>(null);
	const mirror = useRef<HTMLDivElement>(null);
	const sizer = useRef<HTMLDivElement>(null);
	useComposerSizer({ textarea, mirror, sizer, draft, mode });

	const [focused, setFocused] = useState(false);
	const [voiceActive, setVoiceActive] = useState(false);
	const [caret, setCaret] = useState(0);
	const caretRef = useRef(caret);
	caretRef.current = caret;
	const updateCaret = useCallback((next: number) => {
		if (caretRef.current === next) return;
		caretRef.current = next;
		setCaret(next);
	}, []);

	const acceptingGhost = useRef(false);
	const [tagClosedAt, setTagClosedAt] = useState<string | null>(null);
	const tagClosed = tagClosedAt === draftEditKey;
	const tagId = useId();
	const tag = focused && !mode && !tagClosed ? modelTagAtCaret(draft, caret) : null;
	const tagKey = tag ? `${draftEditKey}:${tag.start}:${tag.query}` : null;
	const [tagSelection, setTagSelection] = useState<{ key: string; index: number } | null>(null);
	const tagActive = tagKey !== null && tagSelection?.key === tagKey ? tagSelection.index : 0;
	const setTagActive = useCallback((index: number) => {
		if (tagKey === null) return;
		setTagSelection(current => (current?.key === tagKey && current.index === index ? current : { key: tagKey, index }));
	}, [tagKey]);
	const assist = useComposerAssist(view.hostId ?? null, view.generation ?? 0, draft, caret, tag !== null, !mode && !view.readOnly && view.mode === "live");
	const tagOpen = tag !== null && view.hostId !== null && !view.readOnly && view.mode === "live" && (assist.pending || assist.items !== null);
	const { hoverKeyword, keywordTip, clearHoverKeyword, cancelPointerMove, onPointerMove } = useKeywordHover({
		draftEditKey,
		keywords: assist.keywords,
		mirrorRef: mirror,
	});

	useEffect(() => {
		const unsubscribe = useComposerDrafts.subscribe((state, previous) => {
			if (state.draftRevisions[tabId] !== previous.draftRevisions[tabId] || composerText(state, tabId) !== composerText(previous, tabId)) {
				cancelPointerMove();
			}
			if (state.previews[tabId] === undefined && previous.previews[tabId] !== undefined) historyCursor.current.reset();
			else historyCursor.current.sync(composerText(state, tabId), state.modes[tabId] ?? null);
		});
		return () => {
			unsubscribe();
			useComposerDrafts.getState().setPreview(tabId, null);
		};
	}, [tabId, cancelPointerMove]);

	const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
	const [mentionSelection, setMentionSelection] = useState<{ key: string; index: number } | null>(null);
	const mentionRef = useRef(mention);
	mentionRef.current = mention;
	const updateMention = useCallback((next: { start: number; query: string } | null) => {
		const prev = mentionRef.current;
		if (sameMention(prev, next)) return;
		mentionRef.current = next;
		setMention(next);
		if (prev !== null) setMentionSelection(null);
	}, []);
	const mentionKey = mention ? `${draftEditKey}:${mention.start}:${mention.query}` : null;
	const activeMatch = mentionKey !== null && mentionSelection?.key === mentionKey ? mentionSelection.index : 0;
	const setActiveMatch = useCallback((index: number) => {
		if (mentionKey === null) return;
		setMentionSelection(current => (current?.key === mentionKey && current.index === index ? current : { key: mentionKey, index }));
	}, [mentionKey]);

	const [library, setLibrary] = useState<LibraryTab | null>(null);
	const [libraryMounted, setLibraryMounted] = useState(false);
	useEffect(() => {
		if (library !== null) setLibraryMounted(true);
	}, [library]);
	const pickerId = useId();
	const [slash, setSlash] = useState<SlashContext | null>(null);
	const [slashSelection, setSlashSelection] = useState<{ key: string; index: number; moved: boolean } | null>(null);
	const slashRef = useRef(slash);
	slashRef.current = slash;
	const updateSlash = useCallback((next: SlashContext | null) => {
		const prev = slashRef.current;
		if (sameSlash(prev, next)) return;
		slashRef.current = next;
		setSlash(next);
		if (prev !== null) setSlashSelection(null);
	}, []);
	const slashKey = slash
		? slash.kind === "name" ? `${draftEditKey}:n:${slash.from}:${slash.to}:${slash.query}` : `${draftEditKey}:a:${slash.from}:${slash.to}:${slash.name}:${slash.token}`
		: null;
	const slashActive = slashKey !== null && slashSelection?.key === slashKey ? slashSelection.index : 0;
	// Whether the arrows moved the slash selection since the menu last changed (see Enter in composerActions).
	const slashMoved = slashKey !== null && slashSelection?.key === slashKey ? slashSelection.moved : false;
	const setSlashActive = useCallback((index: number, moved?: boolean) => {
		if (slashKey === null) return;
		setSlashSelection(current => {
			const nextMoved = moved ?? (current?.key === slashKey ? current.moved : false);
			if (current?.key === slashKey && current.index === index && current.moved === nextMoved) return current;
			return { key: slashKey, index, moved: nextMoved };
		});
	}, [slashKey]);
	// Esc closes the slash menu until the text changes again (DESIGN §3.6), by typing or otherwise.
	const [slashClosedAt, setSlashClosedAt] = useState<string | null>(null);
	const slashClosed = slashClosedAt === draftEditKey;
	const slashId = useId();

	const readOnly = view.readOnly;
	const working = view.working;
	const askWaiting = view.askWaiting;
	const queueing = working && !view.questionPending;
	const drawerOpen = useApp(state => !!state.btwDrawers[tabId]);
	const fallbackTspAvailability = useTspSelection(
		view.hostId && view.tspAvailability === undefined ? view.hostId : null,
		selectTspAvailability,
	);
	const tspAvailability = view.tspAvailability ?? fallbackTspAvailability;
	const btwReasonBlocked = tspAvailability?.reasonCode === "btw";
	const tspReason = drawerOpen || btwReasonBlocked
		? t("panes:btw.composerBlocked")
		: tspComposerReason({ hostId: view.hostId, tspAvailability }, t("question.answerBeforeSending"), askWaiting ? view.uiRequest?.reqId : undefined);
	const btwDraft = !mode && session.btwLine(draft, attachments) !== null;
	const voiceOn = useApp(state => state.prefs?.voiceInput ?? false);
	const mentionOpen = mention !== null;
	const files = useProjectFiles(projectPath, mentionOpen, mention?.query ?? "", 40);
	const deferredMentionQuery = useDeferredValue(mention?.query ?? "");
	const deferredFiles = useDeferredValue(files);
	const matches = useMemo(
		() => (mentionOpen && deferredFiles ? fuzzyFiles(deferredFiles, deferredMentionQuery, 40) : null),
		[mentionOpen, deferredFiles, deferredMentionQuery],
	);
	const slashList = useSlashCommands(projectPath, slash !== null && !mode);
	const compactActive = slash?.kind === "args" && slash.name === "compact" && !mode && !mention && !slashClosed && !view.readOnly && view.mode === "live";
	const compactLookup = useCompactModes(
		view.hostId ?? null,
		view.generation ?? 0,
		view.sessionId ?? "",
		view.provider ?? "",
		compactActive ? slash.token : "",
		compactActive,
	);
	const slashMenu = useMemo(() => (slash && slashList ? slashOptions(slashList, slash, compactLookup.items) : null), [slash, slashList, compactLookup.items]);
	// The command name always shows the menu (loading, matches or "no match"); after the name it shows
	// only when there are subcommands to offer, or the argument hint before anything is typed.
	const slashOpen =
		slash !== null &&
		!mode &&
		!mention &&
		!slashClosed &&
		(slash.kind === "name" || (slashMenu !== null && (slashMenu.items.length > 0 || (slash.token === "" && slashMenu.command?.hint != null))));
	const ghost = useGhostText({
		folder: projectPath, tabId, hostId: view.hostId ?? null, generation: view.generation ?? 0, draft, caret,
		composer: view.tspComposer,
		enabled: focused && !readOnly && !mode && !mention && !tagOpen && !slashOpen && !view.uiRequest,
		idle: view.mode === "live" && !working,
	});

	const setDraft = useCallback((text: string) => {
		cancelPointerMove();
		historyCursor.current.reset();
		useComposerDrafts.getState().setDraft(tabId, text);
	}, [tabId, cancelPointerMove]);

	const refreshMention = useCallback((text: string, nextCaret: number) => {
		updateMention(mentionAtCaret(text, nextCaret));
		updateSlash(slashAtCaret(text, nextCaret));
	}, [updateMention, updateSlash]);

	/** Replace `[from, to)` of the draft and place the caret after the inserted text. */
	const replaceRange = useCallback((from: number, to: number, text: string) => {
		const current = composerText(useComposerDrafts.getState(), tabId);
		const next = current.slice(0, from) + text + current.slice(to);
		setDraft(next);
		const nextCaret = from + text.length;
		updateCaret(nextCaret);
		requestAnimationFrame(() => {
			const el = textarea.current;
			if (!el) return;
			el.focus();
			el.setSelectionRange(nextCaret, nextCaret);
			refreshMention(next, nextCaret);
		});
	}, [tabId, setDraft, updateCaret, refreshMention]);

	// Register with the DOM commit so layout navigation cannot focus an exiting copy of this composer.
	useLayoutEffect(
		() =>
			registerComposerEditor(tabId, {
				insertAtCaret(text) {
					const el = textarea.current;
					const current = composerText(useComposerDrafts.getState(), tabId);
					const start = el ? el.selectionStart : current.length;
					const end = el ? el.selectionEnd : current.length;
					replaceRange(0, end, appendWithSpace(current.slice(0, start), text));
				},
				focus() {
					const el = textarea.current;
					if (el?.disabled) el.closest("section")?.querySelector<HTMLButtonElement>("[data-chat-header-menu]")?.focus();
					else el?.focus();
				},
			}),
		[tabId, replaceRange],
	);

	useEffect(() => {
		if (takePendingFocus(tabId)) textarea.current?.focus();
	}, [tabId]);

	const dropColumn = useDropVeil(root, dropped => {
		if (readOnly) return;
		void attachFiles(tabId, projectPath, dropped).catch((error: unknown) =>
			toast({ tone: "err", message: t("attach.failed"), description: String(error) }),
		);
	});

	const submitImpl = (now: boolean) => submitComposerMessage({
		now, readOnly, tspReason, sendBlocked, view, session, t, draft, mode, attachments, historyCursor, tabId, updateMention, updateSlash, setTagClosedAt,
	});
	const submitRef = useRef(submitImpl);
	submitRef.current = submitImpl;
	const submit = useCallback((now: boolean) => submitRef.current(now), []);
	const pickMention = (path: string) => {
		if (!mention) return;
		const el = textarea.current;
		const nextCaret = el ? el.selectionStart : mention.start + mention.query.length + 1;
		updateMention(null);
		const isDirectory = /[\\/]$/.test(path);
		const isQuotedPrefix = /["']/.test(draft[mention.start + 1] ?? "");
		replaceRange(mention.start, nextCaret, formatFileMention(path, { isDirectory, isQuotedPrefix }) + (isDirectory ? "" : " "));
	};
	const pickTag = (item: ComposerModelItem) => {
		if (tag) replaceRange(tag.start, caret, `^${item.value} `);
	};
	const pickSlash = (item: SlashItem) => {
		if (slash) replaceRange(slash.from, slash.to, item.insert);
	};
	const recall = (next: HistoryDraft) => {
		useComposerDrafts.getState().setPreview(tabId, historyCursor.current.browsing ? next.text : null);
		updateMention(null);
		updateSlash(null);
		requestAnimationFrame(() => textarea.current?.setSelectionRange(next.start, next.end));
	};
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => handleComposerKeyDown({
		event, readOnly, tabId, tagOpen, assist, tagActive, setTagActive, pickTag, mention, files, deferredMentionQuery,
		deferredFiles, matches, activeMatch, setActiveMatch, pickMention, slashOpen, slashMenu, slashActive, setSlashActive,
		slash, slashMoved, pickSlash, ghostSuffix: ghost.suffix, acceptGhost: ghost.accept, acceptingGhost, draft, mode,
		view, session, setDraft, updateCaret, textarea, t, mirror, historyCursor, history, recall, draftEditKey,
		setTagClosedAt, keywordTip, clearHoverKeyword, updateMention, compactLookupPending: compactLookup.pending,
		setSlashClosedAt, setSlashSelection, working, submit,
	});

	const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
		const pasted = [...event.clipboardData.files];
		if (pasted.length === 0) return;
		event.preventDefault();
		void attachFiles(tabId, projectPath, pasted).then(count => {
			if (count === 0) toast({ tone: "warn", message: t("attach.unsupported") });
		}).catch((error: unknown) => toast({ tone: "err", message: t("attach.failed"), description: String(error) }));
	};
	const pickFilesImpl = async () => {
		const paths = await window.vomp.invoke("composer:pickFiles", projectPath);
		if (paths.length > 0) attachPaths(tabId, projectPath, paths);
		textarea.current?.focus();
	};
	const pickFilesRef = useRef(pickFilesImpl);
	pickFilesRef.current = pickFilesImpl;
	const onPickFiles = useCallback(() => {
		void pickFilesRef.current();
	}, []);
	const startMentionImpl = () => {
		const el = textarea.current;
		const current = composerText(useComposerDrafts.getState(), tabId);
		const start = el ? el.selectionStart : current.length;
		const end = el ? el.selectionEnd : current.length;
		replaceRange(start, end, start > 0 && !/\s/.test(current[start - 1] ?? "") ? " @" : "@");
	};
	const startMentionRef = useRef(startMentionImpl);
	startMentionRef.current = startMentionImpl;
	const startMention = useCallback(() => {
		startMentionRef.current();
	}, []);

	const placeholder = composerPlaceholder({ follow: view.follow, readOnly, mode, queueing, t });
	const hasMessage = draft.trim().length > 0 || attachments.length > 0;
	const canSend = !readOnly && !tspReason && !sendBlocked && hasMessage;
	const { formPresented, displayScope, questionId, formQuestionBlocked, sendReady } = useComposerQuestionDisplay({ view, readOnly, drawerOpen, tspReason });
	const visualCanSend = !readOnly && !sendBlocked && sendReady && hasMessage;
	const actionSet = `${queueing}:${visualCanSend}`;
	const ringState = readOnly || drawerOpen || btwReasonBlocked
		? "resting"
		: voiceActive
			? "voice"
			: working
				? "thinking"
				: focused
					? "focused"
					: "resting";

	return (
		<div ref={setRoot} className="@container/composer relative mx-auto w-full max-w-(--chat-max)">
			<ComposerDropVeil column={dropColumn} />
			<PredictionRecovery session={session} readOnly={readOnly} />
			{view.tspEditorRestore && (
				<div role="status" className="flex items-center gap-2 text-sm text-fg-muted">
					<p className="flex-1">{view.tspEditorRestore.error ?? t("editorRestore.saved")}</p>
					<Button size="sm" variant="secondary" disabled={readOnly} onClick={() => void session.retryEditorRestore().catch((error: unknown) => toast({ tone: "err", message: String(error) }))}>
						{t("editorRestore.retry")}
					</Button>
				</div>
			)}
			<QueueTray
				session={session} queue={view.queue} sendingNow={view.sendingNow} scheduled={scheduled.prompts} scheduledTotal={scheduled.total}
				readOnly={readOnly} questionId={questionId} formQuestion={displayScope !== null} askWaiting={view.questionPending || formPresented}
				sendBlocked={Boolean(tspReason)}
				scheduleCancelBlocked={
					drawerOpen
					|| btwReasonBlocked
					|| view.tspComposer?.blockedBy === "approval"
					|| view.tspComposer?.blockedBy === "panel"
					|| (view.uiRequest !== null && isApprovalRequest(view.uiRequest))
					|| tspAvailability?.reasonCode === "matched-question"
					|| tspAvailability?.reasonCode === "ask-editor"
				}
				strandedImages={view.strandedImages}
			/>
			<div
				data-state={ringState}
				className="vo-composer-ring"
			>
				<div className={cn("vo-composer-inner relative", readOnly && "bg-inset")}>
					<AttachmentTray tabId={tabId} attachments={attachments} />
					{/* Two interior layers: full-width editor on top, single-row toolbar underneath. */}
					<div className="relative flex flex-col gap-2 p-2">
						<ComposerPopupMenu
							tagOpen={tagOpen} tagId={tagId} tagItems={assist.items} tagActive={tagActive} onTagActive={setTagActive} onPickTag={pickTag}
							mention={mention !== null} pickerId={pickerId} matches={matches} activeMatch={activeMatch} onActiveMatch={setActiveMatch} onPickMention={pickMention}
							slashOpen={slashOpen} slashId={slashId} slashMenu={slashMenu} slashActive={slashActive} onSlashActive={index => setSlashActive(index)} onPickSlash={pickSlash}
						/>
						<div className="flex min-w-0 items-start gap-2 px-1 pt-1">
							<ComposerModeBadge mode={mode} tabId={tabId} textarea={textarea} />
							<div className="relative grid min-w-0 flex-1">
								<div aria-hidden className="pointer-events-none invisible absolute inset-x-0 top-0 h-0 overflow-hidden">
									<div ref={sizer} data-composer-sizer className={cn(boxTextLayout, "h-auto overflow-y-auto", mode && "font-mono text-code")}>
										{draft ? (draft.endsWith("\n") ? `${draft}\u200b` : draft) : "\u200b"}
									</div>
								</div>
								<div ref={mirror} aria-hidden className={cn(textLayout, "pointer-events-none overflow-hidden text-fg", mode && "font-mono text-code")}>
									<ComposerMirror text={draft} keywords={assist.keywords} />
									{/* A trailing break opportunity lets only the ghost suffix wrap, keeping the draft's line breaks. */}
									{ghost.suffix && <><wbr /><span className="text-fg-faint" data-composer-ghost>{ghost.suffix}</span></>}
								</div>
								<Tooltip content={hoverKeyword?.description ?? ""} open={keywordTip}>
									<textarea
										ref={textarea} value={draft} disabled={readOnly} rows={1} spellCheck={!mode}
										placeholder={ghost.suffix ? "" : placeholder} aria-label={t("label")} role="combobox"
										aria-expanded={tagOpen || mention !== null || slashOpen}
										aria-controls={tagOpen ? tagId : mention ? pickerId : slashOpen ? slashId : undefined}
										aria-autocomplete={ghost.suffix ? "both" : "list"}
										aria-description={assist.keywords.find(keyword => caret >= keyword.start && caret <= keyword.end)?.description ?? (ghost.suffix ? t("prediction.available", { text: ghost.suffix }) : undefined)}
										aria-activedescendant={
											tagOpen && assist.items?.length ? `${tagId}-${tagActive}`
												: mention && matches?.length ? `${pickerId}-${Math.min(activeMatch, matches.length - 1)}`
													: slashOpen && slashMenu?.items.length ? `${slashId}-${slashActive}` : undefined
										}
										onChange={event => {
											setDraft(event.target.value);
											updateCaret(event.target.selectionStart === event.target.selectionEnd ? event.target.selectionStart : -1);
											refreshMention(event.target.value, event.target.selectionStart);
										}}
										onSelect={event => {
											updateCaret(event.currentTarget.selectionStart === event.currentTarget.selectionEnd ? event.currentTarget.selectionStart : -1);
											if (!historyCursor.current.browsing) refreshMention(event.currentTarget.value, event.currentTarget.selectionStart);
										}}
										onFocus={event => {
											setFocused(true);
											updateCaret(event.currentTarget.selectionStart === event.currentTarget.selectionEnd ? event.currentTarget.selectionStart : -1);
										}}
										onBlur={() => { setFocused(false); updateMention(null); updateSlash(null); clearHoverKeyword(); }}
										onPointerMove={onPointerMove}
										onPointerLeave={clearHoverKeyword}
										onScroll={event => {
											clearHoverKeyword();
											if (mirror.current) mirror.current.scrollTop = event.currentTarget.scrollTop;
										}}
										onKeyDown={onKeyDown}
										onPaste={onPaste}
										className={cn(
											textLayout,
											"resize-none overflow-y-auto bg-transparent text-transparent caret-fg outline-none placeholder:text-fg-faint selection:bg-accent/25 disabled:cursor-not-allowed",
											mode && "font-mono text-code",
										)}
									/>
								</Tooltip>
							</div>
						</div>
						<ComposerToolbar
							session={session} tabId={tabId} readOnly={readOnly} mode={mode} voiceOn={voiceOn}
							working={working} questionPending={view.questionPending} awaitingAsyncWork={view.awaitingAsyncWork}
							queueing={queueing} canSend={canSend} visualCanSend={visualCanSend} actionSet={actionSet}
							tspReason={tspReason} textarea={textarea}
							onPickFiles={onPickFiles} onStartMention={startMention} onOpenLibrary={setLibrary} onVoiceActiveChange={setVoiceActive} onSubmit={submit}
						/>
					</div>
				</div>
			</div>
			<ComposerSettingsFooter tspReason={tspReason} formQuestionBlocked={formQuestionBlocked} btwReasonBlocked={btwReasonBlocked} btwDraft={btwDraft} />
			{(library !== null || libraryMounted) && (
				<PromptLibrary
					open={library !== null} tab={library ?? "saved"} projectPath={projectPath} draft={draft} onTabChange={setLibrary}
					onClose={() => { setLibrary(null); requestAnimationFrame(() => textarea.current?.focus()); }}
					onPick={(text, replace) => {
						if (replace) replaceRange(0, draft.length, text);
						else useComposerDrafts.getState().insert(tabId, text);
					}}
				/>
			)}
		</div>
	);
});
