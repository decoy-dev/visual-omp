/**
 * Continue any chat in a fresh chat with a handoff document.
 *
 * - Saved/stopped chats reuse `startDraftHandoff` (omp's isolated RPC handoff, with its timed status row,
 *   cancel and retry controls).
 * - Live idle chats run `/handoff` in the warm running session, export the committed handoff entry through
 *   `sessions:exportHandoff`, and open a new chat in the same folder with its `@"..."` mention ready to send.
 */
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-wire";
import { useComposerDrafts } from "../../chat/composer/drafts";
import { formatFileMention } from "../../chat/fileMentions";
import { i18n } from "../../i18n";
import { useApp } from "../../state/app";
import { liveEntries, liveGuest, type SessionController, type SessionView } from "../../state/session";
import { toast } from "../../ui";
import { startDraftHandoff } from "./largeHandoff";

const LIVE_HANDOFF_TIMEOUT_MS = 10 * 60 * 1000;
const LIVE_HANDOFF_IDLE_SETTLE_MS = 2_000;
const activeLiveHandoffs = new Set<string>();
const liveHandoffListeners = new Set<() => void>();

function setLiveHandoffActive(tabId: string, active: boolean): void {
	const changed = active ? !activeLiveHandoffs.has(tabId) : activeLiveHandoffs.has(tabId);
	if (!changed) return;
	if (active) activeLiveHandoffs.add(tabId);
	else activeLiveHandoffs.delete(tabId);
	for (const listener of [...liveHandoffListeners]) listener();
}

export function subscribeLiveHandoffs(listener: () => void): () => void {
	liveHandoffListeners.add(listener);
	return () => { liveHandoffListeners.delete(listener); };
}

export function isLiveHandoffRunning(tabId: string): boolean {
	return activeLiveHandoffs.has(tabId);
}

export interface HandoffEligibility {
	ok: boolean;
	reasonKey?: "readOnly" | "busy" | "empty" | "alreadyRunning";
}

function chatEntries(view: SessionView): readonly SessionEntry[] {
	return liveEntries(view) ?? view.history?.entries ?? [];
}

function liveOnlyEntries(view: SessionView): readonly SessionEntry[] | null {
	const guest = liveGuest(view);
	return guest?.phase === "live" ? guest.entries : null;
}

function handoffCompactionIds(entries: readonly SessionEntry[]): Set<string> {
	const ids = new Set<string>();
	for (const entry of entries) {
		if (entry.type === "compaction" && entry.method === "handoff") ids.add(entry.id);
	}
	return ids;
}

function newestNewHandoff(entries: readonly SessionEntry[], before: ReadonlySet<string>): CompactionEntry | null {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry?.type === "compaction" && entry.method === "handoff" && !before.has(entry.id)) return entry;
	}
	return null;
}

function countUserEntries(entries: readonly SessionEntry[]): number {
	let count = 0;
	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "user") count++;
	}
	return count;
}

export function canHandoffToNewChat(session: SessionController, view = session.getSnapshot()): HandoffEligibility {
	if (view.readOnly) return { ok: false, reasonKey: "readOnly" };
	if (activeLiveHandoffs.has(session.tabId)) return { ok: false, reasonKey: "alreadyRunning" };
	if (view.working || view.mode === "starting" || view.host?.phase === "restarting") return { ok: false, reasonKey: "busy" };
	const file = view.host?.sessionFile ?? session.sessionFile;
	const isLiveHost = Boolean(view.host && view.host.phase !== "exited" && view.mode === "live");
	if (isLiveHost) {
		const live = liveOnlyEntries(view);
		if (!live) return { ok: false, reasonKey: "busy" };
		if (!file || live.length === 0) return { ok: false, reasonKey: "empty" };
		return { ok: true };
	}
	if (!file || chatEntries(view).length === 0) return { ok: false, reasonKey: "empty" };
	return { ok: true };
}

/**
 * Starts a handoff from `session` into a fresh chat in the same folder.
 * Throws with a user-facing message when the chat cannot start a handoff now.
 */
