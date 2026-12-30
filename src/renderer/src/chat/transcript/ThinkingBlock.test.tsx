// @vitest-environment happy-dom
import type { AssistantMessage } from "@oh-my-pi/pi-wire";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../i18n";
import { TooltipProvider } from "../../ui";
import { AssistantBlocks, inlineActionsBlockIndex } from "./AssistantBlocks";
import { Playout } from "./pace";
import { ThinkingBlock, thinkingHeadlines } from "./ThinkingBlock";
import { thoughtKey, ThoughtChoices } from "./thoughtChoices";

const baseMessage: AssistantMessage = {
	role: "assistant",
	model: "gpt-5.4",
	timestamp: 2000,
	stopReason: "toolUse",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
	content: [],
};

describe("thinkingHeadlines", () => {
	it("returns undefined for empty, whitespace, and non-headline thinking text", () => {
		expect(thinkingHeadlines("")).toBeUndefined();
		expect(thinkingHeadlines("   \n\n\t ")).toBeUndefined();
		expect(thinkingHeadlines("Checking the cache.")).toBeUndefined();
		expect(thinkingHeadlines("** First**")).toBeUndefined();
		expect(thinkingHeadlines("****")).toBeUndefined();
		expect(thinkingHeadlines("***")).toBeUndefined();
		expect(thinkingHeadlines("**Checking**\nThen reading the body.")).toBeUndefined();
		expect(thinkingHeadlines("**Checking** **Updating**")).toBeUndefined();
		expect(thinkingHeadlines("**First **inner** end**")).toBeUndefined();
		expect(thinkingHeadlines("**Unclosed\n\n**Second**")).toBeUndefined();
		expect(thinkingHeadlines("**Unclosed\nPlain text")).toBeUndefined();
	});

	it("parses closed bold one-line paragraphs and trims trailing punctuation and whitespace", () => {
		expect(thinkingHeadlines("**Checking the cache**")).toEqual({
			titles: ["Checking the cache"],
			open: false,
		});
		expect(thinkingHeadlines("  **Checking the cache...**  \n\n  **Updating tests… **")).toEqual({
			titles: ["Checking the cache", "Updating tests"],
			open: false,
		});
		expect(thinkingHeadlines("**a**\n**b**")).toEqual({
			titles: ["a", "b"],
			open: false,
		});
	});

	it("handles open streaming headlines and stays headline-only for every prefix", () => {
		expect(thinkingHeadlines("*")).toEqual({ titles: [], open: false });
		expect(thinkingHeadlines("**")).toEqual({ titles: [], open: false });
		expect(thinkingHeadlines("**Checking")).toEqual({ titles: ["Checking"], open: true });
		expect(thinkingHeadlines("**Checking*")).toEqual({ titles: ["Checking"], open: true });
		expect(thinkingHeadlines("**Checking   ")).toEqual({ titles: ["Checking"], open: true });

		const full = "**Checking the cache...**\n\n**Updating tests…**\n\n**Running suite**";
		for (let len = 1; len <= full.length; len++) {
			const prefix = full.slice(0, len);
			expect(thinkingHeadlines(prefix), `prefix ${JSON.stringify(prefix)}`).toBeDefined();
		}
	});
});

