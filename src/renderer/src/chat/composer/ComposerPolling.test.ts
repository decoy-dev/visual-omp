// @vitest-environment happy-dom
import { act, createElement, Fragment, type PropsWithChildren } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionController, SessionView } from "../../state/session";
import type { HostState } from "@shared/ipc";
import type { SessionModes } from "@shared/contracts/native";
import type * as MotionModule from "motion/react";
import { TooltipProvider } from "../../ui/Tooltip";
import { Composer } from "./Composer";
import { useComposerDrafts } from "./drafts";
import { screenPoller, useOmpScreen } from "../../features/session-tools/status";
import { OmpDialogCard } from "../../features/session-tools/OmpDialogCard";
import { PlanReviewCard } from "../../features/session-tools/PlanReviewCard";
import { usePlanReviewPending } from "../../features/panes/plan-review";
import { PermissionButton } from "../../features/session-tools/pickers";
import "../../i18n";

const fake = vi.hoisted(() => {
	const invoke = vi.fn();
	const events = new Map<string, Set<(payload: unknown) => void>>();
	Object.assign(window, { vomp: { platform: "darwin", invoke, on(channel: string, listener: (payload: unknown) => void) {
		let listeners = events.get(channel); if (!listeners) events.set(channel, listeners = new Set()); listeners.add(listener);
		return () => listeners.delete(listener);
	} } });
	return { invoke, events };
});
vi.mock("motion/react", async importOriginal => {
	const actual = await importOriginal<typeof MotionModule>();
	// Vitest hoists this factory before static React imports initialize.
	const { createElement } = await import("react");
	const tag = (name: string) => ({ children, initial, animate, exit, transition, layout, layoutId, layoutDependency, variants, custom, ...props }: PropsWithChildren<Record<string, unknown>>) => createElement(name, props, children);
	return { ...actual, AnimatePresence: ({ children }: PropsWithChildren) => children, motion: { ...actual.motion, div: tag("div"), span: tag("span"), li: tag("li") } };
});
vi.mock("../../state/app", () => ({ useApp: (select: (state: { prefs: { voiceInput: boolean }; btwDrawers: Record<string, boolean> }) => unknown) => select({ prefs: { voiceInput: false }, btwDrawers: {} }) }));
vi.mock("../../ui/TargetContextMenu", () => ({ TargetContextMenu: () => null }));
vi.mock("../../features/session-tools/slash", () => ({ routeSlash: vi.fn() }));
vi.mock("../../features/session-tools/typed", () => ({ sendSlashCommand: vi.fn() }));
vi.mock("../../registry/slots", () => ({ chatSlots: { use: () => [] } }));
vi.mock("../branch", () => ({ useBranchEntries: () => [] }));
vi.mock("./attach", () => ({ attachFiles: vi.fn(), attachPaths: vi.fn(), useThumbnail: () => null }));
vi.mock("./MentionPicker", () => ({ MentionPicker: () => null, useProjectFiles: () => null }));
vi.mock("./SlashMenu", () => ({ SlashMenu: () => null, useSlashCommands: () => [], slashOptions: () => null, slashAtCaret: () => null }));
vi.mock("./PromptLibrary", () => ({ PromptLibrary: () => null }));
vi.mock("./QueueTray", () => ({ QueueTray: () => null }));
vi.mock("./VoiceTool", () => ({ VoiceTool: () => null, useVoiceRequests: { getState: () => ({ requestStart: vi.fn() }) } }));
vi.mock("./tools", () => ({ QUICK_MODES: [] }));
vi.mock("./PredictionRecovery", () => ({ PredictionRecovery: () => null, acknowledgePrediction: vi.fn(), usePredictionCaptures: { getState: () => ({ merge: vi.fn() }) } }));

