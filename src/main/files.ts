import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { access, constants, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";
import { fuzzyFiles, rankPaletteFiles } from "@shared/fuzzyFiles";
import type { DirEntry, FileSearchOptions } from "@shared/ipc";
import { userEnv } from "./env";
import { resolveExecutable } from "./services/executable";

const IGNORED_DIRS = new Set([".git", "node_modules", ".DS_Store", "dist", "out", ".next", ".turbo", "target", ".venv"]);
const MAX_WALK_FILES = 20_000;
const PROJECT_FILES_CACHE_MS = 30_000;
const MAX_PROJECT_FILES_CACHE = 16;
const DEFAULT_FILE_SEARCH_LIMIT = 50;
const MAX_FILE_SEARCH_LIMIT = 100;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const READ_CHUNK_BYTES = 64 * 1024;

export interface BoundedContainedReadOptions {
	root: string;
	file: string;
	maxBytes: number;
	validateRelative: (parts: readonly string[]) => boolean;
	label: string;
}

function normalizeForCompare(path: string): string {
	const resolved = resolvePath(path);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isStrictAbsolutePath(file: string): boolean {
	if (process.platform === "win32") {
		// Require a drive-letter root (C:\ or C:/) or standard UNC share (\\server\share\...).
		// Reject drive-relative paths (\foo, C:foo) and device/extended namespaces (\\?\, \\.\).
		return /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/?\.][^\\/]*[\\/][^\\/]+)/i.test(file);
	}
	return isAbsolute(file);
}

function relativeWithin(base: string, target: string): string | null {
	const rel = relative(normalizeForCompare(base), normalizeForCompare(target));
	if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
	if (process.platform === "win32") {
		const cased = relative(resolvePath(base), resolvePath(target));
		if (cased && cased !== ".." && !cased.startsWith(`..${sep}`) && !isAbsolute(cased)) return cased;
	}
	return rel;
}

/**
 * Safely read a UTF-8 regular file strictly contained inside `root`, rejecting control characters,
 * traversal segments, symlinks/junctions anywhere beneath `root`, TOCTOU swaps, and files over `maxBytes`.
 */
