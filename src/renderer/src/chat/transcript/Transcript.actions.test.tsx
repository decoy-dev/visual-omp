// @vitest-environment happy-dom
import type { AssistantMessage, SessionEntry } from "@oh-my-pi/pi-wire";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as MotionModule from "../../ui/motion";
import type * as PaceModule from "./pace";
import type { SessionController, SessionView } from "../../state/session";
import { MotionProvider, TooltipProvider } from "../../ui";
import { Transcript, TranscriptBody } from "./Transcript";
import "../../i18n";

const mocks = vi.hoisted(() => {
	const invoke = vi.fn(async (_channel: string) => null as unknown);
	Object.assign(window, { vomp: { platform: "darwin", on: () => () => {}, invoke } });
	const cancel = window.Animation.prototype.cancel;
	window.Animation.prototype.cancel = function (this: Animation) {
		this.finished.catch(() => {});
		cancel.call(this);
	};
	return {
		invoke,
		reportFailure: vi.fn(),
	};
});

vi.mock("../../features/session-tools/drive", () => ({
	reportFailure: mocks.reportFailure,
}));
vi.mock("../../features/projects/folders/homeDir", () => ({ useHomeDir: () => null }));
vi.mock("./pace", async importOriginal => ({ ...(await importOriginal<typeof PaceModule>()), usePlayout: () => null }));
vi.mock("./FileLinks", async () => {
	const { createElement: h } = await import("react");
	return { useFileRefs: () => null, LinkedMarkdown: ({ text }: { text: string }) => h("span", null, text) };
});
vi.mock("../../ui/motion", async importOriginal => {
	const actual = await importOriginal<typeof MotionModule>();
	const { createElement: h } = await import("react");
	return {
		...actual,
		Rise: ({ children, className, ...props }: Omit<MotionModule.RiseProps, "children"> & { children?: React.ReactNode; "data-row"?: boolean; "data-entry-id"?: string }) =>
			h("div", { className, "data-row": props["data-row"], "data-entry-id": props["data-entry-id"] }, children),
	};
});

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } };
const scope = { projectPath: "/fixture", tabId: "actions" };

function makeEntries(): readonly SessionEntry[] {
	const richText = [
		"Summary with [docs](https://example.com/guide).",
		"```ts",
		"export const ok = true;",
		"```",
		"```bash",
		"npm run test",
		"```",
	].join("\n");
	const richMsg: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: richText }],
		model: "claude-sonnet-4-6",
		usage,
		stopReason: "stop",
		timestamp: 2000,
	};
	const erroredMsg: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "Partial work before failure." }],
		model: "claude-sonnet-4-6",
		usage,
		stopReason: "error",
		errorMessage: "Connection reset",
		timestamp: 4000,
	};
	const abortedMsg: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "Interrupted work." }],
		model: "claude-sonnet-4-6",
		usage,
		stopReason: "aborted",
		timestamp: 6000,
	};
	return [
		{ type: "message", id: "u-1", parentId: null, timestamp: new Date(1000).toISOString(), message: { role: "user", content: "Help me", timestamp: 1000 } },
		{ type: "message", id: "a-1", parentId: "u-1", timestamp: new Date(2000).toISOString(), message: richMsg },
		{ type: "message", id: "u-2", parentId: "a-1", timestamp: new Date(3000).toISOString(), message: { role: "user", content: "Run check", timestamp: 3000 } },
		{ type: "message", id: "a-2", parentId: "u-2", timestamp: new Date(4000).toISOString(), message: erroredMsg },
		{ type: "message", id: "u-3", parentId: "a-2", timestamp: new Date(5000).toISOString(), message: { role: "user", content: "Try again", timestamp: 5000 } },
		{ type: "message", id: "a-3", parentId: "u-3", timestamp: new Date(6000).toISOString(), message: abortedMsg },
	];
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	document.documentElement.dataset.motion = "reduced";
	mocks.reportFailure.mockClear();
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	delete document.documentElement.dataset.motion;
});

function openDropdownTrigger(button: HTMLButtonElement): void {
	button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
	button.click();
}

