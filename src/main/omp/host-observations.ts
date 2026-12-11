import { closeSync, createReadStream, fstatSync, openSync, readSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import type { HostNotice, ProgramStatus } from "@shared/ipc";

const MAX_RECAP_CACHE_DBS = 32;
const MAX_RECAP_CACHE_SESSIONS = 256;

interface RecapDbCache {
	signature: string;
	bySession: Map<string, readonly HostNotice[]>;
}

const recapCache = new Map<string, RecapDbCache>();

/** Clear the shared recap cache across all history.db paths. */
export function clearSessionRecapsCache(): void {
	recapCache.clear();
}

function statSignature(path: string): { key: string; exists: boolean; failed: boolean } {
	try {
		const info = statSync(path);
		return { key: `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`, exists: true, failed: false };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { key: "missing", exists: false, failed: false };
		}
		return { key: "err", exists: false, failed: true };
	}
}

/**
 * Read a short fixed header slice plus live `fstatSync` size. On Windows NTFS, `statSync` metadata
 * on an open `history.db-wal` handle can lag behind writes; reading `fstatSync` size and the live
 * WAL/SHM headers observes committed WAL frames immediately.
 */
function readHeaderStamp(path: string, offset: number, length: number): { size: number; hex: string } | "missing" | null {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const size = fstatSync(fd).size;
		const buffer = Buffer.alloc(length);
		const bytesRead = readSync(fd, buffer, 0, length, offset);
		return { size, hex: buffer.subarray(0, bytesRead).toString("hex") };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
		return null;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close failure after read.
			}
		}
	}
}

/** Combined change signature for `history.db`, `history.db-wal`, and `history.db-shm`. */
function recapDbSignature(file: string): { kind: "missing" } | { kind: "bypass" } | { kind: "ready"; signature: string } {
	const dbStat = statSignature(file);
	if (dbStat.failed) return { kind: "bypass" };
	if (!dbStat.exists) return { kind: "missing" };

	const walPath = `${file}-wal`;
	const walStat = statSignature(walPath);
	if (walStat.failed) return { kind: "bypass" };

	// SQLite file change counter (bytes 24..27) and page count / header metadata (bytes 28..39).
	const dbHeader = readHeaderStamp(file, 24, 16);
	if (dbHeader === null || dbHeader === "missing") return { kind: "bypass" };
	const dbStamp = `${dbHeader.size}:${dbHeader.hex}`;

	if (walStat.exists) {
		const walHeader = readHeaderStamp(walPath, 0, 32);
		const shmHeader = readHeaderStamp(`${file}-shm`, 0, 48);
		if (walHeader === null || shmHeader === null) return { kind: "bypass" };
		const shmHasFrames = shmHeader !== "missing" && shmHeader.hex.length >= 40 && shmHeader.hex.slice(32, 40) !== "00000000";
		// Opening a WAL-mode DB read-only creates an empty 0-byte -wal file with zero frames; match the absent-WAL key.
		if ((walHeader === "missing" || walHeader.size === 0) && !shmHasFrames) {
			return { kind: "ready", signature: `${dbStat.key}|${dbStamp}|empty` };
		}
		const walStamp = walHeader === "missing" ? "missing" : `${walHeader.size}:${walHeader.hex}`;
		const shmStamp = shmHeader === "missing" ? "missing" : `${shmHeader.size}:${shmHeader.hex}`;
		return { kind: "ready", signature: `${dbStat.key}|${dbStamp}|${walStat.key}|${walStamp}|${shmStamp}` };
	}

	return { kind: "ready", signature: `${dbStat.key}|${dbStamp}|empty` };
}

function storeCachedRecaps(file: string, signature: string, sessionId: string, notices: readonly HostNotice[]): void {
	let entry = recapCache.get(file);
	if (!entry || entry.signature !== signature) {
		if (!entry && recapCache.size >= MAX_RECAP_CACHE_DBS) {
			const oldestDb = recapCache.keys().next().value;
			if (oldestDb !== undefined) recapCache.delete(oldestDb);
		}
		entry = { signature, bySession: new Map() };
		recapCache.set(file, entry);
	}
	if (entry.bySession.size >= MAX_RECAP_CACHE_SESSIONS && !entry.bySession.has(sessionId)) {
		const oldestSession = entry.bySession.keys().next().value;
		if (oldestSession !== undefined) entry.bySession.delete(oldestSession);
	}
	entry.bySession.set(sessionId, notices);
}

