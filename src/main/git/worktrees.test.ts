import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { countPorcelainFiles } from "./parse";
import { repoPaths, worktreeRemove, worktrees } from "./repo";
import { activeWatchedRoots, suspendWatchingRoot, unwatchRepo, watchRepo } from "./watch";

vi.mock("../omp/cli", () => ({ runOmp: vi.fn() }));

let rootDir = "";
let repoDir = "";
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

beforeEach(() => {
	rootDir = realpathSync.native(mkdtempSync(join(tmpdir(), "vomp-wt-")));
	repoDir = join(rootDir, "main");
	execFileSync("git", ["init", "-q", "--initial-branch=main", repoDir], { encoding: "utf8" });
	sh(repoDir, "config", "user.email", "t@example.com");
	sh(repoDir, "config", "user.name", "T");
	writeFileSync(join(repoDir, "a.txt"), "hello\n");
	sh(repoDir, "add", ".");
	sh(repoDir, "commit", "-qm", "initial");
});

afterEach(() => rmSync(rootDir, { recursive: true, force: true }));

describe("countPorcelainFiles", () => {
	it("counts modified, untracked and renamed entries accurately", () => {
		expect(countPorcelainFiles("")).toBe(0);
		expect(countPorcelainFiles(" M a.txt\0?? new.txt\0R  new-name.txt\0old-name.txt\0")).toBe(3);
	});
});

describe("worktrees status and safe removal", () => {
	it("counts nested untracked files and ignores status.showUntrackedFiles=no, with null for prunable entries", async () => {
		const cleanWt = join(rootDir, "wt-clean");
		const dirtyWt = join(rootDir, "wt-dirty");
		const staleWt = join(rootDir, "wt-stale");
		sh(repoDir, "config", "status.showUntrackedFiles", "no");
		sh(repoDir, "worktree", "add", "-q", "-b", "feat/clean", cleanWt);
		sh(repoDir, "worktree", "add", "-q", "-b", "feat/dirty", dirtyWt);
		sh(repoDir, "worktree", "add", "-q", "-b", "feat/stale", staleWt);
		writeFileSync(join(dirtyWt, "a.txt"), "edited\n");
		mkdirSync(join(dirtyWt, "nested", "dir"), { recursive: true });
		writeFileSync(join(dirtyWt, "nested", "one.txt"), "1\n");
		writeFileSync(join(dirtyWt, "nested", "dir", "two.txt"), "2\n");
		rmSync(staleWt, { recursive: true, force: true });

		const list = await worktrees(repoDir, { status: true });
		const byBranch = new Map(list.map(entry => [entry.branch, entry]));
		expect(byBranch.get("main")).toMatchObject({ isMain: true, isCurrent: true, dirtyFiles: 0 });
		expect(byBranch.get("feat/clean")).toMatchObject({ isMain: false, dirtyFiles: 0, prunable: false });
		// 1 modified tracked file + 2 nested untracked files = 3 even with status.showUntrackedFiles=no.
		expect(byBranch.get("feat/dirty")).toMatchObject({ isMain: false, dirtyFiles: 3, prunable: false });
		expect(byBranch.get("feat/stale")).toMatchObject({ isMain: false, prunable: true, dirtyFiles: null });
	}, 20_000);

	it("validates targets, protects main/locked/dirty copies, restores watchers on failed removal, and removes safely", async () => {
		const linked = join(rootDir, "wt-linked");
		const locked = join(rootDir, "wt-locked");
		const stale = join(rootDir, "wt-stale");
		sh(repoDir, "worktree", "add", "-q", "-b", "feat/linked", linked);
		sh(repoDir, "worktree", "add", "-q", "-b", "feat/locked", locked);
		sh(repoDir, "worktree", "lock", "--reason", "on external drive", locked);
		sh(repoDir, "worktree", "add", "-q", "-b", "feat/stale", stale);
		rmSync(stale, { recursive: true, force: true });

		// Refuses main copy, unrelated folders, locked worktrees, and active-session blockers before suspending watchers.
		await expect(worktreeRemove(repoDir, repoDir, true)).rejects.toThrow(/main copy/i);
		await expect(worktreeRemove(repoDir, rootDir, true)).rejects.toThrow(/not a linked separate copy/i);
		await expect(worktreeRemove(repoDir, locked, true)).rejects.toThrow(/on external drive/i);
		const neverSuspend = vi.fn();
		await expect(
			worktreeRemove(repoDir, linked, true, neverSuspend, () => {
				throw new Error("An omp session is still running in this separate copy.");
			}),
		).rejects.toThrow(/omp session is still running/i);
		expect(neverSuspend).not.toHaveBeenCalled();

		// Watch the linked worktree; when non-force removal fails on dirty files, watchers must be restored.
		const notified = vi.fn();
		await watchRepo(linked, notified);
		try {
			writeFileSync(join(linked, "dirty.txt"), "unsaved\n");
			await expect(worktreeRemove(linked, linked, false, suspendWatchingRoot)).rejects.toThrow();
			expect(existsSync(linked)).toBe(true);

			// Subsequent edits in the surviving checkout must still notify the existing subscriber.
			const linkedRoot = (await repoPaths(linked))?.root;
			expect(linkedRoot).toBeTruthy();
			expect(activeWatchedRoots()).toContain(linkedRoot);
			notified.mockClear();
			let attempt = 0;
			await vi.waitFor(() => {
				if (notified.mock.calls.length === 0) {
					writeFileSync(join(linked, "after-fail.txt"), `still watched ${++attempt}\n`);
				}
				expect(notified).toHaveBeenCalled();
			}, { timeout: 6_000, interval: 600 });

			const discard = vi.fn();
			const restore = vi.fn(async () => {});
			await worktreeRemove(linked, linked, true, async (path, reservedKeys, token) => {
				const real = await suspendWatchingRoot(path, reservedKeys, { exemptToken: token });
				return {
					discard: () => {
						discard();
						real.discard();
					},
					restore: async () => {
						await restore();
						await real.restore();
					},
				};
			});
			expect(discard).toHaveBeenCalledOnce();
			expect(restore).not.toHaveBeenCalled();
			expect(existsSync(linked)).toBe(false);
		} finally {
			await unwatchRepo(linked).catch(() => {});
		}

		// Removes stale/prunable worktree without needing force.
		await worktreeRemove(repoDir, stale, false);
		const remaining = await worktrees(repoDir);
		expect(remaining.map(entry => entry.branch)).toEqual(["main", "feat/locked"]);
	}, 25_000);
});