describe("ThinkingBlock and AssistantBlocks headline rendering", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
	});

	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
		vi.restoreAllMocks();
	});

	async function renderNode(node: Parameters<Root["render"]>[0]) {
		await act(async () => {
			root.render(createElement(TooltipProvider, null, node));
		});
	}

	it("renders headline-only thoughts as one flowing paragraph with streaming tail highlight and keeps toggle working", async () => {
		const onToggle = vi.fn();
		await renderNode(
			createElement(ThinkingBlock, {
				text: "**Checking cache**\n\n**Updating tests",
				open: true,
				streaming: true,
				onToggle,
			}),
		);
		const paragraph = container.querySelector("[data-thinking-headlines]");
		expect(paragraph).not.toBeNull();
		expect(paragraph?.textContent).toBe("Checking cache... Updating tests");
		expect(container.querySelector("[data-thinking-headline-active]")?.textContent).toBe("Updating tests");
		expect(container.textContent).not.toContain("**");

		const button = container.querySelector<HTMLButtonElement>("button[aria-expanded]");
		expect(button?.getAttribute("aria-expanded")).toBe("true");
		await act(async () => button?.click());
		expect(onToggle).toHaveBeenCalledTimes(1);
	});

	it("renders trailing ellipsis on closed streaming tail and uniform text when finished", async () => {
		await renderNode(
			createElement(ThinkingBlock, {
				text: "**Checking cache**\n\n**Updating tests**",
				open: true,
				streaming: true,
			}),
		);
		expect(container.querySelector("[data-thinking-headlines]")?.textContent).toBe("Checking cache... Updating tests...");
		expect(container.querySelector("[data-thinking-headline-active]")?.textContent).toBe("Updating tests...");

		await renderNode(
			createElement(ThinkingBlock, {
				text: "**Checking cache**\n\n**Updating tests**",
				open: true,
				streaming: false,
			}),
		);
		expect(container.querySelector("[data-thinking-headlines]")?.textContent).toBe("Checking cache... Updating tests...");
		expect(container.querySelector("[data-thinking-headline-active]")).toBeNull();
	});

	it("renders nothing inside the body for bare opening asterisks", async () => {
		await renderNode(createElement(ThinkingBlock, { text: "**", open: true, streaming: true }));
		expect(container.querySelector("[data-thinking-headlines]")).toBeNull();
		expect(container.textContent).not.toContain("**");
	});

	it("falls back cleanly to regular text for non-headline thinking and preserves redacted blocks", async () => {
		await renderNode(
			createElement(ThinkingBlock, {
				text: "**Checking**\nDetailed body line.",
				open: true,
			}),
		);
		expect(container.querySelector("[data-thinking-headlines]")).toBeNull();
		expect(container.textContent).toContain("Detailed body line.");

		await renderNode(
			createElement(ThinkingBlock, {
				text: "**Should never show**",
				redacted: true,
				open: false,
			}),
		);
		expect(container.textContent).toContain("Thinking (hidden by the model)");
		expect(container.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe("false");
		expect(container.querySelector("[data-thinking-headlines]")).toBeNull();
		expect(container.textContent).not.toContain("Should never show");

		await renderNode(
			createElement(ThinkingBlock, {
				text: "**Should never show**",
				redacted: true,
				open: true,
			}),
		);
		expect(container.querySelector("[data-thinking-headlines]")).toBeNull();
		expect(container.textContent).not.toContain("Should never show");
	});

	it("synchronizes merged headline parts with Playout", async () => {
		const part0 = "**First step**";
		const part1 = "**Second step**";
		const playout = new Playout(
			[
				{ length: part0.length, timed: true },
				{ length: part1.length, timed: true },
			],
			false,
		);
		playout.receive(
			[
				{ length: part0.length, timed: true },
				{ length: part1.length, timed: true },
			],
			0,
			false,
		);
		playout.step(0);
		await renderNode(
			createElement(ThinkingBlock, {
				text: `${part0}\n\n${part1}`,
				headlines: { titles: ["First step", "Second step"], open: false },
				headlineParts: [
					{ index: 0, text: part0, headlines: { titles: ["First step"], open: false } },
					{ index: 1, text: part1, headlines: { titles: ["Second step"], open: false } },
				],
				playout,
				open: true,
				streaming: true,
			}),
		);
		expect(container.querySelector("[data-thinking-headlines]")).toBeNull();

		await act(async () => {
			playout.catchUp();
			playout.notify();
		});
		expect(container.querySelector("[data-thinking-headlines]")?.textContent).toBe("First step... Second step...");
		expect(container.querySelector("[data-thinking-headline-active]")?.textContent).toBe("Second step...");
	});

	it("merges consecutive headline thoughts, skips empty text between them, sums duration, and keeps inline actions", async () => {
		const message: AssistantMessage = {
			...baseMessage,
			content: [
				{ type: "thinking", thinking: "**Checking cache**", duration: 1200 },
				{ type: "text", text: "   " },
				{ type: "thinking", thinking: "**Updating tests", duration: 1800 },
			],
		};
		const inlineIdx = inlineActionsBlockIndex(message, undefined, undefined, new Map(), new Map(), true);
		expect(inlineIdx).toBe(2);
		await renderNode(
			createElement(AssistantBlocks, {
				message,
				mode: "thinking",
				results: new Map(),
				active: new Map(),
				pending: true,
				liveThinking: true,
				inlineActionsIndex: inlineIdx,
				inlineActions: createElement("span", { "data-test-inline": "true" }, "Actions"),
			}),
		);
		expect(container.querySelectorAll("button[aria-expanded]")).toHaveLength(1);
		expect(container.textContent).toContain("Thought for 3.0s");
		expect(container.querySelector("[data-thinking-headlines]")?.textContent).toBe("Checking cache... Updating tests");
		expect(container.querySelector("[data-thinking-headline-active]")?.textContent).toBe("Updating tests");
		expect(container.querySelector("[data-test-inline]")).not.toBeNull();
	});

	it("breaks headline runs on non-headline thinking, reply text, narration, and redacted thinking", async () => {
		const message: AssistantMessage = {
			...baseMessage,
			content: [
				{ type: "thinking", thinking: "**First**" },
				{ type: "thinking", thinking: "Body reasoning." },
				{ type: "thinking", thinking: "**Second**" },
				{ type: "text", text: "Interim reply." },
				{ type: "thinking", thinking: "**Third**" },
				{ type: "thinking", thinking: "**Narration note**", narration: true },
				{ type: "thinking", thinking: "**Fourth**" },
				{ type: "redactedThinking", data: "secret" },
				{ type: "thinking", thinking: "**Fifth**" },
			],
		};
		await renderNode(
			createElement(AssistantBlocks, {
				message,
				mode: "thinking",
				results: new Map(),
				active: new Map(),
				pending: false,
			}),
		);
		expect(container.querySelectorAll("button[aria-expanded]")).toHaveLength(7);
		expect(container.querySelectorAll("[data-thinking-headlines]")).toHaveLength(5);
		expect(container.textContent).toContain("Body reasoning.");
		expect(container.textContent).toContain("Interim reply.");
		expect(container.textContent).toContain("Narration note");
		expect(container.textContent).toContain("Thinking (hidden by the model)");
	});

	it("clears streaming highlight once finished or after reply prose follows", async () => {
		const withReply: AssistantMessage = {
			...baseMessage,
			content: [
				{ type: "thinking", thinking: "**Checking cache**" },
				{ type: "text", text: "Done checking." },
			],
		};
		await renderNode(
			createElement(AssistantBlocks, {
				message: withReply,
				mode: "thinking",
				results: new Map(),
				active: new Map(),
				pending: true,
			}),
		);
		expect(container.querySelector("[data-thinking-headlines]")).not.toBeNull();
		expect(container.querySelector("[data-thinking-headline-active]")).toBeNull();
	});

	it("reveals and targets a merged headline run when find matches a later member block", async () => {
		const message: AssistantMessage = {
			...baseMessage,
			content: [
				{ type: "thinking", thinking: "**First**" },
				{ type: "thinking", thinking: "**Second match**" },
			],
		};
		const secondKey = thoughtKey(message.timestamp, 1);
		const thoughts = new ThoughtChoices();
		await renderNode(
			createElement(AssistantBlocks, {
				message,
				mode: "normal",
				results: new Map(),
				active: new Map(),
				pending: false,
				work: {
					layout: { entries: new Map(), todos: new Map(), summaries: new Map() },
					arriving: new Set<string>(),
					openGroups: new Map<string, boolean>(),
					thoughts,
					helpers: new Map(),
					pinned: new Set<string>(),
					recorded: new Map(),
					ompRunning: false,
					waitingAsks: new Set<string>(),
					synchronizing: false,
					hold: () => {},
					holdGroup: () => {},
				},
				findTarget: { row: false, thoughtKey: secondKey, revealNonce: 1 },
			}),
		);
		const targeted = container.querySelector(`[data-find-thought="${secondKey}"]`);
		expect(targeted).not.toBeNull();
		expect(targeted?.getAttribute("data-find-match")).toBe("active");
		expect(container.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe("true");
		expect(container.querySelector("[data-thinking-headlines]")?.textContent).toBe("First... Second match...");
	});
});
