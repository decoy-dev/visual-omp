import type { SessionSummary } from "@shared/ipc";
import { describe, expect, it } from "vitest";
import { mergePaletteChats, rank, rankFiles } from "./search";

describe("rank", () => {
	const commands = [
		{ title: "Restart omp", keywords: ["start the engine fresh", "/restart"] },
		{ title: "Compact this chat", keywords: ["summarize", "free space", "/compact"] },
		{ title: "Summary of changes", keywords: [] },
	];
	const describeCommand = (item: (typeof commands)[number]) => ({ text: item.title, keywords: item.keywords });

	it("finds commands by plain-language alias and slash command", () => {
		expect(rank(commands, "free space", describeCommand).map(item => item.title)).toEqual(["Compact this chat"]);
		expect(rank(commands, "/restart", describeCommand)[0]?.title).toBe("Restart omp");
	});

	it("ranks a title match above an alias-only match", () => {
		expect(rank(commands, "summ", describeCommand).map(item => item.title)).toEqual(["Summary of changes", "Compact this chat"]);
	});

	it("does not match letters scattered across aliases", () => {
		const panel = { title: "Toggle side panel", keywords: ["dock", "panel", "right", "diff", "files", "preview"] };
		expect(rank([panel], "dark", describeCommand)).toEqual([]);
	});

	it("keeps order for an empty query and honours the limit", () => {
		expect(rank(commands, "  ", describeCommand, 2).map(item => item.title)).toEqual(["Restart omp", "Compact this chat"]);
	});
});

describe("rankFiles", () => {
	const files = [
		"packages/coding-agent/test/tools/fetch-url-selectors.test.ts",
		"packages/tui/src/overlays/pause-screen.ts",
		"docs/pause.md",
		"src/cart/coupon.ts",
	];

	it("puts file-name hits first and drops scattered-letter paths", () => {
		expect(rankFiles(files, "pause", 5)).toEqual(["docs/pause.md", "packages/tui/src/overlays/pause-screen.ts"]);
		expect(rankFiles(files, "cart/coup", 5)).toEqual(["src/cart/coupon.ts"]);
		expect(rankFiles(files, "zzq", 5)).toEqual([]);
	});
});

describe("mergePaletteChats", () => {
	const saved: SessionSummary[] = [
		{
			id: "s-saved-open",
			file: "/proj/.omp/s1.jsonl",
			cwd: "/proj",
			title: "Saved Open Tab",
			createdAt: 100,
			updatedAt: 200,
			lastPromptAt: 200,
			parentSession: null,
			preview: "First",
			archived: false,
		},
		{
			id: "s-disk-only",
			file: "/proj/.omp/s2.jsonl",
			cwd: "/proj",
			title: "Archived History",
			createdAt: 50,
			updatedAt: 150,
			lastPromptAt: 150,
			parentSession: null,
			preview: "Second",
			archived: false,
		},
	];

	it("includes unsaved open tabs ahead of saved sessions, deduplicates open files, and assigns live status", () => {
		const merged = mergePaletteChats(
			[
				{ tab: { id: "tab-unsaved", projectPath: "/proj", sessionFile: null, title: "Unsaved Scratch" }, working: true },
				{ tab: { id: "tab-open-saved", projectPath: "/proj", sessionFile: "/proj/.omp/s1.jsonl", title: "Saved Open Tab" }, unseen: true },
			],
			saved,
		);

		expect(merged.map(item => [item.key, item.title, item.status])).toEqual([
			["tab:tab-unsaved", "Unsaved Scratch", "working"],
			["tab:tab-open-saved", "Saved Open Tab", "unseen"],
			["file:/proj/.omp/s2.jsonl", "Archived History", null],
		]);
		expect(merged[0]?.tabId).toBe("tab-unsaved");
		expect(merged[2]?.session?.file).toBe("/proj/.omp/s2.jsonl");
	});
});
