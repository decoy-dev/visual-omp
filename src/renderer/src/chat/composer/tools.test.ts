// @vitest-environment happy-dom
import type { TspHostSnapshot } from "@shared/tsp-host";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { chatSlots } from "../../registry/slots";
import type { SessionController, SessionView } from "../../state/session";
import { TooltipProvider } from "../../ui/Tooltip";
import "../../i18n";

const mockTsp = vi.hoisted(() => ({ snapshot: null as TspHostSnapshot | null }));
const prefetch = vi.hoisted(() => vi.fn());
vi.mock("../../state/tsp/useTsp", () => ({
	useTspSelection: (_hostId: string | null, select: (snapshot: TspHostSnapshot | null) => unknown) => select(mockTsp.snapshot),
}));
vi.mock("../../features/compaction/settingsCache", () => ({ prefetchCompactionSettings: prefetch }));
// The popover's lazy compaction section reads omp through IPC; ChatCompaction.test.ts covers it.
vi.mock("../../features/compaction/ChatCompaction", () => ({ ChatCompaction: () => null }));
import { setLiveHandoffActive } from "../../features/session-tools/handoffState";
import { selectCompactionBoundaries } from "./tools";

it("keeps Compact available while working and sends /compact through the app queue", async () => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	const send = vi.fn().mockResolvedValue(undefined);
	const command = vi.fn();
	const view = { working: true, readOnly: false, guest: { state: { contextUsage: { percent: 70, tokens: 7000, contextWindow: 10000 } } } } as unknown as SessionView;
	const session = { projectPath: "/project", subscribe: () => () => {}, getSnapshot: () => view, send, command } as unknown as SessionController;
	const container = document.createElement("div"); document.body.append(container);
	const root = createRoot(container);
	try {
		const component = chatSlots.get("composer.context")!.component;
		await act(async () => root.render(createElement(TooltipProvider, null, createElement(component, { session }))));
		// The ring starts reading omp's settings before the popover opens, so the popover's preview is ready.
		expect(prefetch).toHaveBeenCalledExactlyOnceWith("/project");
		const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Context used: 70%"]')!;
		await act(async () => trigger.click());
		const compact = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Queue compaction");
		expect(compact).toBeDefined();
		expect(compact!.disabled).toBe(false);
		expect(document.body.textContent).toContain("Queues /compact for when omp finishes the current reply.");
		await act(async () => compact!.click());
		expect(send).toHaveBeenCalledExactlyOnceWith("/compact");
		expect(command).not.toHaveBeenCalled();
		const handoffNew = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Continue in new chat");
		expect(handoffNew).toBeDefined();
		expect(handoffNew!.disabled).toBe(true);
	} finally {
		await act(async () => root.unmount()); container.remove();
	}
});

it("enables Continue in new chat on an idle chat with saved history", async () => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	const view = {
		working: false,
		readOnly: false,
		mode: "live",
		host: { phase: "live", sessionFile: "/sessions/chat.jsonl" },
		guest: {
			phase: "live",
			entries: [{ type: "message", id: "u1", parentId: null, timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content: "Hi", timestamp: 1 } }],
			state: { contextUsage: { percent: 75, tokens: 7500, contextWindow: 10000 } },
		},
	} as unknown as SessionView;
	const session = { tabId: "tab-1", projectPath: "/project", sessionFile: "/sessions/chat.jsonl", subscribe: () => () => {}, getSnapshot: () => view, send: vi.fn(), command: vi.fn() } as unknown as SessionController;
	const container = document.createElement("div"); document.body.append(container);
	const root = createRoot(container);
	try {
		const component = chatSlots.get("composer.context")!.component;
		await act(async () => root.render(createElement(TooltipProvider, null, createElement(component, { session }))));
		const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Context used: 75%"]')!;
		await act(async () => trigger.click());
		const findHandoffButton = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Continue in new chat");
		expect(findHandoffButton()?.disabled).toBe(false);

		// Reacts live when a handoff is already running on this tab.
		await act(async () => setLiveHandoffActive("tab-1", true));
		expect(findHandoffButton()?.disabled).toBe(true);
		expect(findHandoffButton()?.title).toContain("already in progress");
		await act(async () => setLiveHandoffActive("tab-1", false));
		expect(findHandoffButton()?.disabled).toBe(false);
	} finally {
		setLiveHandoffActive("tab-1", false);
		await act(async () => root.unmount()); container.remove();
	}
});

