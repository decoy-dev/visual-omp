import { randomBytes } from "node:crypto";
import { createReadStream, type Dirent } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { SpendSummary } from "@shared/contracts/extensions";
import { createTranscriptLineParser, type ChatTranscripts, dayStarts, type ParsedTranscript, summarizeSpend } from "./spend";

const MAX_SUBAGENT_DEPTH = 4;
const SPEND_READ_CONCURRENCY = 8;
const TRANSCRIPT_CACHE_MAX = 2_000;
const DISK_CACHE_VERSION = 1;

interface CachedTranscript {
	mtimeMs: number;
	size: number;
	parsed: ParsedTranscript;
}

interface DiskCachePayload {
	version: number;
	entries: Record<string, CachedTranscript>;
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	if (items.length === 0) return results;
	const workers = Math.min(Math.max(1, limit), items.length);
	let next = 0;
	await Promise.all(
		Array.from({ length: workers }, async () => {
			while (next < items.length) {
				const index = next++;
				results[index] = await fn(items[index] as T);
			}
		}),
	);
	return results;
}

function createLimiter(limit: number): <T>(fn: () => Promise<T>) => Promise<T> {
	let active = 0;
	const queue: Array<() => void> = [];
	return async <T>(fn: () => Promise<T>): Promise<T> => {
		if (active >= limit) {
			await new Promise<void>(resolve => queue.push(resolve));
		}
		active++;
		try {
			return await fn();
		} finally {
			active--;
			queue.shift()?.();
		}
	};
}

async function listDir(dir: string): Promise<Dirent[]> {
	try {
		return await readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
}

async function subagentFiles(dir: string, depth: number): Promise<string[]> {
	if (depth > MAX_SUBAGENT_DEPTH) return [];
	const found: string[] = [];
	for (const entry of await listDir(dir)) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) found.push(...(await subagentFiles(path, depth + 1)));
		else if (entry.isFile() && entry.name.endsWith(".jsonl")) found.push(path);
	}
	return found;
}

/** Stream one transcript file line-by-line so multi-MB transcripts never allocate full-file V8 strings. */
export async function parseTranscriptStream(file: string): Promise<ParsedTranscript> {
	const parser = createTranscriptLineParser();
	const input = createReadStream(file, { encoding: "utf8", highWaterMark: 64 * 1024 });
	const lines = createInterface({ input, crlfDelay: Infinity });
	try {
		for await (const line of lines) {
			parser.pushLine(line);
		}
		return parser.finish();
	} finally {
		lines.close();
		input.destroy();
	}
}

type Load = { parsed: ParsedTranscript; stale: false } | { parsed: null; stale: boolean };

/** Worker-resident streaming spend scanner with bounded LRU + persistent per-file disk cache. */
export class SpendScanCache {
	readonly #cache = new Map<string, CachedTranscript>();
	#loadedCachePath: string | null = null;
	#dirty = false;

