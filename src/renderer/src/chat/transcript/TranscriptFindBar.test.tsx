// @vitest-environment happy-dom
import type { AssistantMessage, SessionEntry, ToolResultMessage } from "@oh-my-pi/pi-wire";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MotionProvider, TooltipProvider } from "../../ui";
import { TranscriptBody } from "./Transcript";
import { useTranscriptFind } from "./findStore";
import "../../i18n";

function userEntry(id: string, text: string, ts: number): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date(ts).toISOString(),
		message: { role: "user", content: text, timestamp: ts },
	};
}

function assistantEntry(id: string, content: AssistantMessage["content"], ts: number): SessionEntry {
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
		},
	};
}

function toolResultEntry(id: string, toolCallId: string, toolName: string, text: string, ts: number): SessionEntry {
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

function setInputValue(input: HTMLInputElement, value: string): void {
	const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
	setter?.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

let element: HTMLDivElement;
let root: Root;

const originalCancel = window.Animation?.prototype.cancel;
if (originalCancel) {
	window.Animation.prototype.cancel = function (this: Animation) {
		this.finished.catch(() => {});
		originalCancel.call(this);
	};
}

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	document.documentElement.dataset.motion = "reduced";
	Object.defineProperty(window, "vomp", {
		configurable: true,
		value: {
			platform: "darwin",
			invoke: vi.fn((channel: string) => Promise.resolve(channel === "app:info" ? { homeDir: "/home/test" } : null)),
			on: vi.fn(() => () => {}),
		},
	});
	useTranscriptFind.setState({ openTabs: {} });
	element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
});

afterEach(async () => {
	await act(async () => root.unmount());
	element.remove();
});

