// @vitest-environment happy-dom
import type { AssistantMessage, SessionEntry } from "@oh-my-pi/pi-wire";
import { act, createElement, Profiler, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
	Object.assign(window, {
		vomp: {
			platform: "darwin",
			on: () => () => {},
			invoke: async (channel: string) => {
				if (channel === "config:get") return { value: true, source: "default" };
				if (channel === "panes:scanMade") return [];
				if (channel === "app:info") return { homeDir: "/home/user" };
				if (channel === "config:models") return [];
				return null;
			},
		},
	});
});

vi.mock("./SessionHeader", () => ({ SessionHeader: () => null }));
vi.mock("./composer/Composer", () => ({ Composer: () => null }));
vi.mock("./transcript/Transcript", () => ({ Transcript: () => null }));

import { i18n } from "../i18n";
import { MotionProvider, TooltipProvider } from "../ui";
import type { SessionController, SessionView } from "../state/session";
import { ChatView } from "./ChatView";
import { ContextStatusItem, HelpersStatusItem, ModelStatusItem, QueueStatusItem, WorkingStatusItem } from "../shell/statusbar/ChatStatusItems";
import { OutputsBadge, PlanBadge, TasksBadge } from "../features/panes/badges";
import { HostNotices } from "../features/host-notices";
import { SuggestionsTool } from "./composer/SuggestionsTool";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } };
const assistant = (text: string, timestamp = 5000): AssistantMessage => ({
	role: "assistant",
	content: [{ type: "text", text }],
	model: "claude-sonnet",
	provider: "anthropic",
	usage,
	stopReason: "stop",
	timestamp,
});

const baseEntries: readonly SessionEntry[] = [
	{
		type: "message",
		id: "u1",
		parentId: null,
		timestamp: new Date(1000).toISOString(),
		message: { role: "user", content: "Hello", timestamp: 1000 },
	},
];

function makeView(streamText: string, overrides: Partial<SessionView> = {}): SessionView {
	return {
		mode: "live",
		readOnly: false,
		follow: null,
		ownerUnverified: false,
		working: true,
		workingSince: 1000,
		queue: [],
		displayLeaf: null,
		error: null,
		history: null,
		host: null,
		guest: {
			phase: "live",
			loading: null,
			readOnly: false,
			header: { id: "sess-stream", cwd: "/repo", timestamp: new Date(1000).toISOString(), version: 3 },
			entries: baseEntries,
			stream: assistant(streamText),
			streamDone: false,
			activeTools: new Map(),
			backgroundTools: new Map(),
			agents: [],
			progress: new Map(),
			lifecycle: new Map(),
			state: {
				sessionName: "Streaming test",
				contextUsage: { percent: 42, tokens: 42_000, contextWindow: 100_000 },
				model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
			},
			uiRequest: null,
		},
		...overrides,
	} as unknown as SessionView;
}

function createFakeSession(initial: SessionView) {
	let current = initial;
	const listeners = new Set<() => void>();
	const session = {
		tabId: "stream-isolation",
		projectPath: "/repo",
		sessionFile: null,
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		getSnapshot: () => current,
		guestClient: () => null,
		onEvent: () => () => {},
	} as unknown as SessionController;
	const emit = (next: SessionView) => {
		current = next;
		act(() => {
			for (const listener of listeners) listener();
		});
	};
	return { session, emit, current: () => current };
}

describe("A-07 narrowed SessionView subscriptions during plain-text streaming", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeAll(async () => {
		await i18n.loadNamespaces("settings");
	});

	beforeEach(() => {
		document.documentElement.dataset.motion = "reduced";
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		delete document.documentElement.dataset.motion;
		vi.restoreAllMocks();
	});

	it("renders ChatView, chrome status items, badges, notices, and composer tools zero times across 12 streaming text updates and updates when subscribed fields change", async () => {
		const fake = createFakeSession(makeView("Chunk 0"));
		const counts = new Map<string, number>();
		const wrap = (id: string, node: ReactNode) =>
			createElement(Profiler, {
				id,
				onRender: () => { counts.set(id, (counts.get(id) ?? 0) + 1); },
			}, node);

		await act(async () => {
			root.render(
				createElement(
					MotionProvider,
					null,
					createElement(
						TooltipProvider,
						null,
						wrap("chatView", createElement(ChatView, { session: fake.session, title: "Streaming test", focused: true })),
						wrap("context", createElement(ContextStatusItem, { session: fake.session, projectPath: "/repo" })),
						wrap("model", createElement(ModelStatusItem, { session: fake.session, projectPath: "/repo" })),
						wrap("queue", createElement(QueueStatusItem, { session: fake.session, projectPath: "/repo" })),
						wrap("working", createElement(WorkingStatusItem, { session: fake.session, projectPath: "/repo" })),
						wrap("helpers", createElement(HelpersStatusItem, { session: fake.session, projectPath: "/repo" })),
						wrap("outputsBadge", createElement(OutputsBadge, { session: fake.session, projectPath: "/repo" })),
						wrap("tasksBadge", createElement(TasksBadge, { session: fake.session, projectPath: "/repo" })),
						wrap("planBadge", createElement(PlanBadge, { session: fake.session, projectPath: "/repo" })),
						wrap("hostNotices", createElement(HostNotices, { session: fake.session })),
						wrap("suggestions", createElement(SuggestionsTool, { session: fake.session })),
					),
				),
			);
		});

		const baseline = new Map(counts);
		expect(baseline.get("chatView")).toBeGreaterThanOrEqual(1);
		expect(baseline.get("context")).toBeGreaterThanOrEqual(1);

		// Stream 12 plain-text token updates (same entries, same working/model/context/queue/agents).
		for (let i = 1; i <= 12; i++) {
			const prev = fake.current();
			fake.emit({
				...prev,
				guest: { ...prev.guest!, stream: assistant(`Chunk ${i}`) },
			});
		}

		for (const [id, before] of baseline) {
			expect(counts.get(id), `${id} should not re-render on plain-text stream ticks`).toBe(before);
		}

		// Updating contextUsage percent re-renders ContextStatusItem without waking ChatView or QueueStatusItem.
		const beforeChatView = counts.get("chatView")!;
		const beforeContext = counts.get("context")!;
		const beforeQueue = counts.get("queue")!;
		const prev = fake.current();
		fake.emit({
			...prev,
			guest: {
				...prev.guest!,
				state: {
					...prev.guest!.state!,
					contextUsage: { percent: 55, tokens: 55_000, contextWindow: 100_000 },
				},
			},
		} as SessionView);

		expect(counts.get("context")).toBe(beforeContext + 1);
		expect(counts.get("chatView")).toBe(beforeChatView);
		expect(counts.get("queue")).toBe(beforeQueue);
		expect(container.textContent).toContain("55%");

		// Updating readOnly re-renders ChatView and SuggestionsTool without waking ContextStatusItem.
		const beforeSuggestions = counts.get("suggestions")!;
		const afterContext = counts.get("context")!;
		fake.emit({ ...fake.current(), readOnly: true });
		expect(counts.get("chatView")).toBe(beforeChatView + 1);
		expect(counts.get("suggestions")).toBe(beforeSuggestions + 1);
		expect(counts.get("context")).toBe(afterContext);
	});
});
