import { z } from "zod";
import { type FSWatcher, watch } from "node:fs";
import { type FileHandle, lstat, open, readdir, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { ProjectSummary, SessionsSnapshot, SessionSummary } from "@shared/ipc";
import { userEnv } from "../env";
import { readBoundedContainedFile } from "../files";
import { broadcast } from "../ipc";
import { getPrefs } from "../prefs";
import { agentDir, sessionsDir } from "./paths";
import { invalidatePinnedSessionIdsCache, loadPinnedSessionIds, migrateSessionPins } from "./session-pins";
import { APPEND_LIMIT, newestPrompt, type PromptScan, scanAppendedTail } from "./session-prompts";

/** Bytes read from the head of each session file: title slot, header and the first user message. */
const HEAD_BYTES = 64 * 1024;
/** Initial bytes read from offset 0 on append to observe omp's in-place byte-0 title slot. */
const TITLE_SLOT_BYTES = 512;
const TITLE_SLOT_MAX_BYTES = 4096;
const PREVIEW_SCAN_BYTES = 4 * 1024 * 1024;
const PREVIEW_SCAN_LINES = 4096;
const PREVIEW_LINE_BYTES = 1024 * 1024;
const ENTRY_SCAN_CHUNK = 64 * 1024;
/** Bounded filesystem concurrency for bucket and session file walks. */
const FS_CONCURRENCY = 12;
/** Cap on tracked entry IDs per continuation file to bound memory on extreme sessions. */
const MAX_TRACKED_ENTRY_IDS = 50_000;
const NEWLINE = 0x0a;
const CR = 0x0d;
const TITLE_PREFIX = Buffer.from('{"type":"title"');
const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Maximum session transcript size served over IPC (64 MiB). */
export const MAX_SESSION_READ_BYTES = 64 * 1024 * 1024;
/** Maximum session plan Markdown size served over IPC (2 MiB). */
export const MAX_PLAN_READ_BYTES = 2 * 1024 * 1024;

interface ActivityState {
	last: { id?: string; time: number };
	/** Byte offset just past the last complete newline-terminated line scanned. */
	end: number;
	ids?: Set<string>;
	idsComplete: boolean;
}

interface CacheEntry {
	mtimeMs: number;
	size: number;
	ino: number;
	/** Where the last read for the newest message you sent ended, so a change reads only what omp appended. */
	prompt: PromptScan;
	summary: SessionSummary | null;
	/** Fallback title from the session header when the byte-0 title slot is absent or empty. */
	headerTitle: string | null;
	previewScannedBytes: number;
	previewScannedLines: number;
	activity?: Promise<ActivityState>;
	contains?: Map<string, Promise<boolean>>;
}

const cache = new Map<string, CacheEntry>();

const TitleSlot = z.object({ type: z.literal("title"), title: z.string().optional() });
const Header = z.object({
	type: z.literal("session"),
	id: z.string(),
	cwd: z.string(),
	timestamp: z.string().optional(),
	title: z.string().optional(),
	parentSession: z.string().optional(),
	continuationOf: z.string().optional(),
	origin: z.unknown().optional(),
});
const UserMessage = z.object({
	type: z.literal("message"),
	message: z.object({
		role: z.literal("user"),
		content: z.union([z.string(), z.array(z.object({ type: z.string(), text: z.string().optional() }))]),
	}),
});

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	if (items.length === 0) return results;
	const workers = Math.min(Math.max(1, limit), items.length);
	let nextIndex = 0;
	await Promise.all(
		Array.from({ length: workers }, async () => {
			while (nextIndex < items.length) {
				const current = nextIndex++;
				results[current] = await fn(items[current]!, current);
			}
		}),
	);
	return results;
}

function textOf(content: z.infer<typeof UserMessage>["message"]["content"]): string | null {
	if (typeof content === "string") return content;
	return content.find(part => part.type === "text")?.text ?? null;
}

function stripCr(line: Buffer): Buffer {
	return line.length > 0 && line[line.length - 1] === CR ? line.subarray(0, line.length - 1) : line;
}

function parsePreviewLine(line: string): string | null {
	if (!line.trim()) return null;
	let entry: unknown;
	try {
		entry = JSON.parse(line);
	} catch {
		return null;
	}
	const user = UserMessage.safeParse(entry);
	if (!user.success) return null;
	return textOf(user.data.message.content)?.trim().slice(0, 240) || null;
}

function extractActivity(entry: Record<string, unknown>): { id?: string; time: number } | null {
	const type = String(entry.type);
	if (type !== "message" && type !== "custom_message" && type !== "branch_summary" && type !== "reset_boundary") return null;
	const message = entry.message as { customType?: unknown } | undefined;
	if ((entry.type === "custom_message" ? entry.customType : message?.customType) === "eval-state-context") return null;
	const time = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
	if (!Number.isFinite(time)) return null;
	return { time, id: typeof entry.id === "string" ? entry.id : undefined };
}

/** Read omp's byte-0 title slot (~512 B) from an already-open file handle. Returns undefined if byte 0 is not a title slot. */
async function readTitleSlotFromHandle(handle: FileHandle, size: number): Promise<string | null | undefined> {
	if (size === 0) return undefined;
	const initialLen = Math.min(TITLE_SLOT_BYTES, size);
	const initialBuf = Buffer.alloc(initialLen);
	const { bytesRead } = await handle.read(initialBuf, 0, initialLen, 0);
	let chunk = initialBuf.subarray(0, bytesRead);
	let newline = chunk.indexOf(NEWLINE);
	if (newline === -1 && size > initialLen && chunk.length >= TITLE_PREFIX.length && chunk.subarray(0, TITLE_PREFIX.length).equals(TITLE_PREFIX)) {
		const extendedLen = Math.min(TITLE_SLOT_MAX_BYTES, size);
		const extendedBuf = Buffer.alloc(extendedLen);
		const extendedRead = await handle.read(extendedBuf, 0, extendedLen, 0);
		chunk = extendedBuf.subarray(0, extendedRead.bytesRead);
		newline = chunk.indexOf(NEWLINE);
	}
	if (newline === -1) return undefined;
	const line = stripCr(chunk.subarray(0, newline)).toString("utf8");
	if (!line.trim()) return undefined;
	let entry: unknown;
	try {
		entry = JSON.parse(line);
	} catch {
		return undefined;
	}
	const slot = TitleSlot.safeParse(entry);
	if (!slot.success) return undefined;
	return slot.data.title || null;
}

