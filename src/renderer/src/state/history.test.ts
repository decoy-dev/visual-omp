import { describe, expect, it } from "vitest";
import { deriveSubjects } from "../features/live-preview/subjects";
import { backgroundJobs, transcriptHelperStates } from "../features/panes/derive";
import { activeBranch, extendSessionHistory, parseSessionHistory, savedParents } from "./history";
import { parseScheduledPrompts } from "./scheduledPrompts";

const lines = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n");

describe("parseSessionHistory", () => {
	it("shows only the branch ending at the last entry after a rewind", () => {
		const text = lines(
			{ type: "title", v: 1, title: "Fix coupon bug", pad: "   " },
			{ type: "session", version: 3, id: "s1", cwd: "/p", timestamp: "2026-01-01T00:00:00Z", title: "old title" },
			{ type: "message", id: "a", parentId: null, message: { role: "user", content: "first" } },
			{ type: "message", id: "b", parentId: "a", message: { role: "assistant", content: [] } },
			{ type: "message", id: "c", parentId: "b", message: { role: "user", content: "abandoned branch" } },
			// Rewound to `b`, then continued on a new branch:
			{ type: "message", id: "d", parentId: "b", message: { role: "user", content: "new branch" } },
		);
		const history = parseSessionHistory(text);
		expect(history.entries.map(entry => (entry as { id: string }).id)).toEqual(["a", "b", "d"]);
		expect(history.title).toBe("Fix coupon bug");
		expect(history.header?.id).toBe("s1");
	});

	it("parses a file whose last line has no trailing newline and survives parent cycles", () => {
		const text = lines(
			{ type: "session", version: 3, id: "s2", cwd: "/p", timestamp: "2026-01-01T00:00:00Z" },
			{ type: "message", id: "x", parentId: "y", message: { role: "user", content: "x" } },
			{ type: "message", id: "y", parentId: "x", message: { role: "user", content: "y" } },
		);
		const history = parseSessionHistory(text);
		expect(history.entries.map(entry => (entry as { id: string }).id)).toEqual(["x", "y"]);
		expect(history.title).toBeNull();
	});

	it("extends with appended lines, following a rewind and a renamed title slot, and keeps earlier entries", () => {
		const base = parseSessionHistory(
			lines(
				{ type: "title", v: 1, title: "Old", pad: "" },
				{ type: "session", version: 3, id: "s3", cwd: "/p", timestamp: "2026-01-01T00:00:00Z" },
				{ type: "message", id: "a", parentId: null, message: { role: "user", content: "a" } },
				{ type: "message", id: "b", parentId: "a", message: { role: "assistant", content: [] } },
			),
		);
		const next = extendSessionHistory(
			base,
			`${lines(
				{ type: "title", v: 1, title: "New", pad: "" },
				{ type: "message", id: "c", parentId: "a", message: { role: "user", content: "rewound" } },
			)}\n`,
		);
		expect(next.entries.map(entry => entry.id)).toEqual(["a", "c"]);
		expect(next.entries[0]).toBe(base.entries[0]);
		expect(next.title).toBe("New");
		expect(next.header?.id).toBe("s3");
		expect(extendSessionHistory(next, "")).toBe(next);
	});

	it("keeps the recorded active leaf when a late off-branch entry is appended", () => {
		// Reduced metadata from ArtExtract.jsonl, lines 138-140, in the owner's 18.12.4
		// session dated 2026-10-21. Message content and earlier ancestry are omitted.
		const base = parseSessionHistory(lines(
			{ type: "custom", id: "ca3d7b8b", parentId: null, customType: "tool_execution_start" },
			{ type: "message", id: "0083f81e", parentId: "ca3d7b8b", message: { role: "toolResult", content: [] } },
		));
		const marker = lines({ type: "model_usage", id: "25234517", parentId: "ca3d7b8b", activeLeafId: "0083f81e" });
		const followed = extendSessionHistory(base, marker);
		expect(followed.entries.map(entry => entry.id)).toEqual(["ca3d7b8b", "0083f81e"]);
		expect(followed.entries[0]).toBe(base.entries[0]);
		expect(followed.entries[1]).toBe(base.entries[1]);
		expect(activeBranch(followed.all).map(entry => entry.id)).toEqual(["ca3d7b8b", "0083f81e"]);
		expect(savedParents(followed)?.get("0083f81e")).toBe("ca3d7b8b");
		expect(parseSessionHistory(lines(...base.all) + "\n" + marker).entries).toEqual(followed.entries);
		expect(followed.all.map(entry => entry.id)).toContain("25234517");
	});

	it("restores an empty branch and recovers a captured leaf removed by a rewrite", () => {
		const base = { type: "message", id: "a", parentId: null, message: { role: "user", content: "first" } };
		const late = { type: "message", id: "late", parentId: "a", activeLeafId: null, message: { role: "toolResult", content: [] } };
		expect(parseSessionHistory(lines(base, late)).entries).toEqual([]);
		expect(parseSessionHistory(lines(base, { ...late, activeLeafId: "removed" })).entries.map(entry => entry.id)).toEqual(["a"]);
		expect(parseSessionHistory(lines({ ...late, activeLeafId: "removed" })).entries).toEqual([]);
		expect(parseSessionHistory(lines(base, { ...late, activeLeafId: "late" })).entries.map(entry => entry.id)).toEqual(["a", "late"]);
	});

	it("accepts all seven SessionEntry variants, all six WireMessage roles, upstream assistant blocks, and bookkeeping ancestry", () => {
		const text = lines(
			{ type: "session", id: "full-session", cwd: "/project", title: "Header title" },
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-01-01T00:00:01Z",
				message: {
					role: "user",
					content: [{ type: "text", text: "Hello" }, { type: "image", mimeType: "image/png", data: "AAAA" }],
					richText: ["Hello ", { type: "skill", name: "deploy" }],
					timestamp: 1000,
				},
			},
			{
				type: "message",
				id: "d1",
				parentId: "u1",
				message: { role: "developer", content: "Policy", timestamp: 1001 },
			},
			{
				type: "message",
				id: "a1",
				parentId: "d1",
				message: {
					role: "assistant",
					model: "anthropic/claude-opus",
					provider: "anthropic",
					stopReason: "toolUse",
					usage: { input: 10, output: 20, cacheRead: 1, cacheWrite: 2, totalTokens: 33, cost: { total: 0.01 } },
					content: [
						{ type: "thinking", thinking: "Step 1", narration: true, duration: 50 },
						{ type: "redactedThinking", data: "opaque" },
						{ type: "text", text: "Running tool" },
						{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "ls" }, intent: "List files" },
						{ type: "fallback", from: { model: "a" }, to: { model: "b" } },
						{ type: "anthropicServerTool", id: "srv-1", name: "web_search", input: { query: "omp" } },
					],
					timestamp: 1002,
				},
			},
			{
				type: "custom",
				id: "sp1",
				parentId: "a1",
				customType: "scheduled_prompts",
				data: { prompts: [{ id: 1, text: "Ping", dueAt: 5000, createdAt: 1000 }] },
			},
			{
				type: "message",
				id: "tr1",
				parentId: "sp1",
				message: { role: "toolResult", toolCallId: "tc-1", toolName: "bash", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 1003 },
			},
			{
				type: "message",
				id: "sh1",
				parentId: "tr1",
				message: { role: "bashExecution", command: "echo hi", output: "hi\n", cancelled: false, truncated: false, exitCode: 0, timestamp: 1004 },
			},
			{
				type: "message",
				id: "py1",
				parentId: "sh1",
				message: { role: "pythonExecution", code: "print(1)", output: "1\n", cancelled: false, truncated: false, exitCode: 0, timestamp: 1005 },
			},
			{
				type: "custom_message",
				id: "cm1",
				parentId: "py1",
				customType: "collab-prompt",
				content: "Guest note",
				display: true,
				details: { from: "Alex" },
			},
			{
				type: "compaction",
				id: "cmp1",
				parentId: "cm1",
				summary: "Compacted earlier turns",
				firstKeptEntryId: "u1",
				tokensBefore: 12000,
				method: "handoff",
			},
			{
				type: "branch_summary",
				id: "bs1",
				parentId: "cmp1",
				fromId: "u1",
				summary: "Summary of branch",
			},
			{
				type: "model_change",
				id: "mc1",
				parentId: "bs1",
				model: "openai/gpt-5",
				resolvedModelIsFallback: true,
				fallback: { from: "anthropic/claude-opus", trigger: "request-error", reason: "503" },
			},
			{
				type: "thinking_level_change",
				id: "tc1",
				parentId: "mc1",
				thinkingLevel: "high",
				configured: "auto",
			},
			{
				type: "model_usage",
				id: "mu1",
				parentId: "tc1",
				activeLeafId: "tc1",
			},
		);

		const history = parseSessionHistory(text);
		expect(history.header).toEqual({ type: "session", id: "full-session", cwd: "/project", timestamp: "", title: "Header title" });
		expect(history.title).toBe("Header title");
		expect(history.entries.map(entry => entry.id)).toEqual(["u1", "d1", "a1", "sp1", "tr1", "sh1", "py1", "cm1", "cmp1", "bs1", "mc1", "tc1"]);
		expect(history.entries[3]).toEqual({
			type: "custom",
			id: "sp1",
			parentId: "a1",
			timestamp: "",
			customType: "scheduled_prompts",
			data: { prompts: [{ id: 1, text: "Ping", dueAt: 5000, createdAt: 1000 }] },
		});
		expect(history.entries.map(entry => entry.id)).not.toContain("mu1");
		expect(history.all.map(entry => entry.id)).toContain("sp1");
		expect(history.all.map(entry => entry.id)).toContain("mu1");
		expect(savedParents(history)?.get("tr1")).toBe("sp1");

		const assistant = history.entries[2];
		expect(assistant?.type).toBe("message");
		if (assistant?.type === "message" && assistant.message.role === "assistant") {
			// Unknown well-formed anthropicServerTool block is filtered out while the 5 known blocks remain intact.
			expect(assistant.message.content.map(block => block.type)).toEqual(["thinking", "redactedThinking", "text", "toolCall", "fallback"]);
		}
		const user = history.entries[0];
		if (user?.type === "message" && user.message.role === "user") {
			expect(user.message.richText).toEqual(["Hello ", { type: "skill", name: "deploy" }]);
		}
	});

	it("filters malformed JSONL headers and entries safely without throwing or overwriting valid headers", () => {
		const rawLines = [
			"null",
			"42",
			'"str"',
			"[]",
			"{broken-json",
			JSON.stringify({ type: "title", title: 123 }),
			JSON.stringify({ type: "session", id: "good-header", cwd: "/project", timestamp: "2026-01-01T00:00:00Z", title: "Good title" }),
			// Malformed session headers must never overwrite the valid header above.
			JSON.stringify({ type: "session" }),
			JSON.stringify({ type: "session", id: "", cwd: "/project" }),
			JSON.stringify({ type: "session", id: 123, cwd: "/project" }),
			JSON.stringify({ type: "session", id: "bad-cwd", cwd: null }),
			JSON.stringify({ type: "session", id: "bad-ts", cwd: "/project", timestamp: 999 }),
			JSON.stringify({ type: "session", id: "bad-title", cwd: "/project", title: { nested: true } }),
			// Valid initial prompt.
			JSON.stringify({ type: "message", id: "u1", parentId: null, message: { role: "user", content: "Valid prompt" } }),
			// Malformed base tree fields.
			JSON.stringify({ type: "message", id: 42, parentId: "u1", message: { role: "user", content: "bad id" } }),
			JSON.stringify({ type: "message", id: "bad-parent", parentId: 123, message: { role: "user", content: "bad parent" } }),
			JSON.stringify({ type: "message", id: "bad-leaf", parentId: "u1", activeLeafId: {}, message: { role: "user", content: "bad leaf" } }),
			JSON.stringify({ type: "message", id: "bad-ts", parentId: "u1", timestamp: 123, message: { role: "user", content: "bad ts" } }),
			// Malformed messages across every role.
			JSON.stringify({ type: "message", id: "m-null", parentId: "u1", message: null }),
			JSON.stringify({ type: "message", id: "m-norole", parentId: "u1", message: { content: "x" } }),
			JSON.stringify({ type: "message", id: "u-null", parentId: "u1", message: { role: "user", content: null } }),
			JSON.stringify({ type: "message", id: "u-badimg", parentId: "u1", message: { role: "user", content: [{ type: "image", data: 123 }] } }),
			JSON.stringify({ type: "message", id: "a-str", parentId: "u1", message: { role: "assistant", content: "not-array" } }),
			JSON.stringify({ type: "message", id: "a-nullblk", parentId: "u1", message: { role: "assistant", content: [null] } }),
			JSON.stringify({ type: "message", id: "a-badtxt", parentId: "u1", message: { role: "assistant", content: [{ type: "text", text: null }] } }),
			JSON.stringify({ type: "message", id: "a-badthink", parentId: "u1", message: { role: "assistant", content: [{ type: "thinking", thinking: 1 }] } }),
			JSON.stringify({ type: "message", id: "a-badtc", parentId: "u1", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: "nope" }] } }),
			JSON.stringify({ type: "message", id: "a-badfb", parentId: "u1", message: { role: "assistant", content: [{ type: "fallback", from: {}, to: { model: "b" } }] } }),
			JSON.stringify({ type: "message", id: "a-badstop", parentId: "u1", message: { role: "assistant", content: [], stopReason: "bogus" } }),
			JSON.stringify({ type: "message", id: "a-badusage", parentId: "u1", message: { role: "assistant", content: [], usage: "broken" } }),
			JSON.stringify({ type: "message", id: "tr-bad", parentId: "u1", message: { role: "toolResult", content: "not-array" } }),
			JSON.stringify({ type: "message", id: "sh-bad", parentId: "u1", message: { role: "bashExecution", output: "out" } }),
			JSON.stringify({ type: "message", id: "py-bad", parentId: "u1", message: { role: "pythonExecution", output: "out" } }),
			// Malformed non-message SessionEntry variants.
			JSON.stringify({ type: "custom", id: "c-bad-num", parentId: "u1", customType: 123 }),
			JSON.stringify({ type: "custom", id: "c-bad-empty", parentId: "u1", customType: "" }),
			JSON.stringify({ type: "custom", id: "c-bad-null", parentId: "u1", customType: null }),
			JSON.stringify({ type: "custom", id: "c-bad-obj", parentId: "u1", customType: {} }),
			JSON.stringify({ type: "custom", id: "c-bad-arr", parentId: "u1", customType: [] }),
			JSON.stringify({ type: "custom_message", id: "cm-bad", parentId: "u1", customType: "x", content: "hi", display: "yes" }),
			JSON.stringify({ type: "compaction", id: "cmp-bad", parentId: "u1", summary: 12345 }),
			JSON.stringify({ type: "branch_summary", id: "bs-bad", parentId: "u1", summary: null }),
			JSON.stringify({ type: "model_change", id: "mc-bad", parentId: "u1", model: 42 }),
			JSON.stringify({ type: "thinking_level_change", id: "tl-bad", parentId: "u1", thinkingLevel: 99 }),
		].join("\n");

		const history = parseSessionHistory(rawLines);
		expect(history.header).toEqual({
			type: "session",
			id: "good-header",
			cwd: "/project",
			timestamp: "2026-01-01T00:00:00Z",
			title: "Good title",
		});
		expect(history.title).toBe("Good title");
		expect(history.entries.map(entry => entry.id)).toEqual(["u1"]);
		expect(history.all.map(entry => entry.id)).toEqual(["u1"]);
	});

	it("keeps a valid user prompt when richText is malformed and bridges over mid-branch corruption", () => {
		const text = lines(
			{ type: "message", id: "u1", parentId: null, message: { role: "user", content: "First prompt", richText: "not-an-array" } },
			{ type: "message", id: "corrupt", parentId: "u1", message: { role: "assistant", content: "NOT_AN_ARRAY" } },
			{ type: "message", id: "u2", parentId: "corrupt", message: { role: "user", content: "Recovered prompt" } },
		);
		const history = parseSessionHistory(text);
		expect(history.entries.map(entry => entry.id)).toEqual(["u1", "u2"]);
		const first = history.entries[0];
		expect(first?.type).toBe("message");
		if (first?.type === "message" && first.message.role === "user") {
			expect(first.message.content).toBe("First prompt");
			expect(first.message.richText).toBeUndefined();
		}
	});

	it("preserves session_exit job archival and tool_execution_start timestamps for backgroundJobs", () => {
		const startedFirst = "2026-10-01T00:00:05.000Z";
		const startedSecond = "2026-10-01T00:00:15.000Z";
		const text = lines(
			{
				type: "message",
				id: "a1",
				parentId: null,
				timestamp: "2026-10-01T00:00:01.000Z",
				message: {
					role: "assistant",
					timestamp: Date.parse("2026-10-01T00:00:01.000Z"),
					content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "npm run first", async: true }, intent: "First worker" }],
				},
			},
			{
				type: "custom",
				id: "ts1",
				parentId: "a1",
				timestamp: startedFirst,
				customType: "tool_execution_start",
				data: { toolCallId: "call-1", toolName: "bash", startedAt: startedFirst },
			},
			{
				type: "message",
				id: "r1",
				parentId: "ts1",
				timestamp: "2026-10-01T00:00:06.000Z",
				message: {
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "bash",
					content: [{ type: "text", text: "started first" }],
					details: { async: { jobId: "bg_1", state: "running", type: "bash" } },
					timestamp: Date.parse("2026-10-01T00:00:06.000Z"),
				},
			},
			{
				type: "custom",
				id: "e1",
				parentId: "r1",
				timestamp: "2026-10-01T00:00:10.000Z",
				customType: "session_exit",
				data: { reason: "dispose", kind: "normal" },
			},
			{
				type: "message",
				id: "a2",
				parentId: "e1",
				timestamp: "2026-10-01T00:00:11.000Z",
				message: {
					role: "assistant",
					timestamp: Date.parse("2026-10-01T00:00:11.000Z"),
					content: [{ type: "toolCall", id: "call-2", name: "bash", arguments: { command: "npm run second", async: true }, intent: "Second worker" }],
				},
			},
			{
				type: "custom",
				id: "ts2",
				parentId: "a2",
				timestamp: startedSecond,
				customType: "tool_execution_start",
				data: { toolCallId: "call-2", toolName: "bash", startedAt: startedSecond },
			},
			{
				type: "message",
				id: "r2",
				parentId: "ts2",
				timestamp: "2026-10-01T00:00:16.000Z",
				message: {
					role: "toolResult",
					toolCallId: "call-2",
					toolName: "bash",
					content: [{ type: "text", text: "started second" }],
					details: { async: { jobId: "bg_1", state: "running", type: "bash" } },
					timestamp: Date.parse("2026-10-01T00:00:16.000Z"),
				},
			},
		);

		const history = parseSessionHistory(text);
		expect(history.entries.map(entry => entry.id)).toEqual(["a1", "ts1", "r1", "e1", "a2", "ts2", "r2"]);

		const liveJobs = backgroundJobs(history.entries, true);
		expect(liveJobs).toHaveLength(2);
		expect(liveJobs[0]).toMatchObject({
			jobId: "bg_1",
			command: "npm run second",
			state: "running",
			processKey: "1:current",
			toolCallId: "call-2",
			startedAt: Date.parse(startedSecond),
		});
		expect(liveJobs[1]).toMatchObject({
			jobId: "bg_1",
			command: "npm run first",
			state: "cancelled",
			processKey: "0:current",
			toolCallId: "call-1",
			startedAt: Date.parse(startedFirst),
		});

		const savedJobs = backgroundJobs(history.entries, false);
		expect(savedJobs).toHaveLength(2);
		expect(savedJobs[0]).toMatchObject({
			jobId: "bg_1",
			command: "npm run second",
			state: "cancelled",
			processKey: "1:current",
			toolCallId: "call-2",
			startedAt: Date.parse(startedSecond),
		});
		expect(savedJobs[1]).toMatchObject({
			jobId: "bg_1",
			command: "npm run first",
			state: "cancelled",
			processKey: "0:current",
			toolCallId: "call-1",
			startedAt: Date.parse(startedFirst),
		});
	});

	it("preserves session_exit settling for transcriptHelperStates", () => {
		const text = lines(
			{
				type: "message",
				id: "a1",
				parentId: null,
				timestamp: "2026-10-01T00:00:01.000Z",
				message: {
					role: "assistant",
					timestamp: Date.parse("2026-10-01T00:00:01.000Z"),
					content: [{ type: "toolCall", id: "k1", name: "task", arguments: { tasks: [{ name: "OldHelper", agent: "astra", task: "Audit." }] } }],
				},
			},
			{
				type: "message",
				id: "r1",
				parentId: "a1",
				timestamp: "2026-10-01T00:00:02.000Z",
				message: {
					role: "toolResult",
					toolCallId: "k1",
					toolName: "task",
					content: [{ type: "text", text: "Started OldHelper" }],
					details: {
						results: [],
						totalDurationMs: 0,
						progress: [{ index: 0, id: "OldHelper", agent: "astra", status: "pending", task: "Audit.", recentTools: [], recentOutput: [] }],
						async: { state: "running", jobId: "OldHelper", type: "task" },
					},
					timestamp: Date.parse("2026-10-01T00:00:02.000Z"),
				},
			},
			{
				type: "custom",
				id: "e1",
				parentId: "r1",
				timestamp: "2026-10-01T00:00:05.000Z",
				customType: "session_exit",
				data: { reason: "dispose", kind: "normal" },
			},
			{
				type: "message",
				id: "a2",
				parentId: "e1",
				timestamp: "2026-10-01T00:00:06.000Z",
				message: {
					role: "assistant",
					timestamp: Date.parse("2026-10-01T00:00:06.000Z"),
					content: [{ type: "toolCall", id: "k2", name: "task", arguments: { tasks: [{ name: "NewHelper", agent: "astra", task: "Verify." }] } }],
				},
			},
			{
				type: "message",
				id: "r2",
				parentId: "a2",
				timestamp: "2026-10-01T00:00:07.000Z",
				message: {
					role: "toolResult",
					toolCallId: "k2",
					toolName: "task",
					content: [{ type: "text", text: "Started NewHelper" }],
					details: {
						results: [],
						totalDurationMs: 0,
						progress: [{ index: 0, id: "NewHelper", agent: "astra", status: "pending", task: "Verify.", recentTools: [], recentOutput: [] }],
						async: { state: "running", jobId: "NewHelper", type: "task" },
					},
					timestamp: Date.parse("2026-10-01T00:00:07.000Z"),
				},
			},
		);

		const history = parseSessionHistory(text);
		expect(Object.fromEntries(transcriptHelperStates(history.entries))).toEqual({
			OldHelper: "stopped",
			NewHelper: "running",
		});
	});

	it("preserves tool_execution_start timestamps for deriveSubjects", () => {
		const startedAt = "2026-10-01T00:00:05.000Z";
		const text = lines(
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-10-01T00:00:00.000Z",
				message: { role: "user", content: "Draw a poster", timestamp: Date.parse("2026-10-01T00:00:00.000Z") },
			},
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2026-10-01T00:00:01.000Z",
				message: {
					role: "assistant",
					timestamp: Date.parse("2026-10-01T00:00:01.000Z"),
					content: [{ type: "toolCall", id: "draw-1", name: "write", arguments: { path: "poster.svg", content: "<svg/>" } }],
				},
			},
			{
				type: "custom",
				id: "ts1",
				parentId: "a1",
				timestamp: startedAt,
				customType: "tool_execution_start",
				data: { toolCallId: "draw-1", toolName: "write", startedAt },
			},
			{
				type: "message",
				id: "r1",
				parentId: "ts1",
				timestamp: "2026-10-01T00:00:08.000Z",
				message: {
					role: "toolResult",
					toolCallId: "draw-1",
					toolName: "write",
					content: [{ type: "text", text: "Wrote poster.svg" }],
					isError: false,
					timestamp: Date.parse("2026-10-01T00:00:08.000Z"),
				},
			},
		);

		const history = parseSessionHistory(text);
		const subjects = deriveSubjects(
			{
				stream: null,
				streamDone: true,
				activeTools: new Map(),
				backgroundTools: new Map(),
				entries: history.entries,
				changes: [],
				working: false,
				folder: "/project",
				platform: "linux",
				now: Date.parse("2026-10-01T00:00:09.000Z"),
			},
			[],
		);
		expect(subjects).toHaveLength(1);
		expect(subjects[0]).toMatchObject({
			id: "call:draw-1",
			kind: "source",
			format: "svg",
			state: "saved",
			startedAt: Date.parse(startedAt),
		});
	});

	it("rejects malformed customType while keeping customType-less entries as bookkeeping ancestry only", () => {
		const text = lines(
			{ type: "message", id: "u1", parentId: null, message: { role: "user", content: "Hello" } },
			{ type: "custom", id: "bad-num", parentId: "u1", customType: 123 },
			{ type: "custom", id: "bad-empty", parentId: "u1", customType: "" },
			{ type: "custom", id: "bad-null", parentId: "u1", customType: null },
			{ type: "custom", id: "bad-obj", parentId: "u1", customType: {} },
			{ type: "custom", id: "bad-arr", parentId: "u1", customType: [] },
			{ type: "custom", id: "omitted", parentId: "u1" },
			{ type: "message", id: "a1", parentId: "omitted", message: { role: "assistant", content: [{ type: "text", text: "Hi" }] } },
		);

		const history = parseSessionHistory(text);
		expect(history.entries.map(entry => entry.id)).toEqual(["u1", "a1"]);
		expect(history.all.map(entry => entry.id)).toEqual(["u1", "omitted", "a1"]);
		expect(savedParents(history)?.get("omitted")).toBe("u1");
		expect(savedParents(history)?.get("a1")).toBe("omitted");
	});

	it("handles malformed custom data and prototype-pollution keys safely across downstream consumers", () => {
		const raw = [
			JSON.stringify({ type: "message", id: "u1", parentId: null, message: { role: "user", content: "Run", timestamp: 1000 } }),
			JSON.stringify({
				type: "message",
				id: "a1",
				parentId: "u1",
				message: {
					role: "assistant",
					timestamp: 2000,
					content: [
						{ type: "toolCall", id: "draw-1", name: "write", arguments: { path: "poster.svg", content: "<svg/>" } },
						{ type: "toolCall", id: "bash-1", name: "bash", arguments: { command: "npm run worker", async: true } },
					],
				},
			}),
			JSON.stringify({ type: "custom", id: "c-null", parentId: "a1", customType: "tool_execution_start", data: null }),
			JSON.stringify({ type: "custom", id: "c-num", parentId: "c-null", customType: "tool_execution_start", data: 123 }),
			JSON.stringify({ type: "custom", id: "c-arr", parentId: "c-num", customType: "tool_execution_start", data: [] }),
			JSON.stringify({ type: "custom", id: "c-badid", parentId: "c-arr", customType: "tool_execution_start", data: { toolCallId: 999, startedAt: 456 } }),
			'{"type":"custom","id":"c-proto","parentId":"c-badid","customType":"tool_execution_start","__proto__":{"polluted":true},"data":{"__proto__":{"polluted2":true},"toolCallId":"draw-1","startedAt":"not-a-date"}}',
			JSON.stringify({ type: "custom", id: "c-badstart", parentId: "c-proto", customType: "tool_execution_start", data: { toolCallId: "bash-1", startedAt: "not-a-date" } }),
			JSON.stringify({ type: "custom", id: "c-sched", parentId: "c-badstart", customType: "scheduled_prompts", data: null }),
			JSON.stringify({
				type: "message",
				id: "r1",
				parentId: "c-sched",
				message: { role: "toolResult", toolCallId: "draw-1", toolName: "write", content: [{ type: "text", text: "Wrote poster.svg" }], isError: false, timestamp: 4000 },
			}),
			JSON.stringify({
				type: "message",
				id: "r2",
				parentId: "r1",
				message: { role: "toolResult", toolCallId: "bash-1", toolName: "bash", content: [{ type: "text", text: "started" }], details: { async: { jobId: "bg_1", state: "running", type: "bash" } }, timestamp: 5000 },
			}),
			JSON.stringify({ type: "custom", id: "c-exit", parentId: "r2", customType: "session_exit", data: null }),
		].join("\n");

		const history = parseSessionHistory(raw);

		let jobs: ReturnType<typeof backgroundJobs> = [];
		expect(() => {
			jobs = backgroundJobs(history.entries, true);
		}).not.toThrow();
		expect(jobs).toHaveLength(1);
		expect(jobs[0]?.startedAt).toBe(2000);

		expect(() => transcriptHelperStates(history.entries)).not.toThrow();
		expect(parseScheduledPrompts(history.all)).toEqual([]);

		let subjects: ReturnType<typeof deriveSubjects> = [];
		expect(() => {
			subjects = deriveSubjects(
				{
					stream: null,
					streamDone: true,
					activeTools: new Map(),
					backgroundTools: new Map(),
					entries: history.entries,
					changes: [],
					working: false,
					folder: "/project",
					platform: "linux",
					now: 6000,
				},
				[],
			);
		}).not.toThrow();
		expect(subjects).toHaveLength(1);
		expect(subjects[0]?.startedAt).toBe(2000);
		expect("polluted" in Object.prototype).toBe(false);
		expect("polluted2" in Object.prototype).toBe(false);
	});
});

