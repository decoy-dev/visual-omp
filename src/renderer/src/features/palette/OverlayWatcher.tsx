/**
 * Opens requested omp UI after its native content arrives. Unrequested output never
 * opens a sheet. Command-opened sheets close when their native content disappears.
 */
import { useEffect, useMemo, useRef } from "react";
import { shallow } from "zustand/shallow";
import { useSessionSelection } from "../../shell/hooks";
import { controllerFor, useApp } from "../../state/app";
import type { SessionView } from "../../state/session";
import { autoOpened } from "./TerminalSheet";
import { useTsp } from "../../state/tsp/useTsp";
import { currentPresentationConsumers, currentTabPresentationVisible, subscribePresentationConsumers, usePresentationAvailability, usePresentationClaims, useTabPresentationVisible } from "../../state/tsp/presentation-claims";
import { screenActivity, useScreenActivity } from "../../state/tsp/screen-activity";
import { screenCandidateKey } from "./auto-screen";

function closeAutomaticSheet(tabId: string): void {
	if (autoOpened.tabId !== tabId) return;
	autoOpened.tabId = null;
	if (useApp.getState().terminalTabId === tabId) useApp.getState().closeTerminal();
}

function selectOverlayWatch(view: SessionView | null) {
	const live = view?.mode === "live" && !view.readOnly;
	return {
		mode: view?.mode ?? null,
		live,
		hostId: view?.host?.hostId ?? null,
		generation: view?.host?.generation,
	};
}

function TabWatch({ tabId }: { tabId: string }) {
	const controller = controllerFor(tabId);
	const { mode, live, hostId, generation } = useSessionSelection(controller, selectOverlayWatch, shallow);
	const visible = useTabPresentationVisible(tabId);
	const { snapshot, store } = useTsp(hostId);
	const claims = usePresentationClaims(hostId, snapshot?.epoch);
	const available = usePresentationAvailability(hostId, snapshot?.epoch);
	// Automatic sheet state must not feed back through a card's covered/presented flag.
	// Availability survives that cover; hidden layout ancestors and unmount still release it.
	const nativeConsumers = useMemo(() => currentPresentationConsumers(hostId, snapshot?.epoch), [claims, available, hostId, snapshot?.epoch]);
	const scope = snapshot?.lifecycle === "live" && snapshot.hostId === hostId && snapshot.generation === generation ? snapshot : null;
	const semanticKey = scope ? screenCandidateKey(scope, nativeConsumers) : null;
	const driveVersion = useScreenActivity(scope, "drive");
	const requestVersion = useScreenActivity(scope, "request");
	const currentKey = useRef<() => string | null>(() => null);
	currentKey.current = () => {
		const current = controller?.getSnapshot();
		const latest = store.getSnapshot();
		const app = useApp.getState();
		if (!scope || !current || (current.mode !== "live" && !(current.mode === "starting" && (screenActivity.has(scope, "request") || autoOpened.tabId === tabId))) || current.readOnly || current.host?.hostId !== scope.hostId || current.host.generation !== scope.generation
			|| !latest || latest.lifecycle !== "live" || latest.closing || latest.hostId !== scope.hostId || latest.generation !== scope.generation || latest.epoch !== scope.epoch
			|| app.view !== "chat" || app.activeTabId !== tabId && app.splitTabId !== tabId || !currentTabPresentationVisible(tabId)) return null;
		return screenCandidateKey(latest, currentPresentationConsumers(scope.hostId, scope.epoch));
	};

	useEffect(() => {
		const observe = () => {
			const key = currentKey.current();
			if (key === null) closeAutomaticSheet(tabId);
		};
		const off = [store.subscribe(observe), ...(controller ? [controller.subscribe(observe)] : []), screenActivity.subscribe(observe), subscribePresentationConsumers(observe), useApp.subscribe(observe)];
		observe();
		return () => { for (const stop of off) stop(); };
	}, [store, controller, hostId, generation, snapshot?.epoch, tabId]);

	useEffect(() => {
		const onScreen = currentTabPresentationVisible(tabId);
		let cancelled = false;
		const attempt = () => {
			const latest = store.getSnapshot();
			// Opening waits for this exact native frame's layout claims, including queued handoffs.
			if (cancelled || !scope || !latest || latest.revision !== scope.revision || latest.generation !== scope.generation || latest.epoch !== scope.epoch) return;
			const key = currentKey.current();
			if (key === null) {
				if ((live || mode === "starting") && onScreen && currentTabPresentationVisible(tabId)) screenActivity.consumeRequests(scope, scope.revision);
				closeAutomaticSheet(tabId);
				return;
			}
			if (key !== semanticKey || screenActivity.has(scope, "drive")) return;
			const explicit = screenActivity.allowsRequest(scope, scope.revision, key);
			screenActivity.consumeRequests(scope, scope.revision);
			if (!explicit) return;
			const openTab = useApp.getState().terminalTabId;
			if (openTab && openTab !== tabId) return;
			screenActivity.markOpened(scope);
			if (openTab) return;
			autoOpened.tabId = tabId;
			useApp.getState().openTerminal(tabId);
		};
		attempt();
		return () => { cancelled = true; };
	}, [hostId, tabId, semanticKey, live, mode, visible, driveVersion, requestVersion, snapshot?.revision, scope, store]);

	return null;
}

/** Watches the chats on screen (both halves of a split). */
export function OverlayWatcher() {
	const primary = useApp(state => (state.view === "chat" ? state.activeTabId : null));
	const secondary = useApp(state => (state.view === "chat" ? state.splitTabId : null));
	return (
		<>
			{primary && <TabWatch key={primary} tabId={primary} />}
			{secondary && secondary !== primary && <TabWatch key={secondary} tabId={secondary} />}
		</>
	);
}
