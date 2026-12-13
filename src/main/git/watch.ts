import { type FSWatcher, watch as fsWatch } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { repoPaths } from "./repo";
import { runGit } from "./run";
import {
	assertWorktreeNotRemoving,
	hasActiveWorktreeRemovals,
	pathInsideWorktreeKeys,
	resolveWorktreeKeys,
	type WorktreePathOptions,
} from "./worktree-guard";

/** Quiet period before a burst of file events becomes one `git:changed`. */
const DEBOUNCE_MS = 300;
/** Upper bound on how long continuous writes (a build, an install) can postpone the event. */
const MAX_WAIT_MS = 2000;
/** Upper bound on Linux per-directory watchers per repo to avoid INotify FD exhaustion. */
const MAX_LINUX_WATCH_DIRS = 512;

/** Files inside a git dir whose change means status/branches changed. Objects, logs and locks are noise. */
const GIT_DIR_FILE_RE =
	/^(?:index|HEAD|ORIG_HEAD|FETCH_HEAD|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|packed-refs|refs\/.+|rebase-merge(?:\/.*)?|rebase-apply(?:\/.*)?)$/;

interface RepoWatch {
	root: string;
	/** Watched `cwd`s (as the renderer passed them) → reference count. */
	cwds: Map<string, number>;
	emit: (cwd: string, root: string) => void;
	watchers: FSWatcher[];
	timer: NodeJS.Timeout | undefined;
	firstEventAt: number;
	/** Work-tree paths seen during the debounce window, checked against .gitignore before emitting. */
	paths: Set<string>;
	gitChanged: boolean;
}

export interface SuspendedWatch {
	restore(): Promise<void>;
	discard(): void;
}

const repos = new Map<string, RepoWatch>();
const suspendedRepos = new Set<{ cwds: Map<string, number>; emit: (cwd: string, root: string) => void }>();

function toPosix(path: string): string {
	return sep === "/" ? path : path.split(sep).join("/");
}

/** `path` relative to `dir` when inside it, else null. */
function inside(dir: string, path: string): string | null {
	const rel = relative(dir, path);
	if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
	return toPosix(rel);
}

async function flush(repo: RepoWatch, emit: (cwd: string, root: string) => void): Promise<void> {
	repo.timer = undefined;
	const paths = [...repo.paths];
	const gitChanged = repo.gitChanged;
	repo.paths.clear();
	repo.gitChanged = false;
	let relevant = gitChanged;
	if (!relevant && paths.length > 0) {
		// Exit 0 lists ignored paths, 1 means none are ignored. check-ignore rejects literal pathspecs.
		const result = await runGit(["--no-literal-pathspecs", "check-ignore", "--no-index", "-z", "--stdin"], {
			cwd: repo.root,
			input: `${paths.join("\0")}\0`,
		}).catch(() => null);
		const ignored = new Set(result?.code === 0 ? result.stdout.split("\0") : []);
		relevant = paths.some(path => !ignored.has(path));
	}
	if (!relevant || repos.get(repo.root) !== repo) return;
	for (const cwd of repo.cwds.keys()) emit(cwd, repo.root);
}

/**
 * Start watching the repo containing `cwd`. `emit` fires (debounced) when the work tree, index,
 * HEAD or refs change. Ignored files are filtered out. Reference-counted per `cwd`.
 */
