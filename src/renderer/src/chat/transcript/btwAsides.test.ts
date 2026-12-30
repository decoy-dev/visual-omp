// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { SessionEntry } from "@oh-my-pi/pi-wire";
import type { TspNode } from "@shared/tsp";
import type { TspHostSnapshot } from "@shared/tsp-host";
import { TspDocumentStore } from "@shared/tsp/document";
import { tspHostPatch } from "@shared/tsp/patch";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../i18n";
import { presentationClaims } from "../../state/tsp/presentation-claims";
import { BtwAsideRows } from "./BtwAsideRows";
import {
	placeBtwAsides,
	projectBtwAsides,
	sameBtwAsideSlice,
	selectBtwAsideSlice,
} from "./btwAsides";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const userEntry = (id: string, text = "Main prompt"): SessionEntry => ({
	type: "message",
	id,
	parentId: null,
	timestamp: "2026-12-18T00:00:00Z",
	message: { role: "user", content: text, timestamp: 100 },
});

const assistantEntry = (id: string, parentId: string, text = "Done"): SessionEntry => ({
	type: "message",
	id,
	parentId,
	timestamp: "2026-12-18T00:00:01Z",
	message: {
		role: "assistant",
		content: [{ type: "text", text }],
		model: "claude",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { total: 0 },
		},
		stopReason: "stop",
		timestamp: 200,
	},
});

function asideNode(
	id: string,
	options: {
		question: string;
		answer?: string;
		running?: boolean;
		request?: string;
		error?: string;
		note?: { text: string; tone?: "dim" | "success" | "warning" };
		passed?: boolean;
		toggleId?: string;
	},
): TspNode {
	const children: TspNode[] = [
		{
			id: `${id}.head`,
			k: "row",
			p: { role: "omp.btw.aside.head", gap: "sm", align: "center" },
			c: [
				{
					id: `${id}.q`,
					k: "text",
					p: {
						role: "omp.btw.aside.question",
						spans: [{ s: "accent", t: "◆ aside" }, { s: "muted", t: `  ${options.question}` }],
					},
				},
				...(options.running ? [{ id: `${id}.spin`, k: "spinner" as const }] : []),
				...(options.toggleId ? [{
					id: `${id}.tools`,
					k: "row" as const,
					p: { role: "omp.btw.aside.tools" },
					c: [{
						id: options.toggleId,
						k: "text" as const,
						p: { role: "omp.btw.aside.tool", text: "-", actions: { click: "aside-toggle" } },
					}],
				}] : []),
			],
		},
	];
	if (options.answer !== undefined) {
		children.push({
			id: `${id}.ans`,
			k: "md",
			p: {
				role: "omp.btw.aside.answer",
				text: options.answer,
				...(options.running ? { stream: true } : {}),
			},
		});
	}
	if (options.request !== undefined) {
		children.push({
			id: `${id}.req`,
			k: "text",
			p: {
				role: "omp.btw.aside.request",
				spans: [{ s: "accent", t: "→ " }, { s: "muted", t: options.request }],
			},
		});
	}
	if (options.error !== undefined) {
		children.push({
			id: `${id}.err`,
			k: "text",
			p: { role: "omp.btw.aside.error", spans: [{ s: "error", t: options.error }] },
		});
	}
	if (options.note !== undefined) {
		children.push({
			id: `${id}.note`,
			k: "text",
			p: {
				role: "omp.btw.aside.note",
				spans: [{ s: options.note.tone ?? "dim", t: options.note.text }],
			},
		});
	}
	return {
		id,
		k: "col",
		p: {
			role: "omp.btw.aside",
			gap: "sm",
			...(options.passed ? { tone: "success" as const } : {}),
		},
		c: children,
	};
}

