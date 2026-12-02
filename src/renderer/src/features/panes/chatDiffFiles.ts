/**
 * Pure helpers for scoping DiffPane working changes to files edited in the focused chat,
 * resolving file-change jump requests across symlink/case aliases, and finding the first
 * changed line to pass to a preferred code editor.
 */
import type { SessionEntry } from "@oh-my-pi/pi-wire";
import type { GitFileDiff } from "@shared/contracts/git";
import { outputPathKey } from "@shared/outputPaths";
import { fileEdits } from "./derive";

export const EMPTY_CHAT_PATHS: ReadonlySet<string> = new Set();

function isWindows(platform?: string): boolean {
	return platform === "win32";
}

function comparable(value: string, platform?: string): string {
	return isWindows(platform) ? value.toLowerCase() : value;
}

/** Collapse `.` and `..` in a slash-separated relative path. Returns null if it escapes above root or is empty. */
function collapseRelative(raw: string): string | null {
	const stack: string[] = [];
	for (const part of raw.replace(/\\/g, "/").split("/")) {
		if (!part || part === ".") continue;
		if (part === "..") {
			if (stack.length === 0) return null;
			stack.pop();
			continue;
		}
		stack.push(part);
	}
	return stack.length > 0 ? stack.join("/") : null;
}

/** Normalize an absolute POSIX or Windows path, resolving `.` and `..` segments without touching the filesystem. */
function normalizeAbsolute(raw: string, platform?: string): string | null {
	const slashed = raw.replace(/\\/g, "/");
	let root = "";
	let rest = "";
	if (isWindows(platform)) {
		const unc = /^\/\/[^/]+\/[^/]+/.exec(slashed);
		const drive = /^[a-zA-Z]:\//.exec(slashed);
		if (unc) {
			root = `${unc[0]}/`;
			rest = slashed.slice(unc[0].length);
		} else if (drive) {
			root = drive[0];
			rest = slashed.slice(drive[0].length);
		} else if (/^[a-zA-Z]:$/.test(slashed)) {
			return `${slashed}/`;
		} else {
			return null;
		}
	} else {
		if (!slashed.startsWith("/")) return null;
		root = "/";
		rest = slashed.slice(1);
	}
	const stack: string[] = [];
	for (const part of rest.split("/")) {
		if (!part || part === ".") continue;
		if (part === "..") {
			if (stack.length > 0) stack.pop();
			continue;
		}
		stack.push(part);
	}
	return outputPathKey(`${root}${stack.join("/")}`, platform);
}

/**
 * Return `target` relative to `root` when `target` is inside `root`, comparing case-insensitively
 * on Windows and after resolving `.` / `..`. Returns `"."` when equal, or `null` when outside.
 */
function relativeInside(root: string, target: string, platform?: string): string | null {
	const normRoot = normalizeAbsolute(root, platform);
	const normTarget = normalizeAbsolute(target, platform);
	if (!normRoot || !normTarget) return null;
	const rootCmp = comparable(normRoot, platform);
	const targetCmp = comparable(normTarget, platform);
	if (targetCmp === rootCmp) return ".";
	const prefix = rootCmp.endsWith("/") ? rootCmp : `${rootCmp}/`;
	if (!targetCmp.startsWith(prefix)) return null;
	return normTarget.slice(prefix.length);
}

function normalizeRepoPath(path: string, platform?: string): string {
	const collapsed = collapseRelative(path.replace(/^\/+/, ""));
	const cleaned = collapsed ?? path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
	return comparable(cleaned, platform);
}

interface RepoContext {
	platform?: string;
	gitRoots: string[];
	projectRoots: string[];
	prefixInRepo: string;
}

function buildRepoContext(
	projectPath: string,
	gitRoot: string,
	platform?: string,
	canonicalProjectPath?: string | null,
): RepoContext {
	const normRoot = normalizeAbsolute(gitRoot, platform);
	const normProject = normalizeAbsolute(projectPath, platform);
	const normCanonical = canonicalProjectPath ? normalizeAbsolute(canonicalProjectPath, platform) : null;

	const rawSubpath = normRoot && normProject ? relativeInside(normRoot, normProject, platform) : null;
	const canonSubpath = normRoot && normCanonical ? relativeInside(normRoot, normCanonical, platform) : null;
	const projectSubpath = rawSubpath ?? canonSubpath;
	const cleanSubpath = projectSubpath && projectSubpath !== "." ? projectSubpath : "";
	const prefixInRepo = cleanSubpath ? `${cleanSubpath}/` : "";

	const deriveAltRoot = (candidate: string | null): string | null => {
		if (!candidate || !normRoot) return null;
		if (!cleanSubpath) return comparable(candidate, platform) !== comparable(normRoot, platform) ? candidate : null;
		const suffix = `/${comparable(cleanSubpath, platform)}`;
		const candidateCmp = comparable(candidate, platform);
		if (candidateCmp.endsWith(suffix) && candidate.length > suffix.length) {
			const derived = candidate.slice(0, candidate.length - suffix.length);
			return comparable(derived, platform) !== comparable(normRoot, platform) ? derived : null;
		}
		return null;
	};

	const gitRoots: string[] = [];
	const pushUnique = (list: string[], value: string | null) => {
		if (!value) return;
		const cmp = comparable(value, platform);
		if (!list.some(item => comparable(item, platform) === cmp)) list.push(value);
	};
	pushUnique(gitRoots, normRoot);
	pushUnique(gitRoots, deriveAltRoot(normProject));
	pushUnique(gitRoots, deriveAltRoot(normCanonical));

	const projectRoots: string[] = [];
	pushUnique(projectRoots, normProject);
	pushUnique(projectRoots, normCanonical);

	return { platform, gitRoots, projectRoots, prefixInRepo };
}