/** Recover a late first prompt using the caller's open handle without exceeding byte or line budgets. */
async function scanPreviewFromHandle(
	handle: FileHandle,
	size: number,
): Promise<{ preview: string | null; scannedBytes: number; scannedLines: number }> {
	const limit = Math.min(size, PREVIEW_SCAN_BYTES);
	const chunkBuf = Buffer.alloc(Math.min(HEAD_BYTES, Math.max(1, limit)));
	let offset = 0;
	let scannedLines = 0;
	let carryParts: Buffer[] = [];
	let carryBytes = 0;
	let oversized = false;

	const finishLine = (tail: Buffer): string | null => {
		const totalBytes = carryBytes + tail.length;
		const wasOversized = oversized || totalBytes > PREVIEW_LINE_BYTES;
		let combined: Buffer | null = null;
		if (!wasOversized) {
			combined = carryParts.length === 0 ? tail : Buffer.concat([...carryParts, tail], totalBytes);
		}
		carryParts = [];
		carryBytes = 0;
		oversized = false;
		if (++scannedLines > PREVIEW_SCAN_LINES) return null;
		if (wasOversized || !combined) return null;
		return parsePreviewLine(stripCr(combined).toString("utf8"));
	};

	while (offset < limit && scannedLines < PREVIEW_SCAN_LINES) {
		const toRead = Math.min(chunkBuf.length, limit - offset);
		const { bytesRead } = await handle.read(chunkBuf, 0, toRead, offset);
		if (bytesRead <= 0) break;
		const slice = chunkBuf.subarray(0, bytesRead);
		offset += bytesRead;
		let start = 0;
		while (start < slice.length) {
			const nl = slice.indexOf(NEWLINE, start);
			if (nl === -1) {
				const rem = slice.subarray(start);
				if (!oversized) {
					carryBytes += rem.length;
					if (carryBytes > PREVIEW_LINE_BYTES) {
						oversized = true;
						carryParts = [];
					} else {
						carryParts.push(Buffer.from(rem));
					}
				}
				break;
			}
			const preview = finishLine(slice.subarray(start, nl));
			if (preview) return { preview, scannedBytes: offset, scannedLines };
			if (scannedLines >= PREVIEW_SCAN_LINES) return { preview: null, scannedBytes: offset, scannedLines };
			start = nl + 1;
		}
	}

	if (offset === size && (carryBytes > 0 || oversized) && scannedLines < PREVIEW_SCAN_LINES) {
		const preview = finishLine(Buffer.alloc(0));
		if (preview) return { preview, scannedBytes: offset, scannedLines };
	}

	return { preview: null, scannedBytes: offset, scannedLines };
}

interface SummarizeResult {
	summary: SessionSummary | null;
	headerTitle: string | null;
	previewScannedBytes: number;
	previewScannedLines: number;
}

async function summarizeFromHandle(handle: FileHandle, file: string, mtimeMs: number, size: number): Promise<SummarizeResult> {
	const readSize = Math.min(HEAD_BYTES, size);
	let head = "";
	let bytesRead = 0;
	if (readSize > 0) {
		const buffer = Buffer.alloc(readSize);
		const read = await handle.read(buffer, 0, readSize, 0);
		bytesRead = read.bytesRead;
		head = buffer.subarray(0, bytesRead).toString("utf8");
	}
	let title: string | null = null;
	let header: z.infer<typeof Header> | null = null;
	let preview: string | null = null;
	const lines = head.split("\n");
	// The last line may be cut mid-JSON by the head window; parse only complete lines.
	const completeLines = lines.slice(0, -1);
	for (const line of completeLines) {
		if (!line.trim()) continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		const slot = TitleSlot.safeParse(entry);
		if (slot.success) {
			title = slot.data.title || title;
			continue;
		}
		const parsedHeader = Header.safeParse(entry);
		if (parsedHeader.success) {
			header = parsedHeader.data;
			continue;
		}
		const user = UserMessage.safeParse(entry);
		if (user.success) {
			preview = textOf(user.data.message.content)?.trim().slice(0, 240) || null;
			if (preview) break;
		}
	}
	if (!header) {
		return { summary: null, headerTitle: null, previewScannedBytes: bytesRead, previewScannedLines: completeLines.length };
	}
	// omp 19.1 tags Chrome side-panel sessions with `origin: "chrome"` and excludes them from recent lists.
	if (header.origin === "chrome") {
		return { summary: null, headerTitle: null, previewScannedBytes: bytesRead, previewScannedLines: completeLines.length };
	}
	let previewScannedBytes = bytesRead;
	let previewScannedLines = completeLines.length;
	if (!preview && bytesRead >= HEAD_BYTES) {
		const recovered = await scanPreviewFromHandle(handle, size);
		preview = recovered.preview;
		previewScannedBytes = recovered.scannedBytes;
		previewScannedLines = recovered.scannedLines;
	}
	const headerTitle = header.title ?? null;
	const createdAt = header.timestamp ? Date.parse(header.timestamp) : mtimeMs;
	return {
		summary: {
			id: header.id,
			file,
			cwd: header.cwd,
			title: title ?? headerTitle,
			createdAt,
			updatedAt: mtimeMs,
			// `allSessions` replaces this with the conversation's newest message you sent.
			lastPromptAt: createdAt,
			parentSession: header.parentSession ?? null,
			continuationOf: header.continuationOf ?? null,
			preview,
			archived: false,
		},
		headerTitle,
		previewScannedBytes,
		previewScannedLines,
	};
}

