import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { access, constants, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";
import type { DirEntry } from "@shared/ipc";
import { userEnv } from "./env";
import { resolveExecutable } from "./services/executable";

const IGNORED_DIRS = new Set([".git", "node_modules", ".DS_Store", "dist", "out", ".next", ".turbo", "target", ".venv"]);
const MAX_WALK_FILES = 20_000;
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

/** Project-relative file list for the @-mention picker: git-tracked + untracked-not-ignored, else a bounded walk. */
export async function projectFiles(cwd: string): Promise<string[]> {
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
