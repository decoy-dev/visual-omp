import { shell } from "electron";
import { clone, cancelClone } from "../git/clone";
import { authStatus, ciFailures, createPr, prStatus } from "../git/github";
import { aiCommit, cancelCommit, generateCommitMessage } from "../git/omp-commit";
import {
	branches,
	commit,
	diff,
	discard,
	init,
	log,
	pushBranch,
	repoInfo,
	status,
	worktreeAdd,
	worktreeRemove,
	worktrees,
} from "../git/repo";
import { suspendWatchingRoot, unwatchRepo, watchRepo } from "../git/watch";
import { pathInsideWorktreeKeys, resolveWorktreeKeys, type WorktreePathOptions } from "../git/worktree-guard";
import { broadcast, handle } from "../ipc";
import { listHosts } from "../omp/host";
import { activeHandoffFolders } from "../omp/session-handoff";
import { listActiveTerminalCwds } from "../terminals";

export interface WorktreeIdleDeps extends WorktreePathOptions {
	hosts?: () => ReadonlyArray<{ cwd: string; phase: string }>;
	terminalCwds?: () => readonly string[];
	handoffFolders?: () => readonly string[];
}

/** Refuse removing a worktree in main while any live omp host, terminal or saved-session handoff runs inside it. */
export async function assertWorktreeIdle(
	worktreePath: string,
	reservedKeys?: ReadonlySet<string>,
	deps?: WorktreeIdleDeps,
): Promise<void> {
	const worktreeKeys = reservedKeys ?? await resolveWorktreeKeys(worktreePath, deps);
	const hosts = (deps?.hosts ?? listHosts)();
	for (const host of hosts) {
		if (host.phase === "exited") continue;
		if (await pathInsideWorktreeKeys(host.cwd, worktreeKeys, deps)) {
			throw new Error("An omp session is still running in this separate copy. Stop or close it before removing the copy.");
		}
	}
	const terminalCwds = (deps?.terminalCwds ?? listActiveTerminalCwds)();
	for (const termCwd of terminalCwds) {
		if (await pathInsideWorktreeKeys(termCwd, worktreeKeys, deps)) {
			throw new Error("A terminal is still running in this separate copy. Stop it before removing the copy.");
		}
	}
	const handoffFolders = (deps?.handoffFolders ?? activeHandoffFolders)();
	for (const folder of handoffFolders) {
		if (await pathInsideWorktreeKeys(folder, worktreeKeys, deps)) {
			throw new Error("A handoff is still running in this separate copy. Wait for it to finish before removing the copy.");
		}
	}
}

export function register(): void {
	handle("git:repo", cwd => repoInfo(cwd));
	handle("git:status", cwd => status(cwd));
	handle("git:diff", (cwd, options) => diff(cwd, options));
	handle("git:log", (cwd, options) => log(cwd, options));
	handle("git:discard", (cwd, paths) => discard(cwd, paths, path => shell.trashItem(path)));
	handle("git:init", (dir, options) => init(dir, options));
	handle("git:clone", options => clone(options, progress => broadcast("git:cloneProgress", progress)));
	handle("git:cloneCancel", id => cancelClone(id));
	handle("git:branches", cwd => branches(cwd));
	handle("git:worktrees", (cwd, options) => worktrees(cwd, options));
	handle("git:worktreeAdd", (cwd, options) => worktreeAdd(cwd, options));
	handle("git:worktreeRemove", (cwd, path, force) => worktreeRemove(cwd, path, force, suspendWatchingRoot, assertWorktreeIdle));
	handle("git:commitMessage", (cwd, options) =>
		generateCommitMessage(cwd, options ?? {}, line => broadcast("git:commitProgress", { cwd, line })),
	);
	handle("git:commitAi", (cwd, options) =>
		aiCommit(cwd, options ?? {}, line => broadcast("git:commitProgress", { cwd, line })),
	);
	handle("git:commitCancel", cwd => cancelCommit(cwd));
	handle("git:commit", (cwd, options) => commit(cwd, options));
	handle("git:push", cwd => pushBranch(cwd));
	handle("git:watch", cwd => watchRepo(cwd, (watched, root) => broadcast("git:changed", { cwd: watched, root })));
	handle("git:unwatch", cwd => unwatchRepo(cwd));

	handle("gh:auth", () => authStatus());
	handle("gh:prCreate", (cwd, options) => createPr(cwd, options));
	handle("gh:prStatus", cwd => prStatus(cwd));
	handle("gh:ciFailures", (cwd, options) => ciFailures(cwd, options?.maxLines));
}