export async function readBoundedContainedFile(options: BoundedContainedReadOptions): Promise<string> {
	const { root, file, maxBytes, validateRelative, label } = options;
	if (typeof file !== "string" || file.length === 0 || CONTROL_CHAR_RE.test(file)) {
		throw new Error(`Invalid ${label} path.`);
	}
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
		throw new Error(`Invalid size limit for ${label}.`);
	}
	if (!isStrictAbsolutePath(file)) {
		throw new Error(`Invalid ${label} path.`);
	}
	if (file.split(/[\\/]/).includes("..")) {
		throw new Error(`Invalid ${label} path.`);
	}

	const rawRoot = resolvePath(root);
	let realRoot: string;
	try {
		realRoot = await realpath(rawRoot);
	} catch {
		throw new Error(`The ${label} is outside the sessions folder.`);
	}

	const resolved = resolvePath(file);
	let matchedRoot = rawRoot;
	let rel = relativeWithin(rawRoot, resolved);
	if (rel === null) {
		matchedRoot = realRoot;
		rel = relativeWithin(realRoot, resolved);
	}
	if (rel === null) {
		let resolvedReal: string;
		try {
			resolvedReal = await realpath(resolved);
		} catch {
			throw new Error(`The ${label} is outside the sessions folder.`);
		}
		const realRel = relativeWithin(realRoot, resolvedReal);
		if (realRel !== null) {
			const realParts = realRel.split(sep).filter(Boolean);
			const candidateParts: string[] = [];
			let cursor = resolved;
			for (let i = 0; i < realParts.length; i++) {
				const parent = dirname(cursor);
				if (parent === cursor) break;
				candidateParts.unshift(basename(cursor));
				cursor = parent;
			}
			const segmentsMatch =
				candidateParts.length === realParts.length &&
				candidateParts.every((part, i) =>
					process.platform === "win32"
						? part.toLowerCase() === realParts[i]?.toLowerCase()
						: part === realParts[i],
				);
			if (segmentsMatch) {
				let candidateReal: string;
				try {
					candidateReal = await realpath(cursor);
				} catch {
					throw new Error(`The ${label} is outside the sessions folder.`);
				}
				if (normalizeForCompare(candidateReal) === normalizeForCompare(realRoot)) {
					matchedRoot = cursor;
					rel = candidateParts.join(sep);
				}
			}
		}
	}
	if (rel === null) {
		throw new Error(`The ${label} is outside the sessions folder.`);
	}

	const parts = rel.split(sep).filter(Boolean);
	if (parts.length === 0 || parts.some(part => part === "." || part === "..") || !validateRelative(parts)) {
		throw new Error(`Invalid ${label} path.`);
	}

	let current = matchedRoot;
	for (let i = 0; i < parts.length; i++) {
		const segment = parts[i];
		if (!segment) throw new Error(`Invalid ${label} path.`);
		current = join(current, segment);
		const info = await lstat(current);
		if (info.isSymbolicLink()) {
			throw new Error(`Symbolic links are not allowed for ${label}s.`);
		}
		if (i < parts.length - 1) {
			if (!info.isDirectory()) throw new Error(`Invalid ${label} path.`);
		} else if (!info.isFile()) {
			throw new Error(`The ${label} must be a regular file.`);
		}
	}

	const realFile = await realpath(resolved);
	const expectedReal = join(realRoot, ...parts);
	if (normalizeForCompare(realFile) !== normalizeForCompare(expectedReal)) {
		throw new Error(`The ${label} is outside the sessions folder.`);
	}

	const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	const handle = await open(realFile, openFlags);
	try {
		const [opened, currentStat, recheckedReal] = await Promise.all([
			handle.stat(),
			lstat(resolved),
			realpath(resolved),
		]);
		if (
			!opened.isFile() ||
			!currentStat.isFile() ||
			currentStat.isSymbolicLink() ||
			opened.dev !== currentStat.dev ||
			opened.ino !== currentStat.ino ||
			normalizeForCompare(recheckedReal) !== normalizeForCompare(realFile)
		) {
			throw new Error(`The ${label} changed while being opened.`);
		}
		if (opened.size > maxBytes) {
			throw new Error(`The ${label} exceeds the ${maxBytes}-byte limit.`);
		}

		const chunks: Buffer[] = [];
		let total = 0;
		for (;;) {
			const remaining = maxBytes - total + 1;
			const toRead = Math.min(READ_CHUNK_BYTES, remaining);
			const chunk = Buffer.allocUnsafe(toRead);
			const { bytesRead } = await handle.read(chunk, 0, toRead, total);
			if (bytesRead === 0) break;
			total += bytesRead;
			if (total > maxBytes) {
				throw new Error(`The ${label} exceeds the ${maxBytes}-byte limit.`);
			}
			chunks.push(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
		}
		return Buffer.concat(chunks, total).toString("utf8");
	} finally {
		await handle.close();
	}
}

export async function listDir(dir: string): Promise<DirEntry[]> {
	const entries = await readdir(dir, { withFileTypes: true });
	return entries
		.filter(entry => entry.name !== ".DS_Store")
		.map(entry => ({ name: entry.name, path: join(dir, entry.name), kind: entry.isDirectory() ? ("dir" as const) : ("file" as const) }))
		.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
}

export function readText(file: string): Promise<string> {
	return readFile(file, "utf8");
}

