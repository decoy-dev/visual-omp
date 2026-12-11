import { EventEmitter } from "node:events";
import type * as FsModule from "node:fs";
import type * as FsPromisesModule from "node:fs/promises";
import { appendFile, mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => {
	let inFlightOpens = 0;
	let maxConcurrentOpens = 0;
	return {
		root: "",
		agent: "",
		broadcast: vi.fn(),
		invalidatePins: vi.fn(),
		loadPinsCalls: 0,
		pinnedIds: new Set<string>(),
		readdirCalls: [] as string[],
		openCalls: [] as string[],
		bytesReadByFile: new Map<string, number>(),
		openDelayMs: 0,
		onOpen: null as ((file: string) => Promise<void> | void) | null,
		failReadOnceOnFile: null as string | null,
		watchers: [] as Array<EventEmitter & { close: ReturnType<typeof vi.fn>; path: string; recursive: boolean }>,
		watchCalls: [] as Array<{ path: string; recursive: boolean }>,
		watchThrowOnPath: new Map<string, Error>(),
		useFakeWatch: false,
		get maxConcurrentOpens() { return maxConcurrentOpens; },
		resetCounters() {
			this.readdirCalls.length = 0;
			this.openCalls.length = 0;
			this.bytesReadByFile.clear();
			this.loadPinsCalls = 0;
			inFlightOpens = 0;
			maxConcurrentOpens = 0;
		},
		enterOpen() {
			inFlightOpens++;
			if (inFlightOpens > maxConcurrentOpens) maxConcurrentOpens = inFlightOpens;
		},
		leaveOpen() {
			inFlightOpens = Math.max(0, inFlightOpens - 1);
		},
	};
});

vi.mock("node:fs", async importOriginal => {
	const actual = await importOriginal<typeof FsModule>();
	return {
		...actual,
		watch: ((target: FsModule.PathLike, optionsOrListener?: unknown, maybeListener?: unknown) => {
			if (!spies.useFakeWatch) {
				const realWatch = actual.watch as (
					p: FsModule.PathLike,
					opts?: unknown,
					listener?: unknown,
				) => FsModule.FSWatcher;
				return realWatch(target, optionsOrListener, maybeListener);
			}
			const path = String(target);
			const recursive = typeof optionsOrListener === "object" && optionsOrListener !== null && "recursive" in optionsOrListener
				? Boolean((optionsOrListener as { recursive?: unknown }).recursive)
				: false;
			spies.watchCalls.push({ path, recursive });
			const throwErr = spies.watchThrowOnPath.get(path);
			if (throwErr) throw throwErr;
			const listener = typeof optionsOrListener === "function" ? optionsOrListener : maybeListener;
			const fake = Object.assign(new EventEmitter(), {
				path,
				recursive,
				close: vi.fn(),
				ref() { return this; },
				unref() { return this; },
			});
			if (typeof listener === "function") {
				fake.on("change", listener as (...args: unknown[]) => void);
			}
			spies.watchers.push(fake);
			return fake as unknown as FsModule.FSWatcher;
		}) as typeof actual.watch,
	};
});

