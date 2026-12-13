import { lstat, mkdir, open, readFile, readlink, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type {
	GitBranches,
	GitCommitResult,
	GitDiff,
	GitDiffOptions,
	GitFileDiff,
	GitFileStatus,
	GitLogCommit,
	GitLogOptions,
	GitManualCommitOptions,
	GitOperation,
	GitPushResult,
	GitRepoInfo,
	GitStatus,
	GitWorktree,
	GitWorktreeAddOptions,
	GitWorktreeAddResult,
} from "@shared/contracts/git";
import { pathExists } from "../files";
import { runOmp } from "../omp/cli";
import {
	countLines,
	countPorcelainFiles,
	isBinary,
	LOG_FORMAT,
	normalizeWorktreePath,
	parseLog,
	parseNumstat,
	parseRefs,
	parseRemotes,
	parseStatusV2,
	parseUnifiedDiff,
	parseWorktrees,
	pickGitHubRemote,
	REF_FORMAT,
	syntheticAddedDiff,
	type NumstatEntry,
} from "./parse";
import { failure, git, runGit } from "./run";
import { reserveWorktreeRemoval } from "./worktree-guard";

/** Untracked files larger than this are not read for line counts / diffs. */
const MAX_UNTRACKED_READ_BYTES = 8 * 1024 * 1024;
/** Cap on untracked files read per status/diff so a huge unignored build dir stays responsive. */
const MAX_UNTRACKED_FILES = 2000;
const READ_CONCURRENCY = 32;
const REPO_PATHS_TTL_MS = 10_000;
const REPO_PATHS_CACHE_MAX = 64;
const UNTRACKED_STREAM_CHUNK_BYTES = 64 * 1024;
const BINARY_CHECK_BYTES = 8000;

const STATUS_ARGS = ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--find-renames"];
const DIFF_FLAGS = ["-M", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"];
/**
 * Work tree vs `base`. Plumbing `diff-index` instead of porcelain `git diff`: the porcelain
 * refreshes and rewrites `.git/index` (ignoring GIT_OPTIONAL_LOCKS), which would retrigger the
 * repo watcher on every status poll. Output is identical.
 */
const worktreeDiff = (base: string, ...args: string[]) => ["diff-index", base, ...DIFF_FLAGS, ...args];

interface RepoPaths {
	root: string;
	gitDir: string;
	commonDir: string;
}

const repoPathsCache = new Map<string, { at: number; paths: RepoPaths }>();

/** Drop cached `git rev-parse` repo path lookups (for mutations or isolated tests). */
export function clearRepoPathsCache(): void {
	repoPathsCache.clear();
}

/** Work-tree root and git dirs for `cwd`; null when `cwd` is not inside a work tree. */
export async function repoPaths(cwd: string): Promise<RepoPaths | null> {
	const cached = repoPathsCache.get(cwd);
	if (cached && Date.now() - cached.at < REPO_PATHS_TTL_MS) return cached.paths;
	const result = await runGit(
		["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"],
		{ cwd },
	);
	if (result.code !== 0) return null;
	const [root, gitDir, commonDir] = result.stdout.split("\n");
	if (!root || !gitDir || !commonDir) return null;
	const paths = { root, gitDir, commonDir };
	if (repoPathsCache.size >= REPO_PATHS_CACHE_MAX && !repoPathsCache.has(cwd)) {
		const oldest = repoPathsCache.keys().next().value;
		if (oldest !== undefined) repoPathsCache.delete(oldest);
	}
	repoPathsCache.set(cwd, { at: Date.now(), paths });
	return paths;
}

export async function requireRepo(cwd: string): Promise<RepoPaths> {
	const paths = await repoPaths(cwd);
	if (!paths) throw new Error(`Not a git repository: ${cwd}`);
	return paths;
}

export async function headCommit(root: string): Promise<string | null> {
	const result = await runGit(["rev-parse", "-q", "--verify", "HEAD^{commit}"], { cwd: root });
	return result.code === 0 ? result.stdout.trim() : null;
}

/** HEAD, or the empty tree on an unborn branch (hash depends on the repo's object format). */
async function diffBase(root: string, head: string | null): Promise<string> {
	if (head) return "HEAD";
	return (await git(["hash-object", "-t", "tree", "--stdin"], { cwd: root, input: "" })).trim();
}

export async function repoInfo(cwd: string): Promise<GitRepoInfo> {
	const paths = (await pathExists(cwd)) ? await repoPaths(cwd) : null;
	if (!paths) {
		return {
			isRepo: false,
			root: null,
			gitDir: null,
			commonDir: null,
			isLinkedWorktree: false,
			hasCommits: false,
			remotes: [],
			hasRemote: false,
			github: null,
		};
	}
	const [head, remotesRaw] = await Promise.all([
		headCommit(paths.root),
		git(["remote", "-v"], { cwd: paths.root }),
	]);
	const remotes = parseRemotes(remotesRaw);
	return {
		isRepo: true,
		...paths,
		isLinkedWorktree: paths.gitDir !== paths.commonDir,
		hasCommits: head !== null,
		remotes,
		hasRemote: remotes.length > 0,
		github: pickGitHubRemote(remotes),
	};
}

async function operationInProgress(gitDir: string): Promise<GitOperation | null> {
	const markers: Array<[string, GitOperation]> = [
		["rebase-merge", "rebase"],
		["rebase-apply", "rebase"],
		["MERGE_HEAD", "merge"],
		["CHERRY_PICK_HEAD", "cherry-pick"],
		["REVERT_HEAD", "revert"],
		["BISECT_LOG", "bisect"],
	];
	const present = await Promise.all(markers.map(([file]) => pathExists(join(gitDir, file))));
	return markers[present.indexOf(true)]?.[1] ?? null;
}

/** Map over `items` with at most `limit` promises in flight. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await fn(items[index] as T, index);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}

interface UntrackedContent {
	mode: string;
	/** null for binary files and directories (nested repositories). */
	text: string | null;
	/** Not read (too large, a directory, or past the file cap). */
	skipped: boolean;
}

async function readUntracked(root: string, path: string): Promise<UntrackedContent> {
	const full = join(root, path);
	const stat = await lstat(full).catch(() => null);
	if (!stat || stat.isDirectory()) return { mode: "160000", text: null, skipped: true };
	if (stat.isSymbolicLink()) return { mode: "120000", text: await readlink(full), skipped: false };
	const mode = stat.mode & 0o111 ? "100755" : "100644";
	if (stat.size > MAX_UNTRACKED_READ_BYTES) return { mode, text: null, skipped: true };
	const bytes = await readFile(full);
	return { mode, text: isBinary(bytes) ? null : bytes.toString("utf8"), skipped: false };
}

async function inspectUntrackedForStatus(root: string, path: string): Promise<{ lines: number | null; binary: boolean } | null> {
	const full = join(root, path);
	const info = await lstat(full).catch(() => null);
	if (!info || info.isDirectory()) return null;
	if (info.isSymbolicLink()) return { lines: countLines(await readlink(full)), binary: false };
	if (info.size > MAX_UNTRACKED_READ_BYTES) return null;
	if (info.size === 0) return { lines: 0, binary: false };

	const handle = await open(full, "r");
	const chunk = Buffer.allocUnsafe(Math.min(UNTRACKED_STREAM_CHUNK_BYTES, info.size));
	let totalBytes = 0;
	let newlines = 0;
	let lastByte = 0;
	try {
		for (;;) {
			const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
			if (bytesRead === 0) break;
			if (totalBytes < BINARY_CHECK_BYTES) {
				const checkLen = Math.min(bytesRead, BINARY_CHECK_BYTES - totalBytes);
				if (chunk.subarray(0, checkLen).includes(0)) return { lines: null, binary: true };
			}
			const slice = chunk.subarray(0, bytesRead);
			let pos = 0;
			while ((pos = slice.indexOf(10, pos)) !== -1) {
				newlines++;
				pos++;
			}
			lastByte = slice[bytesRead - 1]!;
			totalBytes += bytesRead;
		}
	} finally {
		await handle.close();
	}
	return { lines: totalBytes === 0 ? 0 : lastByte === 10 ? newlines : newlines + 1, binary: false };
}

export async function status(cwd: string): Promise<GitStatus> {
	const { root, gitDir } = await requireRepo(cwd);
	const [raw, operation] = await Promise.all([git(STATUS_ARGS, { cwd: root }), operationInProgress(gitDir)]);
	const parsed = parseStatusV2(raw);
	const base = await diffBase(root, parsed.head);
	const numstat = parseNumstat(await git(worktreeDiff(base, "--numstat", "-z"), { cwd: root }));
	const counts = new Map<string, NumstatEntry>(numstat.map(entry => [entry.path, entry]));

	const untracked = parsed.entries.filter(entry => entry.kind === "untracked").slice(0, MAX_UNTRACKED_FILES);
	const untrackedCounts = new Map<string, { lines: number | null; binary: boolean }>();
	await mapLimit(untracked, READ_CONCURRENCY, async entry => {
		const inspected = await inspectUntrackedForStatus(root, entry.path).catch(() => null);
		if (!inspected) return;
		untrackedCounts.set(entry.path, inspected);
	});

	const files: GitFileStatus[] = parsed.entries.map(entry => {
		const numbers = counts.get(entry.path);
		const extra = untrackedCounts.get(entry.path);
		return {
			...entry,
			additions: numbers ? numbers.additions : (extra?.lines ?? null),
			deletions: numbers ? numbers.deletions : extra && !extra.binary ? 0 : null,
			binary: numbers?.binary ?? extra?.binary ?? false,
		};
	});
	return {
		root,
		branch: parsed.branch,
		head: parsed.head,
		detached: parsed.detached,
		unborn: parsed.head === null,
		upstream: parsed.upstream,
		ahead: parsed.ahead,
		behind: parsed.behind,
		operation,
		files,
		totals: totalsOf(files),
	};
}

function totalsOf(files: GitFileStatus[]): GitStatus["totals"] {
	const totals = { files: files.length, staged: 0, unstaged: 0, untracked: 0, conflicted: 0, additions: 0, deletions: 0 };
	for (const file of files) {
		if (file.index) totals.staged++;
		if (file.worktree) totals.unstaged++;
		if (file.kind === "untracked") totals.untracked++;
		if (file.kind === "conflicted") totals.conflicted++;
		totals.additions += file.additions ?? 0;
		totals.deletions += file.deletions ?? 0;
	}
	return totals;
}

/** Read HEAD history without allowing pagination values to become command options. */
export async function log(cwd: string, options: GitLogOptions = {}): Promise<GitLogCommit[]> {
	const limit = options.limit ?? 30;
	const skip = options.skip ?? 0;
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(skip) || skip < 0) {
		throw new Error("Invalid commit history pagination");
	}
	const { root } = await requireRepo(cwd);
	const head = options.head === undefined ? await headCommit(root) : await resolveCommit(root, options.head);
	if (!head) return [];
	return parseLog(await git([
		"log", "-z", `--format=${LOG_FORMAT}`, ...DIFF_FLAGS, "--shortstat", "--root", "--diff-merges=first-parent",
		`--max-count=${limit}`, `--skip=${skip}`, "--end-of-options", head, "--",
	], { cwd: root }));
}

