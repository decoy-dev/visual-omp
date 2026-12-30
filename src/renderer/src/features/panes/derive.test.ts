import type { SessionEntry, ToolResultMessage } from "@oh-my-pi/pi-wire";
import { describe, expect, it } from "vitest";
import type { ActiveTool, GuestSnapshot } from "../../collab/lib/client";
import {
	activityOf,
	backgroundJobs,
	chatOutputs,
	commandSummary,
	devServerUrls,
	editTotals,
	fileEdits,
	foldHelpers,
	type Helper,
	helpersAtWork,
	helpersByCall,
	helpersMayRun,
	helpersOf,
	helperJobSnapshots,
	isIntactBase64,
	latestTodo,
	madeCandidates,
	ompRunning,
	planChecklist,
	RECENT_HELPERS,
	runningHelpers,
	settleHelper,
	stabilizeHelpersByCall,
	stripAssignmentPreamble,
	todoChanges,
	todoCounts,
	todoUpdates,
	transcriptHelperStates,
	workSummary,
} from "./derive";
import { pinnedHelpers } from "./pinnedHelpers";

let seq = 0;
const base = () => ({ id: `e${++seq}`, parentId: null, timestamp: "2026-01-01T00:00:00Z" });

function call(id: string, name: string, args: Record<string, unknown>, timestamp = 0): SessionEntry {
	return {
		...base(),
		type: "message",
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id, name, arguments: args }],
			model: "m",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
			stopReason: "toolUse",
			timestamp,
		},
	};
}

function result(toolCallId: string, toolName: string, text: string, details?: unknown, isError = false, timestamp = 0): SessionEntry {
	return {
		...base(),
		type: "message",
		message: { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], details, isError, timestamp },
	};
}

describe("latestTodo", () => {
	it("uses the newest successful board and skips failed updates", () => {
		const entries = [
			call("t1", "todo", { op: "init" }),
			result("t1", "todo", "", { phases: [{ name: "Old", tasks: [{ content: "a", status: "pending" }] }] }),
			call("t2", "todo", { op: "done" }),
			result("t2", "todo", "", { phases: [{ name: "New", tasks: [{ content: "a", status: "completed" }, { content: "b", status: "weird" }] }] }),
			call("t3", "todo", { op: "bad" }),
			result("t3", "todo", "error", { phases: [] }, true),
		];
		expect(latestTodo(entries)).toEqual([
			{
				name: "New",
				tasks: [
					{ content: "a", status: "completed" },
					{ content: "b", status: "pending" },
				],
			},
		]);
	});

	it("recognizes todo calls made through a device write", () => {
		const entries = [
			call("t1", "write", { path: "xd://todo", content: "{}" }),
			result("t1", "write", "", { xdev: { mode: "execute", tool: "todo", args: {}, inner: { phases: [{ name: "P", tasks: [] }] } } }),
		];
		expect(latestTodo(entries)).toEqual([{ name: "P", tasks: [] }]);
	});

	it("is null when omp never made a checklist", () => {
		expect(latestTodo([call("b", "bash", { command: "ls" }), result("b", "bash", "x")])).toBeNull();
	});
});

