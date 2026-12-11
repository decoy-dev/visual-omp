// @vitest-environment happy-dom
import type { AssistantMessage, HostFrame } from "@oh-my-pi/pi-wire";
import { MotionConfig } from "motion/react";
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GuestClient } from "../../collab/lib/client";
import { loadMath } from "../../transcript/math";
import { TooltipProvider } from "../../ui/Tooltip";
import "../../i18n";

const socket = vi.hoisted(() => ({
	current: null as null | { onOpen: () => void; onFrame: (frame: unknown) => void; onClose: (reason: string, reconnect: boolean) => void },
}));

vi.mock("../../collab/lib/socket", () => ({
	CollabSocket: class {
		onOpen = () => undefined;
		onFrame: (frame: unknown) => void = () => undefined;
		onClose = () => undefined;
		constructor() { socket.current = this; }
		connect() {}
		close() {}
		send() {}
		sendConnected(_frame: unknown, beforeSend: () => void, dispatched?: () => void) { beforeSend(); dispatched?.(); return Promise.resolve(); }
	},
}));

vi.mock("../../collab/lib/link", () => ({
	COLLAB_PROTO: 1,
	encodeBase64Url: () => "token",
	parseCollabLink: () => ({ wsUrl: "ws://localhost/r/room", key: new Uint8Array(32) }),
}));

vi.mock("../../collab/lib/codec", () => ({ importRoomKey: () => ({}) }));

const mermaidMock = vi.hoisted(() => ({
	renderMermaid: vi.fn<(source: string, palette: Readonly<Record<string, string>>) => Promise<string | null>>(),
}));

vi.mock("../../ui/mermaid-render", () => ({
	renderMermaid: mermaidMock.renderMermaid,
}));

import { Playout, PlayoutRegistry, usePlayout, useRevealed, revealedPrefix } from "./pace";
import { StreamingMarkdown } from "../../transcript/Markdown";

const SAMPLE_SVG = '<svg viewBox="0 0 120 40"><text fill="var(--fg)">Diagram</text></svg>';

let container: HTMLDivElement;
let root: Root;
let now = 0;
let frameId = 0;
let frames = new Map<number, FrameRequestCallback>();

function advanceFrames(timestamps: readonly number[]): void {
	for (const ts of timestamps) {
		now = ts;
		const batch = [...frames.entries()];
		frames.clear();
		for (const [, cb] of batch) {
			act(() => cb(ts));
		}
	}
}

function makeAssistant(content: AssistantMessage["content"], timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content,
		model: "claude-sonnet-4-6",
		provider: "anthropic",
		usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { total: 0 } },
		stopReason: "stop",
		timestamp,
	};
}

function StreamReply({ message, pending, revealFromStart }: { message: AssistantMessage; pending: boolean; revealFromStart: boolean }) {
	const texts = message.content.map(block => (block.type === "text" ? block.text : null));
	const timeline = texts.map(text => (text !== null ? { length: text.length, timed: true } : { length: 0, timed: false }));
	const playout = usePlayout(message.timestamp, timeline, { pending, showExisting: !revealFromStart, synchronized: false });
	const revealing = pending || playout !== null;
	return createElement(
		"div",
		{ className: "flex flex-col" },
		texts.map((text, index) => {
			if (text === null) return null;
			return createElement(StreamBlock, { key: index, text, playout, index, revealing });
		}),
	);
}

function StreamBlock({ text, playout, index, revealing }: { text: string; playout: Playout | null; index: number; revealing: boolean }) {
	const shown = useRevealed(playout, index, text.length);
	if (playout && shown <= 0) return null;
	const visible = playout ? revealedPrefix(text, shown) : text;
	return revealing
		? createElement(StreamingMarkdown, { text: visible })
		: createElement("div", { "data-settled": "true" }, visible);
}