export async function startHandoffToNewChat(
	session: SessionController,
	focus = "",
	timeoutMs = LIVE_HANDOFF_TIMEOUT_MS,
	settleMs = LIVE_HANDOFF_IDLE_SETTLE_MS,
): Promise<void> {
	const view = session.getSnapshot();
	const eligibility = canHandoffToNewChat(session, view);
	if (!eligibility.ok) {
		throw new Error(i18n.t(`session:handoffNew.${eligibility.reasonKey ?? "empty"}`));
	}
	const sourceFile = view.host?.sessionFile ?? session.sessionFile;
	if (!sourceFile) throw new Error(i18n.t("session:handoffNew.empty"));
	const trimmedFocus = focus.trim();

	// Saved or exited chats use omp's isolated RPC handoff without launching an interactive PTY for the old chat.
	if (!view.host || view.host.phase === "exited" || view.mode !== "live") {
		await startDraftHandoff({ tabId: session.tabId, file: sourceFile, projectPath: session.projectPath, focus: trimmedFocus });
		return;
	}

	const initialEntries = liveOnlyEntries(view);
	if (!initialEntries) {
		throw new Error(i18n.t("session:handoffNew.busy"));
	}
	const hostId = view.host.hostId;
	const generation = view.host.generation;
	const hostStartedWithFile = view.host.sessionFile !== null;
	const sourceSessionId = view.guest?.header?.id ?? view.history?.header?.id ?? null;
	const beforeIds = handoffCompactionIds(initialEntries);
	const beforeUsers = countUserEntries(initialEntries);

	const validateScope = (next: SessionView): { ok: true; file: string } | { ok: false; errorKey: "cancelled" | "hostStopped" | "sessionChanged" } => {
		if (!useApp.getState().tabs.some(tab => tab.id === session.tabId)) {
			return { ok: false, errorKey: "cancelled" };
		}
		if (!next.host || next.host.phase === "exited" || next.mode === "exited") {
			return { ok: false, errorKey: "hostStopped" };
		}
		if (
			next.host.hostId !== hostId
			|| next.host.generation !== generation
			|| next.host.phase === "restarting"
			|| next.mode === "history"
			|| next.mode === "starting"
		) {
			return { ok: false, errorKey: "sessionChanged" };
		}
		const currentFile = hostStartedWithFile ? next.host.sessionFile : (next.host.sessionFile ?? session.sessionFile);
		if (!currentFile || currentFile !== sourceFile) {
			return { ok: false, errorKey: "sessionChanged" };
		}
		const currentSessionId = next.guest?.header?.id ?? null;
		if (sourceSessionId !== null) {
			if (currentSessionId !== null && currentSessionId !== sourceSessionId) {
				return { ok: false, errorKey: "sessionChanged" };
			}
			if (next.guest?.phase === "live" && currentSessionId !== sourceSessionId) {
				return { ok: false, errorKey: "sessionChanged" };
			}
		}
		return { ok: true, file: currentFile };
	};

	const initialScope = validateScope(view);
	if (!initialScope.ok) {
		throw new Error(i18n.t(`session:handoffNew.${initialScope.errorKey}`));
	}

	setLiveHandoffActive(session.tabId, true);
	const waited = Promise.withResolvers<{ entry: CompactionEntry; file: string }>();
	let settled = false;
	let sawWorking = false;
	let settleTimer: ReturnType<typeof setTimeout> | null = null;
	const clearSettleTimer = () => {
		if (settleTimer !== null) {
			clearTimeout(settleTimer);
			settleTimer = null;
		}
	};
	const finish = (outcome: { ok: true; value: { entry: CompactionEntry; file: string } } | { ok: false; error: Error }) => {
		if (settled) return;
		settled = true;
		clearSettleTimer();
		if (outcome.ok) waited.resolve(outcome.value);
		else waited.reject(outcome.error);
	};

	const check = (next: SessionView, fromSettle = false) => {
		if (settled) return;
		const scope = validateScope(next);
		if (!scope.ok) {
			finish({ ok: false, error: new Error(i18n.t(`session:handoffNew.${scope.errorKey}`)) });
			return;
		}
		if (next.working) {
			sawWorking = true;
			clearSettleTimer();
		}
		const entries = liveOnlyEntries(next);
		if (!entries) {
			// Wait for a synced live snapshot before concluding no handoff was committed; the overall timeout still bounds reconnects.
			clearSettleTimer();
			return;
		}
		const created = newestNewHandoff(entries, beforeIds);
		if (created) {
			finish({ ok: true, value: { entry: created, file: scope.file } });
			return;
		}
		if (countUserEntries(entries) > beforeUsers) {
			finish({ ok: false, error: new Error(i18n.t("session:handoffNew.interrupted")) });
			return;
		}
		if (!next.working && sawWorking) {
			if (fromSettle) {
				finish({ ok: false, error: new Error(i18n.t("session:handoffNew.notCompleted")) });
				return;
			}
			if (settleTimer === null) {
				// If omp stops working (user aborted or in-session error) without committing a handoff entry,
				// fail promptly after a brief journal-sync grace window instead of locking retries for 10 minutes.
				settleTimer = setTimeout(() => {
					settleTimer = null;
					check(session.getSnapshot(), true);
				}, settleMs);
			}
		}
	};

	const offSession = session.subscribe(() => check(session.getSnapshot()));
	const offApp = useApp.subscribe(state => {
		if (!state.tabs.some(tab => tab.id === session.tabId)) {
			finish({ ok: false, error: new Error(i18n.t("session:handoffNew.cancelled")) });
		}
	});
	const timer = setTimeout(() => {
		finish({ ok: false, error: new Error(i18n.t("session:handoffNew.timedOut")) });
	}, timeoutMs);

	try {
		const command = trimmedFocus ? `/handoff ${trimmedFocus}` : "/handoff";
		// Observe submission alongside cancellation/timeout immediately so a delayed or stuck send never blocks cleanup or leaks rejections.
		void Promise.resolve().then(() => session.send(command)).then(
			() => { if (!settled) check(session.getSnapshot()); },
			error => { finish({ ok: false, error: error instanceof Error ? error : new Error(String(error)) }); },
		);
		const { entry, file } = await waited.promise;
		const exported = await window.vomp.invoke("sessions:exportHandoff", file, session.projectPath, entry.id);
		const postExportScope = validateScope(session.getSnapshot());
		if (!postExportScope.ok) {
			throw new Error(i18n.t(`session:handoffNew.${postExportScope.errorKey}`));
		}
		const mention = formatFileMention(exported.file, { isQuotedPrefix: true });
		if (!mention.startsWith("@")) throw new Error(i18n.t("session:largeResume.unquotablePath"));
		const newTabId = await useApp.getState().newChat(session.projectPath);
		if (!newTabId) return;
		const drafts = useComposerDrafts.getState();
		drafts.setDraft(newTabId, `${mention}\n\n`);
		drafts.focus(newTabId);
		toast({ tone: "ok", message: i18n.t("session:handoffNew.ready") });
	} finally {
		clearTimeout(timer);
		clearSettleTimer();
		offSession();
		offApp();
		setLiveHandoffActive(session.tabId, false);
	}
}