interface AppendedParseResult {
	preview: string | null;
	previewScannedBytes: number;
	previewScannedLines: number;
	lastActivity: { id?: string; time: number } | null;
	entryIds: Set<string>;
}

function parseAppendedLines(
	complete: Buffer,
	startOffset: number,
	needPreview: boolean,
	prevScannedBytes: number,
	prevScannedLines: number,
	needEntries: boolean,
): AppendedParseResult {
	let preview: string | null = null;
	let previewScannedBytes = prevScannedBytes;
	let previewScannedLines = prevScannedLines;
	let lastActivity: { id?: string; time: number } | null = null;
	const entryIds = new Set<string>();

	if (complete.length === 0 || (!needPreview && !needEntries)) {
		return { preview, previewScannedBytes, previewScannedLines, lastActivity, entryIds };
	}

	let cursor = 0;
	while (cursor < complete.length) {
		const nl = complete.indexOf(NEWLINE, cursor);
		if (nl === -1) break;
		const lineStartOffset = startOffset + cursor;
		const lineBuf = stripCr(complete.subarray(cursor, nl));
		const lineEndOffset = startOffset + nl + 1;
		cursor = nl + 1;

		const canCheckPreview =
			needPreview &&
			preview === null &&
			previewScannedLines < PREVIEW_SCAN_LINES &&
			lineStartOffset < PREVIEW_SCAN_BYTES;

		if (canCheckPreview) {
			previewScannedLines++;
			previewScannedBytes = Math.min(PREVIEW_SCAN_BYTES, lineEndOffset);
		}

		const withinPreviewLineCap = lineBuf.length <= PREVIEW_LINE_BYTES;
		if (!needEntries && !(canCheckPreview && withinPreviewLineCap)) continue;
		if (lineBuf.length === 0) continue;

		let raw: unknown;
		try {
			raw = JSON.parse(lineBuf.toString("utf8"));
		} catch {
			continue;
		}
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as Record<string, unknown>;

		if (canCheckPreview && withinPreviewLineCap && preview === null) {
			const user = UserMessage.safeParse(entry);
			if (user.success) {
				preview = textOf(user.data.message.content)?.trim().slice(0, 240) || null;
			}
		}
		if (needEntries) {
			const act = extractActivity(entry);
			if (act) lastActivity = act;
			if (entry.type !== "session" && typeof entry.id === "string") {
				entryIds.add(entry.id);
			}
		}
	}

	return { preview, previewScannedBytes, previewScannedLines, lastActivity, entryIds };
}

/** Scan a file's entries using chunked reads on a single FileHandle up to `completeEnd` (plus optional trailing line). */
async function scanActivityState(
	file: string,
	createdAt: number,
	completeEnd: number,
	fileSize: number,
	collectIds: boolean,
): Promise<ActivityState> {
	let last: { id?: string; time: number } = { time: createdAt };
	const ids = collectIds ? new Set<string>() : undefined;
	let idsComplete = collectIds;
	let handle: FileHandle | undefined;
	try {
		handle = await open(file, "r");
		const buf = Buffer.alloc(ENTRY_SCAN_CHUNK);
		let offset = 0;
		let carry: Buffer = Buffer.alloc(0);

		const processLine = (lineBuf: Buffer) => {
			const trimmed = stripCr(lineBuf);
			if (trimmed.length === 0) return;
			let raw: unknown;
			try {
				raw = JSON.parse(trimmed.toString("utf8"));
			} catch {
				return;
			}
			if (!raw || typeof raw !== "object") return;
			const entry = raw as Record<string, unknown>;
			const act = extractActivity(entry);
			if (act) last = act;
			if (ids && idsComplete && entry.type !== "session" && typeof entry.id === "string") {
				if (ids.size >= MAX_TRACKED_ENTRY_IDS) idsComplete = false;
				else ids.add(entry.id);
			}
		};

		while (offset < fileSize) {
			const toRead = Math.min(buf.length, fileSize - offset);
			const { bytesRead } = await handle.read(buf, 0, toRead, offset);
			if (bytesRead <= 0) break;
			offset += bytesRead;
			const chunk = carry.length > 0 ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
			let start = 0;
			for (;;) {
				const nl = chunk.indexOf(NEWLINE, start);
				if (nl === -1) {
					carry = Buffer.from(chunk.subarray(start));
					break;
				}
				processLine(chunk.subarray(start, nl));
				start = nl + 1;
			}
		}
		if (carry.length > 0) processLine(carry);
		return { last, end: completeEnd, ids, idsComplete };
	} catch {
		return { last: { time: Number.NEGATIVE_INFINITY }, end: -1, ids: undefined, idsComplete: false };
	} finally {
		await handle?.close();
	}
}

