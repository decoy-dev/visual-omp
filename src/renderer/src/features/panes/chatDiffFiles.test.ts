import type { AssistantMessage, SessionEntry, ToolResultMessage } from "@oh-my-pi/pi-wire";
import type { GitFileDiff } from "@shared/contracts/git";
import { describe, expect, it } from "vitest";
import { contextActionIds } from "../../ui/contextTargets";
import { chatEditedRepoPaths, filterDiffFilesForChat, firstDiffLine, matchDiffFileForRequest } from "./chatDiffFiles";

function editTurn(callId: string, toolName: "edit" | "write", path: string, isError = false): SessionEntry[] {
	const assistant: SessionEntry = {
		type: "message",
		id: `a-${callId}`,
		parentId: null,
		timestamp: "2026-12-02T10:00:00Z",
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: callId, name: toolName, arguments: { path } }],
			model: "claude",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
			stopReason: "toolUse",
			timestamp: 1000,
		} satisfies AssistantMessage,
	};
	const result: SessionEntry = {
		type: "message",
		id: `r-${callId}`,
		parentId: `a-${callId}`,
		timestamp: "2026-12-02T10:00:01Z",
		message: {
			role: "toolResult",
			toolCallId: callId,
			toolName,
			content: [{ type: "text", text: "ok" }],
			details: { path, resolvedPath: path },
			isError,
			timestamp: 1001,
		} satisfies ToolResultMessage,
	};
	return [assistant, result];
}

function diffFile(path: string, extra: Partial<GitFileDiff> = {}): GitFileDiff {
	return {
		path,
		origPath: null,
		kind: "modified",
		untracked: false,
		binary: false,
		oldMode: "100644",
		newMode: "100644",
		patch: "",
		truncated: false,
		additions: 2,
		deletions: 1,
		hunks: [],
		...extra,
	};
}

