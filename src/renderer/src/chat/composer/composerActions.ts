import type { ComposerModelItem } from "@shared/contracts/composer";
import type { KeyboardEvent, MutableRefObject, RefObject } from "react";
import type { useTranslation } from "react-i18next";
import { routeSlash } from "../../features/session-tools/slash";
import { sendSlashCommand } from "../../features/session-tools/typed";
import { isResumeDeclined } from "../../registry/guards";
import { EMPTY_SCHEDULED_PROMPTS, EMPTY_SCHEDULED_STATE, parseScheduledPrompts } from "../../state/scheduledPrompts";
import { pendingAsk, type SessionController } from "../../state/session";
import { toast } from "../../ui";
import { type Attachment, composerText, type ComposerMode, notifyComposerAction, useComposerDrafts } from "./drafts";
import { fuzzyFiles, type FuzzyMatch } from "./fuzzy";
import { type HistoryDraft, historyOnVisualBoundary, type PromptHistoryCursor } from "./history";
import { type GhostAcceptance, ghostSourceUnchanged } from "./predictions";
import { acknowledgePrediction, usePredictionCaptures } from "./PredictionRecovery";
import type { composerSelection } from "./selection";
import { applyMode, deliver, tspComposerReason } from "./send";
import type { SlashContext, SlashItem } from "./SlashMenu";

type ComposerView = ReturnType<typeof composerSelection>;
type ComposerTranslate = ReturnType<typeof useTranslation<"composer">>["t"];

export function sameMention(
	a: { start: number; query: string } | null,
	b: { start: number; query: string } | null,
): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.start === b.start && a.query === b.query;
}

export function sameSlash(a: SlashContext | null, b: SlashContext | null): boolean {
	if (a === b) return true;
	if (!a || !b || a.kind !== b.kind || a.from !== b.from || a.to !== b.to) return false;
	return a.kind === "name"
		? b.kind === "name" && a.query === b.query
		: b.kind === "args" && a.name === b.name && a.token === b.token;
}

export function submitComposerMessage({
	now,
	readOnly,
	tspReason,
	sendBlocked,
	view,
	session,
	t,
	draft,
	mode,
	attachments,
	historyCursor,
	tabId,
	updateMention,
	updateSlash,
	setTagClosedAt,
}: {
	now: boolean;
	readOnly: boolean;
	tspReason: string | null;
	sendBlocked: boolean;
	view: ComposerView;
	session: SessionController;
	t: ComposerTranslate;
	draft: string;
	mode: ComposerMode | null;
	attachments: readonly Attachment[];
	historyCursor: MutableRefObject<PromptHistoryCursor>;
	tabId: string;
	updateMention(next: { start: number; query: string } | null): void;
	updateSlash(next: SlashContext | null): void;
	setTagClosedAt(key: string | null): void;
}): void {
	if (readOnly || tspReason || sendBlocked) return;
	if (view.questionPending) {
		const current = session.getSnapshot();
		if (!pendingAsk(current) || tspComposerReason(current.host, t("question.answerBeforeSending"), current.guest?.uiRequest?.reqId)) return;
	}
	const text = applyMode(draft, mode);
	const images = [...attachments];
	historyCursor.current.reset();
	if (!text && images.length === 0) return;
	const line = !mode ? (session.btwLine(text, images) ?? text) : text;
	notifyComposerAction(tabId);
	const store = useComposerDrafts.getState();
	store.setDraft(tabId, "");
	store.clearAttachments(tabId);
	store.setMode(tabId, null);
	updateMention(null);
	updateSlash(null);
	const afterSubmit = useComposerDrafts.getState();
	setTagClosedAt(`${tabId}:${afterSubmit.draftRevisions[tabId] ?? 0}:${composerText(afterSubmit, tabId)}`);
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
		if (!isResumeDeclined(error)) {
			toast({ tone: "err", message: t(occupied ? "send.keptQueued" : "send.failed"), description: error instanceof Error ? error.message : String(error) });
		}
	});
}

