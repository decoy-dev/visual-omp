import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reserveWorktreeRemoval } from "./git/worktree-guard";
import { killAllTerminals, killTerminal, listActiveTerminalCwds, startTerminal } from "./terminals";

interface FakePty {
	onData: ReturnType<typeof vi.fn>;
	onExit: ReturnType<typeof vi.fn>;
	kill: ReturnType<typeof vi.fn>;
	emitData: (chunk: string) => void;
	emitExit: (exitCode?: number) => void;
}

const fake = vi.hoisted(() => ({
	env: {} as NodeJS.ProcessEnv,
	ptySpawn: vi.fn(),
	broadcast: vi.fn(),
}));

vi.mock("node-pty", () => ({ spawn: (...args: unknown[]) => fake.ptySpawn(...args) }));
vi.mock("./env", () => ({ userEnv: async () => fake.env, ptyEnv: (env: NodeJS.ProcessEnv) => env }));
vi.mock("./ipc", () => ({ broadcast: (...args: unknown[]) => fake.broadcast(...args) }));

function makeFakePty(): FakePty {
	let dataListener: ((chunk: string) => void) | null = null;
	let exitListener: ((event: { exitCode: number }) => void) | null = null;
	return {
		onData: vi.fn((cb: (chunk: string) => void) => {
			dataListener = cb;
		}),
		onExit: vi.fn((cb: (event: { exitCode: number }) => void) => {
			exitListener = cb;
		}),
		kill: vi.fn(),
		emitData(chunk: string) {
			dataListener?.(chunk);
		},
		emitExit(exitCode = 0) {
			exitListener?.({ exitCode });
		},
	};
}

let root = "";
let project = "";
let trusted = "";
const nativeName = (name: string) => (process.platform === "win32" ? `${name}.exe` : name);

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "vomp-terminals-"));
	project = join(root, "project");
	trusted = join(root, "trusted");
	await mkdir(project, { recursive: true });
	await mkdir(trusted, { recursive: true });
	for (const name of ["powershell", "shell"]) {
		await writeFile(join(trusted, nativeName(name)), "", { mode: 0o755 });
	}
	fake.env = { PATH: trusted, SHELL: join(trusted, nativeName("shell")) };
	fake.ptySpawn.mockReset();
	fake.broadcast.mockReset();
});

afterEach(async () => {
	await killAllTerminals();
	vi.useRealTimers();
	vi.restoreAllMocks();
	await rm(root, { recursive: true, force: true });
});