/** Git verifies abbreviated SHA-1 and SHA-256 object IDs after the hexadecimal input check. */
async function resolveCommit(root: string, commit: string): Promise<string> {
	if (commit.length < 7 || commit.length > 64 || /[^a-fA-F0-9]/.test(commit)) throw new Error("Invalid commit SHA");
	const verified = await runGit(["rev-parse", "--verify", "--end-of-options", `${commit}^{commit}`], { cwd: root });
	if (verified.code !== 0) throw new Error("Commit not found");
	return verified.stdout.trim();
}

async function commitDiff(root: string, options: GitDiffOptions): Promise<GitDiff> {
	const sha = await resolveCommit(root, options.commit ?? "");
	const ancestry = (await git(["rev-list", "--parents", "-n", "1", "--end-of-options", sha, "--"], { cwd: root })).trim().split(" ");
	const parent = ancestry[1];
	const base = parent ?? await diffBase(root, null);
	const files = parseUnifiedDiff(await git([
		"diff", ...DIFF_FLAGS, `-U${options.context ?? 3}`, ...(options.ignoreWhitespace ? ["-w"] : []),
		base, sha, "--",
	], { cwd: root })).filter(file => !options.paths || options.paths.includes(file.path) || (file.origPath !== null && options.paths.includes(file.origPath)));
	return { root, base: parent ?? "empty", files };
}