describe("activeBranch", () => {
	it("keeps the whole chat when the live stream left out the parents omp wrote between entries", () => {
		// omp's collab stream carries messages but not its `custom` entries (`tool_execution_start`,
		// ids t1/t2), so each tool result names a parent the app never receives.
		const live = [
			{ id: "u1", parentId: null },
			{ id: "a1", parentId: "u1" },
			{ id: "r1", parentId: "t1" },
			{ id: "a2", parentId: "r1" },
			{ id: "r2", parentId: "t2" },
			{ id: "a3", parentId: "r2" },
		];
		expect(activeBranch(live).map(entry => entry.id)).toEqual(["u1", "a1", "r1", "a2", "r2", "a3"]);
	});

	it("still drops an abandoned branch when the new branch starts after a missing parent", () => {
		const live = [
			{ id: "u1", parentId: null },
			{ id: "a1", parentId: "u1" },
			{ id: "r1", parentId: "t1" },
			{ id: "u2", parentId: "r1" },
			// Rewound to `a1`, then continued:
			{ id: "u3", parentId: "a1" },
			{ id: "r3", parentId: "t3" },
		];
		expect(activeBranch(live).map(entry => entry.id)).toEqual(["u1", "a1", "u3", "r3"]);
		expect(activeBranch(live, "u2").map(entry => entry.id)).toEqual(["u1", "a1", "r1", "u2"]);
	});

	it("drops the abandoned branch when the chat resumes at an entry the stream left out", () => {
		// u1 → c1 (not streamed) → a1 → u2, then omp moved the leaf back to c1 and appended u3.
		const live = [
			{ id: "u1", parentId: null },
			{ id: "a1", parentId: "c1" },
			{ id: "u2", parentId: "a1" },
			{ id: "u3", parentId: "c1" },
		];
		expect(activeBranch(live).map(entry => entry.id)).toEqual(["u1", "u3"]);
	});

	it("crosses left-out entries through the saved file's ancestry when it has them", () => {
		// The leaf moved to c2 (saved, not streamed, child of a1) that had no streamed child before u3,
		// so arrival order alone would wrongly keep x1 from the abandoned branch.
		const live = [
			{ id: "u1", parentId: null },
			{ id: "a1", parentId: "u1" },
			{ id: "x1", parentId: "a1" },
			{ id: "u3", parentId: "c2" },
		];
		const history = parseSessionHistory(
			lines(
				{ type: "message", id: "u1", parentId: null, message: { role: "user", content: "u1" } },
				{ type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [] } },
				{ type: "message", id: "x1", parentId: "a1", message: { role: "user", content: "x1" } },
				{ type: "custom", id: "c2", parentId: "a1", customType: "label" },
			),
		);
		expect(activeBranch(live).map(entry => entry.id)).toEqual(["u1", "a1", "x1", "u3"]);
		expect(activeBranch(live, null, savedParents(history)).map(entry => entry.id)).toEqual(["u1", "a1", "u3"]);
		// An explicit left-out leaf follows the saved ancestry rather than the entry that arrived before it.
		expect(activeBranch(live, "c2", savedParents(history)).map(entry => entry.id)).toEqual(["u1", "a1"]);
	});

	it("shows the branch before a rewound user message when its parent is an entry the stream left out", () => {
		// omp writes bookkeeping before each user message; rewinding past `u2` puts the leaf on that entry (c2).
		const live = [
			{ id: "m0", parentId: null },
			{ id: "u1", parentId: "c1" },
			{ id: "a1", parentId: "u1" },
			{ id: "u2", parentId: "c2" },
			{ id: "a2", parentId: "u2" },
			{ id: "u3", parentId: "c3" },
			{ id: "a3", parentId: "u3" },
		];
		expect(activeBranch(live, "c2").map(entry => entry.id)).toEqual(["m0", "u1", "a1"]);
		expect(activeBranch(live, "c1").map(entry => entry.id)).toEqual(["m0"]);
		// A leaf with neither a carried child nor saved ancestry is unknown, so the whole chat stays visible.
		expect(activeBranch(live, "unknown").map(entry => entry.id)).toEqual(["m0", "u1", "a1", "u2", "a2", "u3", "a3"]);
		// A leaf before every carried entry shows an empty branch.
		expect(activeBranch([{ id: "u1", parentId: "c1" }], "c1")).toEqual([]);
		expect(activeBranch(live, "saved-root", new Map([["saved-root", null]]))).toEqual([]);
	});

	it("drops an aborted tool attempt and Stopped banner when a retried toolResult arrives with an omitted custom parent", () => {
		const live = [
			{ id: "u1", parentId: null, type: "message", message: { role: "user", content: "fixture helper-work" } },
			{ id: "a1", parentId: "u1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "fixture-1-0", name: "bash", arguments: {} }], stopReason: "toolUse" } },
			{ id: "tr-aborted", parentId: "custom-start-1", type: "message", message: { role: "toolResult", toolCallId: "fixture-1-0", toolName: "bash", content: [], isError: true } },
			{ id: "a-aborted", parentId: "tr-aborted", type: "message", message: { role: "assistant", content: [], stopReason: "aborted", errorMessage: "Interrupted by user" } },
			{ id: "tr-retried", parentId: "custom-start-2", type: "message", message: { role: "toolResult", toolCallId: "fixture-1-0", toolName: "bash", content: [], isError: false } },
			{ id: "a-done", parentId: "tr-retried", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Done." }], stopReason: "stop" } },
		];
		expect(activeBranch(live).map(entry => entry.id)).toEqual(["u1", "a1", "tr-retried", "a-done"]);
	});

	it("keeps both turns intact when a later turn reuses a sequential toolCallId with an omitted custom parent", () => {
		const live = [
			{ id: "u1", parentId: null, type: "message", message: { role: "user", content: "first turn" } },
			{ id: "a1", parentId: "u1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "call_0", name: "bash", arguments: {} }], stopReason: "toolUse" } },
			{ id: "tr1", parentId: "custom-start-1", type: "message", message: { role: "toolResult", toolCallId: "call_0", toolName: "bash", content: [], isError: false } },
			{ id: "a1-done", parentId: "tr1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "First done." }], stopReason: "stop" } },
			{ id: "u2", parentId: "a1-done", type: "message", message: { role: "user", content: "second turn" } },
			{ id: "a2", parentId: "u2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "call_0", name: "bash", arguments: {} }], stopReason: "toolUse" } },
			{ id: "tr2", parentId: "custom-start-2", type: "message", message: { role: "toolResult", toolCallId: "call_0", toolName: "bash", content: [], isError: false } },
			{ id: "a2-done", parentId: "tr2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Second done." }], stopReason: "stop" } },
		];
		expect(activeBranch(live).map(entry => entry.id)).toEqual(["u1", "a1", "tr1", "a1-done", "u2", "a2", "tr2", "a2-done"]);
	});

	it("treats btw-inject as a turn boundary between reused sequential toolCallIds", () => {
		const live = [
			{ id: "u1", parentId: null, type: "message", message: { role: "user", content: "first turn" } },
			{ id: "a1", parentId: "u1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "call_0", name: "bash", arguments: {} }], stopReason: "toolUse" } },
			{ id: "tr1", parentId: "custom-start-1", type: "message", message: { role: "toolResult", toolCallId: "call_0", toolName: "bash", content: [], isError: false } },
			{ id: "a1-done", parentId: "tr1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "First done." }], stopReason: "stop" } },
			{ id: "bi1", parentId: "a1-done", type: "custom_message", customType: "btw-inject", content: "Stop and recheck", display: true },
			{ id: "a2", parentId: "bi1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "call_0", name: "bash", arguments: {} }], stopReason: "toolUse" } },
			{ id: "tr2", parentId: "custom-start-2", type: "message", message: { role: "toolResult", toolCallId: "call_0", toolName: "bash", content: [], isError: false } },
			{ id: "a2-done", parentId: "tr2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Second done." }], stopReason: "stop" } },
		];
		expect(activeBranch(live).map(entry => entry.id)).toEqual(["u1", "a1", "tr1", "a1-done", "bi1", "a2", "tr2", "a2-done"]);
	});
});