describe("terminals confirmed shutdown and worktree reservation", () => {
	it("waits for confirmed onExit before resolving killTerminal and retains tracking until exit", async () => {
		const pty = makeFakePty();
		fake.ptySpawn.mockReturnValue(pty);

		const termId = await startTerminal({ cwd: project });
		expect(listActiveTerminalCwds()).toEqual([project]);

		let settled = false;
		const stopping = killTerminal(termId, { graceMs: 1_000, timeoutMs: 2_000 }).then(() => {
			settled = true;
		});

		await Promise.resolve();
		expect(pty.kill).toHaveBeenCalledOnce();
		// Still running until onExit confirms exit; registry retains tracking.
		expect(settled).toBe(false);
		expect(listActiveTerminalCwds()).toEqual([project]);

		pty.emitExit(0);
		await stopping;
		expect(settled).toBe(true);
		expect(listActiveTerminalCwds()).toEqual([]);
		expect(fake.broadcast).toHaveBeenCalledWith("term:exit", { termId, code: 0 });
	});

	it("coalesces bursty term:data chunks and flushes buffered output before term:exit", async () => {
		vi.useFakeTimers();
		const pty = makeFakePty();
		fake.ptySpawn.mockReturnValue(pty);

		const termId = await startTerminal({ cwd: project });
		pty.emitData("hello ");
		pty.emitData("world");
		expect(fake.broadcast).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(20);
		expect(fake.broadcast).toHaveBeenCalledTimes(1);
		expect(fake.broadcast).toHaveBeenCalledWith("term:data", { termId, data: "hello world" });

		// Unflushed trailing chunk must be emitted before term:exit when the process terminates.
		pty.emitData("goodbye");
		pty.emitExit(0);
		expect(fake.broadcast.mock.calls.slice(1)).toEqual([
			["term:data", { termId, data: "goodbye" }],
			["term:exit", { termId, code: 0 }],
		]);
	});

	it("rejects and retains tracking when pty.kill throws, allowing a later confirmed retry", async () => {
		const pty = makeFakePty();
		pty.kill.mockImplementationOnce(() => {
			throw new Error("EPERM killing PTY");
		});
		fake.ptySpawn.mockReturnValue(pty);

		const termId = await startTerminal({ cwd: project });
		await expect(killTerminal(termId, { graceMs: 50, timeoutMs: 100 })).rejects.toThrow(/EPERM killing PTY/);
		// Terminal remains tracked because termination was never confirmed.
		expect(listActiveTerminalCwds()).toEqual([project]);

		const retry = killTerminal(termId, { graceMs: 50, timeoutMs: 100 });
		pty.emitExit(15);
		await retry;
		expect(listActiveTerminalCwds()).toEqual([]);
	});

	it("rejects and retains tracking when the PTY ignores termination until timeout", async () => {
		vi.useFakeTimers();
		const pty = makeFakePty();
		fake.ptySpawn.mockReturnValue(pty);

		const termId = await startTerminal({ cwd: project });
		const stopping = killTerminal(termId, { graceMs: 100, timeoutMs: 250 });
		const rejection = expect(stopping).rejects.toThrow(/did not exit/i);

		await vi.advanceTimersByTimeAsync(120);
		if (process.platform !== "win32") {
			expect(pty.kill).toHaveBeenCalledWith("SIGKILL");
		}
		expect(listActiveTerminalCwds()).toEqual([project]);

		await vi.advanceTimersByTimeAsync(200);
		await rejection;
		// Still tracked after unconfirmed shutdown so worktree removal cannot proceed.
		expect(listActiveTerminalCwds()).toEqual([project]);

		// Cleanup by confirming exit.
		pty.emitExit(137);
		expect(listActiveTerminalCwds()).toEqual([]);
	});

	it("blocks startTerminal inside a worktree reserved for removal and allows startup once released", async () => {
		const sub = join(project, "nested");
		await mkdir(sub, { recursive: true });
		const pty = makeFakePty();
		fake.ptySpawn.mockReturnValue(pty);

		const reservation = await reserveWorktreeRemoval(project);
		try {
			await expect(startTerminal({ cwd: sub })).rejects.toThrow(/being removed/i);
			expect(fake.ptySpawn).not.toHaveBeenCalled();
			expect(listActiveTerminalCwds()).toEqual([]);
		} finally {
			reservation.release();
		}

		const termId = await startTerminal({ cwd: sub });
		expect(termId).toBeTruthy();
		expect(fake.ptySpawn).toHaveBeenCalledOnce();
		expect(listActiveTerminalCwds()).toEqual([sub]);
		pty.emitExit(0);
	});

	it("kills only terminals owned by a resetting sender on cross-document navigation (A-28)", async () => {
		const ptyA = makeFakePty();
		const ptyB = makeFakePty();
		ptyA.kill.mockImplementation(() => ptyA.emitExit(15));
		ptyB.kill.mockImplementation(() => ptyB.emitExit(15));
		fake.ptySpawn.mockReturnValueOnce(ptyA).mockReturnValueOnce(ptyB);

		const senderA = Object.assign(new EventEmitter(), { id: 101 });
		const senderB = Object.assign(new EventEmitter(), { id: 102 });
		const termA = await startTerminal({ cwd: project }, senderA);
		const termB = await startTerminal({ cwd: project }, senderB);

		senderA.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, url: "http://127.0.0.1/" });
		await vi.waitFor(() => expect(ptyA.kill).toHaveBeenCalledOnce());
		expect(ptyB.kill).not.toHaveBeenCalled();
		expect(fake.broadcast).toHaveBeenCalledWith("term:exit", { termId: termA, code: 15 });
		expect(fake.broadcast).not.toHaveBeenCalledWith("term:exit", { termId: termB, code: 15 });

		ptyB.emitExit(0);
	});
});