describe("chatDiffFiles", () => {
	it("extracts repo-relative keys across subfolder projects, macOS /private aliases, and excludes errored edits", () => {
		const entries: SessionEntry[] = [
			...editTurn("1", "edit", "/private/tmp/repo/packages/app/src/index.ts"),
			...editTurn("2", "write", "src/newFile.ts"),
			...editTurn("3", "edit", "/tmp/repo/packages/app/src/failed.ts", true),
		];
		const keys = chatEditedRepoPaths(
			entries,
			"/tmp/repo/packages/app",
			"/tmp/repo",
			"/Users/chris",
			"darwin",
			"/private/tmp/repo/packages/app",
		);
		expect([...keys].sort()).toEqual([
			"packages/app/src/index.ts",
			"packages/app/src/newFile.ts",
		]);

		const allFiles = [
			diffFile("packages/app/src/index.ts"),
			diffFile("packages/app/src/otherChat.ts"),
			diffFile("packages/app/src/renamed.ts", { origPath: "packages/app/src/newFile.ts", kind: "renamed" }),
		];
		expect(filterDiffFilesForChat(allFiles, keys, "darwin").map(f => f.path)).toEqual([
			"packages/app/src/index.ts",
			"packages/app/src/renamed.ts",
		]);
	});

	it("handles canonical gitRoot (/private/tmp) when projectPath is a symlinked subfolder (/tmp) and edits a sibling package", () => {
		const entries: SessionEntry[] = [
			...editTurn("1", "edit", "/tmp/repo/packages/shared/util.ts"),
			...editTurn("2", "edit", "src/local.ts"),
		];
		const keys = chatEditedRepoPaths(
			entries,
			"/tmp/repo/packages/app",
			"/private/tmp/repo",
			"/Users/chris",
			"darwin",
			"/private/tmp/repo/packages/app",
		);
		expect([...keys].sort()).toEqual([
			"packages/app/src/local.ts",
			"packages/shared/util.ts",
		]);
	});

	it("matches Windows paths case-insensitively before containment checks", () => {
		const entries = [
			...editTurn("w1", "edit", "C:\\Work\\Repo\\SRC\\App.tsx"),
			...editTurn("w2", "edit", "c:\\work\\repo\\src\\lower.ts"),
		];
		const keys = chatEditedRepoPaths(entries, "C:\\Work\\Repo", "C:\\Work\\Repo", "C:\\Users\\chris", "win32");
		const matched = filterDiffFilesForChat(
			[diffFile("src/app.tsx"), diffFile("src/lower.ts"), diffFile("src/other.tsx")],
			keys,
			"win32",
		);
		expect(matched.map(f => f.path)).toEqual(["src/app.tsx", "src/lower.ts"]);
	});

	it("collapses relative .. segments across monorepo sibling packages", () => {
		const entries = [
			...editTurn("m1", "edit", "../shared/a.ts"),
			...editTurn("m2", "edit", "./src/../src/local.ts"),
		];
		const keys = chatEditedRepoPaths(
			entries,
			"/tmp/repo/packages/app",
			"/private/tmp/repo",
			"/Users/chris",
			"darwin",
			"/private/tmp/repo/packages/app",
		);
		expect([...keys].sort()).toEqual(["packages/app/src/local.ts", "packages/shared/a.ts"]);
	});

	it("resolves file-change jump requests across symlink aliases, Windows case differences, and renames", () => {
		const renamed = diffFile("packages/app/src/renamed.ts", { origPath: "packages/app/src/old.ts", kind: "renamed" });
		const direct = diffFile("packages/app/src/index.ts");
		expect(
			matchDiffFileForRequest(
				"/tmp/repo/packages/app/src/index.ts",
				[direct, renamed],
				"/tmp/repo/packages/app",
				"/private/tmp/repo",
				"darwin",
				"/private/tmp/repo/packages/app",
			)?.path,
		).toBe("packages/app/src/index.ts");
		expect(
			matchDiffFileForRequest(
				"/tmp/repo/packages/app/src/old.ts",
				[direct, renamed],
				"/tmp/repo/packages/app",
				"/private/tmp/repo",
				"darwin",
				"/private/tmp/repo/packages/app",
			)?.path,
		).toBe("packages/app/src/renamed.ts");
		expect(
			matchDiffFileForRequest(
				"c:\\work\\repo\\src\\APP.tsx",
				[diffFile("src/app.tsx")],
				"C:\\Work\\Repo",
				"C:\\Work\\Repo",
				"win32",
			)?.path,
		).toBe("src/app.tsx");
	});

	it("picks the first added line number, falling back to hunk newStart", () => {
		expect(firstDiffLine(diffFile("a.ts", {
			hunks: [{
				header: "@@ -10,4 +12,5 @@",
				oldStart: 10,
				oldLines: 4,
				newStart: 12,
				newLines: 5,
				section: "",
				lines: [
					{ kind: "context", text: "const a = 1;", oldLine: 10, newLine: 12, noNewline: false },
					{ kind: "del", text: "const b = 2;", oldLine: 11, newLine: null, noNewline: false },
					{ kind: "add", text: "const b = 3;", oldLine: null, newLine: 13, noNewline: false },
				],
			}],
		}))).toBe(13);

		expect(firstDiffLine(diffFile("b.ts", {
			hunks: [{
				header: "@@ -5,2 +5,1 @@",
				oldStart: 5,
				oldLines: 2,
				newStart: 5,
				newLines: 1,
				section: "",
				lines: [{ kind: "del", text: "removed", oldLine: 5, newLine: null, noNewline: false }],
			}],
		}))).toBe(5);

		expect(firstDiffLine(diffFile("c.png", { binary: true, hunks: [] }))).toBeUndefined();
	});

	it("exposes openEditor context action only for files when a preferred editor is configured", () => {
		const fileTarget = { kind: "file" as const, path: "/repo/src/a.ts" };
		const folderTarget = { kind: "folder" as const, path: "/repo/src" };
		expect(contextActionIds(fileTarget, "/repo", null)).not.toContain("openEditor");
		expect(contextActionIds(fileTarget, "/repo", "cursor")).toContain("openEditor");
		expect(contextActionIds(folderTarget, "/repo", "cursor")).not.toContain("openEditor");
	});
});
