import type * as FsPromisesModule from "node:fs/promises";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RelayEvents } from "./relay";
import type { SessionsChangedInfo } from "./sessions";

const spies = vi.hoisted(() => ({
	root: "",
	statPaths: [] as string[],
	onSessionsChangedCb: null as ((info: SessionsChangedInfo) => void) | null,
	data: null as ((data: string | Buffer) => void) | null,
	exit: null as ((event: { exitCode: number }) => void) | null,
	events: {} as RelayEvents,
	rooms: new Set<string>(),
	location: undefined as { cwd: string; sessionFile: string | null; sessionId: string } | undefined,
	historyDbPath: undefined as string | undefined,
	writes: vi.fn(),
	kill: vi.fn(),
	resize: vi.fn(),
	requestShutdown: vi.fn(),
}));

vi.mock("node:fs/promises", async importOriginal => {
	const actual = await importOriginal<typeof FsPromisesModule>();
	return {
		...actual,
		stat: (async (target: Parameters<typeof actual.stat>[0], ...rest: unknown[]) => {
			try {
				return await (actual.stat as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
			} finally {
				spies.statPaths.push(String(target));
			}
		}) as typeof actual.stat,
	};
});

vi.mock("node-pty", () => ({
	spawn: vi.fn(() => ({
		pid: 456,
		onData: (fn: typeof spies.data) => (spies.data = fn),
		onExit: (fn: typeof spies.exit) => (spies.exit = fn),
		write: spies.writes,
		kill: spies.kill,
		resize: spies.resize,
	})),
}));
vi.mock("./windows-pty-cleanup", () => ({ releaseWindowsConpty: vi.fn(async () => {}) }));
vi.mock("../env", () => ({ userEnv: async () => ({}), ptyEnv: (env: unknown) => env }));
vi.mock("../ipc", () => ({ broadcast: vi.fn() }));
vi.mock("../prefs", () => ({ getPrefs: () => ({ archivedSessions: [], extraProjects: [], theme: "light", reducedMotion: "off" }) }));
vi.mock("../services/diagnostics/events", () => ({ writeDiagnostic: vi.fn() }));
vi.mock("./cli", () => ({
	runOmpJson: async (args: string[]) => {
		if (args[1] === "list") {
			return { hosts: [{ instanceId: "host", generation: 1, pid: 456, startedAt: Date.now(), sessionId: "s-live", cwd: spies.root }] };
		}
		return { url: "ws://localhost:9999/r/room.key", generation: 1 };
	},
}));
vi.mock("./locate", () => ({ ompPath: async () => "/omp" }));
vi.mock("./refused", () => ({ ompStartError: (error: unknown) => error }));
vi.mock("./paths", () => ({ sessionsDir: () => spies.root, agentDir: () => spies.root }));
vi.mock("./sessions", () => ({
	findSessionFile: async () => null,
	onSessionsChanged: (cb: (info: SessionsChangedInfo) => void) => {
		spies.onSessionsChangedCb = cb;
		return () => { spies.onSessionsChangedCb = null; };
	},
}));
vi.mock("./relay", () => ({
	LoopbackRelay: class {
		url = "ws://localhost:9999";
		set events(events: RelayEvents) {
			spies.events = {
				...events,
				onHostOpen: room => { spies.rooms.add(room); events.onHostOpen?.(room); },
				onHostClose: room => { spies.rooms.delete(room); events.onHostClose?.(room); },
			};
		}
		start = async () => {};
		hasRoom(room: string) { return spies.rooms.has(room); }
		stop() { spies.rooms.clear(); }
	},
}));
vi.mock("electron", () => ({
	app: { getPath: () => "/nonexistent/visual-omp-host-polling-test-profile" },
	BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
	dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) },
	nativeTheme: { on: vi.fn(), removeListener: vi.fn(), shouldUseDarkColors: false },
	systemPreferences: { getAnimationSettings: () => ({ prefersReducedMotion: false }) },
}));
vi.mock("./native-bridge", () => ({
	createNativeBridge: async () => ({
		extensionPath: "/native.mjs",
		url: "http://127.0.0.1/native",
		requestShutdown: spies.requestShutdown,
		editorDraft: vi.fn(async () => ({ text: "", cleared: true, imageChips: 0, imageSymbol: "IMAGE" })),
		watchPrompt: vi.fn(async () => ({ emptyResume: false })),
		forgetPrompt: vi.fn(),
		onPromptInput: null,
		onSnapshot: null,
		snapshot: {
			get location() { return spies.location; },
			get historyDbPath() { return spies.historyDbPath; },
			get shutdown() { return undefined; },
		},
		beginGeneration: vi.fn(),
		close: async () => {},
	}),
}));