export async function diff(cwd: string, options: GitDiffOptions = {}): Promise<GitDiff> {
	const { root } = await requireRepo(cwd);
	if (options.commit !== undefined) return commitDiff(root, options);
	const head = await headCommit(root);
	const base = await diffBase(root, head);
	const flags = [`-U${options.context ?? 3}`, ...(options.ignoreWhitespace ? ["-w"] : [])];
	const wanted = options.paths ? new Set(options.paths) : null;

	let pathspec: string[] = [];
	if (wanted) {
		// Pair renames: a pathspec naming only one side would show a delete or an add instead.
		const renames = parseNumstat(await git(worktreeDiff(base, "--numstat", "-z"), { cwd: root }));
		const expanded = new Set(wanted);
		for (const entry of renames) {
			if (entry.origPath && (wanted.has(entry.path) || wanted.has(entry.origPath))) {
				expanded.add(entry.path);
				expanded.add(entry.origPath);
			}
		}
		pathspec = [...expanded];
	}
	const tracked = parseUnifiedDiff(await git(worktreeDiff(base, "-p", ...flags, "--", ...pathspec), { cwd: root })).filter(
		file => !wanted || wanted.has(file.path) || (file.origPath !== null && wanted.has(file.origPath)),
	);

	let untracked: GitFileDiff[] = [];
	if (options.untracked !== false) {
		const listed = await git(["ls-files", "-z", "--others", "--exclude-standard", "--", ...pathspec], { cwd: root });
		const paths = listed.split("\0").filter(path => path !== "" && (!wanted || wanted.has(path)));
		untracked = await mapLimit(paths, READ_CONCURRENCY, async (path, index) => {
			const content = index < MAX_UNTRACKED_FILES ? await readUntracked(root, path).catch(() => null) : null;
			return content
				? syntheticAddedDiff(path, content.mode, content.text, content.skipped)
				: syntheticAddedDiff(path, "100644", "", true);
		});
	}
	const files = [...tracked, ...untracked].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return { root, base: head ? "HEAD" : "empty", files };
}

