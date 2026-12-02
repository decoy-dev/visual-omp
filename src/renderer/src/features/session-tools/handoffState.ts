/**
 * Shared live-handoff registry and eligibility rules kept free of sheet/RPC imports
 * so eager composer tools can subscribe without widening the initial renderer bundle.
 */
import type { SessionEntry } from "@oh-my-pi/pi-wire";
import { liveEntries, liveGuest, type SessionController, type SessionView } from "../../state/session";

const activeLiveHandoffs = new Set<string>();
const liveHandoffListeners = new Set<() => void>();

export function setLiveHandoffActive(tabId: string, active: boolean): void {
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

export function liveOnlyEntries(view: SessionView): readonly SessionEntry[] | null {
	const guest = liveGuest(view);
	return guest?.phase === "live" ? guest.entries : null;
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
