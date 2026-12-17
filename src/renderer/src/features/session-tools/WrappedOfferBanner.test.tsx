// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { TspNode } from "@shared/tsp";
import type { TspHostSnapshot } from "@shared/tsp-host";
import { tspHostPatch, type TspHostPatch } from "@shared/tsp/patch";
import { TSP_ROLES } from "@shared/tsp/roles";
import { i18n } from "../../i18n";
import { controllerFor, useApp } from "../../state/app";
import { SessionController, type SessionView } from "../../state/session";
import { presentationClaims } from "../../state/tsp/presentation-claims";
import { screenActivity } from "../../state/tsp/screen-activity";
import { clearToasts, useToasts } from "../../ui";
import { TooltipProvider } from "../../ui/Tooltip";
import { OverlayWatcher } from "../palette/OverlayWatcher";
import { autoOpened } from "../palette/TerminalSheet";
import { WrappedOfferBanner } from "./WrappedOfferBanner";

let root: Root;
let element: HTMLDivElement;
let controller: SessionController;
let view: SessionView;
let snapshot: TspHostSnapshot;
let hostId: string;
let tabId: string;
const hostListeners = new Set<(patch: TspHostPatch) => void>();
const sessionListeners = new Set<() => void>();
const originalVomp = window.vomp;

function offerNode(includeButtons = true): TspNode {
	return {
		id: "layer.wrapped",
		k: "overlay",
		p: { role: TSP_ROLES.wrapped, anchor: "top", size: "md" },
		c: [{
			id: "offer",
			k: "col",
			p: { role: "omp.wrapped.offer" },
			c: [
				{ id: "offer/shimmer", k: "shimmer", p: { text: "✦ Your omp Wrapped 2026 is ready" } },
				{ id: "offer/teaser", k: "text", p: { tone: "muted", text: "240 prompts across 28 days" } },
				...(includeButtons ? [
					{ id: "offer/later", k: "button" as const, p: { role: "omp.btn", text: "Not now", actions: { click: "later" } } },
					{ id: "offer/play", k: "button" as const, p: { role: "omp.btn", text: "Play", actions: { click: "play" } } },
				] : []),
			],
		}],
	};
}

function appScreenNode(): TspNode {
	return {
		id: "layer.screen",
		k: "overlay",
		p: { role: TSP_ROLES.appScreen, size: "full" },
		c: [{ id: "hero", k: "text", p: { role: "omp.title", text: "240" } }],
	};
}

function makeSnapshot(layerChildren: TspNode[], revision = 1): TspHostSnapshot {
	return {
		hostId,
		generation: 1,
		epoch: 1,
		revision,
		negotiated: true,
		lifecycle: "live",
		documentGeneration: 1,
		failure: null,
		availability: {
			available: layerChildren.length === 0,
			reason: layerChildren.length ? "Dismiss or play omp Wrapped before sending a message." : null,
		},
		surfaces: [{
			documentGeneration: 1,
			open: { id: "s:1", mode: "inline", role: TSP_ROLES.session },
			sequence: revision,
			closed: false,
			suspended: false,
			focus: null,
			settled: [],
			document: {
				id: "s:1",
				k: "col",
				c: [{ id: "layer", k: "col", c: layerChildren }],
			},
		}],
	};
}

function publishSnapshot(next: TspHostSnapshot) {
	const previous = snapshot;
	snapshot = next;
	for (const listener of hostListeners) listener(tspHostPatch(previous, next));
}

beforeAll(async () => {
	await i18n.loadNamespaces("sessionDialogs");
});

