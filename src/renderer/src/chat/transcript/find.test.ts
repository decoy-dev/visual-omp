import type { AssistantMessage, RichTextPart, SessionEntry, ToolResultMessage } from "@oh-my-pi/pi-wire";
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

	it("matches visible structured richText chips and pasted text in user prompts without leaking ephemeral secrets", () => {
		const richEntry = (id: string, content: string, richText: unknown, ts = 1000): SessionEntry => ({
			type: "message",
			id,
			parentId: null,
			timestamp: new Date(ts).toISOString(),
			message: { role: "user", content, richText: richText as readonly RichTextPart[], timestamp: ts },
		});

		let deepPaste: unknown = "beyond-cap-needle";
		for (let level = 10; level >= 1; level--) {
			deepPaste = { type: "paste", n: level, content: deepPaste };
		}
		const cyclicPaste: Record<string, unknown> = { type: "paste", n: 4, content: [] };
		(cyclicPaste.content as unknown[]).push(cyclicPaste);

		const richEntries: SessionEntry[] = [
			richEntry("u-atoms", "raw_unmasked_secret_123 $$IMG4$$ plain copy token", [
				"Check ",
				{ type: "secret", id: "stripe_key", n: 1 },
				" and ",
				{ type: "secret", id: "ephemeral_secret_id", n: 2, ephemeral: true, ref: "sk_live_hidden" },
				" with ",
				{ type: "image", n: 1, ref: 4 },
				" ",
				{ type: "video", n: 1 },
				" ",
				{ type: "audio", n: 2, ref: 6, duration: 12.4 },
				" ",
				{ type: "model", name: "Claude Opus", selector: "anthropic/claude-opus" },
				" ",
				{ type: "skill", name: "deploy" },
				" ",
				{ type: "mention", url: "https://example.com/docs", category: "web", label: "API Docs" },
				" ",
				{ type: "mention", url: "https://example.com/fallback", category: "web", label: "" },
				" ",
				{ type: "mention", url: "https://example.com/with-fallback", category: "web", label: "   ", fallbackLabel: "Fallback Docs" },
				" ",
				{ type: "paste", n: 1, content: ["outer ", { type: "paste", n: 2, content: "nested pasted needle" }] },
				" ",
				{ type: "paste", n: 5, content: "   " },
			], 1000),
			richEntry("u-deep", "deep fallback", [deepPaste], 2000),
			richEntry("u-cyclic", "cyclic fallback", [cyclicPaste, null, 99, { type: "unknown_atom" }], 3000),
			userEntry("u-legacy", "pre-19.4.2 legacy prompt", 4000),
		];

		for (const query of [
			"@s:stripe_key",
			"Secret #2",
			"Image #4",
			"Video #1",
			"Audio #6",
			"Claude Opus",
			"^Claude Opus",
			"/skill:deploy",
			"API Docs",
			"https://example.com/fallback",
			"Fallback Docs",
			"nested pasted needle",
			"Paste #5",
		]) {
			expect(findTranscriptMatches(richEntries, query, "all").map(m => m.entryId), query).toEqual(["u-atoms"]);
			expect(findTranscriptMatches(richEntries, query, "prompts").map(m => m.entryId), query).toEqual(["u-atoms"]);
			expect(findTranscriptMatches(richEntries, query, "tools"), query).toEqual([]);
		}

		// Substrings present only in raw message.content must not match Find when richText masks the prompt.
		expect(findTranscriptMatches(richEntries, "raw_unmasked_secret_123", "all")).toEqual([]);
		expect(findTranscriptMatches(richEntries, "$$IMG4$$", "all")).toEqual([]);
		expect(findTranscriptMatches(richEntries, "plain copy token", "all")).toEqual([]);
		expect(findTranscriptMatches(richEntries, "ephemeral_secret_id", "all")).toEqual([]);
		expect(findTranscriptMatches(richEntries, "sk_live_hidden", "all")).toEqual([]);

		expect(findTranscriptMatches(richEntries, "Paste #9", "all").map(m => m.entryId)).toEqual(["u-deep"]);
		expect(findTranscriptMatches(richEntries, "beyond-cap-needle", "all")).toEqual([]);

		expect(findTranscriptMatches(richEntries, "Paste #4", "all").map(m => m.entryId)).toEqual(["u-cyclic"]);
		expect(findTranscriptMatches(richEntries, "legacy prompt", "prompts").map(m => m.entryId)).toEqual(["u-legacy"]);
	});

	it("matches omp 19.7.0 live-transcript voice turns and live-delegation notices across filters", () => {
		const voiceEntries: SessionEntry[] = [
			{
				type: "custom",
				id: "vt-custom-user",
				parentId: null,
				timestamp: new Date(1000).toISOString(),
				customType: "live-transcript",
				data: { role: "user", text: "Check voice latency" },
			},
			{
				type: "custom",
				id: "vt-custom-assistant",
				parentId: "vt-custom-user",
				timestamp: new Date(2000).toISOString(),
				customType: "live-transcript",
				data: { role: "assistant", text: "Voice latency is steady" },
			},
			{
				type: "custom_message",
				id: "vt-msg-user",
				parentId: "vt-custom-assistant",
				timestamp: new Date(3000).toISOString(),
				customType: "live-transcript",
				content: "Measure latency again",
				display: true,
				details: { role: "user" },
			},
			{
				type: "custom_message",
				id: "ld-1",
				parentId: "vt-msg-user",
				timestamp: new Date(4000).toISOString(),
				customType: "live-delegation",
				content: "Delegated voice check finished",
				display: true,
			},
		];

		expect(findTranscriptMatches(voiceEntries, "latency", "all").map(m => [m.entryId, m.kind])).toEqual([
			["vt-custom-user", "prompt"],
			["vt-custom-assistant", "reply"],
			["vt-msg-user", "prompt"],
		]);
		expect(findTranscriptMatches(voiceEntries, "latency", "prompts").map(m => m.entryId)).toEqual([
			"vt-custom-user",
			"vt-msg-user",
		]);
		expect(findTranscriptMatches(voiceEntries, "", "prompts").map(m => m.entryId)).toEqual([
			"vt-custom-user",
			"vt-msg-user",
		]);
		expect(findTranscriptMatches(voiceEntries, "latency", "tools")).toEqual([]);
		expect(findTranscriptMatches(voiceEntries, "delegated", "all").map(m => [m.entryId, m.kind])).toEqual([
			["ld-1", "notice"],
		]);
	});

	it("matches displayed btw-inject messages as user prompts in all and prompts filters and bounds turnWindowStart", () => {
		const u1 = userEntry("u-1", "Earlier prompt", 500);
		const a1 = assistantEntry("a-1", [{ type: "text", text: "Earlier reply" }], 800);
		const bi1: SessionEntry = {
			type: "custom_message",
			id: "bi-1",
			parentId: "a-1",
			timestamp: new Date(1000).toISOString(),
			customType: "btw-inject",
			content: "Stop retrying the flaky build",
			display: true,
		};
		const a2 = assistantEntry("a-2", [{ type: "text", text: "Injected reply" }], 1500);
		const biHidden: SessionEntry = {
			type: "custom_message",
			id: "bi-hidden",
			parentId: "a-2",
			timestamp: new Date(2000).toISOString(),
			customType: "btw-inject",
			content: "Hidden flaky detail",
			display: false,
		};
		const entries: SessionEntry[] = [u1, a1, bi1, a2, biHidden];
		expect(findTranscriptMatches(entries, "flaky", "all").map(m => [m.entryId, m.kind])).toEqual([["bi-1", "prompt"]]);
		expect(findTranscriptMatches(entries, "flaky", "prompts").map(m => m.entryId)).toEqual(["bi-1"]);
		expect(findTranscriptMatches(entries, "", "prompts").map(m => m.entryId)).toEqual(["u-1", "bi-1"]);
		expect(findTranscriptMatches(entries, "flaky", "tools")).toEqual([]);
		expect(turnWindowStart(entries, 3)).toBe(2);
	});
});