vi.mock("node:fs/promises", async importOriginal => {
	const actual = await importOriginal<typeof FsPromisesModule>();
	return {
		...actual,
		readdir: (async (target: FsModule.PathLike, ...rest: unknown[]) => {
			spies.readdirCalls.push(String(target));
			return (actual.readdir as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
		}) as typeof actual.readdir,
		open: (async (target: FsModule.PathLike, ...rest: unknown[]) => {
			const file = String(target);
			spies.openCalls.push(file);
			spies.enterOpen();
			try {
				if (spies.onOpen) {
					await spies.onOpen(file);
				}
				if (spies.openDelayMs > 0) {
					await new Promise(resolveDelay => setTimeout(resolveDelay, spies.openDelayMs));
				}
				const handle = await (actual.open as (...args: unknown[]) => Promise<FsPromisesModule.FileHandle>)(target, ...rest);
				const origRead = handle.read.bind(handle);
				const origClose = handle.close.bind(handle);
				let closed = false;
				const wrapped = new Proxy(handle, {
					get(obj, prop, receiver) {
						if (prop === "read") {
							return async (...args: unknown[]) => {
								if (spies.failReadOnceOnFile === file) {
									spies.failReadOnceOnFile = null;
									throw Object.assign(new Error("transient read failure"), { code: "EIO" });
								}
								const result = await (origRead as (...rArgs: unknown[]) => Promise<{ bytesRead: number }>)(...args);
								spies.bytesReadByFile.set(file, (spies.bytesReadByFile.get(file) ?? 0) + result.bytesRead);
								return result;
							};
						}
						if (prop === "close") {
							return async () => {
								if (!closed) {
									closed = true;
									spies.leaveOpen();
								}
								return origClose();
							};
						}
						const value = Reflect.get(obj, prop, receiver);
						return typeof value === "function" ? value.bind(obj) : value;
					},
				});
				return wrapped;
			} catch (error) {
				spies.leaveOpen();
				throw error;
			}
		}) as typeof actual.open,
	};
});

vi.mock("../env", () => ({ userEnv: async () => ({}) }));
vi.mock("../ipc", () => ({ broadcast: spies.broadcast }));
vi.mock("../prefs", () => ({ getPrefs: () => ({ archivedSessions: [], extraProjects: [] }) }));
vi.mock("./paths", () => ({ sessionsDir: () => spies.root, agentDir: () => spies.agent }));
vi.mock("./session-pins", () => ({
	invalidatePinnedSessionIdsCache: spies.invalidatePins,
	loadPinnedSessionIds: async () => {
		spies.loadPinsCalls++;
		return new Set(spies.pinnedIds);
	},
	migrateSessionPins: async () => {},
}));

import {
	allSessions,
	findSessionFile,
	listProjects,
	listSessions,
	markSessionsDirty,
	recentSessions,
	sessionsSnapshot,
	stopWatchingSessions,
	watchSessions,
} from "./sessions";

let dir: string;
let bucket: string;
let projectDir: string;

beforeEach(async () => {
	stopWatchingSessions();
	vi.useRealTimers();
	spies.broadcast.mockReset();
	spies.invalidatePins.mockReset();
	spies.pinnedIds.clear();
	spies.watchers.length = 0;
	spies.watchCalls.length = 0;
	spies.watchThrowOnPath.clear();
	spies.useFakeWatch = false;
	spies.openDelayMs = 0;
	spies.onOpen = null;
	spies.failReadOnceOnFile = null;
	spies.resetCounters();

	dir = await mkdtemp(join(tmpdir(), "vomp-sessions-perf-"));
	spies.agent = join(dir, "agent");
	spies.root = join(spies.agent, "sessions");
	bucket = join(spies.root, "proj");
	projectDir = join(dir, "workspace");
	await mkdir(bucket, { recursive: true });
	await mkdir(projectDir, { recursive: true });
});

afterEach(async () => {
	spies.onOpen = null;
	spies.failReadOnceOnFile = null;
	spies.watchThrowOnPath.clear();
	stopWatchingSessions();
	vi.useRealTimers();
	await rm(dir, { recursive: true, force: true });
});

describe("sessions.ts performance and watcher resilience (A-10)", () => {
	it("deduplicates concurrent callers into one walk, bounds concurrency, and opens 1 handle per file", async () => {
		const total = 30;
		for (let i = 0; i < total; i++) {
			const file = join(bucket, `chat-${i}.jsonl`);
			const content = [
				JSON.stringify({ type: "session", id: `s-${i}`, cwd: projectDir, timestamp: `2026-12-10T10:${String(i).padStart(2, "0")}:00.000Z` }),
				JSON.stringify({ type: "message", id: `u-${i}`, timestamp: `2026-12-10T10:${String(i).padStart(2, "0")}:01.000Z`, message: { role: "user", content: `Prompt ${i}` } }),
				"",
			].join("\n");
			await writeFile(file, content, "utf8");
		}

		spies.openDelayMs = 8;
		spies.resetCounters();

		const [allA, allB, projects, recent, listed, found, snap] = await Promise.all([
			allSessions(),
			allSessions(),
			listProjects(),
			recentSessions(10),
			listSessions(projectDir),
			findSessionFile("s-0"),
			sessionsSnapshot([projectDir], 10),
		]);

		expect(allA).toHaveLength(total);
		expect(allB).toHaveLength(total);
		expect(projects).toHaveLength(1);
		expect(recent).toHaveLength(10);
		expect(listed).toHaveLength(total);
		expect(found).toBe(join(bucket, "chat-0.jsonl"));
		expect(snap.byProject[projectDir]).toHaveLength(total);

		const rootWalks = spies.readdirCalls.filter(path => path === spies.root).length;
		expect(rootWalks).toBe(1);
		expect(spies.openCalls.filter(path => path.endsWith(".jsonl"))).toHaveLength(total);
		expect(spies.maxConcurrentOpens).toBeLessThanOrEqual(12);
		expect(spies.maxConcurrentOpens).toBeGreaterThan(1);
	});

	it("reuses clean watcher-backed snapshot with zero walks until marked dirty", async () => {
		await writeFile(
			join(bucket, "cached.jsonl"),
			`${JSON.stringify({ type: "session", id: "cached-1", cwd: projectDir, timestamp: "2026-12-10T10:00:00.000Z" })}\n`,
		);
		spies.useFakeWatch = true;
		await watchSessions();
		spies.resetCounters();

		expect(await allSessions()).toHaveLength(1);
		expect(spies.readdirCalls.filter(path => path === spies.root)).toHaveLength(1);

		spies.resetCounters();
		expect(await allSessions()).toHaveLength(1);
		expect(await listProjects()).toHaveLength(1);
		expect(await recentSessions(10)).toHaveLength(1);
		expect(await findSessionFile("cached-1")).toBe(join(bucket, "cached.jsonl"));
		expect(await sessionsSnapshot([projectDir], 10)).toMatchObject({ recent: [{ id: "cached-1" }] });
		expect(spies.readdirCalls).toHaveLength(0);
		expect(spies.openCalls).toHaveLength(0);

		markSessionsDirty();
		expect(await allSessions()).toHaveLength(1);
		expect(spies.readdirCalls.filter(path => path === spies.root)).toHaveLength(1);
	});

	it("updates continuation files incrementally on append without full reparses", async () => {
		const parentFile = join(bucket, "parent.jsonl");
		const contFile = join(bucket, "cont.jsonl");
		const pad = "x".repeat(2000);
		const sharedTurn = JSON.stringify({
			type: "message",
			id: "shared-1",
			timestamp: "2026-12-10T10:01:00.000Z",
			message: { role: "assistant", content: "shared" },
		});
		await writeFile(
			parentFile,
			[
				JSON.stringify({ type: "session", id: "p1", cwd: projectDir, timestamp: "2026-12-10T10:00:00.000Z" }),
				JSON.stringify({ type: "message", id: "u0", timestamp: "2026-12-10T10:00:30.000Z", message: { role: "user", content: "start" } }),
				sharedTurn,
				"",
			].join("\n"),
		);
		const bulkTurns = Array.from({ length: 120 }, (_, i) =>
			JSON.stringify({
				type: "message",
				id: `bulk-${i}`,
				timestamp: new Date(Date.parse("2026-12-10T10:02:00.000Z") + i * 1000).toISOString(),
				message: { role: "assistant", content: pad },
			}),
		);
		await writeFile(
			contFile,
			[
				JSON.stringify({ type: "session", id: "c1", continuationOf: "p1", cwd: projectDir, timestamp: "2026-12-10T10:01:30.000Z" }),
				sharedTurn,
				...bulkTurns,
				"",
			].join("\n"),
		);

		const cold = await allSessions();
		expect(cold.map(s => s.id)).toEqual(["c1"]);
		expect(cold[0]?.previousSessionIds).toEqual(["p1"]);

		const fullSize = (await stat(contFile)).size;
		expect(fullSize).toBeGreaterThan(200_000);

		const appended = `${JSON.stringify({
			type: "message",
			id: "appended-1",
			timestamp: "2026-12-10T12:00:00.000Z",
			message: { role: "assistant", content: "small follow-up" },
		})}\n`;
		await appendFile(contFile, appended, "utf8");
		const future = new Date(Date.now() + 2000);
		await utimes(contFile, future, future);

		spies.resetCounters();
		const afterAppend = await allSessions();
		expect(afterAppend.map(s => s.id)).toEqual(["c1"]);
		expect(afterAppend[0]?.previousSessionIds).toEqual(["p1"]);

		// Exactly 1 open on the modified continuation file, reading only the tail + 512B title slot (far less than full file size).
		expect(spies.openCalls.filter(path => path === contFile)).toHaveLength(1);
		const bytesRead = spies.bytesReadByFile.get(contFile) ?? 0;
		expect(bytesRead).toBeGreaterThan(0);
		expect(bytesRead).toBeLessThan(4096);
	});

	it("attaches error listeners to watchers and clears pending debounce timer on stopWatchingSessions", async () => {
		vi.useFakeTimers();
		spies.useFakeWatch = true;
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await watchSessions();
			const rootWatcher = spies.watchers.find(w => w.path === spies.root);
			const pinsWatcher = spies.watchers.find(w => w.path === spies.agent);
			expect(rootWatcher).toBeDefined();
			expect(pinsWatcher).toBeDefined();
			expect(rootWatcher?.listenerCount("error")).toBeGreaterThan(0);
			expect(pinsWatcher?.listenerCount("error")).toBeGreaterThan(0);

			// Emitting watcher errors must never throw an uncaught EventEmitter error.
			const enospc = Object.assign(new Error("no space"), { code: "ENOSPC" });
			expect(() => rootWatcher?.emit("error", enospc)).not.toThrow();
			expect(() => pinsWatcher?.emit("error", enospc)).not.toThrow();

			// Re-attach and verify pending 400ms timer is cancelled on stopWatchingSessions.
			spies.watchers.length = 0;
			await watchSessions();
			const freshWatcher = spies.watchers.find(w => w.path === spies.root);
			expect(freshWatcher).toBeDefined();
			freshWatcher?.emit("change", "change", "chat.jsonl");
			stopWatchingSessions();
			await vi.advanceTimersByTimeAsync(1000);
			expect(spies.broadcast).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});

	it("serializes overlapping physical scans on markSessionsDirty, preserves newly created sessions in clean caches, and enforces FS_CONCURRENCY", async () => {
		const initialCount = 20;
		for (let i = 0; i < initialCount; i++) {
			const file = join(bucket, `chat-${i}.jsonl`);
			const content = [
				JSON.stringify({ type: "session", id: `s-${i}`, cwd: projectDir, timestamp: `2026-12-10T10:${String(i).padStart(2, "0")}:00.000Z` }),
				JSON.stringify({ type: "message", id: `u-${i}`, timestamp: `2026-12-10T10:${String(i).padStart(2, "0")}:01.000Z`, message: { role: "user", content: `Prompt ${i}` } }),
				"",
			].join("\n");
			await writeFile(file, content, "utf8");
		}

		spies.useFakeWatch = true;
		await watchSessions();
		spies.resetCounters();

		let resolveScan1Entered!: () => void;
		const scan1Entered = new Promise<void>(resolveGate => { resolveScan1Entered = resolveGate; });
		let releaseScan1!: () => void;
		const scan1Gate = new Promise<void>(resolveGate => { releaseScan1 = resolveGate; });
		let scan1Paused = false;
		const newFile = join(bucket, "chat-new.jsonl");

		spies.onOpen = async () => {
			if (!scan1Paused) {
				scan1Paused = true;
				resolveScan1Entered();
			}
			await scan1Gate;
		};

		// Start Scan 1 and wait until it is mid-flight inside mapLimit(refreshCachedFile).
		const scan1Promise = allSessions();
		await scan1Entered;
		await new Promise(resolveWait => setTimeout(resolveWait, 15));

		// While Scan 1 is still in flight, create a brand-new session file, mark dirty, and fan out follow-up callers.
		await writeFile(
			newFile,
			[
				JSON.stringify({ type: "session", id: "s-new", cwd: projectDir, timestamp: "2026-12-10T12:00:00.000Z" }),
				JSON.stringify({ type: "message", id: "u-new", timestamp: "2026-12-10T12:00:01.000Z", message: { role: "user", content: "Brand new chat" } }),
				"",
			].join("\n"),
			"utf8",
		);
		markSessionsDirty();
		const caller2Promise = allSessions();
		const caller3Promise = allSessions();
		const caller4Promise = findSessionFile("s-new");

		// Allow microtasks and timers to settle; follow-up scan must wait for Scan 1 rather than overlapping it.
		await new Promise(resolveWait => setTimeout(resolveWait, 20));
		expect(spies.maxConcurrentOpens).toBeLessThanOrEqual(12);
		expect(spies.openCalls).not.toContain(newFile);

		// Release Scan 1 and verify all follow-up callers coalesce onto one follow-up scan that observes `s-new`.
		spies.onOpen = null;
		releaseScan1();
		const [, caller2, caller3, foundNew] = await Promise.all([
			scan1Promise,
			caller2Promise,
			caller3Promise,
			caller4Promise,
		]);

		expect(caller2).toHaveLength(initialCount + 1);
		expect(caller2.some(s => s.id === "s-new")).toBe(true);
		expect(caller3).toHaveLength(initialCount + 1);
		expect(caller3.some(s => s.id === "s-new")).toBe(true);
		expect(foundNew).toBe(newFile);
		expect(spies.readdirCalls.filter(path => path === spies.root)).toHaveLength(2);
		expect(spies.maxConcurrentOpens).toBeLessThanOrEqual(12);
		expect(spies.maxConcurrentOpens).toBeGreaterThan(1);

		// Clean snapshots cached by the follow-up scan must retain `s-new` with 0 directory walks.
		spies.resetCounters();
		const cachedAll = await allSessions();
		expect(cachedAll).toHaveLength(initialCount + 1);
		expect(cachedAll.some(s => s.id === "s-new")).toBe(true);
		expect(await findSessionFile("s-new")).toBe(newFile);
		expect(spies.readdirCalls).toHaveLength(0);
	});

	it("aborts immediately on non-ENOENT watch(root) errors without retrying or attaching ancestorWatcher", async () => {
		spies.useFakeWatch = true;
		spies.watchThrowOnPath.set(spies.root, Object.assign(new Error("watch limit reached"), { code: "ENOSPC" }));
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await watchSessions();
			const rootAttempts = spies.watchCalls.filter(call => call.path === spies.root);
			expect(rootAttempts).toHaveLength(1);
			expect(rootAttempts[0]?.recursive).toBe(true);
			// Only pinsWatcher (on agent) should have been attempted; no ancestorWatcher fallback after ENOSPC.
			expect(spies.watchers.filter(w => w.path === spies.root)).toHaveLength(0);
			expect(spies.watchCalls.filter(call => call.path === spies.agent)).toHaveLength(1);
		} finally {
			warn.mockRestore();
		}
	});

	it("handles pinsWatcher null-filename fallback and disables cleanAll caching if pinsWatcher errors out", async () => {
		await writeFile(
			join(bucket, "pin-chat.jsonl"),
			`${JSON.stringify({ type: "session", id: "pin-1", cwd: projectDir, timestamp: "2026-12-10T10:00:00.000Z" })}\n`,
		);
		spies.useFakeWatch = true;
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await watchSessions();
			const pinsWatcher = spies.watchers.find(w => w.path === spies.agent);
			expect(pinsWatcher).toBeDefined();

			// Populate cleanAll while both watchers are healthy.
			expect((await allSessions())[0]?.pinned).toBe(false);
			spies.resetCounters();
			expect((await allSessions())[0]?.pinned).toBe(false);
			expect(spies.loadPinsCalls).toBe(0);
			expect(spies.readdirCalls).toHaveLength(0);

			// Unrelated filename on pinsWatcher must be ignored.
			pinsWatcher?.emit("change", "change", "unrelated.json");
			expect(spies.broadcast).not.toHaveBeenCalled();
			expect(spies.invalidatePins).not.toHaveBeenCalled();

			// Null-filename event falls back to invalidating pins and broadcasting.
			pinsWatcher?.emit("change", "change", null);
			expect(spies.invalidatePins).toHaveBeenCalledTimes(1);
			expect(spies.broadcast).toHaveBeenCalledWith("sessions:changed", { cwd: null });

			// After pinsWatcher errors out, cleanAll must not stay blindly cached while root watcher stays active.
			pinsWatcher?.emit("error", Object.assign(new Error("no space"), { code: "ENOSPC" }));
			spies.pinnedIds.add("pin-1");
			expect((await allSessions())[0]?.pinned).toBe(true);

			// Second external pin change with pinsWatcher dead must still be observed immediately without re-walking root.
			spies.resetCounters();
			spies.pinnedIds.delete("pin-1");
			expect((await allSessions())[0]?.pinned).toBe(false);
			expect(spies.loadPinsCalls).toBe(1);
			expect(spies.readdirCalls).toHaveLength(0);
		} finally {
			warn.mockRestore();
		}
	});

	it("recovers continuation activity on a later append after a transient scanActivityState read error", async () => {
		const parentFile = join(bucket, "err-parent.jsonl");
		const contFile = join(bucket, "err-cont.jsonl");
		const sharedTurn = JSON.stringify({
			type: "message",
			id: "shared-err",
			timestamp: "2026-12-10T10:01:00.000Z",
			message: { role: "assistant", content: "shared" },
		});
		await writeFile(
			parentFile,
			[
				JSON.stringify({ type: "session", id: "ep1", cwd: projectDir, timestamp: "2026-12-10T10:00:00.000Z" }),
				sharedTurn,
				"",
			].join("\n"),
		);
		await writeFile(
			contFile,
			[
				JSON.stringify({ type: "session", id: "ec1", continuationOf: "ep1", cwd: projectDir, timestamp: "2026-12-10T10:01:30.000Z" }),
				sharedTurn,
				"",
			].join("\n"),
		);

		// First open of contFile is refreshCachedFile; fail the second open (scanActivityState) once.
		let contOpens = 0;
		spies.onOpen = file => {
			if (file === contFile && ++contOpens === 2) {
				spies.failReadOnceOnFile = contFile;
			}
		};

		const initial = await allSessions();
		expect(initial.map(s => s.id)).toContain("ec1");
		spies.onOpen = null;

		// Subsequent append must see state.end === -1 !== prevEnd and trigger a clean activity rescan.
		await appendFile(
			contFile,
			`${JSON.stringify({
				type: "message",
				id: "after-err",
				timestamp: "2026-12-10T10:05:00.000Z",
				message: { role: "assistant", content: "recovered" },
			})}\n`,
			"utf8",
		);
		const future = new Date(Date.now() + 2000);
		await utimes(contFile, future, future);

		const recovered = await allSessions();
		expect(recovered.map(s => s.id)).toEqual(["ec1"]);
		expect(recovered[0]?.previousSessionIds).toEqual(["ep1"]);
	});
});

