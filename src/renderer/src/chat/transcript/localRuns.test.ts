// @vitest-environment happy-dom
import { act, createElement, useCallback } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { TspNode } from "@shared/tsp";
import type { TspHostSnapshot } from "@shared/tsp-host";
import { TspDocumentStore } from "@shared/tsp/document";
import { tspHostPatch, type TspHostPatch } from "@shared/tsp/patch";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useTspSelection } from "../../state/tsp/useTsp";
import { nativeRuns, sameUserRunSlice, selectUserRunSlice } from "./localRuns";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function userBashNode(id: string, status: "running" | "done" = "done", output = "ok\n"): TspNode {
	return {
		id,
		k: "tool",
		p: { role: "omp.bash", name: "bash", title: "Bash", command: "echo hi", status },
		c: [{
			id: `${id}-run`,
			k: "col",
			p: { role: "omp.run" },
			c: [
				{ id: `${id}-in`, k: "code", p: { role: "omp.tool.bash.command", text: "echo hi" } },
				{ id: `${id}-out`, k: "ansi", p: { role: "omp.tool.bash.output", text: output } },
			],
		}],
	};
}

function makeSnapshot(
	revision: number,
	mainChildren: TspNode[],
	overrides: Partial<TspHostSnapshot> = {},
): TspHostSnapshot {
	return {
		hostId: "local-runs-host",
		generation: 1,
		revision,
		epoch: 1,
		lifecycle: "live",
		documentGeneration: 1,
		negotiated: true,
		failure: null,
		availability: { available: true, reason: null },
		surfaces: [{
			open: { id: "session", mode: "inline", role: "omp.session" },
			documentGeneration: 1,
			sequence: revision,
			closed: false,
			suspended: false,
			focus: null,
			settled: [],
			document: {
				id: "session",
				k: "col",
				c: [
					{ id: "main", k: "col", c: mainChildren },
					{ id: "dock", k: "col", c: [{ id: "working", k: "text", p: { role: "omp.working", text: `tick ${revision}` } }] },
				],
			},
		}],
		...overrides,
	};
}

describe("selectUserRunSlice and sameUserRunSlice structural sharing", () => {
	it("stays equal across TspDocumentStore patches to unrelated assistant and dock nodes", () => {
		const store = new TspDocumentStore();
		const settledRun = userBashNode("run-1", "done", "hello\n");
		const initial = makeSnapshot(1, [
			settledRun,
			{ id: "assistant-1", k: "text", p: { role: "omp.assistant", text: "Chunk 1" } },
		]);
		store.accept(initial);
		const firstSlice = selectUserRunSlice(store.getSnapshot(), "local-runs-host", 1);
		expect(firstSlice.nodes).toHaveLength(1);

		let previous = initial;
		for (let rev = 2; rev <= 10; rev++) {
			const next = makeSnapshot(rev, [
				settledRun,
				{ id: "assistant-1", k: "text", p: { role: "omp.assistant", text: `Chunk ${rev}` } },
			]);
			store.apply(tspHostPatch(previous, next));
			previous = next;
			const nextSlice = selectUserRunSlice(store.getSnapshot(), "local-runs-host", 1);
			expect(sameUserRunSlice(firstSlice, nextSlice)).toBe(true);
		}
	});

	it("returns unequal when a user-run node is added, updated, removed, or host scope changes", () => {
		const empty = selectUserRunSlice(makeSnapshot(1, [{ id: "a", k: "text", p: { role: "omp.assistant", text: "hi" } }]), "local-runs-host", 1);
		const added = selectUserRunSlice(makeSnapshot(2, [userBashNode("run-1", "running", "")]), "local-runs-host", 1);
		expect(sameUserRunSlice(empty, added)).toBe(false);

		const updated = selectUserRunSlice(makeSnapshot(3, [userBashNode("run-1", "done", "done\n")]), "local-runs-host", 1);
		expect(sameUserRunSlice(added, updated)).toBe(false);

		const removed = selectUserRunSlice(makeSnapshot(4, []), "local-runs-host", 1);
		expect(sameUserRunSlice(updated, removed)).toBe(false);

		const epochChanged = selectUserRunSlice(makeSnapshot(5, [], { epoch: 2 }), "local-runs-host", 1);
		expect(sameUserRunSlice(removed, epochChanged)).toBe(false);

		const lifecycleChanged = selectUserRunSlice(makeSnapshot(6, [userBashNode("run-1", "done")], { lifecycle: "transitioning" }), "local-runs-host", 1);
		expect(sameUserRunSlice(updated, lifecycleChanged)).toBe(false);

		// Empty nativeRuns retains referential stability across matching scopes.
		const proj1 = nativeRuns(removed, []);
		const proj2 = nativeRuns(removed, [], proj1);
		expect(proj2).toBe(proj1);
		expect(proj2.runs).toHaveLength(0);
	});
});

