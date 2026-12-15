/**
 * One mode-status source per chat, shared by session-tools views.
 * Mode status comes from the native snapshot and change events; no painted screen is ever polled.
 */
import { useVisualSnapshot } from "../../state/visualSnapshot";
import type { SessionModes } from "@shared/contracts/native";
import type { SessionController, SessionView } from "../../state/session";
import type { StatusLine } from "./screen";

export interface ScreenSnapshot {
	status: StatusLine | null;
}

const EMPTY: ScreenSnapshot = { status: null };

export function statusWithModes(status: StatusLine | null, modes: SessionModes | null): StatusLine | null {
	if (!modes) return status;
	return {
		model: status?.model ?? null,
		thinking: status?.thinking ?? null,
		plan: modes.plan.status === "inactive" ? "off" : modes.plan.status === "active" ? "on" : "paused",
		goal: modes.goal.status === "inactive" ? "off" : modes.goal.status,
		vibe: modes.vibe.status === "active",
		precise: modes.precise?.status === "active",
		loop: modes.loop.status !== "inactive",
	};
}

class ScreenPoller {
	readonly #session: SessionController;
	readonly #listeners = new Set<() => void>();
	#snapshot: ScreenSnapshot = EMPTY;
	#text = "";
	#scope = "";
	#hostKey = "";
	#lifecycle = 0;
	#nativeRevision = 0;
	#off: (() => void)[] = [];

	constructor(session: SessionController) { this.#session = session; }

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		if (this.#listeners.size === 1) {
			this.#off = [
				this.#session.subscribe(() => this.#reconcile()),
				window.vomp.on("native:changed", event => {
					const view = this.#session.getSnapshot();
					if (view.mode !== "live" || view.host?.hostId !== event.hostId) return;
					this.#nativeRevision++;
					this.#publish(event.snapshot.modes);
				}),
			];
			this.#reconcile(true);
		}
		return () => {
			this.#listeners.delete(listener);
			if (this.#listeners.size === 0) {
				this.#lifecycle++;
				for (const off of this.#off) off();
				this.#off = [];
			}
		};
	};

	getSnapshot = (): ScreenSnapshot => this.#snapshot;

	#identity(view: SessionView): string { return `${view.host?.hostId ?? ""}:${view.host?.generation ?? ""}`; }
	#reconcile(force = false): void {
		const view = this.#session.getSnapshot();
		const hostKey = this.#identity(view);
		const scope = `${hostKey}:${view.mode}`;
		if (!force && scope === this.#scope) return;
		this.#scope = scope;
		this.#lifecycle++;
		if (hostKey !== this.#hostKey) {
			this.#hostKey = hostKey;
			this.#nativeRevision++;
			this.#text = "";
			if (this.#snapshot !== EMPTY) { this.#snapshot = EMPTY; for (const listener of this.#listeners) listener(); }
		}
		if (view.mode !== "live" || !this.#session.hostId) return;
		void this.refresh();
	}
	#publish(modes: SessionModes | null): void {
		const text = JSON.stringify(modes);
		if (text === this.#text) return;
		this.#text = text;
		this.#snapshot = { status: statusWithModes(null, modes) };
		for (const listener of this.#listeners) listener();
	}

	/** Refresh native mode facts from the hosted omp snapshot. */
	async refresh(): Promise<ScreenSnapshot> {
		const view = this.#session.getSnapshot();
		const hostId = this.#session.hostId;
		if (view.mode !== "live" || !hostId) return this.#snapshot;
		const identity = this.#identity(view);
		const lifecycle = this.#lifecycle;
		const current = () => lifecycle === this.#lifecycle && this.#session.getSnapshot().mode === "live" && this.#identity(this.#session.getSnapshot()) === identity;
		const nativeRevision = this.#nativeRevision;
		const native = await window.vomp.invoke("native:snapshot", hostId).catch(() => null);
		if (native && current() && nativeRevision === this.#nativeRevision) this.#publish(native.modes);
		return this.#snapshot;
	}
}

const pollers = new WeakMap<SessionController, ScreenPoller>();

export function screenPoller(session: SessionController): ScreenPoller {
	let poller = pollers.get(session);
	if (!poller) {
		poller = new ScreenPoller(session);
		pollers.set(session, poller);
	}
	return poller;
}

/** Live omp mode status driven by native change events. */
export function useOmpScreen(session: SessionController): ScreenSnapshot {
	const poller = screenPoller(session);
	return useVisualSnapshot(poller.subscribe, poller.getSnapshot);
}

/** Subscribe a React view to a chat's SessionView. */
export function useSessionView(session: SessionController): SessionView {
	return useVisualSnapshot(session.subscribe, session.getSnapshot);
}