/**
 * Drop every staged and unstaged change to `paths`, restoring HEAD. Paths that do not exist in HEAD
 * (untracked, newly added, rename targets) are removed from the index and handed to `trash`.
 */
export async function discard(cwd: string, paths: string[], trash: (absPath: string) => Promise<void>): Promise<void> {
	if (paths.length === 0) return;
	const { root } = await requireRepo(cwd);
	const parsed = parseStatusV2(await git(STATUS_ARGS, { cwd: root }));
	const wanted = new Set(paths);
	const candidates = new Set<string>();
	for (const entry of parsed.entries) {
		if (!wanted.has(entry.path) && !(entry.origPath && wanted.has(entry.origPath))) continue;
		candidates.add(entry.path);
		// Undoing a rename brings the source back; a copy's source was never changed.
		if (entry.origPath && entry.kind === "renamed") candidates.add(entry.origPath);
	}
	if (candidates.size === 0) return;
	const list = [...candidates];
	const inHead = new Set<string>();
	if (parsed.head) {
		const tree = await git(["ls-tree", "-z", "--name-only", "HEAD", "--", ...list], { cwd: root });
		for (const path of tree.split("\0")) if (path) inHead.add(path);
	}
	const restore = list.filter(path => inHead.has(path));
	const remove = list.filter(path => !inHead.has(path));
	if (restore.length > 0) {
		await git(["restore", "--source=HEAD", "--staged", "--worktree", "--", ...restore], { cwd: root });
	}
	if (remove.length > 0) {
		await git(["rm", "--cached", "--force", "--quiet", "--ignore-unmatch", "-r", "--", ...remove], { cwd: root });
		for (const path of remove) {
			const full = join(root, path);
			if (await pathExists(full)) await trash(full);
		}
	}
}

export async function init(dir: string, options: { initialBranch?: string } = {}): Promise<GitRepoInfo> {
	await mkdir(dir, { recursive: true });
	await git(["init", ...(options.initialBranch ? [`--initial-branch=${options.initialBranch}`] : []), "--", dir], {
		cwd: dir,
	});
	clearRepoPathsCache();
	return repoInfo(dir);
}

export async function branches(cwd: string): Promise<GitBranches> {
	const { root } = await requireRepo(cwd);
	const [refs, symbolic, head] = await Promise.all([
		git(["for-each-ref", "--sort=-committerdate", `--format=${REF_FORMAT}`, "refs/heads", "refs/remotes"], {
			cwd: root,
		}),
		runGit(["symbolic-ref", "-q", "--short", "HEAD"], { cwd: root }),
		headCommit(root),
	]);
	const current = symbolic.code === 0 ? symbolic.stdout.trim() : null;
	return { current, detached: current === null, head, ...parseRefs(refs) };
}