describe("backgroundJobs", () => {
	it("retains folders and saved widgets without inventing a folder for a snapshot whose start is missing", () => {
		const widget = { title: "Build", headline: { text: "40 tests" }, blocks: [{ kind: "text", text: "Compiling" }] };
		const entries = [
			call("bash", "bash", { command: "make", cwd: "packages/ui", async: true }),
			result("bash", "bash", "started", { async: { jobId: "bg_1", state: "running" } }),
			result("poll", "job", "", { jobs: [{ id: "bg_1", type: "bash", status: "running", widget }, { id: "bg_2", type: "bash", status: "running", label: "npm test" }] }),
		];
		expect(backgroundJobs(entries, true, undefined, undefined, "/project")).toMatchObject([
			{ jobId: "bg_2", command: "npm test", cwd: null },
			{ jobId: "bg_1", cwd: "/project/packages/ui", widget: { title: "Build", headline: { text: "40 tests" } } },
		]);
	});

	it("reads live wait widgets and never revives a job already settled on disk", () => {
		const entries = [call("bash", "bash", { command: "make", async: true }), result("bash", "bash", "started", { async: { jobId: "bg_1", state: "running" } })];
		const tool: ActiveTool = { toolCallId: "wait", toolName: "wait", args: {}, startedAt: 0, partialResult: { details: { jobs: [{ id: "bg_1", type: "bash", status: "running", widget: { headline: { text: "50/100" }, blocks: [] } }] } } };
		const active = new Map([["wait", tool]]);
		expect(backgroundJobs(entries, true, active)[0]?.widget?.headline?.text).toBe("50/100");
		const settled = [...entries, result("poll", "job", "", { jobs: [{ id: "bg_1", type: "bash", status: "completed", widget: { headline: { text: "100/100" } } }] })];
		expect(backgroundJobs(settled, true, active)[0]).toMatchObject({ state: "completed", widget: { headline: { text: "100/100" } } });
	});

	it("tracks an async bash job from start to delivered result, running jobs first", () => {
		const entries: SessionEntry[] = [
			call("b1", "bash", { command: "npm run dev", async: true }),
			result("b1", "bash", "started", { async: { state: "running", jobId: "j1", type: "bash" } }),
			call("b2", "bash", { command: "npm test", async: true }),
			result("b2", "bash", "started", { async: { state: "running", jobId: "j2", type: "bash" } }),
			{ ...base(), type: "custom_message", customType: "async-result", content: "done", display: true, details: { jobs: [{ jobId: "j2" }] } },
		];
		expect(backgroundJobs(entries, true)).toMatchObject([
			{ jobId: "j1", command: "npm run dev", state: "running", output: "started" },
			{ jobId: "j2", command: "npm test", state: "completed" },
		]);
	});

	it("titles a job with the intent the model gave its call", () => {
		const entries: SessionEntry[] = [
			call("b1", "bash", { command: "npm run dist:mac 2>&1 | tail -25", async: true, i: "Building the macOS installers" }),
			result("b1", "bash", "started", { async: { state: "running", jobId: "bg_1", type: "bash" } }),
			call("b2", "bash", { command: "ls", async: true }),
			result("b2", "bash", "started", { async: { state: "running", jobId: "bg_2", type: "bash" } }),
		];
		expect(backgroundJobs(entries, true).map(job => [job.jobId, job.intent])).toEqual([
			["bg_2", null],
			["bg_1", "Building the macOS installers"],
		]);
	});
	it.each(["job", "wait"])("takes purposes from %s reports, preserving the command and old labels", toolName => {
		const entries = [result("poll", toolName, "", { jobs: [
			{ id: "bg_1", type: "bash", status: "running", label: "make", intent: "Building the installer" },
			{ id: "bg_2", type: "eval", status: "running", label: "print(results)", intent: "Summarizing the run" },
			{ id: "bg_old", type: "bash", status: "running", label: "npm test" },
		] })];
		expect(backgroundJobs(entries, true)).toMatchObject([
			{ jobId: "bg_old", command: "npm test", intent: null },
			{ jobId: "bg_2", command: "print(results)", intent: "Summarizing the run" },
			{ jobId: "bg_1", command: "make", intent: "Building the installer" },
		]);
	});

	it("retains a purpose across reports that omit it and reads purposes from live-only jobs", () => {
		const entries = [
			result("poll", "job", "", { jobs: [{ id: "bg_1", type: "bash", status: "running", label: "make", intent: "Building the installer" }] }),
			result("next", "wait", "", { jobs: [{ id: "bg_1", type: "bash", status: "running", label: "make" }] }),
		];
		const active: ActiveTool = { toolCallId: "wait", toolName: "wait", args: {}, startedAt: 0, partialResult: { details: { jobs: [
			{ id: "bg_2", type: "eval", status: "running", label: "print(results)", intent: "Summarizing the run" },
			{ id: "bg_old", type: "bash", status: "running", label: "npm test" },
		] } } };
		expect(backgroundJobs(entries, true, new Map([["wait", active]]))).toMatchObject([
			{ jobId: "bg_old", command: "npm test", intent: null },
			{ jobId: "bg_2", command: "print(results)", intent: "Summarizing the run" },
			{ jobId: "bg_1", command: "make", intent: "Building the installer" },
		]);
	});

	it("adds native captions only to running known jobs and never revives settled work", () => {
		const entries = [
			call("bash", "bash", { command: "make", async: true }),
			result("bash", "bash", "", { async: { jobId: "bg_1", state: "running" } }),
			call("eval", "eval", { code: "print(results)", async: true, i: "Summarizing the run" }),
			result("eval", "eval", "", { async: { jobId: "bg_2", state: "running", type: "eval" } }),
			result("poll", "job", "", { jobs: [{ id: "bg_done", type: "bash", label: "npm test", status: "completed" }] }),
		];
		const native = [
			{ id: "bg_1", intent: "Building the installer", caption: "Compiles the desktop bundle" },
			{ id: "bg_2", intent: null, caption: "Formats the collected results" },
			{ id: "bg_done", intent: "Old purpose", caption: "Stale caption" },
			{ id: "helper", intent: null, caption: "A helper is not a shell job" },
		];
		expect(backgroundJobs(entries, true, undefined, undefined, null, native)).toMatchObject([
			{ jobId: "bg_2", command: "print(results)", intent: "Summarizing the run", caption: "Formats the collected results" },
			{ jobId: "bg_1", intent: "Building the installer", caption: "Compiles the desktop bundle" },
			{ jobId: "bg_done", state: "completed", intent: null },
		]);
		expect(backgroundJobs(entries, false, undefined, undefined, null, native).every(job => !job.caption)).toBe(true);
		const settled = [...entries, result("done", "wait", "", { jobs: [{ id: "bg_2", type: "eval", status: "completed", resultText: "summary" }] })];
		expect(backgroundJobs(settled, true, undefined, undefined, null, native).find(job => job.jobId === "bg_2")).toMatchObject({ state: "completed", output: "summary" });
	});
	it("tracks eval jobs first seen only in an async-result delivery", () => {
		const entries: SessionEntry[] = [{ ...base(), type: "custom_message", customType: "async-result", display: true, content: "<system-notice>\nBackground job bg_eval has completed. Resume your work using the result below.\nFormatted results\n</system-notice>", details: { jobs: [{ jobId: "bg_eval", type: "eval", label: "print(results)", durationMs: 1200 }] } }];
		expect(backgroundJobs(entries, true)).toMatchObject([{ jobId: "bg_eval", command: "print(results)", state: "completed", output: "Formatted results", durationMs: 1200 }]);
	});

	it.each(["completed", "failed", "cancelled"] as const)("takes %s and final text from auto-backgrounded eval frames without an async argument", state => {
		const entries = [
			call("eval", "eval", { code: "print(results)", i: "Summarizing the run" }),
			result("eval", "eval", "started", { async: { jobId: "bg_eval", state: "running", type: "eval" } }),
		];
		const tool: ActiveTool = { toolCallId: "eval", toolName: "eval", args: { code: "print(results)" }, startedAt: 0, partialResult: {
			content: [{ type: "text", text: "Formatted results" }], details: { async: { jobId: "bg_eval", state, type: "eval" } },
		} };
		expect(backgroundJobs(entries, true, new Map(), new Map([["eval", tool]]))).toMatchObject([{ jobId: "bg_eval", command: "print(results)", intent: "Summarizing the run", state, output: "Formatted results" }]);
	});

	it("keeps a full report purpose when native metadata contains a bounded copy", () => {
		const intent = "Analyzing the recorded results. ".repeat(100);
		const entries = [result("poll", "job", "", { jobs: [{ id: "bg_1", type: "bash", status: "running", label: "make", intent }] })];
		expect(backgroundJobs(entries, true, undefined, undefined, null, [{ id: "bg_1", intent: intent.slice(0, 2048), caption: null }])[0]?.intent).toBe(intent.trim());
	});

	it("takes failure and output from job polls", () => {
		const entries = [
			call("b1", "bash", { command: "make", async: true }),
			result("b1", "bash", "started", { async: { state: "running", jobId: "j1", type: "bash" } }),
			call("p", "job", { poll: ["j1"] }),
			result("p", "job", "", { jobs: [{ id: "j1", status: "failed", errorText: "boom" }, { id: "other", status: "running" }] }),
		];
		expect(backgroundJobs(entries, true)).toMatchObject([{ jobId: "j1", command: "make", state: "failed", output: "boom" }]);
	});

	it("shows streaming output of a job started in the background, not foreground commands", () => {
		const tool = (args: Record<string, unknown>, jobId: string): ActiveTool => ({
			toolCallId: jobId,
			toolName: "bash",
			args,
			startedAt: 0,
			partialResult: { details: { output: "listening", async: { state: "running", jobId } } },
		});
		const active = new Map([
			["a", tool({ command: "vite", async: true }, "ja")],
			["b", tool({ command: "npm test" }, "jb")],
		]);
		expect(backgroundJobs([], true, active)).toMatchObject([{ jobId: "ja", command: "vite", state: "running", output: "listening" }]);
	});

	it("tracks omp 19.4.10+ backgrounded bash frames without args.async while ignoring active foreground bash frames", () => {
		const entries = [
			call("b1", "bash", { command: "npm run dev &" }),
			result("b1", "bash", "started", { async: { jobId: "bg_1", state: "running", type: "bash" } }),
		];
		const streaming: ActiveTool = {
			toolCallId: "b1",
			toolName: "bash",
			args: { command: "npm run dev &" },
			startedAt: 200,
			partialResult: { details: { output: "listening on 5173", async: { jobId: "bg_1", state: "running", type: "bash" } } },
		};
		expect(backgroundJobs(entries, true, new Map(), new Map([["b1", streaming]]))).toMatchObject([
			{ jobId: "bg_1", command: "npm run dev &", state: "running", output: "listening on 5173", toolCallId: "b1" },
		]);

		const completed: ActiveTool = {
			...streaming,
			partialResult: { details: { output: "done", async: { jobId: "bg_1", state: "completed", type: "bash" } } },
		};
		expect(backgroundJobs(entries, true, new Map(), new Map([["b1", completed]]))).toMatchObject([
			{ jobId: "bg_1", state: "completed", output: "done", toolCallId: "b1" },
		]);

		// An active foreground bash call from a newer process must not hijack an earlier process's bg_1.
		const oldEntries = [
			call("old1", "bash", { command: "old job &" }, 1_000),
			result("old1", "bash", "started", { async: { jobId: "bg_1", state: "running", type: "bash" } }, false, 1_000),
		];
		const foregroundNew: ActiveTool = {
			toolCallId: "fg1",
			toolName: "bash",
			args: { command: "npm test" },
			startedAt: 10_000,
			partialResult: { details: { output: "running tests", async: { jobId: "bg_1", state: "running", type: "bash" } } },
		};
		expect(backgroundJobs(oldEntries, true, new Map([["fg1", foregroundNew]]), new Map(), null, undefined, 5_000)).toMatchObject([
			{ jobId: "bg_1", command: "old job &", state: "cancelled" },
		]);

		// Empty-entries backgroundTools bash frame without args.async isolates the fromBackground branch.
		expect(backgroundJobs([], true, new Map(), new Map([["b1", streaming]]))).toMatchObject([
			{ jobId: "bg_1", command: "npm run dev &", state: "running", output: "listening on 5173", toolCallId: "b1" },
		]);

		// A newer process's backgroundTools bash frame without args.async legitimately supersedes an earlier process's bg_1.
		const bgNew: ActiveTool = {
			toolCallId: "bg2",
			toolName: "bash",
			args: { command: "vite &" },
			startedAt: 10_000,
			partialResult: { details: { output: "ready", async: { jobId: "bg_1", state: "running", type: "bash" } } },
		};
		expect(backgroundJobs(oldEntries, true, new Map(), new Map([["bg2", bgNew]]), null, undefined, 5_000)).toMatchObject([
			{ jobId: "bg_1", command: "vite &", state: "running", output: "ready", toolCallId: "bg2" },
			{ jobId: "bg_1", command: "old job &", state: "cancelled" },
		]);

		// A backgroundTools update without record args still updates output and terminal state while keeping saved command text.
		const noArgsUpdate: ActiveTool = {
			toolCallId: "b1",
			toolName: "bash",
			args: undefined,
			startedAt: 200,
			partialResult: { details: { output: "finished cleanly", async: { jobId: "bg_1", state: "completed", type: "bash" } } },
		};
		expect(backgroundJobs(entries, true, new Map(), new Map([["b1", noArgsUpdate]]))).toMatchObject([
			{ jobId: "bg_1", command: "npm run dev &", state: "completed", output: "finished cleanly", toolCallId: "b1" },
		]);

		// Transient duplication of one toolCallId across activeTools and backgroundTools (where both frames
		// match startedJob) attributes reportOwner once and prefers the newer backgroundTools frame in exited-job reuse.
		const activeStale: ActiveTool = {
			toolCallId: "bg2",
			toolName: "bash",
			args: { command: "vite &", async: true },
			startedAt: 10_000,
			partialResult: { details: { output: "stale active", async: { jobId: "bg_1", state: "running", type: "bash" } } },
		};
		const bgFresh: ActiveTool = {
			...activeStale,
			partialResult: { details: { output: "fresh background", async: { jobId: "bg_1", state: "running", type: "bash" } } },
		};
		const reportedEntries = [
			call("w1", "wait", {}, 10_500),
			result("w1", "wait", "", { jobs: [{ id: "bg_1", type: "bash", status: "completed", resultText: "final" }] }, false, 10_500),
		];
		expect(backgroundJobs(reportedEntries, true, new Map([["bg2", activeStale]]), new Map([["bg2", bgFresh]]), null, undefined, 5_000)).toMatchObject([
			{ jobId: "bg_1", state: "completed", output: "final", toolCallId: "bg2" },
		]);
		const reused = backgroundJobs(oldEntries, true, new Map([["bg2", activeStale]]), new Map([["bg2", bgFresh]]), null, undefined, 5_000);
		expect(reused).toHaveLength(2);
		expect(reused).toMatchObject([
			{ jobId: "bg_1", command: "vite &", state: "running", output: "fresh background", toolCallId: "bg2" },
			{ jobId: "bg_1", command: "old job &", state: "cancelled" },
		]);
	});

	it("reads omp 19.4.10+ bash onUpdate content without details.output and published details.backgroundJobs children", () => {
		// Producer-shaped promoted bash job: omp's bash.ts strips `output` from `onUpdate` details and sends text in `content`.
		const promotedEntries = [
			call("p1", "bash", { command: "npm run build" }, 10_000),
			result("p1", "bash", "Background job bg_1 started (promoted after 60s).", { async: { jobId: "bg_1", state: "running", type: "bash" } }, false, 10_000),
		];
		const runningContentOnly: ActiveTool = {
			toolCallId: "p1",
			toolName: "bash",
			args: { command: "npm run build" },
			startedAt: 10_000,
			partialResult: {
				content: [{ type: "text", text: "compiling 12 files..." }],
				details: { async: { jobId: "bg_1", state: "running", type: "bash" } },
			},
		};
		expect(backgroundJobs(promotedEntries, true, new Map(), new Map([["p1", runningContentOnly]]))).toMatchObject([
			{ jobId: "bg_1", command: "npm run build", state: "running", output: "compiling 12 files...", toolCallId: "p1" },
		]);
		const completedContentOnly: ActiveTool = {
			...runningContentOnly,
			partialResult: {
				content: [{ type: "text", text: "dist/app.js built in 4.2s" }],
				details: { async: { jobId: "bg_1", state: "completed", type: "bash" } },
			},
		};
		expect(backgroundJobs(promotedEntries, true, new Map(), new Map([["p1", completedContentOnly]]))).toMatchObject([
			{ jobId: "bg_1", command: "npm run build", state: "completed", output: "dist/app.js built in 4.2s", toolCallId: "p1" },
		]);

		// Cross-process reuse with content-only bash frame preserves the final content text on the new process's row.
		const priorEntries = [
			call("old1", "bash", { command: "old build" }, 1_000),
			result("old1", "bash", "started", { async: { jobId: "bg_1", state: "running", type: "bash" } }, false, 1_000),
		];
		expect(backgroundJobs(priorEntries, true, new Map(), new Map([["p1", completedContentOnly]]), null, undefined, 5_000)).toMatchObject([
			{ jobId: "bg_1", command: "npm run build", state: "completed", output: "dist/app.js built in 4.2s", toolCallId: "p1" },
			{ jobId: "bg_1", command: "old build", state: "cancelled" },
		]);

		// Producer-shaped completed foreground bash parent publishing `cmd &` children via `details.backgroundJobs` (no poll yet).
		const parentEntries = [
			call("c1", "bash", { command: "npm run dev &\ntail -f app.log &" }, 10_000),
			result(
				"c1",
				"bash",
				"Background jobs started:\n- bg_1: npm run dev\n- bg_2: tail -f app.log",
				{
					wallTimeNoticeEmitted: false,
					cwd: "/repo/app",
					backgroundJobs: [
						{ id: "bg_1", token: 1, label: "npm run dev", pid: 4101, observeOnly: false, streams: true },
						{ id: "bg_2", token: 2, label: "tail -f app.log", pid: 4102, observeOnly: false, streams: true },
					],
				},
				false,
				10_000,
			),
		];
		expect(backgroundJobs(parentEntries, true)).toMatchObject([
			{ jobId: "bg_2", command: "tail -f app.log", cwd: "/repo/app", state: "running", output: "", startedAt: 10_000, toolCallId: "c1" },
			{ jobId: "bg_1", command: "npm run dev", cwd: "/repo/app", state: "running", output: "", startedAt: 10_000, toolCallId: "c1" },
		]);
		// Published children stop cleanly when omp is no longer live or when an earlier process ended.
		expect(backgroundJobs(parentEntries, false).map(job => [job.jobId, job.state])).toEqual([
			["bg_2", "cancelled"],
			["bg_1", "cancelled"],
		]);
		// An active foreground bash call from a newer process must not hijack an earlier process's published bg_1.
		const fgNew: ActiveTool = {
			toolCallId: "fg9",
			toolName: "bash",
			args: { command: "echo hi" },
			startedAt: 20_000,
			partialResult: { content: [{ type: "text", text: "hi" }], details: { async: { jobId: "bg_1", state: "running", type: "bash" } } },
		};
		expect(backgroundJobs(parentEntries, true, new Map([["fg9", fgNew]]), new Map(), null, undefined, 15_000)).toMatchObject([
			{ jobId: "bg_2", command: "tail -f app.log", state: "cancelled" },
			{ jobId: "bg_1", command: "npm run dev", state: "cancelled" },
		]);
		// A newer process publishing bg_1 archives the earlier process's published bg_1 cleanly.
		const reusedParentEntries = [
			...parentEntries,
			call("c2", "bash", { command: "vite &" }, 20_000),
			result("c2", "bash", "started", { backgroundJobs: [{ id: "bg_1", token: 1, label: "vite", observeOnly: false, streams: true }] }, false, 20_000),
		];
		expect(backgroundJobs(reusedParentEntries, true, new Map(), new Map(), null, undefined, 15_000)).toMatchObject([
			{ jobId: "bg_1", command: "vite", state: "running", startedAt: 20_000, toolCallId: "c2" },
			{ jobId: "bg_2", command: "tail -f app.log", state: "cancelled", startedAt: 10_000 },
			{ jobId: "bg_1", command: "npm run dev", state: "cancelled", startedAt: 10_000 },
		]);

		// Completed wait report arriving before the parent's `details.backgroundJobs` result must not revert to running,
		// including when an earlier process already used the same `bg_1` id.
		const waitBeforeParentEntries = [
			call("old0", "bash", { command: "old job", cwd: "/repo/old" }, 1_000),
			result("old0", "bash", "old launch", { cwd: "/repo/old", async: { jobId: "bg_1", state: "running", type: "bash" } }, false, 1_000),
			call("w0", "wait", {}, 10_200),
			result("w0", "wait", "", { jobs: [{ id: "bg_1", type: "bash", status: "completed", resultText: "built ok\nCommand exited with code 0", durationMs: 420 }] }, false, 10_200),
			call("c3", "bash", { command: "npm run build &" }, 10_000),
			result("c3", "bash", "started", { cwd: "/repo/pkg", backgroundJobs: [{ id: "bg_1", token: 1, label: "npm run build", observeOnly: false, streams: true }] }, false, 10_300),
		];
		expect(backgroundJobs(waitBeforeParentEntries, true, new Map(), new Map(), "/repo", undefined, 5_000)).toMatchObject([
			{ jobId: "bg_1", command: "npm run build", cwd: "/repo/pkg", state: "completed", output: "built ok\nCommand exited with code 0", durationMs: 420, exitCode: 0, startedAt: 10_000, toolCallId: "c3" },
			{ jobId: "bg_1", command: "old job", cwd: "/repo/old", state: "cancelled", startedAt: 1_000, toolCallId: "old0" },
		]);

		// Variant where the earlier process's bg_1 was known only from a poll (`startedAt: null`):
		// archiving before applying the new process's wait keeps both rows distinct.
		const reportOnlyEarlierEntries = [
			call("wOld", "wait", {}, 1_000),
			result("wOld", "wait", "", { jobs: [{ id: "bg_1", type: "bash", label: "old poll job", status: "failed", errorText: "old boom\nCommand exited with code 2" }] }, false, 1_000),
			call("wNew", "wait", {}, 10_200),
			result("wNew", "wait", "", { jobs: [{ id: "bg_1", type: "bash", status: "completed", resultText: "built ok\nCommand exited with code 0", durationMs: 420 }] }, false, 10_200),
			call("c4", "bash", { command: "npm run build &" }, 10_000),
			result("c4", "bash", "started", { cwd: "/repo/pkg", backgroundJobs: [{ id: "bg_1", token: 1, label: "npm run build", observeOnly: false, streams: true }] }, false, 10_300),
		];
		expect(backgroundJobs(reportOnlyEarlierEntries, true, new Map(), new Map(), "/repo", undefined, 5_000)).toMatchObject([
			{ jobId: "bg_1", command: "npm run build", cwd: "/repo/pkg", state: "completed", output: "built ok\nCommand exited with code 0", durationMs: 420, exitCode: 0, startedAt: 10_000, toolCallId: "c4" },
			{ jobId: "bg_1", command: "old poll job", state: "failed", output: "old boom\nCommand exited with code 2", exitCode: 2 },
		]);

		// Across a recorded session_exit (even without processStartedAt), a newly published child starts running
		// with empty output instead of inheriting the exited job's failure and output.
		const exitBoundaryEntries: SessionEntry[] = [
			call("oldFail", "bash", { command: "broken server &" }, 1_000),
			result("oldFail", "bash", "started", { async: { jobId: "bg_1", state: "running", type: "bash" } }, false, 1_000),
			call("wFail", "wait", {}, 1_500),
			result("wFail", "wait", "", { jobs: [{ id: "bg_1", type: "bash", status: "failed", errorText: "crash\nCommand exited with code 1" }] }, false, 1_500),
			{ ...base(), type: "custom", customType: "session_exit", data: { reason: "exit" } } as unknown as SessionEntry,
			call("c5", "bash", { command: "vite &" }, 3_000),
			result("c5", "bash", "started", { cwd: "/repo/web", backgroundJobs: [{ id: "bg_1", token: 1, label: "vite", observeOnly: false, streams: true }] }, false, 3_100),
		];
		expect(backgroundJobs(exitBoundaryEntries, true, new Map(), new Map(), "/repo")).toMatchObject([
			{ jobId: "bg_1", command: "vite", cwd: "/repo/web", state: "running", output: "", exitCode: null, startedAt: 3_000, toolCallId: "c5" },
			{ jobId: "bg_1", command: "broken server &", state: "failed", output: "crash\nCommand exited with code 1", exitCode: 1, toolCallId: "oldFail" },
		]);

		// Reused job ID with an old bg_1, a new saved bg_1 (distinct command and folder), and a content-only update without args
		// preserves the current saved job's command and folder instead of falling back to empty command and chat cwd.
		const reusedSavedEntries = [
			call("old1", "bash", { command: "old build", cwd: "/repo/old" }, 1_000),
			result("old1", "bash", "old launch", { cwd: "/repo/old", async: { jobId: "bg_1", state: "running", type: "bash" } }, false, 1_000),
			call("new1", "bash", { command: "npm run pkg-test", cwd: "/repo/pkg-a" }, 10_000),
			result("new1", "bash", "new launch", { cwd: "/repo/pkg-a", async: { jobId: "bg_1", state: "running", type: "bash" } }, false, 10_000),
		];
		const noArgsContentOnly: ActiveTool = {
			toolCallId: "new1",
			toolName: "bash",
			args: undefined,
			startedAt: 10_000,
			partialResult: {
				content: [{ type: "text", text: "12 tests passed" }],
				details: { async: { jobId: "bg_1", state: "completed", type: "bash" } },
			},
		};
		expect(backgroundJobs(reusedSavedEntries, true, new Map(), new Map([["new1", noArgsContentOnly]]), "/repo", undefined, 5_000)).toMatchObject([
			{ jobId: "bg_1", command: "npm run pkg-test", cwd: "/repo/pkg-a", state: "completed", output: "12 tests passed", toolCallId: "new1" },
			{ jobId: "bg_1", command: "old build", cwd: "/repo/old", state: "cancelled", toolCallId: "old1" },
		]);
	});

	it("preserves an earlier report-only job when a newer process reuses its id via start then report", () => {
		const waitThenAsyncStart: SessionEntry[] = [
			call("wOld", "wait", {}, 1_000),
			result("wOld", "wait", "", { jobs: [{ id: "bg_1", type: "bash", label: "old poll job", status: "failed", errorText: "old boom\nCommand exited with code 2" }] }, false, 1_000),
			call("newAsync", "bash", { command: "npm test", async: true }, 10_000),
			result("newAsync", "bash", "started", { async: { jobId: "bg_1", state: "running", type: "bash" } }, false, 10_000),
			call("wNew", "wait", {}, 10_500),
			result("wNew", "wait", "", { jobs: [{ id: "bg_1", type: "bash", status: "completed", resultText: "all green\nCommand exited with code 0", durationMs: 500 }] }, false, 10_500),
		];
		expect(backgroundJobs(waitThenAsyncStart, true, new Map(), new Map(), "/repo", undefined, 5_000)).toMatchObject([
			{ jobId: "bg_1", command: "npm test", state: "completed", output: "all green\nCommand exited with code 0", durationMs: 500, exitCode: 0, startedAt: 10_000, toolCallId: "newAsync" },
			{ jobId: "bg_1", command: "old poll job", state: "failed", output: "old boom\nCommand exited with code 2", exitCode: 2 },
		]);

		const deliveredThenAsyncStart: SessionEntry[] = [
			{
				...base(),
				timestamp: new Date(1_000).toISOString(),
				type: "custom_message",
				customType: "async-result",
				content: "<system-notice>\nBackground job bg_1 has completed. Resume your work using the result below.\nold delivery fail\nCommand exited with code 3\n</system-notice>",
				display: true,
				details: { jobs: [{ jobId: "bg_1", type: "bash", label: "old delivered job", durationMs: 120 }] },
			} as unknown as SessionEntry,
			call("newAsync2", "bash", { command: "npm run lint", async: true }, 10_000),
			result("newAsync2", "bash", "started", { async: { jobId: "bg_1", state: "running", type: "bash" } }, false, 10_000),
			{
				...base(),
				timestamp: new Date(10_500).toISOString(),
				type: "custom_message",
				customType: "async-result",
				content: "<system-notice>\nBackground job bg_1 has completed. Resume your work using the result below.\nlint passed\n</system-notice>",
				display: true,
				details: { jobs: [{ jobId: "bg_1", type: "bash", label: "npm run lint", durationMs: 300 }] },
			} as unknown as SessionEntry,
		];
		expect(backgroundJobs(deliveredThenAsyncStart, true, new Map(), new Map(), "/repo", undefined, 5_000)).toMatchObject([
			{ jobId: "bg_1", command: "npm run lint", state: "completed", output: "lint passed", durationMs: 300, startedAt: 10_000, toolCallId: "newAsync2" },
			{ jobId: "bg_1", command: "old delivered job", state: "failed", output: "old delivery fail\nCommand exited with code 3", durationMs: 120, exitCode: 3 },
		]);
	});

	it("archives each process separately across repeated session_exit boundaries without processStartedAt", () => {
		const exitRecord = { ...base(), type: "custom", customType: "session_exit", data: { reason: "exit" } } as unknown as SessionEntry;
		const entries: SessionEntry[] = [
			call("p1", "bash", { command: "first server", async: true }, 1_000),
			result("p1", "bash", "first launch", { async: { jobId: "bg_1", state: "running", type: "bash" } }, false, 1_000),
			call("w1", "wait", {}, 1_200),
			result("w1", "wait", "", { jobs: [{ id: "bg_1", type: "bash", status: "completed", resultText: "first ok\nCommand exited with code 0", durationMs: 200 }] }, false, 1_200),
			exitRecord,
			call("p2", "bash", { command: "second server", async: true }, 2_000),
			result("p2", "bash", "second launch", { async: { jobId: "bg_1", state: "running", type: "bash" } }, false, 2_000),
			call("w2", "wait", {}, 2_400),
			result("w2", "wait", "", { jobs: [{ id: "bg_1", type: "bash", status: "failed", errorText: "second crash\nCommand exited with code 1", durationMs: 400 }] }, false, 2_400),
			exitRecord,
			call("p3", "bash", { command: "third server", async: true }, 3_000),
			result("p3", "bash", "third launch", { async: { jobId: "bg_1", state: "running", type: "bash" } }, false, 3_000),
		];
		expect(backgroundJobs(entries, true, new Map(), new Map(), "/repo")).toMatchObject([
			{ jobId: "bg_1", command: "third server", state: "running", output: "third launch", toolCallId: "p3" },
			{ jobId: "bg_1", command: "second server", state: "failed", output: "second crash\nCommand exited with code 1", exitCode: 1, toolCallId: "p2" },
			{ jobId: "bg_1", command: "first server", state: "completed", output: "first ok\nCommand exited with code 0", exitCode: 0, toolCallId: "p1" },
		]);
	});

	it("preserves saved output when a same-process status-only poll omits resultText under processStartedAt", () => {
		const entries: SessionEntry[] = [
			call("old1", "bash", { command: "npm run build", async: true }, 1_000),
			result("old1", "bash", "initial build output", { async: { jobId: "bg_1", state: "running", type: "bash" } }, false, 1_000),
			call("w1", "wait", {}, 2_000),
			result("w1", "wait", "", { jobs: [{ id: "bg_1", type: "bash", status: "completed", durationMs: 900 }] }, false, 2_000),
		];
		expect(backgroundJobs(entries, true, new Map(), new Map(), "/repo", undefined, 5_000)).toMatchObject([
			{ jobId: "bg_1", command: "npm run build", state: "completed", output: "initial build output", durationMs: 900, toolCallId: "old1" },
		]);
	});

	it("keeps a reused job identified only by a current live wait poll without assigning a launch owner", () => {
		const entries: SessionEntry[] = [
			call("old1", "bash", { command: "old watcher", async: true }, 1_000),
			result("old1", "bash", "old launch", { async: { jobId: "bg_1", state: "running", type: "bash" } }, false, 1_000),
		];
		const livePoll: ActiveTool = {
			toolCallId: "wait-live",
			toolName: "wait",
			args: {},
			startedAt: 10_000,
			partialResult: {
				details: {
					jobs: [{ id: "bg_1", type: "bash", status: "running", label: "new watcher", resultText: "watching..." }],
				},
			},
		};
		const jobs = backgroundJobs(entries, true, new Map([["wait-live", livePoll]]), new Map(), "/repo", undefined, 5_000);
		expect(jobs).toMatchObject([
			{ jobId: "bg_1", command: "new watcher", state: "running", output: "watching..." },
			{ jobId: "bg_1", command: "old watcher", state: "cancelled", output: "old launch", toolCallId: "old1" },
		]);
		expect(jobs[0]?.toolCallId).toBeUndefined();
		expect(workSummary(null, [], jobs).jobsRunning).toBe(1);

		// When a saved poll already settled the reused job and a current live wait frame also lists it
		// with no launch frame, both rows remain, saved output is preserved, and toolCallId stays undefined.
		const savedCompletedWithLivePoll: SessionEntry[] = [
			...entries,
			call("wDone", "wait", {}, 10_200),
			result("wDone", "wait", "", { jobs: [{ id: "bg_1", type: "bash", label: "new watcher", status: "completed", resultText: "saved final output", durationMs: 320 }] }, false, 10_200),
		];
		const confirmed = backgroundJobs(savedCompletedWithLivePoll, true, new Map([["wait-live", livePoll]]), new Map(), "/repo", undefined, 5_000);
		expect(confirmed).toMatchObject([
			{ jobId: "bg_1", command: "new watcher", state: "completed", output: "saved final output", durationMs: 320 },
			{ jobId: "bg_1", command: "old watcher", state: "cancelled", output: "old launch", toolCallId: "old1" },
		]);
		expect(confirmed[0]?.toolCallId).toBeUndefined();
		expect(workSummary(null, [], confirmed).jobsRunning).toBe(0);

		// A later running launch (startedAt 11_000 > saved completion at 10_200) must stay running
		// and must not inherit the earlier saved completion or output even when a live wait frame confirms bg_1.
		const laterLaunch: ActiveTool = {
			toolCallId: "later1",
			toolName: "bash",
			args: { command: "later watcher", async: true },
			startedAt: 11_000,
			partialResult: {
				content: [{ type: "text", text: "fresh stream" }],
				details: { async: { jobId: "bg_1", state: "running", type: "bash" } },
			},
		};
		const withLaterLaunch = backgroundJobs(savedCompletedWithLivePoll, true, new Map([["wait-live", livePoll]]), new Map([["later1", laterLaunch]]), "/repo", undefined, 5_000);
		expect(withLaterLaunch).toMatchObject([
			{ jobId: "bg_1", command: "later watcher", state: "running", output: "fresh stream", toolCallId: "later1" },
			{ jobId: "bg_1", command: "old watcher", state: "cancelled", output: "old launch", toolCallId: "old1" },
		]);
		expect(withLaterLaunch[0]?.output).not.toContain("saved final output");
		expect(workSummary(null, [], withLaterLaunch).jobsRunning).toBe(1);

		// When an active wait frame reports the reused job completed while backgroundTools retains a stale
		// running launch frame (and no saved poll exists), reconciliation keeps the live terminal result.
		const completedLivePoll: ActiveTool = {
			toolCallId: "wait-done",
			toolName: "wait",
			args: {},
			startedAt: 10_200,
			partialResult: {
				details: {
					jobs: [{ id: "bg_1", type: "bash", status: "completed", label: "new watcher", resultText: "live poll finished\nCommand exited with code 0" }],
				},
			},
		};
		const staleRunningLaunch: ActiveTool = {
			toolCallId: "new1",
			toolName: "bash",
			args: { command: "new watcher", async: true },
			startedAt: 10_000,
			partialResult: {
				content: [{ type: "text", text: "still running..." }],
				details: { async: { jobId: "bg_1", state: "running", type: "bash" } },
			},
		};
		const liveTerminated = backgroundJobs(entries, true, new Map([["wait-done", completedLivePoll]]), new Map([["new1", staleRunningLaunch]]), "/repo", undefined, 5_000);
		expect(liveTerminated).toMatchObject([
			{ jobId: "bg_1", command: "new watcher", state: "completed", output: "live poll finished\nCommand exited with code 0", exitCode: 0, toolCallId: "new1" },
			{ jobId: "bg_1", command: "old watcher", state: "cancelled", output: "old launch", toolCallId: "old1" },
		]);
		expect(workSummary(null, [], liveTerminated).jobsRunning).toBe(0);

		// When a later launch already has a saved running start (startedAt 11_000), an earlier terminal
		// live wait poll (startedAt 10_200) must not overwrite it or drop jobsRunning to 0.
		const savedLaterStart: SessionEntry[] = [
			...entries,
			call("later1", "bash", { command: "later watcher", async: true }, 11_000),
			result("later1", "bash", "started later", { async: { jobId: "bg_1", state: "running", type: "bash" } }, false, 11_000),
		];
		const withSavedLaterStart = backgroundJobs(savedLaterStart, true, new Map([["wait-done", completedLivePoll]]), new Map([["later1", laterLaunch]]), "/repo", undefined, 5_000);
		expect(withSavedLaterStart).toMatchObject([
			{ jobId: "bg_1", command: "later watcher", state: "running", output: "fresh stream", toolCallId: "later1" },
			{ jobId: "bg_1", command: "old watcher", state: "cancelled", output: "old launch", toolCallId: "old1" },
		]);
		expect(workSummary(null, [], withSavedLaterStart).jobsRunning).toBe(1);
	});

	it("prefers a terminal outcome over a running snapshot for a reused job in both directions", () => {
		const oldEntries: SessionEntry[] = [
			call("old1", "bash", { command: "old job", async: true }, 1_000),
			result("old1", "bash", "old launch", { async: { jobId: "bg_1", state: "running", type: "bash" } }, false, 1_000),
		];
		// Saved running poll followed by a terminal live frame keeps the terminal frame's state and output.
		const runningPollEntries: SessionEntry[] = [
			...oldEntries,
			call("wRun", "wait", {}, 10_200),
			result("wRun", "wait", "", { jobs: [{ id: "bg_1", type: "bash", status: "running", resultText: "halfway..." }] }, false, 10_200),
		];
		const completedFrame: ActiveTool = {
			toolCallId: "new1",
			toolName: "bash",
			args: { command: "npm test", async: true },
			startedAt: 10_000,
			partialResult: {
				content: [{ type: "text", text: "all done\nCommand exited with code 0" }],
				details: { async: { jobId: "bg_1", state: "completed", type: "bash" } },
			},
		};
		const finished = backgroundJobs(runningPollEntries, true, new Map(), new Map([["new1", completedFrame]]), "/repo", undefined, 5_000);
		expect(finished).toMatchObject([
			{ jobId: "bg_1", command: "npm test", state: "completed", output: "all done\nCommand exited with code 0", exitCode: 0, toolCallId: "new1" },
			{ jobId: "bg_1", command: "old job", state: "cancelled", toolCallId: "old1" },
		]);
		expect(workSummary(null, [], finished).jobsRunning).toBe(0);

		// Inverse: saved completed poll survives a stale running live frame for the reused job.
		const completedPollEntries: SessionEntry[] = [
			...oldEntries,
			call("wDone", "wait", {}, 10_200),
			result("wDone", "wait", "", { jobs: [{ id: "bg_1", type: "bash", status: "completed", resultText: "final poll output" }] }, false, 10_200),
		];
		const staleRunningFrame: ActiveTool = {
			toolCallId: "new1",
			toolName: "bash",
			args: { command: "npm test", async: true },
			startedAt: 10_000,
			partialResult: {
				content: [{ type: "text", text: "stale streaming" }],
				details: { async: { jobId: "bg_1", state: "running", type: "bash" } },
			},
		};
		const settled = backgroundJobs(completedPollEntries, true, new Map(), new Map([["new1", staleRunningFrame]]), "/repo", undefined, 5_000);
		expect(settled).toMatchObject([
			{ jobId: "bg_1", command: "npm test", state: "completed", output: "final poll output", toolCallId: "new1" },
			{ jobId: "bg_1", command: "old job", state: "cancelled", toolCallId: "old1" },
		]);
		expect(workSummary(null, [], settled).jobsRunning).toBe(0);
	});

	it.each(["completed", "failed", "cancelled"] as const)("takes %s from a late background frame without reviving the job", state => {
		const entries = [
			call("b1", "bash", { command: "make", async: true }),
			result("b1", "bash", "started", { async: { jobId: "bg_1", state: "running" } }),
		];
		const tool: ActiveTool = {
			toolCallId: "b1", toolName: "bash", args: { command: "make", async: true }, startedAt: 200,
			partialResult: { details: { output: "finished", async: { jobId: "bg_1", state } } },
		};
		const jobs = backgroundJobs(entries, true, new Map(), new Map([["b1", tool]]));
		expect(jobs).toMatchObject([{ jobId: "bg_1", state, output: "finished", startedAt: 0 }]);
		expect(workSummary(null, [], jobs).jobsRunning).toBe(0);
		// A terminal state is authoritative even if an older host sends it before the end event.
		expect(backgroundJobs(entries, true, new Map([["b1", tool]]))[0]?.state).toBe(state);
	});

	it("keeps a saved completion when the last late frame still said running", () => {
		const entries = [
			call("b1", "bash", { command: "make", async: true }),
			result("b1", "bash", "started", { async: { jobId: "bg_1", state: "running" } }),
			call("wait", "wait", {}),
			result("wait", "wait", "", { jobs: [{ id: "bg_1", status: "completed", resultText: "final output" }] }),
		];
		const late: ActiveTool = {
			toolCallId: "b1", toolName: "bash", args: { command: "make", async: true }, startedAt: 200,
			partialResult: { details: { output: "old output", async: { jobId: "bg_1", state: "running" } } },
		};
		expect(backgroundJobs(entries, true, new Map(), new Map([["b1", late]]))).toMatchObject([{ jobId: "bg_1", state: "completed", output: "final output" }]);
	});

	// Shapes from a saved chat: a CI watcher sent to the background, closed only by a later `wait` snapshot.
	const started = (callId: string, jobId: string, command: string) => [
		call(callId, "bash", { command, async: true }),
		result(callId, "bash", `run=1\n\nBackgrounded as job ${jobId}`, { async: { state: "running", jobId, type: "bash" }, timeoutSeconds: 1500 }),
	];
	const exit = { ...base(), type: "custom", customType: "session_exit", data: { reason: "dispose", kind: "normal", recordedAt: "2026-10-01T00:20:47.661Z" } } as unknown as SessionEntry;

	it("ends jobs an earlier omp process started, keeping the current process's jobs and reused ids running", () => {
		const at = (entry: SessionEntry, time: number) => { if (entry.type === "message") entry.message.timestamp = time; return entry; };
		const startedAt = (callId: string, jobId: string, command: string, time: number) => started(callId, jobId, command).map(entry => at(entry, time));
		const entries = [
			...startedAt("old1", "bg_1", "gh run watch 41147366297", 1_000),
			...startedAt("old2", "bg_2", "npx electron-vite build", 2_000),
			...startedAt("new1", "bg_1", "gh run watch 41549644117", 10_000),
		];
		const jobs = backgroundJobs(entries, true, undefined, undefined, null, undefined, 5_000);
		expect(jobs.map(job => [job.jobId, job.command, job.state])).toEqual([
			["bg_1", "gh run watch 41549644117", "running"],
			["bg_2", "npx electron-vite build", "cancelled"],
			["bg_1", "gh run watch 41147366297", "cancelled"],
		]);
		// Without a known process start, transcript-only jobs keep today's behaviour.
		expect(backgroundJobs(entries, true).find(job => job.jobId === "bg_2")?.state).toBe("running");
	});

	it("starts a fresh row when the current process reuses an earlier job id before its result is saved", () => {
		const at = (entry: SessionEntry, time: number) => { if (entry.type === "message") entry.message.timestamp = time; return entry; };
		const entries = [
			...started("old1", "bg_1", "gh run watch 41147366297").map(entry => at(entry, 1_000)),
			at(result("old-poll", "job", "", { jobs: [{ id: "bg_1", type: "bash", status: "running", resultText: "old output" }] }), 2_000),
		];
		const live: ActiveTool = { toolCallId: "new1", toolName: "bash", args: { command: "gh run watch 41549644117", async: true }, startedAt: 10_000, partialResult: { details: { output: "queued", async: { jobId: "bg_1", state: "running" } } } };
		expect(backgroundJobs(entries, true, new Map([["new1", live]]), undefined, null, undefined, 5_000).map(job => [job.jobId, job.command, job.state, job.output])).toEqual([
			["bg_1", "gh run watch 41549644117", "running", "queued"],
			["bg_1", "gh run watch 41147366297", "cancelled", "old output"],
		]);
		// A live frame cannot revive the earlier process's job when it predates the current process.
		const stale: ActiveTool = { ...live, startedAt: 1_000 };
		expect(backgroundJobs(entries, true, new Map([["old1", stale]]), undefined, null, undefined, 5_000)[0]).toMatchObject({ command: "gh run watch 41147366297", state: "cancelled" });
	});
	it("keeps a saved start's exited job separate from a live-only reused job's report", () => {
		const at = (entry: SessionEntry, time: number) => { if (entry.type === "message") entry.message.timestamp = time; return entry; };
		const oldStarted = started("old", "bg_1", "ffmpeg old.mp4").map(entry => at(entry, 1_000));
		const currentCall = at(call("new", "bash", { command: "ffmpeg new.mp4", async: true }), 10_000);
		const report = at(result("poll", "job", "", { jobs: [{ id: "bg_1", type: "bash", status: "failed", resultText: "new output" }] }), 10_200);
		const current: ActiveTool = { toolCallId: "new", toolName: "bash", args: { command: "ffmpeg new.mp4", async: true }, startedAt: 10_000, partialResult: { details: { async: { jobId: "bg_1", state: "running" } } } };
		const entries = [...oldStarted, exit, currentCall, report];
		const jobs = backgroundJobs(entries, true, new Map([["new", current]]), undefined, null, [{ id: "bg_1", intent: "Native rendering", caption: "Rendering current video" }], 5_000);
		expect(jobs).toMatchObject([
			{ jobId: "bg_1", command: "ffmpeg new.mp4", state: "failed", output: "new output", toolCallId: "new", startedAt: 10_000, intent: "Native rendering", caption: "Rendering current video" },
			{ jobId: "bg_1", command: "ffmpeg old.mp4", state: "cancelled", output: ["run=1", "", "Backgrounded as job bg_1"].join(String.fromCharCode(10)), toolCallId: "old", startedAt: 1_000 },
		]);
		expect(backgroundJobs(entries, true, undefined, undefined, null, undefined, 5_000)).toMatchObject([
			{ jobId: "bg_1", command: "ffmpeg old.mp4", state: "cancelled", toolCallId: "old" },
		]);
		const ambiguous = { ...current, toolCallId: "other" };
		expect(backgroundJobs(entries, true, new Map([["new", current], ["other", ambiguous]]), undefined, null, undefined, 5_000).map(job => [job.toolCallId, job.state])).toEqual([
			["other", "running"],
			["new", "running"],
			["old", "cancelled"],
		]);
	});
	it.each(["saved", "live-only"] as const)("isolates successful delivery data from the previous process's failure for a %s current start", startMode => {
		const at = (entry: SessionEntry, time: number) => { if (entry.type === "message") entry.message.timestamp = time; return entry; };
		const oldDelivery = {
			...base(),
			timestamp: new Date(3_000).toISOString(),
			type: "custom_message",
			customType: "async-result",
			content: ["<system-notice>", "Background job bg_1 has completed. Resume your work using the result below.", "old failure", "Command exited with code 1", "</system-notice>"].join(String.fromCharCode(10)),
			display: true,
			details: { jobs: [{ jobId: "bg_1", type: "bash", label: "old watcher" }] },
		} as unknown as SessionEntry;
		const old = [
			...started("old", "bg_1", "old watcher").map(entry => at(entry, 1_000)),
			at(result("old-poll", "job", "", { jobs: [{ id: "bg_1", type: "bash", status: "failed", resultText: "old failure" }] }), 2_000),
			oldDelivery,
		];
		const currentCall = at(call("new", "bash", { command: "new watcher", async: true }), 10_000);
		const currentStart = started("new", "bg_1", "new watcher").map(entry => at(entry, 10_100));
		const delivery = {
			...base(),
			timestamp: new Date(10_200).toISOString(),
			type: "custom_message",
			customType: "async-result",
			content: ["<system-notice>", "Background job bg_1 has completed. Resume your work using the result below.", "new success", "</system-notice>"].join(String.fromCharCode(10)),
			display: true,
			details: { jobs: [{ jobId: "bg_1", type: "bash", label: "new watcher" }] },
		} as unknown as SessionEntry;
		const current: ActiveTool = { toolCallId: "new", toolName: "bash", args: { command: "new watcher", async: true }, startedAt: 10_000, partialResult: { details: { async: { jobId: "bg_1", state: "running" } } } };
		const entries = [...old, currentCall, ...(startMode === "saved" ? currentStart : []), delivery];
		expect(backgroundJobs(entries, true, new Map([["new", current]]), undefined, null, undefined, 5_000).map(job => [job.toolCallId, job.state, job.output])).toEqual([
			["new", "completed", "new success"],
			["old", "failed", ["old failure", "Command exited with code 1"].join(String.fromCharCode(10))],
		]);
	});
	it("keeps a delivered reused job's outcome and output with its unique current owner", () => {
		const at = (entry: SessionEntry, time: number) => { if (entry.type === "message") entry.message.timestamp = time; return entry; };
		const oldStarted = started("old", "bg_1", "ffmpeg old.mp4").map(entry => at(entry, 1_000));
		const currentCall = at(call("new", "bash", { command: "ffmpeg new.mp4", async: true }), 10_000);
		const delivery = {
			...base(),
			timestamp: new Date(10_200).toISOString(),
			type: "custom_message",
			customType: "async-result",
			content: ["<system-notice>", "Background job bg_1 has completed. Resume your work using the result below.", "new delivery", "Command exited with code 2", "</system-notice>"].join(String.fromCharCode(10)),
			display: true,
			details: { jobs: [{ jobId: "bg_1", type: "bash", label: "ffmpeg new.mp4", durationMs: 25 }] },
		} as unknown as SessionEntry;
		const current: ActiveTool = { toolCallId: "new", toolName: "bash", args: { command: "ffmpeg new.mp4", async: true }, startedAt: 10_000, partialResult: { details: { async: { jobId: "bg_1", state: "running" } } } };
		expect(backgroundJobs([...oldStarted, exit, currentCall, delivery], true, new Map([["new", current]]), undefined, null, undefined, 5_000)).toMatchObject([
			{ jobId: "bg_1", command: "ffmpeg new.mp4", state: "failed", output: ["new delivery", "Command exited with code 2"].join(String.fromCharCode(10)), durationMs: 25, exitCode: 2, toolCallId: "new" },
			{ jobId: "bg_1", command: "ffmpeg old.mp4", state: "cancelled", output: ["run=1", "", "Backgrounded as job bg_1"].join(String.fromCharCode(10)), toolCallId: "old" },
		]);
	});

	it("closes a job from a wait snapshot", () => {
		const entries = [
			...started("b1", "bg_42", "gh run watch"),
			call("w1", "wait", { jobs: ["bg_42"] }),
			result("w1", "wait", "", {
				op: "wait",
				meta: { source: { type: "report", value: "background jobs snapshot" } },
				jobs: [{ id: "bg_42", type: "bash", status: "completed", label: "gh run watch", durationMs: 118131, resultText: "macos-latest success" }],
			}),
		];
		expect(backgroundJobs(entries, true)).toMatchObject([
			{ jobId: "bg_42", command: "gh run watch", state: "completed", output: "macos-latest success", durationMs: 118131 },
		]);
	});

	it("takes a delivered failure from the result's exit line", () => {
		const entries = [
			...started("b1", "bg_1", "make"),
			{
				...base(),
				type: "custom_message",
				customType: "async-result",
				content: "<system-notice>\nBackground job bg_1 has completed. Resume your work using the result below.\nboom\nCommand exited with code 2\n</system-notice>",
				display: true,
				details: { jobs: [{ jobId: "bg_1", type: "bash", label: "make", durationMs: 40 }] },
			} as SessionEntry,
		];
		expect(backgroundJobs(entries, true)[0]).toMatchObject({ state: "failed", exitCode: 2, durationMs: 40 });
	});

	it("keeps a poll's outcome but takes the later delivery's output, run time and exit code", () => {
		const entries = [
			...started("b1", "bg_7", "make"),
			call("w1", "wait", { jobs: ["bg_7"] }),
			result("w1", "wait", "", { op: "wait", jobs: [{ id: "bg_7", type: "bash", status: "failed", errorText: "boom" }] }),
			{
				...base(),
				type: "custom_message",
				customType: "async-result",
				content: "<system-notice>\nBackground job bg_7 has completed. Resume your work using the result below.\nbuild log\nboom\nCommand exited with code 3\n</system-notice>",
				display: true,
				details: { jobs: [{ jobId: "bg_7", type: "bash", label: "make", durationMs: 2500 }] },
			} as SessionEntry,
		];
		expect(backgroundJobs(entries, true)[0]).toMatchObject({ state: "failed", output: "build log\nboom\nCommand exited with code 3", durationMs: 2500, exitCode: 3 });
	});

	it("stops jobs nobody reported finished once omp is gone: at a session_exit, or with no omp running now", () => {
		const entries = [...started("b1", "bg_42", "old watcher"), exit, ...started("b2", "bg_50", "new watcher")];
		expect(backgroundJobs(entries, true).map(job => [job.jobId, job.state])).toEqual([
			["bg_50", "running"],
			["bg_42", "cancelled"],
		]);
		expect(backgroundJobs(entries, false).map(job => job.state)).toEqual(["cancelled", "cancelled"]);
	});
});