beforeEach(async () => {
	await loadMath();
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	Object.assign(window, { vomp: { platform: "darwin", on: () => () => {}, invoke: vi.fn(async () => undefined) } });
	now = 0;
	frameId = 0;
	frames = new Map();
	mermaidMock.renderMermaid.mockReset().mockResolvedValue(SAMPLE_SVG);
	vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
		const id = ++frameId;
		frames.set(id, cb);
		return id;
	});
	vi.stubGlobal("cancelAnimationFrame", (id: number) => {
		frames.delete(id);
	});
	vi.spyOn(performance, "now").mockImplementation(() => now);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("B-4 stream playout identity across consecutive messages and drifting timestamps", () => {
	it("never shares a Playout between a 0-char tool-call turn and the next text turn in one batched commit", () => {
		const registry = new Map<number | string, Playout>();
		const toolTurn = makeAssistant([{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } }], 1000);
		const textTurn = makeAssistant([{ type: "text", text: "Listing complete with files." }], 2000);

		const renderState = (saved: AssistantMessage | null, live: AssistantMessage | null) => {
			act(() => {
				root.render(
					createElement(
						MotionConfig,
						{ reducedMotion: "never" },
						createElement(
							TooltipProvider,
							null,
							createElement(
								PlayoutRegistry.Provider,
								{ value: registry },
								saved ? createElement("div", { "data-saved": "" }, createElement(StreamReply, { message: saved, pending: false, revealFromStart: false })) : null,
								live ? createElement("div", { "data-live": "" }, createElement(StreamReply, { message: live, pending: true, revealFromStart: true })) : null,
							),
						),
					),
				);
			});
		};

		// Msg 1 (0 timed chars tool-call turn) streams in the live slot.
		renderState(null, toolTurn);
		const playout1 = registry.get(1000);
		expect(playout1).toBeDefined();

		// Batched commit: Msg 1 commits to saved row and Msg 2 starts streaming in the same slot.
		renderState(toolTurn, textTurn);
		const playout2 = registry.get(2000);
		expect(playout2).toBeDefined();
		expect(playout2).not.toBe(playout1);

		// Advance frames so Msg 1 finishes draining while Msg 2 is still streaming.
		advanceFrames([100, 300, 600, 900, 1200]);
		expect(registry.has(1000)).toBe(false);
		expect(registry.get(2000)).toBe(playout2);
		expect(playout2!.finished).toBe(false);
	});

	it("never steals a committed message's Playout, wipes Message 2 to 0 chars, or double-renders Mermaid in a batched handoff", async () => {
		const registry = new Map<number | string, Playout>();
		const msg1 = makeAssistant([{ type: "text", text: "Checking..." }], 1000);
		const mermaidText = "```mermaid\nflowchart LR\nA --> B\n```\n\nDetailed reply starts here.";
		const msg2Chunk1 = makeAssistant([{ type: "text", text: mermaidText }], 2000);
		const msg2Chunk2 = makeAssistant([{ type: "text", text: `${mermaidText} Next sentence continues cleanly.` }], 2000);

		const renderState = (saved: AssistantMessage | null, live: AssistantMessage | null) => {
			act(() => {
				root.render(
					createElement(
						MotionConfig,
						{ reducedMotion: "never" },
						createElement(
							TooltipProvider,
							null,
							createElement(
								PlayoutRegistry.Provider,
								{ value: registry },
								saved ? createElement("div", { "data-saved": "" }, createElement(StreamReply, { message: saved, pending: false, revealFromStart: false })) : null,
								live ? createElement("div", { "data-live": "" }, createElement(StreamReply, { message: live, pending: true, revealFromStart: true })) : null,
							),
						),
					),
				);
			});
		};

		renderState(null, msg1);
		advanceFrames([100, 250, 450, 700, 1000, 1400]);
		expect(registry.get(1000)?.shown).toBe(11);

		// Batched commit: Msg 1 moves to saved row while Msg 2 (with Mermaid) enters the live slot.
		renderState(msg1, msg2Chunk1);
		expect(registry.get(2000)).toBeDefined();
		expect(registry.get(2000)).not.toBe(registry.get(1000));

		advanceFrames([1750, 2000, 2300, 2600, 3000, 3500]);
		await vi.waitFor(() => expect(container.querySelector("[data-live] [data-diagram='mermaid'] img")).not.toBeNull());
		expect(mermaidMock.renderMermaid).toHaveBeenCalledTimes(1);

		const liveEl = container.querySelector("[data-live]")!;
		const initialMdNode = liveEl.querySelector(".tr-md");
		expect(initialMdNode).not.toBeNull();
		const textBeforeChunk = liveEl.textContent?.length ?? 0;
		expect(textBeforeChunk).toBeGreaterThan(20);

		// Next streaming chunk of Msg 2 must keep StreamingMarkdown mounted, never reset text to 0, and never re-render Mermaid.
		renderState(msg1, msg2Chunk2);
		expect(liveEl.querySelector(".tr-md")).toBe(initialMdNode);
		expect(liveEl.textContent?.length ?? 0).toBeGreaterThanOrEqual(textBeforeChunk);
		advanceFrames([3800, 4200, 4600]);
		expect(mermaidMock.renderMermaid).toHaveBeenCalledTimes(1);
	});

	it("preserves Playout and StreamingMarkdown across advancing GuestClient timestamps and leaves zero leaked keys after message_end and entry", async () => {
		const registry = new Map<number | string, Playout>();
		const client = new GuestClient("link", "visual-omp");
		const feed = (frame: object) => socket.current?.onFrame(frame as HostFrame);
		feed({ t: "welcome", header: null, entryCount: 0, state: { isStreaming: false, participants: [] }, agents: [] });

		const renderFromClient = () => {
			const snap = client.getSnapshot();
			const savedAssistant = snap.entries.find(e => e.type === "message" && e.message.role === "assistant");
			const savedMsg = savedAssistant?.type === "message" && savedAssistant.message.role === "assistant" ? savedAssistant.message : null;
			act(() => {
				root.render(
					createElement(
						MotionConfig,
						{ reducedMotion: "never" },
						createElement(
							TooltipProvider,
							null,
							createElement(
								PlayoutRegistry.Provider,
								{ value: registry },
								createElement(
									Fragment,
									null,
									savedMsg ? createElement("div", { "data-saved": "" }, createElement(StreamReply, { message: savedMsg, pending: false, revealFromStart: false })) : null,
									snap.stream ? createElement("div", { "data-live": "" }, createElement(StreamReply, { message: snap.stream, pending: !snap.streamDone, revealFromStart: true })) : null,
								),
							),
						),
					),
				);
			});
		};

		try {
			const head = "```mermaid\nflowchart LR\nA --> B\n```\n\nStreaming start.";
			feed({ t: "event", event: { type: "message_start", message: makeAssistant([{ type: "text", text: head }], 5000) } });
			renderFromClient();
			const playout = registry.get(5000);
			expect(playout).toBeDefined();

			// Advance reveal so Mermaid renders once while still streaming.
			advanceFrames([200, 500, 900, 1400, 2000]);
			await vi.waitFor(() => expect(container.querySelector("[data-live] [data-diagram='mermaid'] img")).not.toBeNull());
			expect(mermaidMock.renderMermaid).toHaveBeenCalledTimes(1);
			const mdRoot = container.querySelector("[data-live] .tr-md");

			// Subsequent message_update frames carry advancing Date.now() timestamps.
			feed({ t: "event", event: { type: "message_update", message: makeAssistant([{ type: "text", text: `${head} More words arrive.` }], 5150) } });
			client.setForeground(true);
			renderFromClient();
			expect(registry.size).toBe(1);
			expect(registry.get(5000)).toBe(playout);
			expect(container.querySelector("[data-live] .tr-md")).toBe(mdRoot);

			// message_end carries an even later timestamp.
			const finalText = `${head} More words arrive. Final tail.`;
			feed({ t: "event", event: { type: "message_end", message: makeAssistant([{ type: "text", text: finalText }], 5350) } });
			renderFromClient();
			expect(registry.size).toBe(1);
			expect(registry.get(5000)).toBe(playout);
			expect(mermaidMock.renderMermaid).toHaveBeenCalledTimes(1);

			// Committed entry carries the drifted message_end timestamp; GuestClient aligns it to 5000 so saved row inherits playout cleanly.
			feed({
				t: "entry",
				entry: {
					type: "message",
					id: "e-final",
					parentId: null,
					timestamp: "2026-12-01T10:00:05Z",
					message: makeAssistant([{ type: "text", text: finalText }], 5350),
				},
			});
			renderFromClient();
			expect(registry.size).toBe(1);
			expect(registry.get(5000)).toBe(playout);

			// Drain to completion -> PlayoutRegistry must have zero leaked keys.
			advanceFrames([2300, 2600, 2900, 3200, 3600]);
			renderFromClient();
			expect(registry.size).toBe(0);
			expect(container.querySelector("[data-saved]")?.textContent).toContain("Final tail.");
		} finally {
			client.close();
		}
	});
});
