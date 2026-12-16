import { describe, expect, it } from "vitest";
import tools from "../i18n/en/tools.json";
import { activityKey, type FriendlySummary, friendlySummary, resolveToolCall, toolContextReference } from "./friendly";

function hasKey(path: string): boolean {
	let node: unknown = tools;
	for (const part of path.split(".")) {
		if (typeof node !== "object" || node === null || !(part in node)) return false;
		node = (node as Record<string, unknown>)[part];
	}
	return typeof node === "string";
}

const ok = (details: unknown, isError = false) => ({ content: [{ type: "text", text: "" }], details, isError });

function summarize(call: { name: string; args?: unknown; result?: ReturnType<typeof ok>; running?: boolean }): FriendlySummary {
	const summary = friendlySummary(resolveToolCall({ args: {}, running: false, ...call }));
	expect(hasKey(summary.key), `missing i18n key tools:${summary.key}`).toBe(true);
	return summary;
}

describe("friendlySummary", () => {
	it.each(["bash", "read", "edit", "write", "eval", "task", "lsp", "ask", "mcp__example_tool"])("marks a settled %s call without a result as neutral", name => {
		expect(summarize({ name })).toMatchObject({
			key: "generic.unavailable", status: "neutral", statusLabel: "generic.unavailableLabel",
		});
	});

	it.each([false, true])("uses the recovered result's outcome (error: %s)", isError => {
		const call = { name: "bash", args: { command: "npm test" } };
		expect(summarize(call).status).toBe("neutral");
		expect(summarize({ ...call, result: ok({ exitCode: isError ? 1 : 0 }, isError) }).status).toBe(isError ? "error" : "ok");
	});

	it.each([undefined, ok({}, false), ok({}, true)])("keeps running precedence with missing, successful or failed results", result => {
		expect(summarize({ name: "bash", result, running: true })).toMatchObject({ key: "bash.running", status: "running" });
	});

	it("counts files and changed lines across a multi-file edit", () => {
		const summary = summarize({
			name: "edit",
			result: ok({
				perFileResults: [
					{ path: "src/cart.ts", diff: "--- a\n+++ b\n@@\n-old\n+new\n+more" },
					{ path: "src/pricing.ts", diff: "@@\n-x\n+y" },
				],
			}),
		});
		expect(summary).toMatchObject({ key: "edit.many.ok", values: { count: 2 }, added: 3, removed: 2, status: "ok" });
	});

	it("names the single file from the hashline header while the edit is still running", () => {
		const summary = summarize({ name: "edit", running: true, args: { input: "[src/cart.ts#1A2B]\nreplace 3" } });
		expect(summary).toMatchObject({ key: "edit.one.running", values: { file: "cart.ts" }, status: "running" });
		expect(summary.added).toBeUndefined();
	});

	it("names the files of an omp 19.5 sloppy edit from its @@:open headers, not its body rows", () => {
		const one = summarize({ name: "edit", running: true, args: { input: "@@:open src/cart.ts\n@@:find\n[src/other.ts]\n@@:rep\nnew" } });
		expect(one).toMatchObject({ key: "edit.one.running", values: { file: "cart.ts" }, status: "running" });
		const many = summarize({ name: "edit", running: true, args: { input: "@@:open docs/a.md\n@@:find\n# Title\n@@:rep\n# Better\n@@:open docs/b.md\n@@:after\nx" } });
		expect(many).toMatchObject({ key: "edit.many.running", values: { count: 2 } });
	});

	it("reports a failing command with its exit code even when the result is not flagged as an error", () => {
		const summary = summarize({ name: "bash", args: { command: "npm test\n--watch" }, result: ok({ exitCode: 2 }) });
		expect(summary).toMatchObject({ key: "bash.failed", values: { command: "npm test", code: 2 }, status: "error" });
	});

	it("surfaces outputIncomplete in collapsed bash summaries for exit-0 and failing commands", () => {
		expect(summarize({ name: "bash", args: { command: "npm test" }, result: ok({ exitCode: 0, outputIncomplete: true }) })).toMatchObject({
			key: "bash.incomplete",
			values: { command: "npm test" },
			status: "ok",
		});
		expect(summarize({ name: "bash", args: { command: "npm test" }, result: ok({ exitCode: 1, outputIncomplete: true }, true) })).toMatchObject({
			key: "bash.failedIncomplete",
			values: { command: "npm test", code: 1 },
			status: "error",
		});
		expect(summarize({ name: "bash", args: { command: "npm test" }, result: ok({ exitCode: 0, outputIncomplete: false }) })).toMatchObject({
			key: "bash.passed",
			values: { command: "npm test" },
			status: "ok",
		});
	});

	it("shows xd:// device writes as the device tool", () => {
		const summary = summarize({
			name: "write",
			args: { path: "xd://web_search", content: JSON.stringify({ query: "vite 8 release notes" }) },
			result: ok({}),
		});
		expect(summary).toMatchObject({ key: "web.ok", values: { query: "vite 8 release notes" } });
	});

	it.each(["direct", "xd://lsp"])("honors unsuccessful LSP results in %s transcript headers", route => {
		const details = { action: "hover", success: false };
		const call = route === "direct"
			? { name: "lsp", args: { action: "hover" }, result: ok(details) }
			: { name: "write", args: { path: "xd://lsp", content: '{"action":"hover"}' }, result: ok({ xdev: { mode: "execute", tool: "lsp", args: { action: "hover" }, inner: details } }) };
		expect(summarize(call)).toMatchObject({ key: "lsp.error", status: "error", values: { action: "hover" } });
		expect(summarize({ ...call, running: true })).toMatchObject({ key: "lsp.running", status: "running" });
	});

	it("keeps older and malformed LSP success metadata and unrelated tool outcomes unchanged", () => {
		for (const details of [undefined, {}, { success: true }, { success: "false" }, { success: null }]) {
			expect(summarize({ name: "lsp", result: ok(details) }).status).toBe("ok");
		}
		expect(summarize({ name: "read", result: ok({ success: false }) }).status).toBe("ok");
		expect(summarize({ name: "lsp", result: ok({}, true) }).status).toBe("error");
	});

	it("summarizes checklist progress from todo phases", () => {
		const summary = summarize({
			name: "todo",
			result: ok({ phases: [{ tasks: [{ status: "completed" }, { status: "pending" }] }, { tasks: [{ status: "completed" }] }] }),
		});
		expect(summary).toMatchObject({ key: "todo.progress", values: { done: 2, total: 3 } });
	});

	it("detects browser use inside eval and falls back to a generic label for unknown tools", () => {
		expect(summarize({ name: "eval", args: { code: "const tab = await browser.open({})" }, result: ok({}) }).key).toBe("eval.browser.ok");
		expect(summarize({ name: "mcp__linear_create_issue", result: ok({}) })).toMatchObject({
			key: "generic.ok",
			values: { tool: "linear create issue" },
		});
	});
});

