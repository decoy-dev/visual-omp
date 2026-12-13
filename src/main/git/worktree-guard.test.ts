import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertWorktreeIdle } from "../features/git";
import { startHost } from "../omp/host";
import { SavedSessionHandoffService } from "../omp/session-handoff";
import { killAllTerminals, startTerminal } from "../terminals";
import { worktreeRemove } from "./repo";
import {
	isPathKeyInsideWorktree,
	isWorktreeRemovalReserved,
	pathInsideWorktreeKeys,
	reserveWorktreeRemoval,
	resolveWorktreeKeys,
	sameCanonicalPath,
} from "./worktree-guard";

const fake = vi.hoisted(() => ({
	env: {} as NodeJS.ProcessEnv,
	ptySpawn: vi.fn(),
}));

vi.mock("electron", () => ({
	app: { isPackaged: false, getPath: () => tmpdir() },
	shell: { trashItem: vi.fn() },
}));
vi.mock("../omp/cli", () => ({ runOmp: vi.fn() }));
vi.mock("node-pty", () => ({ spawn: (...args: unknown[]) => fake.ptySpawn(...args) }));
vi.mock("../env", () => ({ userEnv: async () => fake.env, ptyEnv: (env: NodeJS.ProcessEnv) => env }));
vi.mock("../ipc", () => ({ broadcast: vi.fn(), handle: vi.fn() }));

let rootDir = "";
let repoDir = "";
let trustedDir = "";
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
const nativeName = (name: string) => (process.platform === "win32" ? `${name}.exe` : name);

beforeEach(() => {
	rootDir = realpathSync(mkdtempSync(join(tmpdir(), "vomp-wt-guard-")));
	repoDir = join(rootDir, "main");
	trustedDir = join(rootDir, "trusted");
	mkdirSync(trustedDir, { recursive: true });
	for (const name of ["powershell", "shell"]) {
		writeFileSync(join(trustedDir, nativeName(name)), "", { mode: 0o755 });
	}
	fake.env = {
		...process.env,
		PATH: [trustedDir, process.env.PATH ?? ""].filter(Boolean).join(delimiter),
		SHELL: join(trustedDir, nativeName("shell")),
	};
	fake.ptySpawn.mockReset();
	fake.ptySpawn.mockImplementation(() => {
		let exitCb: ((event: { exitCode: number }) => void) | null = null;
		return {
			onData: vi.fn(),
			onExit: vi.fn((cb: (event: { exitCode: number }) => void) => { exitCb = cb; }),
			kill: vi.fn(() => { exitCb?.({ exitCode: 0 }); }),
		};
	});

	execFileSync("git", ["init", "-q", "--initial-branch=main", repoDir], { encoding: "utf8" });
	sh(repoDir, "config", "user.email", "t@example.com");
	sh(repoDir, "config", "user.name", "T");
	writeFileSync(join(repoDir, "a.txt"), "hello\n");
	sh(repoDir, "add", ".");
	sh(repoDir, "commit", "-qm", "initial");
});

afterEach(async () => {
	await killAllTerminals();
	vi.restoreAllMocks();
	rmSync(rootDir, { recursive: true, force: true });
});

