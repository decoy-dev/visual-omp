import type { HostState } from "@shared/ipc";
import { describe, expect, it } from "vitest";
import { i18n } from "../i18n";
import { bulkCopy, closeCopy, quitCopy, rowCopy } from "../features/onboarding/quitCopy";
import { activeTurnWork, workInFlight } from "./chatWork";
import {
	activeScheduledCount,
	formatScheduledDue,
	parseScheduledPrompts,
	scheduledPromptsForDisplay,
	scheduledPromptsStateForDisplay,
} from "./scheduledPrompts";
import type { SessionView } from "./session";

function snapshotEntry(id: string, prompts: unknown[]) {
	return {
		type: "custom",
		id,
		parentId: null,
		timestamp: "2026-12-02T10:00:00Z",
		customType: "scheduled_prompts",
		data: { nextId: prompts.length + 1, prompts },
	};
}

function makeView(overrides: Partial<SessionView>): SessionView {
	return {
		mode: "live",
		host: {
			hostId: "h1",
			generation: 1,
			phase: "live",
			cwd: "/repo",
			link: null,
			sessionFile: "/sessions/a.jsonl",
			sessionId: "s1",
		} as unknown as HostState,
		guest: {
			phase: "live",
			endedReason: null,
			header: null,
			entries: [],
			state: null,
			agents: [],
			progress: new Map(),
			lifecycle: new Map(),
			stream: null,
			streamDone: true,
			activeTools: new Map(),
			backgroundTools: new Map(),
			working: false,
			awaitingAsyncWork: false,
			uiRequest: null,
			notices: [],
			readOnly: false,
			loading: null,
		} as unknown as SessionView["guest"],
		history: null,
		queue: [],
		sendingNow: [],
		inputHistory: [],
		working: false,
		workingSince: null,
		readOnly: false,
		follow: null,
		ownerUnverified: false,
		displayLeaf: null,
		carryover: null,
		strandedImages: false,
		error: null,
		...overrides,
	};
}