/** Write atomically (unpredictable temp file + O_EXCL + optional mode + rename) so editors and omp never see a half-written file. */
export async function writeText(file: string, content: string, options?: { mode?: number }): Promise<void> {
	await mkdir(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
	const mode = options?.mode;
	const handle = await open(tmp, "wx", mode ?? 0o666);
	let closed = false;
	try {
		await handle.writeFile(content, "utf8");
		if (mode !== undefined && process.platform !== "win32") await handle.chmod(mode);
		closed = true;
		await handle.close();
		await rename(tmp, file);
	} catch (error) {
		if (!closed) await handle.close().catch(() => {});
		await rm(tmp, { force: true }).catch(() => {});
		throw error;
	}
}

export function pathExists(path: string): Promise<boolean> {
	return access(path).then(
		() => true,
		() => false,
	);
}

/** A folder a chat can start in: a directory the app can list and enter. */
export async function usableDirectory(path: string): Promise<boolean> {
	try {
		if (!(await stat(path)).isDirectory()) return false;
		await access(path, constants.R_OK | constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

interface CachedProjectFiles {
	at: number;
	files: readonly string[];
}

const projectFilesCache = new Map<string, CachedProjectFiles>();
const projectFilesInFlight = new Map<string, { token: symbol; promise: Promise<readonly string[]> }>();
let projectFilesCacheGen = 0;

function setCachedProjectFiles(key: string, files: readonly string[]): void {
	projectFilesCache.delete(key);
	while (projectFilesCache.size >= MAX_PROJECT_FILES_CACHE) {
		const oldest = projectFilesCache.keys().next().value;
		if (oldest === undefined) break;
		projectFilesCache.delete(oldest);
	}
	projectFilesCache.set(key, { at: Date.now(), files });
}

/** Clear cached project file listings globally or for one directory. */
export function invalidateProjectFilesCache(cwd?: string): void {
	projectFilesCacheGen += 1;
	if (cwd === undefined) {
		projectFilesCache.clear();
		projectFilesInFlight.clear();
		return;
	}
	const key = resolvePath(cwd);
	projectFilesCache.delete(key);
	projectFilesInFlight.delete(key);
}

async function scanProjectFiles(cwd: string): Promise<readonly string[]> {
	const env = await userEnv();
	const executable = await resolveExecutable("git", env);
	const { promise, resolve } = Promise.withResolvers<string[] | null>();
	if (executable) execFile(
		executable,
		["ls-files", "--cached", "--others", "--exclude-standard"],
		{ cwd, env, maxBuffer: 64 * 1024 * 1024, timeout: 15_000, windowsHide: true },
		(error, stdout) => resolve(error ? null : stdout.split("\n").filter(Boolean)),
	);
	else resolve(null);
	const tracked = await promise;
	if (tracked) return tracked.slice(0, MAX_WALK_FILES * 5);
	const files: string[] = [];
	async function walk(dir: string): Promise<void> {
		if (files.length >= MAX_WALK_FILES) return;
		let entries: Dirent[];
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (files.length >= MAX_WALK_FILES) return;
			if (IGNORED_DIRS.has(entry.name)) continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) await walk(full);
			else files.push(relative(cwd, full));
		}
	}
	await walk(cwd);
	return files;
}

async function loadProjectFiles(cwd: string): Promise<readonly string[]> {
	const key = resolvePath(cwd);
	const cached = projectFilesCache.get(key);
	if (cached && Date.now() - cached.at <= PROJECT_FILES_CACHE_MS) {
		projectFilesCache.delete(key);
		projectFilesCache.set(key, cached);
		return cached.files;
	}
	const pending = projectFilesInFlight.get(key);
	if (pending) return pending.promise;
	const startGen = projectFilesCacheGen;
	const token = Symbol("scan");
	const request = scanProjectFiles(cwd)
		.then(files => {
			if (projectFilesInFlight.get(key)?.token === token && projectFilesCacheGen === startGen) {
				setCachedProjectFiles(key, files);
			}
			return files;
		})
		.finally(() => {
			if (projectFilesInFlight.get(key)?.token === token) {
				projectFilesInFlight.delete(key);
			}
		});
	projectFilesInFlight.set(key, { token, promise: request });
	return request;
}

function clampSearchLimit(limit: number | undefined): number {
	if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_FILE_SEARCH_LIMIT;
	return Math.min(Math.max(Math.trunc(limit), 1), MAX_FILE_SEARCH_LIMIT);
}

function filterProjectFiles(files: readonly string[], search: FileSearchOptions | string): string[] {
	const query = typeof search === "string" ? search : (search.query ?? "");
	const limit = typeof search === "string" ? DEFAULT_FILE_SEARCH_LIMIT : clampSearchLimit(search.limit);
	const mode = typeof search === "string" ? "mention" : (search.mode ?? "mention");
	if (mode === "palette") return rankPaletteFiles(files, query, limit);
	return fuzzyFiles(files, query, limit).map(match => match.path);
}

/**
 * Project-relative file list for pickers and search: git-tracked + untracked-not-ignored, else a
 * bounded walk. Parameterized searches reuse a 30s single-flight cache in main and return capped matches.
 */
export async function projectFiles(cwd: string, search?: FileSearchOptions | string): Promise<string[]> {
	if (search !== undefined) {
		const files = await loadProjectFiles(cwd);
		return filterProjectFiles(files, search);
	}
	const key = resolvePath(cwd);
	const startGen = projectFilesCacheGen;
	const files = await scanProjectFiles(cwd);
	if (projectFilesCacheGen === startGen) setCachedProjectFiles(key, files);
	return [...files];
}