describe("commandSummary", () => {
	it("skips shell setup to the first step that does something", () => {
		expect(commandSummary('set -e\nMD5=$(md5 -q wp/elementor_data.json)\ncurl -s https://example.com/api')).toBe("curl -s https://example.com/api");
		expect(commandSummary('set -e && git add -A && git commit -q -m "How it works"')).toBe("git add -A");
		expect(commandSummary("cd sites/main && export NODE_ENV=production && npm run build")).toBe("npm run build");
		// A CI watcher from a saved chat: a pause, a lookup assignment and a status echo come before the real step.
		expect(
			commandSummary('sleep 10; id=$(gh run list --workflow Release --limit 1 --json databaseId -q \'.[0].databaseId\'); echo "run=$id"; gh run watch "$id" --exit-status'),
		).toBe('gh run watch "$id" --exit-status');
	});

	it("splits only at top-level separators, never inside quotes, substitutions or here-documents", () => {
		expect(commandSummary('echo "starting; please wait"; npm run build')).toBe("npm run build");
		expect(commandSummary("ID=$(gh run list --limit 1 \\\n  --json databaseId -q '.[0].databaseId'); gh run watch \"$ID\"")).toBe('gh run watch "$ID"');
		expect(commandSummary("RUN=$(\n  gh run list --limit 1\n)\ngh run view \"$RUN\" --log-failed | tail -40")).toBe('gh run view "$RUN" --log-failed | tail -40');
		expect(commandSummary("cat > /tmp/inspect.sh <<'EOF'\ncd sites/main; echo \"it's here\"\nEOF\nbash /tmp/inspect.sh")).toBe("cat > /tmp/inspect.sh <<'EOF'");
		// The body ends only at a line that is exactly the marker: not a near match, not a space-indented copy.
		expect(commandSummary("echo ready <<'END.TXT'\nENDxTXT\n  END.TXT\nrm -rf body\nEND.TXT\nbash a.sh")).toBe("bash a.sh");
		expect(commandSummary("echo ready <<-END\n\tnot yet\n\tEND\nbash b.sh")).toBe("bash b.sh");
		expect(commandSummary("set -e # stop on the first error\nnpm test 2>&1 | tail -5")).toBe("npm test 2>&1 | tail -5");
	});

	it("falls back to the first line when the quoting does not balance, keeps setup-only commands, and shortens long steps", () => {
		expect(commandSummary("case $x in a) npm test ;; esac")).toBe("case $x in a) npm test ;; esac");
		expect(commandSummary("set -e")).toBe("set -e");
		expect(commandSummary(`curl ${"x".repeat(200)}`)).toHaveLength(120);
	});
});