describe("scheduledPrompts", () => {
	it("uses the newest scheduled_prompts snapshot, filters malformed items and sorts by dueAt then id", () => {
		const entries = [
			snapshotEntry("e1", [
				{ id: 1, text: "Old prompt", dueAt: 5000, createdAt: 1000 },
			]),
			snapshotEntry("e2", [
				{ id: 4, text: "Later prompt", dueAt: 9000, createdAt: 2000 },
				{ id: 3, text: "Same time second", dueAt: 6000, createdAt: 2000 },
				{ id: 2, text: "Same time first", dueAt: 6000, createdAt: 2000 },
				{ id: 0, text: "Invalid id", dueAt: 5000, createdAt: 2000 },
				{ id: 5, text: "Bad dueAt", dueAt: Number.NaN, createdAt: 2000 },
			]),
		];
		expect(parseScheduledPrompts(entries)).toEqual([
			{ id: 2, text: "Same time first", dueAt: 6000, createdAt: 2000 },
			{ id: 3, text: "Same time second", dueAt: 6000, createdAt: 2000 },
			{ id: 4, text: "Later prompt", dueAt: 9000, createdAt: 2000 },
		]);

		// An empty newer snapshot clears prior scheduled prompts.
		expect(parseScheduledPrompts([...entries, snapshotEntry("e3", [])])).toEqual([]);
	});

	it("prefers live host-reported scheduled prompts, falls back to history before snapshot, and separates display from close guards", () => {
		const scheduledEntries = [snapshotEntry("e1", [{ id: 1, text: "Check deploy", dueAt: 10_000, createdAt: 1000 }])];

		// Live host with native-extension snapshot takes precedence over stale disk history.
		const liveCleared = makeView({
			host: { ...makeView({}).host!, scheduledPrompts: [] },
			history: { header: null, title: null, all: scheduledEntries, entries: [] },
		});
		expect(scheduledPromptsForDisplay(liveCleared)).toEqual([]);
		expect(activeScheduledCount(liveCleared)).toBe(0);
		expect(workInFlight(liveCleared)).toBeNull();

		const liveReported = makeView({
			host: { ...makeView({}).host!, scheduledPrompts: [{ id: 2, text: "Run smoke test", dueAt: 20_000, createdAt: 1500 }], scheduledPromptsTotal: 1 },
		});
		expect(scheduledPromptsForDisplay(liveReported)).toEqual([{ id: 2, text: "Run smoke test", dueAt: 20_000, createdAt: 1500 }]);
		expect(activeScheduledCount(liveReported)).toBe(1);
		expect(workInFlight(liveReported)).toEqual({ replying: false, helpers: 0, scheduled: 1 });
		// Idle scheduled prompts survive omp restarts and must not block restartStaleChats.
		expect(activeTurnWork(liveReported)).toBeNull();

		// Truncated native snapshot preserves the full scheduled count for guards, hover and omitted-row indication.
		const truncated = makeView({
			host: {
				...makeView({}).host!,
				scheduledPrompts: [{ id: 1, text: "First", dueAt: 20_000, createdAt: 1500 }],
				scheduledPromptsTotal: 55,
			},
		});
		expect(scheduledPromptsStateForDisplay(truncated)).toEqual({
			prompts: [{ id: 1, text: "First", dueAt: 20_000, createdAt: 1500 }],
			total: 55,
			omitted: 54,
		});
		expect(activeScheduledCount(truncated)).toBe(55);
		expect(workInFlight(truncated)).toEqual({ replying: false, helpers: 0, scheduled: 55 });

		// Before the first native snapshot arrives (`scheduledPrompts: undefined`), persisted history is read.
		const connecting = makeView({
			host: { ...makeView({}).host!, scheduledPrompts: undefined },
			history: { header: null, title: null, all: scheduledEntries, entries: [] },
		});
		expect(scheduledPromptsForDisplay(connecting)).toHaveLength(1);
		expect(activeScheduledCount(connecting)).toBe(1);

		// Stopped/history chat has no running omp timer: hidden from display and never blocks close.
		const stopped = makeView({
			mode: "history",
			host: null,
			guest: null,
			history: { header: null, title: null, all: scheduledEntries, entries: [] },
		});
		expect(scheduledPromptsForDisplay(stopped)).toEqual([]);
		expect(activeScheduledCount(stopped)).toBe(0);
		expect(workInFlight(stopped)).toBeNull();

		// Read-only followed chat owned by another omp window: visible in UI, but closing this tab stops nothing.
		const elsewhere = makeView({
			mode: "history",
			host: null,
			guest: null,
			readOnly: true,
			follow: { readable: true, error: null, ownership: "elsewhere" },
			history: { header: null, title: null, all: scheduledEntries, entries: [] },
		});
		expect(scheduledPromptsForDisplay(elsewhere)).toHaveLength(1);
		expect(activeScheduledCount(elsewhere)).toBe(0);
		expect(workInFlight(elsewhere)).toBeNull();

		// Read-only chat whose external omp closed ("free"): no active timer.
		const freed = makeView({
			...elsewhere,
			follow: { readable: true, error: null, ownership: "free" },
		});
		expect(scheduledPromptsForDisplay(freed)).toEqual([]);
		expect(activeScheduledCount(freed)).toBe(0);
	});

	it("formats due times cleanly across overdue, under a minute, minutes, hours and days", () => {
		const now = new Date("2026-12-02T10:00:00").getTime();
		const labels = {
			dueNow: "Due now",
			dueIn: (duration: string, clock: string) => `in ${duration} · ${clock}`,
		};
		expect(formatScheduledDue(now - 5_000, now, labels, "en-US")).toBe("Due now");
		expect(formatScheduledDue(now + 30_000, now, labels, "en-US")).toContain("in <1m ·");
		expect(formatScheduledDue(now + 15 * 60_000, now, labels, "en-US")).toContain("in 15m ·");
		expect(formatScheduledDue(now + 150 * 60_000, now, labels, "en-US")).toContain("in 2h 30m ·");
		expect(formatScheduledDue(now + 26 * 3_600_000, now, labels, "en-US")).toContain("in 1d 2h ·");
	});

	it("produces accurate close, quit, bulk and row warning copy when scheduled prompts are waiting", () => {
		const t = (key: string, opts?: { count?: number; values?: Record<string, unknown> }) =>
			i18n.t(`onboarding:${key}`, { count: opts?.count, ...opts?.values });

		const tabOnly = closeCopy({ replying: false, helpers: 0, scheduled: 1 });
		expect(t(tabOnly.title.key, tabOnly.title)).toBe("Close while a scheduled prompt is waiting?");
		expect(tabOnly.body.map(part => t(part.key, part)).join(" ")).toContain("reopening the saved chat won't run it until omp starts again");

		const tabBoth = closeCopy({ replying: true, helpers: 0, scheduled: 2 });
		expect(tabBoth.body.map(part => t(part.key, part)).join(" ")).toContain("2 scheduled prompts");

		const quitOnly = quitCopy([{ replying: false, helpers: 0, scheduled: 2 }], 0);
		expect(t(quitOnly.title.key, quitOnly.title)).toBe("Quit while scheduled prompts are waiting?");
		expect(quitOnly.body.map(part => t(part.key, part)).join(" ")).toContain("2 scheduled prompts were waiting");

		const bulk = bulkCopy("all", [{ replying: false, helpers: 0, scheduled: 1 }], 0, 3, true);
		expect(bulk.body.map(part => t(part.key, part)).join(" ")).toContain("1 scheduled prompt was waiting");

		expect(t(rowCopy({ replying: false, helpers: 0, scheduled: 1 }).key, rowCopy({ replying: false, helpers: 0, scheduled: 1 }))).toBe("1 scheduled prompt");
		expect(t(rowCopy({ replying: true, helpers: 0, scheduled: 2 }).key, rowCopy({ replying: true, helpers: 0, scheduled: 2 }))).toBe("Working, 2 scheduled");
		const helpersAndScheduled = rowCopy({ replying: false, helpers: 2, scheduled: 1 });
		expect(t(helpersAndScheduled.key, helpersAndScheduled)).toBe("2 helpers, 1 scheduled");
		const allThree = rowCopy({ replying: true, helpers: 1, scheduled: 3 });
		expect(t(allThree.key, allThree)).toBe("Working, 1 helper, 3 scheduled");
	});
});
