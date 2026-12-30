// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { TspNode } from "@shared/tsp";
import type { NodeContext } from "./context";
import { NodeView } from "./NodeView";
import { TooltipProvider } from "../../../ui/Tooltip";
import "../../../i18n";

it("keeps the pills of omp 19's folded question out of the fold's button, so each click sends one action", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const send = vi.fn();
	const context: NodeContext = { sf: "surface", readOnly: false, send, keys: vi.fn(), render: () => null };
	const container = document.createElement("div");
	const root = createRoot(container);
	// The shape omp 19.0.0 records for a folded question: the fold opens it, and its pills pick an option.
	const fold: TspNode = { id: "fold", k: "col", p: { role: "omp.ask.fold", title: "Answer this question", actions: { click: "open:1" } }, c: [
		{ id: "question", k: "text", p: { role: "omp.ask.fold.question", spans: [{ t: "Platforms to check" }] } },
		{ id: "pills", k: "row", p: { role: "omp.ask.pills" }, c: [
			{ id: "macos", k: "button", p: { role: "omp.ask.pill", text: "macOS", size: "sm", on: true, actions: { click: "pick:1:0" } } },
			{ id: "linux", k: "button", p: { role: "omp.ask.pill", text: "Linux", size: "sm", actions: { click: "pick:1:2" } } },
		] },
	] };
	await act(async () => root.render(createElement(NodeView, { node: fold, context })));
	expect(container.querySelectorAll("button button")).toHaveLength(0);
	const button = (label: string) => [...container.querySelectorAll("button")].find(item => item.textContent?.trim() === label)!;
	expect(container.textContent).toContain("Platforms to check");
	await act(async () => button("Linux").click());
	expect(send.mock.calls).toEqual([[{ ev: "action", sf: "surface", id: "linux", act: "pick:1:2" }]]);
	send.mockClear();
	await act(async () => button("Answer this question").click());
	expect(send.mock.calls).toEqual([[{ ev: "action", sf: "surface", id: "fold", act: "open:1" }]]);
	// omp 19.1.1 puts the head in a row and shows a text answer under it; the answer stays outside the fold's button.
	const answered: TspNode = { id: "fold2", k: "col", p: { role: "omp.ask.fold", title: "Answer this question", actions: { click: "open:2" } }, c: [
		{ id: "head", k: "row", p: { role: "omp.ask.fold.head" }, c: [{ id: "mark", k: "text", p: { role: "omp.ask.fold.mark", text: "✓" } }, { id: "q2", k: "text", p: { role: "omp.ask.fold.question", text: "Release note headline" } }] },
		{ id: "answer", k: "text", p: { role: "omp.ask.fold.answer", text: "Handoffs are easier to follow" } },
	] };
	await act(async () => root.render(createElement(NodeView, { node: answered, context })));
	expect([...container.querySelectorAll("button")].map(item => item.textContent?.trim())).toEqual(["Answer this question"]);
	expect(container.textContent).toContain("Handoffs are easier to follow");
	await act(async () => root.unmount());
	vi.unstubAllGlobals();
});