function toRepoKey(targetPath: string, context: RepoContext): string | null {
	const { platform, gitRoots, projectRoots, prefixInRepo } = context;
	const normTarget = normalizeAbsolute(targetPath, platform);
	if (normTarget) {
		for (const root of gitRoots) {
			const rel = relativeInside(root, normTarget, platform);
			if (rel && rel !== ".") return normalizeRepoPath(rel, platform);
		}
		for (const project of projectRoots) {
			const rel = relativeInside(project, normTarget, platform);
			if (rel && rel !== ".") {
				const joined = collapseRelative(`${prefixInRepo}${rel}`);
				if (joined) return comparable(joined, platform);
			}
		}
		return null;
	}
	const joined = collapseRelative(`${prefixInRepo}${targetPath}`);
	return joined ? comparable(joined, platform) : null;
}

/**
 * Repo-relative comparable keys of every file edited or written by omp in `entries`.
 * Resolves paths against the chat's project folder and matches both raw and canonical roots,
 * including case-insensitive Windows paths and relative `..` segments inside a monorepo.
 */
export function chatEditedRepoPaths(
	entries: readonly SessionEntry[],
	projectPath: string,
	gitRoot: string,
	home: string | null,
	platform?: string,
	canonicalProjectPath?: string | null,
): ReadonlySet<string> {
	if (entries.length === 0) return EMPTY_CHAT_PATHS;
	const edits = fileEdits(entries, { cwd: projectPath, home, platform });
	if (edits.size === 0) return EMPTY_CHAT_PATHS;

	const context = buildRepoContext(projectPath, gitRoot, platform, canonicalProjectPath);
	const keys = new Set<string>();
	for (const list of edits.values()) {
		for (const edit of list) {
			const key = toRepoKey(edit.path, context);
			if (key) keys.add(key);
		}
	}
	return keys;
}

/**
 * Resolve a requested file path (from context menu or pane jump) to its matching `GitFileDiff` row,
 * handling symlink aliases, Windows case differences, and renames (`origPath`).
 */
export function matchDiffFileForRequest(
	requestPath: string,
	files: readonly GitFileDiff[],
	projectPath: string,
	gitRoot: string,
	platform?: string,
	canonicalProjectPath?: string | null,
): GitFileDiff | null {
	if (files.length === 0) return null;
	const context = buildRepoContext(projectPath, gitRoot, platform, canonicalProjectPath);
	const key = toRepoKey(requestPath, context);
	if (!key) return null;
	const direct = files.find(file => normalizeRepoPath(file.path, platform) === key);
	if (direct) return direct;
	return files.find(file => file.origPath !== null && normalizeRepoPath(file.origPath, platform) === key) ?? null;
}

/** Filter uncommitted `GitFileDiff` rows to files touched by the focused chat (including rename targets/sources). */
export function filterDiffFilesForChat(
	files: readonly GitFileDiff[],
	editedKeys: ReadonlySet<string>,
	platform?: string,
): GitFileDiff[] {
	if (editedKeys.size === 0) return [];
	return files.filter(file => {
		if (editedKeys.has(normalizeRepoPath(file.path, platform))) return true;
		if (file.origPath && editedKeys.has(normalizeRepoPath(file.origPath, platform))) return true;
		return false;
	});
}

/** First 1-based line number in the working copy where `file` changed, for opening directly at the edit. */
export function firstDiffLine(file: GitFileDiff): number | undefined {
	for (const hunk of file.hunks) {
		for (const line of hunk.lines) {
			if (line.kind === "add" && typeof line.newLine === "number" && line.newLine >= 1) {
				return line.newLine;
			}
		}
		if (typeof hunk.newStart === "number" && hunk.newStart >= 1) {
			return hunk.newStart;
		}
	}
	return undefined;
}