async function scanContainsEntry(file: string, targetId: string): Promise<boolean> {
	let handle: FileHandle | undefined;
	try {
		handle = await open(file, "r");
		const buf = Buffer.alloc(ENTRY_SCAN_CHUNK);
		let offset = 0;
		let carry: Buffer = Buffer.alloc(0);
		const checkLine = (lineBuf: Buffer): boolean => {
			const trimmed = stripCr(lineBuf);
			if (trimmed.length === 0) return false;
			let raw: unknown;
			try {
				raw = JSON.parse(trimmed.toString("utf8"));
			} catch {
				return false;
			}
			if (!raw || typeof raw !== "object") return false;
			const entry = raw as Record<string, unknown>;
			return entry.type !== "session" && entry.id === targetId;
		};
		for (;;) {
			const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
			if (bytesRead <= 0) break;
			offset += bytesRead;
			const chunk = carry.length > 0 ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
			let start = 0;
			for (;;) {
				const nl = chunk.indexOf(NEWLINE, start);
				if (nl === -1) {
					carry = Buffer.from(chunk.subarray(start));
					break;
				}
				if (checkLine(chunk.subarray(start, nl))) return true;
				start = nl + 1;
			}
		}
		return carry.length > 0 ? checkLine(carry) : false;
	} catch {
		return false;
	} finally {
		await handle?.close();
	}
}

async function refreshCachedFile(file: string): Promise<void> {
	try {
		const { mtimeMs, size, ino } = await stat(file);
		const hit = cache.get(file);
		if (hit && hit.mtimeMs === mtimeMs && hit.size === size && hit.ino === ino) return;

		const handle = await open(file, "r");
		try {
			// Pure append (plus optional in-place byte-0 title update) preserves activity/contains without full reparses.
			if (hit && hit.summary !== null && ino === hit.ino && size > hit.prompt.end && size - hit.prompt.end <= APPEND_LIMIT) {
				const from = hit.prompt.end - hit.prompt.tail.length;
				const buffer = Buffer.alloc(size - from);
				const { bytesRead } = await handle.read(buffer, 0, buffer.length, from);
				const tailResult = scanAppendedTail(buffer.subarray(0, bytesRead), hit.prompt);
				if (tailResult.matched) {
					const slotTitle = await readTitleSlotFromHandle(handle, size);
					const nextTitle = slotTitle !== undefined ? (slotTitle ?? hit.headerTitle) : hit.summary.title;
					const needPreview = hit.summary.preview === null;
					const needEntries = hit.activity !== undefined || (hit.contains !== undefined && hit.contains.size > 0);
					const parsed = parseAppendedLines(
						tailResult.complete,
						hit.prompt.end,
						needPreview,
						hit.previewScannedBytes,
						hit.previewScannedLines,
						needEntries,
					);
					const nextSummary: SessionSummary = {
						...hit.summary,
						title: nextTitle,
						updatedAt: mtimeMs,
						preview: hit.summary.preview ?? parsed.preview,
					};
					let nextActivity = hit.activity;
					if (nextActivity && tailResult.complete.length > 0) {
						const prevEnd = hit.prompt.end;
						const nextEnd = tailResult.scan.end;
						const deltaActivity = parsed.lastActivity;
						const deltaIds = parsed.entryIds;
						const prevActivity = nextActivity;
						nextActivity = prevActivity.then(state => {
							if (state.end !== prevEnd) {
								return scanActivityState(file, nextSummary.createdAt, nextEnd, size, nextSummary.continuationOf !== null);
							}
							let nextIds = state.ids;
							let idsComplete = state.idsComplete;
							if (nextIds && idsComplete && deltaIds.size > 0) {
								nextIds = new Set(nextIds);
								for (const id of deltaIds) {
									if (nextIds.size >= MAX_TRACKED_ENTRY_IDS) {
										idsComplete = false;
										break;
									}
									nextIds.add(id);
								}
							}
							return {
								last: deltaActivity ?? state.last,
								end: nextEnd,
								ids: nextIds,
								idsComplete,
							};
						});
					}
					const nextContains = hit.contains ? new Map(hit.contains) : undefined;
					if (nextContains && parsed.entryIds.size > 0) {
						for (const id of parsed.entryIds) {
							if (nextContains.has(id)) nextContains.set(id, Promise.resolve(true));
						}
					}
					cache.set(file, {
						mtimeMs,
						size,
						ino,
						prompt: tailResult.scan,
						summary: nextSummary,
						headerTitle: hit.headerTitle,
						previewScannedBytes: parsed.previewScannedBytes,
						previewScannedLines: parsed.previewScannedLines,
						activity: nextActivity,
						contains: nextContains,
					});
					return;
				}
			}

			// Cold file, truncation, rewrite, inode replacement, or huge jump: full rescan on the same handle.
			const scannedPrompt = await newestPrompt(file, size, ino, handle);
			const prompt = hit ? { ...scannedPrompt, at: scannedPrompt.at ?? hit.prompt.at } : scannedPrompt;
			const summarized = await summarizeFromHandle(handle, file, mtimeMs, size);
			cache.set(file, {
				mtimeMs,
				size,
				ino,
				prompt,
				summary: summarized.summary,
				headerTitle: summarized.headerTitle,
				previewScannedBytes: summarized.previewScannedBytes,
				previewScannedLines: summarized.previewScannedLines,
			});
		} finally {
			await handle.close();
		}
	} catch {
		cache.delete(file);
	}
}

let sessionsDirtyGen = 0;
let sessionsWatcherActive = false;
let watchingRoot: string | null = null;
let watchingAgent: string | null = null;
let activePhysical: { root: string; gen: number; promise: Promise<SessionSummary[]> } | null = null;
let cleanPhysical: { root: string; gen: number; sessions: SessionSummary[] } | null = null;
let inFlightAll: { key: string; gen: number; promise: Promise<SessionSummary[]> } | null = null;
let cleanAll: { key: string; gen: number; sessions: SessionSummary[] } | null = null;

function canCacheAll(root: string, env: Record<string, string | undefined>): boolean {
	return sessionsWatcherActive && watchingRoot === root && pinsWatcher !== null && watchingAgent === agentDir(env);
}

/** Mark cached session snapshots dirty after an explicit mutation or filesystem change. */
export function markSessionsDirty(): void {
	sessionsDirtyGen++;
	cleanPhysical = null;
	cleanAll = null;
}