describe("TranscriptBody Find in chat", () => {
	it("expands past the tail window, reveals collapsed tool groups and thinking blocks, and restores them on close", async () => {
		const entries: SessionEntry[] = [
			userEntry("u-early", "Early prompt about quantum-potato", 1000),
			assistantEntry("a-early", [
				{ type: "thinking", thinking: "Secret thought about lavender-compass" },
				{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "alpha.ts" } },
			], 2000),
			toolResultEntry("tr-1", "tc-1", "read", "alpha file", 2100),
			assistantEntry("a-early-2", [
				{ type: "toolCall", id: "tc-2", name: "grep", arguments: { pattern: "needle" } },
			], 2200),
			toolResultEntry("tr-2", "tc-2", "grep", "hit: hidden-tool-banana", 2300),
			assistantEntry("a-early-3", [{ type: "text", text: "Done checking early turn." }], 2400),
		];
		// Push the early turn past the 120-entry tail window.
		for (let i = 0; i < 80; i++) {
			const base = 10_000 + i * 200;
			entries.push(userEntry(`u-pad-${i}`, `Filler prompt ${i}`, base));
			entries.push(assistantEntry(`a-pad-${i}`, [{ type: "text", text: `Filler reply ${i}` }], base + 100));
		}

		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(TranscriptBody, {
							scope: { tabId: "tab-1", projectPath: "/repo" },
							entries,
							mode: "normal",
							ready: true,
							identity: "session-1",
							findEnabled: true,
						}),
					),
				),
			);
		});

		// Early turn is outside the rendered tail window before Find runs.
		expect(element.querySelector('[data-entry-id="u-early"]')).toBeNull();
		expect(element.querySelector("[data-transcript-find]")).toBeNull();

		// Open Find in chat.
		await act(async () => { useTranscriptFind.getState().open("tab-1"); });
		const input = element.querySelector<HTMLInputElement>('[data-transcript-find] input[type="search"]');
		expect(input).not.toBeNull();

		// Search for text in the windowed-out first prompt: window expands and highlights the row.
		await act(async () => { setInputValue(input!, "quantum-potato"); });
		expect(element.querySelector('[data-transcript-find] [role="status"]')?.textContent).toBe("1 of 1");
		const matchedPrompt = element.querySelector('[data-entry-id="u-early"]');
		expect(matchedPrompt).not.toBeNull();
		expect(matchedPrompt?.getAttribute("data-find-match")).toBe("active");

		// Search for text inside the collapsed second tool's output inside a folded ToolGroup.
		await act(async () => { setInputValue(input!, "hidden-tool-banana"); });
		expect(element.querySelector('[data-transcript-find] [role="status"]')?.textContent).toBe("1 of 1");
		const matchedTool = element.querySelector('[data-find-tool="tc-2"]');
		expect(matchedTool).not.toBeNull();
		expect(matchedTool?.getAttribute("data-find-match")).toBe("active");
		expect(matchedTool?.querySelector("button")?.getAttribute("aria-expanded")).toBe("true");
		// Its enclosing ToolGroup also expanded temporarily.
		const groupToggle = element.querySelector('[data-entry-id="a-early"] .group\\/steps > button');
		expect(groupToggle?.getAttribute("aria-expanded")).toBe("true");

		// Search for text inside the collapsed thinking block.
		await act(async () => { setInputValue(input!, "lavender-compass"); });
		expect(element.querySelector('[data-transcript-find] [role="status"]')?.textContent).toBe("1 of 1");
		const matchedThought = element.querySelector('[data-find-thought="2000:0"]');
		expect(matchedThought?.getAttribute("data-find-match")).toBe("active");
		expect(matchedThought?.querySelector("button")?.getAttribute("aria-expanded")).toBe("true");
		// Clicking a Find-revealed thinking toggle collapses it immediately and leaves it collapsed after stepping away.
		await act(async () => { matchedThought!.querySelector<HTMLButtonElement>("button")!.click(); });
		expect(matchedThought?.querySelector("button")?.getAttribute("aria-expanded")).toBe("false");
		// Pressing Enter to re-jump to the same collapsed match re-reveals it via the monotonic revealNonce.
		await act(async () => {
			input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		});
		expect(matchedThought?.querySelector("button")?.getAttribute("aria-expanded")).toBe("true");
		// Collapse once more and step away to verify persisted open state stayed false.
		await act(async () => { matchedThought!.querySelector<HTMLButtonElement>("button")!.click(); });
		expect(matchedThought?.querySelector("button")?.getAttribute("aria-expanded")).toBe("false");

		// Switching to Prompts with empty query jumps across all 81 prompts, and Enter / Shift+Enter cycle them.
		await act(async () => { setInputValue(input!, ""); });
		expect(element.querySelector('[data-find-thought="2000:0"] button')?.getAttribute("aria-expanded")).toBe("false");
		const promptsTab = [...element.querySelectorAll<HTMLButtonElement>('[data-transcript-find] [role="radio"]')].find(btn => btn.textContent === "Prompts");
		expect(promptsTab).toBeDefined();
		await act(async () => { promptsTab!.click(); });
		expect(element.querySelector('[data-transcript-find] [role="status"]')?.textContent).toBe("1 of 81");

		await act(async () => {
			input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		});
		expect(element.querySelector('[data-transcript-find] [role="status"]')?.textContent).toBe("2 of 81");

		await act(async () => {
			input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
		});
		expect(element.querySelector('[data-transcript-find] [role="status"]')?.textContent).toBe("1 of 81");

		// Press Escape to close Find: bar disappears and temporary tool-group reveal collapses back.
		await act(async () => {
			input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		expect(element.querySelector("[data-transcript-find]")).toBeNull();
		expect(element.querySelector('[data-entry-id="a-early"] .group\\/steps > button')?.getAttribute("aria-expanded")).toBe("false");
	}, 15_000);

	it("highlights todo change rows and todo boards and scrolls folded targets into the viewport with full motion enabled", async () => {
		document.documentElement.dataset.motion = "full";
		const todoResult = (id: string, callId: string, status: string, label: string, ts: number): SessionEntry => ({
			type: "message",
			id,
			parentId: null,
			timestamp: new Date(ts).toISOString(),
			message: {
				role: "toolResult",
				toolCallId: callId,
				toolName: "todo_write",
				content: [{ type: "text", text: label }],
				details: { phases: [{ id: "p1", name: "Build", tasks: [{ id: "t1", content: label, status }] }] },
				isError: false,
				timestamp: ts,
			},
		});
		const entries: SessionEntry[] = [
			userEntry("u1", "Track the work", 1000),
			assistantEntry("a1", [
				{ type: "toolCall", id: "tc-read", name: "read", arguments: { path: "src/app.ts" } },
				{ type: "toolCall", id: "tc-todo-1", name: "todo_write", arguments: { ops: [{ op: "add", content: "audit-change-row" }] } },
				{ type: "toolCall", id: "tc-todo-2", name: "todo_write", arguments: { ops: [{ op: "update", content: "audit-board-row" }] } },
			], 2000),
			toolResultEntry("tr-read", "tc-read", "read", "app source", 2100),
			todoResult("tr-todo-1", "tc-todo-1", "in_progress", "audit-change-row", 2200),
			todoResult("tr-todo-2", "tc-todo-2", "completed", "audit-board-row", 2300),
		];

		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(TranscriptBody, {
							scope: { tabId: "tab-motion", projectPath: "/repo" },
							entries,
							mode: "normal",
							ready: true,
							identity: "session-motion",
							findEnabled: true,
						}),
					),
				),
			);
		});

		const scroller = element.querySelector<HTMLDivElement>('[role="log"]')!;
		Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 400 });
		Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 2400 });
		scroller.scrollTop = 1800;
		scroller.getBoundingClientRect = () => new DOMRect(0, 0, 800, 400);

		const originalGetRect = HTMLElement.prototype.getBoundingClientRect;
		HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
			if (this === scroller) return new DOMRect(0, 0, 800, 400);
			if (this.getAttribute("data-find-tool") === "tc-todo-1") return new DOMRect(0, 900 - scroller.scrollTop, 700, 32);
			if (this.getAttribute("data-find-tool") === "tc-todo-2") return new DOMRect(0, 1200 - scroller.scrollTop, 700, 120);
			return originalGetRect.call(this);
		};

		try {
			await act(async () => { useTranscriptFind.getState().open("tab-motion"); });
			const input = element.querySelector<HTMLInputElement>('[data-transcript-find] input[type="search"]')!;

			// Match earlier todo change row folded inside ToolGroup: expands synchronously (plain div, not height-0 animated motion.div) and scrolls into viewport.
			await act(async () => { setInputValue(input, "audit-change-row"); });
			const changeTarget = element.querySelector<HTMLElement>('[data-find-tool="tc-todo-1"]');
			expect(changeTarget).not.toBeNull();
			expect(changeTarget?.getAttribute("data-find-match")).toBe("active");
			expect(changeTarget?.closest('[style*="height"]')).toBeNull();
			expect(scroller.scrollTop).toBe(760);
			const changeRect = changeTarget!.getBoundingClientRect();
			expect(changeRect.top).toBeGreaterThanOrEqual(0);
			expect(changeRect.bottom).toBeLessThanOrEqual(400);

			// Match prominent TodoBoard row: highlights and scrolls into viewport.
			await act(async () => { setInputValue(input, "audit-board-row"); });
			const boardTarget = element.querySelector<HTMLElement>('[data-find-tool="tc-todo-2"]');
			expect(boardTarget).not.toBeNull();
			expect(boardTarget?.getAttribute("data-find-match")).toBe("active");
			expect(scroller.scrollTop).toBe(1060);
			const boardRect = boardTarget!.getBoundingClientRect();
			expect(boardRect.top).toBeGreaterThanOrEqual(0);
			expect(boardRect.bottom).toBeLessThanOrEqual(400);
		} finally {
			HTMLElement.prototype.getBoundingClientRect = originalGetRect;
		}
	});

	it("keeps secondary TranscriptBody instances (findEnabled=false) isolated from tab Find state", async () => {
		const entries: SessionEntry[] = [userEntry("u1", "Helper prompt", 1000)];
		await act(async () => { useTranscriptFind.getState().open("tab-1"); });
		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(TranscriptBody, {
							scope: { tabId: "tab-1", projectPath: "/repo" },
							entries,
							mode: "normal",
							ready: true,
							identity: "helper-1",
						}),
					),
				),
			);
		});
		expect(element.querySelector("[data-transcript-find]")).toBeNull();
	});

	it("temporarily expands a collapsed compaction/handoff summary when matched by Find in chat", async () => {
		const entries: SessionEntry[] = [
			userEntry("u1", "Start work", 1000),
			{
				type: "compaction",
				id: "cmp-1",
				parentId: "u1",
				timestamp: new Date(2000).toISOString(),
				summary: "Handed off with secret-handoff-token for the next session.",
				firstKeptEntryId: "u1",
				tokensBefore: 5000,
				method: "handoff",
			},
		];
		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(TranscriptBody, {
							scope: { tabId: "tab-handoff-find", projectPath: "/repo" },
							entries,
							mode: "normal",
							ready: true,
							identity: "session-handoff-find",
							findEnabled: true,
						}),
					),
				),
			);
		});
		const row = () => element.querySelector('[data-entry-id="cmp-1"]')!;
		expect(row().querySelector("button")?.getAttribute("aria-expanded")).toBe("false");

		await act(async () => { useTranscriptFind.getState().open("tab-handoff-find"); });
		const input = element.querySelector<HTMLInputElement>('[data-transcript-find] input[type="search"]')!;
		await act(async () => { setInputValue(input, "secret-handoff-token"); });

		expect(row().getAttribute("data-find-match")).toBe("active");
		expect(row().querySelector("button")?.getAttribute("aria-expanded")).toBe("true");
		expect(row().textContent).toContain("secret-handoff-token");

		// Clicking the toggle while Find holds the row open collapses it immediately and keeps it collapsed after Find closes.
		await act(async () => { row().querySelector<HTMLButtonElement>("button")!.click(); });
		expect(row().querySelector("button")?.getAttribute("aria-expanded")).toBe("false");

		await act(async () => { useTranscriptFind.getState().close("tab-handoff-find"); });
		expect(row().querySelector("button")?.getAttribute("aria-expanded")).toBe("false");

		// Reopening Find and matching again temporarily expands it, then closing Find without clicking collapses it back.
		await act(async () => { useTranscriptFind.getState().open("tab-handoff-find"); });
		const inputAgain = element.querySelector<HTMLInputElement>('[data-transcript-find] input[type="search"]')!;
		await act(async () => { setInputValue(inputAgain, "secret-handoff-token"); });
		expect(row().querySelector("button")?.getAttribute("aria-expanded")).toBe("true");

		await act(async () => { useTranscriptFind.getState().close("tab-handoff-find"); });
		expect(row().querySelector("button")?.getAttribute("aria-expanded")).toBe("false");
	});

	it("collapses and re-expands thinking blocks locally in thinking mode and lets Find reveal them again", async () => {
		const entries: SessionEntry[] = [
			userEntry("u1", "Investigate", 1000),
			assistantEntry(
				"a1",
				[
					{ type: "thinking", thinking: "secret-thinking-needle inside reasoning block" },
					{ type: "text", text: "Final answer." },
				],
				2000,
			),
		];
		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(TranscriptBody, {
							scope: { tabId: "tab-thinking-toggle", projectPath: "/repo" },
							entries,
							mode: "thinking",
							ready: true,
							identity: "session-thinking-toggle",
							findEnabled: true,
						}),
					),
				),
			);
		});
		const toggle = () => element.querySelector<HTMLButtonElement>('[data-find-thought="2000:0"] button');
		expect(toggle()?.getAttribute("aria-expanded")).toBe("true");

		await act(async () => { toggle()?.click(); });
		expect(toggle()?.getAttribute("aria-expanded")).toBe("false");

		await act(async () => { toggle()?.click(); });
		expect(toggle()?.getAttribute("aria-expanded")).toBe("true");

		await act(async () => { toggle()?.click(); });
		expect(toggle()?.getAttribute("aria-expanded")).toBe("false");

		await act(async () => { useTranscriptFind.getState().open("tab-thinking-toggle"); });
		const input = element.querySelector<HTMLInputElement>('[data-transcript-find] input[type="search"]');
		expect(input).not.toBeNull();
		if (input) await act(async () => { setInputValue(input, "secret-thinking-needle"); });
		expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
	});
});
