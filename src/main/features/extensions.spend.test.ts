import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	root: "",
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	inFlight: 0,
	maxConcurrent: 0,
	readFiles: [] as string[],
}));

vi.mock("electron", () => ({
	app: { getPath: () => join(state.root, "downloads"), on: vi.fn() },
	BrowserWindow: { getFocusedWindow: () => null },
	dialog: { showSaveDialog: vi.fn() },
	shell: { openExternal: vi.fn() },
}));
vi.mock("../ipc", () => ({
	handle: (channel: string, handler: (...args: unknown[]) => unknown) => state.handlers.set(channel, handler),
}));
vi.mock("../env", () => ({ userEnv: async () => ({ PI_CODING_AGENT_DIR: state.root }) }));
vi.mock("../omp/paths", () => ({ sessionsDir: () => join(state.root, "sessions") }));
vi.mock("../omp/locate", () => ({ ompPath: async () => "/fixture/omp" }));
vi.mock("../omp/refused", () => ({ ompStartError: async (error: unknown) => error }));
vi.mock("node:fs/promises", async importOriginal => {
	const actual = await importOriginal<typeof FsPromises>();
	return {
		...actual,
		readFile: async (path: Parameters<typeof actual.readFile>[0], encoding?: Parameters<typeof actual.readFile>[1]) => {
			const s = String(path);
			if (s.endsWith(".jsonl")) {
				state.readFiles.push(s);
				state.inFlight++;
				state.maxConcurrent = Math.max(state.maxConcurrent, state.inFlight);
				await new Promise(resolve => setTimeout(resolve, 10));
				try {
					return await actual.readFile(path, encoding as never);
				} finally {
					state.inFlight--;
				}
			}
			return actual.readFile(path, encoding as never);
		},
	};
});

async function seedSession(file: string, id: string, cwd: string, atMs: number, cost = 0.01): Promise<void> {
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
	vi.resetModules();
	state.handlers.clear();
	state.inFlight = 0;
	state.maxConcurrent = 0;
	state.readFiles = [];
	state.root = await mkdtemp(join(tmpdir(), "vomp-spend-ext-"));
	(await import("./extensions")).register();
});

afterEach(async () => {
	await rm(state.root, { recursive: true, force: true });
});

describe("extensions:spend tactical bounds (A-25)", () => {
	it("deduplicates concurrent scans, bounds reads to <=8, and increments cleanly on 1 file change", async () => {
		const sessionsRoot = join(state.root, "sessions");
		const files: string[] = [];
		const baseNow = Date.now() - 30_000;
		for (let i = 0; i < 24; i++) {
			const bucket = join(sessionsRoot, `--bucket-${i % 6}--`);
			await mkdir(bucket, { recursive: true });
			const file = join(bucket, `s-${i}.jsonl`);
			await seedSession(file, `s-${i}`, join(state.root, "proj"), baseNow + i * 100);
			files.push(file);
		}

		const spendHandler = state.handlers.get("extensions:spend") as (days?: number) => Promise<{ totals: { requests: number; chats: number } }>;
		const results = await Promise.all([
			spendHandler(30),
			spendHandler(30),
			spendHandler(30),
			spendHandler(30),
			spendHandler(7),
			spendHandler(7),
		]);

		expect(results[0]!.totals.requests).toBe(24);
		expect(results[1]).toEqual(results[0]);
		expect(state.maxConcurrent).toBeLessThanOrEqual(8);
		expect(state.readFiles.length).toBeLessThanOrEqual(24);

		state.readFiles = [];
		const target = files[0]!;
		const info = await stat(target);
		const extraAt = Date.now() - 1000;
		const existing = await readFile(target, "utf8");
		await writeFile(
			target,
			`${existing}${JSON.stringify({
				type: "message",
				id: "m-extra",
				parentId: "m-s-0",
				timestamp: new Date(extraAt).toISOString(),
				message: {
					role: "assistant",
					provider: "anthropic",
					model: "claude-sonnet-4-6",
					usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 60, cost: { total: 0.02 } },
					timestamp: extraAt,
				},
			})}\n`,
			"utf8",
		);
		const nextMtime = new Date(info.mtimeMs + 2000);
		await utimes(target, nextMtime, nextMtime);

		const updated = await spendHandler(30);
		expect(updated.totals.requests).toBe(25);
		expect(new Set(state.readFiles).size).toBe(1);
	});
});