async function scanPhysicalSessions(root: string, expectedGen: number): Promise<SessionSummary[]> {
	let buckets: string[];
	try {
		buckets = await readdir(root);
	} catch {
		cache.clear();
		return [];
	}

	const bucketFiles = await mapLimit(buckets, FS_CONCURRENCY, async bucket => {
		try {
			// omp skips symlinked project buckets so aliases do not list the same sessions twice.
			const directory = join(root, bucket);
			if ((await lstat(directory)).isSymbolicLink()) return [] as string[];
			const names = await readdir(directory);
			return names.filter(name => name.endsWith(".jsonl")).map(name => join(directory, name));
		} catch {
			return [] as string[];
		}
	});

	const files = bucketFiles.flat();
	const seen = new Set(files);
	await mapLimit(files, FS_CONCURRENCY, refreshCachedFile);

	for (const file of cache.keys()) if (!seen.has(file)) cache.delete(file);
	const sessions: SessionSummary[] = [];
	for (const file of seen) {
		const summary = cache.get(file)?.summary;
		if (summary) sessions.push(summary);
	}

	if (sessionsWatcherActive && watchingRoot === root && sessionsDirtyGen === expectedGen) {
		cleanPhysical = { root, gen: expectedGen, sessions };
	}
	return sessions;
}

/** Every physical session, including copies superseded by a continuation. */
async function physicalSessions(): Promise<SessionSummary[]> {
	const env = await userEnv();
	const root = sessionsDir(env);
	if (watchDesired && !sessionsWatcherActive) {
		await tryPromoteWatcher(root, agentDir(env), watchGen, true);
	}
	for (;;) {
		if (sessionsWatcherActive && watchingRoot === root && cleanPhysical && cleanPhysical.root === root && cleanPhysical.gen === sessionsDirtyGen) {
			await new Promise<void>(resolveImmediate => setImmediate(resolveImmediate));
			if (sessionsWatcherActive && watchingRoot === root && cleanPhysical && cleanPhysical.root === root && cleanPhysical.gen === sessionsDirtyGen) {
				return cleanPhysical.sessions;
			}
		}
		const gen = sessionsDirtyGen;
		if (activePhysical) {
			if (activePhysical.root === root && activePhysical.gen === gen) {
				return activePhysical.promise;
			}
			// Serialize physical scans so at most one walk mutates `cache` and holds open FDs at a time.
			await activePhysical.promise.catch(() => {});
			continue;
		}
		const current = {
			root,
			gen,
			promise: scanPhysicalSessions(root, gen).finally(() => {
				if (activePhysical === current) activePhysical = null;
			}),
		};
		activePhysical = current;
		return current.promise;
	}
}

/** omp compares conversation activity, excluding exit records and idle eval-state snapshots. */
function activityState(session: SessionSummary): Promise<ActivityState> {
	const hit = cache.get(session.file);
	if (hit?.activity) return hit.activity;
	const reading = scanActivityState(
		session.file,
		session.createdAt,
		hit?.prompt.end ?? 0,
		hit?.size ?? 0,
		session.continuationOf !== null,
	);
	if (hit) hit.activity = reading;
	return reading;
}

function activity(session: SessionSummary): Promise<{ id?: string; time: number }> {
	return activityState(session).then(state => state.last);
}

function holdsEntry(session: SessionSummary, id: string): Promise<boolean> {
	const hit = cache.get(session.file);
	const cached = hit?.contains?.get(id);
	if (cached) return cached;
	const reading = (async () => {
		if (session.continuationOf !== null) {
			const state = await activityState(session);
			if (state.ids && state.idsComplete) return state.ids.has(id);
		}
		return scanContainsEntry(session.file, id);
	})();
	if (hit) (hit.contains ??= new Map()).set(id, reading);
	return reading;
}

/**
 * A continuation supersedes its predecessor only while it contains the predecessor's newest turn.
 * A predecessor that kept writing is a separate conversation, matching omp's resume rule.
 */
async function continuationTargets(sessions: SessionSummary[]): Promise<Map<string, SessionSummary>> {
	const byId = new Map(sessions.map(session => [`${dirname(session.file)}\0${session.id}`, session]));
	const children = new Map<string, SessionSummary[]>();
	await mapLimit(sessions, FS_CONCURRENCY, async session => {
		const parent = session.continuationOf ? byId.get(`${dirname(session.file)}\0${session.continuationOf}`) : undefined;
		if (!parent || parent.file === session.file) return;
		const latest = await activity(parent);
		if (latest.id && !(await holdsEntry(session, latest.id))) return;
		const list = children.get(parent.file) ?? [];
		list.push(session);
		children.set(parent.file, list);
	});
	const targets = new Map<string, SessionSummary>();
	const resolveTarget = async (session: SessionSummary, seen: Set<string>): Promise<SessionSummary> => {
		if (seen.has(session.file)) return session;
		const cached = targets.get(session.file);
		if (cached) return cached;
		const path = new Set(seen).add(session.file);
		let newest = session;
		let newestTime = (await activity(session)).time;
		for (const child of children.get(session.file) ?? []) {
			if (path.has(child.file)) continue;
			const candidate = await resolveTarget(child, path);
			const time = (await activity(candidate)).time;
			if (time >= newestTime) { newest = candidate; newestTime = time; }
		}
		targets.set(session.file, newest);
		return newest;
	};
	for (const session of sessions) {
		if (children.has(session.file)) await resolveTarget(session, new Set());
		else targets.set(session.file, session);
	}
	return targets;
}