export async function worktrees(cwd: string, options?: { status?: boolean }): Promise<GitWorktree[]> {
	const { root } = await requireRepo(cwd);
	const list = parseWorktrees(await git(["worktree", "list", "--porcelain", "-z"], { cwd: root }), root);
	if (!options?.status) return list;
	await mapLimit(list, 4, async entry => {
		if (entry.bare || entry.prunable) {
			entry.dirtyFiles = null;
			return;
		}
		const result = await runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: entry.path }).catch(() => null);
		entry.dirtyFiles = result?.code === 0 ? countPorcelainFiles(result.stdout) : null;
	});
	return list;
}

/** Create a worktree with `omp worktree add` (copy-on-write clone of the checkout when supported). */
export async function worktreeAdd(cwd: string, options: GitWorktreeAddOptions): Promise<GitWorktreeAddResult> {
	const { root } = await requireRepo(cwd);
	const target = isAbsolute(options.path) ? options.path : resolve(root, options.path);
	const argv = ["worktree", "add", "--cwd", root];
	if (options.branch) argv.push("--branch", options.branch);
	if (options.detach) argv.push("--detach");
	if (options.base?.startsWith("-")) throw new Error("Base ref cannot start with '-'.");
	argv.push(target);
	if (options.base) argv.push(options.base);
	const result = await runOmp(argv, { cwd: root, timeoutMs: 10 * 60_000 });
	if (result.code !== 0) throw failure("omp worktree add", result);
	clearRepoPathsCache();
	const real = await realpath(target);
	const list = await worktrees(root);
	const matches = await Promise.all(list.map(entry => realpath(entry.path).then(path => path === real, () => false)));
	const worktree = list[matches.indexOf(true)];
	if (!worktree) throw new Error(`omp created ${target} but git does not list it as a worktree`);
	return { worktree, log: `${result.stdout}${result.stderr}`.trim() };
}

export interface WorktreeWatchSuspend {
	restore(): Promise<void>;
	discard(): void;
}

export async function worktreeRemove(
	cwd: string,
	targetPath: string,
	force = false,
	suspendWatch?: (worktreePath: string, reservedKeys: ReadonlySet<string>, reservationToken: symbol) => WorktreeWatchSuspend | Promise<WorktreeWatchSuspend>,
	assertIdle?: (worktreePath: string, reservedKeys: ReadonlySet<string>) => void | Promise<void>,
): Promise<void> {
	if (typeof targetPath !== "string" || !targetPath.trim()) {
		throw new Error("Worktree path is required.");
	}
	const { root } = await requireRepo(cwd);
	const list = await worktrees(root);
	const targetNorm = normalizeWorktreePath(targetPath);
	const targetReal = await realpath(targetPath).catch(() => null);
	const targetRealNorm = targetReal ? normalizeWorktreePath(targetReal) : null;
	let entry: GitWorktree | undefined;
	for (const candidate of list) {
		const candNorm = normalizeWorktreePath(candidate.path);
		if (candNorm === targetNorm || (targetRealNorm !== null && candNorm === targetRealNorm)) {
			entry = candidate;
			break;
		}
		if (targetRealNorm !== null) {
			const candReal = await realpath(candidate.path).catch(() => null);
			if (candReal && normalizeWorktreePath(candReal) === targetRealNorm) {
				entry = candidate;
				break;
			}
		}
	}
	if (!entry) throw new Error("This folder is not a linked separate copy of the repository.");
	if (entry.isMain || entry.bare) throw new Error("Cannot remove the main copy of the repository.");
	if (entry.locked) {
		throw new Error(
			entry.lockReason
				? `This separate copy is locked in git (${entry.lockReason}). Unlock it before removing it.`
				: "This separate copy is locked in git. Unlock it before removing it.",
		);
	}
	const reservation = await reserveWorktreeRemoval(entry.path);
	let suspended: WorktreeWatchSuspend | undefined;
	let removed = false;
	try {
		await assertIdle?.(entry.path, reservation.keys);
		const main = list.find(item => item.isMain);
		const runCwd = main?.path ?? root;
		suspended = await suspendWatch?.(entry.path, reservation.keys, reservation.token);
		await git(["worktree", "remove", ...(force ? ["--force"] : []), "--", entry.path], { cwd: runCwd });
		removed = true;
		clearRepoPathsCache();
		suspended?.discard();
	} finally {
		// Hold the reservation until suspended watchers finish restoring (exempting only our own token)
		// so a concurrent removal cannot preempt watcher restoration and drop subscriptions.
		try {
			if (!removed && suspended) {
				await suspended.restore().catch(() => {});
			}
		} finally {
			reservation.release();
		}
	}
}

