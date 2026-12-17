import { Play } from "@phosphor-icons/react";
import type { TspHostSnapshot } from "@shared/tsp-host";
import { TSP_ACTIONS } from "@shared/tsp/constants";
import { nodeHasLeft } from "@shared/tsp/dialogs";
import { wrappedOfferOverlay, type TspWrappedOfferOverlay } from "@shared/tsp/wrapped";
import { useEffect, useMemo, useRef, useState } from "react";
import { shallow } from "zustand/shallow";
import { Button, Notice, toast } from "@/ui";
import { useDeferredTranslation } from "../../i18n";
import type { ChatSlotProps } from "../../registry/slots";
import { useSessionSelection } from "../../shell/hooks";
import { useApp } from "../../state/app";
import type { SessionView } from "../../state/session";
import { tspHost, type TspHostSource } from "../../state/tsp/hosts";
import { usePresentationClaim } from "../../state/tsp/presentation-claims";
import { screenActivity } from "../../state/tsp/screen-activity";
import { useTsp } from "../../state/tsp/useTsp";
import { waitForNodeToLeave } from "./ompDialogTsp";

const EMPTY_HOST = { hostId: null as string | null, generation: undefined as number | undefined };

function selectWrappedHost(view: SessionView | null) {
	if ((view?.mode !== "live" && view?.mode !== "starting") || !view.host || view.host.phase === "exited") return EMPTY_HOST;
	return { hostId: view.host.hostId, generation: view.host.generation };
}

interface LiveWrappedTarget {
	snapshot: TspHostSnapshot;
	target: TspWrappedOfferOverlay;
}

function createWrappedOpenWaiter(
	store: Pick<TspHostSource, "getSnapshot" | "subscribe">,
	scope: Pick<TspHostSnapshot, "hostId" | "generation" | "epoch">,
	tabId: string,
	signal?: AbortSignal,
): { waitAfterOfferLeft(timeoutMs?: number): Promise<void>; dispose(): void } {
	const { promise, resolve } = Promise.withResolvers<void>();
	let done = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let offHost = () => {};
	let offApp = () => {};
	const finish = () => {
		if (done) return;
		done = true;
		clearTimeout(timer);
		offHost();
		offApp();
		signal?.removeEventListener("abort", finish);
		resolve();
	};
	const check = () => {
		if (useApp.getState().terminalTabId === tabId) { finish(); return; }
		const snap = store.getSnapshot();
		if (snap && (snap.hostId !== scope.hostId || snap.generation !== scope.generation || snap.epoch !== scope.epoch || snap.lifecycle !== "live" || snap.closing)) {
			finish();
		}
	};
	offHost = store.subscribe(check);
	offApp = useApp.subscribe(check);
	signal?.addEventListener("abort", finish, { once: true });
	check();
	return {
		waitAfterOfferLeft(timeoutMs = 3000) {
			check();
			if (!done && timer === undefined) timer = setTimeout(finish, timeoutMs);
			return promise;
		},
		dispose: finish,
	};
}