/** OSC 7501 replaces the root record. Ignore child records and foreign applications. */
export function parseProgramStatus(body: string): ProgramStatus | null | undefined {
	const fields = new Map<string, string>();
	for (const field of body.split(":")) {
		const at = field.indexOf("=");
		if (at <= 0) return undefined;
		const key = field.slice(0, at);
		if (fields.has(key)) return undefined;
		fields.set(key, field.slice(at + 1));
	}
	if (fields.has("id")) return undefined;
	const app = fields.get("app");
	if (app !== undefined && app !== "omp") return undefined;
	if (fields.get("state") === "clear") return null;
	if (app !== "omp") return undefined;
	const state = fields.get("state");
	if (state !== "idle" && state !== "working" && state !== "blocked" && state !== "done" && state !== "error") return undefined;
	const kind = fields.get("kind");
	if (state === "blocked" && kind !== "permission" && kind !== "question") return undefined;
	const encoded = fields.get("msg");
	let msg: string | undefined;
	if (encoded !== undefined) {
		if (encoded.length > 2732 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return undefined;
		const bytes = Buffer.from(encoded, "base64");
		try { msg = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return undefined; }
		if (bytes.length > 2048 || /[\x00-\x1f\x7f-\x9f]/.test(msg)) return undefined;
	}
	return { state, ...(state === "blocked" ? { kind: kind as "permission" | "question" } : {}), ...(msg ? { msg } : {}) };
}

/** A prior launch's exit marker must not hide a later crash in a resumed file. */
export async function crashedWithoutExit(file: string | null, spawnedAt: number): Promise<boolean> {
	if (!file) return false;
	const input = createReadStream(file, { encoding: "utf8" });
	const lines = createInterface({ input, crlfDelay: Infinity });
	let session = false;
	try {
		for await (const line of lines) {
			if (!line.trim()) continue;
			let entry: { type?: string; customType?: string; data?: { recordedAt?: string } };
			try { entry = JSON.parse(line); } catch { continue; }
			if (entry === null || typeof entry !== "object") continue;
			if (entry.type === "session") session = true;
			if (entry.type === "custom" && entry.customType === "session_exit" &&
				Date.parse(entry.data?.recordedAt ?? "") >= spawnedAt) return false;
		}
		return session;
	} catch { return false; }
	finally { lines.close(); input.destroy(); }
}

/**
 * The chat's latest recap. omp journals every idle recap outside JSONL; visual-omp shows only the newest one, so
 * older journal rows stay in the journal. Opens omp's store read-only, without migrations, gated on a shared
 * change signature covering both `history.db` and `history.db-wal`.
 */
export function readSessionRecaps(file: string, sessionId: string): HostNotice[] | null {
	const probe = recapDbSignature(file);
	if (probe.kind === "missing") {
		recapCache.delete(file);
		return null;
	}
	if (probe.kind === "ready") {
		const cached = recapCache.get(file);
		if (cached && cached.signature === probe.signature) {
			const hit = cached.bySession.get(sessionId);
			if (hit !== undefined) return hit.map(notice => ({ ...notice }));
		} else if (cached) {
			cached.signature = probe.signature;
			cached.bySession.clear();
		}
	}

	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(file, { readOnly: true, allowExtension: false });
		let notices: HostNotice[] = [];
		// Newest first, stopping at the first row that is non-blank by JavaScript's trim, without loading the journal.
		for (const row of db.prepare("SELECT id, recap, created_at FROM session_recaps WHERE session_id = ? ORDER BY id DESC").iterate(sessionId)) {
			if (typeof row.id !== "number" || typeof row.recap !== "string" || !row.recap.trim() || typeof row.created_at !== "number") continue;
			notices = [{ id: `recap:${sessionId}:${row.id}`, kind: "recap" as const, text: row.recap, timestamp: row.created_at * 1000 }];
			break;
		}
		if (probe.kind === "ready") {
			storeCachedRecaps(file, probe.signature, sessionId, notices);
		}
		return notices.map(notice => ({ ...notice }));
	} catch { return null; }
	finally { db?.close(); }
}

/** Only omp's startup model substitutions, never arbitrary transcript or editor text. */
export function startupModelWarning(line: string): string | null {
	const text = line.trim().replace(/^(?:[!⚠▲]\s*|Warning:\s*)/, "");
	return /^(?:Default model .+ (?:is unavailable|not found)|Could not restore model .+|(?:Dictation|dictation|STT|stt) model .+ (?:unavailable|not found)|Configured (?:default|dictation) model .+)/.test(text) ? text : null;
}

/** Text components wrap at word boundaries, independently of terminal auto-wrap. */
export function startupModelWarnings(lines: readonly string[]): string[] {
	const warnings: string[] = [];
	for (let index = 0; index < lines.length; index++) {
		const start = lines[index] ?? "";
		if (!/^\s*Warning:\s*(?:Default model|Could not restore model|Dictation model)\b/.test(start)) continue;
		let text = start.trim();
		while (index + 1 < lines.length) {
			const next = lines[index + 1] ?? "";
			if (!/^\s+\S/.test(next) || /^\s*(?:Warning:|[╭╰│π])/.test(next)) break;
			text += ` ${next.trim()}`;
			index++;
		}
		const warning = startupModelWarning(text);
		if (warning) warnings.push(warning.slice(0, 1200));
	}
	return warnings;
}

/** Read only the two worktree confirmations, preserving omp's risk description. */
export function worktreeConfirmation(lines: readonly string[]): { title: string; detail: string; selectedYes: boolean } | null {
	const top = lines.findLastIndex(line => /^\s*╭─ (?:Create a worktree for this session\?|Remove worktree\?) ─*╮\s*$/.test(line));
	if (top < 0) return null;
	const title = /╭─ (.+?) ─*╮/.exec(lines[top]!)?.[1];
	const bottom = lines.findIndex((line, index) => index > top && /^\s*╰─+╯\s*$/.test(line));
	if (!title || bottom < 0) return null;
	const body = lines.slice(top + 1, bottom).map(line => /^\s*│ ?(.*?) ?│\s*$/.exec(line)?.[1]?.trim() ?? "");
	const yes = body.findIndex(line => /^(?:❯ )?Yes$/.test(line));
	const no = body.findIndex(line => /^(?:❯ )?No$/.test(line));
	if (yes < 0 || no < 0 || !body.some(line => /navigate.*select.*cancel/.test(line))) return null;
	return { title, detail: body.slice(0, yes).filter(Boolean).join("\n"), selectedYes: body[yes] === "❯ Yes" };
}