async function watchRepoInternal(
	cwd: string,
	emit: (cwd: string, root: string) => void,
	exemptToken?: symbol,
): Promise<void> {
	if (hasActiveWorktreeRemovals()) {
		const cwdKeys = await resolveWorktreeKeys(cwd);
		assertWorktreeNotRemoving(cwdKeys, exemptToken);
	}
	const paths = await repoPaths(cwd);
	if (!paths) throw new Error(`Not a git repository: ${cwd}`);
	if (hasActiveWorktreeRemovals()) {
		const rootKeys = await resolveWorktreeKeys(paths.root);
		assertWorktreeNotRemoving(rootKeys, exemptToken);
	}
	const existing = repos.get(paths.root);
	if (existing) {
		existing.cwds.set(cwd, (existing.cwds.get(cwd) ?? 0) + 1);
		return;
	}
	const repo: RepoWatch = {
		root: paths.root,
		cwds: new Map([[cwd, 1]]),
		emit,
		watchers: [],
		timer: undefined,
		firstEventAt: 0,
		paths: new Set(),
		gitChanged: false,
	};
	repos.set(paths.root, repo);

	const schedule = () => {
		const now = Date.now();
		if (!repo.timer) repo.firstEventAt = now;
		clearTimeout(repo.timer);
		const wait = Math.max(0, Math.min(DEBOUNCE_MS, repo.firstEventAt + MAX_WAIT_MS - now));
		repo.timer = setTimeout(() => void flush(repo, emit), wait);
	};
	const onEvent = (dir: string) => (_event: string, filename: string | Buffer | null) => {
		if (filename === null) {
			repo.gitChanged = true;
			schedule();
			return;
		}
		const absolute = `${dir}${sep}${filename.toString()}`;
		const gitRel = inside(paths.gitDir, absolute);
		const commonRel = gitRel === null ? inside(paths.commonDir, absolute) : null;
		if (gitRel !== null || commonRel !== null) {
			const rel = gitRel ?? commonRel ?? "";
			const matters = gitRel !== null ? GIT_DIR_FILE_RE.test(rel) : /^(?:refs\/.+|packed-refs)$/.test(rel);
			if (!matters || rel.endsWith(".lock")) return;
			repo.gitChanged = true;
			schedule();
			return;
		}
		const workRel = inside(paths.root, absolute);
		if (!workRel || workRel === ".git" || workRel.split("/").includes("node_modules")) return;
		if (process.platform === "linux" && _event === "rename") void maybeWatchNewLinuxSubdir(absolute);
		repo.paths.add(workRel);
		schedule();
	};
	let maybeWatchNewLinuxSubdir: (dir: string) => Promise<void> = async () => {};

	const add = (dir: string, recursive: boolean): FSWatcher | null => {
		if (repos.get(paths.root) !== repo) return null;
		try {
			const watcher = fsWatch(dir, { recursive, persistent: false }, onEvent(dir));
			watcher.on("error", () => watcher.close());
			if (repos.get(paths.root) !== repo) {
				watcher.close();
				return null;
			}
			repo.watchers.push(watcher);
			return watcher;
		} catch {
			return null;
		}
	};

	if (process.platform !== "linux") {
		add(paths.root, true);
		// Linked worktrees keep their git dir (and the shared refs) outside the work tree.
		if (inside(paths.root, paths.commonDir) === null) add(paths.commonDir, true);
		return;
	}

	const watched = new Set<string>();
	const addLinux = (dir: string): boolean => {
		if (watched.has(dir) || watched.size >= MAX_LINUX_WATCH_DIRS || repos.get(paths.root) !== repo) return false;
		const watcher = add(dir, false);
		if (!watcher) return false;
		watched.add(dir);
		return true;
	};

	// Always attach the repo root synchronously so non-existent fixture roots in tests retain a root watcher.
	addLinux(paths.root);
	maybeWatchNewLinuxSubdir = async (dir: string): Promise<void> => {
		if (watched.has(dir) || watched.size >= MAX_LINUX_WATCH_DIRS || repos.get(paths.root) !== repo) return;
		const info = await stat(dir).catch(() => null);
		if (repos.get(paths.root) !== repo || !info?.isDirectory()) return;
		const rel = inside(paths.root, dir);
		if (!rel || rel === ".git" || rel.split("/").includes("node_modules")) return;
		const ignored = await runGit(["--no-literal-pathspecs", "check-ignore", "--no-index", "-z", "--stdin"], {
			cwd: paths.root,
			input: `${rel}\0`,
		}).catch(() => null);
		if (repos.get(paths.root) !== repo) return;
		if (ignored?.code === 0 && ignored.stdout.split("\0").includes(rel)) return;
		addLinux(dir);
	};

	const refsRoot = join(paths.commonDir, "refs");
	const logsRoot = join(paths.commonDir, "logs");
	const metaQueue = [paths.gitDir, refsRoot, logsRoot];
	const seenMeta = new Set<string>();
	while (metaQueue.length > 0 && watched.size < MAX_LINUX_WATCH_DIRS) {
		if (repos.get(paths.root) !== repo) return;
		const metaDir = metaQueue.shift()!;
		if (seenMeta.has(metaDir)) continue;
		seenMeta.add(metaDir);
		const info = await stat(metaDir).catch(() => null);
		if (repos.get(paths.root) !== repo) return;
		if (!info?.isDirectory()) continue;
		addLinux(metaDir);
		if (inside(refsRoot, metaDir) !== null || inside(logsRoot, metaDir) !== null) {
			const entries = await readdir(metaDir, { withFileTypes: true }).catch(() => null);
			if (repos.get(paths.root) !== repo) return;
			for (const entry of entries ?? []) {
				if (entry.isDirectory()) metaQueue.push(join(metaDir, entry.name));
			}
		}
	}

	const workQueue = [paths.root];
	while (workQueue.length > 0 && watched.size < MAX_LINUX_WATCH_DIRS) {
		if (repos.get(paths.root) !== repo) return;
		const dir = workQueue.shift()!;
		const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
		if (repos.get(paths.root) !== repo) return;
		if (!entries) continue;
		const candidates = entries
			.filter(entry => entry.isDirectory() && entry.name !== ".git" && entry.name !== "node_modules")
			.map(entry => join(dir, entry.name));
		const byRel = new Map<string, string>();
		for (const candidate of candidates) {
			const rel = inside(paths.root, candidate);
			if (rel) byRel.set(rel, candidate);
		}
		if (byRel.size > 0) {
			const result = await runGit(["--no-literal-pathspecs", "check-ignore", "--no-index", "-z", "--stdin"], {
				cwd: paths.root,
				input: `${[...byRel.keys()].join("\0")}\0`,
			}).catch(() => null);
			if (repos.get(paths.root) !== repo) return;
			const ignored = new Set(result?.code === 0 ? result.stdout.split("\0") : []);
			for (const [rel, candidate] of byRel) {
				if (ignored.has(rel)) continue;
				if (watched.size >= MAX_LINUX_WATCH_DIRS) break;
				if (addLinux(candidate)) workQueue.push(candidate);
			}
		}
	}
}

