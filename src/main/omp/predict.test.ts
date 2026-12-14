import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePredictions, IDLE_TTL_MS, MAX_ACTIVE_WORKERS, predictFeedback, predictWord, releasePredictionFolder, retainPredictionFolder } from "./predict";
import { PersistentRpc } from "./rpc";
import { OMP_DISCOVERY_ISOLATION } from "./discovery-isolation";

const nativeSetTimeout = globalThis.setTimeout;

class FakeOmp extends EventEmitter {
	stdout = new PassThrough(); stderr = new PassThrough(); stdin = new PassThrough();
	exitCode: number | null = null; signalCode: string | null = null;
	kill = vi.fn();
	sent: { id: string; type: string; [key: string]: unknown }[] = [];
	constructor() {
		super();
		this.stdin.on("data", chunk => { for (const line of String(chunk).split("\n")) if (line) this.sent.push(JSON.parse(line)); });
	}
	respond(index: number, data?: unknown, error?: string) {
		this.stdout.write(`${JSON.stringify({ type: "response", id: this.sent[index]!.id, success: !error, data, error })}\n`);
	}
}
const fake = vi.hoisted(() => ({ children: [] as FakeOmp[], spawn: vi.fn(), env: {} as NodeJS.ProcessEnv }));
vi.mock("node:child_process", () => ({ spawn: (...args: unknown[]) => fake.spawn(...args) }));
vi.mock("../env", () => ({ userEnv: async () => fake.env }));
vi.mock("./locate", () => ({ ompPath: async () => "/tmp/omp" }));
beforeEach(() => {
	fake.children.length = 0;
	fake.spawn.mockReset().mockImplementation(() => { const child = new FakeOmp(); fake.children.push(child); return child; });
	fake.env = { PATH: "/bin", HOME: "/home/user", ANTHROPIC_API_KEY: "kept-secret", NODE_OPTIONS: "--require hostile.cjs", BUN_OPTIONS: "--preload hostile.mjs", PI_CONFIG_FILES: "/hostile/config.yml", VOMP_NATIVE_BRIDGE: "http://host-control", OMP_TUI_DEBUG: "/host-control.sock", DYLD_INSERT_LIBRARIES: "/hostile.dylib", BASH_ENV: "/hostile.sh" };
	retainPredictionFolder("/one", "one");
	retainPredictionFolder("/two", "two");
});
afterEach(() => {
	closePredictions(true);
	for (const child of fake.children) { child.exitCode = 0; child.emit("exit", 0); child.stdout.end(); }
});
describe("folder word prediction", () => {
	it("reuses one no-session child in a folder and correlates out-of-order responses", async () => {
		const first = predictWord("/one", "test", 4);
		const second = predictWord("/one", "tests", 5);
		await vi.waitFor(() => expect(fake.children[0]?.sent).toHaveLength(2));
		expect(fake.spawn).toHaveBeenCalledOnce();
		expect(fake.spawn.mock.calls[0]![1]).toContain("--no-session");
		fake.children[0]!.respond(1, { suffix: "uite" });
		fake.children[0]!.respond(0, { suffix: "ing" });
		await expect(first).resolves.toBe("ing");
		await expect(second).resolves.toBe("uite");
		const feedback = predictFeedback("/one", "test", 4, "ing", true);
		await vi.waitFor(() => expect(fake.children[0]?.sent).toHaveLength(3));
		expect(fake.children[0]!.sent[2]).toMatchObject({ type: "predict_word_feedback", suggestion: "ing", accepted: true });
		fake.children[0]!.respond(2);
		await feedback;
	});
	it("separates project folders and rereads settings after invalidation", async () => {
		const a = predictWord("/one", "test", 4);
		const b = predictWord("/two", "test", 4);
		await vi.waitFor(() => expect(fake.children).toHaveLength(2));
		for (const child of fake.children) child.respond(0, { suffix: null });
		await Promise.all([a, b]);
		closePredictions();
		expect(fake.children.every(child => child.stdin.writableEnded)).toBe(true);
		const c = predictWord("/one", "test", 4);
		await vi.waitFor(() => expect(fake.children).toHaveLength(3));
		fake.children[2]!.respond(0, { suffix: null });
		await expect(c).resolves.toBeNull();
	});
	it("does not leave a failed request pending when omp exits", async () => {
		const request = predictWord("/one", "test", 4);
		const rejection = expect(request).rejects.toThrow("stopped");
		await vi.waitFor(() => expect(fake.children[0]?.sent).toHaveLength(1));
		fake.children[0]!.stdout.end();
		await rejection;
	});
	it("terminates a pending prediction immediately on app quit", async () => {
		const request = predictWord("/one", "test", 4);
		const rejection = expect(request).rejects.toThrow("closed");
		await vi.waitFor(() => expect(fake.children[0]?.sent).toHaveLength(1));
		closePredictions(true);
		expect(fake.children[0]!.kill).toHaveBeenCalledOnce();
		await rejection;
	});
	it("shares a split composer's child until the last owner releases its folder", async () => {
		retainPredictionFolder("/one", "split");
		const request = predictWord("/one", "test", 4);
		await vi.waitFor(() => expect(fake.children[0]?.sent).toHaveLength(1));
		fake.children[0]!.respond(0, { suffix: "ing" });
		await request;
		releasePredictionFolder("/one", "one");
		expect(fake.children[0]!.stdin.writableEnded).toBe(false);
		releasePredictionFolder("/one", "split");
		expect(fake.children[0]!.stdin.writableEnded).toBe(true);
		await expect(predictWord("/one", "test", 4)).resolves.toBeNull();
		expect(fake.children).toHaveLength(1);
	});
	it("closes the previous project when its composer switches folders", async () => {
		const request = predictWord("/one", "test", 4);
		await vi.waitFor(() => expect(fake.children[0]?.sent).toHaveLength(1));
		fake.children[0]!.respond(0, { suffix: null }); await request;
		releasePredictionFolder("/one", "one");
		const next = predictWord("/two", "test", 4);
		await vi.waitFor(() => expect(fake.children[1]?.sent).toHaveLength(1));
		fake.children[1]!.respond(0, { suffix: null }); await next;
		expect(fake.children[0]!.stdin.writableEnded).toBe(true);
		expect(fake.children[1]!.stdin.writableEnded).toBe(false);
	});
	it("forces the MCP isolation overlay last and removes inherited execution controls", async () => {
		const request = predictWord("/one", "test", 4);
		await vi.waitFor(() => expect(fake.children[0]?.sent).toHaveLength(1));
		const args = fake.spawn.mock.calls[0]![1] as string[];
		const options = fake.spawn.mock.calls[0]![2] as { env: NodeJS.ProcessEnv; stdio?: string; windowsHide?: boolean };
		const overlay = args.at(-1)!;
		expect(args.at(-2)).toBe("--config");
		expect(JSON.parse(readFileSync(overlay, "utf8"))).toEqual(OMP_DISCOVERY_ISOLATION);
		expect(options).toMatchObject({ stdio: "pipe", windowsHide: true });
		expect(options.env).toMatchObject({ PATH: "/bin", HOME: "/home/user", ANTHROPIC_API_KEY: "kept-secret" });
		for (const key of ["NODE_OPTIONS", "BUN_OPTIONS", "PI_CONFIG_FILES", "VOMP_NATIVE_BRIDGE", "OMP_TUI_DEBUG", "DYLD_INSERT_LIBRARIES", "BASH_ENV"]) expect(options.env[key]).toBeUndefined();
		fake.children[0]!.respond(0, { suffix: null }); await request;
		releasePredictionFolder("/one", "one");
		await vi.waitFor(() => expect(existsSync(overlay)).toBe(false));
	});
	it("notifies the capture owner once when a child dies after its start response", async () => {
		const terminated = vi.fn();
		const client = new PersistentRpc("/voice", [], undefined, terminated);
		const started = client.request("dictation_start", { captureId: "capture" });
		await vi.waitFor(() => expect(fake.children[0]?.sent).toHaveLength(1));
		fake.children[0]!.respond(0);
		await started;
		fake.children[0]!.stdout.end();
		await vi.waitFor(() => expect(terminated).toHaveBeenCalledOnce());
		fake.children[0]!.emit("error", new Error("duplicate exit"));
		expect(terminated).toHaveBeenCalledOnce();
		client.close();
	});

	async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
		const deadlineNs = process.hrtime.bigint() + BigInt(timeoutMs) * 1_000_000n;
		for (let i = 0; ; i++) {
			if (predicate()) return;
			if (process.hrtime.bigint() >= deadlineNs) break;
			if (i < 20) await new Promise<void>(resolve => setImmediate(resolve));
			else await new Promise<void>(resolve => { nativeSetTimeout(resolve, 5); });
		}
		throw new Error("Timed out waiting for fake omp child I/O");
	}

	it("caps active RPC workers via LRU and respawns transparently on next retained request", async () => {
		expect(MAX_ACTIVE_WORKERS).toBe(4);
		for (let i = 1; i <= 5; i++) retainPredictionFolder(`/p${i}`, `owner-${i}`);
		for (let i = 1; i <= 4; i++) {
			const req = predictWord(`/p${i}`, "hello ", 6);
			await vi.waitFor(() => expect(fake.children[i - 1]?.sent).toHaveLength(1));
			fake.children[i - 1]?.respond(0, { suffix: `s${i}` });
			await expect(req).resolves.toBe(`s${i}`);
		}
		// Refresh /p1 so /p2 becomes the least recently used worker.
		const refreshReq = predictWord("/p1", "refresh ", 8);
		await vi.waitFor(() => expect(fake.children[0]?.sent).toHaveLength(2));
		fake.children[0]?.respond(1, { suffix: "s1b" });
		await expect(refreshReq).resolves.toBe("s1b");

		// Starting /p5 evicts /p2 (children[1]) while keeping /p1, /p3, /p4 open.
		const req5 = predictWord("/p5", "hello ", 6);
		await vi.waitFor(() => expect(fake.children[4]?.sent).toHaveLength(1));
		fake.children[4]?.respond(0, { suffix: "s5" });
		await expect(req5).resolves.toBe("s5");
		expect(fake.children[1]?.stdin.writableEnded).toBe(true);
		expect(fake.children[0]?.stdin.writableEnded).toBe(false);
		expect(fake.children[2]?.stdin.writableEnded).toBe(false);
		expect(fake.children[3]?.stdin.writableEnded).toBe(false);
		expect(fake.children[4]?.stdin.writableEnded).toBe(false);

		// /p2 remains retained in owners, so predicting on /p2 respawns transparently and evicts /p3.
		const respawned = predictWord("/p2", "again ", 6);
		await vi.waitFor(() => expect(fake.children[5]?.sent).toHaveLength(1));
		fake.children[5]?.respond(0, { suffix: "s2b" });
		await expect(respawned).resolves.toBe("s2b");
		expect(fake.children[2]?.stdin.writableEnded).toBe(true);
	});

	it("evicts idle workers after IDLE_TTL_MS and respawns transparently", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		try {
			const req1 = predictWord("/one", "hello ", 6);
			await waitUntil(() => (fake.children[0]?.sent.length ?? 0) === 1);
			fake.children[0]?.respond(0, { suffix: "world" });
			await expect(req1).resolves.toBe("world");

			await vi.advanceTimersByTimeAsync(IDLE_TTL_MS - 1);
			expect(fake.children[0]?.stdin.writableEnded).toBe(false);

			await vi.advanceTimersByTimeAsync(1);
			expect(fake.children[0]?.stdin.writableEnded).toBe(true);

			const req2 = predictWord("/one", "next ", 5);
			await waitUntil(() => (fake.children[1]?.sent.length ?? 0) === 1);
			fake.children[1]?.respond(0, { suffix: "step" });
			await expect(req2).resolves.toBe("step");
		} finally {
			closePredictions(true);
			vi.useRealTimers();
		}
	});

	it("refreshes MRU order and resets the idle timer on predictFeedback", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		try {
			for (const dir of ["/three", "/four", "/five"]) retainPredictionFolder(dir, dir);
			const initialDirs = ["/one", "/two", "/three", "/four"];
			for (let i = 0; i < initialDirs.length; i++) {
				const dir = initialDirs[i];
				if (!dir) continue;
				const req = predictWord(dir, "test ", 5);
				await waitUntil(() => (fake.children[i]?.sent.length ?? 0) === 1);
				fake.children[i]?.respond(0, { suffix: "ing" });
				await req;
			}

			const halfTtl = Math.floor(IDLE_TTL_MS / 2);
			await vi.advanceTimersByTimeAsync(halfTtl);
			expect(fake.children[0]?.stdin.writableEnded).toBe(false);

			const fb = predictFeedback("/one", "test ", 5, "ing", true);
			await waitUntil(() => (fake.children[0]?.sent.length ?? 0) === 2);
			fake.children[0]?.respond(1);
			await fb;

			// Predict /five to verify /one was moved to MRU and /two was evicted instead.
			const req5 = predictWord("/five", "test ", 5);
			await waitUntil(() => (fake.children[4]?.sent.length ?? 0) === 1);
			fake.children[4]?.respond(0, { suffix: "th" });
			await req5;
			expect(fake.children[1]?.stdin.writableEnded).toBe(true);
			expect(fake.children[0]?.stdin.writableEnded).toBe(false);

			// Advance past the initial IDLE_TTL_MS deadline: /one remains open while /three expires.
			await vi.advanceTimersByTimeAsync(IDLE_TTL_MS - halfTtl + 1);
			expect(fake.children[0]?.stdin.writableEnded).toBe(false);
			expect(fake.children[2]?.stdin.writableEnded).toBe(true);

			// Advance to 1ms before feedback's IDLE_TTL_MS, then across it.
			await vi.advanceTimersByTimeAsync(halfTtl - 2);
			expect(fake.children[0]?.stdin.writableEnded).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(fake.children[0]?.stdin.writableEnded).toBe(true);
		} finally {
			closePredictions(true);
			vi.useRealTimers();
		}
	});
});