describe("activityKey", () => {
	it("names the kind of work of every running call with a string that exists", () => {
		const calls = [
			{ name: "bash", args: { command: "curl -sS https://example.com" } },
			{ name: "read", args: { path: "src/a.ts" } },
			{ name: "grep", args: { pattern: "x" } },
			{ name: "glob", args: { pattern: "*.ts" } },
			{ name: "lsp" },
			{ name: "edit" },
			{ name: "write", args: { path: "a.ts" } },
			{ name: "ast_edit" },
			{ name: "web_search" },
			{ name: "fetch" },
			{ name: "python" },
			{ name: "eval", args: { code: "await computer.screenshot()" } },
			{ name: "task" },
			{ name: "todo" },
			{ name: "ask" },
			{ name: "github" },
			{ name: "generate_image" },
			{ name: "recall" },
			{ name: "rewind" },
			{ name: "wait" },
			{ name: "mcp__linear_search" },
		];
		for (const call of calls) {
			const key = activityKey(summarize({ ...call, running: true }));
			expect(hasKey(key), `missing i18n key tools:${key} for ${call.name}`).toBe(true);
		}
	});

	it("tells reading a web page apart from reading a file, and browser use apart from other code", () => {
		expect(activityKey(summarize({ name: "read", running: true, args: { path: "https://example.com/a" } }))).toBe("activity.webPages");
		expect(activityKey(summarize({ name: "read", running: true, args: { path: "src/a.ts" } }))).toBe("activity.reading");
		expect(activityKey(summarize({ name: "eval", running: true, args: { code: "await browser.open({})" } }))).toBe("activity.browser");
		expect(activityKey(summarize({ name: "eval", running: true, args: { code: "print(1)" } }))).toBe("activity.code");
	});

	it("handles omp 19.1 intent labels, magic edit headers, help:// links, and nested bash lsp failures", () => {
		expect(resolveToolCall({ name: "read", args: { i: "Inspecting parser: prioritize syntax error handling" }, running: false }).intent).toBe("Inspecting parser");
		expect(resolveToolCall({ name: "read", args: { i: "Checking src/app.ts:42" }, running: false }).intent).toBe("Checking src/app.ts:42");
		expect(summarize({ name: "edit", running: true, args: { input: "# src/app.ts\n- Rename foo to bar\n```\n# not-a-file.ts\n```" } })).toMatchObject({
			key: "edit.one.running", values: { file: "app.ts" }, status: "running",
		});
		expect(toolContextReference(resolveToolCall({ name: "read", args: { path: "help://bash/tools" }, running: false }))).toEqual({});
		expect(toolContextReference(resolveToolCall({ name: "read", args: { path: "src/app.ts" }, running: false }))).toEqual({ path: "src/app.ts" });
		expect(summarize({
			name: "bash",
			args: { command: "lsp hover src/app.ts" },
			result: ok({ exitCode: 0, toolCommands: [{ tool: "lsp", mode: "execute", exitCode: 0, args: { action: "hover" }, inner: { success: false } }] }),
		}).status).toBe("error");
	});

	it("marks expired wait tool results as expired while keeping waits with jobs or completed waits normal", () => {
		expect(summarize({
			name: "wait",
			args: { jobId: "bg-1" },
			result: ok({ expired: true, jobs: [], agents: [] }),
		})).toMatchObject({
			key: "wait.expired",
			expired: true,
			status: "neutral",
		});
		expect(summarize({
			name: "wait",
			args: { jobId: "bg-1" },
			result: ok({ expired: true, jobs: [{ id: "bg-1" }], agents: [] }),
		}).expired).toBeFalsy();
		expect(summarize({
			name: "wait",
			args: { jobId: "bg-1" },
			result: ok({ jobs: [], agents: [] }),
		}).expired).toBeFalsy();
	});
});
