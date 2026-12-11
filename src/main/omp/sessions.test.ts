import type * as FsPromisesModule from "node:fs/promises";
import { appendFile, mkdir, mkdtemp, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	allSessions,
	findSessionFile,
	listProjects,
	markSessionsDirty,
	MAX_PLAN_READ_BYTES,
	MAX_SESSION_READ_BYTES,
	onSessionsChanged,
	readPlanFile,
	readSessionFile,
	resolveSessionFile,
	sessionsSnapshot,
	sessionSummary,
	stopWatchingSessions,
	watchSessions,
} from "./sessions";

const mocks = vi.hoisted(() => ({
	root: "",
	agent: "",
	broadcast: vi.fn(),
	onStat: null as ((target: string, runActual: () => Promise<unknown>) => Promise<unknown>) | null,
}));
vi.mock("node:fs/promises", async importOriginal => {
	const actual = await importOriginal<typeof FsPromisesModule>();
	return {
		...actual,
		stat: (async (target: Parameters<typeof actual.stat>[0], ...rest: unknown[]) => {
			const runActual = () => (actual.stat as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
			if (mocks.onStat) return mocks.onStat(String(target), runActual);
			return runActual();
		}) as typeof actual.stat,
	};
});
vi.mock("../env", () => ({ userEnv: async () => ({}) }));
vi.mock("../ipc", () => ({ broadcast: mocks.broadcast }));
vi.mock("../prefs", () => ({ getPrefs: () => ({ archivedSessions: [], extraProjects: [] }) }));
vi.mock("./paths", () => ({ sessionsDir: () => mocks.root, agentDir: () => mocks.agent }));
vi.mock("./session-pins", () => ({
	invalidatePinnedSessionIdsCache: vi.fn(),
	loadPinnedSessionIds: async () => new Set(),
	migrateSessionPins: async () => {},
}));

let dir: string;
let bucket: string;
beforeEach(async () => {
	stopWatchingSessions();
	mocks.onStat = null;
	mocks.broadcast.mockReset();
	dir = await mkdtemp(join(tmpdir(), "vomp-sessions-"));
	mocks.agent = join(dir, "agent");
	mocks.root = join(mocks.agent, "sessions");
	bucket = join(mocks.root, "project");
	await mkdir(bucket, { recursive: true });
	await writeFile(join(bucket, "chat.jsonl"), `${JSON.stringify({ type: "session", id: "s1", cwd: resolve(dir, "project") })}\n`);
});
afterEach(async () => {
	mocks.onStat = null;
	stopWatchingSessions();
	await rm(dir, { recursive: true, force: true });
});

describe("allSessions", () => {
	it("lists regular project buckets once and skips symlinked buckets", async () => {
		await symlink(bucket, join(mocks.root, "alias"), "junction");
		await symlink(join(dir, "missing"), join(mocks.root, "broken"), "junction");
		const sessions = await allSessions();
		expect(sessions.map(session => session.file)).toEqual([join(bucket, "chat.jsonl")]);
	});

	it("drops cached sessions when a regular bucket becomes a symlink", async () => {
		expect(await allSessions()).toHaveLength(1);
		await rm(bucket, { recursive: true });
		const outside = join(dir, "outside");
		await mkdir(outside);
		await writeFile(join(outside, "chat.jsonl"), `${JSON.stringify({ type: "session", id: "s2", cwd: "/other" })}\n`);
		await symlink(outside, bucket, "junction");
		expect(await allSessions()).toEqual([]);
	});

	it.each(["memory", "image", "skill", "user"])("recovers the first prompt beyond the head after a large %s entry", async kind => {
		const padding = "x".repeat(80 * 1024);
		const opening = kind === "memory" ? { type: "custom_message", customType: "memory-recall", content: padding }
			: kind === "skill" ? { type: "custom_message", customType: "skill-prompt", content: padding }
			: { type: "message", message: { role: "user", content: [{ type: "image", data: padding }] } };
		const prompt = kind === "user" ? `First prompt ${padding}` : "First prompt after the opening entry";
		await appendFile(join(bucket, "chat.jsonl"), [
			...(kind === "user" ? [] : [JSON.stringify(opening)]),
			JSON.stringify({ type: "message", message: { role: "user", content: prompt } }), "",
		].join("\n"));
		expect((await allSessions())[0]?.preview).toBe(prompt.slice(0, 240));
	});

	it("stops missing-preview recovery at the byte and line budgets", async () => {
		const user = `${JSON.stringify({ type: "message", message: { role: "user", content: "Beyond the scan budget" } })}\n`;
		const memory = (content: string) => `${JSON.stringify({ type: "custom_message", content })}\n`;
		await appendFile(join(bucket, "chat.jsonl"), memory("x".repeat(4 * 1024 * 1024)) + user);
		await writeFile(join(bucket, "lines.jsonl"), `${JSON.stringify({ type: "session", id: "s2", cwd: "/project" })}\n${memory("padding".repeat(3)).repeat(4096)}${user}`);
		expect((await allSessions()).every(session => session.preview === null)).toBe(true);
	});

	it("skips an oversized opening record within the scan budget", async () => {
		await appendFile(join(bucket, "chat.jsonl"), [
			JSON.stringify({ type: "custom_message", content: "x".repeat(2 * 1024 * 1024) }),
			JSON.stringify({ type: "message", message: { role: "user", content: "Prompt after the oversized record" } }), "",
		].join("\n"));
		expect((await allSessions())[0]?.preview).toBe("Prompt after the oversized record");
	});

	it("folds a continuation chain for saved navigation without substituting live room identities", async () => {
		const turn = (id: string, timestamp: string) => ({ type: "message", id, timestamp, message: { role: "user", content: id } });
		const root = join(bucket, "chat.jsonl");
		const middle = join(bucket, "middle.jsonl");
		const latest = join(bucket, "latest.jsonl");
		const first = turn("first", "2026-10-28T12:00:00.000Z");
		const second = turn("second", "2026-10-29T12:00:00.000Z");
		const save = (file: string, id: string, continuationOf: string | undefined, turns: unknown[]) =>
			writeFile(file, [JSON.stringify({ type: "session", id, cwd: "/project", continuationOf, timestamp: "2026-10-28T11:00:00.000Z" }), ...turns.map(item => JSON.stringify(item)), ""].join("\n"));
		await save(root, "s1", undefined, [first]);
		await save(middle, "s2", "s1", [first]);
		await save(latest, "s3", "s2", [first, second]);
		// Idle/exit writes to the old file do not make it the conversation's newest copy.
		await appendFile(root, `${JSON.stringify({ type: "session_exit", timestamp: "2026-10-30T12:00:00.000Z" })}\n`);
		await utimes(root, new Date(), new Date("2030-01-01"));
		const sessions = await allSessions();
		expect(sessions).toHaveLength(1);
		expect(sessions[0]).toMatchObject({ id: "s3", file: latest, previousSessionIds: expect.arrayContaining(["s1", "s2"]) });
		expect(await resolveSessionFile(root)).toBe(latest);
		expect(await findSessionFile("s1")).toBe(root);
		expect(await sessionSummary(middle)).toMatchObject({ id: "s3" });
		expect((await listProjects())[0]?.sessionCount).toBe(1);
	});

	it("sorts by the newest message you sent, across continuation copies and later replies", async () => {
		const line = (item: object) => `${JSON.stringify(item)}\n`;
		const asked = { type: "message", id: "u1", timestamp: "2026-10-28T12:00:00.000Z", message: { role: "user", content: "asked" } };
		const latest = join(bucket, "latest.jsonl");
		await writeFile(join(bucket, "chat.jsonl"), line({ type: "session", id: "s1", cwd: "/project", timestamp: "2026-10-28T11:00:00.000Z" }) + line(asked));
		// omp continued the chat much later, copying the earlier message with its own time.
		await writeFile(latest, line({ type: "session", id: "s2", cwd: "/project", continuationOf: "s1", timestamp: "2026-11-02T09:00:00.000Z" }) + line(asked));
		const when = async () => [(await allSessions())[0]?.lastPromptAt, (await listProjects())[0]?.lastActivity];
		expect(await when()).toEqual([Date.parse(asked.timestamp), Date.parse(asked.timestamp)]);
		await appendFile(latest, line({ type: "message", id: "a1", timestamp: "2026-11-02T09:05:00.000Z", message: { role: "assistant", content: "reply" } }));
		await utimes(latest, new Date(), new Date("2030-01-01"));
		expect(await when()).toEqual([Date.parse(asked.timestamp), Date.parse(asked.timestamp)]);
		await appendFile(latest, line({ type: "message", id: "u2", timestamp: "2026-11-02T09:10:00.000Z", message: { role: "user", content: "next" } }));
		await utimes(latest, new Date(), new Date("2030-01-02"));
		expect(await when()).toEqual([Date.parse("2026-11-02T09:10:00.000Z"), Date.parse("2026-11-02T09:10:00.000Z")]);
	});

	it("keeps a deliberate fork and an original that continued writing separate", async () => {
		const save = (name: string, header: object, ids: string[]) => writeFile(join(bucket, name), [
			JSON.stringify({ type: "session", cwd: "/project", ...header }),
			...ids.map((id, index) => JSON.stringify({ type: "message", id, timestamp: `2026-10-29T12:0${index}:00.000Z`, message: { role: "user", content: id } })), "",
		].join("\n"));
		await save("chat.jsonl", { id: "s1" }, ["shared", "original-later"]);
		await save("continued.jsonl", { id: "s2", continuationOf: "s1" }, ["shared"]);
		await save("fork.jsonl", { id: "fork", parentSession: "s1" }, ["shared"]);
		expect((await allSessions()).map(session => session.id).sort()).toEqual(["fork", "s1", "s2"]);
		expect(await resolveSessionFile(join(bucket, "chat.jsonl"))).toBe(join(bucket, "chat.jsonl"));
	});

	it("ignores idle eval-state snapshots when comparing continuation activity", async () => {
		const root = join(bucket, "chat.jsonl");
		await appendFile(root, `${JSON.stringify({ type: "message", id: "turn", timestamp: "2026-10-29T12:00:00.000Z", message: { role: "user", content: "hello" } })}\n`);
		await writeFile(join(bucket, "next.jsonl"), [
			JSON.stringify({ type: "session", id: "s2", cwd: "/project", continuationOf: "s1" }),
			JSON.stringify({ type: "message", id: "turn", timestamp: "2026-10-29T12:00:00.000Z", message: { role: "user", content: "hello" } }), "",
		].join("\n"));
		await appendFile(root, `${JSON.stringify({ type: "custom_message", id: "idle", customType: "eval-state-context", timestamp: "2030-01-01T00:00:00.000Z" })}\n`);
		expect((await allSessions()).map(session => session.id)).toEqual(["s2"]);
	});
	it("resolves continuation parents by directory as well as id", async () => {
		const other = join(mocks.root, "other");
		await mkdir(other);
		const duplicate = join(other, "same-id.jsonl");
		await writeFile(duplicate, `${JSON.stringify({ type: "session", id: "s1", cwd: "/other" })}\n`);
		const latest = join(bucket, "next.jsonl");
		await writeFile(latest, `${JSON.stringify({ type: "session", id: "s2", cwd: "/project", continuationOf: "s1", timestamp: "2030-01-01T00:00:00.000Z" })}\n`);
		const sessions = await allSessions();
		expect(sessions.map(session => session.file).sort()).toEqual([latest, duplicate].sort());
		expect(sessions.find(session => session.file === latest)?.previousSessionFiles).toEqual([join(bucket, "chat.jsonl")]);
		expect(await resolveSessionFile(duplicate)).toBe(duplicate);
	});

	it("excludes Chrome side-panel sessions tagged with origin chrome and tolerates non-string origins", async () => {
		await writeFile(join(bucket, "chrome.jsonl"), `${JSON.stringify({ type: "session", id: "chrome-1", cwd: "/project", origin: "chrome" })}\n`);
		await writeFile(join(bucket, "obj-origin.jsonl"), `${JSON.stringify({ type: "session", id: "obj-1", cwd: "/project", origin: { source: "api" } })}\n`);
		expect((await allSessions()).map(session => session.id).sort()).toEqual(["obj-1", "s1"]);
	});
});

async function tryFileSymlink(target: string, link: string): Promise<boolean> {
	try {
		await symlink(target, link);
		return true;
	} catch (error) {
		if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return false;
		throw error;
	}
}

describe("readSessionFile", () => {
	it("reads valid session and nested helper jsonl files inside sessionsDir", async () => {
		const mainChat = join(bucket, "chat.jsonl");
		expect(await readSessionFile(mainChat)).toContain('"id":"s1"');

		const helperDir = join(bucket, "chat");
		await mkdir(helperDir, { recursive: true });
		const helperFile = join(helperDir, "helper-1.jsonl");
		await writeFile(helperFile, '{"type":"session","id":"h1"}\n');
		expect(await readSessionFile(helperFile)).toBe('{"type":"session","id":"h1"}\n');
	});

	it("rejects outside paths, traversal, symlinks, non-jsonl files, non-strings, and oversized files", async () => {
		const outside = join(dir, "outside.jsonl");
		await writeFile(outside, '{"secret":true}\n');
		await writeFile(join(bucket, "notes.txt"), "not a session\n");
		await writeFile(join(bucket, "config.json"), "{}\n");

		const linkedBucket = join(mocks.root, "linked-bucket");
		await symlink(dir, linkedBucket, "junction");

		const rejected: unknown[] = [
			null,
			"",
			outside,
			`${bucket}${sep}..${sep}..${sep}outside.jsonl`,
			`${bucket}${sep}..${sep}project${sep}chat.jsonl`,
			join(linkedBucket, "outside.jsonl"),
			join(bucket, "notes.txt"),
			join(bucket, "config.json"),
		];
		for (const candidate of rejected) {
			await expect(readSessionFile(candidate as string)).rejects.toThrow();
		}

		const linkedSession = join(bucket, "escape.jsonl");
		if (await tryFileSymlink(outside, linkedSession)) {
			await expect(readSessionFile(linkedSession)).rejects.toThrow(/Symbolic links/i);
		}

		const huge = join(bucket, "huge.jsonl");
		await writeFile(huge, "");
		await truncate(huge, MAX_SESSION_READ_BYTES + 1);
		await expect(readSessionFile(huge)).rejects.toThrow(/limit/);
	});
});

describe("readPlanFile", () => {
	it("reads PLAN.md and custom *plan.md files under <bucket>/<session>/local without requiring a sibling jsonl", async () => {
		const localDir = join(bucket, "standalone-chat", "local");
		await mkdir(localDir, { recursive: true });
		const defaultPlan = join(localDir, "PLAN.md");
		const customPlan = join(localDir, "checkout-fix-plan.md");
		await writeFile(defaultPlan, "# Main Plan\n");
		await writeFile(customPlan, "# Custom Plan\n");

		expect(await readPlanFile(defaultPlan)).toBe("# Main Plan\n");
		expect(await readPlanFile(customPlan)).toBe("# Custom Plan\n");
	});

	it("rejects non-plan files, wrong depth, traversal, symlinks, non-strings, and oversized plans", async () => {
		const localDir = join(bucket, "chat1", "local");
		const nestedDir = join(localDir, "sub");
		const shallowLocal = join(mocks.root, "local");
		await mkdir(nestedDir, { recursive: true });
		await mkdir(shallowLocal, { recursive: true });

		const readme = join(localDir, "README.md");
		const notes = join(localDir, "plan.md.txt");
		const wrongDepth1 = join(shallowLocal, "PLAN.md");
		const wrongDepth2 = join(bucket, "PLAN.md");
		const wrongDepth3 = join(bucket, "chat1", "PLAN.md");
		const wrongDepth4 = join(nestedDir, "PLAN.md");
		const outside = join(dir, "PLAN.md");
		await writeFile(readme, "# Readme\n");
		await writeFile(notes, "notes\n");
		await writeFile(wrongDepth1, "# Shallow\n");
		await writeFile(wrongDepth2, "# Bucket\n");
		await writeFile(wrongDepth3, "# Session root\n");
		await writeFile(wrongDepth4, "# Too deep\n");
		await writeFile(outside, "# Outside\n");

		const linkedLocal = join(bucket, "chat2", "local");
		await mkdir(join(bucket, "chat2"), { recursive: true });
		await symlink(dir, linkedLocal, "junction");

		const rejected: unknown[] = [
			null,
			"",
			readme,
			notes,
			wrongDepth1,
			wrongDepth2,
			wrongDepth3,
			wrongDepth4,
			outside,
			`${localDir}${sep}..${sep}..${sep}..${sep}..${sep}PLAN.md`,
			`${localDir}${sep}..${sep}local${sep}PLAN.md`,
			join(linkedLocal, "PLAN.md"),
		];
		for (const candidate of rejected) {
			await expect(readPlanFile(candidate as string)).rejects.toThrow();
		}

		const linkedPlan = join(localDir, "escaped-plan.md");
		if (await tryFileSymlink(outside, linkedPlan)) {
			await expect(readPlanFile(linkedPlan)).rejects.toThrow(/Symbolic links/i);
		}

		const hugePlan = join(localDir, "huge-plan.md");
		await writeFile(hugePlan, "");
		await truncate(hugePlan, MAX_PLAN_READ_BYTES + 1);
		await expect(readPlanFile(hugePlan)).rejects.toThrow(/limit/);
	});
});

describe("incremental append tracking and sessionsSnapshot (A-10)", () => {
	it("updates byte-0 title slot and null preview on append, and falls back cleanly on truncation", async () => {
		const projectDir = join(dir, "proj-a");
		await mkdir(projectDir, { recursive: true });
		const padTitle = (title: string) => {
			const raw = JSON.stringify({ type: "title", title });
			return `${raw}${" ".repeat(Math.max(0, 120 - raw.length))}\n`;
		};
		const header = `${JSON.stringify({ type: "session", version: 3, id: "inc-1", cwd: projectDir, timestamp: "2026-12-10T10:00:00.000Z" })}\n`;
		const file = join(bucket, "inc-1.jsonl");
		await writeFile(file, padTitle("First Title") + header, "utf8");

		const initial = (await allSessions()).find(s => s.id === "inc-1");
		expect(initial).toMatchObject({ title: "First Title", preview: null });

		// Update byte-0 title in-place and append a late user message.
		const userLine = `${JSON.stringify({
			type: "message",
			id: "u1",
			timestamp: "2026-12-10T10:05:00.000Z",
			message: { role: "user", content: "Late preview text" },
		})}\n`;
		await writeFile(file, padTitle("Updated Title") + header + userLine, "utf8");
		const nextTime = new Date(Date.now() + 2000);
		await utimes(file, nextTime, nextTime);

		const updated = (await allSessions()).find(s => s.id === "inc-1");
		expect(updated).toMatchObject({
			title: "Updated Title",
			preview: "Late preview text",
			lastPromptAt: Date.parse("2026-12-10T10:05:00.000Z"),
		});

		// Truncate/rewrite back to a shorter file without the user message.
		const shortHeader = `${JSON.stringify({ type: "session", version: 3, id: "inc-1", cwd: projectDir, title: "Fallback Header Title", timestamp: "2026-12-10T10:00:00.000Z" })}\n`;
		await writeFile(file, shortHeader, "utf8");
		const laterTime = new Date(Date.now() + 4000);
		await utimes(file, laterTime, laterTime);

		const truncated = (await allSessions()).find(s => s.id === "inc-1");
		expect(truncated).toMatchObject({
			title: "Fallback Header Title",
			preview: null,
		});
	});

	it("returns coalesced projects, recent chats, and requested expanded-project lists in sessionsSnapshot", async () => {
		const projA = join(dir, "proj-snap-a");
		const projB = join(dir, "proj-snap-b");
		await mkdir(projA, { recursive: true });
		await mkdir(projB, { recursive: true });
		await writeFile(
			join(bucket, "a.jsonl"),
			`${JSON.stringify({ type: "session", id: "sa", cwd: projA, timestamp: "2030-12-10T11:00:00.000Z", title: "Alpha" })}\n`,
		);
		await writeFile(
			join(bucket, "b.jsonl"),
			`${JSON.stringify({ type: "session", id: "sb", cwd: projB, timestamp: "2030-12-10T12:00:00.000Z", title: "Beta" })}\n`,
		);

		const snap = await sessionsSnapshot([projA, "__proto__"], 2);
		expect(snap.projects.some(p => p.path === projA && p.exists)).toBe(true);
		expect(snap.projects.some(p => p.path === projB && p.exists)).toBe(true);
		expect(snap.recent).toHaveLength(2);
		expect(snap.recent.map(s => s.id)).toEqual(["sb", "sa"]);
		expect(snap.byProject[projA]?.map(s => s.id)).toEqual(["sa"]);
		expect(Object.hasOwn(snap.byProject, "__proto__")).toBe(false);
		expect(Object.hasOwn(snap.byProject, projB)).toBe(false);
	});

	it("recovers watcher after fresh install when agent and sessions directories appear later", async () => {
		const freshRoot = join(dir, "fresh-home");
		await mkdir(freshRoot, { recursive: true });
		mocks.agent = join(freshRoot, ".omp", "agent");
		mocks.root = join(mocks.agent, "sessions");
		expect(dirname(mocks.root)).toBe(mocks.agent);

		const listener = vi.fn();
		const unsubscribe = onSessionsChanged(listener);
		try {
			await watchSessions();
			expect(await allSessions()).toEqual([]);

			const newBucket = join(mocks.root, "--fresh--");
			await mkdir(newBucket, { recursive: true });
			const proj = join(dir, "fresh-proj");
			await mkdir(proj, { recursive: true });
			await writeFile(
				join(newBucket, "fresh-1.jsonl"),
				`${JSON.stringify({ type: "session", id: "fresh-1", cwd: proj, timestamp: "2026-12-10T12:00:00.000Z" })}\n`,
			);

			await vi.waitFor(() => {
				expect(mocks.broadcast).toHaveBeenCalledWith("sessions:changed", { cwd: null });
			}, { timeout: 3000 });
			expect(listener).toHaveBeenCalled();

			const found = await sessionsSnapshot([proj], 10);
			expect(found.byProject[proj]?.map(s => s.id)).toEqual(["fresh-1"]);
			markSessionsDirty();
		} finally {
			unsubscribe();
			stopWatchingSessions();
		}
	});

	it("promotes directly to recursive watcher when sessions root appears between isDirectory and findNearestExistingDir", async () => {
		const freshRoot = join(dir, "fresh-race-home");
		await mkdir(freshRoot, { recursive: true });
		mocks.agent = join(freshRoot, ".omp", "agent");
		mocks.root = join(mocks.agent, "sessions");
		const raceBucket = join(mocks.root, "--race--");
		const proj = join(dir, "race-proj");
		await mkdir(proj, { recursive: true });

		// Deterministically create `root` right after isDirectory(root) sees ENOENT and before findNearestExistingDir(root) runs.
		let injected = false;
		mocks.onStat = async (target, runActual) => {
			if (!injected && resolve(target) === resolve(mocks.root)) {
				try {
					return await runActual();
				} catch (error) {
					injected = true;
					await mkdir(raceBucket, { recursive: true });
					throw error;
				}
			}
			return runActual();
		};

		const listener = vi.fn();
		const unsubscribe = onSessionsChanged(listener);
		try {
			await watchSessions();
			expect(injected).toBe(true);

			// Promotion after the mid-check creation must emit sessions:changed on attach.
			await vi.waitFor(() => {
				expect(mocks.broadcast).toHaveBeenCalledWith("sessions:changed", { cwd: null });
			}, { timeout: 3000 });
			expect(listener).toHaveBeenCalled();

			// Verify the attached watcher is recursive on `root` (not a non-recursive ancestorWatcher) by writing inside a nested bucket.
			mocks.broadcast.mockClear();
			listener.mockClear();
			await writeFile(
				join(raceBucket, "race-1.jsonl"),
				`${JSON.stringify({ type: "session", id: "race-1", cwd: proj, timestamp: "2026-12-10T12:00:00.000Z" })}\n`,
			);

			await vi.waitFor(() => {
				expect(mocks.broadcast).toHaveBeenCalledWith("sessions:changed", { cwd: null });
			}, { timeout: 3000 });
			expect(listener).toHaveBeenCalled();

			const snap = await sessionsSnapshot([proj], 10);
			expect(snap.byProject[proj]?.map(s => s.id)).toEqual(["race-1"]);
		} finally {
			mocks.onStat = null;
			unsubscribe();
			stopWatchingSessions();
		}
	});
});