describe("useTspSelection user-run isolation", () => {
	let container: HTMLDivElement;
	let root: Root;
	let onPatch: ((patch: TspHostPatch) => void) | null;
	let snapshotRead: PromiseWithResolvers<TspHostSnapshot | null> | null;
	let previousVomp: PropertyDescriptor | undefined;

	beforeEach(() => {
		onPatch = null;
		snapshotRead = null;
		previousVomp = Object.getOwnPropertyDescriptor(window, "vomp");
		Object.defineProperty(window, "vomp", {
			configurable: true,
			value: {
				platform: "darwin",
				on: (channel: string, listener: (patch: TspHostPatch) => void) => {
					if (channel === "host:tsp-patch") onPatch = listener;
					return () => { onPatch = null; };
				},
				invoke: (channel: string) => {
					if (channel !== "host:tsp-snapshot") return Promise.resolve(null);
					snapshotRead = Promise.withResolvers<TspHostSnapshot | null>();
					return snapshotRead.promise;
				},
			},
		});
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		if (previousVomp) Object.defineProperty(window, "vomp", previousVomp);
		else Reflect.deleteProperty(window, "vomp");
	});

	it("causes zero re-renders across 20 unrelated TSP patches and re-renders once when a user run updates", async () => {
		let renders = 0;
		let latestCount = -1;
		const hostId = "use-tsp-selection-isolation";

		function Watcher() {
			renders++;
			const select = useCallback(
				(snapshot: TspHostSnapshot | null) => selectUserRunSlice(snapshot, hostId, 1),
				[],
			);
			const slice = useTspSelection(hostId, select, sameUserRunSlice);
			latestCount = slice.nodes.length;
			return createElement("div", null, String(slice.nodes.length));
		}

		act(() => root.render(createElement(Watcher)));
		const base = makeSnapshot(1, [{ id: "a", k: "text", p: { role: "omp.assistant", text: "Start" } }], { hostId });
		await act(async () => {
			snapshotRead!.resolve(base);
			await snapshotRead!.promise;
		});

		const rendersAfterInit = renders;
		expect(latestCount).toBe(0);

		let prev = base;
		for (let rev = 2; rev <= 21; rev++) {
			const next = makeSnapshot(rev, [{ id: "a", k: "text", p: { role: "omp.assistant", text: `Token ${rev}` } }], { hostId });
			act(() => { onPatch!(tspHostPatch(prev, next)); });
			prev = next;
		}
		expect(renders).toBe(rendersAfterInit);
		expect(latestCount).toBe(0);

		const withRun = makeSnapshot(22, [
			{ id: "a", k: "text", p: { role: "omp.assistant", text: "Token 21" } },
			userBashNode("run-22", "running", "working"),
		], { hostId });
		act(() => { onPatch!(tspHostPatch(prev, withRun)); });
		expect(renders).toBe(rendersAfterInit + 1);
		expect(latestCount).toBe(1);
	});
});