function makeSnapshot(
	revision: number,
	mainChildren: TspNode[],
	overrides: Partial<TspHostSnapshot> = {},
): TspHostSnapshot {
	return {
		hostId: "aside-host",
		generation: 1,
		revision,
		epoch: 1,
		lifecycle: "live",
		documentGeneration: 1,
		negotiated: true,
		failure: null,
		availability: { available: true, reason: null },
		surfaces: [{
			open: { id: "s:1", mode: "inline", role: "omp.session" },
			documentGeneration: 1,
			sequence: revision,
			closed: false,
			suspended: false,
			focus: null,
			settled: [],
			document: {
				id: "s:1",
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

describe("btwAside slice projection and placement", () => {
	it("stays equal across unrelated TSP patches and tracks aside card updates", () => {
		const store = new TspDocumentStore();
		const settled = asideNode("aside-1", { question: "What failed?", answer: "Lint check." });
		const first = makeSnapshot(1, [settled, { id: "a", k: "text", p: { role: "omp.assistant", text: "Tick 1" } }]);
		store.accept(first);
		const firstSlice = selectBtwAsideSlice(store.getSnapshot(), "aside-host", 1);
		expect(firstSlice.cards).toHaveLength(1);

		const second = makeSnapshot(2, [settled, { id: "a", k: "text", p: { role: "omp.assistant", text: "Tick 2" } }]);
		store.apply(tspHostPatch(first, second));
		expect(sameBtwAsideSlice(firstSlice, selectBtwAsideSlice(store.getSnapshot(), "aside-host", 1))).toBe(true);

		const third = makeSnapshot(3, [
			asideNode("aside-1", {
				question: "What failed?",
				answer: "Lint check.",
				request: "Fix unused import",
				note: { text: "Passed to the agent", tone: "success" },
				passed: true,
			}),
		]);
		store.apply(tspHostPatch(second, third));
		expect(sameBtwAsideSlice(firstSlice, selectBtwAsideSlice(store.getSnapshot(), "aside-host", 1))).toBe(false);
	});

	it("pins running cards at the tail, preserves settled anchors across nodeId moves, and places them inline after new turns", () => {
		const u1 = userEntry("u1", "Build app");
		const a1 = assistantEntry("a1", "u1", "Building");
		const u2 = userEntry("u2", "Next turn");

		// Step 1: running card stays unanchored at the tail.
		const runningSlice = selectBtwAsideSlice(
			makeSnapshot(1, [asideNode("slot-1", { question: "Status?", answer: "Wait…", running: true })]),
			"aside-host",
			1,
		);
		const proj1 = projectBtwAsides(runningSlice, [u1, a1]);
		expect(proj1.items[0]?.anchorEntryId).toBeNull();
		expect(placeBtwAsides([u1, a1], 0, proj1.items).tail).toHaveLength(1);

		// Step 2: card finishes while a1 is last -> anchors on a1 (still at tail since a1 is last).
		const settledSlice = selectBtwAsideSlice(
			makeSnapshot(2, [asideNode("slot-1", { question: "Status?", answer: "Ready." })]),
			"aside-host",
			1,
		);
		const proj2 = projectBtwAsides(settledSlice, [u1, a1], proj1);
		expect(proj2.items[0]?.anchorEntryId).toBe("a1");
		const placed2 = placeBtwAsides([u1, a1], 0, proj2.items);
		expect(placed2.tail).toHaveLength(1);
		expect(placed2.after.size).toBe(0);

		// Step 3: new turn u2 arrives AND omp's #placeHeldAside moves the settled card from slot-1 -> block-1.
		const movedSlice = selectBtwAsideSlice(
			makeSnapshot(3, [
				asideNode("block-1", { question: "Status?", answer: "Ready." }),
				asideNode("slot-2", { question: "Second?", answer: "Thinking", running: true }),
			]),
			"aside-host",
			1,
		);
		const proj3 = projectBtwAsides(movedSlice, [u1, a1, u2], proj2);
		expect(proj3.items[0]?.anchorEntryId).toBe("a1");
		expect(proj3.items[1]?.anchorEntryId).toBeNull();
		const placed3 = placeBtwAsides([u1, a1, u2], 0, proj3.items);
		expect(placed3.after.get("a1")?.map(item => item.card.nodeId)).toEqual(["block-1"]);
		expect(placed3.tail.map(item => item.card.nodeId)).toEqual(["slot-2"]);

		// Step 4: duplicate question settles against current tail u2 without stealing block-1's anchor a1.
		const dupSlice = selectBtwAsideSlice(
			makeSnapshot(4, [
				asideNode("block-1", { question: "Status?", answer: "Ready." }),
				asideNode("slot-2", { question: "Status?", answer: "Second answer." }),
			]),
			"aside-host",
			1,
		);
		const proj4 = projectBtwAsides(dupSlice, [u1, a1, u2], proj3);
		expect(proj4.items[0]?.anchorEntryId).toBe("a1");
		expect(proj4.items[1]?.anchorEntryId).toBe("u2");

		// Step 5: slot-2 immediately shows a settled different question while second "Status?" moves to block-2.
		const u3 = userEntry("u3", "Third turn");
		const replacedSlice = selectBtwAsideSlice(
			makeSnapshot(5, [
				asideNode("block-1", { question: "Status?", answer: "Ready." }),
				asideNode("block-2", { question: "Status?", answer: "Second answer." }),
				asideNode("slot-2", { question: "Replaced error", error: "Immediate failure" }),
			]),
			"aside-host",
			1,
		);
		const proj5 = projectBtwAsides(replacedSlice, [u1, a1, u2, u3], proj4);
		expect(proj5.items.map(item => [item.card.nodeId, item.anchorEntryId])).toEqual([
			["block-1", "a1"],
			["block-2", "u2"],
			["slot-2", "u3"],
		]);
	});
});

describe("BtwAsideRows presentation and styling", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
	});

	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
	});

	it("renders full-border aside cards without left-edge stripes and claims TSP nodes", async () => {
		const slice = selectBtwAsideSlice(
			makeSnapshot(1, [
				asideNode("slot-aside", {
					question: "How does update verification look?",
					answer: "All tests pass cleanly.",
					running: true,
					request: "Stop retrying the flaky build",
					error: "Minor warning ignored",
					note: { text: "Passed to the agent", tone: "success" },
					passed: true,
				}),
			]),
			"aside-host",
			1,
		);
		const projection = projectBtwAsides(slice, [userEntry("u1")]);

		await act(async () => {
			root.render(createElement(BtwAsideRows, { items: projection.items, tabId: "tab-1", hidden: false }));
		});

		const row = container.querySelector("[data-btw-aside]")!;
		expect(row).not.toBeNull();
		const frame = row.firstElementChild as HTMLElement;
		expect(frame.className).toContain("rounded-lg");
		expect(frame.className).toContain("border-ok/35");
		expect(frame.className).not.toContain("border-l-");
		expect(row.textContent).toContain("Side answer");
		expect(row.textContent).toContain("How does update verification look?");
		expect(row.textContent).toContain("All tests pass cleanly.");
		expect(row.textContent).toContain("Stop retrying the flaky build");
		expect(row.textContent).toContain("Minor warning ignored");
		expect(row.textContent).toContain("Passed to the agent");
		expect(row.querySelector('[role="status"]')?.textContent).toBe("Answering");
		expect(presentationClaims.getSnapshot()).toEqual([{
			hostId: "aside-host",
			epoch: 1,
			surfaceId: "s:1",
			nodeId: "slot-aside",
		}]);

		await act(async () => {
			root.render(createElement(BtwAsideRows, { items: [], tabId: "tab-1", hidden: false }));
		});
		expect(presentationClaims.getSnapshot()).toEqual([]);
	});

	it("preserves settled anchors when a multi-line question folds with collapsed whitespace and toggles cleanly", async () => {
		const invoke = vi.fn().mockResolvedValue(undefined);
		const prevVomp = (window as unknown as { vomp?: unknown }).vomp;
		(window as unknown as { vomp?: unknown }).vomp = { invoke };
		try {
			const u1 = userEntry("u1", "Build app");
			const a1 = assistantEntry("a1", "u1", "Done");
			const u2 = userEntry("u2", "Follow up");

			const openNode = asideNode("slot-fold", {
				question: "First line\n  second line",
				answer: "Full answer body.",
				request: "Keep checking logs",
				toggleId: "slot-fold.min",
			});

			const foldedNode: TspNode = {
				id: "slot-fold",
				k: "col",
				p: { role: "omp.btw.aside", gap: "xs" },
				c: [
					{
						id: "slot-fold.bar",
						k: "row",
						p: { role: "omp.btw.aside.folded", actions: { click: "aside-toggle" } },
						c: [
							{
								id: "slot-fold.q",
								k: "text",
								p: {
									role: "omp.btw.aside.question",
									spans: [{ s: "accent", t: "▸ aside" }, { s: "muted", t: "  First line second line" }],
								},
							},
							{ id: "slot-fold.note", k: "text", p: { role: "omp.btw.aside.note", spans: [{ s: "error", t: "Failed" }] } },
						],
					},
					{
						id: "slot-fold.req",
						k: "text",
						p: { role: "omp.btw.aside.request", spans: [{ s: "accent", t: "→ " }, { s: "muted", t: "Keep checking logs" }] },
					},
				],
			};

			const openSlice = selectBtwAsideSlice(makeSnapshot(1, [openNode]), "aside-host", 1);
			const openProj = projectBtwAsides(openSlice, [u1, a1]);
			expect(openProj.items[0]?.card.folded).toBe(false);
			expect(openProj.items[0]?.card.toggleNodeId).toBe("slot-fold.min");
			expect(openProj.items[0]?.generation).toBe(1);
			expect(openProj.items[0]?.anchorEntryId).toBe("a1");

			const foldedSlice = selectBtwAsideSlice(makeSnapshot(2, [foldedNode]), "aside-host", 1);
			expect(sameBtwAsideSlice(openSlice, foldedSlice)).toBe(false);
			const foldedProj = projectBtwAsides(foldedSlice, [u1, a1, u2], openProj);
			expect(foldedProj.items[0]?.card.folded).toBe(true);
			expect(foldedProj.items[0]?.card.toggleNodeId).toBe("slot-fold.bar");
			expect(foldedProj.items[0]?.card.note).toEqual({ text: "Failed", tone: "error" });
			expect(foldedProj.items[0]?.anchorEntryId).toBe("a1");

			await act(async () => {
				root.render(createElement(BtwAsideRows, { items: openProj.items, tabId: "tab-1", hidden: false }));
			});
			const openRow = container.querySelector('[data-btw-aside="open"]')!;
			expect(openRow).not.toBeNull();
			const minBtn = openRow.querySelector('button[aria-label="Minimize side answer"]') as HTMLButtonElement;
			expect(minBtn).not.toBeNull();
			await act(async () => {
				minBtn.click();
			});
			expect(invoke).toHaveBeenCalledWith(
				"host:tsp-event",
				"aside-host",
				1,
				{ ev: "action", sf: "s:1", id: "slot-fold.min", act: "aside-toggle" },
				1,
			);

			invoke.mockClear();
			await act(async () => {
				root.render(createElement(BtwAsideRows, { items: foldedProj.items, tabId: "tab-1", hidden: false }));
			});
			const foldedRow = container.querySelector('[data-btw-aside="folded"]')!;
			expect(foldedRow).not.toBeNull();
			expect(foldedRow.textContent).not.toContain("Full answer body.");
			expect(foldedRow.textContent).toContain("Keep checking logs");
			expect(foldedRow.textContent).toContain("Failed");
			const expandBtn = foldedRow.querySelector('button[aria-expanded="false"][title="Show side answer"]') as HTMLButtonElement;
			expect(expandBtn).not.toBeNull();
			expect(expandBtn.getAttribute("aria-label")).toBeNull();
			expect(expandBtn.textContent).toContain("Side answer");
			expect(expandBtn.textContent).toContain("First line second line");
			expect(expandBtn.textContent).toContain("Failed");
			await act(async () => {
				expandBtn.click();
			});
			expect(invoke).toHaveBeenCalledWith(
				"host:tsp-event",
				"aside-host",
				1,
				{ ev: "action", sf: "s:1", id: "slot-fold.bar", act: "aside-toggle" },
				1,
			);

			await act(async () => {
				root.render(createElement(BtwAsideRows, { items: foldedProj.items, tabId: "tab-1", hidden: false, readOnly: true }));
			});
			expect(container.querySelector("button")).toBeNull();
			await act(async () => {
				root.render(createElement(BtwAsideRows, { items: openProj.items, tabId: "tab-1", hidden: false, readOnly: true }));
			});
			expect(container.querySelector("button")).toBeNull();
		} finally {
			(window as unknown as { vomp?: unknown }).vomp = prevVomp;
		}
	});

	it("preserves mono spans and inline steer summary on folded omp 19.8.11 aside cards while ignoring BtwNote", async () => {
		const u1 = userEntry("u1", "Build");
		const a1 = assistantEntry("a1", "u1", "Working");
		const u2 = userEntry("u2", "Continue");

		const openCard: TspNode = {
			id: "slot-code",
			k: "col",
			p: { role: "omp.btw.aside", gap: "sm" },
			c: [
				{
					id: "slot-code.head",
					k: "row",
					p: { role: "omp.btw.aside.head" },
					c: [{
						id: "slot-code.q",
						k: "text",
						p: {
							role: "omp.btw.aside.question",
							spans: [
								{ s: "accent", t: "◆ aside" },
								{ s: "muted", t: "  Check " },
								{ s: "muted mono", t: "foo.ts" },
							],
						},
					}],
				},
				{ id: "slot-code.ans", k: "md", p: { role: "omp.btw.aside.answer", text: "Looks fine." } },
			],
		};

		const foldedCard: TspNode = {
			id: "slot-code",
			k: "col",
			p: { role: "omp.btw.aside", tone: "success", gap: "none" },
			c: [{
				id: "slot-code.folded",
				k: "row",
				p: { role: "omp.btw.aside.folded", actions: { click: "aside-toggle" } },
				c: [{
					id: "slot-code.q",
					k: "text",
					p: {
						role: "omp.btw.aside.question",
						spans: [
							{ s: "accent", t: "◆ aside" },
							{ s: "muted", t: "  Check " },
							{ s: "muted mono", t: "foo.ts" },
							{ s: "accent", t: "  → " },
							{ s: "muted", t: "Keep foo.ts strict" },
						],
					},
				}],
			}],
		};

		const btwNote: TspNode = {
			id: "note-1",
			k: "col",
			p: { role: "omp.btw.aside" },
			c: [
				{
					id: "note-1.head",
					k: "row",
					p: { role: "omp.btw.aside.head", actions: { click: "btw-focus" } },
					c: [{
						id: "note-1.q",
						k: "text",
						p: { role: "omp.btw.aside.question", spans: [{ s: "accent", t: "◆ btw" }, { s: "muted", t: "  Side question" }] },
					}],
				},
				{ id: "note-1.turn", k: "col", p: { role: "omp.btw.aside.turn" } },
			],
		};

		const openSlice = selectBtwAsideSlice(makeSnapshot(1, [openCard, btwNote]), "aside-host", 1);
		expect(openSlice.cards).toHaveLength(1);
		expect(openSlice.cards[0]?.question).toBe("Check foo.ts");
		const openProj = projectBtwAsides(openSlice, [u1, a1]);
		expect(openProj.items[0]?.anchorEntryId).toBe("a1");

		const foldedSlice = selectBtwAsideSlice(makeSnapshot(2, [foldedCard, btwNote]), "aside-host", 1);
		expect(foldedSlice.cards).toHaveLength(1);
		expect(foldedSlice.cards[0]).toMatchObject({
			question: "Check foo.ts",
			request: "Keep foo.ts strict",
			passed: true,
			folded: true,
		});
		const foldedProj = projectBtwAsides(foldedSlice, [u1, a1, u2], openProj);
		expect(foldedProj.items[0]?.anchorEntryId).toBe("a1");

		await act(async () => {
			root.render(createElement(BtwAsideRows, { items: foldedProj.items, tabId: "tab-1", hidden: false }));
		});
		const foldedRow = container.querySelector('[data-btw-aside="folded"]')!;
		expect(foldedRow.textContent).toContain("Check foo.ts");
		expect(foldedRow.textContent).toContain("Keep foo.ts strict");
	});

	it("renders unified 19.8.15+ multi-turn aside threads and dispatches btw-fold and btw-expand actions", async () => {
		const invoke = vi.fn().mockResolvedValue(undefined);
		const prevVomp = (window as unknown as { vomp?: unknown }).vomp;
		(window as unknown as { vomp?: unknown }).vomp = { invoke };
		try {
			const u1 = userEntry("u1", "Main prompt");
			const openUnified: TspNode = {
				id: "unified-1",
				k: "col",
				p: { role: "omp.btw.aside", tone: "success", gap: "sm" },
				c: [
					{
						id: "unified-1.head",
						k: "row",
						p: { role: "omp.btw.aside.head", actions: { click: "btw-focus" } },
						c: [
							{ id: "unified-1.q", k: "text", p: { role: "omp.btw.aside.question", spans: [{ s: "accent", t: "◆ aside" }, { s: "muted", t: "  First check" }] } },
							{ id: "unified-1.chev", k: "icon", p: { name: "chev", actions: { click: "btw-fold" } } },
						],
					},
					{
						id: "unified-1.t0",
						k: "col",
						p: { role: "omp.btw.aside.turn" },
						c: [{ id: "unified-1.t0.a", k: "md", p: { role: "omp.btw.aside.answer", text: "First answer." } }],
					},
					{
						id: "unified-1.t1",
						k: "col",
						p: { role: "omp.btw.aside.turn" },
						c: [
							{
								id: "unified-1.t1.q",
								k: "text",
								p: {
									role: "omp.btw.aside.question",
									spans: [
										{ s: "muted", t: "Follow up on tests" },
										{ s: "dim", t: "  " },
										{ s: "success", t: "Passed to the agent" },
									],
								},
							},
							{ id: "unified-1.t1.a", k: "md", p: { role: "omp.btw.aside.answer", text: "Second answer." } },
							{ id: "unified-1.t1.req", k: "text", p: { role: "omp.btw.aside.request", spans: [{ s: "accent", t: "→ " }, { s: "muted", t: "Run vitest" }] } },
						],
					},
					{ id: "unified-1.active", k: "text", p: { role: "omp.btw.aside.note", spans: [{ s: "dim", t: "Your next message goes to this side chat" }] } },
				],
			};

			const openUnifiedChangedTurn: TspNode = {
				...openUnified,
				c: openUnified.c!.map((child, idx) =>
					idx !== 2 ? child : {
						...child,
						c: child.c!.map((inner, innerIdx) =>
							innerIdx !== 1 ? inner : { id: "unified-1.t1.a", k: "md", p: { role: "omp.btw.aside.answer", text: "Updated second answer." } },
						),
					},
				),
			};

			const foldedUnified: TspNode = {
				id: "unified-1",
				k: "col",
				p: { role: "omp.btw.aside", gap: "none" },
				c: [{
					id: "unified-1.bar",
					k: "row",
					p: { role: "omp.btw.aside.folded", actions: { click: "btw-expand" } },
					c: [{ id: "unified-1.q", k: "text", p: { role: "omp.btw.aside.question", spans: [{ s: "accent", t: "▸ aside" }, { s: "muted", t: "  First check" }] } }],
				}],
			};

			const openSlice = selectBtwAsideSlice(makeSnapshot(1, [openUnified]), "aside-host", 1);
			const updatedTurnSlice = selectBtwAsideSlice(makeSnapshot(2, [openUnifiedChangedTurn]), "aside-host", 1);
			const foldedSlice = selectBtwAsideSlice(makeSnapshot(3, [foldedUnified]), "aside-host", 1);
			expect(sameBtwAsideSlice(openSlice, updatedTurnSlice)).toBe(false);
			expect(sameBtwAsideSlice(openSlice, foldedSlice)).toBe(false);
			expect(openSlice.cards[0]?.toggleAction).toBe("btw-fold");
			expect(foldedSlice.cards[0]?.toggleAction).toBe("btw-expand");

			const openProj = projectBtwAsides(openSlice, [u1]);
			await act(async () => {
				root.render(createElement(BtwAsideRows, { items: openProj.items, tabId: "tab-1", hidden: false }));
			});
			const openRow = container.querySelector('[data-btw-aside="open"]')!;
			expect(openRow.textContent).toContain("First answer.");
			expect(openRow.textContent).toContain("Follow up on tests");
			expect(openRow.textContent).toContain("Passed to the agent");
			expect(openRow.textContent).toContain("Second answer.");
			expect(openRow.textContent).toContain("Run vitest");
			expect(openRow.textContent).toContain("Your next message goes to this side chat");

			const minBtn = openRow.querySelector('button[aria-label="Minimize side answer"]') as HTMLButtonElement;
			await act(async () => {
				minBtn.click();
			});
			expect(invoke).toHaveBeenCalledWith(
				"host:tsp-event",
				"aside-host",
				1,
				{ ev: "action", sf: "s:1", id: "unified-1.chev", act: "btw-fold" },
				1,
			);

			invoke.mockClear();
			const foldedProj = projectBtwAsides(foldedSlice, [u1], openProj);
			await act(async () => {
				root.render(createElement(BtwAsideRows, { items: foldedProj.items, tabId: "tab-1", hidden: false }));
			});
			const expandBtn = container.querySelector('button[aria-expanded="false"]') as HTMLButtonElement;
			await act(async () => {
				expandBtn.click();
			});
			expect(invoke).toHaveBeenCalledWith(
				"host:tsp-event",
				"aside-host",
				1,
				{ ev: "action", sf: "s:1", id: "unified-1.bar", act: "btw-expand" },
				1,
			);
		} finally {
			(window as unknown as { vomp?: unknown }).vomp = prevVomp;
		}
	});
});