async function computeAllSessions(root: string, env: Record<string, string | undefined>, key: string, expectedGen: number): Promise<SessionSummary[]> {
	const physical = await physicalSessions();
	const targets = await continuationTargets(physical);
	const archived = new Set(getPrefs().archivedSessions);
	const previousByFile = new Map<string, SessionSummary[]>();
	for (const copy of physical) {
		const target = targets.get(copy.file);
		if (!target || target.file === copy.file) continue;
		const previous = previousByFile.get(target.file) ?? [];
		previous.push(copy);
		previousByFile.set(target.file, previous);
	}
	const conversations = physical.filter(session => targets.get(session.file)?.file === session.file).map(session => {
		const previous = previousByFile.get(session.file) ?? [];
		const copies = [session, ...previous];
		// A continuation copies earlier messages with their own times, and its file is created later: the newest message
		// you sent decides, and the conversation's first creation stands in only when no copy has one.
		const prompts = copies.flatMap(copy => cache.get(copy.file)?.prompt.at ?? []);
		return {
			...session,
			lastPromptAt: prompts.length > 0 ? Math.max(...prompts) : Math.min(...copies.map(copy => copy.createdAt)),
			previousSessionFiles: previous.map(copy => copy.file),
			previousSessionIds: previous.map(copy => copy.id),
			archived: archived.has(session.id) || previous.some(copy => archived.has(copy.id)),
		};
	}).sort((a, b) => b.lastPromptAt - a.lastPromptAt);
	await migrateSessionPins(conversations).catch(error => console.warn("Could not migrate saved chat pins", error));
	const pinned = await loadPinnedSessionIds();
	const result = conversations.map(session => ({
		...session,
		pinned: pinned.has(session.id) || session.previousSessionIds.some(id => pinned.has(id)),
	}));
	if (canCacheAll(root, env) && sessionsDirtyGen === expectedGen) {
		cleanAll = { key, gen: expectedGen, sessions: result };
	}
	return result;
}

/** Saved conversations, most recently messaged first, with superseded copies folded into their latest file. */
export async function allSessions(): Promise<SessionSummary[]> {
	const env = await userEnv();
	const root = sessionsDir(env);
	const prefs = getPrefs();
	const key = `${root}\0${prefs.archivedSessions.join("\x1f")}\0${prefs.pinnedSessions?.join("\x1f") ?? ""}`;
	if (canCacheAll(root, env) && cleanAll && cleanAll.key === key && cleanAll.gen === sessionsDirtyGen) {
		await new Promise<void>(resolveImmediate => setImmediate(resolveImmediate));
		if (canCacheAll(root, env) && cleanAll && cleanAll.key === key && cleanAll.gen === sessionsDirtyGen) {
			return cleanAll.sessions;
		}
	}
	const gen = sessionsDirtyGen;
	if (inFlightAll && inFlightAll.key === key && inFlightAll.gen === gen) {
		return inFlightAll.promise;
	}
	const current = {
		key,
		gen,
		promise: computeAllSessions(root, env, key, gen).finally(() => {
			if (inFlightAll === current) inFlightAll = null;
		}),
	};
	inFlightAll = current;
	return current.promise;
}

/** Read or refresh metadata for a single session file without scanning other project buckets. */
export async function readSessionSummary(file: string): Promise<SessionSummary | null> {
	await refreshCachedFile(file);
	return cache.get(file)?.summary ?? null;
}

/** Resolve an old saved copy before history, navigation or export reads it. */
export async function resolveSessionFile(file: string): Promise<string> {
	const dir = dirname(file);
	let names: string[];
	try {
		names = await readdir(dir);
	} catch {
		return file;
	}
	const files = names.filter(name => name.endsWith(".jsonl")).map(name => join(dir, name));
	if (!files.includes(file)) files.push(file);
	await mapLimit(files, FS_CONCURRENCY, refreshCachedFile);
	const sessions: SessionSummary[] = [];
	for (const candidate of files) {
		const summary = cache.get(candidate)?.summary;
		if (summary) sessions.push(summary);
	}
	return (await continuationTargets(sessions)).get(file)?.file ?? file;
}

export async function sessionSummary(file: string): Promise<SessionSummary | null> {
	return (await allSessions()).find(session => session.file === file || session.previousSessionFiles?.includes(file)) ?? null;
}

export async function listSessions(cwd: string): Promise<SessionSummary[]> {
	return (await allSessions()).filter(session => session.cwd === cwd);
}

export async function recentSessions(limit: number): Promise<SessionSummary[]> {
	return (await allSessions()).filter(session => !session.archived).slice(0, Math.max(0, limit));
}

export async function findSessionFile(sessionId: string): Promise<string | null> {
	// A live room reports an exact session id. Never substitute a different process's continuation.
	return (await physicalSessions()).find(session => session.id === sessionId)?.file ?? null;
}

async function buildProjects(sessions: readonly SessionSummary[]): Promise<ProjectSummary[]> {
	const byCwd = new Map<string, ProjectSummary>();
	for (const session of sessions) {
		const project = byCwd.get(session.cwd);
		if (project) {
			project.sessionCount++;
			project.lastActivity = Math.max(project.lastActivity, session.lastPromptAt);
		} else {
			byCwd.set(session.cwd, {
				path: session.cwd,
				name: basename(session.cwd) || session.cwd,
				sessionCount: 1,
				lastActivity: session.lastPromptAt,
				exists: true,
			});
		}
	}
	for (const path of getPrefs().extraProjects) {
		if (!byCwd.has(path)) {
			byCwd.set(path, { path, name: basename(path) || path, sessionCount: 0, lastActivity: 0, exists: true });
		}
	}
	const projects = [...byCwd.values()];
	await mapLimit(projects, FS_CONCURRENCY, async project => {
		project.exists = await stat(project.path).then(
			s => s.isDirectory(),
			() => false,
		);
	});
	return projects.sort((a, b) => b.lastActivity - a.lastActivity);
}