describe("WrappedOfferBanner", () => {
	let invokeMock: ReturnType<typeof vi.fn>;

	beforeEach(async () => {
		Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
		hostListeners.clear();
		sessionListeners.clear();
		hostId = `wrapped-${crypto.randomUUID()}`;
		snapshot = makeSnapshot([offerNode(true)], 1);
		invokeMock = vi.fn(async (channel: string) => (channel === "host:tsp-snapshot" ? snapshot : undefined));
		Object.defineProperty(window, "vomp", {
			configurable: true,
			writable: true,
			value: {
				platform: "darwin",
				invoke: invokeMock,
				on: (channel: string, listener: (patch: TspHostPatch) => void) => {
					if (channel === "host:tsp-patch") hostListeners.add(listener);
					return () => hostListeners.delete(listener);
				},
			},
		});
		vi.spyOn(SessionController.prototype, "ensureLive").mockResolvedValue(undefined);
		useApp.setState({ tabs: [], activeTabId: null, splitTabId: null, terminalTabId: null, sheet: null, view: "chat" });
		tabId = (await useApp.getState().newChat("/tmp/vomp-wrapped"))!;
		controller = controllerFor(tabId)!;
		view = {
			...controller.getSnapshot(),
			mode: "live",
			working: false,
			readOnly: false,
			host: { hostId, generation: 1, transport: "tsp", phase: "live", cols: 110, rows: 32 },
		} as SessionView;
		vi.spyOn(controller, "getSnapshot").mockImplementation(() => view);
		vi.spyOn(controller, "subscribe").mockImplementation(listener => {
			sessionListeners.add(listener);
			return () => sessionListeners.delete(listener);
		});
		element = document.createElement("div");
		document.body.append(element);
		root = createRoot(element);
		await act(async () => {
			root.render(createElement(TooltipProvider, null, createElement(Fragment, null,
				createElement(OverlayWatcher),
				createElement(WrappedOfferBanner, { session: controller }),
			)));
		});
		await vi.waitFor(() => expect(presentationClaims.getSnapshot()).toHaveLength(1));
	});

	afterEach(async () => {
		await act(async () => root.unmount());
		await useApp.getState().closeTab(tabId);
		useApp.setState({ terminalTabId: null });
		autoOpened.tabId = null;
		element.remove();
		window.vomp = originalVomp;
		vi.restoreAllMocks();
	});

	it("claims omp.overlay.wrapped without auto-opening TerminalSheet and dismisses on Not now", async () => {
		expect(element.textContent).toContain("✦ Your omp Wrapped 2026 is ready");
		expect(element.textContent).toContain("240 prompts across 28 days");
		expect(useApp.getState().terminalTabId).toBeNull();

		invokeMock.mockImplementation(async (channel: string) => {
			if (channel === "host:tsp-snapshot") return snapshot;
			if (channel === "host:tsp-event") {
				queueMicrotask(() => publishSnapshot(makeSnapshot([], 2)));
			}
			return undefined;
		});

		const laterBtn = [...element.querySelectorAll("button")].find(btn => btn.textContent?.includes("Not now"))!;
		await act(async () => { laterBtn.click(); });

		expect(invokeMock).toHaveBeenCalledWith(
			"host:tsp-event",
			hostId,
			1,
			{ ev: "action", sf: "s:1", id: "offer/later", act: "later" },
			1,
		);
		expect(element.textContent).toBe("");
		expect(useApp.getState().terminalTabId).toBeNull();
	});

	it("falls back to Escape when Not now button is absent", async () => {
		await act(async () => { publishSnapshot(makeSnapshot([offerNode(false)], 2)); });
		invokeMock.mockImplementation(async (channel: string) => {
			if (channel === "host:tsp-snapshot") return snapshot;
			if (channel === "host:keys") {
				queueMicrotask(() => publishSnapshot(makeSnapshot([], 3)));
			}
			return undefined;
		});

		const laterBtn = [...element.querySelectorAll("button")].find(btn => btn.textContent?.includes("Not now"))!;
		await act(async () => { laterBtn.click(); });
		expect(invokeMock).toHaveBeenCalledWith("host:keys", hostId, "escape", 1, 1);
		expect(element.textContent).toBe("");
	});

	it("requests omp screen, plays Wrapped via Play action, opens TerminalSheet, and releases request lease", async () => {
		let sawRequestDuringEvent = false;
		invokeMock.mockImplementation(async (channel: string) => {
			if (channel === "host:tsp-snapshot") return snapshot;
			if (channel === "host:tsp-event") {
				sawRequestDuringEvent = screenActivity.has(snapshot, "request");
				queueMicrotask(() => {
					publishSnapshot(makeSnapshot([appScreenNode()], 2));
				});
			}
			return undefined;
		});

		const playBtn = [...element.querySelectorAll("button")].find(btn => btn.textContent?.includes("Play"))!;
		await act(async () => { playBtn.click(); });

		expect(sawRequestDuringEvent).toBe(true);
		expect(invokeMock).toHaveBeenCalledWith(
			"host:tsp-event",
			hostId,
			1,
			{ ev: "action", sf: "s:1", id: "offer/play", act: "play" },
			1,
		);
		await vi.waitFor(() => expect(useApp.getState().terminalTabId).toBe(tabId));
		expect(element.textContent).toBe("");
		expect(screenActivity.has(snapshot, "request")).toBe(false);
	});

	it("shows the banner during mode: starting, keeps TerminalSheet closed, and dismisses cleanly", async () => {
		view = {
			...view,
			mode: "starting",
			host: { ...view.host!, phase: "starting" },
		} as SessionView;
		await act(async () => {
			root.render(createElement(TooltipProvider, null, createElement(Fragment, null,
				createElement(OverlayWatcher),
				createElement(WrappedOfferBanner, { key: "starting-mode", session: controller }),
			)));
		});
		await vi.waitFor(() => expect(element.textContent).toContain("✦ Your omp Wrapped 2026 is ready"));
		expect(useApp.getState().terminalTabId).toBeNull();

		invokeMock.mockImplementation(async (channel: string) => {
			if (channel === "host:tsp-snapshot") return snapshot;
			if (channel === "host:tsp-event") {
				queueMicrotask(() => publishSnapshot(makeSnapshot([], 2)));
			}
			return undefined;
		});

		const laterBtn = [...element.querySelectorAll("button")].find(btn => btn.textContent?.includes("Not now"))!;
		await act(async () => { laterBtn.click(); });

		expect(invokeMock).toHaveBeenCalledWith(
			"host:tsp-event",
			hostId,
			1,
			{ ev: "action", sf: "s:1", id: "offer/later", act: "later" },
			1,
		);
		expect(element.textContent).toBe("");
		expect(useApp.getState().terminalTabId).toBeNull();
	});

	it("aborts cleanly on unmount during Play without pushing an error toast", async () => {
		clearToasts();
		let toasts: ReturnType<typeof useToasts> = [];
		function ToastSpy() {
			toasts = useToasts();
			return null;
		}
		const toastEl = document.createElement("div");
		document.body.append(toastEl);
		const toastRoot = createRoot(toastEl);
		try {
			await act(async () => {
				toastRoot.render(createElement(ToastSpy));
			});
			let rejectEvent!: (err: Error) => void;
			invokeMock.mockImplementation((channel: string) => {
				if (channel === "host:tsp-snapshot") return Promise.resolve(snapshot);
				if (channel === "host:tsp-event") {
					return new Promise((_, reject) => {
						rejectEvent = reject;
					});
				}
				return Promise.resolve(undefined);
			});

			const playBtn = [...element.querySelectorAll("button")].find(btn => btn.textContent?.includes("Play"))!;
			let clickPromise!: Promise<void>;
			await act(async () => {
				clickPromise = Promise.resolve().then(() => {
					playBtn.click();
				});
			});
			await clickPromise;
			await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledWith(
				"host:tsp-event",
				hostId,
				1,
				{ ev: "action", sf: "s:1", id: "offer/play", act: "play" },
				1,
			));

			await act(async () => {
				root.unmount();
			});
			root = createRoot(element);

			await act(async () => {
				rejectEvent(new Error("late tsp failure"));
				await Promise.resolve();
				await Promise.resolve();
			});

			expect(toasts).toEqual([]);
			expect(screenActivity.has(snapshot, "request")).toBe(false);
		} finally {
			await act(async () => { toastRoot.unmount(); });
			toastEl.remove();
			clearToasts();
		}
	});
});