const modes: SessionModes = { plan: { status: "inactive" }, goal: { status: "active", objective: "Finish the task" }, vibe: { status: "inactive" }, loop: { status: "inactive" } };
let root: Root; let element: HTMLDivElement; let view: SessionView; let session: SessionController;
let fontsDescriptor: PropertyDescriptor | undefined;
const listeners = new Set<() => void>();
function setHost(mode: SessionView["mode"] = "live") {
	// The mounted consumers need only these host fields; native and collab state are separate sources.
	const host = { hostId: "host", generation: 1, transport: "tsp", tspAvailability: { available: true, reason: null } } as HostState;
	view = { ...view, mode, host };
	for (const listener of listeners) listener();
}
function StatusConsumer({ id }: { id: string }) {
	const snapshot = useOmpScreen(session);
	return createElement("output", { "data-status": id }, JSON.stringify(snapshot));
}
function PlanPending() { return createElement("output", { "data-plan-pending": true }, String(usePlanReviewPending(session))); }
async function mount() {
	await act(async () => root.render(createElement(TooltipProvider, null, createElement(Fragment, null,
		createElement(Composer, { session }), createElement(StatusConsumer, { id: "one" }), createElement(StatusConsumer, { id: "two" }),
		createElement(OmpDialogCard, { session }), createElement(PlanReviewCard, { session }), createElement(PlanPending), createElement(PermissionButton, { session })))));
	await act(async () => element.querySelector("textarea")!.focus());
}
const calls = (channel: string) => fake.invoke.mock.calls.filter(call => call[0] === channel);
async function advance(ms: number) { await act(async () => vi.advanceTimersByTimeAsync(ms)); }