it("disables Continue in new chat while the live guest is still syncing", async () => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	const view = {
		working: false,
		readOnly: false,
		mode: "live",
		host: { phase: "live", sessionFile: "/sessions/chat.jsonl" },
		guest: {
			phase: "connecting",
			entries: [],
			state: { contextUsage: { percent: 45, tokens: 4500, contextWindow: 10000 } },
		},
		history: {
			entries: [{ type: "message", id: "u1", parentId: null, timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content: "Old", timestamp: 1 } }],
		},
	} as unknown as SessionView;
	const session = { tabId: "tab-syncing", projectPath: "/project", sessionFile: "/sessions/chat.jsonl", subscribe: () => () => {}, getSnapshot: () => view, send: vi.fn(), command: vi.fn() } as unknown as SessionController;
	const container = document.createElement("div"); document.body.append(container);
	const root = createRoot(container);
	try {
		const component = chatSlots.get("composer.context")!.component;
		await act(async () => root.render(createElement(TooltipProvider, null, createElement(component, { session }))));
		const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Context used: 45%"]')!;
		await act(async () => trigger.click());
		const handoffNew = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Continue in new chat");
		expect(handoffNew?.disabled).toBe(true);
		expect(handoffNew?.title).toContain("Wait for omp");
	} finally {
		await act(async () => root.unmount()); container.remove();
	}
});

it("re-enables Continue in new chat immediately after handoff ends even when a SessionView update arrived mid-handoff", async () => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	const listeners = new Set<() => void>();
	let currentView = {
		working: false,
		readOnly: false,
		mode: "live",
		host: { phase: "live", sessionFile: "/sessions/chat.jsonl" },
		guest: {
			phase: "live",
			entries: [{ type: "message", id: "u1", parentId: null, timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content: "Hi", timestamp: 1 } }],
			state: { contextUsage: { percent: 75, tokens: 7500, contextWindow: 10000 } },
		},
	} as unknown as SessionView;
	const emit = (next: SessionView) => {
		currentView = next;
		for (const listener of [...listeners]) listener();
	};
	const session = {
		tabId: "tab-mid-handoff",
		projectPath: "/project",
		sessionFile: "/sessions/chat.jsonl",
		subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
		getSnapshot: () => currentView,
		send: vi.fn(),
		command: vi.fn(),
	} as unknown as SessionController;
	const container = document.createElement("div"); document.body.append(container);
	const root = createRoot(container);
	try {
		const component = chatSlots.get("composer.context")!.component;
		await act(async () => root.render(createElement(TooltipProvider, null, createElement(component, { session }))));
		const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Context used: 75%"]')!;
		await act(async () => trigger.click());
		const findHandoffButton = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Continue in new chat");
		expect(findHandoffButton()?.disabled).toBe(false);

		await act(async () => setLiveHandoffActive("tab-mid-handoff", true));
		expect(findHandoffButton()?.disabled).toBe(true);
		expect(findHandoffButton()?.title).toContain("already in progress");

		// Emit a fresh SessionView while handoff is active (simulating a state frame or stream tick).
		await act(async () => emit({ ...currentView, guest: { ...currentView.guest!, state: { contextUsage: { percent: 76, tokens: 7600, contextWindow: 10000 } } } } as unknown as SessionView));
		expect(findHandoffButton()?.disabled).toBe(true);

		// End the live handoff without emitting any further SessionView snapshot.
		await act(async () => setLiveHandoffActive("tab-mid-handoff", false));
		expect(findHandoffButton()?.disabled).toBe(false);
		expect(findHandoffButton()?.title).not.toContain("already in progress");
	} finally {
		setLiveHandoffActive("tab-mid-handoff", false);
		await act(async () => root.unmount()); container.remove();
	}
});