describe("devServerUrls", () => {
	it("finds local URLs in command output, newest first, normalized and deduplicated", () => {
		const entries = [
			call("b1", "bash", { command: "vite" }),
			result("b1", "bash", "  ➜  Local:   \u001b[36mhttp://localhost:5173/\u001b[39m\n  ➜  Network: http://192.168.1.2:5173/"),
			call("b2", "bash", { command: "serve" }),
			result("b2", "bash", "Listening on http://0.0.0.0:8080. Also http://localhost:5173"),
		];
		expect(devServerUrls(entries)).toEqual(["http://localhost:8080", "http://localhost:5173"]);
	});
});

describe("chatOutputs", () => {
	const context = { cwd: "/proj", home: "/Users/me" };
	const PNG = "iVBORw0KGgo=";
	const BLOB = "b".repeat(64);

	/** A tool call and its result at `time` (ms); `blocks` are extra content blocks such as images. */
	function tool(id: string, name: string, args: Record<string, unknown>, time: number, options: { details?: unknown; blocks?: unknown[]; isError?: boolean } = {}): SessionEntry[] {
		const content = [{ type: "text", text: "" }, ...(options.blocks ?? [])] as ToolResultMessage["content"];
		return [
			call(id, name, args),
			{
				...base(),
				type: "message",
				message: { role: "toolResult", toolCallId: id, toolName: name, content, details: options.details, isError: options.isError ?? false, timestamp: time },
			} as SessionEntry,
		];
	}
	const image = (data: string) => ({ type: "image", data, mimeType: "image/png" });
	const summary = (entries: SessionEntry[]) => chatOutputs(entries, context).map(({ key, kind, tool: name, time }) => `${kind} ${name} ${key} @${time}`);

	it("lists read images by their file, keeping only the newest read of a path, newest first", () => {
		const entries = [
			...tool("r1", "read", { path: "/tmp/poster.png" }, 1, { details: { meta: { source: { type: "path", value: "/tmp/poster.png" } } }, blocks: [image(PNG)] }),
			...tool("r2", "read", { path: "shots/b.png:img" }, 2, { blocks: [image(`blob:sha256:${BLOB}`)] }),
			...tool("r3", "read", { path: "/tmp/poster.png" }, 3, { details: { meta: { source: { type: "path", value: "/tmp/poster.png" } } }, blocks: [image(PNG)] }),
			...tool("r4", "read", { path: "notes.md" }, 4, { details: { resolvedPath: "/proj/notes.md" } }),
		];
		expect(summary(entries)).toEqual(["image read /tmp/poster.png @3", "image read /proj/shots/b.png @2"]);
		expect(chatOutputs(entries, context)[1]?.inline).toEqual({ kind: "blob", hash: BLOB });
	});

	it.each(["tmp", "var", "etc"])("merges macOS /%s aliases at the newest use with the chat folder's spelling", folder => {
		const short = `/${folder}/vomp/work/frames.png`;
		const long = `/private${short}`;
		const entries = [
			...tool("b1", "bash", { command: "python draw.py frames.png" }, 10),
			...tool("r1", "read", { path: long }, 20, { blocks: [image(PNG)] }),
		];
		const made = { b1: [{ path: short, mtime: 9, size: 1 }, { path: long, mtime: 9, size: 1 }] };
		for (const cwd of [`/${folder}/vomp/work`, `/private/${folder}/vomp/work`]) {
			expect(chatOutputs(entries, { ...context, cwd, platform: "darwin" }, made)).toEqual([
				expect.objectContaining({ key: `${cwd}/frames.png`, path: `${cwd}/frames.png`, time: 20, tool: "read", action: "viewed", produced: true, relation: "written" }),
			]);
			const reversed = [
				...tool("r1", "read", { path: short }, 10, { blocks: [image(PNG)] }),
				...tool("b1", "bash", { command: "python draw.py frames.png" }, 20),
			];
			expect(chatOutputs(reversed, { ...context, cwd, platform: "darwin" }, made)).toEqual([
				expect.objectContaining({ key: `${cwd}/frames.png`, path: `${cwd}/frames.png`, time: 20, tool: "bash", action: "made", produced: true, relation: "changed" }),
			]);
		}
	});

	it.each(["linux", "win32"])("keeps /tmp and /private/tmp distinct on %s", platform => {
		const entries = [...tool("w1", "write", { path: "/tmp/frames.png" }, 10), ...tool("w2", "write", { path: "/private/tmp/frames.png" }, 20)];
		expect(chatOutputs(entries, { ...context, platform }).map(output => output.path)).toEqual(["/private/tmp/frames.png", "/tmp/frames.png"]);
	});

	it("recognizes a text read through the other macOS spelling before writing", () => {
		const entries = [...tool("r1", "read", { path: "/private/tmp/work/a.txt" }, 10), ...tool("w1", "write", { path: "/tmp/work/a.txt" }, 20)];
		expect(chatOutputs(entries, { ...context, cwd: "/tmp/work", platform: "darwin" })[0]?.relation).toBe("changed");
	});

	it("keeps images without a path as separate items and merges frames only by image paths", () => {
		const entries = [
			...tool("b1", "browser", { action: "run" }, 1, { blocks: [image(PNG), image(PNG)] }),
			...tool("v1", "read", { path: "/tmp/clip.mp4:12" }, 2, { blocks: [image(PNG)] }),
			...tool("v2", "read", { path: "/tmp/clip.mp4:40" }, 3, { blocks: [image(PNG)] }),
		];
		expect(summary(entries)).toEqual(["image read v2#0 @3", "image read v1#0 @2", "image browser b1#1 @1", "image browser b1#0 @1"]);
		expect(chatOutputs(entries, context)[0]?.path).toBe("/tmp/clip.mp4");
	});

	it("pairs generated images with their saved paths, through a device write too", () => {
		const inner = { imagePaths: ["/var/T/omp-image-1.webp"], images: [{ data: `blob:sha256:${BLOB}`, mimeType: "image/webp" }] };
		const entries = tool("g1", "write", { path: "xd://generate_image", content: "{}" }, 5, {
			details: { xdev: { tool: "generate_image", mode: "execute", args: { subject: "cat" }, inner } },
		});
		const [output] = chatOutputs(entries, context);
		expect(output).toEqual({
			key: "/var/T/omp-image-1.webp",
			kind: "image",
			path: "/var/T/omp-image-1.webp",
			tool: "generate_image",
			action: "generated",
			produced: true,
			relation: "created",
			time: 5,
			inline: { kind: "blob", hash: BLOB },
		});
	});

	it("excludes handler-only writes while retaining resolved local files in Outputs", () => {
		const entries = [
			...tool("cfg-denied", "write", { path: "cfg://compaction/enabled/save" }, 1, { details: { cfg: { outcome: "declined" } } }),
			...tool("cfg-applied", "write", { path: "cfg://compaction/enabled/save" }, 2, { details: { cfg: { outcome: "applied" } } }),
			...tool("peer", "write", { path: "agent://helper_0" }, 3, { details: { message: { delivered: true }, touchesNoFiles: true } }),
			...tool("ssh", "write", { path: "ssh://host/path/file.txt" }, 4),
			...tool("conflict-bulk", "write", { path: "conflict://*" }, 5),
			...tool("local", "write", { path: "local://plans/plan.md" }, 6, { details: { resolvedPath: "/proj/plan.md" } }),
			...tool("file-free", "write", { path: "/proj/synthetic.txt" }, 7, { details: { resolvedPath: "/proj/synthetic.txt", touchesNoFiles: true } }),
			...tool("conflict-one", "write", { path: "conflict://4" }, 8, { details: { resolvedPath: "/proj/conflicted.ts" } }),
		];
		expect(chatOutputs(entries, context).flatMap(output => output.path ? [output.path] : []).sort()).toEqual([
			"/proj/conflicted.ts",
			"/proj/plan.md",
		]);
	});


	it("lists files from write, edit and applied ast_edit, resolving relative and home paths", () => {
		const entries = [
			...tool("w1", "write", { path: "~/site/logo.svg" }, 1),
			...tool("w2", "write", { path: "src/a.ts" }, 2, { details: { resolvedPath: "/proj/src/a.ts" } }),
			...tool("e1", "edit", { input: "[src/a.ts#AB12]\n" }, 3, { details: { path: "src/a.ts" } }),
			...tool("e2", "edit", { input: "" }, 4, {
				details: { perFileResults: [{ path: "/proj/b.ts" }, { path: "/proj/broken.ts", isError: true }] },
			}),
			...tool("w3", "write", { path: "/proj/failed.ts" }, 5, { isError: true }),
			...tool("x1", "ast_edit", { paths: ["lib"] }, 6, { details: { applied: true, cwd: "/other", fileReplacements: [{ path: "lib/c.ts", count: 2 }] } }),
		];
		expect(summary(entries)).toEqual([
			"file ast_edit /other/lib/c.ts @6",
			"file edit /proj/b.ts @4",
			"file edit /proj/src/a.ts @3",
			"image write /Users/me/site/logo.svg @1",
		]);
	});

	const relations = (entries: SessionEntry[], made = {}) => chatOutputs(entries, context, made).map(({ key, relation }) => `${relation} ${key}`);

	it("claims a file is new only when omp reports it: a patch-mode create or a generated image, even when omp edits or views it later", () => {
		const inner = { imagePaths: ["/var/T/omp-image-2.webp"], images: [{ data: `blob:sha256:${BLOB}`, mimeType: "image/webp" }] };
		const entries = [
			...tool("e1", "edit", { input: "" }, 1, { details: { perFileResults: [{ path: "/proj/added.ts", op: "create" }, { path: "/proj/old.ts", op: "update" }] } }),
			...tool("e2", "edit", { input: "" }, 2, { details: { path: "/proj/added.ts" } }),
			...tool("g1", "write", { path: "xd://generate_image", content: "{}" }, 3, {
				details: { xdev: { tool: "generate_image", mode: "execute", args: { subject: "cat" }, inner } },
			}),
			...tool("r1", "read", { path: "/var/T/omp-image-2.webp" }, 4, { blocks: [image(PNG)] }),
		];
		expect(relations(entries)).toEqual(["created /var/T/omp-image-2.webp", "created /proj/added.ts", "changed /proj/old.ts"]);
		expect(chatOutputs(entries, context)[2]?.action).toBe("edited");
	});

	it("calls a write over a file the chat never opened written, since it may be new or replaced, and keeps that through later edits", () => {
		const entries = [
			...tool("w1", "write", { path: "existing-unread.ts" }, 1),
			...tool("e1", "edit", { input: "" }, 2, { details: { path: "existing-unread.ts" } }),
			...tool("r1", "read", { path: "missing.ts" }, 3, { isError: true }),
			...tool("w2", "write", { path: "missing.ts" }, 4),
		];
		expect(relations(entries)).toEqual(["written /proj/missing.ts", "written /proj/existing-unread.ts"]);
	});

	it("calls a file changed once the chat shows it existed: an edit, or a write or command after reading or viewing it", () => {
		const entries = [
			...tool("e1", "edit", { input: "" }, 1, { details: { path: "kept.ts" } }),
			...tool("r1", "read", { path: "old.ts" }, 2),
			...tool("w1", "write", { path: "old.ts" }, 3),
			...tool("r2", "read", { path: "/tmp/poster.png" }, 4, { blocks: [image(PNG)] }),
			...tool("w2", "write", { path: "/tmp/poster.png" }, 5),
			...tool("r3", "read", { path: "/proj/config.json" }, 6),
			...tool("b1", "bash", { command: "npm run fmt" }, 7),
			...tool("r4", "read", { path: "/tmp/shot.png" }, 8, { blocks: [image(PNG)] }),
		];
		const made = { b1: [{ path: "/proj/config.json", mtime: 7, size: 1 }] };
		expect(relations(entries, made)).toEqual([
			"viewed /tmp/shot.png",
			"changed /proj/config.json",
			"changed /tmp/poster.png",
			"changed /proj/old.ts",
			"changed /proj/kept.ts",
		]);
	});

	it("calls a file a command left modified written when the chat hadn't seen it, since the scan can't tell new from replaced", () => {
		const entries = tool("b1", "bash", { command: "make" }, 10);
		const made = { b1: [{ path: "/out/report.pdf", mtime: 9, size: 1 }] };
		expect(relations(entries, made)).toEqual(["written /out/report.pdf"]);
	});

	it("counts a staged ast_edit preview only once resolve applies it", () => {
		const preview = (id: string, time: number, file: string) =>
			tool(id, "ast_edit", { paths: ["."] }, time, { details: { applied: false, fileReplacements: [{ path: file, count: 1 }] } });
		const entries = [
			...preview("x1", 1, "kept.ts"),
			...tool("r1", "resolve", { action: "apply" }, 2),
			...preview("x2", 3, "dropped.ts"),
			...tool("r2", "resolve", { action: "discard" }, 4),
			...preview("x3", 5, "pending.ts"),
		];
		expect(summary(entries)).toEqual(["file ast_edit /proj/kept.ts @2"]);
	});

	it("lists PDFs omp read as viewed, without the page images the read rendered", () => {
		const entries = tool("p1", "read", { path: "docs/flyer.pdf:2" }, 7, { details: { resolvedPath: "/proj/docs/flyer.pdf" }, blocks: [image(PNG)] });
		expect(chatOutputs(entries, context)).toEqual([
			{ key: "/proj/docs/flyer.pdf", kind: "pdf", path: "/proj/docs/flyer.pdf", tool: "read", action: "viewed", produced: false, relation: "viewed", time: 7, inline: null },
		]);
	});

	it("places files a command made at that call, so the newest use wins and a file viewed after it was made stays made", () => {
		const entries = [
			...tool("b1", "bash", { command: "make" }, 10),
			...tool("r1", "read", { path: "/out/previews/1.png" }, 20, { blocks: [image(PNG)] }),
			...tool("r2", "read", { path: "/tmp/scratch.png" }, 25, { blocks: [image(PNG)] }),
			...tool("b2", "bash", { command: "make" }, 30, { isError: true }),
		];
		const made = {
			b1: [
				{ path: "/out/previews/1.png", mtime: 9, size: 1 },
				{ path: "/out/flyer.pdf", mtime: 8, size: 1 },
			],
			b2: [{ path: "/out/notes.txt", mtime: 29, size: 1 }],
		};
		const outputs = chatOutputs(entries, context, made);
		expect(outputs.map(({ kind, action, produced, key, time }) => `${kind} ${action}${produced ? " (made)" : ""} ${key} @${time}`)).toEqual([
			"file made (made) /out/notes.txt @30",
			"image viewed /tmp/scratch.png @25",
			"image viewed (made) /out/previews/1.png @20",
			"pdf made (made) /out/flyer.pdf @10",
		]);
	});
});