import { clearSessionRecapsCache } from "./host-observations";
import { getHost, setHostsVisible, startHost, stopAllHosts } from "./host";

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	clearSessionRecapsCache();
	setHostsVisible(true);
	spies.root = await mkdtemp(join(tmpdir(), "vomp-host-poll-"));
	spies.statPaths.length = 0;
	spies.location = undefined;
	spies.historyDbPath = undefined;
	spies.rooms.clear();
	spies.writes.mockReset();
	spies.kill.mockReset();
	spies.requestShutdown.mockReset();
});

afterEach(async () => {
	vi.useRealTimers();
	setHostsVisible(true);
	spies.exit?.({ exitCode: 0 });
	await stopAllHosts();
	await rm(spies.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function waitForReal(check: () => void, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			check();
			await new Promise<void>(resolve => setTimeout(resolve, 0));
			return;
		} catch (error) {
			if (Date.now() >= deadline) throw error;
			await new Promise<void>(resolve => setTimeout(resolve, 10));
		}
	}
}

describe("SessionHost positive-only stat cache and hidden backoff (A-11)", () => {
	it("never caches ENOENT, caches verified positive paths, and invalidates on path/session/delete changes", async () => {
		const started = await startHost({ cwd: spies.root });
		const host = getHost(started.hostId);
		const planned = join(spies.root, "deferred.jsonl");
		spies.location = { cwd: spies.root, sessionId: "s-1", sessionFile: planned };

		// Unwritten file: ENOENT must NOT be cached across ticks.
		await vi.advanceTimersByTimeAsync(500);
		await waitForReal(() => expect(spies.statPaths.filter(p => p === planned).length).toBeGreaterThanOrEqual(1));
		expect(host.state.sessionFile).toBeNull();
		await vi.advanceTimersByTimeAsync(500);
		await waitForReal(() => expect(spies.statPaths.filter(p => p === planned).length).toBeGreaterThanOrEqual(2));
		expect(host.state.sessionFile).toBeNull();

		// Materialize the exact same path -> transitions null -> planned and caches positive result.
		await writeFile(planned, `${JSON.stringify({ type: "session", id: "s-1", cwd: spies.root })}\n`, "utf8");
		spies.statPaths.length = 0;
		await vi.advanceTimersByTimeAsync(500);
		await waitForReal(() => expect(host.state.sessionFile).toBe(planned));
		expect(spies.statPaths.filter(p => p === planned)).toHaveLength(1);

		// Subsequent idle ticks with unchanged path must perform 0 stat calls.
		spies.statPaths.length = 0;
		await vi.advanceTimersByTimeAsync(2000);
		expect(spies.statPaths.filter(p => p === planned)).toHaveLength(0);

		// Switching session (/new) to an unwritten path invalidates the cache and reports null.
		const nextUnwritten = join(spies.root, "new-chat.jsonl");
		spies.location = { cwd: spies.root, sessionId: "s-2", sessionFile: nextUnwritten };
		await vi.advanceTimersByTimeAsync(500);
		await waitForReal(() => expect(host.state.sessionId).toBe("s-2"));
		expect(host.state.sessionFile).toBeNull();
		expect(spies.statPaths.filter(p => p === nextUnwritten)).toHaveLength(1);

		// Materialize new-chat.jsonl, verify cached, then delete it and trigger watcher rename invalidation.
		await writeFile(nextUnwritten, `${JSON.stringify({ type: "session", id: "s-2", cwd: spies.root })}\n`, "utf8");
		await vi.advanceTimersByTimeAsync(500);
		await waitForReal(() => expect(host.state.sessionFile).toBe(nextUnwritten));

		await unlink(nextUnwritten);
		spies.onSessionsChangedCb?.({ hasRename: true });
		spies.statPaths.length = 0;
		await vi.advanceTimersByTimeAsync(500);
		await waitForReal(() => expect(host.state.sessionFile).toBeNull());
		expect(spies.statPaths.filter(p => p === nextUnwritten)).toHaveLength(1);
	});

	it("backs off #pollFocus while hidden, flushes immediately on show, and cancels cleanly on stop", async () => {
		const started = await startHost({ cwd: spies.root });
		const host = getHost(started.hostId);
		const dbFile = join(spies.root, "history.db");
		const db = new DatabaseSync(dbFile);
		db.exec("CREATE TABLE session_recaps(id INTEGER PRIMARY KEY, session_id TEXT, recap TEXT, created_at INTEGER)");
		db.prepare("INSERT INTO session_recaps VALUES(?,?,?,?)").run(1, "s-vis", "Recap 1", 10);
		db.close();

		spies.historyDbPath = dbFile;
		spies.location = { cwd: spies.root, sessionId: "s-vis", sessionFile: null };

		await vi.advanceTimersByTimeAsync(500);
		await waitForReal(() => expect(host.state.notices?.[0]?.text).toBe("Recap 1"));

		// Hide window -> 500ms polling backs off to 10s, so 3s of hidden time sees 0 ticks.
		setHostsVisible(false);
		const updateDb = new DatabaseSync(dbFile);
		updateDb.prepare("INSERT INTO session_recaps VALUES(?,?,?,?)").run(2, "s-vis", "Recap 2 while hidden", 20);
		updateDb.close();

		await vi.advanceTimersByTimeAsync(3000);
		expect(host.state.notices?.[0]?.text).toBe("Recap 1");

		// Showing the window flushes #pollFocus immediately without waiting for the next interval.
		setHostsVisible(true);
		await waitForReal(() => expect(host.state.notices?.[0]?.text).toBe("Recap 2 while hidden"));

		// Hiding again and stopping must flush pending state once and cancel periodic polling.
		setHostsVisible(false);
		const finalDb = new DatabaseSync(dbFile);
		finalDb.prepare("INSERT INTO session_recaps VALUES(?,?,?,?)").run(3, "s-vis", "Recap 3 at shutdown", 30);
		finalDb.close();

		const stopping = host.stop();
		await waitForReal(() => expect(host.state.notices?.[0]?.text).toBe("Recap 3 at shutdown"));
		// Calling stop() again while already closing must not trigger a second hidden flush.
		const extraDb = new DatabaseSync(dbFile);
		extraDb.prepare("INSERT INTO session_recaps VALUES(?,?,?,?)").run(4, "s-vis", "Recap 4 after closing", 40);
		extraDb.close();
		const stoppingAgain = host.stop();
		expect(stoppingAgain).toBe(stopping);
		await new Promise(resolveWait => setTimeout(resolveWait, 20));
		expect(host.state.notices?.[0]?.text).toBe("Recap 3 at shutdown");
		spies.exit?.({ exitCode: 0 });
		await stopping;
	});

	it("ignores stale async worker recaps if host exits or generation rotates while awaiting worker", async () => {
		const { registerMainDataRuntime } = await import("../workers/main-data-runtime");
		const { HostRoomController } = await import("./host-room");

		// Case 1: Host exits while readSessionRecapsAsync is in flight.
		const recapDeferred = Promise.withResolvers<Array<{ id: string; kind: "recap"; text: string; timestamp: number }> | null>();
		registerMainDataRuntime({
			readSessionRecaps: vi.fn(() => recapDeferred.promise),
		} as unknown as Parameters<typeof registerMainDataRuntime>[0]);
		try {
			const started = await startHost({ cwd: spies.root });
			const host = getHost(started.hostId);
			const dbFile = join(spies.root, "history-async.db");
			await writeFile(dbFile, "", "utf8");
			spies.historyDbPath = dbFile;
			spies.location = { cwd: spies.root, sessionId: "s-old", sessionFile: null };

			await vi.advanceTimersByTimeAsync(500);
			await waitForReal(() => expect(host.state.sessionId).toBe("s-old"));

			spies.exit?.({ exitCode: 0 });
			recapDeferred.resolve([{ id: "recap:s-old:1", kind: "recap", text: "Stale old recap", timestamp: 10_000 }]);
			await Promise.resolve();
			await Promise.resolve();
			expect(host.state.phase).toBe("exited");
			expect(host.state.notices).toEqual([]);

			// Case 2: Direct HostRoomController unit check when generation increments during await.
			const genDeferred = Promise.withResolvers<Array<{ id: string; kind: "recap"; text: string; timestamp: number }> | null>();
			registerMainDataRuntime({
				readSessionRecaps: vi.fn(() => genDeferred.promise),
			} as unknown as Parameters<typeof registerMainDataRuntime>[0]);
			const updates: Array<Record<string, unknown>> = [];
			let generation = 1;
			const controller = new HostRoomController({
				hostId: "h-room",
				relay: { hasRoom: () => false } as never,
				state: () => ({ hostId: "h-room", generation, sessionId: "s-1", notices: [], phase: "live" } as never),
				hasPty: () => true,
				hasTsp: () => true,
				isEnded: () => false,
				isClosing: () => false,
				getSpawnedAt: () => 0,
				getHostEnv: () => undefined,
				getNativeBridge: () => ({ snapshot: { historyDbPath: dbFile, location: undefined } } as never),
				getTspEpoch: () => 1,
				tspSnapshot: () => null,
				update: patch => { updates.push(patch as Record<string, unknown>); },
				onRoomOpening: () => {},
				onCancelTspRecovery: () => {},
				onRefreshTspRoom: () => {},
				onAppearanceTick: () => {},
			});

			const polling = controller.pollFocus();
			generation = 2;
			genDeferred.resolve([{ id: "recap:s-1:1", kind: "recap", text: "Stale generation recap", timestamp: 10_000 }]);
			await polling;
			expect(updates.some(patch => Array.isArray(patch.notices) && patch.notices.length > 0)).toBe(false);

			// Case 3: Rejected worker RPC treats recap reads as best-effort without clearing prior notices or setting host error.
			const priorNotices = [{ id: "recap:s-1:0", kind: "recap" as const, text: "Prior recap", timestamp: 5_000 }];
			const readSessionRecaps = vi
				.fn<() => Promise<Array<{ id: string; kind: "recap"; text: string; timestamp: number }> | null>>()
				.mockResolvedValueOnce(priorNotices)
				.mockRejectedValueOnce(new Error("Main data worker timed out running readSessionRecaps."));
			registerMainDataRuntime({ readSessionRecaps } as unknown as Parameters<typeof registerMainDataRuntime>[0]);
			let errNotices: Array<{ id: string; kind: string; text: string; timestamp: number }> = [];
			const errUpdates: Array<Record<string, unknown>> = [];
			const errController = new HostRoomController({
				hostId: "h-room-err",
				relay: { hasRoom: () => false } as never,
				state: () => ({ hostId: "h-room-err", generation: 1, sessionId: "s-1", notices: errNotices, phase: "live" } as never),
				hasPty: () => true,
				hasTsp: () => true,
				isEnded: () => false,
				isClosing: () => false,
				getSpawnedAt: () => 0,
				getHostEnv: () => undefined,
				getNativeBridge: () => ({ snapshot: { historyDbPath: dbFile, location: undefined } } as never),
				getTspEpoch: () => 1,
				tspSnapshot: () => null,
				update: patch => {
					errUpdates.push(patch as Record<string, unknown>);
					if ("notices" in patch && Array.isArray(patch.notices)) {
						errNotices = patch.notices as typeof errNotices;
					}
				},
				onRoomOpening: () => {},
				onCancelTspRecovery: () => {},
				onRefreshTspRoom: () => {},
				onAppearanceTick: () => {},
			});
			await errController.pollFocus();
			expect(errNotices).toEqual(priorNotices);
			errUpdates.length = 0;
			await expect(errController.pollFocus()).resolves.toBeUndefined();
			expect(errNotices).toEqual(priorNotices);
			expect(errUpdates.some(patch => "error" in patch && patch.error != null)).toBe(false);
		} finally {
			registerMainDataRuntime(null);
		}
	});
});