export async function listProjects(): Promise<ProjectSummary[]> {
	return buildProjects(await allSessions());
}

/** Coalesced projects, recent chats and expanded-project lists from a single session walk. */
export async function sessionsSnapshot(
	expandedProjects: readonly string[] = [],
	recentLimit = 36,
): Promise<SessionsSnapshot> {
	const sessions = await allSessions();
	const projects = await buildProjects(sessions);
	const limit = typeof recentLimit === "number" && Number.isFinite(recentLimit) ? Math.max(0, Math.trunc(recentLimit)) : 36;
	const recent = sessions.filter(session => !session.archived).slice(0, limit);
	const requested = Array.isArray(expandedProjects)
		? [...new Set(expandedProjects.filter((cwd): cwd is string => typeof cwd === "string" && !FORBIDDEN_RECORD_KEYS.has(cwd)))]
		: [];
	const grouped = new Map<string, SessionSummary[]>();
	for (const cwd of requested) grouped.set(cwd, []);
	if (grouped.size > 0) {
		for (const session of sessions) {
			grouped.get(session.cwd)?.push(session);
		}
	}
	const byProject: Record<string, SessionSummary[]> = Object.fromEntries(grouped);
	return { projects, recent, byProject };
}

export async function readSessionFile(file: string): Promise<string> {
	const root = sessionsDir(await userEnv());
	return readBoundedContainedFile({
		root,
		file,
		maxBytes: MAX_SESSION_READ_BYTES,
		validateRelative: parts => {
			const leaf = parts[parts.length - 1];
			return parts.length >= 1 && leaf !== undefined && leaf.endsWith(".jsonl");
		},
		label: "session file",
	});
}

export async function readPlanFile(file: string): Promise<string> {
	const root = sessionsDir(await userEnv());
	return readBoundedContainedFile({
		root,
		file,
		maxBytes: MAX_PLAN_READ_BYTES,
		validateRelative: parts => {
			const folder = parts[2];
			const leaf = parts[3];
			return (
				parts.length === 4 &&
				folder !== undefined &&
				leaf !== undefined &&
				(process.platform === "win32" ? folder.toLowerCase() === "local" : folder === "local") &&
				/plan\.md$/i.test(leaf)
			);
		},
		label: "plan file",
	});
}

export async function sessionFileSize(file: string): Promise<number | null> {
	try {
		const info = await stat(file);
		return info.isFile() ? info.size : null;
	} catch {
		return null;
	}
}

export interface SessionsChangedInfo {
	hasRename: boolean;
}

let watcher: FSWatcher | null = null;
let ancestorWatcher: FSWatcher | null = null;
let watchedAncestor: string | null = null;
let pinsWatcher: FSWatcher | null = null;
let pending: NodeJS.Timeout | undefined;
let pendingHasRename = false;
let watchDesired = false;
let watchGen = 0;
let promotingWatcher: Promise<void> | null = null;
let promoteAgain = false;
let promoteEmitOnAttach = false;
const changeListeners = new Set<(info: SessionsChangedInfo) => void>();

/** Main-process subscribers to session-folder changes (e.g. hosts learning their new session file). */
export function onSessionsChanged(listener: (info: SessionsChangedInfo) => void): () => void {
	changeListeners.add(listener);
	return () => {
		changeListeners.delete(listener);
	};
}

function scheduleSessionsChanged(hasRename: boolean): void {
	if (hasRename) pendingHasRename = true;
	if (pending) return;
	pending = setTimeout(() => {
		pending = undefined;
		const info: SessionsChangedInfo = { hasRename: pendingHasRename };
		pendingHasRename = false;
		broadcast("sessions:changed", { cwd: null });
		for (const listener of changeListeners) listener(info);
	}, 400);
	pending.unref();
}

async function isDirectory(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isDirectory();
	} catch {
		return false;
	}
}