describe("madeCandidates", () => {
	const context = { cwd: "/proj", home: "/Users/me" };

	function callAt(id: string, name: string, args: Record<string, unknown>, time: number): SessionEntry {
		const entry = call(id, name, args);
		if (entry.type === "message") entry.message.timestamp = time;
		return entry;
	}
	function resultAt(id: string, name: string, text: string, time: number, details?: unknown): SessionEntry {
		const entry = result(id, name, text, details);
		if (entry.type === "message") entry.message.timestamp = time;
		return entry;
	}
	/** omp's bookkeeping entry, written to saved sessions only. */
	const started = (toolCallId: string, at: string) =>
		({ ...base(), type: "custom", customType: "tool_execution_start", data: { toolCallId, startedAt: at } }) as unknown as SessionEntry;

	it("finds the folder a shell variable names and the paths printed by the command", () => {
		const command = [
			'OUTDIR="/Users/me/Out" && mkdir -p "$OUTDIR/previews" && python3 - "$OUTDIR" <<\'PY\'',
			"import sys, fitz",
			"PY",
			"ls ~/Out/*.pdf",
		].join("\n");
		const entries = [callAt("b1", "bash", { command }, 1000), resultAt("b1", "bash", "wrote /Users/me/Out/flyer.pdf, done.\n", 5000)];
		expect(madeCandidates(entries, context)).toEqual([
			{ id: "b1", paths: ["/Users/me/Out", "/Users/me/Out/previews", "/Users/me/Out/flyer.pdf"], start: 1000, end: 5000 },
		]);
	});

	it("keeps Windows separators in drive and UNC paths, quoted or printed", () => {
		const command = String.raw`python render.py --out "C:\Users\me\Out" && dir C:/Users/me/Out/*.pdf`;
		const output = [String.raw`Saved C:\Users\me\Out\flyer.pdf.`, String.raw`Shared to \\nas\team\flyers\flyer.pdf`, String.raw`['C:\\Users\\me\\Out\\a.png']`].join("\n");
		const entries = [callAt("w1", "bash", { command }, 1000), resultAt("w1", "bash", output, 2000)];
		expect(madeCandidates(entries, context)[0]?.paths).toEqual([
			String.raw`C:\Users\me\Out`,
			"C:/Users/me/Out",
			String.raw`C:\Users\me\Out\flyer.pdf`,
			String.raw`\\nas\team\flyers\flyer.pdf`,
			String.raw`C:\Users\me\Out\a.png`,
		]);
	});

	it("reads paths from code, resolves relative ones against the call's folder, and ignores apostrophes in prose", () => {
		const code = "fig.savefig('/tmp/chart.png')\nopen(\"report/summary.pdf\", \"wb\")\nprint('It is saved to /tmp/out.pdf, isn' + 't it')";
		const entries = [callAt("e1", "eval", { language: "py", code, cwd: "/work" }, 100), resultAt("e1", "eval", "", 200)];
		// The `cwd` argument names a folder too, so it is checked like any other path.
		expect(madeCandidates(entries, context)[0]?.paths).toEqual(["/tmp/chart.png", "/work/report/summary.pdf", "/tmp/out.pdf", "/work"]);
	});

	it("starts the window at omp's recorded start, else at the call, else at the result", () => {
		const entries = [
			callAt("a", "bash", { command: "touch /tmp/a.png" }, 1000),
			started("a", "1970-01-01T00:00:02.000Z"),
			resultAt("a", "bash", "", 3000),
			callAt("b", "bash", { command: "touch /tmp/b.png" }, 4000),
			resultAt("b", "bash", "", 6000),
			call("c", "bash", { command: "touch /tmp/c.png" }),
			resultAt("c", "bash", "", 9000),
		];
		expect(madeCandidates(entries, context).map(({ id, start, end }) => `${id} ${start}-${end}`)).toEqual(["a 2000-3000", "b 4000-6000", "c 9000-9000"]);
	});

	it("extends a background job's window to the delivery of its result, and skips calls that name nothing", () => {
		const delivered = { ...base(), timestamp: "1970-01-01T00:00:50.000Z", type: "custom_message", customType: "async-result", content: "", details: { jobId: "j1" }, display: false } as SessionEntry;
		const entries = [
			callAt("j", "bash", { command: "render.sh > /tmp/r.pdf", async: true }, 1000),
			resultAt("j", "bash", "started", 2000, { async: { jobId: "j1", state: "running" } }),
			callAt("n", "bash", { command: "echo hi" }, 3000),
			resultAt("n", "bash", "hi", 4000),
			callAt("r", "read", { path: "/tmp/r.pdf" }, 5000),
			resultAt("r", "read", "", 6000),
			delivered,
		];
		expect(madeCandidates(entries, context)).toEqual([{ id: "j", paths: ["/tmp/r.pdf"], start: 1000, end: 50_000 }]);
	});

	it("ignores URLs in commands and output without dropping rooted paths that start with slashes", () => {
		const fetched = Array.from({ length: 40 }, (_, index) => `GET https://example.com/terms/card-${index}.html 200`).join("\n");
		const output = `${fetched}\nsaved /tmp/crawl/report.pdf\ncopied //tmp/crawl/copy.pdf and //nas/share/flyer.pdf`;
		const entries = [callAt("u", "bash", { command: "node crawl.mjs https://example.com/start git+ssh://host/repo" }, 1000), resultAt("u", "bash", output, 2000)];
		// Forty addresses come first, so any address taken as a path would push the made files past the per-call limit.
		expect(madeCandidates(entries, context)[0]?.paths).toEqual(["/tmp/crawl/report.pdf", "//tmp/crawl/copy.pdf", "//nas/share/flyer.pdf"]);
	});
});

describe("isIntactBase64", () => {
	it("rejects data the live stream cut short", () => {
		expect(isIntactBase64("iVBORw0KGgo=")).toBe(true);
		expect(isIntactBase64("iVBORw0KGgo\n…[120 chars elided for collab session]")).toBe(false);
		expect(isIntactBase64("blob:sha256:abc")).toBe(false);
	});
});