it("preserves readOnly precedence over alreadyRunning in ContextTool", async () => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	const view = {
		working: false,
		readOnly: true,
		mode: "live",
		host: { phase: "live", sessionFile: "/sessions/chat.jsonl" },
		guest: {
			phase: "live",
			entries: [{ type: "message", id: "u1", parentId: null, timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content: "Hi", timestamp: 1 } }],
			state: { contextUsage: { percent: 60, tokens: 6000, contextWindow: 10000 } },
		},
	} as unknown as SessionView;
	const session = {
		tabId: "tab-readonly-handoff",
		projectPath: "/project",
		sessionFile: "/sessions/chat.jsonl",
		subscribe: () => () => {},
		getSnapshot: () => view,
		send: vi.fn(),
		command: vi.fn(),
	} as unknown as SessionController;
	const container = document.createElement("div"); document.body.append(container);
	const root = createRoot(container);
	try {
		const component = chatSlots.get("composer.context")!.component;
		await act(async () => root.render(createElement(TooltipProvider, null, createElement(component, { session }))));
		const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Context used: 60%"]')!;
		await act(async () => trigger.click());
		const findHandoffButton = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Continue in new chat");
		expect(findHandoffButton()?.disabled).toBe(true);
		const readOnlyTitle = findHandoffButton()?.title;
		expect(readOnlyTitle).toContain("read-only");

		await act(async () => setLiveHandoffActive("tab-readonly-handoff", true));
		expect(findHandoffButton()?.disabled).toBe(true);
		expect(findHandoffButton()?.title).toBe(readOnlyTitle);
	} finally {
		await act(async () => root.unmount()); container.remove();
		setLiveHandoffActive("tab-readonly-handoff", false);
	}
});

function makeTspSnapshot(marks: { at: number; icon?: string; title?: string; tone?: string }[], overrides?: { closed?: boolean; mode?: "inline" | "screen"; documentGeneration?: number }): TspHostSnapshot {
	return {
		hostId: "host-1",
		generation: 2,
		revision: 1,
		epoch: 1,
		negotiated: true,
		lifecycle: "live",
		documentGeneration: 2,
		failure: null,
		availability: { available: true, reason: null },
		surfaces: [
			{
				open: { id: "s:1", mode: overrides?.mode ?? "inline", role: "omp.session" },
				sequence: 1,
				closed: overrides?.closed ?? false,
				suspended: false,
				focus: null,
				settled: [],
				documentGeneration: overrides?.documentGeneration ?? 2,
				document: {
					id: "s:1",
					k: "col",
					c: [
						{
							id: "g",
							k: "col",
							p: { role: "omp.editor" },
							c: [
								{
									id: "g.context",
									k: "meter",
									p: { role: "omp.composer.context", value: 0.6, style: "bar", marks },
								},
							],
						},
					],
				},
			},
		],
	} as unknown as TspHostSnapshot;
}

it("extracts live TSP compaction boundaries only from current inline context meters", () => {
	expect(selectCompactionBoundaries(null)).toBeNull();
	expect(selectCompactionBoundaries(makeTspSnapshot([{ at: 0.85, icon: "context.compaction", title: "Auto-compact at 85%" }], { closed: true }))).toBeNull();
	expect(selectCompactionBoundaries(makeTspSnapshot([{ at: 0.85, icon: "context.compaction", title: "Auto-compact at 85%" }], { mode: "screen" }))).toBeNull();
	expect(selectCompactionBoundaries(makeTspSnapshot([{ at: 0.85, icon: "context.compaction", title: "Auto-compact at 85%" }], { documentGeneration: 1 }))).toBeNull();
	expect(selectCompactionBoundaries(makeTspSnapshot([
		{ at: 0.75, icon: "context.speculation", title: "Compaction summary starts at 75%", tone: "accent" },
		{ at: 0.85, icon: "context.compaction", title: "Auto-compact at 85%" },
	]))).toEqual({ thresholdPercent: 85, speculationPercent: 75, speculationActive: true });
	expect(selectCompactionBoundaries(makeTspSnapshot([
		{ at: 0.7, title: "Compaction summary starts at 70%" },
		{ at: 0.9, title: "Auto-compact at 90%" },
	]))).toEqual({ thresholdPercent: 90, speculationPercent: 70, speculationActive: false });
	expect(selectCompactionBoundaries(makeTspSnapshot([{ at: 1.5, icon: "context.compaction" }]))).toBeNull();
});