describe("worktree path containment and assertWorktreeIdle", () => {
	it("matches exact and nested paths, rejects sibling prefixes, folds Windows case and follows realpath aliases", async () => {
		expect(isPathKeyInsideWorktree("/repo/copy", "/repo/copy")).toBe(true);
		expect(isPathKeyInsideWorktree("/repo/copy/packages/ui", "/repo/copy")).toBe(true);
		expect(isPathKeyInsideWorktree("/repo/copy2", "/repo/copy")).toBe(false);

		const winKeys = await resolveWorktreeKeys("C:\\Users\\Dev\\Repo-Copy\\", {
			platform: "win32",
			realpathFn: async p => p,
		});
		expect(
			await pathInsideWorktreeKeys("c:/users/dev/repo-copy/src", winKeys, {
				platform: "win32",
				realpathFn: async p => p,
			}),
		).toBe(true);
		expect(
			await pathInsideWorktreeKeys("C:\\Users\\Dev\\Repo-Copy-2\\src", winKeys, {
				platform: "win32",
				realpathFn: async p => p,
			}),
		).toBe(false);

		const realMap: Record<string, string> = {
			"/symlink/wt": "/real/wt",
			"/symlink/wt/sub": "/real/wt/sub",
		};
		const rp = async (target: string) => realMap[target] ?? target;
		const aliasKeys = await resolveWorktreeKeys("/real/wt", { platform: "darwin", realpathFn: rp });
		expect(await pathInsideWorktreeKeys("/symlink/wt/sub", aliasKeys, { platform: "darwin", realpathFn: rp })).toBe(true);

		expect(await sameCanonicalPath("C:\\Users\\Dev\\Repo\\", "c:/users/dev/repo", { platform: "win32", realpathFn: async p => p })).toBe(true);
		expect(await sameCanonicalPath("/symlink/wt", "/real/wt", { platform: "darwin", realpathFn: rp })).toBe(true);
		expect(await sameCanonicalPath("/real/wt/sub", "/real/wt", { platform: "darwin", realpathFn: rp })).toBe(false);
		// Distinct Linux directories under /tmp and /private/tmp must never compare equal.
		expect(await sameCanonicalPath("/tmp/project", "/private/tmp/project", { platform: "linux", realpathFn: async p => p })).toBe(false);
		expect(await sameCanonicalPath("/tmp/project", "/private/tmp/project", { platform: "linux", realpathFn: async () => { throw new Error("ENOENT"); } })).toBe(false);
		// On macOS, /tmp and /private/tmp refer to the same folder even when falling back without realpath.
		expect(await sameCanonicalPath("/tmp/project", "/private/tmp/project", { platform: "darwin", realpathFn: async () => { throw new Error("ENOENT"); } })).toBe(true);
		// When both paths resolve to different real directories, symlink/alias fallback never equates them.
		expect(await sameCanonicalPath("/alias/a", "/alias/b", {
			platform: "linux",
			realpathFn: async p => (p === "/alias/a" ? "/real/dir-a" : "/real/dir-b"),
		})).toBe(false);
	});

	it("rejects active hosts, terminals and handoffs while ignoring exited hosts and sibling folders", async () => {
		const wtPath = "C:\\Work\\Project-Copy";
		const opts = { platform: "win32" as const, realpathFn: async (p: string) => p };

		await expect(
			assertWorktreeIdle(wtPath, undefined, {
				...opts,
				hosts: () => [{ cwd: "c:\\work\\project-copy\\app", phase: "live" }],
				terminalCwds: () => [],
				handoffFolders: () => [],
			}),
		).rejects.toThrow(/omp session is still running/i);

		await expect(
			assertWorktreeIdle(wtPath, undefined, {
				...opts,
				hosts: () => [],
				terminalCwds: () => ["C:/Work/project-copy"],
				handoffFolders: () => [],
			}),
		).rejects.toThrow(/terminal is still running/i);

		await expect(
			assertWorktreeIdle(wtPath, undefined, {
				...opts,
				hosts: () => [],
				terminalCwds: () => [],
				handoffFolders: () => ["c:/work/project-copy/nested"],
			}),
		).rejects.toThrow(/handoff is still running/i);

		// Exited host + sibling prefix paths do not block removal.
		await expect(
			assertWorktreeIdle(wtPath, undefined, {
				...opts,
				hosts: () => [
					{ cwd: "C:\\Work\\Project-Copy", phase: "exited" },
					{ cwd: "C:\\Work\\Project-Copy-2", phase: "live" },
				],
				terminalCwds: () => ["C:\\Work\\Project-Copy-2"],
				handoffFolders: () => ["C:\\Work\\Project-Copy-2"],
			}),
		).resolves.toBeUndefined();
	});
});

