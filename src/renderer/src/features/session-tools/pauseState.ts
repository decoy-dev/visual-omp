import { TSP_ACTIONS } from "@shared/tsp/constants";
import { pauseOverlay, type TspPauseOverlay } from "@shared/tsp/pause";
import type { TspHostSnapshot } from "@shared/tsp-host";
import { useMemo } from "react";
import { create } from "zustand";
import { shallow } from "zustand/shallow";
import { toast } from "@/ui";
import { i18n } from "../../i18n";
import { useApp } from "../../state/app";
import type { SessionController, SessionView } from "../../state/session";
import { tspHost } from "../../state/tsp/hosts";
import { useTsp } from "../../state/tsp/useTsp";
import { useVisualSelection } from "../../state/visualSnapshot";
import { waitForNodeToLeave } from "./ompDialogTsp";

const noopSubscribe = () => () => {};
const nullSnapshot = (): SessionView | null => null;
const EMPTY_HOST = { hostId: null as string | null, generation: undefined as number | undefined };
const inFlightTabs = new Set<string>();
const PAUSE_WAIT_MESSAGES = {
	timeout: "omp screen: omp has not closed the pause overlay yet.",
	abort: "omp screen: Resuming from pause was interrupted.",
} as const;

export interface LivePauseTarget {
	snapshot: TspHostSnapshot;
	target: TspPauseOverlay;
}

function selectPauseHost(view: SessionView | null) {
	if (!view || view.mode !== "live" || !view.host || view.host.phase === "exited") return EMPTY_HOST;
	return { hostId: view.host.hostId, generation: view.host.generation };
}

function pauseTargetFromSnapshot(snapshot: TspHostSnapshot | null, hostId: string | null, generation: number | undefined): LivePauseTarget | null {
	if (!snapshot || !hostId || snapshot.hostId !== hostId || snapshot.generation !== generation || snapshot.lifecycle !== "live" || snapshot.closing) {
		return null;
	}
	const surfaces = snapshot.surfaces.filter(surface => surface.documentGeneration === generation);
	const target = pauseOverlay(surfaces);
	return target ? { snapshot, target } : null;
}

/** Read omp's active `/pause` TSP overlay for a live session, if open. */
export function livePauseTarget(session: SessionController): LivePauseTarget | null {
	if (typeof session.getSnapshot !== "function") return null;
	const { hostId, generation } = selectPauseHost(session.getSnapshot());
	if (!hostId) return null;
	return pauseTargetFromSnapshot(tspHost(hostId).getSnapshot(), hostId, generation);
}

/** Subscribe to omp's active `/pause` TSP overlay for a live session. */
export function useLivePauseOverlay(session: SessionController): LivePauseTarget | null {
	const subscribe = typeof session.subscribe === "function" ? session.subscribe : noopSubscribe;
	const getSnapshot = typeof session.getSnapshot === "function" ? session.getSnapshot : nullSnapshot;
	const { hostId, generation } = useVisualSelection(subscribe, getSnapshot, selectPauseHost, shallow);
	const { snapshot } = useTsp(hostId);
	return useMemo(() => pauseTargetFromSnapshot(snapshot, hostId, generation), [snapshot, hostId, generation]);
}

export const usePausedChats = create<{
	byTab: Record<string, boolean>;
	pendingByTab: Record<string, boolean>;
	setPaused(tabId: string, paused: boolean): void;
	setPending(tabId: string, pending: boolean): void;
}>(set => ({
	byTab: {},
	pendingByTab: {},
	setPaused(tabId, paused) {
		set(state => {
			if (Boolean(state.byTab[tabId]) === paused) return state;
			if (!paused) {
				const { [tabId]: _removed, ...rest } = state.byTab;
				return { byTab: rest };
			}
			return { byTab: { ...state.byTab, [tabId]: true } };
		});
	},
	setPending(tabId, pending) {
		set(state => {
			if (Boolean(state.pendingByTab[tabId]) === pending) return state;
			if (!pending) {
				const { [tabId]: _removed, ...rest } = state.pendingByTab;
				return { pendingByTab: rest };
			}
			return { pendingByTab: { ...state.pendingByTab, [tabId]: true } };
		});
	},
}));

if (typeof useApp?.subscribe === "function") {
	useApp.subscribe((state, previous) => {
		if (state.tabs === previous.tabs) return;
		const openIds = new Set(state.tabs.map(tab => tab.id));
		const current = usePausedChats.getState();
		const hasStalePaused = Object.keys(current.byTab).some(id => !openIds.has(id));
		const hasStalePending = Object.keys(current.pendingByTab).some(id => !openIds.has(id));
		if (!hasStalePaused && !hasStalePending) return;
		usePausedChats.setState(prev => ({
			byTab: Object.fromEntries(Object.entries(prev.byTab).filter(([id]) => openIds.has(id))),
			pendingByTab: Object.fromEntries(Object.entries(prev.pendingByTab).filter(([id]) => openIds.has(id))),
		}));
	});
}

/** Toggle omp's `/pause` freeze state for a chat session. */
export async function toggleChatPause(session: SessionController): Promise<void> {
	const view = session.getSnapshot();
	if (view.readOnly) {
		toast({ tone: "warn", message: i18n.t("session:pause.readOnly") });
		return;
	}
	if (inFlightTabs.has(session.tabId)) return;
	inFlightTabs.add(session.tabId);
	usePausedChats.getState().setPending(session.tabId, true);
	const livePause = livePauseTarget(session);
	const prev = Boolean(usePausedChats.getState().byTab[session.tabId]) || livePause !== null;
	const next = !prev;
	try {
		if (!next && livePause && typeof window.vomp?.invoke === "function") {
			const { snapshot, target } = livePause;
			const abort = new AbortController();
			const left = waitForNodeToLeave(
				tspHost(snapshot.hostId),
				snapshot,
				target.surface.open.id,
				target.overlay.id,
				abort.signal,
				8000,
				PAUSE_WAIT_MESSAGES,
			);
			try {
				if (target.resumeButton) {
					await window.vomp.invoke(
						"host:tsp-event",
						snapshot.hostId,
						snapshot.generation,
						{ ev: "action", sf: target.surface.open.id, id: target.resumeButton.id, act: TSP_ACTIONS.resume },
						snapshot.epoch,
					);
				} else {
					await window.vomp.invoke("host:keys", snapshot.hostId, "escape", snapshot.generation, snapshot.epoch);
				}
				await left;
			} catch (error) {
				abort.abort();
				void left.catch(() => {});
				throw error;
			}
		} else {
			if (view.mode !== "live") await session.whenLive();
			await session.command("/pause");
		}
		usePausedChats.getState().setPaused(session.tabId, next);
		toast({ tone: "info", message: i18n.t(next ? "session:pause.pausedToast" : "session:pause.resumedToast") });
	} catch (error) {
		// If the pause overlay already closed externally before the resume event landed, clear state instead of restoring a ghost banner.
		if (!next && livePause && livePauseTarget(session) === null) {
			usePausedChats.getState().setPaused(session.tabId, false);
			toast({ tone: "info", message: i18n.t("session:pause.resumedToast") });
			return;
		}
		usePausedChats.getState().setPaused(session.tabId, prev);
		toast({
			tone: "err",
			message: i18n.t("session:pause.failed"),
			description: error instanceof Error ? error.message : String(error),
		});
	} finally {
		inFlightTabs.delete(session.tabId);
		usePausedChats.getState().setPending(session.tabId, false);
	}
}
