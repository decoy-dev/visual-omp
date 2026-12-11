/**
 * The chat composer (DESIGN §3.6): the queued-messages tray sits on top of a card that holds image
 * attachments, an auto-growing text box with `@file` mentions across the card's full width, and under
 * it a toolbar row: ＋ (files, prompts, Shell and Python mode, dictation) on the left, the mic and the
 * action buttons on the right (stop while omp works; send, or "Send now" plus "Queue message" while omp
 * works). The settings for the chat sit in a quiet row under the card: the folder chip and the
 * permission button on the left, the model and thinking buttons and the context ring on the right
 * (every `composerTools` slot; order below 50 goes left). The action toolbar may wrap; the settings
 * stay on one line, with horizontal scrolling when compact labels cannot fit.
 *
 * Keys: Enter sends, or adds the message (images included) to the end of the queue while omp is busy
 * (`SessionController.busy`); Shift+Enter adds a line, ⌘/Ctrl+Enter sends now (steers the running
 * turn), Esc stops omp when the box is empty. Typing `!` or `$` into an empty box switches to the Shell /
 * Python quick mode, like omp's own editor; Backspace in an empty box leaves it.
 */
import { ArrowUp, At, BookBookmark, Command, GraduationCap, ImageSquare, Microphone, PaperPlaneRight, Paperclip, Plus, Square, X } from "@phosphor-icons/react";
import type { PromptHistoryItem } from "@shared/ipc";
import type { ComposerKeyword, ComposerModelItem } from "@shared/contracts/composer";
import { AnimatePresence, motion } from "motion/react";
import {
	type ClipboardEvent,
	type KeyboardEvent,
	type ReactNode,
	type Ref,
	memo,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { routeSlash } from "../../features/session-tools/slash";
import { sendSlashCommand } from "../../features/session-tools/typed";
import { errorText } from "@shared/errors";
import { isResumeDeclined } from "../../registry/guards";
import { chatSlots } from "../../registry/slots";
import { pendingAsk, type SessionController } from "../../state/session";
import { EMPTY_SCHEDULED_PROMPTS, EMPTY_SCHEDULED_STATE, parseScheduledPrompts } from "../../state/scheduledPrompts";
import { useApp } from "../../state/app";
import { useVisualSelection } from "../../state/visualSnapshot";
import { shallow } from "zustand/shallow";
import { composerSelection } from "./selection";
import {
	cn,
	duration,
	ease,
	Expand,
	IconButton,
	Button,
	Kbd,
	Menu,
	MenuCheckboxItem,
	MenuContent,
	MenuItem,
	MenuSeparator,
	MenuTrigger,
	spring,
	toast,
	Tooltip,
	useMotionReduced,
} from "../../ui";
import { attachFiles, attachPaths, useThumbnail } from "./attach";
import { useBranchEntries } from "../branch";
import { type HistoryDraft, historyOnVisualBoundary, promptHistory, PromptHistoryCursor } from "./history";
import { type Attachment, appendWithSpace, composerText, notifyComposerAction, registerComposerEditor, takePendingFocus, useComposerDrafts } from "./drafts";
import { fuzzyFiles, mentionAtCaret } from "./fuzzy";
import { formatFileMention } from "../fileMentions";
import { usePresentedForm } from "../transcript/formPresentation";
import { ComposerMirror, keywordAtPoint, modelTagAtCaret, ModelTagMenu, useCompactModes, useComposerAssist } from "./ComposerTags";
import { MentionPicker, useProjectFiles } from "./MentionPicker";
import { type LibraryTab, PromptLibrary } from "./PromptLibrary";
import { applyMode, deliver, tspComposerReason } from "./send";
import { QueueTray } from "./QueueTray";
import { type SlashContext, type SlashItem, SlashMenu, slashAtCaret, slashOptions, useSlashCommands } from "./SlashMenu";
import { QUICK_MODES } from "./tools";
import { useVoiceRequests, VoiceTool } from "./VoiceTool";
import { ghostSourceUnchanged, useGhostText } from "./predictions";
import { acknowledgePrediction, PredictionRecovery, usePredictionCaptures } from "./PredictionRecovery";

const MIN_HEIGHT = 24;
const MAX_HEIGHT = 200;
const EMPTY: readonly Attachment[] = [];
const IS_MAC = window.vomp.platform === "darwin";

/**
 * Motion for the action buttons as they appear and leave. Their layout animates only when the set of
 * buttons changes (`layoutDependency` = `actionSet`): a resize of the composer, such as the side panel
 * opening, must move them instantly instead of sliding them across the window.
 */
const actionMotion = {
	layout: "position",
	initial: { opacity: 0, scale: 0.9 },
	animate: { opacity: 1, scale: 1 },
	exit: { opacity: 0, scale: 0.9, transition: { duration: duration.fast, ease: "easeIn" } },
	transition: spring.snappy,
	className: "inline-flex",
} as const;

/** Textarea and its highlight mirror must lay text out identically. */
const textLayout =
	"col-start-1 row-start-1 w-full whitespace-pre-wrap break-words px-0 py-0.5 text-base leading-(--text-base--line-height) [scrollbar-gutter:stable] [overflow-wrap:anywhere]";


/** An image waiting to go with the message. Sits directly under a popLayout AnimatePresence, which measures a leaving chip through this ref. */
export function AttachmentChip({ item, onRemove, layoutKey, ref }: { item: Attachment; onRemove(): void; layoutKey?: string; ref?: Ref<HTMLLIElement> }) {
	const { t } = useTranslation("composer");
	const reduced = useMotionReduced();
	const thumb = useThumbnail(item.path);
	return (
		<motion.li
			ref={ref}
			layout={reduced ? false : "position"}
			layoutDependency={layoutKey}
			initial={{ opacity: 0, scale: 0.92 }}
			animate={{ opacity: 1, scale: 1 }}
			exit={{ opacity: 0, scale: 0.92, transition: { duration: duration.fast, ease: "easeIn" } }}
			transition={{ layout: spring.gentle, scale: spring.snappy, opacity: { duration: duration.base, ease: ease.outQuart } }}
			className="group relative flex h-10 max-w-56 items-center gap-2 rounded-md border border-border bg-inset py-1 pr-1 pl-1"
		>
			{thumb ? (
				<img src={thumb} alt="" className="size-8 shrink-0 rounded-sm object-cover" />
			) : (
				<span className="inline-flex size-8 shrink-0 items-center justify-center rounded-sm bg-hover text-fg-faint">
					<ImageSquare className="size-4" aria-hidden />
				</span>
			)}
			<span className="min-w-0 truncate text-sm text-fg" title={item.path}>
				{item.name}
			</span>
			<IconButton size="sm" label={t("attach.remove", { name: item.name })} icon={<X />} onClick={onRemove} />
		</motion.li>
	);
}

/** Full-column drop target (DESIGN §3.6), attached to the chat column around the composer. */
function useDropVeil(root: HTMLElement | null, onFiles: (files: File[]) => void): HTMLElement | null {
	const [column, setColumn] = useState<HTMLElement | null>(null);
	const [active, setActive] = useState(false);
	const onFilesRef = useRef(onFiles);
	onFilesRef.current = onFiles;
	useEffect(() => {
		const target = root?.closest<HTMLElement>("[data-chat-column]") ?? root?.parentElement ?? null;
		if (!target) return;
		let depth = 0;
		const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files") ?? false;
		const enter = (event: DragEvent) => {
			if (!hasFiles(event)) return;
			event.preventDefault();
			depth++;
			setActive(true);
		};
		const over = (event: DragEvent) => {
			if (!hasFiles(event) || !event.dataTransfer) return;
			event.preventDefault();
			event.dataTransfer.dropEffect = "copy";
		};
		const leave = (event: DragEvent) => {
			if (!hasFiles(event)) return;
			depth = Math.max(0, depth - 1);
			if (depth === 0) setActive(false);
		};
		const drop = (event: DragEvent) => {
			if (!hasFiles(event) || !event.dataTransfer) return;
			event.preventDefault();
			depth = 0;
			setActive(false);
			onFilesRef.current([...event.dataTransfer.files]);
		};
		target.addEventListener("dragenter", enter);
		target.addEventListener("dragover", over);
		target.addEventListener("dragleave", leave);
		target.addEventListener("drop", drop);
		setColumn(target);
		return () => {
			target.removeEventListener("dragenter", enter);
			target.removeEventListener("dragover", over);
			target.removeEventListener("dragleave", leave);
			target.removeEventListener("drop", drop);
		};
	}, [root]);
	return active ? column : null;
}

export const Composer = memo(function Composer({ session }: { session: SessionController }): ReactNode {
	const { t } = useTranslation("composer");
	const tabId = session.tabId;
	const projectPath = session.projectPath;
	const view = useVisualSelection(session.subscribe, session.getSnapshot, composerSelection, shallow);
	const draft = useComposerDrafts(state => composerText(state, tabId));
	const attachments = useComposerDrafts(state => state.attachments[tabId] ?? EMPTY);
	const mode = useComposerDrafts(state => state.modes[tabId] ?? null);
	const sendBlocked = useComposerDrafts(state => !!state.sendBlocks[tabId]);
	const entries = useBranchEntries(view.entries, view.displayLeaf, view.history);
	const scheduled = useMemo(() => {
		if (view.readOnly) {
			if (view.follow?.ownership !== "elsewhere") return EMPTY_SCHEDULED_STATE;
			const prompts = parseScheduledPrompts(view.history?.all);
			return prompts.length > 0 ? { prompts, total: prompts.length, omitted: 0 } : EMPTY_SCHEDULED_STATE;
		}
		if (!view.hostRunning) return EMPTY_SCHEDULED_STATE;
		if (view.scheduledPrompts !== undefined) {
			const prompts = view.scheduledPrompts.length > 0 ? view.scheduledPrompts : EMPTY_SCHEDULED_PROMPTS;
			const total = Math.max(prompts.length, view.scheduledPromptsTotal ?? prompts.length);
			return total > 0 ? { prompts, total, omitted: Math.max(0, total - prompts.length) } : EMPTY_SCHEDULED_STATE;
		}
		const prompts = parseScheduledPrompts(view.history?.all);
		return prompts.length > 0 ? { prompts, total: prompts.length, omitted: 0 } : EMPTY_SCHEDULED_STATE;
	}, [view.hostRunning, view.readOnly, view.follow?.ownership, view.scheduledPrompts, view.scheduledPromptsTotal, view.history]);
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
	useEffect(() => {
		const unsubscribe = useComposerDrafts.subscribe((state, previous) => {
			if (state.previews[tabId] === undefined && previous.previews[tabId] !== undefined) historyCursor.current.reset();
			else historyCursor.current.sync(composerText(state, tabId), state.modes[tabId] ?? null);
		});
		return () => {
			unsubscribe();
			useComposerDrafts.getState().setPreview(tabId, null);
		};
	}, [tabId]);
	const tools = chatSlots.use().filter(slot => slot.placement === "composerTools");
	// The chip row stays open while the last chips leave, then collapses (see AnimatePresence onExitComplete below).
	const [chipsHeld, setChipsHeld] = useState(attachments.length > 0);
	if (attachments.length > 0 && !chipsHeld) setChipsHeld(true);

	const [root, setRoot] = useState<HTMLDivElement | null>(null);
	const textarea = useRef<HTMLTextAreaElement>(null);
	const mirror = useRef<HTMLDivElement>(null);
	const [focused, setFocused] = useState(false);
	const [caret, setCaret] = useState(0);
	const acceptingGhost = useRef(false);
	const [tagClosed, setTagClosed] = useState(false);
	const [tagActive, setTagActive] = useState(0);
	const tagId = useId();
	const tag = focused && !mode && !tagClosed ? modelTagAtCaret(draft, caret) : null;
	const assist = useComposerAssist(view.hostId ?? null, view.generation ?? 0, draft, caret, tag !== null, !mode && !view.readOnly && view.mode === "live");
	const tagOpen = tag !== null && view.hostId !== null && !view.readOnly && view.mode === "live" && (assist.pending || assist.items !== null);
	const [hoverKeyword, setHoverKeyword] = useState<ComposerKeyword | null>(null);
	const [keywordTip, setKeywordTip] = useState(false);
	useEffect(() => {
		setKeywordTip(false);
		if (!hoverKeyword) return;
		const timer = setTimeout(() => setKeywordTip(true), 400);
		return () => clearTimeout(timer);
	}, [hoverKeyword]);
	useEffect(() => { setHoverKeyword(null); }, [draft]);
	useEffect(() => { setTagActive(0); }, [tag?.start, tag?.query]);
	const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
	const [activeMatch, setActiveMatch] = useState(0);
	const [library, setLibrary] = useState<LibraryTab | null>(null);
	const pickerId = useId();
	const [slash, setSlash] = useState<SlashContext | null>(null);
	const [slashActive, setSlashActive] = useState(0);
	// Whether the arrows moved the slash selection since the menu last changed (see Enter below).
	const [slashMoved, setSlashMoved] = useState(false);
	// Esc closes the slash menu until the text changes again (DESIGN §3.6), by typing or otherwise.
	const [slashClosed, setSlashClosed] = useState(false);
	const [draftSeen, setDraftSeen] = useState(draft);
	if (draftSeen !== draft) {
		setDraftSeen(draft);
		setSlashClosed(false);
		setTagClosed(false);
		setTagActive(0);
	}
	const [slashSeen, setSlashSeen] = useState<SlashContext | null>(null);
	if (slashSeen !== slash) {
		setSlashSeen(slash);
		setSlashActive(0);
		setSlashMoved(false);
	}
	const slashId = useId();

	const readOnly = view.readOnly;
	const working = view.working;
	const askWaiting = view.askWaiting;
	const queueing = working && !view.questionPending;
	const drawerOpen = useApp(state => !!state.btwDrawers[tabId]);
	const tspReason = drawerOpen || view.tspAvailability?.reasonCode === "btw" ? t("panes:btw.composerBlocked")
		: tspComposerReason(view, t("question.answerBeforeSending"), askWaiting ? view.uiRequest?.reqId : undefined);
	const btwDraft = !mode && session.btwLine(draft, attachments) !== null;
	const voiceOn = useApp(state => state.prefs?.voiceInput ?? false);
	const files = useProjectFiles(projectPath, mention !== null);
	const matches = useMemo(() => (mention && files ? fuzzyFiles(files, mention.query, 40) : null), [mention, files]);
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
		folder: projectPath, tabId, hostId: view.hostId ?? null, generation: view.generation ?? 0, transport: view.transport, draft, caret,
		composer: view.tspComposer,
		enabled: focused && !readOnly && !mode && !mention && !tagOpen && !slashOpen && !view.uiRequest,
		idle: view.mode === "live" && !working,
	});

	const setDraft = useCallback((text: string) => {
		historyCursor.current.reset();
		useComposerDrafts.getState().setDraft(tabId, text);
	}, [tabId]);

	const refreshMention = useCallback((text: string, caret: number) => {
		const next = mentionAtCaret(text, caret);
		setMention(current => (current?.start === next?.start && current?.query === next?.query ? current : next));
		setActiveMatch(0);
		const nextSlash = slashAtCaret(text, caret);
		setSlash(current => (JSON.stringify(current) === JSON.stringify(nextSlash) ? current : nextSlash));
	}, []);

	/** Replace `[from, to)` of the draft and place the caret after the inserted text. */
	const replaceRange = useCallback(
		(from: number, to: number, text: string) => {
			const current = composerText(useComposerDrafts.getState(), tabId);
			const next = current.slice(0, from) + text + current.slice(to);
			setDraft(next);
			const caret = from + text.length;
			setCaret(caret);
			requestAnimationFrame(() => {
				const el = textarea.current;
				if (!el) return;
				el.focus();
				el.setSelectionRange(caret, caret);
				refreshMention(next, caret);
			});
		},
		[tabId, setDraft, refreshMention],
	);

	// Register with the DOM commit so layout navigation cannot focus an exiting copy of this composer.
	useLayoutEffect(
		() =>
			registerComposerEditor(tabId, {
				insertAtCaret(text) {
					const el = textarea.current;
					const current = composerText(useComposerDrafts.getState(), tabId);
					const start = el ? el.selectionStart : current.length;
					const end = el ? el.selectionEnd : current.length;
					const before = current.slice(0, start);
					const joined = appendWithSpace(before, text);
					replaceRange(0, end, joined);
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

	// Auto-grow 24 → 200px.
	const fitHeight = useCallback(() => {
		const el = textarea.current;
		if (!el) return;
		el.style.height = "0px";
		const height = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, el.scrollHeight));
		el.style.height = `${height}px`;
		if (mirror.current) {
			mirror.current.style.height = `${height}px`;
			mirror.current.scrollTop = el.scrollTop;
		}
	}, []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `draft` is the trigger; the height is read from the element.
	useLayoutEffect(fitHeight, [draft, fitHeight]);
	// The same text wraps to a different height when the card's width changes (window, side panel, split view,
	// the mode chip coming or going) or once the text font has loaded, so refit then too.
	useEffect(() => {
		const el = textarea.current;
		if (!el) return;
		let width = el.clientWidth;
		const observer = new ResizeObserver(() => {
			if (el.clientWidth === width) return;
			width = el.clientWidth;
			fitHeight();
		});
		observer.observe(el);
		// Geist and Geist Mono load on first use, after the first fit with a fallback font.
		document.fonts.addEventListener("loadingdone", fitHeight);
		return () => {
			observer.disconnect();
			document.fonts.removeEventListener("loadingdone", fitHeight);
		};
	}, [fitHeight]);

	const dropColumn = useDropVeil(root, dropped => {
		if (readOnly) return;
		void attachFiles(tabId, projectPath, dropped).catch((error: unknown) =>
			toast({ tone: "err", message: t("attach.failed"), description: String(error) }),
		);
	});

	const submit = (now: boolean) => {
		if (readOnly || tspReason || sendBlocked) return;
		if (view.questionPending) {
			const current = session.getSnapshot();
			if (!pendingAsk(current) || tspComposerReason(current.host, t("question.answerBeforeSending"), current.guest?.uiRequest?.reqId)) return;
		}
		const text = applyMode(draft, mode);
		const images = [...attachments];
		historyCursor.current.reset();
		if (!text && images.length === 0) return;
		const line = !mode ? session.btwLine(text, images) ?? text : text;
		notifyComposerAction(tabId);
		const store = useComposerDrafts.getState();
		store.setDraft(tabId, "");
		store.clearAttachments(tabId);
		store.setMode(tabId, null);
		setMention(null);
		setSlash(null);
		setTagClosed(true);
		// A slash command without attachments opens the app's own UI when there is one, else omp runs it.
		const sending =
			!mode && images.length === 0 && line.startsWith("/")
				? routeSlash(session, line).then(handled => {
					if (handled) session.recordInput(line);
					else return sendSlashCommand(session, line, { now });
				})
				: deliver(session, text, images, now);
		sending.catch((error: unknown) => {
			const restore = useComposerDrafts.getState();
			const occupied = composerText(restore, tabId).length > 0 || (restore.attachments[tabId]?.length ?? 0) > 0 || restore.modes[tabId] != null;
			if (occupied) {
				// Keep the newer draft intact and retain the failed message with its own images.
				session.preserveFailedMessage(text, images);
			} else {
				restore.setDraft(tabId, draft);
				restore.addAttachments(tabId, images);
				restore.setMode(tabId, mode);
			}
			// Declining the large-chat warning is the user's choice: the message comes back without an error.
			if (!isResumeDeclined(error)) toast({ tone: "err", message: t(occupied ? "send.keptQueued" : "send.failed"), description: error instanceof Error ? error.message : String(error) });
		});
	};

	const pickMention = (path: string) => {
		if (!mention) return;
		const el = textarea.current;
		const caret = el ? el.selectionStart : mention.start + mention.query.length + 1;
		setMention(null);
		const isDirectory = /[\\/]$/.test(path);
		const isQuotedPrefix = /["']/.test(draft[mention.start + 1] ?? "");
		replaceRange(mention.start, caret, formatFileMention(path, { isDirectory, isQuotedPrefix }) + (isDirectory ? "" : " "));
	};

	const pickTag = (item: ComposerModelItem) => {
		if (tag) replaceRange(tag.start, caret, `^${item.value} `);
	};

	const pickSlash = (item: SlashItem) => {
		if (slash) replaceRange(slash.from, slash.to, item.insert);
	};

	const recall = (next: HistoryDraft) => {
		useComposerDrafts.getState().setPreview(tabId, historyCursor.current.browsing ? next.text : null);
		setMention(null);
		setSlash(null);
		requestAnimationFrame(() => {
			textarea.current?.setSelectionRange(next.start, next.end);
		});
	};

	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (readOnly || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
		if (event.key === "Escape") notifyComposerAction(tabId);
		if (tagOpen && assist.pending && event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
			event.preventDefault();
			return;
		}
		const tagItems = tagOpen ? assist.items ?? [] : [];
		if (tagItems.length > 0) {
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				const delta = event.key === "ArrowDown" ? 1 : -1;
				setTagActive(index => (index + delta + tagItems.length) % tagItems.length);
				return;
			}
			const item = tagItems[tagActive];
			if (item && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey && (event.key === "Tab" || event.key === "Enter")) {
				event.preventDefault();
				pickTag(item);
				return;
			}
		}
		if (mention && matches && matches.length > 0) {
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				const delta = event.key === "ArrowDown" ? 1 : -1;
				setActiveMatch(index => (index + delta + matches.length) % matches.length);
				return;
			}
			if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
				const match = matches[activeMatch];
				if (match) {
					event.preventDefault();
					pickMention(match.path);
					return;
				}
			}
		}
		const slashItems = slashOpen ? (slashMenu?.items ?? []) : [];
		if (slashItems.length > 0) {
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				const delta = event.key === "ArrowDown" ? 1 : -1;
				setSlashActive(index => (index + delta + slashItems.length) % slashItems.length);
				setSlashMoved(true);
				return;
			}
			const item = slashItems[slashActive];
			// Enter sends when the draft already holds the highlighted item, and after `/name ` until the
			// arrows pick a subcommand, so a bare `/fork` or `/mcp` still sends with one Enter.
			const sendsAsTyped = item?.typed || (slash?.kind === "args" && slash.token === "" && !slashMoved);
			if (item && ((event.key === "Tab" && !event.shiftKey) || (event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey && !sendsAsTyped))) {
				event.preventDefault();
				pickSlash(item);
				return;
			}
		}
		if (event.key === "Tab" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey && ghost.suffix) {
			event.preventDefault();
			if (acceptingGhost.current) return;
			acceptingGhost.current = true;
			const source = { draft, mode, hostId: view.hostId ?? null, generation: view.generation ?? 0 };
			void ghost.accept().then(async accepted => {
				if (accepted?.capture) usePredictionCaptures.getState().merge([accepted.capture]);
				const current = session.getSnapshot().host;
				const store = useComposerDrafts.getState();
				if (!accepted || accepted.text === null || !ghostSourceUnchanged(source, {
					draft: composerText(store, tabId), mode: store.modes[tabId] ?? null, hostId: current?.hostId ?? null, generation: current?.generation ?? 0,
				})) return;
				const text = accepted.text;
				setDraft(text);
				setCaret(text.length);
				requestAnimationFrame(() => textarea.current?.setSelectionRange(text.length, text.length));
				if (accepted.capture) await acknowledgePrediction(accepted.capture.id);
			}).catch((error: unknown) => toast({ tone: "err", message: t("prediction.failed"), description: String(error) }))
				.finally(() => { acceptingGhost.current = false; });
			return;
		}
		if ((event.key === "ArrowUp" || event.key === "ArrowDown") && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
			// Open menus own arrows even while loading or showing no matches.
			if (mention || tagOpen || slashOpen) return;
			const el = event.currentTarget;
			const direction = event.key === "ArrowUp" ? "older" : "newer";
			const current = { text: draft, start: el.selectionStart, end: el.selectionEnd };
			if (!historyOnVisualBoundary(direction, current, mirror.current)) return;
			const next = historyCursor.current.navigate(direction, current, history, mode);
			if (next) {
				event.preventDefault();
				recall(next);
			}
			return;
		}
		if (event.key === "Escape") {
			if (tagOpen) {
				event.preventDefault();
				event.stopPropagation();
				setTagClosed(true);
			} else if (keywordTip) {
				event.preventDefault();
				event.stopPropagation();
				setHoverKeyword(null);
			} else if (mention) {
				event.preventDefault();
				event.stopPropagation();
				setMention(null);
			} else if (slashOpen || compactLookup.pending) {
				event.preventDefault();
				event.stopPropagation();
				setSlashClosed(true);
			} else if (historyCursor.current.browsing) {
				event.preventDefault();
				event.stopPropagation();
				const original = historyCursor.current.restore();
				if (original) recall(original);
			} else if (view.transport === "tsp" && (view.tspComposer?.queued.length ?? 0) > 0) {
				event.preventDefault();
				void session.keys("escape").catch((error: unknown) => toast({ tone: "err", message: String(error) }));
			} else if (working && !draft) {
				event.preventDefault();
				session.abort();
			}
			return;
		}
		if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			submit(true);
			return;
		}
		if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			submit(false);
			return;
		}
		if (!draft && !mode && (event.key === "!" || event.key === "$") && !event.metaKey && !event.ctrlKey) {
			event.preventDefault();
			useComposerDrafts.getState().setMode(tabId, event.key === "!" ? "shell" : "python");
			return;
		}
		if (!draft && mode && event.key === "Backspace") {
			event.preventDefault();
			useComposerDrafts.getState().setMode(tabId, null);
		}
	};

	const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
		const pasted = [...event.clipboardData.files];
		if (pasted.length === 0) return;
		event.preventDefault();
		void attachFiles(tabId, projectPath, pasted)
			.then(count => {
				if (count === 0) toast({ tone: "warn", message: t("attach.unsupported") });
			})
			.catch((error: unknown) => toast({ tone: "err", message: t("attach.failed"), description: String(error) }));
	};

	const pickFiles = async () => {
		const paths = await window.vomp.invoke("composer:pickFiles", projectPath);
		if (paths.length > 0) attachPaths(tabId, projectPath, paths);
		textarea.current?.focus();
	};

	/**
	 * ＋ menu items that move focus themselves (to the text box or a dialog) mark the close, so the menu
	 * skips returning focus to ＋ for them; dismissing the menu (Esc, outside click) still returns it there.
	 */
	const menuRedirect = useRef(false);
	const fromMenu = (action: () => void) => () => {
		menuRedirect.current = true;
		action();
	};

	const startMention = () => {
		const el = textarea.current;
		const current = composerText(useComposerDrafts.getState(), tabId);
		const start = el ? el.selectionStart : current.length;
		const end = el ? el.selectionEnd : current.length;
		const needsSpace = start > 0 && !/\s/.test(current[start - 1] ?? "");
		replaceRange(start, end, needsSpace ? " @" : "@");
	};

	// Read-only placeholders follow the header and banner: an unreadable file first, then owned elsewhere, free to
	// continue (the banner offers Continue here), or unchecked.
	const follow = view.follow;
	const placeholder = readOnly
		? t(
				follow && !follow.readable
					? "placeholder.readOnlyUnreadable"
					: follow?.ownership === "free"
						? "placeholder.readOnlyFree"
						: follow?.ownership === "unknown"
							? "placeholder.readOnlyUnknown"
							: "placeholder.readOnly",
			)
		: mode
			? t(`placeholder.${mode}`)
			: queueing
				? t("placeholder.working")
				: t("placeholder.idle");
	const hasMessage = draft.trim().length > 0 || attachments.length > 0;
	const canSend = !readOnly && !tspReason && !sendBlocked && hasMessage;
	const mod = IS_MAC ? "⌘" : "Ctrl+";
	const currentQuestionId = view.uiRequest?.reqId ?? null;
	const questionHost = `${view.hostId}:${view.generation}`;
	const presentedForm = usePresentedForm(view.transport === "tsp" && view.mode === "live" && !readOnly ? view.hostId : null, view.generation);
	const formKey = view.formCallId === null ? null : `${questionHost}:${view.formCallId}`;
	const [questionDisplay, setQuestionDisplay] = useState({ host: questionHost, scope: formKey, native: presentedForm, id: currentQuestionId, sendReady: !tspReason, retired: null as string | null });
	const sameHost = questionDisplay.host === questionHost;
	// Native presentation can outlast the tool result. It never grants input authority.
	const formPresented = formKey !== null || presentedForm !== null;
	const displayScope = formKey ?? (presentedForm !== null ? sameHost && questionDisplay.native === presentedForm ? questionDisplay.scope ?? presentedForm : presentedForm : null);
	const sameScope = sameHost && questionDisplay.scope === displayScope && (presentedForm === null || questionDisplay.native === null || questionDisplay.native === presentedForm);
	const questionId = currentQuestionId ?? (displayScope !== null && sameScope ? questionDisplay.id : null);
	const questionBlockReason = view.tspAvailability?.reasonCode === "ask-editor" || view.tspAvailability?.reasonCode === "matched-question";
	const questionBlockKey = questionBlockReason ? `${view.tspAvailability?.reasonCode}:${view.tspAvailability?.questionReqId ?? ""}` : null;
	// Main's availability can arrive after the native departure. Keep its old ask reason from
	// adding a second status row, while leaving that reason in the submission guard.
	const retiredForm = view.mode === "live" && !readOnly && view.transport === "tsp" && sameHost && currentQuestionId === null && displayScope === null && questionBlockKey !== null
		&& (questionDisplay.retired === questionBlockKey || questionDisplay.scope !== null && (view.tspAvailability?.reasonCode === "ask-editor" || view.tspAvailability?.questionReqId === undefined || view.tspAvailability.questionReqId === questionDisplay.id)) ? questionBlockKey : null;
	const formQuestionBlocked = questionBlockReason && (formPresented || retiredForm !== null);
	// Retain appearance only. Submission checks the current request and native readiness again.
	const retainSendReady = !drawerOpen && view.questionPending && formQuestionBlocked && sameScope;
	const sendReady = !tspReason || retainSendReady && questionDisplay.sendReady;
	const native = presentedForm ?? (displayScope !== null && sameScope ? questionDisplay.native : null);
	if (!sameScope || questionDisplay.native !== native || questionDisplay.id !== questionId || questionDisplay.sendReady !== sendReady || questionDisplay.retired !== retiredForm) setQuestionDisplay({ host: questionHost, scope: displayScope, native, id: questionId, sendReady, retired: retiredForm });
	const visualCanSend = !readOnly && !sendBlocked && sendReady && hasMessage;
	const actionSet = `${queueing}:${visualCanSend}`;
	// Slots below order 50 sit on the left of the row under the card (folder, permission); the rest on the right.
	const leadTools = tools.filter(slot => slot.order < 50);
	const trailTools = tools.filter(slot => slot.order >= 50);
	const sendNowKeys = `${mod}↵`;

	return (
		<div ref={setRoot} className="@container/composer relative mx-auto w-full max-w-(--chat-max)">
			{dropColumn &&
				createPortal(
					<div aria-hidden className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center p-2">
						<motion.div
							initial={{ opacity: 0, scale: 0.98 }}
							animate={{ opacity: 1, scale: 1 }}
							transition={{ scale: spring.snappy, opacity: { duration: duration.fast, ease: ease.outQuart } }}
							className="flex size-full flex-col items-center justify-center gap-2 rounded-xl bg-accent-muted outline-2 -outline-offset-8 outline-accent"
						>
							<Paperclip className="size-6 text-accent" />
							<p className="text-base font-semibold text-accent">{t("attach.drop")}</p>
							<p className="text-sm text-fg-muted">{t("attach.dropHint")}</p>
						</motion.div>
					</div>,
					dropColumn,
				)}
			<PredictionRecovery session={session} readOnly={readOnly} />
			{view.tspEditorRestore && <div role="status" className="flex items-center gap-control text-sm text-fg-muted">
				<p className="flex-1">{view.tspEditorRestore.error ?? t("editorRestore.saved")}</p>
				<Button size="sm" variant="secondary" disabled={readOnly} onClick={() => void session.retryEditorRestore().catch((error: unknown) => toast({ tone: "err", message: String(error) }))}>{t("editorRestore.retry")}</Button>
			</div>}
			<QueueTray session={session} queue={view.queue} sendingNow={view.sendingNow} scheduled={scheduled.prompts} scheduledTotal={scheduled.total} readOnly={readOnly} questionId={questionId} formQuestion={displayScope !== null} askWaiting={view.questionPending || formPresented} sendBlocked={Boolean(tspReason)} strandedImages={view.strandedImages} />
			<div
				className={cn(
					"relative rounded-xl border border-border-strong bg-panel shadow-(--shadow-card) transition-colors duration-(--dur-fast) focus-within:border-control-border has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-offset-2 has-[textarea:focus-visible]:outline-ring",
					readOnly && "bg-inset",
				)}
			>
				<Expand open={chipsHeld}>
					<ul aria-label={t("attach.label")} className="relative flex flex-wrap gap-1.5 px-3 pt-3">
						<AnimatePresence
							initial={false}
							mode="popLayout"
							onExitComplete={() => {
								if ((useComposerDrafts.getState().attachments[tabId] ?? EMPTY).length === 0) setChipsHeld(false);
							}}
						>
							{(() => {
								let attachmentLayoutKey = "";
								for (const item of attachments) attachmentLayoutKey += `${item.path}\0`;
								return attachments.map(item => (
									<AttachmentChip
										key={item.path}
										item={item}
										layoutKey={attachmentLayoutKey}
										onRemove={() => useComposerDrafts.getState().removeAttachment(tabId, item.path)}
									/>
								));
							})()}
						</AnimatePresence>
					</ul>
				</Expand>
				{/*
				 * Two rows: the text box spans the card's full inner width, and a quiet toolbar sits under it with ＋ on
				 * the left and the mic and the actions on the right, so a busy action set never narrows the text.
				 * The mention and slash menus anchor above the text row.
				 */}
				<div className="relative flex flex-col gap-2 p-2">
					{tagOpen ? (
						<ModelTagMenu id={tagId} items={assist.items} active={tagActive} onActive={setTagActive} onPick={pickTag} />
					) : mention ? (
						<MentionPicker id={pickerId} matches={matches} active={activeMatch} onActive={setActiveMatch} onPick={pickMention} />
					) : (
						slashOpen && <SlashMenu id={slashId} options={slashMenu} active={slashActive} onActive={setSlashActive} onPick={pickSlash} />
					)}
					<div className="flex min-w-0 items-start gap-2 px-1 pt-1">
						<AnimatePresence initial={false}>
							{mode && (
								<motion.span
									key="mode"
									initial={{ opacity: 0, scale: 0.8 }}
									animate={{ opacity: 1, scale: 1 }}
									exit={{ opacity: 0, scale: 0.8, transition: { duration: duration.fast, ease: "easeIn" } }}
									transition={spring.snappy}
									className="inline-flex shrink-0"
								>
									<Tooltip content={t(`modes.${mode}.tip`)}>
										<button
											type="button"
											onClick={() => {
												useComposerDrafts.getState().setMode(tabId, null);
												textarea.current?.focus();
											}}
											aria-label={t("modes.exit", { mode: t(`modes.${mode}.label`) })}
											className="mt-0.5 inline-flex h-(--text-base--line-height) shrink-0 items-center rounded-sm bg-selected px-1.5 font-mono text-sm font-semibold text-fg outline-none focus-visible:outline-2 focus-visible:outline-ring"
										>
											{mode === "shell" ? "!" : "$"}
										</button>
									</Tooltip>
								</motion.span>
							)}
						</AnimatePresence>
						<div className="grid min-w-0 flex-1">
							<div
								ref={mirror}
								aria-hidden
								className={cn(textLayout, "pointer-events-none overflow-hidden text-fg", mode && "font-mono text-code")}
							>
								<ComposerMirror text={draft} keywords={assist.keywords} />
								{/*
								 * A suggestion that completes the last word would otherwise wrap together with it, moving the typed
								 * letters onto a line the textarea doesn't have yet, where the mirror's height clips them. The break
								 * opportunity lets only the suggestion wrap, so the draft keeps the textarea's line breaks.
								 */}
								{ghost.suffix && <><wbr /><span className="text-fg-faint" data-composer-ghost>{ghost.suffix}</span></>}
							</div>
							<Tooltip content={hoverKeyword?.description ?? ""} open={keywordTip}>
							<textarea
								ref={textarea}
								value={draft}
								disabled={readOnly}
								rows={1}
								spellCheck={!mode}
								placeholder={ghost.suffix ? "" : placeholder}
								aria-label={t("label")}
								role="combobox"
								aria-expanded={tagOpen || mention !== null || slashOpen}
								aria-controls={tagOpen ? tagId : mention ? pickerId : slashOpen ? slashId : undefined}
								aria-autocomplete={ghost.suffix ? "both" : "list"}
								aria-description={assist.keywords.find(keyword => caret >= keyword.start && caret <= keyword.end)?.description ?? (ghost.suffix ? t("prediction.available", { text: ghost.suffix }) : undefined)}
								aria-activedescendant={
									tagOpen && assist.items?.length
										? `${tagId}-${tagActive}`
										: mention && matches?.length
										? `${pickerId}-${activeMatch}`
										: slashOpen && slashMenu?.items.length
											? `${slashId}-${slashActive}`
											: undefined
								}
								onChange={event => {
									setDraft(event.target.value);
									setCaret(event.target.selectionStart === event.target.selectionEnd ? event.target.selectionStart : -1);
									refreshMention(event.target.value, event.target.selectionStart);
								}}
								onSelect={event => {
									setCaret(event.currentTarget.selectionStart === event.currentTarget.selectionEnd ? event.currentTarget.selectionStart : -1);
									if (!historyCursor.current.browsing) refreshMention(event.currentTarget.value, event.currentTarget.selectionStart);
								}}
								onFocus={event => {
									setFocused(true);
									setCaret(event.currentTarget.selectionStart === event.currentTarget.selectionEnd ? event.currentTarget.selectionStart : -1);
								}}
								onBlur={() => {
									setFocused(false);
									setMention(null);
									setSlash(null);
									setHoverKeyword(null);
								}}
								onPointerMove={event => setHoverKeyword(keywordAtPoint(mirror.current, assist.keywords, event.clientX, event.clientY))}
								onPointerLeave={() => setHoverKeyword(null)}
								onScroll={event => {
									setHoverKeyword(null);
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
					{/*
					 * Too narrow for one line (the largest text size in a narrow split), the actions wrap within their
					 * group and ＋ stays at the bottom left, level with the primary action.
					 */}
					<div className="flex items-end gap-1">
						<Menu>
							<Tooltip content={t("plus.tip")}>
								<MenuTrigger asChild disabled={readOnly}>
									<button
										type="button"
										aria-label={t("plus.label")}
										className="inline-flex size-8 shrink-0 items-center justify-center rounded-sm text-fg-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45 data-[state=open]:bg-selected"
									>
										<Plus className="size-4" aria-hidden />
									</button>
								</MenuTrigger>
							</Tooltip>
							<MenuContent
								side="top"
								align="start"
								onCloseAutoFocus={event => {
									if (!menuRedirect.current) return;
									menuRedirect.current = false;
									event.preventDefault();
								}}
							>
								<MenuItem icon={<Paperclip />} onSelect={fromMenu(() => void pickFiles())}>
									{t("plus.attach")}
								</MenuItem>
								<MenuItem icon={<At />} onSelect={fromMenu(() => requestAnimationFrame(startMention))}>
									{t("plus.mention")}
								</MenuItem>
								<MenuSeparator />
								<MenuItem icon={<BookBookmark />} onSelect={fromMenu(() => setLibrary("saved"))}>
									{t("plus.library")}
								</MenuItem>
								<MenuItem icon={<GraduationCap />} onSelect={fromMenu(() => setLibrary("skills"))}>
									{t("plus.skills")}
								</MenuItem>
								<MenuItem icon={<Command />} onSelect={fromMenu(() => setLibrary("commands"))}>
									{t("plus.commands")}
								</MenuItem>
								<MenuSeparator />
								{QUICK_MODES.map(({ mode: quick, glyph }) => (
									<MenuCheckboxItem
										key={quick}
										checked={mode === quick}
										shortcut={glyph}
										onSelect={fromMenu(() => {
											useComposerDrafts.getState().setMode(tabId, mode === quick ? null : quick);
											requestAnimationFrame(() => textarea.current?.focus());
										})}
									>
										{t(`modes.${quick}.label`)}
									</MenuCheckboxItem>
								))}
								<MenuItem
									icon={<Microphone />}
									onSelect={fromMenu(() => {
										useVoiceRequests.getState().requestStart(tabId);
										// With voice off the request opens the voice dialog, which takes focus itself.
										if (voiceOn) requestAnimationFrame(() => textarea.current?.focus());
									})}
								>
									{t("voice.start")}
								</MenuItem>
							</MenuContent>
						</Menu>
						<div data-composer-actions className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1">
							<VoiceTool session={session} />
							<AnimatePresence initial={false} mode="popLayout">
								{(working || view.questionPending) && (
									<motion.span key="stop" layoutDependency={actionSet} {...actionMotion}>
										<Tooltip content={t(!view.questionPending && view.awaitingAsyncWork ? "send.stopWaiting" : "send.stop")} shortcut="Esc">
											<button
												type="button"
												aria-label={t(!view.questionPending && view.awaitingAsyncWork ? "send.stopWaiting" : "send.stop")}
												onClick={() => session.abort()}
												className="inline-flex size-8 items-center justify-center rounded-sm bg-err-bg text-err outline-none transition-[background-color,color,scale] duration-(--dur-fast) hover:bg-err hover:text-fg-inverse active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
											>
												<Square weight="fill" className="size-3.5" aria-hidden />
											</button>
										</Tooltip>
									</motion.span>
								)}
								{queueing && canSend && (
									<motion.span key="now" layoutDependency={actionSet} {...actionMotion}>
										<Tooltip content={t("send.nowTip")} shortcut={sendNowKeys}>
											<button
												type="button"
												aria-label={t("send.now")}
												aria-keyshortcuts={IS_MAC ? "Meta+Enter" : "Control+Enter"}
												onClick={() => submit(true)}
												className="inline-flex h-8 items-center gap-1.5 rounded-sm px-2 text-sm font-medium text-fg-muted outline-none transition-colors duration-(--dur-fast) hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
											>
												<PaperPlaneRight className="size-4 shrink-0" aria-hidden />
												<span className="whitespace-nowrap @max-[28rem]/composer:hidden">{t("send.now")}</span>
												<Kbd className="@max-[28rem]/composer:hidden">{sendNowKeys}</Kbd>
											</button>
										</Tooltip>
									</motion.span>
								)}
								{queueing && canSend && (
									<motion.span key="queue" layoutDependency={actionSet} {...actionMotion}>
										<Tooltip content={t("send.queueTip")} shortcut="↵">
											<button
												type="button"
												onClick={() => submit(false)}
												className="inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-sm bg-accent px-3 text-sm font-semibold text-accent-fg shadow-(--shadow-primary) outline-none transition-[background-color,scale] duration-(--dur-fast) hover:bg-accent-hover active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
											>
												<ArrowUp className="size-4 shrink-0" aria-hidden />
												{t("send.queue")}
											</button>
										</Tooltip>
									</motion.span>
								)}
								{!queueing && (
									<motion.span key="send" layoutDependency={actionSet} {...actionMotion}>
										<Tooltip content={tspReason ?? t("send.tip")} shortcut="↵">
											<button
												type="button"
												aria-label={t("send.label")}
												disabled={!visualCanSend}
												aria-disabled={!canSend || undefined}
												onClick={() => submit(false)}
												className="inline-flex size-8 items-center justify-center rounded-sm bg-accent text-accent-fg shadow-(--shadow-primary) outline-none transition-[background-color,scale,opacity] duration-(--dur-fast) enabled:hover:bg-accent-hover enabled:active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45"
											>
												<ArrowUp className="size-4" aria-hidden />
											</button>
										</Tooltip>
									</motion.span>
								)}
							</AnimatePresence>
						</div>
					</div>
				</div>
			</div>
			{tspReason && !formQuestionBlocked && view.tspAvailability?.reasonCode !== "btw" && <div role="status" className="px-1 pt-2 text-sm text-fg-muted">{tspReason}</div>}
			{btwDraft && !tspReason && <div role="status" className="px-1 pt-2 text-sm text-fg-muted">{t("btwShortcut")}</div>}
			{/* Padding leaves the offset focus outlines inside the horizontal scroll viewport. */}
			<div className="flex items-center gap-toolbar overflow-x-auto scroll-px-1 whitespace-nowrap px-1 pt-2 pb-1" data-composer-settings onFocusCapture={event => {
				if (event.currentTarget.contains(event.target)) event.target.scrollIntoView({ block: "nearest", inline: "nearest" });
			}}>
				<div className="flex shrink-0 items-center gap-1">
					{leadTools.map(slot => (
						<slot.component key={slot.id} session={session} />
					))}
				</div>
				<div className="ml-auto flex min-w-max flex-1 items-center justify-end gap-1">
					{trailTools.map(slot => (
						<slot.component key={slot.id} session={session} />
					))}
				</div>
			</div>
			<PromptLibrary
				open={library !== null}
				tab={library ?? "saved"}
				projectPath={projectPath}
				draft={draft}
				onTabChange={setLibrary}
				onClose={() => {
					setLibrary(null);
					requestAnimationFrame(() => textarea.current?.focus());
				}}
				onPick={(text, replace) => {
					if (replace) replaceRange(0, draft.length, text);
					else useComposerDrafts.getState().insert(tabId, text);
				}}
			/>
		</div>
	);
});
