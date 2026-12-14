import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type * as SqliteModule from "node:sqlite";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sqlSpies = vi.hoisted(() => ({ prepared: [] as string[] }));
vi.mock("node:sqlite", async importOriginal => {
	const actual = await importOriginal<typeof SqliteModule>();
	class SpyDatabaseSync extends actual.DatabaseSync {
		override prepare(sql: string) {
			sqlSpies.prepared.push(String(sql));
			return super.prepare(sql);
		}
	}
	return { ...actual, DatabaseSync: SpyDatabaseSync };
});

import { deleteMnemopiEntry, listMnemopiEntries, listMnemopiMentalModels, mnemopiScopes, readMnemopiEntry } from "./mnemopi";
import { entryId, parseEntryId } from "./paths";

/** Schema + rows of a real mnemopi project bank (see the fixture header). */
const BANK_SQL = readFileSync(join(__dirname, "fixtures", "mnemopi-bank.sql"), "utf8");
const KEY = "proj-alpha-lrqk5knk4ojc";
const TRANSCRIPT_ID = "07d6a5e06020ddfe";

let dir: string;
let dbPath: string;

beforeEach(() => {
	sqlSpies.prepared.length = 0;
	dir = mkdtempSync(join(tmpdir(), "vomp-mnemopi-"));
	dbPath = join(dir, "mnemopi.db");
	const db = new DatabaseSync(dbPath);
	// One transaction for the whole fixture: each of its ~90 statements would otherwise commit and sync on its own,
	// which took over 10 s on Windows CI runners.
	db.exec(`BEGIN;\n${BANK_SQL}\nCOMMIT;`);
	db.close();
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const count = (table: string, where = "1"): number => {
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get();
		return Number(row?.n);
	} finally {
		db.close();
	}
};

const ref = (kind: "working" | "episodic" | "fact", item: string) =>
	parseEntryId(entryId({ backend: "mnemopi", key: KEY, kind, item }));

async function withExternalLock(
	file: string,
	mode: "DELETE" | "WAL",
	lockStatement: "BEGIN EXCLUSIVE" | "BEGIN IMMEDIATE",
	holdMs: number,
	fn: () => Promise<void>,
): Promise<void> {
	const script = `
		import { DatabaseSync } from "node:sqlite";
		const [target, mode, stmt, holdRaw] = process.argv.slice(1);
		const db = new DatabaseSync(target);
		db.exec("PRAGMA journal_mode = " + mode);
		db.exec(stmt);
		process.stdout.write("LOCKED\\n");
		setTimeout(() => {
			try { db.exec("ROLLBACK"); } catch {}
			try { db.close(); } catch {}
			process.exit(0);
		}, Number(holdRaw));
	`;
	const child = spawn(process.execPath, ["--input-type=module", "-e", script, file, mode, lockStatement, String(holdMs)], {
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	const exited = once(child, "exit");
	try {
		await new Promise<void>((resolveLocked, rejectLocked) => {
			let out = "";
			child.stdout.on("data", chunk => {
				out += String(chunk);
				if (out.includes("LOCKED")) resolveLocked();
			});
			child.once("exit", code => {
				if (!out.includes("LOCKED")) rejectLocked(new Error(`Lock holder exited early (${code ?? "null"})`));
			});
		});
		await fn();
	} finally {
		if (child.exitCode === null && child.signalCode === null) {
			try { child.kill("SIGTERM"); } catch {}
		}
		await exited;
	}
}

describe("listMnemopiEntries", () => {
	it("lists working, episodic and fact rows newest first with tags and omits LIKE on empty queries", async () => {
		sqlSpies.prepared.length = 0;
		const { entries, total } = await listMnemopiEntries(dbPath, KEY, {});
		expect(total).toBe(4);
		expect(entries.map(entry => entry.kind)).toEqual(["working", "working", "fact", "episodic"]);
		expect(entries.map(entry => entry.deletable)).toEqual([true, true, false, false]);
		const transcript = entries.find(entry => entry.id.endsWith(TRANSCRIPT_ID));
		expect(transcript).toMatchObject({ title: "Episode", createdAt: Date.parse("2026-09-30T17:43:34.496Z") });
		expect(transcript?.tags).toEqual(["episode", "coding-agent-transcript", "occurred_on:2026-09-30"]);
		expect(entries.at(-1)?.tags).toEqual(["summary", "consolidation", "2026-09"]);
		expect(sqlSpies.prepared.some(sql => /\bLIKE\b/i.test(sql))).toBe(false);

		sqlSpies.prepared.length = 0;
		const whitespace = await listMnemopiEntries(dbPath, KEY, { query: "   " });
		expect(whitespace.total).toBe(4);
		expect(sqlSpies.prepared.some(sql => /\bLIKE\b/i.test(sql))).toBe(false);

		sqlSpies.prepared.length = 0;
		const scopes = await mnemopiScopes({ dbPath, bank: null, knownCwds: [], active: true });
		expect(scopes).toHaveLength(1);
		expect(scopes[0]?.entryCount).toBe(4);
		expect(sqlSpies.prepared.some(sql => /\bLIKE\b/i.test(sql))).toBe(false);
	});

	it("filters case-insensitively across stores and paginates", async () => {
		sqlSpies.prepared.length = 0;
		const filtered = await listMnemopiEntries(dbPath, KEY, { query: "VITEST" });
		expect(filtered.total).toBe(3);
		expect(sqlSpies.prepared.some(sql => /\bLIKE\s+\?/i.test(sql))).toBe(true);
		const page = await listMnemopiEntries(dbPath, KEY, { query: "vitest", limit: 1, offset: 1 });
		expect(page.entries).toHaveLength(1);
		expect(page.entries[0]?.kind).toBe("fact");
		expect((await listMnemopiEntries(dbPath, KEY, { query: "100%_" })).total).toBe(0);
	});
});

describe("readMnemopiEntry", () => {
	it("returns the full row with parsed metadata_json", async () => {
		const entry = await readMnemopiEntry(dbPath, ref("working", TRANSCRIPT_ID));
		expect(entry.text).toContain("[user] Please always run vitest on parser files.");
		expect(entry.metadata).toMatchObject({
			importance: 0.65,
			session_id: "sess-alpha",
			metadata: { cwd: "/tmp/vomp-mem/proj-alpha", message_count: 2, source_id: "a1" },
		});
	});

	it("renders facts as their triple", async () => {
		const fact = await readMnemopiEntry(dbPath, ref("fact", "fact_0001"));
		expect(fact.text).toBe("user prefers vitest for parser changes");
		expect(fact.metadata.source_memory_id).toBe(TRANSCRIPT_ID);
	});

	it("rejects missing rows", async () => {
		await expect(readMnemopiEntry(dbPath, ref("episodic", "nope"))).rejects.toThrow("Memory not found");
	});
});

describe("deleteMnemopiEntry", () => {
	it("forgets a working row with every derived artifact, like memory_edit forget", async () => {
		await deleteMnemopiEntry(dbPath, ref("working", TRANSCRIPT_ID));
		expect(count("working_memory", `id = '${TRANSCRIPT_ID}'`)).toBe(0);
		expect(count("fts_working", `id = '${TRANSCRIPT_ID}'`)).toBe(0);
		expect(count("facts")).toBe(0);
		expect(count("annotations", `memory_id = '${TRANSCRIPT_ID}'`)).toBe(0);
		expect(count("gists")).toBe(0);
		expect(count("graph_edges")).toBe(0);
		// Unrelated rows stay.
		expect(count("working_memory")).toBe(1);
		expect(count("annotations")).toBe(2);
		expect(count("episodic_memory")).toBe(1);
	});

	it("refuses read-only stores and missing rows without changing anything", async () => {
		await expect(deleteMnemopiEntry(dbPath, ref("episodic", "ep7a1c0ffee00001"))).rejects.toThrow();
		await expect(deleteMnemopiEntry(dbPath, ref("fact", "fact_0001"))).rejects.toThrow();
		await expect(deleteMnemopiEntry(dbPath, ref("working", "missing"))).rejects.toThrow("Memory not found");
		expect(count("working_memory")).toBe(2);
		expect(count("facts")).toBe(1);
	});
});

describe("async SQLite busy retry (A-11)", () => {
	it("retries asynchronously across a held exclusive lock without stalling the event loop", async () => {
		await withExternalLock(dbPath, "DELETE", "BEGIN EXCLUSIVE", 240, async () => {
			let ticks = 0;
			let maxGapMs = 0;
			let last = performance.now();
			const timer = setInterval(() => {
				const now = performance.now();
				maxGapMs = Math.max(maxGapMs, now - last);
				last = now;
				ticks++;
			}, 20);
			try {
				const result = await listMnemopiEntries(dbPath, KEY, {});
				expect(result.total).toBe(4);
			} finally {
				clearInterval(timer);
			}
			expect(ticks).toBeGreaterThanOrEqual(4);
			expect(maxGapMs).toBeLessThan(120);
		});
	});

	it("fails cleanly once the bounded retry budget expires under a sustained lock", async () => {
		await withExternalLock(dbPath, "DELETE", "BEGIN EXCLUSIVE", 800, async () => {
			await expect(listMnemopiEntries(dbPath, KEY, {}, 90)).rejects.toThrow(/locked/i);
		});
	});
});

describe("listMnemopiMentalModels", () => {
	it("returns [] when mental_models table is absent", async () => {
		await expect(listMnemopiMentalModels(dbPath, "scope-1", "workspace")).resolves.toEqual([]);
	});

	it("reads sorted mental models and previous revision content when tables exist", async () => {
		const db = new DatabaseSync(dbPath);
		try {
			db.exec(`
				CREATE TABLE mental_models (
					id TEXT PRIMARY KEY,
					name TEXT NOT NULL,
					title TEXT,
					summary TEXT,
					content TEXT,
					revision INTEGER,
					updated_at INTEGER
				);
				CREATE TABLE mental_model_history (
					model_id TEXT NOT NULL,
					previous_content TEXT NOT NULL,
					revision INTEGER NOT NULL
				);
				INSERT INTO mental_models (id, name, title, summary, content, revision, updated_at) VALUES
					('mm-old', 'older-model', 'Older model', 'Old summary', 'Older content', 1, 1700000000000),
					('mm-new', 'checkout-invariants', 'Checkout pricing invariants', 'Coupons before tax.', 'Current checkout content', 3, 1700005000000);
				INSERT INTO mental_model_history (model_id, previous_content, revision) VALUES
					('mm-new', 'Previous checkout content v2', 2);
			`);
		} finally {
			db.close();
		}

		const models = await listMnemopiMentalModels(dbPath, "scope-workspace", "workspace");
		expect(models).toEqual([
			{
				id: "mm-new",
				name: "checkout-invariants",
				title: "Checkout pricing invariants",
				summary: "Coupons before tax.",
				content: "Current checkout content",
				previousContent: "Previous checkout content v2",
				scopeId: "scope-workspace",
				scopeName: "workspace",
				updatedAt: 1700005000000,
				revision: 3,
			},
			{
				id: "mm-old",
				name: "older-model",
				title: "Older model",
				summary: "Old summary",
				content: "Older content",
				scopeId: "scope-workspace",
				scopeName: "workspace",
				updatedAt: 1700000000000,
				revision: 1,
			},
		]);
	});

	it("counts mental_models rows in mnemopiScopes even when no entry tables exist", async () => {
		const mmOnlyPath = join(dir, "mm-only.db");
		const db = new DatabaseSync(mmOnlyPath);
		try {
			db.exec(`
				CREATE TABLE mental_models (
					id TEXT PRIMARY KEY,
					name TEXT NOT NULL,
					summary TEXT,
					updated_at INTEGER
				);
				INSERT INTO mental_models (id, name, summary, updated_at) VALUES
					('mm-a', 'repo-layout', 'Modules live under src/', 1700005000000),
					('mm-b', 'test-runner', 'Uses Vitest projects.', 1700000000000);
			`);
		} finally {
			db.close();
		}

		const scopes = await mnemopiScopes({ dbPath: mmOnlyPath, bank: null, knownCwds: [], active: true });
		expect(scopes).toHaveLength(1);
		expect(scopes[0]?.entryCount).toBe(2);
		expect(scopes[0]?.updatedAt).toBe(1700005000000);
	});
});