/** Banner pinned above the composer when omp opens its seasonal Wrapped startup offer. */
export function WrappedOfferBanner({ session }: ChatSlotProps) {
	const { t } = useDeferredTranslation("sessionDialogs");
	const { hostId, generation } = useSessionSelection(session, selectWrappedHost, shallow);
	const readOnly = useSessionSelection(session, view => view?.readOnly ?? false);
	const { snapshot } = useTsp(hostId);
	const covered = useApp(state => !!state.terminalTabId || !!state.sheet);
	const [pendingAction, setPendingAction] = useState<"play" | "later" | null>(null);
	const pendingRef = useRef(false);
	const mountedAbortRef = useRef<AbortController | null>(null);

	useEffect(() => {
		const controller = new AbortController();
		mountedAbortRef.current = controller;
		return () => controller.abort();
	}, []);

	const liveWrapped = useMemo<LiveWrappedTarget | null>(() => {
		if (!snapshot || !hostId || snapshot.hostId !== hostId || snapshot.generation !== generation || snapshot.lifecycle !== "live" || snapshot.closing) {
			return null;
		}
		const surfaces = snapshot.surfaces.filter(surface => surface.documentGeneration === generation);
		const target = wrappedOfferOverlay(surfaces);
		return target ? { snapshot, target } : null;
	}, [snapshot, hostId, generation]);

	usePresentationClaim(
		liveWrapped ? {
			hostId: liveWrapped.snapshot.hostId,
			epoch: liveWrapped.snapshot.epoch,
			surfaceId: liveWrapped.target.surface.open.id,
			nodeId: liveWrapped.target.overlay.id,
		} : null,
		!covered,
		true,
	);

	if (!liveWrapped) return null;

	const respond = async (accept: boolean) => {
		if (pendingRef.current || readOnly) return;
		const { snapshot: snap, target } = liveWrapped;
		const choice = accept ? "play" : "later";
		pendingRef.current = true;
		setPendingAction(choice);
		const abort = new AbortController();
		const mountedSignal = mountedAbortRef.current?.signal;
		const onUnmount = () => abort.abort();
		mountedSignal?.addEventListener("abort", onUnmount, { once: true });
		const releaseRequest = accept ? screenActivity.hold(snap, "request") : null;
		const waiter = accept ? createWrappedOpenWaiter(tspHost(snap.hostId), snap, session.tabId, abort.signal) : null;
		const left = waitForNodeToLeave(
			tspHost(snap.hostId),
			snap,
			target.surface.open.id,
			target.overlay.id,
			abort.signal,
			8000,
			{
				timeout: accept ? "omp screen: omp has not started Wrapped yet." : "omp screen: omp has not closed the Wrapped offer yet.",
				abort: accept ? "omp screen: Opening omp Wrapped was interrupted." : "omp screen: Closing omp Wrapped was interrupted.",
			},
		);
		void left.catch(() => {});
		try {
			const button = accept ? target.playButton : target.laterButton;
			if (button) {
				await window.vomp.invoke(
					"host:tsp-event",
					snap.hostId,
					snap.generation,
					{ ev: "action", sf: target.surface.open.id, id: button.id, act: accept ? TSP_ACTIONS.play : TSP_ACTIONS.later },
					snap.epoch,
				);
			} else {
				await window.vomp.invoke("host:keys", snap.hostId, accept ? "\r" : "escape", snap.generation, snap.epoch);
			}
			await left;
			if (waiter) await waiter.waitAfterOfferLeft(3000);
		} catch (error) {
			abort.abort();
			const latest = tspHost(snap.hostId).getSnapshot();
			const offerGone = !latest
				|| latest.hostId !== snap.hostId
				|| latest.generation !== snap.generation
				|| latest.epoch !== snap.epoch
				|| latest.lifecycle !== "live"
				|| nodeHasLeft(latest.surfaces, target.surface.open.id, target.overlay.id);
			if (!offerGone && !mountedSignal?.aborted) {
				toast({
					tone: "err",
					message: t("wrapped.failed"),
					description: error instanceof Error ? error.message : String(error),
				});
			}
		} finally {
			waiter?.dispose();
			releaseRequest?.();
			mountedSignal?.removeEventListener("abort", onUnmount);
			pendingRef.current = false;
			if (!mountedSignal?.aborted) setPendingAction(null);
		}
	};

	const { title, teaser } = liveWrapped.target;
	return (
		<div className="mx-auto w-full max-w-[calc(var(--chat-max)+48px)] px-6 pb-2">
			<Notice
				tone="info"
				actions={
					<>
						<Button
							size="sm"
							variant="ghost"
							loading={pendingAction === "later"}
							disabled={pendingAction !== null || readOnly}
							onClick={() => void respond(false)}
						>
							{t("wrapped.later")}
						</Button>
						<Button
							size="sm"
							variant="primary"
							icon={<Play />}
							loading={pendingAction === "play"}
							disabled={pendingAction !== null || readOnly}
							onClick={() => void respond(true)}
						>
							{t("wrapped.play")}
						</Button>
					</>
				}
			>
				<span className="font-medium text-fg">{title || t("wrapped.fallbackTitle")}</span>
				{teaser && <>{" "}<span className="text-fg-muted">{teaser}</span></>}
			</Notice>
		</div>
	);
}
