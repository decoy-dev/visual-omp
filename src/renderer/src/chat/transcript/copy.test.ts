import type { AssistantMessage } from "@oh-my-pi/pi-wire";
import { describe, expect, it } from "vitest";
import { assistantCopyTargets, assistantMessageText } from "./copy";

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } };

function makeAssistant(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		model: "fixture",
		usage,
		stopReason: "stop",
		timestamp: 1000,
	};
}

describe("assistantCopyTargets", () => {
	it("extracts prose, non-shell code blocks, shell commands, and deduplicated links", () => {
		const message = makeAssistant([
			{
				type: "text",
				text: [
					"Here is the snippet and [docs](https://example.com/docs/a_(1)).",
					"```ts",
					"export const answer = 42;",
					"```",
					"Run this check (see https://example.com/docs/a_(1)):",
					"```bash",
					"npm run typecheck",
					"```",
					"Also inspect https://example.com/status.",
				].join("\n"),
			},
			{
				type: "toolCall",
				id: "bash-1",
				name: "bash",
				arguments: { command: "git status --short" },
			},
		]);

		expect(assistantMessageText(message)).toContain("export const answer = 42;");
		expect(assistantCopyTargets(message)).toEqual({
			message: assistantMessageText(message),
			code: "export const answer = 42;",
			command: "npm run typecheck\n\ngit status --short",
			link: "https://example.com/docs/a_(1)\nhttps://example.com/status",
		});
	});

	it("separates shell fence variants and tool names without leaking thinking blocks", () => {
		const message = makeAssistant([
			{ type: "thinking", thinking: "Internal note with https://hidden.example.com" },
			{ type: "thinking", thinking: "Check [guide](https://visible.example.com/guide).", narration: true },
			{
				type: "text",
				text: "~~~powershell\nGet-ChildItem\n~~~\n~~~python\nprint('hi')\n~~~",
			},
			{
				type: "toolCall",
				id: "sh-1",
				name: "shell",
				arguments: { command: "ls -la" },
			},
		]);

		expect(assistantCopyTargets(message)).toEqual({
			message: "Check [guide](https://visible.example.com/guide).\n\n~~~powershell\nGet-ChildItem\n~~~\n~~~python\nprint('hi')\n~~~",
			code: "print('hi')",
			command: "Get-ChildItem\n\nls -la",
			link: "https://visible.example.com/guide",
		});
	});

	it("deduplicates identical commands and ignores inline backticks or empty fences", () => {
		const message = makeAssistant([
			{
				type: "text",
				text: "Inline ```sh not-a-fence``` stays prose.\n\n```sh\nnpm test\n```\n\n```ts\n   \n```",
			},
			{
				type: "toolCall",
				id: "bash-dup",
				name: "bash",
				arguments: { command: "npm test" },
			},
		]);

		expect(assistantCopyTargets(message)).toEqual({
			message: assistantMessageText(message),
			code: null,
			command: "npm test",
			link: null,
		});
	});

	it("returns null targets when an assistant turn has only non-reply blocks", () => {
		const message = makeAssistant([
			{ type: "thinking", thinking: "Thinking only" },
			{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "README.md" } },
		]);

		expect(assistantMessageText(message)).toBe("");
		expect(assistantCopyTargets(message)).toEqual({
			message: null,
			code: null,
			command: null,
			link: null,
		});
	});
});
