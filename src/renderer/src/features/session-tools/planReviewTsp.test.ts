// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TspNode } from "@shared/tsp";
import type { TspHostSnapshot } from "@shared/tsp-host";
import { TSP_ACTIONS, TSP_PLAN_OPTIONS, TSP_ROLES } from "@shared/tsp/roles";
import type { SessionController, SessionView } from "../../state/session";
import { mountDom, type MountedDom } from "../../../../test/setup-dom";

const state = vi.hoisted(() => {
	const data = {
		tspSnapshot: null as TspHostSnapshot | null,
		tspListeners: new Set<() => void>(),
		sessionView: null as SessionView | null,
		sessionListeners: new Set<() => void>(),
		invoke: vi.fn(),
		openRequestedScreen: vi.fn(),
		hostStore: {
			hostId: "host-1",
			getSnapshot: () => data.tspSnapshot,
			failed: () => false,
			subscribe: (listener: () => void) => {
				data.tspListeners.add(listener);
				return () => {
					data.tspListeners.delete(listener);
				};
			},
		},
		emptyStore: {
			hostId: "",
			getSnapshot: () => null,
			failed: () => false,
			subscribe: () => () => {},
		},
	};
	return data;
});

vi.mock("../../state/tsp/useTsp", () => ({
	useTsp: (hostId: string | null) => {
		const store = hostId ? state.hostStore : state.emptyStore;
		const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
		return {
			snapshot,
			failed: false,
			store,
		};
	},
}));

vi.mock("./drive", () => ({
	openRequestedScreen: state.openRequestedScreen,
}));

import { useTspPlanReview } from "./planReviewTsp";

function setTspSnapshot(next: TspHostSnapshot | null): void {
	state.tspSnapshot = next;
	for (const listener of [...state.tspListeners]) listener();
}

function makeReviewNode(): TspNode {
	return {
		k: "overlay",
		id: "plan-review-1",
		p: { role: TSP_ROLES.planReview, head: "Review Plan" },
		c: [
			{ k: "md", id: "plan-body", p: { role: TSP_ROLES.planBody, text: "Step 1: ship tests" } },
			{
				k: "tabs",
				id: "plan-slider",
				p: {
					role: TSP_ROLES.planStrategy,
					active: "tier-fast",
					items: [
						{ id: "tier-fast", label: "Fast" },
						{ id: "tier-deep", label: "Deep" },
					],
				},
			},
			{
				k: "list",
				id: "plan-options",
				p: { role: TSP_ROLES.planOptions, selected: "opt-exec" },
				c: [
					{ k: "item", id: "opt-exec", p: { key: "opt-exec", label: TSP_PLAN_OPTIONS.execute } },
					{ k: "item", id: "opt-keep", p: { key: "opt-keep", label: TSP_PLAN_OPTIONS.keep } },
				],
			},
			{
				k: "row",
				id: "plan-tools",
				p: { role: TSP_ROLES.planTools },
				c: [{ k: "button", id: "plan-cancel", p: { actions: { click: TSP_ACTIONS.cancel } } }],
			},
		],
	};
}

function makeSaveNode(): TspNode {
	return {
		k: "overlay",
		id: "plan-save-1",
		p: { role: TSP_ROLES.planSave },
		c: [
			{ k: "input", id: "save-input", p: { text: "plans/v090.md" } },
			{ k: "button", id: "save-ok", p: { actions: { click: TSP_ACTIONS.save } } },
			{ k: "button", id: "save-cancel", p: { actions: { click: TSP_ACTIONS.cancel } } },
		],
	};
}

function makeSnapshot(layers: TspNode[], overrides?: Partial<TspHostSnapshot>): TspHostSnapshot {
	return {
		hostId: "host-1",
		generation: 2,
		revision: 1,
		epoch: 7,
		negotiated: true,
		lifecycle: "live",
		documentGeneration: 2,
		failure: null,
		availability: { available: false, reason: "Plan review" },
		surfaces: [
			{
				open: { id: "sf-main", mode: "inline", role: TSP_ROLES.session },
				sequence: 1,
				closed: false,
				suspended: false,
				focus: "plan-review-1",
				settled: [],
				documentGeneration: 2,
				document: {
					k: "col",
					id: "root",
					c: [{ k: "col", id: "layer", c: layers }],
				},
			},
		],
		...overrides,
	};
}

function makeSession(overrides?: Partial<SessionView>): { session: SessionController; update: (next: SessionView) => void } {
	state.sessionView = {
		tabId: "tab-1",
		projectPath: "/tmp/proj",
		sessionFile: null,
		mode: "live",
		readOnly: false,
		working: false,
		error: null,
		queue: [],
		host: { hostId: "host-1", generation: 2, transport: "tsp" },
		...overrides,
	} as SessionView;

	const session = {
		tabId: "tab-1",
		getSnapshot: () => state.sessionView!,
		subscribe: (listener: () => void) => {
			state.sessionListeners.add(listener);
			return () => {
				state.sessionListeners.delete(listener);
			};
		},
	} as unknown as SessionController;

	return {
		session,
		update(next: SessionView) {
			state.sessionView = next;
			for (const listener of [...state.sessionListeners]) listener();
		},
	};
}