describe("worktree removal reservation across identity checking and watcher suspension", () => {
	it("blocks host, terminal and handoff startups during identity checking and releases after failure", async () => {
		const linked = join(rootDir, "wt-race-check");
		const nested = join(linked, "sub");
		sh(repoDir, "worktree", "add", "-q", "-b", "feat/race-check", linked);
		mkdirSync(nested, { recursive: true });

		const checkEntered = Promise.withResolvers<void>();
		const finishCheck = Promise.withResolvers<void>();
		const handoffRun = vi.fn(async () => ({ file: join(rootDir, "handoff.md") }));
		const handoffs = new SavedSessionHandoffService(handoffRun);

		const removing = worktreeRemove(
			repoDir,
			linked,
			false,
			undefined,
			async () => {
				checkEntered.resolve();
				await finishCheck.promise;
				throw new Error("simulated idle failure");
			},
		);

		await checkEntered.promise;

		// While assertIdle is suspended, every startup inside the worktree must reject.
		await expect(startHost({ cwd: nested })).rejects.toThrow(/being removed/i);
		await expect(startTerminal({ cwd: nested })).rejects.toThrow(/being removed/i);
		await expect(handoffs.handoff("op-1", join(rootDir, "s.jsonl"), nested, "")).rejects.toThrow(/being removed/i);
		expect(fake.ptySpawn).not.toHaveBeenCalled();
		expect(handoffRun).not.toHaveBeenCalled();

		finishCheck.resolve();
		await expect(removing).rejects.toThrow(/simulated idle failure/);
		expect(existsSync(linked)).toBe(true);

		// Reservation released after failure: terminal and handoff startups succeed again.
		const termId = await startTerminal({ cwd: nested });
		expect(termId).toBeTruthy();
		expect(await handoffs.handoff("op-2", join(rootDir, "s.jsonl"), nested, "")).toEqual({
			file: join(rootDir, "handoff.md"),
		});
		expect(handoffRun).toHaveBeenCalledOnce();
	}, 20_000);

	it("blocks host, terminal, handoff and duplicate removals during watcher suspension", async () => {
		const linked = join(rootDir, "wt-race-watch");
		sh(repoDir, "worktree", "add", "-q", "-b", "feat/race-watch", linked);

		const watchEntered = Promise.withResolvers<void>();
		const finishWatch = Promise.withResolvers<void>();
		const handoffRun = vi.fn(async () => ({ file: join(rootDir, "handoff.md") }));
		const handoffs = new SavedSessionHandoffService(handoffRun);

		const removing = worktreeRemove(
			repoDir,
			linked,
			false,
			async () => {
				watchEntered.resolve();
				await finishWatch.promise;
				return { restore: async () => {}, discard: () => {} };
			},
		);

		await watchEntered.promise;

		// While watcher suspension awaits, all startups and concurrent removals are blocked.
		await expect(startHost({ cwd: linked })).rejects.toThrow(/being removed/i);
		await expect(startTerminal({ cwd: linked })).rejects.toThrow(/being removed/i);
		await expect(handoffs.handoff("op-watch", join(rootDir, "s.jsonl"), linked, "")).rejects.toThrow(/being removed/i);
		await expect(worktreeRemove(repoDir, linked, false)).rejects.toThrow(/already being removed/i);
		expect(fake.ptySpawn).not.toHaveBeenCalled();
		expect(handoffRun).not.toHaveBeenCalled();

		finishWatch.resolve();
		await removing;
		expect(existsSync(linked)).toBe(false);
	}, 20_000);

	it("rejects overlapping parent/child reservations in both orders and across canonical aliases, while allowing siblings and parent startups", async () => {
		const realMap: Record<string, string> = {
			"/alias/copy": "/real/copy",
			"/alias/copy/nested": "/real/copy/nested",
			"/alias/nested": "/real/copy/nested",
		};
		const opts = { platform: "darwin" as const, realpathFn: async (target: string) => realMap[target] ?? target };

		// Child reserved first: parent reservation must reject, sibling must succeed, and startup in parent stays allowed.
		const child = await reserveWorktreeRemoval("/real/copy/nested", opts);
		try {
			await expect(reserveWorktreeRemoval("/real/copy", opts)).rejects.toThrow(/already being removed/i);
			await expect(reserveWorktreeRemoval("/alias/copy", opts)).rejects.toThrow(/already being removed/i);
			expect(isWorktreeRemovalReserved(["/real/copy/nested/sub"])).toBe(true);
			expect(isWorktreeRemovalReserved(["/real/copy"])).toBe(false);

			const sibling = await reserveWorktreeRemoval("/real/copy2", opts);
			sibling.release();
		} finally {
			child.release();
		}

		// Parent reserved first: child and canonical symlink alias must reject, and failure leaves no stuck reservation.
		const parent = await reserveWorktreeRemoval("/alias/copy", opts);
		try {
			await expect(reserveWorktreeRemoval("/real/copy/nested", opts)).rejects.toThrow(/already being removed/i);
			await expect(reserveWorktreeRemoval("/alias/nested", opts)).rejects.toThrow(/already being removed/i);
			expect(isWorktreeRemovalReserved(["/real/copy/nested"])).toBe(true);
		} finally {
			parent.release();
		}

		// After release, both parent and child can be reserved again cleanly.
		const afterParent = await reserveWorktreeRemoval("/alias/nested", opts);
		afterParent.release();
		const afterChild = await reserveWorktreeRemoval("/real/copy", opts);
		afterChild.release();
	});
});
