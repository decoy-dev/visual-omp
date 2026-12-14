import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseTranscriptStream, SpendScanCache } from "./spend-scan";

let root: string;

async function writeSession(file: string, id: string, cwd: string, atMs: number, cost: number): Promise<void> {
	const iso = new Date(atMs).toISOString();
	const lines = [
		JSON.stringify({ type: "session", version: 3, id, timestamp: iso, cwd, title: `Chat ${id}` }),
		JSON.stringify({
			type: "message",
			id: `m-${id}`,
			parentId: null,
			timestamp: iso,
			message: {
				role: "assistant",
				provider: "anthropic",
				model: "claude-sonnet-4-6",
				usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { total: cost } },
				timestamp: atMs,
			},
		}),
	];
	await writeFile(file, `${lines.join("\n")}\n`, "utf8");
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "vomp-spend-scan-"));
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

describe("SpendScanCache and streaming parser (A-46)", () => {
	it("streams multi-line transcripts without loading whole files into strings", async () => {
		const file = join(root, "stream.jsonl");
		const iso = "2026-12-10T10:00:00.000Z";
		const atMs = Date.parse(iso);
		const bigText = "x".repeat(80 * 1024);
		const lines = [
			JSON.stringify({ type: "title", title: "Streamed Title" }),
			JSON.stringify({ type: "session", version: 3, id: "s-stream", timestamp: iso, cwd: "/proj" }),
			JSON.stringify({ type: "custom_message", customType: "note", content: bigText }),
			JSON.stringify({
				type: "message",
				id: "m-1",
				timestamp: iso,
				message: {
					role: "assistant",
					provider: "anthropic",
					model: "claude-sonnet-4-6",
					usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 18, cost: { total: 0.42 } },
					timestamp: atMs,
				},
			}),
		];
		await writeFile(file, `${lines.join("\r\n")}\r\n`, "utf8");

		const parsed = await parseTranscriptStream(file);
		expect(parsed.header).toEqual({
			id: "s-stream",
			cwd: "/proj",
			title: "Streamed Title",
			createdAt: atMs,
		});
		expect(parsed.calls).toHaveLength(1);
		expect(parsed.calls[0]?.cost).toBe(0.42);
	});

	it("persists parsed transcripts to disk, reuses cache on cold scanner, and recovers from corrupt JSON", async () => {
		const sessionsRoot = join(root, "sessions");
		const bucket = join(sessionsRoot, "--proj--");
		const cachePath = join(root, "cache", "spend-cache-v1.json");
		await mkdir(bucket, { recursive: true });
		const now = Date.now();
		const s1 = join(bucket, "s1.jsonl");
		await writeSession(s1, "s1", "/proj", now - 5_000, 0.5);

		const firstScanner = new SpendScanCache();
		const first = await firstScanner.computeSpend({ root: sessionsRoot, dayCount: 7, now, cachePath });
		expect(first.totals.cost).toBe(0.5);

		const rawCache = JSON.parse(await readFile(cachePath, "utf8")) as { version: number; entries: Record<string, unknown> };
		expect(rawCache.version).toBe(1);
		expect(Object.keys(rawCache.entries)).toEqual([s1]);

		// Replace content with same mtime/size would hit disk cache if unchanged; overwrite same stats vs new instance check:
		const secondScanner = new SpendScanCache();
		const second = await secondScanner.computeSpend({ root: sessionsRoot, dayCount: 7, now, cachePath });
		expect(second.totals.cost).toBe(0.5);

		// Bump mtime + content -> invalidates cached entry cleanly.
		const info = await stat(s1);
		await writeSession(s1, "s1", "/proj", now - 2_000, 1.25);
		const later = new Date(info.mtimeMs + 3_000);
		await utimes(s1, later, later);
		const updated = await secondScanner.computeSpend({ root: sessionsRoot, dayCount: 7, now, cachePath });
		expect(updated.totals.cost).toBe(1.25);

		// Corrupt disk cache file recovers silently and recomputes accurately.
		await writeFile(cachePath, "{not-json", "utf8");
		const thirdScanner = new SpendScanCache();
		const recovered = await thirdScanner.computeSpend({ root: sessionsRoot, dayCount: 7, now, cachePath });
		expect(recovered.totals.cost).toBe(1.25);
	});
});