describe("useTspPlanReview (A-35)", () => {
	let mounted: MountedDom;
	let latest: ReturnType<typeof useTspPlanReview> | null = null;

	function Harness({ session }: { session: SessionController | null }) {
		latest = useTspPlanReview(session);
		return createElement("div", { "data-has-review": String(latest.review !== null) });
	}

	async function renderHarness(session: SessionController | null) {
		await act(async () => {
			mounted.root.render(createElement(Harness, { session }));
		});
	}

	beforeEach(() => {
		state.tspSnapshot = null;
		state.tspListeners.clear();
		state.sessionListeners.clear();
		state.invoke.mockReset();
		state.openRequestedScreen.mockReset();
		Object.assign(window, { vomp: { platform: "linux", invoke: state.invoke, on: () => () => {} } });
		mounted = mountDom();
		latest = null;
	});

	afterEach(async () => {
		await mounted.unmount();
	});

	it("gates review and savePrompt on live matching TSP snapshots and tracks disabled state", async () => {
		const { session, update } = makeSession();
		state.tspSnapshot = makeSnapshot([makeReviewNode()], { lifecycle: "transitioning" });
		await renderHarness(session);
		expect(latest?.review).toBeNull();
		expect(latest?.savePrompt).toBeNull();

		state.tspSnapshot = makeSnapshot([makeReviewNode()], { generation: 99 });
		await renderHarness(session);
		expect(latest?.review).toBeNull();

		state.tspSnapshot = makeSnapshot([makeReviewNode(), makeSaveNode()], { closing: false });
		await renderHarness(session);
		expect(latest?.review?.id).toBe("plan-review-1");
		expect(latest?.savePrompt?.id).toBe("plan-save-1");
		expect(latest?.disabled).toBe(false);

		await act(async () => {
			update({ ...state.sessionView!, readOnly: true });
		});
		expect(latest?.disabled).toBe(true);
	});

	it("routes native choices directly through native:resolvePlanReview when supported", async () => {
		const { session } = makeSession();
		state.tspSnapshot = makeSnapshot([makeReviewNode()]);
		state.invoke.mockResolvedValueOnce({ ok: true });
		await renderHarness(session);

		const review = latest!.review!;
		await expect(latest!.choose(review, "execute")).resolves.toBe("native");
		expect(state.invoke).toHaveBeenCalledExactlyOnceWith("native:resolvePlanReview", "host-1", 2, {
			reviewId: "plan-review-1",
			choice: "execute",
		});
	});

	it("falls back to host:tsp-event when native:resolvePlanReview is unavailable and resolves once the review closes", async () => {
		const { session } = makeSession();
		state.tspSnapshot = makeSnapshot([makeReviewNode()]);
		state.invoke.mockImplementation(async (channel: string) => {
			if (channel === "native:resolvePlanReview") return { ok: false, reason: "unavailable" };
			if (channel === "host:tsp-event") return undefined;
			throw new Error(`Unexpected channel ${channel}`);
		});
		await renderHarness(session);

		const review = latest!.review!;
		const promise = latest!.choose(review, "execute");
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(state.invoke).toHaveBeenCalledWith("host:tsp-event", "host-1", 2, { ev: "activate", sf: "sf-main", id: "plan-options", item: "opt-exec" }, 7);

		await act(async () => {
			setTspSnapshot(makeSnapshot([]));
		});
		await expect(promise).resolves.toBe("tsp");
	});

	it("rejects without falling back to TSP events when native:resolvePlanReview returns a non-unavailable failure", async () => {
		const { session } = makeSession();
		state.tspSnapshot = makeSnapshot([makeReviewNode()]);
		state.invoke.mockResolvedValueOnce({ ok: false, reason: "stale", message: "Review expired." });
		await renderHarness(session);

		await expect(latest!.choose(latest!.review!, "execute")).rejects.toThrow("Review expired.");
		expect(state.invoke).toHaveBeenCalledTimes(1);
	});

	it("validates tier slider events in send() and resolves answerSave cancel on prompt removal", async () => {
		const { session } = makeSession();
		state.tspSnapshot = makeSnapshot([makeReviewNode()]);
		state.invoke.mockResolvedValue(undefined);
		await renderHarness(session);

		await expect(
			latest!.send({ ev: "select", sf: "sf-main", id: "wrong-slider", item: "tier-deep" }),
		).rejects.toThrow("omp did not offer that plan tier.");

		await latest!.send({ ev: "select", sf: "sf-main", id: "plan-slider", item: "tier-deep" });
		expect(state.invoke).toHaveBeenCalledWith("host:tsp-event", "host-1", 2, { ev: "select", sf: "sf-main", id: "plan-slider", item: "tier-deep" }, 7);

		await act(async () => {
			setTspSnapshot(makeSnapshot([makeReviewNode(), makeSaveNode()]));
		});

		const save = latest!.savePrompt!;
		const saving = latest!.answerSave(save, "cancel");
		await act(async () => {
			await Promise.resolve();
		});
		expect(state.invoke).toHaveBeenCalledWith("host:tsp-event", "host-1", 2, { ev: "action", sf: "sf-main", id: "save-cancel", act: TSP_ACTIONS.cancel }, 7);

		await act(async () => {
			setTspSnapshot(makeSnapshot([makeReviewNode()]));
		});
		await expect(saving).resolves.toBeUndefined();
	});
});