it("renders compaction boundary ticks and aria-describedby summary without tabindex on the context bar", async () => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	mockTsp.snapshot = makeTspSnapshot([
		{ at: 0.75, icon: "context.speculation", title: "Compaction summary starts at 75%", tone: "accent" },
		{ at: 0.85, icon: "context.compaction", title: "Auto-compact at 85%" },
	]);
	const view = {
		working: false,
		readOnly: false,
		mode: "live",
		host: { hostId: "host-1", generation: 2, phase: "live" },
		guest: { phase: "live", entries: [], state: { contextUsage: { percent: 60, tokens: 120000, contextWindow: 200000 } } },
	} as unknown as SessionView;
	const session = { tabId: "tab-boundaries", projectPath: "/project", subscribe: () => () => {}, getSnapshot: () => view, send: vi.fn(), command: vi.fn() } as unknown as SessionController;
	const container = document.createElement("div"); document.body.append(container);
	const root = createRoot(container);
	try {
		const component = chatSlots.get("composer.context")?.component;
		if (!component) throw new Error("Missing composer.context slot");
		await act(async () => root.render(createElement(TooltipProvider, null, createElement(component, { session }))));
		const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Context used: 60%"]');
		if (!trigger) throw new Error("Missing context trigger");
		await act(async () => trigger.click());

		const bar = document.querySelector<HTMLElement>('[role="progressbar"]');
		expect(bar).not.toBeNull();
		expect(bar?.hasAttribute("tabindex")).toBe(false);
		const describedBy = bar?.getAttribute("aria-describedby") ?? "";
		expect(describedBy).toBeTruthy();
		const summary = document.getElementById(describedBy);
		expect(summary?.textContent).toBe("Summary running (started at 75%). Auto-compacts at 85%.");

		const specTick = document.querySelector<HTMLElement>('[data-boundary-mark="speculation"]');
		const thresholdTick = document.querySelector<HTMLElement>('[data-boundary-mark="threshold"]');
		expect(specTick?.style.left).toBe("75%");
		expect(specTick?.getAttribute("aria-hidden")).toBe("true");
		expect(thresholdTick?.style.left).toBe("85%");
		expect(thresholdTick?.getAttribute("aria-hidden")).toBe("true");
	} finally {
		mockTsp.snapshot = null;
		await act(async () => root.unmount()); container.remove();
	}
});

it("omits boundary ticks and aria-describedby when no live TSP boundaries exist", async () => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	mockTsp.snapshot = null;
	const view = {
		working: false,
		readOnly: false,
		mode: "live",
		host: { hostId: "host-1", generation: 2, phase: "live" },
		guest: { phase: "live", entries: [], state: { contextUsage: { percent: 40, tokens: 80000, contextWindow: 200000 } } },
	} as unknown as SessionView;
	const session = { tabId: "tab-no-boundaries", projectPath: "/project", subscribe: () => () => {}, getSnapshot: () => view, send: vi.fn(), command: vi.fn() } as unknown as SessionController;
	const container = document.createElement("div"); document.body.append(container);
	const root = createRoot(container);
	try {
		const component = chatSlots.get("composer.context")?.component;
		if (!component) throw new Error("Missing composer.context slot");
		await act(async () => root.render(createElement(TooltipProvider, null, createElement(component, { session }))));
		const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Context used: 40%"]');
		if (!trigger) throw new Error("Missing context trigger");
		await act(async () => trigger.click());

		const bar = document.querySelector<HTMLElement>('[role="progressbar"]');
		expect(bar?.hasAttribute("tabindex")).toBe(false);
		expect(bar?.hasAttribute("aria-describedby")).toBe(false);
		expect(document.querySelector("[data-boundary-mark]")).toBeNull();
		expect(document.querySelector("[data-context-boundaries]")).toBeNull();
	} finally {
		await act(async () => root.unmount()); container.remove();
	}
});