describe("todo updates", () => {
	const phases = (...tasks: [string, string][]) => ({ phases: [{ name: "P", tasks: tasks.map(([content, status]) => ({ content, status })) }] });

	it("pairs each successful board with the one it replaced, counting a repeated result once", () => {
		const entries = [
			call("t1", "todo", { op: "init" }),
			result("t1", "todo", "", phases(["a", "pending"])),
			result("t1", "todo", "", phases(["a", "pending"])),
			call("t2", "todo", { op: "bad" }),
			result("t2", "todo", "error", phases(), true),
			call("t3", "todo", { op: "done" }),
			result("t3", "todo", "", phases(["a", "completed"])),
		];
		const updates = todoUpdates(entries);
		expect(updates.map(update => update.callId)).toEqual(["t1", "t3"]);
		expect(updates[0]?.previous).toBeNull();
		expect(updates[1]?.previous).toEqual([{ name: "P", tasks: [{ content: "a", status: "pending" }] }]);
	});

	it("describes what an update changed, status moves first", () => {
		const before = [{ name: "P", tasks: [{ content: "a", status: "in_progress" as const }, { content: "b", status: "pending" as const }, { content: "gone", status: "pending" as const }] }];
		const after = [{ name: "P", tasks: [{ content: "new", status: "pending" as const }, { content: "a", status: "completed" as const }, { content: "b", status: "in_progress" as const }] }];
		expect(todoChanges(before, after)).toEqual([
			{ kind: "completed", task: "a" },
			{ kind: "started", task: "b" },
			{ kind: "added", task: "new" },
			{ kind: "removed", task: "gone" },
		]);
	});

	it("counts abandoned tasks apart from the total", () => {
		const board = [{ name: "P", tasks: [{ content: "a", status: "completed" as const }, { content: "b", status: "abandoned" as const }, { content: "c", status: "pending" as const }] }];
		expect(todoCounts(board)).toEqual({ done: 1, total: 2, abandoned: 1 });
	});
});

describe("fileEdits and editTotals", () => {
	const context = { cwd: "/proj", home: "/Users/me" };

	it("counts lines from omp's diffs and skips failed calls, failed files and unapplied previews", () => {
		const entries = [
			call("e1", "edit", { path: "a.ts" }),
			result("e1", "edit", "", { diff: "--- a\n+++ b\n+one\n+two\n-three\n context" }),
			result("e1", "edit", "", { diff: "+one" }),
			call("e2", "edit", {}),
			result("e2", "edit", "", {
				perFileResults: [
					{ path: "/proj/a.ts", diff: "+x" },
					{ path: "/proj/bad.ts", diff: "+x", isError: true },
					{ path: "new.ts", op: "create", diff: "+1\n+2" },
				],
			}),
			call("e3", "edit", { path: "c.ts" }),
			result("e3", "edit", "boom", { diff: "+1" }, true),
			call("s1", "ast_edit", {}),
			result("s1", "ast_edit", "", { applied: false, fileReplacements: [{ path: "staged.ts" }] }),
			call("x1", "reject", { action: "discard" }),
			result("x1", "reject", "", {}),
			call("w1", "write", { path: "/proj/a.ts" }),
			result("w1", "write", "", {}),
		];
		const edits = fileEdits(entries, context);
		expect([...edits.keys()]).toEqual(["e1", "e2", "w1"]);
		expect(edits.get("e1")).toEqual([{ path: "/proj/a.ts", action: "edited", added: 2, removed: 1 }]);
		expect(edits.get("e2")).toEqual([
			{ path: "/proj/a.ts", action: "edited", added: 1, removed: 0 },
			{ path: "/proj/new.ts", action: "created", added: 2, removed: 0 },
		]);

		expect(editTotals(edits, ["e1", "e2"])).toEqual({
			files: [
				{ path: "/proj/a.ts", action: "edited", added: 3, removed: 1 },
				{ path: "/proj/new.ts", action: "created", added: 2, removed: 0 },
			],
			added: 5,
			removed: 1,
			partial: false,
		});
		// Repeated assistant call ids can appear around transcript replay; the diff for that call counts once.
		expect(editTotals(edits, ["e1", "e1", "e2"])).toEqual({
			files: [
				{ path: "/proj/a.ts", action: "edited", added: 3, removed: 1 },
				{ path: "/proj/new.ts", action: "created", added: 2, removed: 0 },
			],
			added: 5,
			removed: 1,
			partial: false,
		});
		// A write has no diff, so the file's totals become unknown and leave the sums.
		expect(editTotals(edits, ["e1", "w1"])).toEqual({ files: [{ path: "/proj/a.ts", action: "edited", added: null, removed: null }], added: 0, removed: 0, partial: true });
	});

	it("counts writes only when the result identifies a local file", () => {
		const entries = [
			call("cfg-denied", "write", { path: "cfg://compaction/enabled/save" }),
			result("cfg-denied", "write", "", { cfg: { path: "compaction.enabled", previous: "true", value: "false", save: true, outcome: "declined" } }),
			call("cfg-applied", "write", { path: "cfg://compaction/enabled/save" }),
			result("cfg-applied", "write", "", { cfg: { path: "compaction.enabled", previous: "true", value: "false", save: true, outcome: "applied" } }),
			call("peer", "write", { path: "agent://helper_0" }),
			result("peer", "write", "", { message: { delivered: true }, touchesNoFiles: true }),
			call("ssh", "write", { path: "ssh://host/path/file.txt" }),
			result("ssh", "write", "", {}),
			call("conflict-bulk", "write", { path: "conflict://*" }),
			result("conflict-bulk", "write", "", {}),
			call("local", "write", { path: "local://plans/plan.md" }),
			result("local", "write", "", { resolvedPath: "/proj/plan.md" }),
			call("relative", "write", { path: "src/file.ts" }),
			result("relative", "write", "", {}),
			call("file-free", "write", { path: "/proj/synthetic.txt" }),
			result("file-free", "write", "", { resolvedPath: "/proj/synthetic.txt", touchesNoFiles: true }),
			call("conflict-one", "write", { path: "conflict://4" }),
			result("conflict-one", "write", "", { resolvedPath: "/proj/conflicted.ts" }),
		];
		expect([...fileEdits(entries, context)]).toEqual([
			["local", [{ path: "/proj/plan.md", action: "written", added: null, removed: null }]],
			["relative", [{ path: "/proj/src/file.ts", action: "written", added: null, removed: null }]],
			["conflict-one", [{ path: "/proj/conflicted.ts", action: "written", added: null, removed: null }]],
		]);
	});

	it("credits an applied ast_edit preview to the resolve call", () => {
		const entries = [
			call("s1", "ast_edit", {}),
			result("s1", "ast_edit", "", { applied: false, fileReplacements: [{ path: "x.ts" }] }),
			call("r1", "resolve", { action: "apply" }),
			result("r1", "resolve", "", { action: "apply", sourceToolName: "ast_edit" }),
		];
		expect([...fileEdits(entries, context)]).toEqual([["r1", [{ path: "/proj/x.ts", action: "edited", added: null, removed: null }]]]);
	});
});

describe("planChecklist", () => {
	it("reads checkbox steps outside code fences", () => {
		const plan = ["# Plan", "- [x] Inventory", "1. [ ] Rewrite", "  - [X] nested", "```", "- [ ] not a step", "```", "- plain"].join("\n");
		expect(planChecklist(plan)).toEqual([
			{ text: "Inventory", checked: true, depth: 0 },
			{ text: "Rewrite", checked: false, depth: 0 },
			{ text: "nested", checked: true, depth: 1 },
		]);
	});

	it("is null for prose plans", () => {
		expect(planChecklist("# Plan\n\n1. Do it\n- then this")).toBeNull();
	});
});

describe("helpersOf and workSummary", () => {
	const progress = {
		index: 0,
		id: "Atlas",
		agent: "task",
		status: "running" as const,
		task: "Scan\nthe store",
		currentToolIntent: "Reading limits",
		recentTools: [],
		recentOutput: [],
		toolCount: 6,
		requests: 3,
		tokens: 12_400,
		contextTokens: 40_000,
		contextWindow: 0,
		cost: 0,
		durationMs: 61_000,
		resolvedModel: "opus",
	};

	it("keeps the progress fields omp reports, with the time the report arrived, and drops unknown denominators", () => {
		const guest = {
			agents: [{ id: "Atlas", displayName: "Atlas", kind: "sub" as const, status: "running" as const, hasSessionFile: true, createdAt: 0, lastActivity: 0 }],
			progress: new Map([["Atlas", { index: 0, agent: "task", task: "", progress, receivedAt: 5_000 }]]),
			lifecycle: new Map([["Bolt", { id: "Bolt", agent: "explore", status: "completed" as const, index: 1, description: "Look around" }]]),
		};
		const helpers = helpersOf(guest, true);
		expect(helpers).toEqual([
			{
				id: "Atlas",
				name: "Atlas",
				status: "running",
				agentType: "task",
				currentTool: undefined,
				activity: "Reading limits",
				completionPercent: null,
				tokens: 12_400,
				toolCount: 6,
				durationMs: 61_000,
				durationAt: 5_000,
				contextTokens: 40_000,
				contextWindow: null,
				model: "opus",
				hasTranscript: true,
				messageable: true,
			},
			{
				id: "Bolt",
				name: "Bolt",
				status: "done",
				agentType: "explore",
				activity: "Look around",
				completionPercent: null,
				tokens: null,
				toolCount: null,
				durationMs: null,
				durationAt: null,
				contextTokens: null,
				contextWindow: null,
				model: null,
				hasTranscript: false,
				messageable: false,
			},
		]);
		const jobs = [{ jobId: "j", command: "x", intent: null, state: "running" as const, output: "", startedAt: null, durationMs: null, exitCode: null }];
		expect(workSummary(latestTodo([]), helpers, jobs)).toEqual({ tasks: null, helpersWorking: 1, jobsRunning: 1 });
		// A stale mirror after omp is gone: nothing works any more, finished helpers keep their outcome.
		expect(helpersOf(guest, false).map(helper => `${helper.id}:${helper.status}`)).toEqual(["Atlas:stopped", "Bolt:done"]);
	});

	it("groups live helpers under the task call that started them, in the call's order", () => {
		const byCall = helpersByCall(
			{
				agents: [],
				progress: new Map([
					["B", { index: 1, agent: "task", task: "", parentToolCallId: "k1", progress: { ...progress, id: "B", index: 1, status: "completed" as const }, receivedAt: 0 }],
					["A", { index: 0, agent: "task", task: "", parentToolCallId: "k1", progress: { ...progress, id: "A" }, receivedAt: 0 }],
					["X", { index: 0, agent: "task", task: "", progress: { ...progress, id: "X" }, receivedAt: 0 }],
				]),
				lifecycle: new Map([["C", { id: "C", agent: "explore", status: "started" as const, index: 0, parentToolCallId: "k2" }]]),
			},
			true,
		);
		expect([...byCall.keys()]).toEqual(["k1", "k2"]);
		expect(byCall.get("k1")?.map(helper => `${helper.id}:${helper.status}`)).toEqual(["A:running", "B:done"]);
		expect(byCall.get("k2")?.map(helper => helper.status)).toEqual(["running"]);
	});

	type AgentStatus = "running" | "idle" | "parked" | "aborted";
	const agent = (id: string, status: AgentStatus, lastActivity: number) => ({ id, displayName: id, kind: "sub" as const, status, hasSessionFile: true, createdAt: 0, lastActivity });
	const report = (id: string, status: "running" | "completed" | "failed", receivedAt: number) => [id, { index: 0, agent: "task", task: "", progress: { ...progress, id, status }, receivedAt }] as const;
	const states = (helpers: readonly { id: string; status: string; messageable: boolean }[]) => helpers.map(helper => `${helper.id}:${helper.status}${helper.messageable ? ":msg" : ""}`);
	const pinnedIds = (helpers: readonly Helper[]) => [...pinnedHelpers(helpers).ids];

	it("shows a helper omp keeps for a follow-up (idle or parked) as done, and it still takes a message", () => {
		const guest = {
			agents: [agent("Idle", "idle", 30), agent("Parked", "parked", 20), agent("Kept", "idle", 10), agent("Gone", "aborted", 5)],
			progress: new Map([report("Kept", "failed", 10)]),
			lifecycle: new Map(),
		};
		// A failed helper omp kept takes a message too; an aborted one omp let go of does not.
		expect(states(helpersOf(guest, true))).toEqual(["Idle:done:msg", "Parked:done:msg", "Kept:failed:msg", "Gone:stopped"]);
		expect(workSummary(null, helpersOf(guest, true), []).helpersWorking).toBe(0);
		expect(pinnedIds(helpersOf(guest, true))).toEqual([]);
	});

	it("lists running helpers first in omp's order, then finished ones newest first", () => {
		const guest = {
			agents: [agent("Old", "parked", 100), agent("Run1", "running", 50), agent("New", "idle", 300), agent("Run2", "running", 10)],
			// The latest progress report counts over omp's last activity time, which parking moves on.
			progress: new Map([report("Old", "completed", 400), report("Mid", "failed", 200)]),
			// Without a time, a helper only the lifecycle reported is the oldest.
			lifecycle: new Map([["Life", { id: "Life", agent: "task", status: "completed" as const, index: 0 }]]),
		};
		expect(states(helpersOf(guest, true))).toEqual(["Run1:running:msg", "Run2:running:msg", "Old:done:msg", "New:done:msg", "Mid:failed", "Life:done"]);
	});

	it("stops working helpers once omp is gone, and keeps done ones done without a message", () => {
		const guest = { agents: [agent("Run", "running", 1), agent("Parked", "parked", 2)], progress: new Map(), lifecycle: new Map() };
		expect(states(helpersOf(guest, false))).toEqual(["Parked:done", "Run:stopped"]);
	});

	it("shows a parked helper as running again once a message starts a new turn", () => {
		const before = {
			agents: [agent("Atlas", "parked", 1)],
			progress: new Map([report("Atlas", "completed", 1)]),
			lifecycle: new Map([["Atlas", { id: "Atlas", agent: "task", status: "completed" as const, index: 0 }]]),
		};
		expect(states(helpersOf(before, true))).toEqual(["Atlas:done:msg"]);
		// omp reports the follow-up turn as started before its progress, and the registry says running.
		const woken = { ...before, lifecycle: new Map([["Atlas", { id: "Atlas", agent: "task", status: "started" as const, index: 0 }]]) };
		expect(states(helpersOf(woken, true))).toEqual(["Atlas:running:msg"]);
		const running = { agents: [agent("Atlas", "running", 2)], progress: new Map([report("Atlas", "running", 2)]), lifecycle: woken.lifecycle };
		expect(states(helpersOf(running, true))).toEqual(["Atlas:running:msg"]);
		expect(pinnedIds(helpersOf(running, true))).toEqual(["Atlas"]);
	});

	describe("runningHelpers", () => {
		type Sources = Parameters<typeof helpersOf>[0] & object;
		/** A chat's view on a running omp (or an exited one) with these helper sources. */
		const view = (guest: Sources, live = true) => ({ guest: guest as GuestSnapshot, mode: live ? ("live" as const) : ("exited" as const), readOnly: false, follow: null });
		const cases: Sources[] = [
			{ agents: [agent("Run1", "running", 1), agent("Run2", "running", 2)], progress: new Map(), lifecycle: new Map() },
			{ agents: [agent("Idle", "idle", 3), agent("Parked", "parked", 2), agent("Gone", "aborted", 1)], progress: new Map([report("Idle", "failed", 3)]), lifecycle: new Map() },
			// The registry still says running after the task reported it finished.
			{ agents: [agent("Atlas", "running", 1)], progress: new Map([report("Atlas", "completed", 1)]), lifecycle: new Map() },
			// Known from progress or lifecycle alone; a lifecycle start wakes a parked helper.
			{ agents: [agent("Atlas", "parked", 1)], progress: new Map([report("Solo", "running", 1)]), lifecycle: new Map([["Atlas", { id: "Atlas", agent: "task", status: "started" as const, index: 0 }]]) },
			{ agents: [], progress: new Map(), lifecycle: new Map([["Bolt", { id: "Bolt", agent: "task", status: "completed" as const, index: 0 }]]) },
		];

		it("counts the running helpers helpersOf lists, and none once omp is gone", () => {
			expect(cases.map(guest => runningHelpers(view(guest)))).toEqual(cases.map(guest => helpersOf(guest, true).filter(helper => helper.status === "running").length));
			expect(cases.map(guest => runningHelpers(view(guest)))).toEqual([2, 0, 0, 2, 0]);
			expect(cases.map(guest => runningHelpers(view(guest, false)))).toEqual([0, 0, 0, 0, 0]);
			expect(runningHelpers(null)).toBe(0);
		});

		it("removes ended-guest helper authority without ending a transient reconnect", () => {
			const live = view(cases[0]!);
			expect(runningHelpers(live)).toBe(2);
			const reconnecting = { ...live, guest: { ...live.guest, phase: "reconnecting" as const } };
			expect(helpersMayRun(reconnecting)).toBe(true);
			expect(runningHelpers(reconnecting)).toBe(2);
			const ended = { ...live, guest: { ...live.guest, phase: "ended" as const } };
			expect(helpersMayRun(ended)).toBe(false);
			expect(runningHelpers(ended)).toBe(0);
			expect(helpersOf(ended.guest, helpersMayRun(ended)).every(helper => helper.status === "stopped" && !helper.messageable)).toBe(true);
		});

		it("reuses the count while the helper lists stay the same, and counts again when omp replaces one", () => {
			const agents = [agent("Run", "running", 1)];
			const guest = { agents, progress: new Map(), lifecycle: new Map() };
			expect(runningHelpers(view(guest))).toBe(1);
			// Changed in place, the same lists: the cached count stands, so nothing was walked again.
			agents.push(agent("Late", "running", 2));
			expect(runningHelpers(view({ ...guest }))).toBe(1);
			// The collab client publishes a new list or map with each helper update; replacing any one of them counts again.
			expect(runningHelpers(view({ ...guest, agents: [...agents] }))).toBe(2);
			const reported = { agents: [agent("Run", "running", 1)], progress: new Map(), lifecycle: new Map() };
			expect(runningHelpers(view(reported))).toBe(1);
			expect(runningHelpers(view({ ...reported, progress: new Map([report("Run", "completed", 3)]) }))).toBe(0);
			const parked = { agents: [agent("Run", "parked", 1)], progress: new Map(), lifecycle: new Map() };
			expect(runningHelpers(view(parked))).toBe(0);
			const woken = new Map([["Run", { id: "Run", agent: "task", status: "started" as const, index: 0 }]]);
			expect(runningHelpers(view({ ...parked, lifecycle: woken }))).toBe(1);
			expect(helpersAtWork(view(parked))).toBe(false);
			expect(helpersAtWork(view(reported))).toBe(true);
		});
	});
});