/**
 * Start watching the repo containing `cwd`. `emit` fires (debounced) when the work tree, index,
 * HEAD or refs change. Ignored files are filtered out. Reference-counted per `cwd`.
 */
export function watchRepo(cwd: string, emit: (cwd: string, root: string) => void): Promise<void> {
	return watchRepoInternal(cwd, emit);
}

export async function unwatchRepo(cwd: string): Promise<void> {
	const paths = await repoPaths(cwd);
	const repo = paths ? repos.get(paths.root) : [...repos.values()].find(entry => entry.cwds.has(cwd));
	if (!repo || !repo.cwds.has(cwd)) {
		for (const suspended of suspendedRepos) {
			if (!suspended.cwds.has(cwd)) continue;
			const current = suspended.cwds.get(cwd) ?? 0;
			suspended.cwds.set(cwd, current - 1);
			return;
		}
		return;
	}
	const count = (repo.cwds.get(cwd) ?? 0) - 1;
	if (count > 0) repo.cwds.set(cwd, count);
	else repo.cwds.delete(cwd);
	if (repo.cwds.size > 0) return;
	clearTimeout(repo.timer);
	for (const watcher of repo.watchers) watcher.close();
	repos.delete(repo.root);
}

/**
 * Temporarily release active watchers rooted inside `root` before removing a linked worktree
 * (prevents Windows folder locks). Call `restore()` if removal fails so existing subscribers
 * keep receiving change notifications, or `discard()` once removal succeeds.
 */
export async function suspendWatchingRoot(
	root: string,
	reservedKeys?: ReadonlySet<string>,
	optionsOrToken?: (WorktreePathOptions & { exemptToken?: symbol }) | symbol,
): Promise<SuspendedWatch> {
	const options = typeof optionsOrToken === "symbol" ? undefined : optionsOrToken;
	const exemptToken = typeof optionsOrToken === "symbol" ? optionsOrToken : optionsOrToken?.exemptToken;
	const worktreeKeys = reservedKeys ?? await resolveWorktreeKeys(root, options);
	const saved: Array<{ cwds: Map<string, number>; emit: (cwd: string, root: string) => void }> = [];
	for (const [key, repo] of [...repos.entries()]) {
		if (!(await pathInsideWorktreeKeys(key, worktreeKeys, options))) continue;
		// Re-check after awaiting realpath in case unwatchRepo already removed this root.
		if (repos.get(key) !== repo) continue;
		const entry = { cwds: new Map(repo.cwds), emit: repo.emit };
		saved.push(entry);
		suspendedRepos.add(entry);
		clearTimeout(repo.timer);
		for (const watcher of repo.watchers) watcher.close();
		repos.delete(key);
	}
	let settled = false;
	const cleanup = () => {
		for (const entry of saved) suspendedRepos.delete(entry);
	};
	return {
		discard() {
			if (settled) return;
			settled = true;
			cleanup();
		},
		async restore() {
			if (settled) return;
			settled = true;
			try {
				// Keep suspended bookkeeping active during restore so concurrent unwatchRepo() calls
				// are recorded and reconciled instead of resurrecting dropped subscriptions.
				for (const entry of saved) {
					for (const cwd of [...entry.cwds.keys()]) {
						while ((entry.cwds.get(cwd) ?? 0) > 0) {
							entry.cwds.set(cwd, (entry.cwds.get(cwd) ?? 0) - 1);
							const restored = await watchRepoInternal(cwd, entry.emit, exemptToken).then(() => true, () => false);
							const remaining = entry.cwds.get(cwd) ?? 0;
							if (restored && remaining < 0) {
								entry.cwds.set(cwd, remaining + 1);
								await unwatchRepo(cwd).catch(() => {});
							}
						}
					}
				}
			} finally {
				cleanup();
			}
		},
	};
}

/** Active watched repo roots, for tests verifying zero leaked subscriptions. */
export function activeWatchedRoots(): string[] {
	return [...repos.keys()];
}
