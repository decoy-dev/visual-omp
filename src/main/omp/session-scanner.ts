import { type FileHandle, lstat, open, readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { SessionSummary } from "@shared/ipc";
import type { PhysicalScanOutput } from "../workers/main-data-runtime";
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
export const SESSION_FS_CONCURRENCY = 12;
/** Cap on tracked entry IDs per continuation file to bound memory on extreme sessions. */
const MAX_TRACKED_ENTRY_IDS = 50_000;
const NEWLINE = 0x0a;
const CR = 0x0d;
const TITLE_PREFIX = Buffer.from('{"type":"title"');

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

export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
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

/** Scan a file's entries using chunked reads on a single FileHandle up to `completeEnd`. */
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

/** Pure filesystem/JSONL session scanner usable both inside main-data.worker and in-process tests. */
export class SessionScanner {
	readonly #cache = new Map<string, CacheEntry>();

	clear(): void {
		this.#cache.clear();
	}

	async #refreshCachedFile(file: string): Promise<void> {
		try {
			const { mtimeMs, size, ino } = await stat(file);
			const hit = this.#cache.get(file);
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
						this.#cache.set(file, {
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
				this.#cache.set(file, {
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
			this.#cache.delete(file);
		}
	}

	#activityState(session: SessionSummary): Promise<ActivityState> {
		const hit = this.#cache.get(session.file);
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

	#activity(session: SessionSummary): Promise<{ id?: string; time: number }> {
		return this.#activityState(session).then(state => state.last);
	}

	#holdsEntry(session: SessionSummary, id: string): Promise<boolean> {
		const hit = this.#cache.get(session.file);
		const cached = hit?.contains?.get(id);
		if (cached) return cached;
		const reading = (async () => {
			if (session.continuationOf !== null) {
				const state = await this.#activityState(session);
				if (state.ids && state.idsComplete) return state.ids.has(id);
			}
			return scanContainsEntry(session.file, id);
		})();
		if (hit) (hit.contains ??= new Map()).set(id, reading);
		return reading;
	}

	async #continuationTargets(sessions: SessionSummary[]): Promise<Map<string, SessionSummary>> {
		const byId = new Map(sessions.map(session => [`${dirname(session.file)}\0${session.id}`, session]));
		const children = new Map<string, SessionSummary[]>();
		await mapLimit(sessions, SESSION_FS_CONCURRENCY, async session => {
			const parent = session.continuationOf ? byId.get(`${dirname(session.file)}\0${session.continuationOf}`) : undefined;
			if (!parent || parent.file === session.file) return;
			const latest = await this.#activity(parent);
			if (latest.id && !(await this.#holdsEntry(session, latest.id))) return;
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
			let newestTime = (await this.#activity(session)).time;
			for (const child of children.get(session.file) ?? []) {
				if (path.has(child.file)) continue;
				const candidate = await resolveTarget(child, path);
				const time = (await this.#activity(candidate)).time;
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

	async scanPhysical(root: string): Promise<PhysicalScanOutput> {
		let buckets: string[];
		try {
			buckets = await readdir(root);
		} catch {
			this.#cache.clear();
			return { physical: [], targets: [], promptAtByFile: [] };
		}

		const bucketFiles = await mapLimit(buckets, SESSION_FS_CONCURRENCY, async bucket => {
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
		await mapLimit(files, SESSION_FS_CONCURRENCY, file => this.#refreshCachedFile(file));

		for (const file of this.#cache.keys()) if (!seen.has(file)) this.#cache.delete(file);
		const physical: SessionSummary[] = [];
		const promptAtByFile: Array<[string, number | null]> = [];
		for (const file of seen) {
			const cached = this.#cache.get(file);
			if (cached?.summary) {
				physical.push(cached.summary);
				promptAtByFile.push([file, cached.prompt.at]);
			}
		}

		const targetMap = await this.#continuationTargets(physical);
		const targets: Array<[string, string]> = [];
		for (const [copyFile, target] of targetMap) {
			targets.push([copyFile, target.file]);
		}
		return { physical, targets, promptAtByFile };
	}

	async readSessionSummary(file: string): Promise<SessionSummary | null> {
		await this.#refreshCachedFile(file);
		return this.#cache.get(file)?.summary ?? null;
	}

	async resolveSessionFile(file: string): Promise<string> {
		const dir = dirname(file);
		let names: string[];
		try {
			names = await readdir(dir);
		} catch {
			return file;
		}
		const files = names.filter(name => name.endsWith(".jsonl")).map(name => join(dir, name));
		if (!files.includes(file)) files.push(file);
		await mapLimit(files, SESSION_FS_CONCURRENCY, candidate => this.#refreshCachedFile(candidate));
		const sessions: SessionSummary[] = [];
		for (const candidate of files) {
			const summary = this.#cache.get(candidate)?.summary;
			if (summary) sessions.push(summary);
		}
		return (await this.#continuationTargets(sessions)).get(file)?.file ?? file;
	}
}