export function handleComposerKeyDown({
	event,
	readOnly,
	tabId,
	tagOpen,
	assist,
	tagActive,
	setTagActive,
	pickTag,
	mention,
	files,
	deferredMentionQuery,
	deferredFiles,
	matches,
	activeMatch,
	setActiveMatch,
	pickMention,
	slashOpen,
	slashMenu,
	slashActive,
	setSlashActive,
	slash,
	slashMoved,
	pickSlash,
	ghostSuffix,
	acceptGhost,
	acceptingGhost,
	draft,
	mode,
	view,
	session,
	setDraft,
	updateCaret,
	textarea,
	t,
	mirror,
	historyCursor,
	history,
	recall,
	draftEditKey,
	setTagClosedAt,
	keywordTip,
	clearHoverKeyword,
	updateMention,
	compactLookupPending,
	setSlashClosedAt,
	setSlashSelection,
	working,
	submit,
}: {
	event: KeyboardEvent<HTMLTextAreaElement>;
	readOnly: boolean;
	tabId: string;
	tagOpen: boolean;
	assist: { pending: boolean; items: readonly ComposerModelItem[] | null };
	tagActive: number;
	setTagActive(index: number): void;
	pickTag(item: ComposerModelItem): void;
	mention: { start: number; query: string } | null;
	files: readonly string[] | null;
	deferredMentionQuery: string;
	deferredFiles: readonly string[] | null;
	matches: readonly FuzzyMatch[] | null;
	activeMatch: number;
	setActiveMatch(index: number): void;
	pickMention(path: string): void;
	slashOpen: boolean;
	slashMenu: { items: readonly SlashItem[] } | null;
	slashActive: number;
	setSlashActive(index: number, moved?: boolean): void;
	slash: SlashContext | null;
	slashMoved: boolean;
	pickSlash(item: SlashItem): void;
	ghostSuffix: string | null;
	acceptGhost(): Promise<GhostAcceptance | null>;
	acceptingGhost: MutableRefObject<boolean>;
	draft: string;
	mode: ComposerMode | null;
	view: ComposerView;
	session: SessionController;
	setDraft(text: string): void;
	updateCaret(next: number): void;
	textarea: RefObject<HTMLTextAreaElement | null>;
	t: ComposerTranslate;
	mirror: RefObject<HTMLDivElement | null>;
	historyCursor: MutableRefObject<PromptHistoryCursor>;
	history: readonly string[];
	recall(next: HistoryDraft): void;
	draftEditKey: string;
	setTagClosedAt(key: string | null): void;
	keywordTip: boolean;
	clearHoverKeyword(): void;
	updateMention(next: { start: number; query: string } | null): void;
	compactLookupPending: boolean;
	setSlashClosedAt(key: string | null): void;
	setSlashSelection(next: { key: string; index: number; moved: boolean } | null): void;
	working: boolean;
	submit(now: boolean): void;
}): void {
	if (readOnly || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
	if (event.key === "Escape") notifyComposerAction(tabId);
	if (tagOpen && assist.pending && event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
		event.preventDefault();
		return;
	}
	const tagItems = tagOpen ? (assist.items ?? []) : [];
	if (tagItems.length > 0) {
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			const delta = event.key === "ArrowDown" ? 1 : -1;
			setTagActive((tagActive + delta + tagItems.length) % tagItems.length);
			return;
		}
		const item = tagItems[tagActive];
		if (item && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey && (event.key === "Tab" || event.key === "Enter")) {
			event.preventDefault();
			pickTag(item);
			return;
		}
	}
	if (mention) {
		const matchesStale = files !== null && (mention.query !== deferredMentionQuery || files !== deferredFiles);
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			const list = matchesStale ? fuzzyFiles([...files], mention.query, 40) : matches;
			if (list && list.length > 0) {
				event.preventDefault();
				const delta = event.key === "ArrowDown" ? 1 : -1;
				setActiveMatch((activeMatch + delta + list.length) % list.length);
				return;
			}
		}
		if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
			const list = matchesStale ? fuzzyFiles([...files], mention.query, 40) : matches;
			const match = list && list.length > 0 ? list[files !== deferredFiles ? 0 : Math.min(activeMatch, list.length - 1)] : undefined;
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
			setSlashActive((slashActive + delta + slashItems.length) % slashItems.length, true);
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
	if (event.key === "Tab" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey && ghostSuffix) {
		event.preventDefault();
		if (acceptingGhost.current) return;
		acceptingGhost.current = true;
		const source = { draft, mode, hostId: view.hostId ?? null, generation: view.generation ?? 0 };
		void acceptGhost()
			.then(async accepted => {
				if (accepted?.capture) usePredictionCaptures.getState().merge([accepted.capture]);
				const current = session.getSnapshot().host;
				const store = useComposerDrafts.getState();
				if (
					!accepted ||
					accepted.text === null ||
					!ghostSourceUnchanged(source, {
						draft: composerText(store, tabId),
						mode: store.modes[tabId] ?? null,
						hostId: current?.hostId ?? null,
						generation: current?.generation ?? 0,
					})
				) {
					return;
				}
				const text = accepted.text;
				setDraft(text);
				updateCaret(text.length);
				requestAnimationFrame(() => textarea.current?.setSelectionRange(text.length, text.length));
				if (accepted.capture) await acknowledgePrediction(accepted.capture.id);
			})
			.catch((error: unknown) => toast({ tone: "err", message: t("prediction.failed"), description: String(error) }))
			.finally(() => {
				acceptingGhost.current = false;
			});
		return;
	}
	if ((event.key === "ArrowUp" || event.key === "ArrowDown") && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
		// Open menus own arrows even while loading or showing no matches.
		if (mention || tagOpen || slashOpen) return;
		const el = event.currentTarget;
		const direction = event.key === "ArrowUp" ? "older" : "newer";
		const current = { text: draft, start: el.selectionStart, end: el.selectionEnd };
		if (!historyOnVisualBoundary(direction, current, mirror.current)) return;
		const next = historyCursor.current.navigate(direction, current, [...history], mode);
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
			setTagClosedAt(draftEditKey);
		} else if (keywordTip) {
			event.preventDefault();
			event.stopPropagation();
			clearHoverKeyword();
		} else if (mention) {
			event.preventDefault();
			event.stopPropagation();
			updateMention(null);
		} else if (slashOpen || compactLookupPending) {
			event.preventDefault();
			event.stopPropagation();
			setSlashClosedAt(draftEditKey);
			setSlashSelection(null);
		} else if (historyCursor.current.browsing) {
			event.preventDefault();
			event.stopPropagation();
			const original = historyCursor.current.restore();
			if (original) recall(original);
		} else if ((view.tspComposer?.queued.length ?? 0) > 0) {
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
}

export function resolveScheduledState({
	readOnly,
	hostRunning,
	followOwnership,
	scheduledPrompts,
	scheduledPromptsTotal,
	history,
}: {
	readOnly: ComposerView["readOnly"];
	hostRunning: ComposerView["hostRunning"];
	followOwnership: NonNullable<ComposerView["follow"]>["ownership"] | undefined;
	scheduledPrompts: ComposerView["scheduledPrompts"];
	scheduledPromptsTotal: ComposerView["scheduledPromptsTotal"];
	history: ComposerView["history"];
}) {
	if (readOnly) {
		if (followOwnership !== "elsewhere") return EMPTY_SCHEDULED_STATE;
		const prompts = parseScheduledPrompts(history?.all);
		return prompts.length > 0 ? { prompts, total: prompts.length, omitted: 0 } : EMPTY_SCHEDULED_STATE;
	}
	if (!hostRunning) return EMPTY_SCHEDULED_STATE;
	if (scheduledPrompts !== undefined) {
		const prompts = scheduledPrompts.length > 0 ? scheduledPrompts : EMPTY_SCHEDULED_PROMPTS;
		const total = Math.max(prompts.length, scheduledPromptsTotal ?? prompts.length);
		return total > 0 ? { prompts, total, omitted: Math.max(0, total - prompts.length) } : EMPTY_SCHEDULED_STATE;
	}
	const prompts = parseScheduledPrompts(history?.all);
	return prompts.length > 0 ? { prompts, total: prompts.length, omitted: 0 } : EMPTY_SCHEDULED_STATE;
}

export function composerPlaceholder({
	follow,
	readOnly,
	mode,
	queueing,
	t,
}: {
	follow: ComposerView["follow"];
	readOnly: boolean;
	mode: ComposerMode | null;
	queueing: boolean;
	t: ComposerTranslate;
}): string {
	if (readOnly) {
		return t(
			follow && !follow.readable
				? "placeholder.readOnlyUnreadable"
				: follow?.ownership === "free"
					? "placeholder.readOnlyFree"
					: follow?.ownership === "unknown"
						? "placeholder.readOnlyUnknown"
						: "placeholder.readOnly",
		);
	}
	if (mode) return t(`placeholder.${mode}`);
	return queueing ? t("placeholder.working") : t("placeholder.idle");
}