describe("foldHelpers", () => {
	const make = (id: string, status: "running" | "done" | "failed" | "stopped") => ({
		id,
		name: id,
		status,
		activity: "",
		tokens: null,
		toolCount: null,
		durationMs: null,
		durationAt: null,
		contextTokens: null,
		contextWindow: null,
		model: null,
		hasTranscript: false,
		messageable: status !== "stopped",
	});
	// helpersOf order: running, then finished newest first.
	const running = [make("R1", "running"), make("R2", "running")];
	const done = ["D1", "D2", "D3"].map(id => make(id, "done"));
	const parked = Array.from({ length: 10 }, (_, index) => make(`P${index + 1}`, "done"));
	const failed = make("F", "failed");
	const ids = (helpers: readonly { id: string }[]) => helpers.map(helper => helper.id);

	it("lists running helpers, the latest finished ones, then any older failed one, and counts the rest", () => {
		expect(RECENT_HELPERS).toBe(3);
		const helpers = [...running, ...done, ...parked, failed];
		const folded = foldHelpers(helpers, false);
		expect(ids(folded.shown)).toEqual(["R1", "R2", "D1", "D2", "D3", "F"]);
		expect(folded.earlier).toBe(10);
		const expanded = foldHelpers(helpers, true);
		expect(expanded.shown).toBe(helpers);
		expect(expanded.earlier).toBe(10);
	});

	it("retains an older helper's running child job across expand and collapse without losing the toggle count", () => {
		const helpers = [...done, ...parked.slice(0, 3)];
		const jobs = new Map([["P2", [{ jobId: "child", command: "make", intent: null, state: "running" as const, output: "", startedAt: null, durationMs: null, exitCode: null }]]]);
		const collapsed = foldHelpers(helpers, false, jobs);
		expect(ids(collapsed.shown)).toEqual(["D1", "D2", "D3", "P2"]);
		expect(collapsed.earlier).toBe(2);
		const expanded = foldHelpers(helpers, true, jobs);
		expect(expanded.shown).toBe(helpers);
		expect(expanded.earlier).toBe(2);
		expect(foldHelpers(helpers, false, jobs)).toEqual(collapsed);
	});

	it("counts a recent failed helper among the latest and never folds a running one", () => {
		const folded = foldHelpers([...running, failed, ...done, ...parked.slice(0, 2)], false);
		expect(ids(folded.shown)).toEqual(["R1", "R2", "F", "D1", "D2"]);
		expect(folded.earlier).toBe(3);
		expect(foldHelpers([...running, ...done], false)).toEqual({ shown: [...running, ...done], earlier: 0 });
	});
});

describe("transcriptHelperStates and settleHelper", () => {
	// Shapes from a saved chat: a background spawn returns with pending progress; a wait snapshot and omp's
	// async-result delivery later report the end.
	const spawn = (callId: string, id: string) => [
		call(callId, "task", { tasks: [{ name: id, agent: "astra", task: "Review." }] }),
		result(callId, "task", `Started ${id}`, {
			results: [],
			totalDurationMs: 0,
			progress: [{ index: 0, id, agent: "astra", status: "pending", task: "Complete assignment thoroughly:\n\nReview.", recentTools: [], recentOutput: [] }],
			async: { state: "running", jobId: id, type: "task" },
		}),
	];
	const delivered = (jobId: string, id: string, status: string) =>
		({
			...base(),
			type: "custom_message",
			customType: "async-result",
			display: true,
			content: `<system-notice>\nBackground job ${jobId} has completed. Resume your work using the result below.\n<task-result id="${id}" agent="astra" status="${status}" duration="21.1s">\n<meta lines="4" size="53B" />\n<output>\n{ "verdict": "APPROVED" }\n</output>\n</task-result>\n</system-notice>`,
			details: { meta: { source: { type: "report", value: "background job delivery" } }, jobs: [{ jobId, type: "task", label: id, durationMs: 6 }] },
		}) as SessionEntry;
	const exit = { ...base(), type: "custom", customType: "session_exit", data: { reason: "dispose", kind: "normal" } } as unknown as SessionEntry;
	const pendingRun = {
		id: "AdvisorContext",
		name: "AdvisorContext",
		status: "running" as const,
		activity: "",
		tokens: null,
		toolCount: null,
		durationMs: null,
		durationAt: null,
		contextTokens: null,
		contextWindow: null,
		model: null,
		hasTranscript: false,
		messageable: false,
	};

	it("follows wait snapshots and async-result deliveries, latest last", () => {
		const states = transcriptHelperStates([
			...spawn("k1", "AdvisorContext"),
			...spawn("k2", "Reviewer"),
			call("w", "wait", {}),
			result("w", "wait", "", { op: "wait", jobs: [{ id: "Reviewer", type: "task", status: "completed", label: "Reviewer", agentUrlId: "Reviewer" }] }),
			delivered("AdvisorContext", "AdvisorContext", "failed (exit 1)"),
			...spawn("k3", "Later"),
		]);
		expect(Object.fromEntries(states)).toEqual({ AdvisorContext: "failed", Reviewer: "done", Later: "running" });
	});

	it("reads a messaged helper's second run by its label", () => {
		const states = transcriptHelperStates([...spawn("k1", "AdvisorWave1Features"), delivered("AdvisorWave1Features-2", "AdvisorWave1Features", "completed")]);
		expect(states.get("AdvisorWave1Features")).toBe("done");
	});

	it("stops helpers still working at a session_exit", () => {
		const states = transcriptHelperStates([...spawn("k1", "Old"), exit, ...spawn("k2", "New")]);
		expect(Object.fromEntries(states)).toEqual({ Old: "stopped", New: "running" });
	});

	it("applies the recorded state, then stops what still works without omp", () => {
		expect(settleHelper(pendingRun, new Map([["AdvisorContext", "done"]]), false).status).toBe("done");
		expect(settleHelper(pendingRun, new Map(), true)).toBe(pendingRun);
		expect(settleHelper(pendingRun, null, false).status).toBe("stopped");
		expect(settleHelper({ ...pendingRun, status: "done", messageable: true }, null, false)).toMatchObject({ status: "done", messageable: false });
		expect(settleHelper({ ...pendingRun, messageable: true }, null, false)).toMatchObject({ status: "stopped", messageable: false });
		expect(settleHelper({ ...pendingRun, status: "failed" }, null, false).status).toBe("failed");
	});
});

describe("ompRunning", () => {
	const following = (ownership: "elsewhere" | "free" | "unknown") => ({ mode: "history" as const, readOnly: true, follow: { readable: true, error: null, ownership } });

	it("counts this tab's omp and another process following the file, never a plain saved chat or an exited omp", () => {
		expect(["starting", "live", "reconnecting"].map(mode => ompRunning({ mode: mode as "live", readOnly: false, follow: null }))).toEqual([true, true, true]);
		expect(ompRunning({ mode: "history", readOnly: false, follow: null })).toBe(false);
		expect(ompRunning({ mode: "exited", readOnly: false, follow: null })).toBe(false);
		expect(ompRunning(null)).toBe(false);
	});

	it("stops counting a read-only follower once the other process lets go of the file", () => {
		expect(ompRunning(following("elsewhere"))).toBe(true);
		expect(ompRunning(following("unknown"))).toBe(true);
		expect(ompRunning({ mode: "history", readOnly: true, follow: null })).toBe(true);
		// Elsewhere → free: the tab stays read-only until Continue here, but nothing runs the chat's work any more.
		expect(ompRunning(following("free"))).toBe(false);
	});
});

describe("activityOf", () => {
	// The `task` omp reports for a pending helper: its assignment wrapped in subagent-user-prompt.md.
	const task = "Complete assignment thoroughly:\n\n# Target\nProve the HOMEBREW_NO_ASK fix with a throwaway cask.\n\n# Change\n1. Build it";

	it("shows the assignment without omp's preamble or a heading before the helper does anything", () => {
		expect(activityOf({ task, recentTools: [], recentOutput: [] })).toBe("Prove the HOMEBREW_NO_ASK fix with a throwaway cask.");
		expect(activityOf({ task: "Complete assignment thoroughly:\n\n# Only a heading" })).toBe("Only a heading");
		expect(activityOf({ task: "Complete assignment thoroughly:\n\n" })).toBe("");
		expect(stripAssignmentPreamble(task)).toBe("# Target\nProve the HOMEBREW_NO_ASK fix with a throwaway cask.\n\n# Change\n1. Build it");
	});

	it("prefers omp's generated label to the assignment", () => {
		expect(activityOf({ task, description: "Prove the Homebrew fix" })).toBe("Prove the Homebrew fix");
	});

	it("prefers the helper's latest activity once it has some", () => {
		expect(activityOf({ stage: "Checking installer output\nMore", currentToolIntent: "Reading cask" })).toBe("Checking installer output");
		expect(activityOf({ stage: " \n ", currentToolIntent: "Reading cask" })).toBe("Reading cask");
		const base = { task, description: "Prove the Homebrew fix" };
		expect(activityOf({ ...base, recentOutput: ["Checking the tap formula next.", "Earlier line"] })).toBe("Checking the tap formula next.");
		expect(activityOf({ ...base, recentTools: [{ intent: null }, { intent: "Reading cask" }], recentOutput: ["text"] })).toBe("Reading cask");
		expect(activityOf({ ...base, lastIntent: "Running brew audit", recentTools: [{ intent: "Reading cask" }] })).toBe("Running brew audit");
		expect(activityOf({ ...base, lastIntent: "Running brew audit", currentToolIntent: "Writing test cask\nmore" })).toBe("Writing test cask");
	});
});

describe("helperJobSnapshots", () => {
	it("uses the agent handle for collided task job ids and accepts live widget updates", () => {
		const entries = [result("wait", "wait", "", { jobs: [{ id: "Atlas-2", agentUrlId: "Atlas", type: "task", stage: "Reviewing", completionPercent: 70, widget: { title: "Review", blocks: [] } }] })];
		expect(helperJobSnapshots(entries).get("Atlas")).toMatchObject({ stage: "Reviewing", completionPercent: 70, widget: { title: "Review" } });
		const tools = new Map<string, ActiveTool>([["w", { toolCallId: "w", toolName: "wait", args: {}, startedAt: 0, partialResult: { details: { jobs: [{ id: "Atlas-2", agentUrlId: "Atlas", type: "task", stage: "Finishing", completionPercent: 90, widget: { title: "Finishing", blocks: [] } }] } } }]]);
		expect(helperJobSnapshots(entries, tools).get("Atlas")).toMatchObject({ stage: "Finishing", completionPercent: 90, widget: { title: "Finishing" } });
	});
});

describe("helper names", () => {
	it("labels helpers by task id, not the agent type omp reports as their display name", () => {
		const agent = (id: string, displayName: string) => ({ id, displayName, kind: "sub" as const, status: "running" as const, hasSessionFile: true, createdAt: 0, lastActivity: 0 });
		const guest = { agents: [agent("Rollback", "task"), agent("Lead.Scout", "explore")], progress: new Map(), lifecycle: new Map() };
		expect(helpersOf(guest, true).map(helper => helper.name).sort()).toEqual(["Lead>Scout", "Rollback"]);
	});
});