it("picks an answer of omp's open question in one click, shows the chosen answers and keeps the arrow keys local", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const send = vi.fn();
	const context: NodeContext = { sf: "surface", readOnly: false, send, keys: vi.fn(), render: () => null };
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	// omp 19.1.1's open multi-select question (`ask-dialog.ts`): chosen rows are toned `accent`, and `selected` is the cursor.
	const options: TspNode = { id: "q1", k: "list", p: { role: "omp.ask.options", selected: "o0" }, c: [
		{ id: "o0", k: "item", p: { role: "omp.ask.check", label: [{ t: "macOS" }], tone: "accent", icon: "check", actions: { menu: ["note"] } } },
		{ id: "o1", k: "item", p: { role: "omp.ask.check", label: [{ t: "Windows" }], value: [{ t: "Recommended" }], actions: { menu: ["note"] } } },
	] };
	await act(async () => root.render(createElement(NodeView, { node: options, context })));
	const rows = [...container.querySelectorAll<HTMLElement>("[role=option]")];
	expect(rows.map(row => row.getAttribute("aria-checked"))).toEqual(["true", "false"]);
	expect(rows[1]!.textContent).toContain("Recommended");
	expect([...container.querySelectorAll("button")].map(button => button.textContent)).toEqual([]);

	await act(async () => container.querySelector<HTMLElement>("[role=listbox]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
	expect(send).not.toHaveBeenCalled();
	await act(async () => rows[1]!.click());
	expect(send.mock.calls).toEqual([[{ ev: "select", sf: "surface", id: "q1", item: "o1" }]]);
	send.mockClear();
	await act(async () => container.querySelector<HTMLElement>("[role=listbox]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
	expect(send.mock.calls).toEqual([[{ ev: "activate", sf: "surface", id: "q1", item: "o1" }]]);
	await act(async () => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

it("keeps omp's Esc hint in the working row as text, without an unavailable button", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.createElement("div");
	const root = createRoot(container);
	const context: NodeContext = { sf: "surface", readOnly: false, send: vi.fn(), keys: vi.fn(), render: () => null };
	const stop: TspNode = { id: "stop", k: "row", p: { role: "omp.working.stop", actions: { click: "interrupt" } }, c: [
		{ id: "stop-key", k: "text", p: { text: "Esc" } },
		{ id: "stop-text", k: "text", p: { text: "Stop" } },
	] };
	await act(async () => root.render(createElement(NodeView, { node: stop, context })));
	expect(container.textContent).toContain("Stop");
	expect(container.querySelector("button")).toBeNull();
	await act(async () => root.unmount());
	vi.unstubAllGlobals();
});

it("renders omp 19.3 scatter charts with log axes, Pareto frontier, size, groups, and selection", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const send = vi.fn();
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const context: NodeContext = { sf: "surface", readOnly: false, send, keys: vi.fn(), render: () => null };
	const scatter: TspNode = {
		id: "chart-1",
		k: "chart",
		p: {
			kind: "scatter",
			summary: "Model cost vs quality",
			xLabel: "$/M",
			yLabel: "Score",
			xUnit: "$",
			yUnit: "%",
			xLog: true,
			frontier: "up-left",
			selected: "p1",
			points: [
				{ id: "p0", x: 0, y: 99, label: "Invalid log" },
				{ id: "p1", x: 1, y: 70, size: 10, label: "Fast", group: "small", tag: "best", tone: "success" },
				{ id: "p2", x: 10, y: 85, size: 100, label: "Mid", group: "frontier" },
				{ id: "p3", x: 10, y: 75, size: 25, label: "Dominated", group: "small" },
				{ id: "p4", x: 100, y: 95, size: 50, label: "Top", group: "frontier" },
			],
		},
	};
	try {
		await act(async () => root.render(createElement(NodeView, { node: scatter, context })));
		expect(container.querySelector('[data-scatter-point="p0"]')).toBeNull();
		const circle = (id: string) => container.querySelectorAll<SVGCircleElement>(`[data-scatter-point="${id}"] circle`)[id === "p1" ? 1 : 0]!;
		const cx1 = Number(circle("p1").getAttribute("cx"));
		const cx2 = Number(circle("p2").getAttribute("cx"));
		const cx4 = Number(circle("p4").getAttribute("cx"));
		expect(Math.abs((cx2 - cx1) - (cx4 - cx2))).toBeLessThan(0.01);
		expect(Number(circle("p2").getAttribute("r"))).toBeGreaterThan(Number(circle("p1").getAttribute("r")));
		expect(circle("p1").getAttribute("fill")).not.toBe(circle("p2").getAttribute("fill"));
		expect(circle("p3").getAttribute("fill-opacity")).toBe("0.35");
		expect(container.querySelector('[data-scatter-frontier]')?.getAttribute("points")).toContain(`${cx1.toFixed(2)},`);
		expect(container.querySelector('[data-scatter-frontier]')?.getAttribute("points")).toContain(`${cx2.toFixed(2)},`);
		expect(container.querySelector('[data-scatter-frontier]')?.getAttribute("points")).toContain(`${cx4.toFixed(2)},`);
		expect(container.querySelector('[data-scatter-selected="p1"]')).not.toBeNull();
		expect(container.querySelector('[data-scatter-point="p1"]')?.getAttribute("aria-pressed")).toBe("true");
		const legend = container.querySelector('.vomp-chart-scope [data-scatter-legend]');
		expect(legend?.textContent).toContain("small");
		expect(legend?.textContent).toContain("frontier");
		const swatches = [...(legend?.querySelectorAll<HTMLElement>("[style]") ?? [])];
		expect(swatches).toHaveLength(2);
		expect(swatches[0]!.style.backgroundColor).toBe(circle("p1").getAttribute("fill"));
		expect(swatches[1]!.style.backgroundColor).toBe(circle("p2").getAttribute("fill"));
		expect(container.textContent).toContain("best");

		const table = container.querySelector("table");
		expect(table?.textContent).toContain("Fast");
		expect(table?.textContent).toContain("$1");
		expect(table?.textContent).toContain("70%");
		expect(table?.textContent).not.toContain("Invalid log");

		await act(async () => container.querySelector<HTMLElement>('[data-scatter-point="p2"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
		expect(send).toHaveBeenCalledWith({ ev: "select", sf: "surface", id: "chart-1", item: "p2" });
		send.mockClear();
		await act(async () => container.querySelector<HTMLElement>('[data-scatter-point="p4"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
		expect(send).toHaveBeenCalledWith({ ev: "select", sf: "surface", id: "chart-1", item: "p4" });

		send.mockClear();
		await act(async () => root.render(createElement(NodeView, { node: scatter, context: { ...context, readOnly: true } })));
		await act(async () => container.querySelector<HTMLElement>('[data-scatter-point="p2"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
		expect(send).not.toHaveBeenCalled();

		const emptyScatter: TspNode = { id: "chart-empty", k: "chart", p: { kind: "scatter", summary: "No points yet", points: [] } };
		await act(async () => root.render(createElement(NodeView, { node: emptyScatter, context })));
		expect(container.textContent).toContain("No points yet");
	} finally {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});

it("renders omp 19.4 swipe decks as a single active card with styled spans and labeled action buttons", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const previousVomp = Object.getOwnPropertyDescriptor(window, "vomp");
	Object.defineProperty(window, "vomp", { configurable: true, value: { platform: "darwin" } });
	const send = vi.fn();
	const context: NodeContext = { sf: "surface", readOnly: false, send, keys: vi.fn(), render: () => null };
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const deck: TspNode = {
		id: "ask-card",
		k: "col",
		p: { role: "omp.ask.card" },
		c: [
			{
				id: "head",
				k: "row",
				p: { role: "omp.ask.card.head" },
				c: [
					{ id: "tag", k: "text", p: { role: "omp.ask.card.tag", spans: [{ s: "accent", t: "ask" }] } },
					{ id: "progress", k: "text", p: { role: "omp.ask.card.progress", spans: [{ s: "muted", t: "1 of 3" }] } },
				],
			},
			{
				id: "body",
				k: "col",
				p: { role: "omp.ask.card.body" },
				c: [
					{
						id: "deck",
						k: "col",
						p: { role: "omp.swipe.deck" },
						c: [
							{
								id: "next-card",
								k: "col",
								p: { role: "omp.swipe.next" },
								c: [
									{
										id: "next-copy",
										k: "col",
										p: { role: "omp.swipe.copy" },
										c: [{ id: "next-title", k: "text", p: { role: "omp.swipe.title", spans: [{ t: "Defer the schema migration?" }] } }],
									},
									{ id: "next-stamp-yes", k: "text", p: { role: "omp.swipe.stamp", tone: "success", text: "Approve" } },
								],
							},
							{
								id: "active-card",
								k: "col",
								p: { role: "omp.swipe.card", actions: { swipe: { left: "no", right: "yes", up: "skip" } } },
								c: [
									{
										id: "active-copy",
										k: "col",
										p: { role: "omp.swipe.copy" },
										c: [
											{ id: "active-title", k: "text", p: { role: "omp.swipe.title", spans: [{ t: "Keep the SQLite cache?" }] } },
											{ id: "active-detail", k: "text", p: { role: "omp.ask.text", spans: [{ s: "mark", t: "Cold starts" }, { t: " stay under " }, { s: "code", t: "500ms" }, { t: "." }] } },
										],
									},
									{ id: "stamp-yes", k: "text", p: { role: "omp.swipe.stamp", tone: "success", text: "Ship" } },
									{ id: "stamp-no", k: "text", p: { role: "omp.swipe.stamp", tone: "error", text: "Hold" } },
									{ id: "stamp-skip", k: "text", p: { role: "omp.swipe.stamp", tone: "muted", text: "Skip" } },
								],
							},
							{
								id: "gone-card",
								k: "col",
								p: { role: "omp.swipe.gone", tone: "success" },
								c: [{ id: "gone-copy", k: "col", p: { role: "omp.swipe.copy" }, c: [{ id: "gone-title", k: "text", p: { role: "omp.swipe.title", text: "Previous decided card" } }] }],
							},
						],
					},
					{
						id: "pips",
						k: "text",
						p: { role: "omp.swipe.pips", spans: [{ s: "success", t: "●" }, { t: " " }, { s: "accent", t: "●" }, { t: " " }, { s: "dim", t: "●" }] },
					},
					{
						id: "buttons",
						k: "row",
						p: { role: "omp.swipe.buttons" },
						c: [
							{ id: "btn-undo", k: "button", p: { role: "omp.btn", text: "↺", title: "Undo  Backspace", disabled: "Nothing to undo yet", actions: { click: "undo" } } },
							{ id: "btn-no", k: "button", p: { role: "omp.btn", text: "✕", variant: "danger", title: "Hold  ←", actions: { click: "no" } } },
							{ id: "btn-skip", k: "button", p: { role: "omp.btn", text: "↑", title: "Skip  ↑", actions: { click: "skip" } } },
							{ id: "btn-yes", k: "button", p: { role: "omp.btn", text: "♥", title: "Ship  →", actions: { click: "yes" } } },
						],
					},
				],
			},
			{
				id: "actions",
				k: "row",
				p: { role: "omp.actions" },
				c: [
					{ id: "sp", k: "spacer" },
					{ id: "btn-cancel", k: "button", p: { role: "omp.btn", text: "Cancel", actions: { click: "cancel" } } },
					{ id: "btn-submit", k: "button", p: { role: "omp.btn", text: "Submit", actions: { click: "submit" } } },
				],
			},
		],
	};
	try {
		await act(async () => root.render(createElement(NodeView, { node: deck, context })));
		expect(container.textContent).toContain("Keep the SQLite cache?");
		expect(container.textContent).not.toContain("Defer the schema migration?");
		expect(container.textContent).not.toContain("Previous decided card");
		expect(container.textContent).not.toContain("Approve");
		expect(container.querySelector("mark")?.textContent).toBe("Cold starts");
		expect(container.querySelector("code.tr-inline-code")?.textContent).toBe("500ms");
		expect(container.querySelector('[data-tsp-role="omp.swipe.stamp"]')).toBeNull();
		expect(container.querySelector(".tsp-swipe-card")?.textContent).not.toMatch(/Ship|Hold|Skip/);
		expect(container.querySelectorAll('[data-tsp-role="omp.swipe.pips"] span')).toHaveLength(3);
		expect(container.querySelector('[data-tsp-role="omp.swipe.pips"] .text-ok')).not.toBeNull();
		expect(container.querySelector('[data-tsp-role="omp.swipe.pips"] .text-accent')).not.toBeNull();
		expect(container.querySelector('[data-tsp-role="omp.swipe.pips"] .text-fg-faint')).not.toBeNull();
		const button = (label: string) => [...container.querySelectorAll("button")].find(item => item.textContent?.trim() === label);
		expect(button("↺")).toBeUndefined();
		expect(button("✕")).toBeUndefined();
		expect(button("↑")).toBeUndefined();
		expect(button("♥")).toBeUndefined();
		const undo = button("Undo")!;
		expect(undo.disabled).toBe(true);
		expect(undo.title).toBe("Nothing to undo yet");
		await act(async () => undo.click());
		expect(send).not.toHaveBeenCalled();
		await act(async () => button("Hold")!.click());
		await act(async () => button("Skip")!.click());
		await act(async () => button("Ship")!.click());
		expect(send.mock.calls).toEqual([
			[{ ev: "action", sf: "surface", id: "btn-no", act: "no" }],
			[{ ev: "action", sf: "surface", id: "btn-skip", act: "skip" }],
			[{ ev: "action", sf: "surface", id: "btn-yes", act: "yes" }],
		]);
		send.mockClear();
		const doneDeck: TspNode = {
			id: "ask-card-done",
			k: "col",
			p: { role: "omp.ask.card" },
			c: [
				{
					id: "deck-done",
					k: "col",
					p: { role: "omp.swipe.deck" },
					c: [{
						id: "done",
						k: "col",
						p: { role: "omp.swipe.done" },
						c: [
							{ id: "done-title", k: "text", p: { role: "omp.swipe.done.title", text: "That's every card" } },
							{ id: "done-tally", k: "text", p: { role: "omp.swipe.done.tally", spans: [{ s: "success", t: "2 Ship" }, { s: "muted", t: " · " }, { s: "error", t: "1 Hold" }] } },
							{ id: "done-keys", k: "col", p: { role: "omp.swipe.done.keys" }, c: [{ id: "k1", k: "text", p: { spans: [{ s: "muted", t: "Enter sends your answers" }] } }] },
						],
					}],
				},
				{
					id: "buttons-done",
					k: "row",
					p: { role: "omp.swipe.buttons" },
					c: [{ id: "btn-undo-active", k: "button", p: { role: "omp.btn", text: "↺", title: "Undo  Backspace", actions: { click: "undo" } } }],
				},
			],
		};
		await act(async () => root.render(createElement(NodeView, { node: doneDeck, context })));
		expect(container.querySelector(".tsp-swipe-done")?.textContent).toContain("That's every card");
		expect(container.querySelector(".tsp-swipe-done-tally .text-ok")?.textContent).toBe("2 Ship");
		expect(container.querySelector(".tsp-swipe-done-tally .text-err")?.textContent).toBe("1 Hold");
		await act(async () => button("Undo")!.click());
		expect(send.mock.calls).toEqual([[{ ev: "action", sf: "surface", id: "btn-undo-active", act: "undo" }]]);
	} finally {
		await act(async () => root.unmount());
		container.remove();
		if (previousVomp) Object.defineProperty(window, "vomp", previousVomp);
		else Reflect.deleteProperty(window, "vomp");
		vi.unstubAllGlobals();
	}
});

it("renders omp 19.4.1 attachment chips with open/remove controls and enables form action:<id> dismiss buttons", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const previousVomp = Object.getOwnPropertyDescriptor(window, "vomp");
	const invoke = vi.fn().mockResolvedValue(undefined);
	Object.defineProperty(window, "vomp", { configurable: true, value: { platform: "darwin", invoke } });

	const send = vi.fn();
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	try {
		const context: NodeContext = {
			sf: "surface",
			readOnly: false,
			send,
			keys: vi.fn(),
			render: () => null,
		};
		const group: TspNode = {
			id: "reads",
			k: "col",
			p: { role: "omp.reads" },
			c: [
				{
					id: "att-1",
					k: "attachment",
					p: { name: "spec.pdf", path: "/repo/docs/spec.pdf", size: 2048, removable: true },
				},
				{
					id: "att-link",
					k: "attachment",
					p: { name: "report.html", href: "https://example.com/report", path: "/repo/report.html" },
				},
				{
					id: "att-http",
					k: "attachment",
					p: { name: "local.html", href: "http://localhost:3000/page" },
				},
				{
					id: "att-unsafe",
					k: "attachment",
					p: { name: "script.html", href: "javascript:alert(1)" },
				},
				{
					id: "att-malformed",
					k: "attachment",
					p: { name: "bad.html", href: "not a url" },
				},
				{
					id: "att-unsafe-fallback",
					k: "attachment",
					p: { name: "fallback.pdf", href: "javascript:alert(1)", path: "/repo/fallback.pdf" },
				},
				{
					id: "att-err",
					k: "attachment",
					p: { name: "broken.png", state: "error", error: "Unreadable image" },
				},
				{
					id: "actions",
					k: "row",
					p: { role: "omp.actions" },
					c: [
						{ id: "btn-decline", k: "button", p: { text: "Decline", actions: { click: "action:decline" } } },
						{ id: "btn-cancel", k: "button", p: { text: "Cancel", actions: { click: "action:cancel" } } },
					],
				},
			],
		};
		await act(async () => root.render(createElement(NodeView, { node: group, context })));
		const chip = container.querySelector('[data-context-path="/repo/docs/spec.pdf"]')!;
		expect(chip.textContent).toContain("spec.pdf");
		expect(chip.textContent).toContain("PDF · 2.0 KB");
		expect(container.textContent).toContain("Unreadable image");

		const openLocal = chip.querySelector<HTMLButtonElement>('button[aria-label="Open spec.pdf"]')!;
		await act(async () => openLocal.click());
		expect(invoke).toHaveBeenCalledWith("app:openFile", "/repo/docs/spec.pdf");

		const openLink = container.querySelector<HTMLButtonElement>('button[aria-label="Open report.html"]')!;
		await act(async () => openLink.click());
		expect(invoke).toHaveBeenCalledWith("app:openExternal", "https://example.com/report");

		const openHttp = container.querySelector<HTMLButtonElement>('button[aria-label="Open local.html"]')!;
		await act(async () => openHttp.click());
		expect(invoke).toHaveBeenCalledWith("app:openExternal", "http://localhost:3000/page");

		expect(container.querySelector('button[aria-label="Open script.html"]')).toBeNull();
		expect(container.querySelector('button[aria-label="Open bad.html"]')).toBeNull();

		const openFallback = container.querySelector<HTMLButtonElement>('button[aria-label="Open fallback.pdf"]')!;
		await act(async () => openFallback.click());
		expect(invoke).toHaveBeenCalledWith("app:openFile", "/repo/fallback.pdf");

		const removeBtn = chip.querySelector<HTMLButtonElement>('button[aria-label="Remove"]')!;
		expect(removeBtn.disabled).toBe(false);
		await act(async () => removeBtn.click());

		const buttons = [...container.querySelectorAll("button")];
		const decline = buttons.find(btn => btn.textContent?.trim() === "Decline")!;
		const cancel = buttons.find(btn => btn.textContent?.trim() === "Cancel")!;
		expect(decline.disabled).toBe(false);
		expect(cancel.disabled).toBe(false);
		await act(async () => decline.click());
		await act(async () => cancel.click());
		expect(send.mock.calls).toEqual([
			[{ ev: "action", sf: "surface", id: "att-1", act: "remove" }],
			[{ ev: "action", sf: "surface", id: "btn-decline", act: "action:decline" }],
			[{ ev: "action", sf: "surface", id: "btn-cancel", act: "action:cancel" }],
		]);

		// In read-only mode, remove is disabled and sends nothing.
		send.mockClear();
		await act(async () => root.render(createElement(NodeView, { node: group, context: { ...context, readOnly: true } })));
		const readOnlyRemove = container.querySelector<HTMLButtonElement>('button[aria-label="Remove"]')!;
		expect(readOnlyRemove.disabled).toBe(true);
		await act(async () => readOnlyRemove.click());
		expect(send).not.toHaveBeenCalled();
	} finally {
		await act(async () => root.unmount());
		container.remove();
		if (previousVomp) Object.defineProperty(window, "vomp", previousVomp);
		else Reflect.deleteProperty(window, "vomp");
		vi.unstubAllGlobals();
	}
});

it("renders omp 19.4.8 changelog card head and meta cleanly across collapsible, static, and meta-only variants", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
	const send = vi.fn();
	const context: NodeContext = { sf: "surface", readOnly: false, send, keys: vi.fn(), render: () => null };
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	try {
		const staticCard: TspNode = {
			id: "changelog-static",
			k: "card",
			p: { role: "omp.changelog", icon: "newspaper", head: "What's New", meta: "v19.4.8 · 2 releases" },
			c: [{ id: "body", k: "text", p: { text: "Session tree defaults to Branches." } }],
		};
		await act(async () => root.render(createElement(NodeView, { node: staticCard, context })));
		expect(container.querySelector("h3")?.textContent).toBe("What's New");
		expect(container.querySelector("h3")?.parentElement?.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
		expect(container.textContent).toContain("v19.4.8 · 2 releases");
		expect(container.textContent).toContain("Session tree defaults to Branches.");

		const collapsibleCard: TspNode = {
			id: "changelog-collapsible",
			k: "card",
			p: { role: "omp.changelog", icon: "newspaper", head: "What's New", meta: "v19.4.8 · 2 releases", collapsible: true, collapsed: false },
			c: [{ id: "body-2", k: "text", p: { text: "Resume fork tree view." } }],
		};
		await act(async () => root.render(createElement(NodeView, { node: collapsibleCard, context })));
		const summary = container.querySelector("summary")!;
		expect(summary.textContent).toContain("What's New");
		expect(summary.textContent).toContain("v19.4.8 · 2 releases");
		expect(summary.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
		expect(container.textContent).toContain("Resume fork tree view.");

		for (const unknownIcon of ["unknown-glyph", "constructor"]) {
			const unknownIconCard: TspNode = {
				id: `changelog-${unknownIcon}`,
				k: "card",
				p: { role: "omp.changelog", icon: unknownIcon, head: "What's New", meta: "v19.4.8 · 2 releases" },
				c: [{ id: `body-${unknownIcon}`, k: "text", p: { text: "Unknown icons stay omitted." } }],
			};
			await act(async () => root.render(createElement(NodeView, { node: unknownIconCard, context })));
			expect(container.querySelector("h3")?.textContent).toBe("What's New");
			expect(container.textContent).toContain("Unknown icons stay omitted.");
			expect(container.querySelector("svg")).toBeNull();
		}

		const metaOnlyCard: TspNode = {
			id: "changelog-meta-only",
			k: "card",
			p: { role: "omp.changelog", meta: "v19.4.8 · 2 releases" },
			c: [{ id: "body-3", k: "text", p: { text: "Details only." } }],
		};
		await act(async () => root.render(createElement(NodeView, { node: metaOnlyCard, context })));
		expect(container.querySelector("h3")).toBeNull();
		expect(container.textContent).toContain("v19.4.8 · 2 releases");
		expect(container.textContent).toContain("Details only.");

		const tspWarnings = warning.mock.calls.filter(([msg]) => typeof msg === "string" && msg.startsWith("TSP screen fallback:"));
		expect(tspWarnings).toEqual([]);
	} finally {
		warning.mockRestore();
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});

it("sends select on row click and enables the family action for unfolded /resume fork trees", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
	const send = vi.fn();
	const context: NodeContext = { sf: "surface", readOnly: false, send, keys: vi.fn(), render: () => null };
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	try {
		const sessionsPicker: TspNode = {
			id: "resume-picker",
			k: "picker",
			p: {
				role: "omp.picker.sessions",
				title: "Resume session",
				layout: "tree",
				query: null,
				selected: "s1",
				items: [
					{ id: "s1", label: "Main thread", depth: 0 },
					{ id: "s2", label: "Forked branch", depth: 1 },
				],
				actions: [
					{ id: "resume", label: "Resume", primary: true },
					{ id: "family", label: "Fold forks" },
				],
			},
		};
		await act(async () => root.render(createElement(NodeView, { node: sessionsPicker, context })));
		const options = [...container.querySelectorAll<HTMLElement>('[role="option"]')];
		expect(options).toHaveLength(2);
		await act(async () => options[1]!.click());
		expect(send).toHaveBeenCalledWith({ ev: "select", sf: "surface", id: "resume-picker", item: "s2" });

		send.mockClear();
		const familyBtn = [...container.querySelectorAll("button")].find(button => button.textContent?.trim() === "Fold forks")!;
		expect(familyBtn.disabled).toBe(false);
		await act(async () => familyBtn.click());
		expect(send).toHaveBeenCalledWith({ ev: "action", sf: "surface", id: "resume-picker", act: "family" });

		const tspWarnings = warning.mock.calls.filter(([msg]) => typeof msg === "string" && msg.startsWith("TSP screen fallback:"));
		expect(tspWarnings).toEqual([]);
	} finally {
		warning.mockRestore();
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});

it("renders omp 19.7.0 pick buttons, underline tab icons/badges/close actions, expired tools, stacked hatched meters, and filters hidden menu entries", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const { menuEntryActions } = await import("@shared/tsp/roles");
	const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
	const send = vi.fn();
	const context: NodeContext = { sf: "surface", readOnly: false, send, keys: vi.fn(), render: () => null };
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	try {
		expect(menuEntryActions([{ id: "copy", hidden: true }, { id: "open" }, "-"])).toEqual(["open"]);
		const doc: TspNode = {
			id: "jobs",
			k: "col",
			p: { role: "omp.jobs.bar" },
			c: [
				{
					id: "tabs",
					k: "tabs",
					p: {
						role: "omp.jobs.tabs",
						active: "bg_1",
						items: [
							{ id: "bg_1", label: "Build", icon: "spinner", tone: "accent", badge: "2s", title: "Background build", aria: "Build job", close: "Cancel job: Build" },
							{ id: "bg_2", label: "Tests", icon: "check", tone: "success", badge: "done" },
						],
					},
				},
				{
					id: "wait-tool",
					k: "tool",
					p: { name: "wait", title: "Wait", status: "done", expired: true },
				},
				{
					id: "ctx-meter",
					k: "meter",
					p: {
						value: 0.72,
						label: "72%",
						total: "200K",
						parts: [
							{ value: 0.45, token: "accent", label: "Kept" },
							{ value: 0.27, token: "muted", label: "Trimmed", hatch: true },
						],
						marks: [
							{ at: 0.45, tone: "accent", title: "Cancel queued compaction", act: "compaction.cancel" },
							{ at: 0.9, tone: "warning", title: "Window limit" },
						],
					},
				},
				{
					id: "menu-1",
					k: "menu",
					p: {
						text: "Options",
						items: [
							{ id: "copy", label: "Copy", hidden: true },
							{ id: "show", label: "Show" },
							{ id: "hide", label: "Hidden radio", radio: "vis", hidden: true },
						],
					},
				},
				{
					id: "pick-btn",
					k: "button",
					p: { role: "omp.btn", text: "Continue", actions: { click: "pick:0" } },
				},
			],
		};
		await act(async () => root.render(createElement(NodeView, { node: doc, context })));
		expect(container.querySelectorAll("button button")).toHaveLength(0);
		const firstTab = container.querySelector<HTMLButtonElement>('[role="tab"][aria-label="Build job"]')!;
		expect(firstTab.title).toBe("Background build");
		expect(firstTab.textContent).toContain("Build");
		expect(firstTab.textContent).toContain("2s");
		const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Cancel job: Build"]')!;
		expect(closeBtn.disabled).toBe(false);
		await act(async () => closeBtn.click());
		expect(send).toHaveBeenCalledWith({ ev: "action", sf: "surface", id: "tabs", act: "close-tab", value: "bg_1" });

		const heading = container.querySelector("h4")!;
		expect(heading.className).toContain("line-through");
		expect(container.querySelector("[data-tsp-tool-expired]")).not.toBeNull();

		const meter = container.querySelector('[role="meter"]')!;
		expect(meter.getAttribute("aria-valuenow")).toBe("72");
		expect(container.textContent).toContain("72%");
		expect(container.textContent).toContain("200K");
		expect(meter.querySelectorAll('[data-meter-hatch="true"]')).toHaveLength(1);
		expect(meter.querySelector("button")).toBeNull();
		send.mockClear();
		const cancelMark = container.querySelector<HTMLButtonElement>('button[data-meter-mark-act="compaction.cancel"]')!;
		expect(meter.contains(cancelMark)).toBe(false);
		expect(cancelMark.disabled).toBe(false);
		await act(async () => cancelMark.click());
		expect(send).toHaveBeenCalledWith({ ev: "action", sf: "surface", id: "ctx-meter", act: "compaction.cancel" });

		const pickBtn = [...container.querySelectorAll("button")].find(btn => btn.textContent?.trim() === "Continue")!;
		expect(pickBtn.disabled).toBe(false);
		send.mockClear();
		await act(async () => pickBtn.click());
		expect(send).toHaveBeenCalledWith({ ev: "action", sf: "surface", id: "pick-btn", act: "pick:0" });

		const menuTrigger = [...container.querySelectorAll("button")].find(btn => btn.textContent?.trim() === "Options")!;
		await act(async () => menuTrigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false })));
		expect(document.body.textContent).toContain("Show");
		expect(document.body.textContent).not.toContain("Hidden radio");

		send.mockClear();
		await act(async () => root.render(createElement(NodeView, { node: doc, context: { ...context, readOnly: true } })));
		expect(container.querySelector<HTMLButtonElement>('button[aria-label="Cancel job: Build"]')!.disabled).toBe(true);
		expect(container.querySelector<HTMLButtonElement>('button[data-meter-mark-act="compaction.cancel"]')!.disabled).toBe(true);
		const tspWarnings = warning.mock.calls.filter(([msg]) => typeof msg === "string" && msg.startsWith("TSP screen fallback:"));
		expect(tspWarnings).toEqual([]);
	} finally {
		warning.mockRestore();
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});

it("renders omp 19.7.1 overlay meta/end header row, omp.title styling, and Wrapped actions without fallback warnings", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
	const send = vi.fn();
	const context: NodeContext = {
		sf: "surface",
		readOnly: false,
		send,
		keys: vi.fn(),
		render: child => createElement(NodeView, { key: child.id, node: child, context }),
	};
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	try {
		const doc: TspNode = {
			id: "col-root",
			k: "col",
			c: [
				{
					id: "ov-with-meta",
					k: "overlay",
					p: { role: "omp.composer.chipPreview", head: "notes.json", meta: "42 lines", end: "edit-btn" },
					c: [
						{ id: "edit-btn", k: "button", p: { text: "Close preview", actions: { click: "close" } } },
						{ id: "body-title", k: "text", p: { role: "omp.title", text: "1,240" } },
						{ id: "btn-later", k: "button", p: { text: "Not now", actions: { click: "later" } } },
						{ id: "btn-play", k: "button", p: { text: "Play", actions: { click: "play" } } },
						{ id: "btn-prev", k: "button", p: { text: "Back", actions: { click: "prev" } } },
					],
				},
				{
					id: "ov-plain",
					k: "overlay",
					p: { head: "Plain Overlay", end: "missing-end" },
					c: [{ id: "plain-child", k: "text", p: { text: "Only child" } }],
				},
			],
		};
		await act(async () => root.render(createElement(NodeView, { node: doc, context })));

		const metaOverlay = container.querySelector('[data-tsp-id="ov-with-meta"]')!;
		const headings = metaOverlay.querySelectorAll("h3");
		expect(headings).toHaveLength(1);
		expect(headings[0]!.textContent).toBe("notes.json");
		expect(metaOverlay.textContent).toContain("42 lines");
		expect(metaOverlay.querySelectorAll('[data-tsp-id="edit-btn"]')).toHaveLength(1);
		expect(headings[0]!.parentElement?.querySelector('[data-tsp-id="edit-btn"]')).not.toBeNull();

		const heroTitle = container.querySelector('[data-tsp-id="body-title"] p')!;
		expect(heroTitle.className).toContain("text-xl");
		expect(heroTitle.textContent).toBe("1,240");

		for (const [label, actName] of [["Not now", "later"], ["Play", "play"], ["Back", "prev"]] as const) {
			const button = [...container.querySelectorAll("button")].find(btn => btn.textContent?.trim() === label)!;
			expect(button.disabled).toBe(false);
			send.mockClear();
			await act(async () => button.click());
			expect(send).toHaveBeenCalledWith({ ev: "action", sf: "surface", id: `btn-${actName}`, act: actName });
		}

		const plainOverlay = container.querySelector('[data-tsp-id="ov-plain"]')!;
		expect(plainOverlay.querySelectorAll("h3")).toHaveLength(0);
		expect(plainOverlay.textContent).toBe("Only child");

		const tspWarnings = warning.mock.calls.filter(([msg]) => typeof msg === "string" && msg.startsWith("TSP screen fallback:"));
		expect(tspWarnings).toEqual([]);
	} finally {
		warning.mockRestore();
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});

it("renders omp 19.8.2 omp.btw.aside card cleanly without fallback warnings", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
	const context: NodeContext = {
		sf: "surface",
		readOnly: false,
		send: vi.fn(),
		keys: vi.fn(),
		render: child => createElement(NodeView, { key: child.id, node: child, context }),
	};
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	try {
		const doc: TspNode = {
			id: "aside-1",
			k: "col",
			p: { role: "omp.btw.aside", tone: "success", gap: "sm" },
			c: [
				{
					id: "aside-head",
					k: "row",
					p: { role: "omp.btw.aside.head", gap: "sm", align: "center" },
					c: [
						{
							id: "aside-q",
							k: "text",
							p: {
								role: "omp.btw.aside.question",
								spans: [{ s: "accent", t: "aside" }, { s: "muted", t: "  How is the build going?" }],
							},
						},
					],
				},
				{ id: "aside-a", k: "md", p: { role: "omp.btw.aside.answer", text: "Tests are running." } },
				{
					id: "aside-req",
					k: "text",
					p: { role: "omp.btw.aside.request", spans: [{ s: "accent", t: "→ " }, { s: "muted", t: "Also update CHANGELOG" }] },
				},
				{ id: "aside-note", k: "text", p: { role: "omp.btw.aside.note", spans: [{ s: "success", t: "Passed to the agent" }] } },
			],
		};
		await act(async () => root.render(createElement(NodeView, { node: doc, context })));
		const card = container.querySelector(".tsp-btw-aside")!;
		expect(card).not.toBeNull();
		expect(card.textContent).toContain("How is the build going?");
		expect(card.textContent).toContain("Tests are running.");
		expect(card.textContent).toContain("Also update CHANGELOG");
		expect(card.textContent).toContain("Passed to the agent");
		const tspWarnings = warning.mock.calls.filter(([msg]) => typeof msg === "string" && msg.startsWith("TSP screen fallback:"));
		expect(tspWarnings).toEqual([]);
	} finally {
		warning.mockRestore();
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});

it("renders omp 19.8.9 omp.app.live card with live voice controls without fallback warnings", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
	const context: NodeContext = {
		sf: "surface",
		readOnly: false,
		send: vi.fn(),
		keys: vi.fn(),
		render: child => createElement(NodeView, { key: child.id, node: child, context }),
	};
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	try {
		const doc: TspNode = {
			id: "live-1",
			k: "col",
			p: { role: "omp.app.live", gap: "sm" },
			c: [
				{
					id: "live-controls",
					k: "row",
					p: { role: "omp.app.live.controls", gap: "sm", align: "center" },
					c: [
						{ id: "live-model", k: "button", p: { text: "Model", actions: { click: "model" } } },
						{ id: "live-mic", k: "button", p: { text: "Mic", actions: { click: "mic" } } },
						{ id: "live-speaker", k: "button", p: { text: "Speaker", actions: { click: "speaker" } } },
						{ id: "live-mute", k: "button", p: { text: "Mute", actions: { click: "mute" } } },
						{ id: "live-end", k: "button", p: { text: "End", actions: { click: "end" } } },
					],
				},
			],
		};
		await act(async () => root.render(createElement(NodeView, { node: doc, context })));
		expect(container.textContent).toContain("Model");
		expect(container.textContent).toContain("Mic");
		expect(container.textContent).toContain("Speaker");
		expect(container.textContent).toContain("Mute");
		expect(container.textContent).toContain("End");
		const tspWarnings = warning.mock.calls.filter(([msg]) => typeof msg === "string" && msg.startsWith("TSP screen fallback:"));
		expect(tspWarnings).toEqual([]);
	} finally {
		warning.mockRestore();
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});

it("renders omp 19.8.10 console overlay and omp 19.8.11 BtwNote without fallback warnings", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
	const context: NodeContext = {
		sf: "surface",
		readOnly: false,
		send: vi.fn(),
		keys: vi.fn(),
		render: child => createElement(NodeView, { key: child.id, node: child, context }),
	};
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	try {
		const doc: TspNode = {
			id: "root-col",
			k: "col",
			c: [
				{
					id: "console-1",
					k: "col",
					p: { role: "omp.overlay.console", gap: "sm" },
					c: [
						{
							id: "console-head",
							k: "row",
							p: { role: "omp.console.head", gap: "sm", align: "center" },
							c: [
								{ id: "console-icon", k: "icon", p: { name: "terminal" } },
								{ id: "console-cmd", k: "text", p: { role: "omp.console.command", text: "npm test" } },
								{ id: "console-min", k: "button", p: { icon: "minus", title: "Minimize", actions: { click: "minimize" } } },
								{ id: "console-kill", k: "button", p: { icon: "x", title: "Force kill", actions: { click: "kill" } } },
							],
						},
					],
				},
				{
					id: "btw-note-1",
					k: "col",
					p: { role: "omp.btw.aside", gap: "sm" },
					c: [
						{
							id: "btw-note-head",
							k: "row",
							p: { role: "omp.btw.aside.head", gap: "sm" },
							c: [
								{
									id: "btw-note-q",
									k: "text",
									p: {
										role: "omp.btw.aside.question",
										spans: [{ s: "accent", t: "◆ btw" }, { s: "muted", t: "  Check " }, { s: "muted mono", t: "foo.ts" }],
									},
								},
							],
						},
						{
							id: "btw-note-turn",
							k: "col",
							p: { role: "omp.btw.aside.turn", gap: "sm" },
							c: [
								{
									id: "btw-inject",
									k: "col",
									p: { role: "omp.btw.inject", tone: "user", gap: "xs" },
									c: [
										{ id: "btw-inject-text", k: "text", p: { text: "Fix foo.ts" } },
										{ id: "btw-inject-action", k: "text", p: { role: "omp.btw.inject.action", spans: [{ s: "customMessageLabel", t: "Send as steer" }] } },
									],
								},
							],
						},
					],
				},
			],
		};
		await act(async () => root.render(createElement(TooltipProvider, { children: createElement(NodeView, { node: doc, context }) })));
		expect(container.textContent).toContain("npm test");
		expect(container.textContent).toContain("foo.ts");
		expect(container.textContent).toContain("Send as steer");
		expect(container.querySelector(".font-mono")?.textContent).toBe("foo.ts");
		expect(container.querySelector('button[aria-label="Minimize"]')).not.toBeNull();
		expect(container.querySelector('button[aria-label="Force kill"]')).not.toBeNull();
		const tspWarnings = warning.mock.calls.filter(([msg]) => typeof msg === "string" && msg.startsWith("TSP screen fallback:"));
		expect(tspWarnings).toEqual([]);
	} finally {
		warning.mockRestore();
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});

it("renders omp 19.9.0 changed-default cards with scoped Enter/Space/Escape handling and keeps generic clickable containers unchanged", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
	const send = vi.fn();
	const keys = vi.fn();
	const context: NodeContext = {
		sf: "surface",
		readOnly: false,
		send,
		keys,
		render: child => createElement(NodeView, { key: child.id, node: child, context }),
	};
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	try {
		const scene: TspNode = {
			id: "cd",
			k: "col",
			p: { role: "omp.setup.changed-default" },
			c: [
				{
					id: "cd.intro",
					k: "col",
					p: { role: "omp.setup.changed-default.intro" },
					c: [{ id: "cd.title", k: "text", p: { role: "omp.setup.changed-default.title", spans: [{ s: "strong", t: "Compact mode has a new default" }] } }],
				},
				{ id: "cd.why", k: "text", p: { role: "omp.setup.changed-default.why", text: "Why try it? More lines fit on screen." } },
				{
					id: "cd.cards",
					k: "row",
					p: { role: "omp.setup.changed-default.cards" },
					c: [
						{
							id: "cd.keep",
							k: "col",
							p: { role: "omp.setup.changed-default.card", tone: "accent", actions: { click: "pick", dblclick: "confirm" } },
							c: [
								{ id: "cd.keep.tag", k: "text", p: { role: "omp.setup.changed-default.tag", text: "Your setting" } },
								{ id: "cd.keep.val", k: "text", p: { role: "omp.setup.changed-default.value", text: "Standard" } },
							],
						},
						{
							id: "cd.new",
							k: "col",
							p: { role: "omp.setup.changed-default.card", actions: { click: "pick", dblclick: "confirm" } },
							c: [
								{ id: "cd.new.tag", k: "text", p: { role: "omp.setup.changed-default.tag", text: "New default" } },
								{ id: "cd.new.val", k: "text", p: { role: "omp.setup.changed-default.value", text: "Compact" } },
							],
						},
					],
				},
				{
					id: "cd.foot",
					k: "row",
					p: { role: "omp.setup.changed-default.foot" },
					c: [{ id: "cd.confirm", k: "button", p: { text: "Keep my setting", actions: { click: "confirm" } } }],
				},
			],
		};

		await act(async () => root.render(createElement(NodeView, { node: scene, context })));
		expect(container.querySelector(".tsp-changed-default")).not.toBeNull();
		expect(container.querySelector(".tsp-changed-default-cards")).not.toBeNull();
		const keepCard = container.querySelector<HTMLElement>('[data-tsp-id="cd.keep"]')!;
		const newCard = container.querySelector<HTMLElement>('[data-tsp-id="cd.new"]')!;
		const confirmBtn = [...container.querySelectorAll("button")].find(btn => btn.textContent?.trim() === "Keep my setting")!;
		expect(keepCard.getAttribute("role")).toBe("button");
		expect(keepCard.getAttribute("aria-pressed")).toBe("true");
		expect(keepCard.getAttribute("data-tone")).toBe("accent");
		expect(newCard.getAttribute("aria-pressed")).toBe("false");
		expect(newCard.tabIndex).toBe(0);

		await act(async () => newCard.click());
		expect(send).toHaveBeenCalledWith({ ev: "action", sf: "surface", id: "cd.new", act: "pick" });
		send.mockClear();

		await act(async () => newCard.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
		expect(send).toHaveBeenCalledWith({ ev: "action", sf: "surface", id: "cd.new", act: "confirm" });
		send.mockClear();

		// Enter on unpicked card picks; Enter on picked card confirms.
		await act(async () => newCard.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
		expect(send).toHaveBeenCalledWith({ ev: "action", sf: "surface", id: "cd.new", act: "pick" });
		send.mockClear();
		await act(async () => keepCard.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
		expect(send).toHaveBeenCalledWith({ ev: "action", sf: "surface", id: "cd.keep", act: "confirm" });
		send.mockClear();

		// Space prevents scroll on keydown and activates pick on keyup only after keydown.
		const orphanUp = new KeyboardEvent("keyup", { key: " ", bubbles: true, cancelable: true });
		await act(async () => newCard.dispatchEvent(orphanUp));
		expect(send).not.toHaveBeenCalled();

		const spaceDown = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
		await act(async () => newCard.dispatchEvent(spaceDown));
		expect(spaceDown.defaultPrevented).toBe(true);
		expect(send).not.toHaveBeenCalled();
		const spaceUp = new KeyboardEvent("keyup", { key: " ", bubbles: true, cancelable: true });
		await act(async () => newCard.dispatchEvent(spaceUp));
		expect(send).toHaveBeenCalledWith({ ev: "action", sf: "surface", id: "cd.new", act: "pick" });
		send.mockClear();

		// Escape sends \x1b once from either card or footer button inside changed-default.
		const cardEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
		await act(async () => newCard.dispatchEvent(cardEsc));
		expect(cardEsc.defaultPrevented).toBe(true);
		expect(keys).toHaveBeenCalledTimes(1);
		expect(keys).toHaveBeenCalledWith("\x1b");
		keys.mockClear();

		const btnEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
		await act(async () => confirmBtn.dispatchEvent(btnEsc));
		expect(btnEsc.defaultPrevented).toBe(true);
		expect(keys).toHaveBeenCalledTimes(1);
		expect(keys).toHaveBeenCalledWith("\x1b");
		keys.mockClear();

		// Escape inside a nested input control does NOT trigger changed-default dismissal.
		const nestedInput = document.createElement("input");
		newCard.appendChild(nestedInput);
		const inputEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
		await act(async () => nestedInput.dispatchEvent(inputEsc));
		nestedInput.remove();
		expect(inputEsc.defaultPrevented).toBe(false);
		expect(keys).not.toHaveBeenCalled();

		// Read-only disables changed-default interaction and Escape.
		await act(async () => root.render(createElement(NodeView, { node: scene, context: { ...context, readOnly: true } })));
		const roCard = container.querySelector<HTMLElement>('[data-tsp-id="cd.new"]')!;
		expect(roCard.tabIndex).toBe(-1);
		expect(roCard.getAttribute("aria-disabled")).toBe("true");
		await act(async () => roCard.click());
		await act(async () => roCard.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
		await act(async () => roCard.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
		expect(send).not.toHaveBeenCalled();
		expect(keys).not.toHaveBeenCalled();

		// Generic clickable container MUST NOT gain changed-default keyboard hijacking.
		const generic: TspNode = {
			id: "generic-click",
			k: "col",
			p: { actions: { click: "open", dblclick: "confirm" } },
			c: [{ id: "generic-text", k: "text", p: { text: "Unrelated container" } }],
		};
		await act(async () => root.render(createElement(NodeView, { node: generic, context })));
		expect(container.querySelector(".tsp-changed-default-card")).toBeNull();
		const genericRoot = container.querySelector<HTMLElement>('[data-tsp-id="generic-click"]')!;
		const genericEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
		const genericSpace = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
		const genericEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
		await act(async () => {
			genericRoot.dispatchEvent(genericEnter);
			genericRoot.dispatchEvent(genericSpace);
			genericRoot.dispatchEvent(genericEsc);
		});
		expect(genericEnter.defaultPrevented).toBe(false);
		expect(genericSpace.defaultPrevented).toBe(false);
		expect(genericEsc.defaultPrevented).toBe(false);
		expect(send).not.toHaveBeenCalled();
		expect(keys).not.toHaveBeenCalled();

		// New omp 19.8.12-19.9.0 pause settlement, btw.figure, and embed roles produce zero fallback warnings.
		const extraRoles: TspNode = {
			id: "extra-roles",
			k: "col",
			c: [
				{ id: "pause-turns", k: "text", p: { role: "omp.pause.unsettled-turn-count", text: "Unsettled turns: 1" } },
				{ id: "pause-jobs", k: "text", p: { role: "omp.pause.unfinished-job-count", text: "Unfinished jobs: 2" } },
				{ id: "btw-fig", k: "col", p: { role: "omp.btw.figure" }, c: [{ id: "embed-img", k: "image", p: { role: "omp.embed", alt: "Diagram" } }] },
			],
		};
		await act(async () => root.render(createElement(NodeView, { node: extraRoles, context })));
		expect(container.textContent).toContain("Unsettled turns: 1");
		expect(container.textContent).toContain("Unfinished jobs: 2");
		const tspWarnings = warning.mock.calls.filter(([msg]) => typeof msg === "string" && msg.startsWith("TSP screen fallback:"));
		expect(tspWarnings).toEqual([]);
	} finally {
		warning.mockRestore();
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});