async function findNearestExistingDir(target: string): Promise<string | null> {
	let current = resolve(target);
	for (;;) {
		if (await isDirectory(current)) return current;
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

function segmentMatches(actual: string, expected: string): boolean {
	return process.platform === "win32" ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
}

function isFatalWatchLimitError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code === "ENOSPC" || code === "EMFILE" || code === "ENFILE";
}

function closeWatcher(target: FSWatcher | null): void {
	if (!target) return;
	try {
		target.close();
	} catch {
		// Ignore close errors on already-failed watchers.
	}
}

const MAX_ATTACH_ATTEMPTS = 8;

async function attachPinsWatcher(agent: string, expectedGen: number): Promise<void> {
	if (!watchDesired || watchGen !== expectedGen || pinsWatcher) return;
	if (!(await isDirectory(agent))) return;
	if (!watchDesired || watchGen !== expectedGen || pinsWatcher) return;
	try {
		const next = watch(agent, (_event, name) => {
			if (name && !segmentMatches(name.toString(), "session-pins.json")) return;
			invalidatePinnedSessionIdsCache();
			markSessionsDirty();
			broadcast("sessions:changed", { cwd: null });
			for (const listener of changeListeners) listener({ hasRename: false });
		});
		next.on("error", error => {
			console.warn("[visual-omp] Session pins watcher error:", error instanceof Error ? error.message : String(error));
			if (pinsWatcher === next) {
				pinsWatcher = null;
				watchingAgent = null;
				invalidatePinnedSessionIdsCache();
				markSessionsDirty();
			}
			closeWatcher(next);
		});
		pinsWatcher = next;
		watchingAgent = agent;
	} catch {
		pinsWatcher = null;
		watchingAgent = null;
	}
}

async function attachSessionsOrAncestor(root: string, agent: string, expectedGen: number, emitOnAttach: boolean): Promise<void> {
	const resolvedRoot = resolve(root);
	let shouldEmit = emitOnAttach;

	for (let attempt = 0; attempt < MAX_ATTACH_ATTEMPTS; attempt++) {
		if (!watchDesired || watchGen !== expectedGen) return;
		await attachPinsWatcher(agent, expectedGen);
		if (!watchDesired || watchGen !== expectedGen) return;

		if (await isDirectory(root)) {
			if (!watchDesired || watchGen !== expectedGen) return;
			closeWatcher(ancestorWatcher);
			ancestorWatcher = null;
			watchedAncestor = null;
			closeWatcher(watcher);
			watcher = null;
			sessionsWatcherActive = false;
			watchingRoot = null;
			try {
				const next = watch(root, { recursive: true }, eventType => {
					markSessionsDirty();
					scheduleSessionsChanged(eventType === "rename");
				});
				next.on("error", error => {
					console.warn("[visual-omp] Session folder watcher error:", error instanceof Error ? error.message : String(error));
					if (watcher === next) {
						watcher = null;
						sessionsWatcherActive = false;
						watchingRoot = null;
						markSessionsDirty();
					}
					closeWatcher(next);
					if (watchDesired && watchGen === expectedGen && !isFatalWatchLimitError(error)) {
						void tryPromoteWatcher(root, agent, expectedGen);
					}
				});
				watcher = next;
				watchingRoot = root;
				sessionsWatcherActive = true;
				if (shouldEmit) {
					markSessionsDirty();
					scheduleSessionsChanged(true);
				}
				return;
			} catch (error) {
				sessionsWatcherActive = false;
				watchingRoot = null;
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
					console.warn("[visual-omp] Could not watch sessions folder:", error instanceof Error ? error.message : String(error));
					return;
				}
			}
		}

		// Fresh-install recovery: watch the nearest existing ancestor until ~/.omp/agent/sessions appears.
		const ancestor = await findNearestExistingDir(root);
		if (!ancestor || !watchDesired || watchGen !== expectedGen) return;
		// Never attach a non-recursive ancestor watcher to `root` itself; retry direct promotion instead.
		if (ancestor === resolvedRoot) {
			shouldEmit = true;
			continue;
		}
		if (ancestorWatcher && watchedAncestor === ancestor) return;

		const rel = relative(ancestor, resolvedRoot);
		const nextSegment = rel.split(sep).filter(Boolean)[0] ?? null;
		closeWatcher(ancestorWatcher);
		ancestorWatcher = null;
		watchedAncestor = null;
		try {
			const next = watch(ancestor, (_event, name) => {
				if (name && nextSegment && !segmentMatches(name.toString(), nextSegment)) return;
				void tryPromoteWatcher(root, agent, expectedGen, true);
			});
			next.on("error", error => {
				console.warn("[visual-omp] Session ancestor watcher error:", error instanceof Error ? error.message : String(error));
				if (ancestorWatcher === next) {
					ancestorWatcher = null;
					watchedAncestor = null;
				}
				closeWatcher(next);
				if (watchDesired && watchGen === expectedGen && !isFatalWatchLimitError(error)) {
					void tryPromoteWatcher(root, agent, expectedGen, true);
				}
			});
			ancestorWatcher = next;
			watchedAncestor = ancestor;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				continue;
			}
			console.warn("[visual-omp] Could not watch session ancestor folder:", error instanceof Error ? error.message : String(error));
			return;
		}

		// Close the race where `root` or an intermediate folder appeared before the ancestor watcher attached.
		const latestAncestor = await findNearestExistingDir(root);
		if (!latestAncestor || !watchDesired || watchGen !== expectedGen) return;
		if (latestAncestor !== ancestor) {
			shouldEmit = true;
			continue;
		}
		return;
	}
}

async function tryPromoteWatcher(root: string, agent: string, expectedGen: number, emitOnAttach = false): Promise<void> {
	if (!watchDesired || watchGen !== expectedGen) return;
	if (emitOnAttach) promoteEmitOnAttach = true;
	if (promotingWatcher) {
		promoteAgain = true;
		return promotingWatcher;
	}
	const run = async (): Promise<void> => {
		do {
			promoteAgain = false;
			const shouldEmit = promoteEmitOnAttach;
			promoteEmitOnAttach = false;
			await attachSessionsOrAncestor(root, agent, expectedGen, shouldEmit);
		} while (promoteAgain && watchDesired && watchGen === expectedGen && !sessionsWatcherActive);
	};
	const work = run().finally(() => {
		if (promotingWatcher === work) promotingWatcher = null;
	});
	promotingWatcher = work;
	return work;
}

/**
 * Watch the sessions tree and tell renderers when anything changes. Throttled, so a session omp
 * keeps appending to still refreshes the lists every 400ms instead of never.
 */
export async function watchSessions(): Promise<void> {
	stopWatchingSessions();
	watchDesired = true;
	const expectedGen = ++watchGen;
	const env = await userEnv();
	if (!watchDesired || watchGen !== expectedGen) return;
	const root = sessionsDir(env);
	const agent = agentDir(env);
	await attachSessionsOrAncestor(root, agent, expectedGen, false);
}

export function stopWatchingSessions(): void {
	watchDesired = false;
	watchGen++;
	sessionsWatcherActive = false;
	watchingRoot = null;
	watchingAgent = null;
	pendingHasRename = false;
	promotingWatcher = null;
	promoteAgain = false;
	promoteEmitOnAttach = false;
	if (pending) {
		clearTimeout(pending);
		pending = undefined;
	}
	closeWatcher(watcher);
	watcher = null;
	closeWatcher(ancestorWatcher);
	ancestorWatcher = null;
	watchedAncestor = null;
	closeWatcher(pinsWatcher);
	pinsWatcher = null;
	markSessionsDirty();
}