describe("omp 19.1 tool commands, bash image dedup, and intent labels", () => {
	const ctx = { cwd: "/project", home: "/Users/test" };

	it("expands bash details.toolCommands for generate_image and ast_edit without duplicating bash images", () => {
		const imgCall: SessionEntry = {
			id: "a1", parentId: null, timestamp: "2026-11-23T00:00:00Z", type: "message",
			message: { role: "assistant", model: "m", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } }, stopReason: "toolUse", timestamp: 100, content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "generate_image --subject cat" } }] },
		};
		const imgRes: SessionEntry = {
			id: "r1", parentId: "a1", timestamp: "2026-11-23T00:00:01Z", type: "message",
			message: {
				role: "toolResult", toolCallId: "c1", toolName: "bash", isError: false, timestamp: 110,
				content: [{ type: "text", text: "Image saved: /tmp/gen-cat.png" }, { type: "image", mimeType: "image/png", data: "AAAA" }],
				details: { exitCode: 0, toolCommands: [{ tool: "generate_image", mode: "execute", exitCode: 0, args: { subject: "cat" }, inner: { imagePaths: ["/tmp/gen-cat.png"], imageCount: 1 } }] },
			},
		};
		const outputs = chatOutputs([imgCall, imgRes], ctx, { c1: [{ path: "/tmp/gen-cat.png", mtime: 110, size: 100 }] });
		expect(outputs).toHaveLength(1);
		expect(outputs[0]).toMatchObject({ path: "/tmp/gen-cat.png", tool: "generate_image", action: "generated", inline: { kind: "data", mimeType: "image/png", data: "AAAA" } });

		const astCall: SessionEntry = {
			id: "a2", parentId: "r1", timestamp: "2026-11-23T00:00:02Z", type: "message",
			message: { role: "assistant", model: "m", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } }, stopReason: "toolUse", timestamp: 200, content: [{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "ast_edit && resolve ok" } }] },
		};
		const astRes: SessionEntry = {
			id: "r2", parentId: "a2", timestamp: "2026-11-23T00:00:03Z", type: "message",
			message: {
				role: "toolResult", toolCallId: "c2", toolName: "bash", isError: false, timestamp: 210,
				content: [{ type: "text", text: "Applied" }],
				details: {
					exitCode: 0,
					toolCommands: [
						{ tool: "ast_edit", mode: "execute", exitCode: 0, args: {}, inner: { applied: false, fileReplacements: [{ path: "src/foo.ts" }] } },
						{ tool: "resolve", mode: "execute", exitCode: 0, args: { action: "apply" }, inner: { action: "apply", sourceToolName: "ast_edit" } },
					],
				},
			},
		};
		expect(fileEdits([astCall, astRes], ctx).get("c2")).toEqual([{ path: "/project/src/foo.ts", action: "edited", added: null, removed: null }]);
	});

	it("pairs bash Image saved lines with inline image blocks to avoid duplicate outputs", () => {
		const call: SessionEntry = {
			id: "a1", parentId: null, timestamp: "2026-11-23T00:00:00Z", type: "message",
			message: { role: "assistant", model: "m", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } }, stopReason: "toolUse", timestamp: 100, content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "render-kitty" } }] },
		};
		const res: SessionEntry = {
			id: "r1", parentId: "a1", timestamp: "2026-11-23T00:00:01Z", type: "message",
			message: {
				role: "toolResult", toolCallId: "c1", toolName: "bash", isError: false, timestamp: 110,
				content: [{ type: "text", text: "Image saved: /tmp/kitty.png\n" }, { type: "image", mimeType: "image/png", data: "AAAA" }],
				details: { exitCode: 0 },
			},
		};
		const outputs = chatOutputs([call, res], ctx, { c1: [{ path: "/tmp/kitty.png", mtime: 110, size: 100 }] });
		expect(outputs).toHaveLength(1);
		expect(outputs[0]?.path).toBe("/tmp/kitty.png");
	});

	it("deduplicates generate_image when bash Image saved writes a second temp path, and preserves successful ast_edit under a failing bash call", () => {
		const imgCall: SessionEntry = {
			id: "a3", parentId: null, timestamp: "2026-11-23T00:00:00Z", type: "message",
			message: { role: "assistant", model: "m", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } }, stopReason: "toolUse", timestamp: 300, content: [{ type: "toolCall", id: "c3", name: "bash", arguments: { command: "generate_image --subject owl" } }] },
		};
		const imgRes: SessionEntry = {
			id: "r3", parentId: "a3", timestamp: "2026-11-23T00:00:01Z", type: "message",
			message: {
				role: "toolResult", toolCallId: "c3", toolName: "bash", isError: false, timestamp: 310,
				content: [{ type: "text", text: "Image saved: /tmp/bash-decoded-owl.png\n" }, { type: "image", mimeType: "image/png", data: "BBBB" }],
				details: { exitCode: 0, toolCommands: [{ tool: "generate_image", mode: "execute", exitCode: 0, args: { subject: "owl" }, inner: { imagePaths: ["/tmp/original-owl.png"], imageCount: 1 } }] },
			},
		};
		expect(madeCandidates([imgCall, imgRes], ctx)).toEqual([]);
		const outputs = chatOutputs([imgCall, imgRes], ctx, { c3: [{ path: "/tmp/bash-decoded-owl.png", mtime: 310, size: 100 }] });
		expect(outputs).toHaveLength(1);
		expect(outputs[0]).toMatchObject({ path: "/tmp/original-owl.png", tool: "generate_image", action: "generated" });

		const astFailCall: SessionEntry = {
			id: "a4", parentId: "r3", timestamp: "2026-11-23T00:00:02Z", type: "message",
			message: { role: "assistant", model: "m", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } }, stopReason: "toolUse", timestamp: 400, content: [{ type: "toolCall", id: "c4", name: "bash", arguments: { command: "ast_edit ...; npm test" } }] },
		};
		const astFailRes: SessionEntry = {
			id: "r4", parentId: "a4", timestamp: "2026-11-23T00:00:03Z", type: "message",
			message: {
				role: "toolResult", toolCallId: "c4", toolName: "bash", isError: true, timestamp: 410,
				content: [{ type: "text", text: "test failed" }],
				details: {
					exitCode: 1,
					toolCommands: [{ tool: "ast_edit", mode: "execute", exitCode: 0, args: {}, inner: { applied: true, fileReplacements: [{ path: "src/bar.ts" }] } }],
				},
			},
		};
		expect(fileEdits([astFailCall, astFailRes], ctx).get("c4")).toEqual([{ path: "/project/src/bar.ts", action: "edited", added: null, removed: null }]);
		expect(chatOutputs([astFailCall, astFailRes], ctx)).toMatchObject([{ path: "/project/src/bar.ts", tool: "ast_edit", action: "edited" }]);

		// A bash call mixing generate_image with another terminal image cannot prove which image the generator made, so both
		// stay with bash's own `Image saved:` paths and the generator keeps the path from its details.
		const mixCall: SessionEntry = {
			id: "a5", parentId: "r4", timestamp: "2026-11-23T00:00:04Z", type: "message",
			message: { role: "assistant", model: "m", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } }, stopReason: "toolUse", timestamp: 500, content: [{ type: "toolCall", id: "c5", name: "bash", arguments: { command: "generate_image --subject owl && render-kitty" } }] },
		};
		const mixRes: SessionEntry = {
			id: "r5", parentId: "a5", timestamp: "2026-11-23T00:00:05Z", type: "message",
			message: {
				role: "toolResult", toolCallId: "c5", toolName: "bash", isError: false, timestamp: 510,
				content: [
					{ type: "text", text: "Image saved: /tmp/gen-temp.png\nImage saved: /tmp/kitty-extra.png\n" },
					{ type: "image", mimeType: "image/png", data: "GEN1" },
					{ type: "image", mimeType: "image/png", data: "KIT2" },
				],
				details: { exitCode: 0, toolCommands: [{ tool: "generate_image", mode: "execute", exitCode: 0, args: { subject: "owl" }, inner: { imagePaths: ["/tmp/original-owl.png"], imageCount: 1 } }] },
			},
		};
		const mixedOutputs = chatOutputs([mixCall, mixRes], ctx);
		expect(mixedOutputs.filter(output => output.tool === "bash").map(output => [output.path, output.inline && "data" in output.inline ? output.inline.data : null])).toEqual([
			["/tmp/kitty-extra.png", "KIT2"],
			["/tmp/gen-temp.png", "GEN1"],
		]);
		expect(mixedOutputs.find(output => output.tool === "generate_image")).toMatchObject({ path: "/tmp/original-owl.png" });
	});

	it("trims spotlight ranking instructions from helper intents", () => {
		expect(activityOf({ currentToolIntent: "Reading config: prefer user overrides" })).toBe("Reading config");
		expect(activityOf({ lastIntent: "Inspecting src/a.ts:12" })).toBe("Inspecting src/a.ts:12");
	});
});

describe("WeakMap derivation caches and startedAt fallback", () => {
	const countIndexZeroReads = (entries: SessionEntry[]) => {
		let reads = 0;
		const proxy = new Proxy(entries, {
			get(target, prop, receiver) {
				if (prop === "0") reads++;
				return Reflect.get(target, prop, receiver);
			},
		});
		return { proxy, reads: () => reads };
	};

	it("scans committed entries once in transcriptItems across all entry consumers and rescans on a new array", () => {
		const ctx = { cwd: "/proj", home: "/home/me", platform: "linux" };
		const entries: SessionEntry[] = [
			call("t1", "todo", { op: "init" }, 10),
			result("t1", "todo", "", { phases: [{ name: "P1", tasks: [{ content: "step", status: "in_progress" }] }] }, false, 15),
			call("w1", "write", { path: "src/app.ts", content: "export {};" }, 20),
			result("w1", "write", "ok", { resolvedPath: "/proj/src/app.ts" }, false, 25),
			call("b1", "bash", { command: "python make.py out.png", async: true }, 30),
			result("b1", "bash", "started", { async: { jobId: "j1", state: "running" } }, false, 35),
			call("j1", "job", {}, 40),
			result("j1", "job", "", { jobs: [{ id: "j1", type: "task", status: "running", stage: "scan" }] }, false, 45),
			call("h1", "task", {}, 50),
			result("h1", "task", "", { results: [{ id: "Atlas", exitCode: 0 }] }, false, 55),
		];
		const tracked = countIndexZeroReads(entries);
		expect(todoUpdates(tracked.proxy)).toHaveLength(1);
		expect(latestTodo(tracked.proxy)).toHaveLength(1);
		expect(fileEdits(tracked.proxy, ctx).get("w1")).toHaveLength(1);
		expect(backgroundJobs(tracked.proxy, true)).toHaveLength(1);
		expect(helperJobSnapshots(tracked.proxy).get("j1")?.stage).toBe("scan");
		expect(chatOutputs(tracked.proxy, ctx)).toHaveLength(1);
		expect(madeCandidates(tracked.proxy, ctx)).toHaveLength(1);
		expect(transcriptHelperStates(tracked.proxy).get("Atlas")).toBe("done");
		expect(tracked.reads()).toBe(1);

		const appended = countIndexZeroReads([
			...entries,
			call("w2", "write", { path: "src/next.ts", content: "export const n = 1;" }, 60),
			result("w2", "write", "ok", { resolvedPath: "/proj/src/next.ts" }, false, 65),
		]);
		expect(fileEdits(appended.proxy, ctx).size).toBe(2);
		expect(todoUpdates(appended.proxy)).toHaveLength(1);
		expect(appended.reads()).toBe(1);
	});

	it("caches todoUpdates, fileEdits, and backgroundJobs and invalidates on secondary argument changes", () => {
		const entries: SessionEntry[] = [
			call("t1", "todo", { op: "init" }, 10),
			result("t1", "todo", "", { phases: [{ name: "P1", tasks: [{ content: "a", status: "pending" }] }] }, false, 15),
			call("w1", "write", { path: "rel.ts", content: "x" }, 20),
			result("w1", "write", "ok", {}, false, 25),
			call("b1", "bash", { command: "npm run dev", async: true }, 100),
			result("b1", "bash", "running", { async: { jobId: "bg_1", state: "running" } }, false, 110),
		];

		expect(todoUpdates(entries)).toBe(todoUpdates(entries));

		const editsA1 = fileEdits(entries, { cwd: "/proj-a", home: "/home/me" });
		const editsA2 = fileEdits(entries, { cwd: "/proj-a", home: "/home/me" });
		const editsB = fileEdits(entries, { cwd: "/proj-b", home: "/home/me" });
		expect(editsA2).toBe(editsA1);
		expect(editsB).not.toBe(editsA1);
		expect(editsA1.get("w1")?.[0]?.path).toBe("/proj-a/rel.ts");
		expect(editsB.get("w1")?.[0]?.path).toBe("/proj-b/rel.ts");

		const active1 = new Map<string, ActiveTool>();
		const bg1 = new Map<string, ActiveTool>();
		const jobs1 = backgroundJobs(entries, true, active1, bg1, "/proj-a", undefined, 50);
		const jobs2 = backgroundJobs(entries, true, active1, bg1, "/proj-a", undefined, 50);
		expect(jobs2).toBe(jobs1);
		expect(jobs1[0]?.state).toBe("running");

		expect(backgroundJobs(entries, false, active1, bg1, "/proj-a", undefined, 50)[0]?.state).toBe("cancelled");
		expect(backgroundJobs(entries, true, active1, bg1, "/proj-a", undefined, 200)[0]?.state).toBe("cancelled");
		const withNative = backgroundJobs(entries, true, active1, bg1, "/proj-a", [{ id: "bg_1", intent: "Dev server", caption: "Listening" }], 50);
		expect(withNative[0]?.caption).toBe("Listening");
		const active2 = new Map<string, ActiveTool>([
			["b1", { toolCallId: "b1", toolName: "bash", args: { command: "npm run dev", async: true }, startedAt: 100, partialResult: { details: { async: { jobId: "bg_1", state: "completed" }, output: "done" } } }],
		]);
		expect(backgroundJobs(entries, true, active2, bg1, "/proj-a", undefined, 50)[0]?.state).toBe("completed");
	});

	it("falls back to entry.timestamp when tool_execution_start startedAt is empty or unparseable", () => {
		const fallbackTime = Date.parse("2026-06-01T12:00:00Z");
		const validStartTime = Date.parse("2026-06-01T11:59:50Z");
		const resultTime = Date.parse("2026-06-01T12:00:10Z");
		const ctx = { cwd: "/proj", home: "/home/me" };
		const entries: SessionEntry[] = [
			call("c-empty", "bash", { command: "touch out/out1.txt" }, resultTime + 5000),
			{ id: "s1", parentId: null, type: "custom", customType: "tool_execution_start", timestamp: "2026-06-01T12:00:00Z", data: { toolCallId: "c-empty", startedAt: "" } },
			result("c-empty", "bash", "ok", {}, false, resultTime),
			call("c-invalid", "bash", { command: "touch out/out2.txt" }, resultTime + 5000),
			{ id: "s2", parentId: null, type: "custom", customType: "tool_execution_start", timestamp: "2026-06-01T12:00:00Z", data: { toolCallId: "c-invalid", startedAt: "not-a-date" } },
			result("c-invalid", "bash", "ok", {}, false, resultTime),
			call("c-valid", "bash", { command: "touch out/out3.txt" }, resultTime + 5000),
			{ id: "s3", parentId: null, type: "custom", customType: "tool_execution_start", timestamp: "2026-06-01T12:00:00Z", data: { toolCallId: "c-valid", startedAt: "2026-06-01T11:59:50Z" } },
			result("c-valid", "bash", "ok", {}, false, resultTime),
		];
		const candidates = madeCandidates(entries, ctx);
		expect(candidates.find(item => item.id === "c-empty")?.start).toBe(fallbackTime);
		expect(candidates.find(item => item.id === "c-invalid")?.start).toBe(fallbackTime);
		expect(candidates.find(item => item.id === "c-valid")?.start).toBe(validStartTime);
	});

	it("preserves unchanged helpersByCall references across equal helper snapshots", () => {
		const guest1 = {
			agents: [{ id: "h1", kind: "sub", status: "running", displayName: "One", hasSessionFile: false, createdAt: 0, lastActivity: 0 }],
			progress: new Map([["h1", { parentToolCallId: "call-1", index: 0, receivedAt: 1000, progress: { id: "h1", status: "running", agent: "explore", tokens: 10, toolCount: 1 } }]]),
			lifecycle: new Map(),
		} as unknown as Pick<GuestSnapshot, "agents" | "progress" | "lifecycle">;
		const guest2 = {
			agents: [{ id: "h1", kind: "sub", status: "running", displayName: "One", hasSessionFile: false, createdAt: 0, lastActivity: 0 }],
			progress: new Map([["h1", { parentToolCallId: "call-1", index: 0, receivedAt: 1000, progress: { id: "h1", status: "running", agent: "explore", tokens: 10, toolCount: 1 } }]]),
			lifecycle: new Map(),
		} as unknown as Pick<GuestSnapshot, "agents" | "progress" | "lifecycle">;

		const map1 = stabilizeHelpersByCall(new Map(), helpersByCall(guest1, true));
		const map2 = stabilizeHelpersByCall(map1, helpersByCall(guest2, true));
		expect(map2).toBe(map1);
		expect(map2.get("call-1")).toBe(map1.get("call-1"));
		expect(map2.get("call-1")?.[0]).toBe(map1.get("call-1")?.[0]);
	});
});

describe("omp 19.9.0 media outputs", () => {
	const ctx = { cwd: "/project", home: "/Users/test" };

	it("tracks generate_media outputs as generated images", () => {
		const entries: SessionEntry[] = [
			call("gm1", "generate_media", { op: "image", subject: "Lighthouse" }),
			result("gm1", "generate_media", "Saved", {
				images: [{ type: "image", mimeType: "image/png", data: "AAAA" }],
				imagePaths: ["/tmp/lighthouse.png"],
			}),
		];
		const outputs = chatOutputs(entries, ctx);
		expect(outputs).toHaveLength(1);
		expect(outputs[0]).toMatchObject({ path: "/tmp/lighthouse.png", tool: "generate_media", action: "generated", kind: "image" });
	});

	it("tracks eval details.mediaPaths and read details.mediaPath without duplicating paired images", () => {
		const entries: SessionEntry[] = [
			call("ev1", "eval", { language: "python", code: "render()" }),
			result("ev1", "eval", "Done", {
				mediaPaths: ["/tmp/voice.wav", "/tmp/scene.glb"],
			}),
			call("rd1", "read", { path: "/tmp/clip.mp4" }),
			result("rd1", "read", "Video", { mediaPath: "/tmp/clip.mp4" }),
			call("rd2", "read", { path: "/tmp/photo.png" }),
			{
				...base(),
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "rd2",
					toolName: "read",
					content: [{ type: "image", mimeType: "image/png", data: "BBBB" }],
					details: { mediaPath: "/tmp/photo.png" },
					isError: false,
					timestamp: 0,
				},
			},
		];
		const outputs = chatOutputs(entries, ctx);
		expect(outputs.filter(o => o.path === "/tmp/voice.wav")).toMatchObject([{ tool: "eval", action: "made", kind: "file" }]);
		expect(outputs.filter(o => o.path === "/tmp/scene.glb")).toMatchObject([{ tool: "eval", action: "made", kind: "file" }]);
		expect(outputs.filter(o => o.path === "/tmp/clip.mp4")).toMatchObject([{ tool: "read", action: "viewed", kind: "file" }]);
		expect(outputs.filter(o => o.path === "/tmp/photo.png")).toHaveLength(1);
	});
});


