import type { AssistantMessage, SessionEntry, ToolResultMessage } from "@oh-my-pi/pi-wire";
import { describe, expect, it } from "vitest";
import { findMatchGroup, findTranscriptMatches, rowFindTarget, turnWindowStart } from "./find";
import { transcriptLayout } from "./turns";

function userEntry(id: string, text: string, ts = 1000): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date(ts).toISOString(),
		message: { role: "user", content: text, timestamp: ts },
	};
}

function assistantEntry(id: string, content: AssistantMessage["content"], ts = 2000, extra: Partial<AssistantMessage> = {}): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date(ts).toISOString(),
		message: {
			role: "assistant",
			content,
			model: "claude-sonnet",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
			stopReason: "stop",
			timestamp: ts,
			...extra,
		},
	};
}

function toolResultEntry(id: string, toolCallId: string, toolName: string, text: string, ts = 3000): SessionEntry {
	const message: ToolResultMessage = {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: ts,
	};
	return { type: "message", id, parentId: null, timestamp: new Date(ts).toISOString(), message };
}

describe("findTranscriptMatches", () => {
	const entries: SessionEntry[] = [
		userEntry("u1", "Fix the auth token [refresh] bug", 1000),
		assistantEntry("a1", [
			{ type: "thinking", thinking: "Checking token expiry clock skew" },
			{ type: "toolCall", id: "tc1", name: "grep", arguments: { pattern: "refreshToken", path: "src/auth.ts" }, intent: "Find refresh handler" },
		], 2000),
		toolResultEntry("tr1", "tc1", "grep", "src/auth.ts:42: export function refreshToken()", 2500),
		assistantEntry("a2", [
			{ type: "text", text: "Updated src/auth.ts so refresh runs before expiry." },
		], 3000),
		userEntry("u2", "Now run the test suite", 4000),
		{
			type: "message",
			id: "run1",
			parentId: "u2",
			timestamp: new Date(4500).toISOString(),
			message: { role: "bashExecution", command: "npm test", output: "All 42 auth tests passed", exitCode: 0, cancelled: false, truncated: false, timestamp: 4500 },
		},
		{
			type: "compaction",
			id: "cmp1",
			parentId: "run1",
			timestamp: new Date(5000).toISOString(),
			summary: "Summary: fixed token refresh and verified auth tests.",
			firstKeptEntryId: "u2",
			tokensBefore: 12000,
		},
	];

	it("returns nothing for All with an empty query, and matches across prompts, thinking, tools, replies, runs and summaries", () => {
		expect(findTranscriptMatches(entries, "   ", "all")).toEqual([]);

		const tokenMatches = findTranscriptMatches(entries, "token", "all");
		expect(tokenMatches.map(m => [m.entryId, m.kind, m.toolCallId, m.thoughtKey])).toEqual([
			["u1", "prompt", undefined, undefined],
			["a1", "thinking", undefined, "2000:0"],
			["a1", "tool", "tc1", undefined],
			["cmp1", "compaction", undefined, undefined],
		]);

		// Literal regex characters are matched safely as plain text.
		expect(findTranscriptMatches(entries, "[refresh]", "all").map(m => m.entryId)).toEqual(["u1"]);
		// Tool results are paired onto their calling assistant entry and toolCallId.
		expect(findTranscriptMatches(entries, "src/auth.ts:42", "all")).toEqual([
			{ id: "a1:tool:tc1", entryId: "a1", entryIndex: 1, kind: "tool", toolCallId: "tc1" },
		]);
		// Execution rows match command and output.
		expect(findTranscriptMatches(entries, "42 auth tests", "all").map(m => m.entryId)).toEqual(["run1"]);
	});

	it("supports Prompts filter as an empty-query turn jumper and filtered prompt search", () => {
		expect(findTranscriptMatches(entries, "", "prompts").map(m => m.entryId)).toEqual(["u1", "u2"]);
		expect(findTranscriptMatches(entries, "test suite", "prompts").map(m => m.entryId)).toEqual(["u2"]);
		// Reply-only text does not appear under Prompts.
		expect(findTranscriptMatches(entries, "clock skew", "prompts")).toEqual([]);
	});

	it("supports Tools filter as an empty-query tool jumper and filtered tool search", () => {
		expect(findTranscriptMatches(entries, "", "tools").map(m => [m.entryId, m.kind, m.toolCallId])).toEqual([
			["a1", "tool", "tc1"],
			["run1", "run", undefined],
		]);
		expect(findTranscriptMatches(entries, "refreshtoken", "tools").map(m => m.toolCallId)).toEqual(["tc1"]);
		expect(findTranscriptMatches(entries, "updated src/auth.ts", "tools")).toEqual([]);
	});

	it("resolves turnWindowStart and folded ToolGroup reveal targets accurately", () => {
		const groupedEntries: SessionEntry[] = [
			userEntry("u1", "Inspect files", 1000),
			assistantEntry("a1", [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.ts" } }], 2000),
			toolResultEntry("tr1", "tc1", "read", "first file content", 2100),
			assistantEntry("a2", [
				{ type: "thinking", thinking: "Now check second file" },
				{ type: "toolCall", id: "tc2", name: "read", arguments: { path: "b.ts" } },
			], 2200),
			toolResultEntry("tr2", "tc2", "read", "needle-in-second-tool", 2300),
		];
		expect(turnWindowStart(groupedEntries, 3)).toBe(0);

		const layout = transcriptLayout(groupedEntries, { live: false, group: true, context: { cwd: "/repo", home: "~" }, from: 0 });
		const [toolMatch] = findTranscriptMatches(groupedEntries, "needle-in-second-tool", "all");
		expect(toolMatch?.toolCallId).toBe("tc2");
		const toolGroup = findMatchGroup(layout, toolMatch!);
		expect(toolGroup).toEqual({ leaderEntryId: "a1", groupKey: "tc1" });
		expect(rowFindTarget("a1", toolMatch!, toolGroup)).toEqual({
			row: false,
			groupKey: "tc1",
			toolCallId: "tc2",
			thoughtKey: undefined,
		});
		expect(rowFindTarget("a2", toolMatch!, toolGroup)).toBeUndefined();

		const [thoughtMatch] = findTranscriptMatches(groupedEntries, "check second file", "all");
		const thoughtGroup = findMatchGroup(layout, thoughtMatch!);
		expect(thoughtGroup).toEqual({ leaderEntryId: "a1", groupKey: "tc1" });
		expect(rowFindTarget("a1", thoughtMatch!, thoughtGroup)).toEqual({
			row: false,
			groupKey: "tc1",
			toolCallId: undefined,
			thoughtKey: "2200:0",
		});
	});

	it("searches long plain-text tool arguments while skipping structured binary image payloads", () => {
		const longProse = `${"alpha beta gamma delta 1234 /path/to/file ".repeat(70)}unique prose needle`;
		expect(longProse.length).toBeGreaterThan(2048);
		const testEntries: SessionEntry[] = [
			userEntry("u1", "Write notes", 1000),
			assistantEntry("a1", [
				{
					type: "toolCall",
					id: "tc-prose",
					name: "write",
					arguments: {
						path: "notes.txt",
						content: longProse,
						attachment: { type: "image", mimeType: "image/png", data: "HIDDENBINARYNEEDLE".repeat(20) },
						preview: "data:image/png;base64,HIDDENURIENCODEDNEEDLE",
					},
				},
			], 2000),
		];
		expect(findTranscriptMatches(testEntries, "unique prose needle", "tools").map(m => m.toolCallId)).toEqual(["tc-prose"]);
		expect(findTranscriptMatches(testEntries, "hiddenbinaryneedle", "tools")).toEqual([]);
		expect(findTranscriptMatches(testEntries, "hiddenuriencodedneedle", "tools")).toEqual([]);
	});
});
