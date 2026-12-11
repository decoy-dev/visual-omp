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

export interface HandoffViewInputs {
	readOnly: boolean;
	busy: boolean;
	hasSessionFile: boolean;
	isLiveHost: boolean;
	liveReady: boolean;
	hasLiveEntries: boolean;
	hasChatEntries: boolean;
}

export function handoffViewInputs(session: SessionController, view: SessionView): HandoffViewInputs {
	const readOnly = view.readOnly;
	const busy = view.working || view.mode === "starting" || view.host?.phase === "restarting";
	if (readOnly || busy) {
		return {
			readOnly,
			busy,
			hasSessionFile: false,
			isLiveHost: false,
			liveReady: false,
			hasLiveEntries: false,
			hasChatEntries: false,
		};
	}
	const live = liveOnlyEntries(view);
	return {
		readOnly,
		busy,
		hasSessionFile: Boolean(view.host?.sessionFile ?? session.sessionFile),
		isLiveHost: Boolean(view.host && view.host.phase !== "exited" && view.mode === "live"),
		liveReady: live !== null,
		hasLiveEntries: (live?.length ?? 0) > 0,
		hasChatEntries: chatEntries(view).length > 0,
	};
}

export function evaluateHandoffEligibility(inputs: HandoffViewInputs, running: boolean): HandoffEligibility {
	if (inputs.readOnly) return { ok: false, reasonKey: "readOnly" };
	if (running) return { ok: false, reasonKey: "alreadyRunning" };
	if (inputs.busy) return { ok: false, reasonKey: "busy" };
	if (inputs.isLiveHost) {
		if (!inputs.liveReady) return { ok: false, reasonKey: "busy" };
		if (!inputs.hasSessionFile || !inputs.hasLiveEntries) return { ok: false, reasonKey: "empty" };
		return { ok: true };
	}
	if (!inputs.hasSessionFile || !inputs.hasChatEntries) return { ok: false, reasonKey: "empty" };
	return { ok: true };
}

export function canHandoffToNewChat(session: SessionController, view = session.getSnapshot()): HandoffEligibility {
	return evaluateHandoffEligibility(handoffViewInputs(session, view), activeLiveHandoffs.has(session.tabId));
}