/** Commits in `from..HEAD` (all of HEAD's history when `from` is null), oldest first. */
export async function commitsSince(root: string, from: string | null): Promise<GitCommitResult["commits"]> {
	const head = await headCommit(root);
	if (!head || head === from) return [];
	const out = await git(["log", "--reverse", "--format=%H%x00%s", from ? `${from}..HEAD` : "HEAD"], { cwd: root });
	return out
		.split("\n")
		.filter(Boolean)
		.map(line => {
			const [sha = "", subject = ""] = line.split("\0");
			return { sha, subject };
		});
}

/** `git commit` with a user-written message. */
export async function commit(cwd: string, options: GitManualCommitOptions): Promise<GitCommitResult> {
	const { root } = await requireRepo(cwd);
	if (!options.message.trim()) throw new Error("Commit message is empty");
	const stage = options.stage ?? "all";
	const log: string[] = [];
	if (stage === "all") await git(["add", "--all"], { cwd: root });
	else if (Array.isArray(stage)) {
		if (stage.length === 0) throw new Error("No files selected to commit");
		await git(["add", "--all", "--", ...stage], { cwd: root });
	}
	const args = ["commit", "--file=-", ...(options.amend ? ["--amend"] : [])];
	if (Array.isArray(stage)) args.push("--only", "--", ...stage);
	const result = await runGit(args, { cwd: root, input: options.message });
	log.push(result.stdout, result.stderr);
	if (result.code !== 0) throw failure("git commit", result);
	const latest = (await git(["log", "-1", "--format=%H%x00%s"], { cwd: root })).trim().split("\0");
	let pushed = false;
	if (options.push) {
		const push = await pushBranch(root);
		log.push(push.log);
		pushed = true;
	}
	return {
		commits: [{ sha: latest[0] ?? "", subject: latest[1] ?? "" }],
		pushed,
		usedFallback: false,
		warnings: [],
		log: log.join("").trim(),
	};
}

/** Push the current branch; the first push sets the upstream on the branch's push remote. */
export async function pushBranch(cwd: string): Promise<GitPushResult> {
	const { root } = await requireRepo(cwd);
	const symbolic = await runGit(["symbolic-ref", "-q", "--short", "HEAD"], { cwd: root });
	if (symbolic.code !== 0) throw new Error("Cannot push: HEAD is detached. Create a branch first.");
	const branch = symbolic.stdout.trim();
	const upstream = await runGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], { cwd: root });
	if (upstream.code === 0) {
		const result = await runGit(["push"], { cwd: root, timeoutMs: 10 * 60_000 });
		if (result.code !== 0) throw failure("git push", result);
		const remote = (await git(["config", "--get", `branch.${branch}.remote`], { cwd: root })).trim();
		return { remote, branch, setUpstream: false, log: `${result.stdout}${result.stderr}`.trim() };
	}
	const remotes = parseRemotes(await git(["remote", "-v"], { cwd: root })).map(entry => entry.name);
	if (remotes.length === 0) throw new Error("Cannot push: this repository has no remote.");
	const configured = await runGit(["config", "--get", `branch.${branch}.pushRemote`], { cwd: root });
	const pushDefault = await runGit(["config", "--get", "remote.pushDefault"], { cwd: root });
	const remote =
		[configured.stdout.trim(), pushDefault.stdout.trim(), "origin"].find(name => name && remotes.includes(name)) ??
		remotes[0] ??
		"origin";
	const result = await runGit(["push", "--set-upstream", "--", remote, `HEAD:refs/heads/${branch}`], {
		cwd: root,
		timeoutMs: 10 * 60_000,
	});
	if (result.code !== 0) throw failure("git push", result);
	return { remote, branch, setUpstream: true, log: `${result.stdout}${result.stderr}`.trim() };
}

/** Files staged vs HEAD (or vs the empty tree on an unborn branch). */
export async function hasStagedChanges(root: string): Promise<boolean> {
	const result = await runGit(["diff", "--no-ext-diff", "--no-textconv", "--cached", "--quiet"], { cwd: root });
	return result.code === 1;
}

/** Return the index to "nothing staged" (used after `omp commit --dry-run` auto-staged everything). */
export async function unstageAll(root: string): Promise<void> {
	if (await headCommit(root)) await git(["reset", "--quiet"], { cwd: root });
	else await git(["rm", "--cached", "-r", "--quiet", "--ignore-unmatch", "--", "."], { cwd: root });
}

