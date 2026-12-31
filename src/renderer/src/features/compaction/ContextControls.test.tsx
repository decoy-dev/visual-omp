// @vitest-environment happy-dom
import type { HostState } from "@shared/ipc";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useApp } from "../../state/app";
import type { SessionController, SessionView } from "../../state/session";
import { clearToasts, MotionProvider, TooltipProvider, useToasts } from "../../ui";
import { ContextControls, normalizeContextBreakdown, supportsOmp19410ContextTools } from "./ContextControls";
import { isSlashCommandsFresh } from "../session-tools/slashCache";
import "../../i18n";

const originalCancel = window.Animation?.prototype.cancel;
if (originalCancel) {
	window.Animation.prototype.cancel = function (this: Animation) {
		this.finished.catch(() => {});
		originalCancel.call(this);
	};
}

function ToastProbe() {
	const toasts = useToasts();
	return createElement("output", { "data-testid": "toasts" }, toasts.map(item => item.message).join("\n"));
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	document.documentElement.dataset.motion = "reduced";
	clearToasts();
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	useApp.setState({ omp: null });
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	clearToasts();
});

describe("ContextControls (A-52)", () => {
	it("enforces the omp 19.4.10 semver boundary", () => {
		expect(supportsOmp19410ContextTools(null)).toBe(false);
		expect(supportsOmp19410ContextTools("19.4.9")).toBe(false);
		expect(supportsOmp19410ContextTools("19.4.10")).toBe(true);
		expect(supportsOmp19410ContextTools("19.4.11")).toBe(true);
	});

	it("normalizes both array and object context breakdown payloads", () => {
		expect(normalizeContextBreakdown({ ok: false })).toBeNull();
		const fromArray = normalizeContextBreakdown({
			totalTokens: 100_000,
			contextWindow: 200_000,
			categories: [
				{ id: "system", tokens: 10_000 },
				{ id: "tools", tokens: 20_000 },
				{ id: "conversation", tokens: 50_000 },
				{ id: "thinking", tokens: 15_000 },
				{ id: "media", tokens: 5_000 },
			],
		});
		expect(fromArray?.totalTokens).toBe(100_000);
		expect(fromArray?.segments.map(s => s.id)).toEqual(["system", "tools", "messages", "thinking", "media"]);

		const fromFlat = normalizeContextBreakdown({ system: 5_000, messages: 15_000 });
		expect(fromFlat?.totalTokens).toBe(20_000);
		expect(fromFlat?.segments.map(s => [s.id, s.tokens])).toEqual([
			["system", 5_000],
			["messages", 15_000],
		]);
		expect(fromFlat?.freeTokens).toBeNull();
		expect(fromFlat?.autoCompactBufferTokens).toBeNull();
		expect(fromFlat?.thresholdTokens).toBeNull();
	});

	it("normalizes omp 19.9.0 10-category ContextCategoryBreakdown with compaction metadata", () => {
		const normalized = normalizeContextBreakdown({
			contextWindow: 200_000,
			usedTokens: 120_000,
			autoCompactBufferTokens: 30_000,
			freeTokens: 50_000,
			thresholdTokens: 170_000,
			categories: [
				{ id: "system-prompt", label: "System Prompt", tokens: 5_000 },
				{ id: "instruction-files", label: "Instruction Files", tokens: 3_000 },
				{ id: "skills", label: "Skills", tokens: 2_000 },
				{ id: "built-in-tools", label: "Built-in Tools", tokens: 10_000 },
				{ id: "custom-tools", label: "Custom Tools", tokens: 4_000 },
				{ id: "user-messages", label: "User / Developer Messages", tokens: 16_000 },
				{ id: "assistant-messages", label: "Assistant Messages", tokens: 25_000 },
				{ id: "assistant-thinking", label: "Assistant Thinking", tokens: 15_000 },
				{ id: "tool-calls", label: "Tool Calls", tokens: 10_000 },
				{ id: "tool-output", label: "Tool Output", tokens: 30_000 },
			],
		});
		expect(normalized?.totalTokens).toBe(120_000);
		expect(normalized?.contextWindow).toBe(200_000);
		expect(normalized?.freeTokens).toBe(50_000);
		expect(normalized?.autoCompactBufferTokens).toBe(30_000);
		expect(normalized?.thresholdTokens).toBe(170_000);
		expect(normalized?.segments.map(s => [s.id, s.tokens])).toEqual([
			["system", 5_000],
			["instruction-files", 3_000],
			["skills", 2_000],
			["built-in-tools", 10_000],
			["custom-tools", 4_000],
			["user-messages", 16_000],
			["assistant-messages", 25_000],
			["thinking", 15_000],
			["tool-calls", 10_000],
			["tool-output", 30_000],
		]);
	});

	it("maps Object.prototype segment names to other instead of returning functions", () => {
		const normalized = normalizeContextBreakdown({
			contextWindow: 100_000,
			categories: [
				{ id: "constructor", label: "constructor", tokens: 1_000 },
				{ id: "toString", label: "toString", tokens: 2_000 },
			],
		});
		expect(normalized?.segments.map(s => [s.id, s.tokens])).toEqual([["other", 3_000]]);
	});

	it("classifies legacy 6-category payloads including systemTools and skills without misclassifying", () => {
		const fromArray = normalizeContextBreakdown({
			contextWindow: 200_000,
			usedTokens: 76_000,
			categories: [
				{ id: "systemPrompt", label: "System Prompt", tokens: 5_000 },
				{ id: "systemContext", label: "System Context", tokens: 3_000 },
				{ id: "systemTools", label: "System Tools", tokens: 12_000 },
				{ id: "instructionFiles", label: "Instruction Files", tokens: 4_000 },
				{ id: "skills", label: "Skills", tokens: 2_000 },
				{ id: "messages", label: "Messages", tokens: 50_000 },
			],
		});
		expect(fromArray?.segments.map(s => [s.id, s.tokens])).toEqual([
			["system", 8_000],
			["instruction-files", 4_000],
			["skills", 2_000],
			["tools", 12_000],
			["messages", 50_000],
		]);

		const fromObject = normalizeContextBreakdown({
			systemPrompt: 5_000,
			systemContext: 3_000,
			systemTools: 12_000,
			instructionFiles: 4_000,
			skills: 2_000,
			messages: 50_000,
			freeTokens: 0,
		});
		expect(fromObject?.freeTokens).toBe(0);
		expect(fromObject?.segments.map(s => [s.id, s.tokens])).toEqual([
			["system", 8_000],
			["instruction-files", 4_000],
			["skills", 2_000],
			["tools", 12_000],
			["messages", 50_000],
		]);
	});

	it("hides breakdown, /shake, and smolscan/spotlight on omp 19.4.9", async () => {
		const invoke = vi.fn(async () => null);
		Object.defineProperty(window, "vomp", { configurable: true, value: { platform: "darwin", invoke, on: () => () => {} } });
		const session = { tabId: "t1", getSnapshot: () => ({} as SessionView), command: vi.fn() } as unknown as SessionController;

		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(ContextControls, {
							session,
							hostId: "h1",
							generation: 1,
							ompVersion: "19.4.9",
							contextTokens: 80_000,
							contextWindow: 200_000,
							readOnly: false,
							working: false,
						}),
					),
				),
			);
		});

		expect(invoke).not.toHaveBeenCalled();
		expect(container.querySelectorAll("button")).toHaveLength(0);
	});

	it("renders breakdown, dispatches /shake with token savings toast, and runs smolscan/spotlight on 19.4.10+", async () => {
		let tokens = 120_000;
		const invoke = vi.fn(async (channel: string) => {
			if (channel === "native:contextBreakdown") {
				return {
					ok: true,
					breakdown: {
						totalTokens: tokens,
						contextWindow: 200_000,
						system: 15_000,
						tools: 30_000,
						conversation: 55_000,
						thinking: 13_000,
						media: 7_000,
					},
				};
			}
			if (channel === "native:compact") return { ok: false, reason: "unavailable" };
			return null;
		});
		Object.defineProperty(window, "vomp", { configurable: true, value: { platform: "darwin", invoke, on: () => () => {} } });

		const command = vi.fn(async (line: string) => {
			if (line === "/shake elide") tokens = 90_000;
		});
		const session = {
			tabId: "t1",
			getSnapshot: () => ({
				host: { hostId: "h1", generation: 1 } as HostState,
				guest: { state: { contextUsage: { tokens, contextWindow: 200_000, percent: Math.round((tokens / 200_000) * 100) } } },
			} as unknown as SessionView),
			command,
			send: vi.fn(),
		} as unknown as SessionController;

		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement("div", null,
							createElement(ContextControls, {
								session,
								hostId: "h1",
								generation: 1,
								ompVersion: "19.4.10",
								contextTokens: 120_000,
								contextWindow: 200_000,
								readOnly: false,
								working: false,
							}),
							createElement(ToastProbe),
						),
					),
				),
			);
		});

		await vi.waitFor(() => {
			expect(container.textContent).toContain("System prompt");
			expect(container.textContent).toContain("Images and media");
		});

		const buttonNamed = (re: RegExp) =>
			[...container.querySelectorAll<HTMLButtonElement>("button")].find(b => re.test(b.textContent ?? ""))!;
		const elideBtn = buttonNamed(/elide/i);
		await act(async () => { elideBtn.click(); });

		expect(command).toHaveBeenCalledWith("/shake elide", expect.any(Function));
		await vi.waitFor(() => {
			expect(container.querySelector('[data-testid="toasts"]')?.textContent).toContain("30,000 tokens");
		});

		const smolscanBtn = buttonNamed(/smolscan/i);
		await act(async () => { smolscanBtn.click(); });
		expect(invoke).toHaveBeenCalledWith("native:compact", "h1", 1, { mode: "smolscan" });
		expect(command).toHaveBeenCalledWith("/compact smolscan", expect.any(Function));
	});

	it("disables all trim and compact buttons in readOnly mode", async () => {
		const invoke = vi.fn(async () => ({ ok: true, breakdown: { system: 10_000, messages: 20_000 } }));
		Object.defineProperty(window, "vomp", { configurable: true, value: { platform: "darwin", invoke, on: () => () => {} } });
		const session = { tabId: "t1", getSnapshot: () => ({} as SessionView), command: vi.fn() } as unknown as SessionController;

		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(ContextControls, {
							session,
							hostId: "h1",
							generation: 1,
							ompVersion: "19.4.11",
							contextTokens: 30_000,
							contextWindow: 200_000,
							readOnly: true,
							working: false,
						}),
					),
				),
			);
		});

		const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")];
		expect(buttons.length).toBe(5);
		expect(buttons.every(b => b.disabled)).toBe(true);
		expect(container.textContent).toContain("Read-only chat");
	});

	it("surfaces breakdown failures, 19.4.9 unavailable notice, and refreshes breakdown after native:compact", async () => {
		let callCount = 0;
		const invoke = vi.fn(async (channel: string) => {
			if (channel === "native:contextBreakdown") {
				callCount += 1;
				return callCount === 1
					? { ok: false, reason: "error", message: "boom" }
					: { ok: true, breakdown: { system: 8_000, messages: 12_000 } };
			}
			if (channel === "native:compact") return { ok: true };
			return null;
		});
		Object.defineProperty(window, "vomp", { configurable: true, value: { platform: "darwin", invoke, on: () => () => {} } });
		const session = {
			tabId: "t1",
			getSnapshot: () => ({ host: { hostId: "h1", generation: 1 } as HostState } as unknown as SessionView),
			command: vi.fn(),
		} as unknown as SessionController;

		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(ContextControls, {
							session,
							hostId: "h1",
							generation: 1,
							ompVersion: "19.4.9",
							contextTokens: 80_000,
							contextWindow: 200_000,
							readOnly: false,
							working: false,
						}),
					),
				),
			);
		});
		expect(container.textContent).toContain("omp 19.4.10 or newer");
		expect(container.querySelectorAll("button")).toHaveLength(0);

		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(ContextControls, {
							session,
							hostId: "h1",
							generation: 1,
							ompVersion: "19.4.11",
							contextTokens: 80_000,
							contextWindow: 200_000,
							readOnly: false,
							working: false,
						}),
					),
				),
			);
		});

		await vi.waitFor(() => {
			expect(container.textContent).toContain("Couldn't load the context breakdown.");
		});

		const spotlightBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(b => /spotlight/i.test(b.textContent ?? ""))!;
		await act(async () => { spotlightBtn.click(); });
		await vi.waitFor(() => {
			expect(container.textContent).toContain("System prompt");
			expect(container.textContent).toContain("Conversation");
		});
		expect(callCount).toBe(2);
	});

	it("renders a reserved-height placeholder while context breakdown is loading", async () => {
		let resolveBreakdown!: (value: unknown) => void;
		const invoke = vi.fn(
			(channel: string) =>
				channel === "native:contextBreakdown"
					? new Promise(resolve => {
						resolveBreakdown = resolve;
					})
					: Promise.resolve(null),
		);
		Object.defineProperty(window, "vomp", { configurable: true, value: { platform: "darwin", invoke, on: () => () => {} } });
		const session = { tabId: "t1", getSnapshot: () => ({ host: { hostId: "h1", generation: 1 } as HostState } as unknown as SessionView), command: vi.fn() } as unknown as SessionController;

		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(ContextControls, {
							session,
							hostId: "h1",
							generation: 1,
							ompVersion: "19.4.11",
							contextTokens: 40_000,
							contextWindow: 200_000,
							readOnly: false,
							working: false,
						}),
					),
				),
			);
		});

		const placeholder = container.querySelector("[data-breakdown-placeholder]");
		expect(placeholder).not.toBeNull();
		expect(placeholder?.className).toContain("min-h-[72px]");

		await act(async () => {
			resolveBreakdown({ ok: true, breakdown: { system: 10_000, messages: 30_000 } });
		});

		await vi.waitFor(() => {
			expect(container.querySelector("[data-breakdown-placeholder]")).toBeNull();
			expect(container.textContent).toContain("System prompt");
		});
	});

	it("shows Refresh context only on omp 19.7.0+, runs /refresh, invalidates slash cache, and disables while working", async () => {
		const invoke = vi.fn((channel: string) => {
			if (channel === "native:contextBreakdown") return Promise.resolve({ ok: true, breakdown: { system: 10_000, messages: 30_000 } });
			if (channel === "composer:slashCommands") return Promise.resolve({ commands: [], complete: true });
			return Promise.resolve(null);
		});
		Object.defineProperty(window, "vomp", { configurable: true, value: { platform: "darwin", invoke, on: () => () => {} } });
		const command = vi.fn().mockResolvedValue(undefined);
		const session = {
			tabId: "t1",
			projectPath: "/refresh-project",
			getSnapshot: () => ({ host: { hostId: "h1", generation: 1 } as HostState } as unknown as SessionView),
			command,
		} as unknown as SessionController;

		const renderFor = async (ompVersion: string, working: boolean) => {
			await act(async () => {
				root.render(
					createElement(MotionProvider, null,
						createElement(TooltipProvider, null,
							createElement(ContextControls, {
								session,
								hostId: "h1",
								generation: 1,
								ompVersion,
								contextTokens: 40_000,
								contextWindow: 200_000,
								readOnly: false,
								working,
							}),
						),
					),
				);
			});
		};

		await renderFor("19.6.1", false);
		expect(container.querySelector("[data-context-refresh]")).toBeNull();

		await renderFor("19.7.0", false);
		const section = container.querySelector("[data-context-refresh]");
		expect(section).not.toBeNull();
		const refreshButton = section?.querySelector("button");
		expect(refreshButton).not.toBeNull();
		expect(refreshButton?.disabled).toBe(false);

		const breakdownCallsBefore = invoke.mock.calls.filter(([channel]) => channel === "native:contextBreakdown").length;
		expect(isSlashCommandsFresh("/refresh-project")).toBe(false);
		await act(async () => {
			refreshButton?.click();
		});
		expect(command).toHaveBeenCalledWith("/refresh", expect.any(Function));
		await vi.waitFor(() => {
			const breakdownCallsAfter = invoke.mock.calls.filter(([channel]) => channel === "native:contextBreakdown").length;
			expect(breakdownCallsAfter).toBeGreaterThan(breakdownCallsBefore);
		});

		expect(isSlashCommandsFresh("/refresh-project")).toBe(true);

		await renderFor("19.7.0", true);
		expect(container.querySelector("[data-context-refresh] button")?.hasAttribute("disabled")).toBe(true);

		const reloadSession = {
			...session,
			projectPath: "/reload-project",
		} as unknown as SessionController;
		const renderVersion = async (ompVersion: string | null) => {
			await act(async () => {
				root.render(
					createElement(MotionProvider, null,
						createElement(TooltipProvider, null,
							createElement(ContextControls, {
								session: reloadSession,
								hostId: "h1",
								generation: 1,
								ompVersion,
								contextTokens: 40_000,
								contextWindow: 200_000,
								readOnly: false,
								working: false,
							}),
						),
					),
				);
			});
		};
		await renderVersion("19.7.1");
		const reloadButton = container.querySelector("[data-context-refresh] button") as HTMLButtonElement | null;
		expect(reloadButton?.disabled).toBe(false);
		expect(isSlashCommandsFresh("/reload-project")).toBe(false);
		command.mockClear();
		await act(async () => {
			reloadButton?.click();
		});
		expect(command).toHaveBeenCalledWith("/reload", expect.any(Function));
		expect(isSlashCommandsFresh("/reload-project")).toBe(true);
	});

	it("sends /reload when session ompVersion is null and useApp.omp.version is 19.7.1", async () => {
		const invoke = vi.fn(async () => null);
		Object.defineProperty(window, "vomp", { configurable: true, value: { platform: "darwin", invoke, on: () => () => {} } });
		useApp.setState({
			omp: {
				found: true,
				path: "/usr/local/bin/omp",
				version: "19.7.1",
				supported: true,
				minVersion: "19.0.0",
				problem: null,
				refused: false,
				installCommand: "npm i -g @oh-my-pi/pi-coding-agent",
			},
		});
		const command = vi.fn(async (_line: string, onApplied?: () => void) => {
			onApplied?.();
		});
		const fallbackSession = {
			tabId: "t1",
			projectPath: "/reload-app-version",
			getSnapshot: () => ({
				host: { hostId: "h1", generation: 1 } as HostState,
				guest: { state: { contextUsage: { tokens: 40_000, contextWindow: 200_000, percent: 20 } } },
			} as unknown as SessionView),
			command,
			send: vi.fn(),
		} as unknown as SessionController;
		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(ContextControls, {
							session: fallbackSession,
							hostId: "h1",
							generation: 1,
							ompVersion: null,
							contextTokens: 40_000,
							contextWindow: 200_000,
							readOnly: false,
							working: false,
						}),
					),
				),
			);
		});
		const reloadButton = container.querySelector("[data-context-refresh] button") as HTMLButtonElement | null;
		expect(reloadButton?.disabled).toBe(false);
		expect(isSlashCommandsFresh("/reload-app-version")).toBe(false);
		await act(async () => {
			reloadButton?.click();
		});
		expect(command).toHaveBeenCalledWith("/reload", expect.any(Function));
		expect(isSlashCommandsFresh("/reload-app-version")).toBe(true);
	});

	it("renders all 10 omp 19.9.0 categories and compaction metadata when reported", async () => {
		const invoke = vi.fn(async (channel: string) => {
			if (channel === "native:contextBreakdown") {
				return {
					ok: true,
					breakdown: {
						contextWindow: 200_000,
						usedTokens: 120_000,
						autoCompactBufferTokens: 30_000,
						freeTokens: 50_000,
						thresholdTokens: 170_000,
						categories: [
							{ id: "system-prompt", label: "System Prompt", tokens: 5_000 },
							{ id: "instruction-files", label: "Instruction Files", tokens: 3_000 },
							{ id: "skills", label: "Skills", tokens: 2_000 },
							{ id: "built-in-tools", label: "Built-in Tools", tokens: 10_000 },
							{ id: "custom-tools", label: "Custom Tools", tokens: 4_000 },
							{ id: "user-messages", label: "User / Developer Messages", tokens: 16_000 },
							{ id: "assistant-messages", label: "Assistant Messages", tokens: 25_000 },
							{ id: "assistant-thinking", label: "Assistant Thinking", tokens: 15_000 },
							{ id: "tool-calls", label: "Tool Calls", tokens: 10_000 },
							{ id: "tool-output", label: "Tool Output", tokens: 30_000 },
						],
					},
				};
			}
			return null;
		});
		Object.defineProperty(window, "vomp", { configurable: true, value: { platform: "darwin", invoke, on: () => () => {} } });
		const session = { tabId: "t1", getSnapshot: () => ({ host: { hostId: "h1", generation: 1 } as HostState } as unknown as SessionView), command: vi.fn() } as unknown as SessionController;

		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(ContextControls, {
							session,
							hostId: "h1",
							generation: 1,
							ompVersion: "19.9.0",
							contextTokens: 120_000,
							contextWindow: 200_000,
							readOnly: false,
							working: false,
						}),
					),
				),
			);
		});

		await vi.waitFor(() => {
			expect(container.textContent).toContain("Instruction files");
			expect(container.textContent).toContain("Built-in tools");
			expect(container.textContent).toContain("Custom tools");
			expect(container.textContent).toContain("User and developer messages");
			expect(container.textContent).toContain("Assistant messages");
			expect(container.textContent).toContain("Tool calls");
			expect(container.textContent).toContain("Tool output");
		});
		const meta = container.querySelector("[data-breakdown-meta]");
		expect(meta).not.toBeNull();
		expect(meta?.textContent).toContain("Free");
		expect(meta?.textContent).toContain("50k");
		expect(meta?.textContent).toContain("Auto-compact buffer");
		expect(meta?.textContent).toContain("30k");
		expect(meta?.textContent).toContain("Compact at");
		expect(meta?.textContent).toContain("170k");
	});
});