describe("assistant turn actions and inline retry (A-32)", () => {
	it("renders Copy submenu, Rewind, Fork, and inline Retry on error and aborted turns", async () => {
		const previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
		try {
			const onCommand = vi.fn();
			const onRetry = vi.fn();
			const entries = makeEntries();
			await act(async () =>
				root.render(
					createElement(
						MotionProvider,
						null,
						createElement(
							TooltipProvider,
							null,
							createElement(TranscriptBody, {
								scope,
								entries,
								mode: "normal",
								ready: true,
								identity: "actions-test",
								onCommand,
								onRetry,
							}),
						),
					),
				),
			);

			const row = container.querySelector('[data-entry-id="a-1"]')!;
			const rewindBtn = row.querySelector<HTMLButtonElement>('button[aria-label="Rewind to here"]');
			const forkBtn = row.querySelector<HTMLButtonElement>('button[aria-label="Fork from here"]');
			expect(rewindBtn).not.toBeNull();
			expect(forkBtn).not.toBeNull();

			await act(async () => { rewindBtn!.click(); });
			await act(async () => { forkBtn!.click(); });
			expect(onCommand).toHaveBeenNthCalledWith(1, "chat.rewindTo", "a-1");
			expect(onCommand).toHaveBeenNthCalledWith(2, "chat.forkFrom", "a-1");

			const copyTrigger = [...row.querySelectorAll("button")].find(b => b.textContent?.trim() === "Copy")!;
			expect(copyTrigger).toBeDefined();

			const pickMenuItem = async (label: string) => {
				await act(async () => { openDropdownTrigger(copyTrigger); });
				const items = [...document.body.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];
				const item = items.find(el => el.textContent?.includes(label));
				expect(item).toBeDefined();
				await act(async () => { item!.click(); });
			};

			await pickMenuItem("Copy code");
			await pickMenuItem("Copy command");
			await pickMenuItem("Copy link");
			await pickMenuItem("Copy message");

			expect(writeText).toHaveBeenNthCalledWith(1, "export const ok = true;");
			expect(writeText).toHaveBeenNthCalledWith(2, "npm run test");
			expect(writeText).toHaveBeenNthCalledWith(3, "https://example.com/guide");
			expect(writeText.mock.calls[3]?.[0]).toContain("Summary with [docs](https://example.com/guide).");

			// Prose-only aborted row disables missing Copy targets while preserving Copy message.
			const abortedRow = container.querySelector('[data-entry-id="a-3"]')!;
			const abortedCopyTrigger = [...abortedRow.querySelectorAll("button")].find(b => b.textContent?.trim() === "Copy")!;
			await act(async () => { openDropdownTrigger(abortedCopyTrigger); });
			const abortedItems = [...document.body.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];
			const stateByLabel = Object.fromEntries(abortedItems.map(el => [el.textContent?.trim(), el.hasAttribute("data-disabled")]));
			expect(stateByLabel).toEqual({
				"Copy message": false,
				"Copy code": true,
				"Copy command": true,
				"Copy link": true,
			});

			// Inline Retry appears on both error (a-2) and aborted (a-3) banners.
			const retryButtons = [...container.querySelectorAll<HTMLButtonElement>("button")].filter(b => b.textContent?.trim() === "Retry");
			expect(retryButtons).toHaveLength(2);
			await act(async () => { retryButtons[0]!.click(); });
			await act(async () => { retryButtons[1]!.click(); });
			expect(onRetry).toHaveBeenCalledTimes(2);
		} finally {
			if (previousClipboard) Object.defineProperty(navigator, "clipboard", previousClipboard);
			else Reflect.deleteProperty(navigator, "clipboard");
		}
	});

	it("hides mutating actions in readOnly mode", async () => {
		const entries = makeEntries();
		await act(async () =>
			root.render(
				createElement(
					MotionProvider,
					null,
					createElement(
						TooltipProvider,
						null,
						createElement(TranscriptBody, {
							scope,
							entries,
							mode: "normal",
							ready: true,
							identity: "readonly-test",
							readOnly: true,
							onCommand: vi.fn(),
							onRetry: vi.fn(),
						}),
					),
				),
			),
		);
		expect(container.querySelector('button[aria-label="Rewind to here"]')).toBeNull();
		expect(container.querySelector('button[aria-label="Fork from here"]')).toBeNull();
		const retryButtons = [...container.querySelectorAll<HTMLButtonElement>("button")].filter(b => b.textContent?.trim() === "Retry");
		expect(retryButtons).toHaveLength(0);
		const copyButtons = [...container.querySelectorAll<HTMLButtonElement>("button")].filter(b => b.textContent?.trim() === "Copy");
		expect(copyButtons.length).toBeGreaterThan(0);
	});

	it("dispatches /retry via session.command when Transcript Retry button is clicked", async () => {
		const entries = makeEntries();
		const emptyNotices: readonly never[] = [];
		const currentView = {
			mode: "history",
			host: null,
			guest: null,
			history: { header: null, entries: [...entries], title: null, all: [] },
			queue: [],
			sendingNow: [],
			inputHistory: [],
			working: false,
			workingSince: null,
			readOnly: false,
			follow: null,
			ownerUnverified: false,
			displayLeaf: null,
			carryover: null,
			strandedImages: false,
			error: null,
		} satisfies SessionView;
		const noteSent = vi.fn();
		const command = vi.fn(async () => {});
		const session = {
			tabId: "transcript-retry",
			projectPath: "/fixture",
			sessionFile: null,
			subscribe: () => () => {},
			getSnapshot: () => currentView,
			guestClient: () => null,
			onEvent: () => () => {},
			noteSent,
			command,
			tspNotices: { subscribe: () => () => {}, getSnapshot: () => emptyNotices },
		} as unknown as SessionController;

		await act(async () =>
			root.render(
				createElement(
					MotionProvider,
					null,
					createElement(TooltipProvider, null, createElement(Transcript, { session, view: currentView, mode: "normal" })),
				),
			),
		);
		const retryButtons = [...container.querySelectorAll<HTMLButtonElement>("button")].filter(b => b.textContent?.trim() === "Retry");
		expect(retryButtons).toHaveLength(2);
		await act(async () => { retryButtons[0]!.click(); });
		expect(noteSent).toHaveBeenCalledTimes(1);
		expect(command).toHaveBeenCalledTimes(1);
		expect(command).toHaveBeenCalledWith("/retry");
	});

	it("disables inline Retry buttons while working and ignores clicks", async () => {
		const entries = makeEntries();
		const emptyNotices: readonly never[] = [];
		const currentView = {
			mode: "history",
			host: null,
			guest: null,
			history: { header: null, entries: [...entries], title: null, all: [] },
			queue: [],
			sendingNow: [],
			inputHistory: [],
			working: true,
			workingSince: null,
			readOnly: false,
			follow: null,
			ownerUnverified: false,
			displayLeaf: null,
			carryover: null,
			strandedImages: false,
			error: null,
		} satisfies SessionView;
		const noteSent = vi.fn();
		const command = vi.fn(async () => {});
		const session = {
			tabId: "transcript-retry-busy",
			projectPath: "/fixture",
			sessionFile: null,
			subscribe: () => () => {},
			getSnapshot: () => currentView,
			guestClient: () => null,
			onEvent: () => () => {},
			noteSent,
			command,
			tspNotices: { subscribe: () => () => {}, getSnapshot: () => emptyNotices },
		} as unknown as SessionController;

		await act(async () =>
			root.render(
				createElement(
					MotionProvider,
					null,
					createElement(TooltipProvider, null, createElement(Transcript, { session, view: currentView, mode: "normal" })),
				),
			),
		);
		const retryButtons = [...container.querySelectorAll<HTMLButtonElement>("button")].filter(b => b.textContent?.trim() === "Retry");
		expect(retryButtons).toHaveLength(2);
		expect(retryButtons.every(b => b.disabled)).toBe(true);
		await act(async () => { retryButtons[0]!.click(); });
		await act(async () => { await Promise.resolve(); });
		expect(noteSent).not.toHaveBeenCalled();
		expect(command).not.toHaveBeenCalled();
	});

	it("renders inline Continue on interrupted assistant tail outside menu and triggers session.continueTurn", async () => {
		const entries = makeEntries();
		const continueTurn = vi.fn(async () => {});
		const emptyNotices: readonly never[] = [];
		const currentView = {
			mode: "live",
			host: {
				hostId: "host-continue",
				generation: 1,
				phase: "live",
				transport: "tsp",
				tspAvailability: { available: true, reason: null },
				tspComposer: { queued: [], blockedBy: null },
			},
			guest: {
				phase: "live",
				readOnly: false,
				entries: [...entries],
				activeTools: new Map(),
				uiRequest: null,
				pendingUiRequests: [],
			},
			history: null,
			queue: [],
			sendingNow: [],
			inputHistory: [],
			working: false,
			workingSince: null,
			readOnly: false,
			follow: null,
			ownerUnverified: false,
			displayLeaf: null,
			carryover: null,
			strandedImages: false,
			error: null,
		} as unknown as SessionView;
		const session = {
			tabId: "transcript-continue",
			projectPath: "/fixture",
			sessionFile: null,
			canContinue: true,
			continueTurn,
			subscribe: () => () => {},
			getSnapshot: () => currentView,
			guestClient: () => null,
			onEvent: () => () => {},
			tspNotices: { subscribe: () => () => {}, getSnapshot: () => emptyNotices },
		} as unknown as SessionController;
		mocks.invoke.mockImplementation(async (channel: string) =>
			channel === "native:snapshot"
				? { modes: null, theme: null, ompVersion: "19.4.11", asyncJobsGeneration: 1 }
				: null,
		);
		try {
			await act(async () => {
				root.render(
					createElement(
						MotionProvider,
						null,
						createElement(TooltipProvider, null, createElement(Transcript, { session, view: currentView, mode: "normal" })),
					),
				);
			});
			await vi.waitFor(() => {
				const btn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === "Continue");
				expect(btn).toBeDefined();
			});
			const continueBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === "Continue")!;
			expect(continueBtn.disabled).toBe(false);
			await act(async () => { continueBtn.click(); });
			expect(continueTurn).toHaveBeenCalledOnce();
		} finally {
			mocks.invoke.mockImplementation(async (_channel: string) => null);
		}
	});

	it("shows Retry when limit resets only on writable rate-limit errors and dispatches /schedule reset", async () => {
		const rateLimitEntry: SessionEntry = {
			type: "message",
			id: "a-rl",
			parentId: "u-1",
			timestamp: new Date(2000).toISOString(),
			message: {
				role: "assistant",
				content: [{ type: "text", text: "" }],
				model: "claude-sonnet-4-6",
				usage,
				stopReason: "error",
				errorMessage: "Rate limit exceeded (429). Usage limit resets in 12m.",
				timestamp: 2000,
			},
		};
		const networkErrEntry: SessionEntry = {
			type: "message",
			id: "a-net",
			parentId: "u-1",
			timestamp: new Date(2000).toISOString(),
			message: {
				role: "assistant",
				content: [{ type: "text", text: "" }],
				model: "claude-sonnet-4-6",
				usage,
				stopReason: "error",
				errorMessage: "Network timeout",
				timestamp: 2000,
			},
		};
		const userEntry: SessionEntry = {
			type: "message",
			id: "u-1",
			parentId: null,
			timestamp: new Date(1000).toISOString(),
			message: { role: "user", content: "Run check", timestamp: 1000 },
		};
		const emptyNotices: readonly never[] = [];
		const makeView = (entries: SessionEntry[], readOnly: boolean): SessionView => ({
			mode: "history",
			host: null,
			guest: null,
			history: { header: null, entries, title: null, all: [] },
			queue: [],
			sendingNow: [],
			inputHistory: [],
			working: false,
			workingSince: null,
			readOnly,
			follow: null,
			ownerUnverified: false,
			displayLeaf: null,
			carryover: null,
			strandedImages: false,
			error: null,
		} satisfies SessionView);

		const command = vi.fn(async () => {});
		const noteSent = vi.fn();
		let currentView = makeView([userEntry, rateLimitEntry], false);
		const session = {
			tabId: "rate-limit-test",
			projectPath: "/fixture",
			sessionFile: null,
			subscribe: () => () => {},
			getSnapshot: () => currentView,
			guestClient: () => null,
			onEvent: () => () => {},
			noteSent,
			command,
			tspNotices: { subscribe: () => () => {}, getSnapshot: () => emptyNotices },
		} as unknown as SessionController;

		await act(async () =>
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null, createElement(Transcript, { session, view: currentView, mode: "normal" })),
				),
			),
		);
		const resetBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === "Retry when limit resets");
		expect(resetBtn).toBeDefined();
		await act(async () => { resetBtn!.click(); });
		expect(noteSent).toHaveBeenCalledTimes(1);
		expect(command).toHaveBeenCalledWith("/schedule reset");

		currentView = makeView([userEntry, networkErrEntry], false);
		await act(async () =>
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null, createElement(Transcript, { session, view: currentView, mode: "normal" })),
				),
			),
		);
		expect([...container.querySelectorAll<HTMLButtonElement>("button")].some(b => b.textContent?.trim() === "Retry when limit resets")).toBe(false);
		expect([...container.querySelectorAll<HTMLButtonElement>("button")].some(b => b.textContent?.trim() === "Retry")).toBe(true);

		const retryInEntry: SessionEntry = {
			type: "message",
			id: "a-retry-in",
			parentId: "u-1",
			timestamp: new Date(2000).toISOString(),
			message: {
				role: "assistant",
				content: [{ type: "text", text: "" }],
				model: "claude-sonnet-4-6",
				usage,
				stopReason: "error",
				errorMessage: "Network timeout, try again in 5 seconds",
				timestamp: 2000,
			},
		};
		currentView = makeView([userEntry, retryInEntry], false);
		await act(async () =>
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null, createElement(Transcript, { session, view: currentView, mode: "normal" })),
				),
			),
		);
		expect([...container.querySelectorAll<HTMLButtonElement>("button")].some(b => b.textContent?.trim() === "Retry when limit resets")).toBe(false);
		expect([...container.querySelectorAll<HTMLButtonElement>("button")].some(b => b.textContent?.trim() === "Retry")).toBe(true);

		currentView = makeView([userEntry, rateLimitEntry], true);
		await act(async () =>
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null, createElement(Transcript, { session, view: currentView, mode: "normal" })),
				),
			),
		);
		expect([...container.querySelectorAll<HTMLButtonElement>("button")].some(b => b.textContent?.trim() === "Retry when limit resets")).toBe(false);
		expect([...container.querySelectorAll<HTMLButtonElement>("button")].some(b => b.textContent?.trim() === "Retry")).toBe(false);
	});

	it("shows clear tooltips for Continue and Retry on stopped/error banners and shows loading on Retry click", async () => {
		const entries = makeEntries();
		const emptyNotices: readonly never[] = [];
		const currentView = {
			mode: "history",
			host: null,
			guest: null,
			history: { header: null, entries: [...entries], title: null, all: [] },
			queue: [],
			sendingNow: [],
			inputHistory: [],
			working: false,
			workingSince: null,
			readOnly: false,
			follow: null,
			ownerUnverified: false,
			displayLeaf: null,
			carryover: null,
			strandedImages: false,
			error: null,
		} satisfies SessionView;
		let resolveCommand!: () => void;
		const command = vi.fn(() => new Promise<void>(resolve => { resolveCommand = resolve; }));
		const session = {
			tabId: "transcript-retry-loading",
			projectPath: "/fixture",
			sessionFile: null,
			subscribe: () => () => {},
			getSnapshot: () => currentView,
			guestClient: () => null,
			onEvent: () => () => {},
			noteSent: vi.fn(),
			command,
			tspNotices: { subscribe: () => () => {}, getSnapshot: () => emptyNotices },
		} as unknown as SessionController;

		await act(async () =>
			root.render(
				createElement(
					MotionProvider,
					null,
					createElement(TooltipProvider, null, createElement(Transcript, { session, view: currentView, mode: "normal" })),
				),
			),
		);

		const retryButtons = [...container.querySelectorAll<HTMLButtonElement>("button")].filter(b => b.textContent?.trim() === "Retry");
		expect(retryButtons).toHaveLength(2);
		expect(retryButtons[0]?.title).toBe("Re-run the failed turn.");
		expect(retryButtons[1]?.title).toBe("Re-run this step from before it stopped.");

		await act(async () => { retryButtons[1]!.click(); });
		expect(command).toHaveBeenCalledWith("/retry");
		expect(retryButtons[1]!.disabled).toBe(true);
		expect(retryButtons[1]!.getAttribute("aria-busy")).toBe("true");

		await act(async () => { resolveCommand(); await Promise.resolve(); });
	});

	it("renders actions inline on consecutive tool rows (verbose and folded normal), thinking rows, skips empty read-only tools, and keeps prose actions below", async () => {
		const emptyNotices: readonly never[] = [];
		const makeToolResult = (id: string, parentId: string, toolCallId: string, toolName: string, ts: number): SessionEntry => ({
			type: "message",
			id,
			parentId,
			timestamp: new Date(ts).toISOString(),
			message: {
				role: "toolResult",
				toolCallId,
				toolName,
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: ts,
			},
		});
		const makeController = (getView: () => SessionView): SessionController =>
			({
				tabId: "transcript-inline-actions",
				projectPath: "/fixture",
				sessionFile: null,
				subscribe: () => () => {},
				getSnapshot: getView,
				guestClient: () => null,
				onEvent: () => () => {},
				noteSent: vi.fn(),
				command: vi.fn(async () => {}),
				tspNotices: { subscribe: () => () => {}, getSnapshot: () => emptyNotices },
			}) as unknown as SessionController;
		const makeView = (entries: SessionEntry[], readOnly = false): SessionView => ({
			mode: "history",
			host: null,
			guest: null,
			history: { header: null, entries, title: null, all: [] },
			queue: [],
			sendingNow: [],
			inputHistory: [],
			working: false,
			workingSince: null,
			readOnly,
			follow: null,
			ownerUnverified: false,
			displayLeaf: null,
			carryover: null,
			strandedImages: false,
			error: null,
		});
		const renderTranscript = async (view: SessionView, mode: "normal" | "verbose") => {
			const session = makeController(() => view);
			await act(async () =>
				root.render(
					createElement(
						MotionProvider,
						null,
						createElement(TooltipProvider, null, createElement(Transcript, { session, view, mode })),
					),
				),
			);
		};

		// 1. Consecutive tool-only rows: verbose shows each card; normal folds consecutive explore tools into a ToolGroup.
		const toolEntries: SessionEntry[] = [
			{ type: "message", id: "u-tools", parentId: null, timestamp: new Date(1000).toISOString(), message: { role: "user", content: "Inspect codebase", timestamp: 1000 } },
			{
				type: "message",
				id: "a-bash-read",
				parentId: "u-tools",
				timestamp: new Date(2000).toISOString(),
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "tc-bash", name: "bash", arguments: { command: "ls -la" } },
						{ type: "toolCall", id: "tc-read-1", name: "read", arguments: { path: "src/a.ts" } },
						{ type: "text", text: "   " },
					],
					model: "claude-sonnet-4-6",
					usage,
					stopReason: "toolUse",
					timestamp: 2000,
				},
			},
			makeToolResult("tr-bash", "a-bash-read", "tc-bash", "bash", 2100),
			makeToolResult("tr-read-1", "tr-bash", "tc-read-1", "read", 2200),
			{
				type: "message",
				id: "a-explore-pair",
				parentId: "tr-read-1",
				timestamp: new Date(3000).toISOString(),
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "tc-read-2", name: "read", arguments: { path: "src/b.ts" } },
						{ type: "toolCall", id: "tc-grep-1", name: "grep", arguments: { pattern: "foo" } },
					],
					model: "claude-sonnet-4-6",
					usage,
					stopReason: "toolUse",
					timestamp: 3000,
				},
			},
			makeToolResult("tr-read-2", "a-explore-pair", "tc-read-2", "read", 3100),
			makeToolResult("tr-grep-1", "tr-read-2", "tc-grep-1", "grep", 3200),
		];

		await renderTranscript(makeView(toolEntries), "verbose");
		expect(container.querySelectorAll('[data-assistant-actions="bottom"]')).toHaveLength(0);
		const verboseInline = [...container.querySelectorAll<HTMLElement>('[data-assistant-actions="inline"]')];
		expect(verboseInline).toHaveLength(2);
		for (const bar of verboseInline) {
			const actionRow = bar.closest(".group\\/action-row");
			expect(actionRow).not.toBeNull();
			const toggle = actionRow!.querySelector<HTMLButtonElement>("button[aria-expanded]");
			expect(toggle).not.toBeNull();
			expect(toggle!.contains(bar)).toBe(false);
		}

		await renderTranscript(makeView(toolEntries), "normal");
		expect(container.querySelectorAll('[data-assistant-actions="bottom"]')).toHaveLength(0);
		const normalInline = [...container.querySelectorAll<HTMLElement>('[data-assistant-actions="inline"]')];
		expect(normalInline).toHaveLength(1);
		const normalRow = normalInline[0]!.closest(".group\\/action-row");
		expect(normalRow).not.toBeNull();
		const normalToggle = normalRow!.querySelector<HTMLButtonElement>("button[aria-expanded]");
		expect(normalToggle).not.toBeNull();
		expect(normalToggle!.textContent).toContain("4");
		expect(normalToggle!.contains(normalInline[0]!)).toBe(false);

		// 2. Thinking-only row puts actions inline beside the thinking toggle button.
		const thinkingEntries: SessionEntry[] = [
			{ type: "message", id: "u-think", parentId: null, timestamp: new Date(1000).toISOString(), message: { role: "user", content: "Plan first", timestamp: 1000 } },
			{
				type: "message",
				id: "a-think",
				parentId: "u-think",
				timestamp: new Date(2000).toISOString(),
				message: {
					role: "assistant",
					content: [{ type: "thinking", thinking: "Inspect router setup first." }],
					model: "claude-sonnet-4-6",
					usage,
					stopReason: "stop",
					timestamp: 2000,
				},
			},
		];
		await renderTranscript(makeView(thinkingEntries), "normal");
		expect(container.querySelectorAll('[data-assistant-actions="bottom"]')).toHaveLength(0);
		const thinkInline = container.querySelectorAll<HTMLElement>('[data-assistant-actions="inline"]');
		expect(thinkInline).toHaveLength(1);
		const thinkToggle = thinkInline[0]!.closest(".group\\/action-row")?.querySelector("button[aria-expanded]");
		expect(thinkToggle).not.toBeNull();
		expect(thinkToggle!.contains(thinkInline[0]!)).toBe(false);

		// 3. Read-only tool-only row without copy targets renders no action bars and keeps its time visible.
		const readOnlyEntries: SessionEntry[] = [
			{ type: "message", id: "u-ro", parentId: null, timestamp: new Date(1000).toISOString(), message: { role: "user", content: "Read README", timestamp: 1000 } },
			{
				type: "message",
				id: "a-ro",
				parentId: "u-ro",
				timestamp: new Date(2000).toISOString(),
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "tc-ro", name: "read", arguments: { path: "README.md" } }],
					model: "claude-sonnet-4-6",
					usage,
					stopReason: "toolUse",
					timestamp: 2000,
				},
			},
			makeToolResult("tr-ro", "a-ro", "tc-ro", "read", 2100),
		];
		await renderTranscript(makeView(readOnlyEntries, true), "normal");
		expect(container.querySelectorAll("[data-assistant-actions]")).toHaveLength(0);

		// 4. Prose-ending turn keeps actions in the bottom action row rather than inline on an earlier tool card.
		const proseEntries: SessionEntry[] = [
			{ type: "message", id: "u-prose", parentId: null, timestamp: new Date(1000).toISOString(), message: { role: "user", content: "Summarize", timestamp: 1000 } },
			{
				type: "message",
				id: "a-prose",
				parentId: "u-prose",
				timestamp: new Date(2000).toISOString(),
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "tc-pre", name: "read", arguments: { path: "README.md" } },
						{ type: "text", text: "Everything is verified." },
					],
					model: "claude-sonnet-4-6",
					usage,
					stopReason: "stop",
					timestamp: 2000,
				},
			},
			makeToolResult("tr-pre", "a-prose", "tc-pre", "read", 2100),
		];
		await renderTranscript(makeView(proseEntries), "normal");
		expect(container.querySelectorAll('[data-assistant-actions="inline"]')).toHaveLength(0);
		expect(container.querySelectorAll('[data-assistant-actions="bottom"]')).toHaveLength(1);
	});
});