	#touch(file: string, entry: CachedTranscript): void {
		this.#cache.delete(file);
		this.#cache.set(file, entry);
		while (this.#cache.size > TRANSCRIPT_CACHE_MAX) {
			const oldest = this.#cache.keys().next().value;
			if (oldest === undefined) break;
			this.#cache.delete(oldest);
		}
	}

	async #ensureDiskCache(cachePath: string | undefined): Promise<void> {
		if (!cachePath || this.#loadedCachePath === cachePath) return;
		this.#loadedCachePath = cachePath;
		try {
			const raw = JSON.parse(await readFile(cachePath, "utf8")) as Partial<DiskCachePayload>;
			if (raw?.version !== DISK_CACHE_VERSION || !raw.entries || typeof raw.entries !== "object") return;
			for (const [file, entry] of Object.entries(raw.entries)) {
				if (
					entry &&
					typeof entry.mtimeMs === "number" &&
					typeof entry.size === "number" &&
					entry.parsed &&
					Array.isArray(entry.parsed.calls)
				) {
					this.#touch(file, entry);
				}
			}
		} catch {
			// Missing or corrupt cache starts clean.
		}
	}

	async #saveDiskCache(cachePath: string | undefined): Promise<void> {
		if (!cachePath || !this.#dirty) return;
		this.#dirty = false;
		const payload: DiskCachePayload = {
			version: DISK_CACHE_VERSION,
			entries: Object.fromEntries(this.#cache),
		};
		const temp = `${cachePath}.${process.pid}.${Date.now()}.${randomBytes(6).toString("hex")}.tmp`;
		try {
			await mkdir(dirname(cachePath), { recursive: true });
			await writeFile(temp, JSON.stringify(payload), "utf8");
			await rename(temp, cachePath);
		} catch {
			await rm(temp, { force: true }).catch(() => {});
		}
	}

	async #loadTranscript(
		file: string,
		since: number,
		seen: Set<string>,
		withReadLimit: <T>(fn: () => Promise<T>) => Promise<T>,
	): Promise<Load> {
		try {
			return await withReadLimit(async () => {
				const info = await stat(file);
				seen.add(file);
				if (info.mtimeMs < since) return { parsed: null, stale: true };
				const hit = this.#cache.get(file);
				if (hit && hit.mtimeMs === info.mtimeMs && hit.size === info.size) {
					this.#touch(file, hit);
					return { parsed: hit.parsed, stale: false };
				}
				const parsed = await parseTranscriptStream(file);
				this.#touch(file, { mtimeMs: info.mtimeMs, size: info.size, parsed });
				this.#dirty = true;
				return { parsed, stale: false };
			});
		} catch {
			if (this.#cache.delete(file)) this.#dirty = true;
			return { parsed: null, stale: false };
		}
	}

	async computeSpend(options: { root: string; dayCount: number; now: number; cachePath?: string }): Promise<SpendSummary> {
		const { root, dayCount, now, cachePath } = options;
		await this.#ensureDiskCache(cachePath);
		const since = dayStarts(now, dayCount)[0] ?? now;
		const seen = new Set<string>();
		const chats: ChatTranscripts[] = [];
		let skipped = 0;
		const withReadLimit = createLimiter(SPEND_READ_CONCURRENCY);
		const buckets = (await listDir(root)).filter(entry => entry.isDirectory());
		const sessionEntries = (
			await mapLimit(buckets, SPEND_READ_CONCURRENCY, async bucket => {
				const bucketDir = join(root, bucket.name);
				const entries = await listDir(bucketDir);
				const folders = new Set(entries.filter(entry => entry.isDirectory()).map(entry => entry.name));
				const sessions = entries.filter(entry => entry.isFile() && entry.name.endsWith(".jsonl"));
				return mapLimit(sessions, SPEND_READ_CONCURRENCY, async entry => {
					const file = join(bucketDir, entry.name);
					const stem = entry.name.slice(0, -".jsonl".length);
					const subFiles = folders.has(stem) ? await subagentFiles(join(bucketDir, stem), 1) : [];
					return { file, subFiles };
				});
			})
		).flat();

		await mapLimit(sessionEntries, SPEND_READ_CONCURRENCY, async ({ file, subFiles }) => {
			const main = await this.#loadTranscript(file, since, seen, withReadLimit);
			const subs = await Promise.all(subFiles.map(sub => this.#loadTranscript(sub, since, seen, withReadLimit)));
			if (!main.parsed && !main.stale) skipped++;
			const subagents = subs.flatMap(sub => (sub.parsed ? [sub.parsed] : []));
			if (!main.parsed && subagents.length === 0) return;
			const header = main.parsed ?? (main.stale ? (await this.#loadTranscript(file, 0, seen, withReadLimit)).parsed : null);
			chats.push({ file, main: header ?? { header: null, calls: [] }, subagents });
		});

		for (const cachedFile of this.#cache.keys()) {
			if (!seen.has(cachedFile)) {
				this.#cache.delete(cachedFile);
				this.#dirty = true;
			}
		}
		await this.#saveDiskCache(cachePath);
		return summarizeSpend(chats, now, dayCount, skipped);
	}
}