beforeEach(() => {
	vi.useFakeTimers(); Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	fontsDescriptor = Object.getOwnPropertyDescriptor(document, "fonts");
	Object.defineProperty(document, "fonts", { configurable: true, value: new EventTarget() });
	listeners.clear(); fake.invoke.mockReset(); fake.events.clear();
	fake.invoke.mockImplementation(async (channel: string) => {
		if (channel === "composer:assist") return { items: null, keywords: [] };
		if (channel === "native:snapshot") return { modes, theme: null };
		if (channel === "host:screen") return ["╭── π ▶ ⬢ Opus 5.5 · ◕ xhigh ──╮", "╰─                          ─╯"];
		if (channel === "composer:tuiPrediction") return "Run the tests";
		if (channel === "config:approval") return { mode: "always-ask", supportedModes: ["always-ask", "write", "yolo"], modeSource: "project" };
		return undefined;
	});
	view = { mode: "live", readOnly: false, working: false, workingSince: null, follow: null, ownerUnverified: false, guest: null, history: null, carryover: null, displayLeaf: null, inputHistory: [], queue: [], sendingNow: [], strandedImages: false, host: null, error: null };
	session = { tabId: "polling", projectPath: "/tmp", sessionFile: null, get hostId() { return view.host?.hostId ?? null; }, getSnapshot: () => view, subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); }, btwLine: () => null } as unknown as SessionController;
	useComposerDrafts.getState().setDraft("polling", "");
	element = document.createElement("div"); document.body.append(element); root = createRoot(element);
});
afterEach(async () => {
	await act(async () => root.unmount()); useComposerDrafts.getState().forget("polling"); element.remove();
	if (fontsDescriptor) Object.defineProperty(document, "fonts", fontsDescriptor); else Reflect.deleteProperty(document, "fonts");
	vi.useRealTimers();
});

	it("restores Send after the final background wait settles", async () => {
		setHost();
		view = { ...view, working: true, guest: {
			phase: "live", endedReason: null, header: null, entries: [], state: null, agents: [], progress: new Map(), lifecycle: new Map(),
			stream: null, streamDone: false, activeTools: new Map(), backgroundTools: new Map(), working: false, awaitingAsyncWork: true,
			readOnly: false, uiRequest: null, notices: [], thinkingSelector: null, loading: null,
		} };
		useComposerDrafts.getState().setDraft("polling", "Continue after these jobs.");
		await mount();
		expect(element.querySelector('button[aria-label="Stop waiting"]')).not.toBeNull();
		expect([...element.querySelectorAll("button")].some(button => button.textContent === "Queue message")).toBe(true);
		await act(async () => {
			view = { ...view, working: false, guest: { ...view.guest!, awaitingAsyncWork: false } };
			for (const listener of listeners) listener();
		});
		await advance(500);
		expect(element.querySelector('button[aria-label="Stop waiting"]')).toBeNull();
		expect([...element.querySelectorAll("button")].some(button => button.textContent === "Queue message")).toBe(false);
		expect(element.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')?.disabled).toBe(false);
	});

it("mounts an idle TSP composer and shared consumers without painted screen or prediction reads, retaining native mode facts", async () => {
	setHost(); await mount();
	await act(async () => { await screenPoller(session).refresh(); });
	const nativeReads = calls("native:snapshot").length;
	await advance(60_000);
	expect(calls("host:screen")).toHaveLength(0); expect(calls("composer:tuiPrediction")).toHaveLength(0);
	expect(calls("native:snapshot")).toHaveLength(nativeReads);
	expect(element.querySelector('[data-status="one"]')?.textContent).toContain('"goal":"active"');
	expect(element.querySelector('[data-plan-pending]')?.textContent).toBe("false");
	await act(async () => { for (const listener of fake.events.get("native:changed") ?? []) listener({ hostId: "host", snapshot: { modes: { ...modes, goal: { status: "paused" } }, theme: null } }); });
	expect(element.querySelector('[data-status="two"]')?.textContent).toContain('"goal":"paused"');
	await act(async () => { for (const listener of fake.events.get("native:changed") ?? []) listener({ hostId: "host", snapshot: { modes: { ...modes, plan: { status: "active" }, vibe: { status: "active" }, loop: { status: "active" } }, theme: null } }); });
	expect(element.querySelector('[data-status="one"]')?.textContent).toContain('"plan":"on"');
	expect(element.querySelector('[data-status="one"]')?.textContent).toContain('"vibe":true');
	expect(element.querySelector('[data-status="one"]')?.textContent).toContain('"loop":true');
	await act(async () => { for (const listener of fake.events.get("native:changed") ?? []) listener({ hostId: "host", snapshot: { modes: { ...modes, goal: { status: "inactive" }, vibe: { status: "active" } }, theme: null } }); });
	expect(calls("host:screen")).toHaveLength(0);
});

it("starts no idle or overlay painted timer for a status consumer", async () => {
	setHost();
	await act(async () => root.render(createElement(StatusConsumer, { id: "one" })));
	expect(element.querySelector("output")?.textContent).toContain('"goal":"active"');
	expect(vi.getTimerCount()).toBe(0);
	await advance(60_000);
	expect(vi.getTimerCount()).toBe(0);
	expect(calls("host:screen")).toHaveLength(0);
	expect(calls("native:snapshot")).toHaveLength(1);
});

it("shows semantic ghost text and accepts Tab without polling omp's painted editor", async () => {
	setHost();
	view = { ...view, host: { ...view.host!, tspComposer: { sendable: true, text: "", cursor: 0, ghost: "Run the recorded tests", editorId: "e", surfaceId: "s", queued: [], blockedBy: null } } };
	fake.invoke.mockImplementation(async (channel: string) => {
		if (channel === "native:snapshot") return { modes, theme: null };
		if (channel === "composer:takePrediction") return { id: "capture", text: "Run the recorded tests", blocked: false, error: null };
		return undefined;
	});
	await mount();
	expect(element.querySelector("[data-composer-ghost]")?.textContent).toBe("Run the recorded tests");
	await act(async () => element.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })));
	expect(calls("composer:takePrediction")[0]?.[1]).toMatchObject({ hostId: "host", generation: 1, expectedGhost: "Run the recorded tests" });
	expect(useComposerDrafts.getState().drafts.polling).toBe("Run the recorded tests");
	expect(calls("composer:tuiPrediction")).toHaveLength(0);
	expect(calls("host:screen")).toHaveLength(0);
});

it("keeps a newer native mode event when the initial TSP snapshot arrives late", async () => {
	const initial = Promise.withResolvers<{ modes: SessionModes; theme: null }>();
	fake.invoke.mockImplementation(async (channel: string) => channel === "native:snapshot" ? initial.promise : undefined);
	setHost(); await mount();
	await act(async () => {
		for (const listener of fake.events.get("native:changed") ?? []) listener({ hostId: "host", snapshot: { modes: { ...modes, goal: { status: "paused" } }, theme: null } });
		initial.resolve({ modes, theme: null });
	});
	expect(element.querySelector('[data-status="one"]')?.textContent).toContain('"goal":"paused"');
	fake.invoke.mockRejectedValueOnce(new Error("Temporary native snapshot failure"));
	await act(async () => { await screenPoller(session).refresh(); });
	expect(element.querySelector('[data-status="two"]')?.textContent).toContain('"goal":"paused"');
});
