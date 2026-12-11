// @vitest-environment happy-dom
import type { AssistantMessage, SessionEntry } from "@oh-my-pi/pi-wire";
import type { PreviewChange } from "@shared/contracts/preview";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GuestSnapshot } from "../../collab/lib/client";
import type { SessionController, SessionView } from "../../state/session";
import { useLivePreview } from "./store";
import { trackSession } from "./Tracker";

function makeGuest(overrides: Partial<GuestSnapshot> = {}): GuestSnapshot {
	return {
		phase: "live",
		header: null,
		entries: [],
		stream: null,
		streamDone: true,
		activeTools: new Map(),
		backgroundTools: new Map(),
		agents: [],
		progress: new Map(),
		lifecycle: new Map(),
		uiRequest: null,
		awaitingAsyncWork: false,
		loading: null,
		...overrides,
	} as unknown as GuestSnapshot;
}

function makeStream(content: AssistantMessage["content"], timestamp = 200): AssistantMessage {
	return {
		role: "assistant",
		content,
		model: "fixture",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
		stopReason: "toolUse",
		timestamp,
	};
}

function makeUserEntry(timestamp = 100): SessionEntry {
	return {
		type: "message",
		id: `u:${timestamp}`,
		parentId: null,
		timestamp: new Date(timestamp).toISOString(),
		message: { role: "user", content: "Draw a poster", timestamp },
	};
}

describe("trackSession (A-08)", () => {
	let listeners: Set<() => void>;
	let previewChangeListeners: Set<(change: PreviewChange) => void>;
	let invoke: ReturnType<typeof vi.fn>;
	let view: SessionView;
	let session: SessionController;

	const emitSession = (next: SessionView) => {
		view = next;
		for (const listener of [...listeners]) listener();
	};

	beforeEach(() => {
		vi.useFakeTimers();
		listeners = new Set();
		previewChangeListeners = new Set();
		invoke = vi.fn(async (channel: string) => (channel === "preview:watch" ? "watch-1" : undefined));
		Object.assign(window, {
			vomp: {
				platform: "linux",
				invoke,
				on: (channel: string, listener: (value: unknown) => void) => {
					if (channel === "preview:changed") previewChangeListeners.add(listener as (change: PreviewChange) => void);
					return () => {
						if (channel === "preview:changed") previewChangeListeners.delete(listener as (change: PreviewChange) => void);
					};
				},
			},
		});
		useLivePreview.setState({ chats: {} });
		const guest = makeGuest({ entries: [makeUserEntry(100)] });
		view = {
			mode: "live",
			working: false,
			readOnly: false,
			follow: null,
			host: { hostId: "h1", generation: 1, processStartedAt: 50 },
			guest,
		} as unknown as SessionView;
		session = {
			tabId: "chat-track",
			projectPath: "/project/work",
			subscribe: (listener: () => void) => {
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
				};
			},
			getSnapshot: () => view,
		} as unknown as SessionController;
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("skips plain-text stream ticks and helper progress updates while reacting to working transitions, tool calls, and preview:changed", async () => {
		let storeNotifications = 0;
		const offStore = useLivePreview.subscribe(() => { storeNotifications++; });
		const updateSpy = vi.spyOn(useLivePreview.getState(), "update");
		const stop = trackSession(session, () => false);
		try {
			// Initial mount runs once and bails out with 0 store notifications on an empty chat.
			expect(updateSpy).toHaveBeenCalledTimes(1);
			expect(storeNotifications).toBe(0);

			// agent_start (working: true) starts preview:watch with 0 store notifications.
			emitSession({ ...view, working: true });
			await vi.advanceTimersByTimeAsync(250);
			// One run for agent_start + one follow-up run after preview:watch resolves.
			expect(invoke).toHaveBeenCalledWith("preview:watch", { folder: "/project/work", named: [], sequences: [], rendering: [] });
			expect(storeNotifications).toBe(0);
			const runsAfterStart = updateSpy.mock.calls.length;

			// 20 plain-text stream ticks + subagent progress frames trigger 0 tracker runs and 0 store updates.
			const baseGuest = view.guest!;
			for (let i = 0; i < 20; i++) {
				const progress = new Map(baseGuest.progress);
				progress.set("helper-1", {
					index: 0,
					agent: "task",
					task: "work",
					receivedAt: 200 + i,
					progress: { id: "helper-1", index: 0, agent: "task", status: "running", task: "work", recentTools: [], recentOutput: [], toolCount: i, requests: 1, tokens: i * 10, contextTokens: 0, contextWindow: 0, cost: 0, durationMs: i * 100 },
				});
				emitSession({
					...view,
					guest: {
						...baseGuest,
						stream: makeStream([{ type: "text", text: `Plain text chunk ${i}` }], 200),
						streamDone: false,
						progress,
					},
				});
			}
			await vi.advanceTimersByTimeAsync(500);
			expect(updateSpy).toHaveBeenCalledTimes(runsAfterStart);
			expect(storeNotifications).toBe(0);

			// Mid-stream write toolCall triggers Tracker within 100ms and publishes writing subject.
			emitSession({
				...view,
				guest: {
					...baseGuest,
					stream: makeStream([{ type: "toolCall", id: "w1", name: "write", arguments: { path: "poster.svg", content: "<svg>" } }], 250),
					streamDone: false,
				},
			});
			await vi.advanceTimersByTimeAsync(100);
			expect(storeNotifications).toBe(1);
			expect(useLivePreview.getState().chats["chat-track"]?.subjects[0]).toMatchObject({
				id: "call:w1",
				format: "svg",
				state: "writing",
				revision: 1,
			});

			// Subsequent toolCall argument growth updates revision.
			emitSession({
				...view,
				guest: {
					...baseGuest,
					stream: makeStream([{ type: "toolCall", id: "w1", name: "write", arguments: { path: "poster.svg", content: "<svg><rect/></svg>" } }], 250),
					streamDone: false,
				},
			});
			await vi.advanceTimersByTimeAsync(100);
			expect(useLivePreview.getState().chats["chat-track"]?.subjects[0]).toMatchObject({
				id: "call:w1",
				revision: 2,
				text: "<svg><rect/></svg>",
			});

			// preview:changed IPC event triggers Tracker even without a session event.
			for (const listener of previewChangeListeners) {
				listener({ watchId: "watch-1", path: "/project/work/chart.png", size: 512, mtimeMs: 300 });
			}
			await vi.advanceTimersByTimeAsync(100);
			expect(useLivePreview.getState().chats["chat-track"]?.subjects.some(subject => subject.path === "/project/work/chart.png")).toBe(true);

			// agent_end (working: false) transitions writing subject to stopped and stops the watcher.
			emitSession({ ...view, working: false });
			await vi.advanceTimersByTimeAsync(100);
			expect(invoke).toHaveBeenCalledWith("preview:unwatch", "watch-1");
			expect(useLivePreview.getState().chats["chat-track"]?.subjects.find(subject => subject.id === "call:w1")?.state).toBe("stopped");
		} finally {
			stop();
			offStore();
		}
	});
});
