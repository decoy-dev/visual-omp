// @vitest-environment happy-dom
import { act, createElement, Profiler } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComposerAssist, ComposerAssistRequest, ComposerKeyword, SlashCommandInfo } from "@shared/contracts/composer";
import type { HostState } from "@shared/ipc";
import type { SessionController, SessionView } from "../../state/session";
import { TooltipProvider } from "../../ui/Tooltip";
import { Composer } from "./Composer";
import { flushComposerDrafts, useComposerDrafts } from "./drafts";
import { fuzzyFiles } from "./fuzzy";
import "../../i18n";

const env = vi.hoisted(() => ({
	ghostSuffix: "",
	assistKeywords: [] as ComposerKeyword[],
	assistItems: null as Array<{ value: string; description: string }> | null,
	routeSlash: vi.fn(async () => false),
	sendSlashCommand: vi.fn(async () => {}),
	projectFiles: [
		"src/renderer/src/ui/motion.tsx",
		"src/renderer/src/chat/composer/Composer.tsx",
		"src/renderer/src/chat/composer/drafts.ts",
		"README.md",
	],
}));

const slashCatalog: SlashCommandInfo[] = [
	{ name: "help", aliases: [], description: "Show help", hint: null, subcommands: [], source: "builtin" },
	{ name: "hello", aliases: [], description: "Say hello", hint: null, subcommands: [], source: "builtin" },
	{
		name: "compact",
		aliases: [],
		description: "Compact context",
		hint: "[full|fast|shake] [focus]",
		subcommands: [
			{ name: "full", description: "Full compact", usage: "[focus]" },
			{ name: "fast", description: "Fast compact", usage: "[focus]" },
			{ name: "shake", description: "Shake context", usage: null },
		],
		source: "builtin",
	},
	{ name: "copy", aliases: [], description: "Copy last reply", hint: null, subcommands: [], source: "builtin" },
];

vi.hoisted(() => {
	Object.assign(window, { vomp: { platform: "linux", invoke: async () => [], on: () => () => {} } });
	Reflect.deleteProperty(Element.prototype, "animate");
});
vi.mock("../transcript/formPresentation", () => ({ usePresentedForm: () => null }));
vi.mock("../../state/app", () => ({
	useApp: (select: (state: { prefs: { voiceInput: boolean }; btwDrawers: Record<string, boolean> }) => unknown) =>
		select({ prefs: { voiceInput: false }, btwDrawers: {} }),
}));
vi.mock("../../features/session-tools/slash", () => ({
	routeSlash: (...args: unknown[]) => env.routeSlash(...(args as [])),
	slashCommands: async () => ({ commands: slashCatalog, complete: true }),
}));
vi.mock("../../features/session-tools/typed", () => ({
	sendSlashCommand: (...args: unknown[]) => env.sendSlashCommand(...(args as [])),
}));
vi.mock("../../registry/slots", () => ({ chatSlots: { use: () => [] } }));
vi.mock("../branch", () => ({ useBranchEntries: () => [] }));
vi.mock("./attach", () => ({ attachFiles: vi.fn(), attachPaths: vi.fn(), useThumbnail: () => null }));
vi.mock("./PromptLibrary", () => ({ PromptLibrary: () => null }));
vi.mock("./QueueTray", () => ({ QueueTray: () => null }));
vi.mock("./VoiceTool", () => ({ VoiceTool: () => null, useVoiceRequests: { getState: () => ({ requestStart: vi.fn() }) } }));
vi.mock("./predictions", () => ({
	useGhostText: () => ({ suffix: env.ghostSuffix, accept: vi.fn(async () => null) }),
	ghostSourceUnchanged: () => true,
}));
vi.mock("./tools", () => ({ QUICK_MODES: [] }));
vi.mock("./PredictionRecovery", () => ({ PredictionRecovery: () => null, acknowledgePrediction: vi.fn(), usePredictionCaptures: { getState: () => ({ merge: vi.fn() }) } }));

function makeSession(tabId: string): SessionController {
	const view: SessionView = {
		mode: "live",
		readOnly: false,
		working: false,
		workingSince: null,
		follow: null,
		ownerUnverified: false,
		guest: null,
		history: null,
		carryover: null,
		displayLeaf: null,
		inputHistory: [],
		queue: [],
		sendingNow: [],
		strandedImages: false,
		host: {
			hostId: "host",
			generation: 1,
			sessionId: "perf-session",
			transport: "tsp",
			tspAvailability: { available: true, reason: null },
		} as HostState,
		error: null,
	};
	return {
		tabId,
		projectPath: `/project/${tabId}`,
		subscribe: () => () => {},
		getSnapshot: () => view,
		send: vi.fn(),
		steer: vi.fn(),
		recordInput: vi.fn(),
		preserveFailedMessage: vi.fn(),
		btwLine: () => null,
	} as unknown as SessionController;
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string, caret = value.length): void {
	const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
	setValue?.call(textarea, value);
	textarea.setSelectionRange(caret, caret);
	textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

function moveCaret(textarea: HTMLTextAreaElement, caret: number): void {
	textarea.setSelectionRange(caret, caret);
	document.dispatchEvent(new Event("selectionchange"));
}

describe("Composer performance hot path (A-09)", () => {
	let root: Root;
	let element: HTMLDivElement;
	let fontsDescriptor: PropertyDescriptor | undefined;
	const createdTabs: string[] = [];

	beforeEach(() => {
		vi.useFakeTimers();
		Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
		env.ghostSuffix = "";
		env.assistKeywords = [];
		env.assistItems = null;
		env.routeSlash.mockReset().mockResolvedValue(false);
		env.sendSlashCommand.mockReset().mockResolvedValue(undefined);
		fontsDescriptor = Object.getOwnPropertyDescriptor(document, "fonts");
		Object.defineProperty(document, "fonts", { configurable: true, value: new EventTarget() });
		Object.assign(window, {
			vomp: {
				platform: "linux",
				on: () => () => {},
				invoke: vi.fn(async (channel: string, _host?: string, _gen?: number, request?: ComposerAssistRequest | string): Promise<unknown> => {
					if (channel === "fs:files") return env.projectFiles;
					if (channel === "composer:assist" && typeof request === "object") {
						const result: ComposerAssist = {
							items: request.complete ? env.assistItems : null,
							keywords: request.keywords ? env.assistKeywords : [],
						};
						return result;
					}
					return [];
				}),
			},
		});
		element = document.createElement("div");
		document.body.append(element);
		root = createRoot(element);
	});

	afterEach(async () => {
		await act(async () => root.unmount());
		for (const id of createdTabs) useComposerDrafts.getState().forget(id);
		createdTabs.length = 0;
		flushComposerDrafts();
		localStorage.clear();
		element.remove();
		if (fontsDescriptor) Object.defineProperty(document, "fonts", fontsDescriptor);
		else Reflect.deleteProperty(document, "fonts");
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	async function mountComposer(tabId: string, onRender?: () => void) {
		createdTabs.push(tabId);
		const session = makeSession(tabId);
		await act(async () => {
			root.render(
				createElement(
					TooltipProvider,
					null,
					createElement(
						Profiler,
						{ id: "Composer", onRender: () => { onRender?.(); } },
						createElement(Composer, { session }),
					),
				),
			);
			await Promise.resolve();
		});
		return { session, textarea: element.querySelector<HTMLTextAreaElement>("textarea")! };
	}

	it("commits once per keystroke across sequential input and select bursts with zero debounced storage writes", async () => {
		let commits = 0;
		const setItem = vi.spyOn(localStorage, "setItem");
		const { textarea } = await mountComposer("perf-commits", () => { commits++; });
		await act(async () => {
			textarea.focus();
		});
		commits = 0;

		const phrase = "hello world 123";
		for (let i = 1; i <= phrase.length; i++) {
			await act(async () => {
				setTextareaValue(textarea, phrase.slice(0, i));
				document.dispatchEvent(new Event("selectionchange"));
			});
		}
		expect(commits).toBe(phrase.length);
		expect(setItem).not.toHaveBeenCalled();

		// Opening and closing slash and @mention menus still leaves normal typing at 1 commit per keystroke.
		await act(async () => {
			setTextareaValue(textarea, "/co");
			document.dispatchEvent(new Event("selectionchange"));
		});
		await act(async () => {
			setTextareaValue(textarea, "plain ");
			document.dispatchEvent(new Event("selectionchange"));
		});
		await act(async () => {
			setTextareaValue(textarea, "plain @src");
			document.dispatchEvent(new Event("selectionchange"));
		});
		await act(async () => {
			setTextareaValue(textarea, "plain @src ");
			document.dispatchEvent(new Event("selectionchange"));
		});
		commits = 0;
		const followUp = "steady";
		for (let i = 1; i <= followUp.length; i++) {
			await act(async () => {
				setTextareaValue(textarea, `plain @src ${followUp.slice(0, i)}`);
				document.dispatchEvent(new Event("selectionchange"));
			});
		}
		expect(commits).toBe(followUp.length);
	});

	it("grows and shrinks via the draft-only sizer with zero height='0px' writes, zero scrollHeight reads, and ghost exclusion", async () => {
		const { textarea } = await mountComposer("perf-sizer");
		const sizer = element.querySelector<HTMLDivElement>("[data-composer-sizer]")!;
		expect(sizer).not.toBeNull();

		let scrollHeightReads = 0;
		Object.defineProperty(textarea, "scrollHeight", {
			configurable: true,
			get() {
				scrollHeightReads++;
				return 999;
			},
		});
		const heightWrites: string[] = [];
		const realStyle = textarea.style;
		const styleProxy = new Proxy(realStyle, {
			get(target, prop, receiver) {
				if (prop === "setProperty") {
					return (name: string, value: string | null, priority?: string) => {
						if (name === "height") heightWrites.push(String(value ?? ""));
						return target.setProperty(name, value, priority);
					};
				}
				const value = Reflect.get(target, prop, receiver);
				return typeof value === "function" ? value.bind(target) : value;
			},
			set(target, prop, value, receiver) {
				if (prop === "height") heightWrites.push(String(value));
				return Reflect.set(target, prop, value, receiver);
			},
		});
		Object.defineProperty(textarea, "style", {
			configurable: true,
			get() {
				return styleProxy;
			},
		});

		const lineHeight = 24;
		vi.spyOn(sizer, "getBoundingClientRect").mockImplementation(() => {
			const text = sizer.textContent ?? "";
			const lines = Math.max(1, text.split("\n").length);
			return { height: lines * lineHeight, width: 400, top: 0, left: 0, bottom: lines * lineHeight, right: 400, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
		});

		// Grow to 10 lines (capped at 200px) and shrink back to 2 lines and 1 line.
		await act(async () => { setTextareaValue(textarea, Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n")); });
		expect(textarea.style.height).toBe("200px");

		await act(async () => { setTextareaValue(textarea, "line 1\nline 2"); });
		expect(textarea.style.height).toBe("48px");

		await act(async () => { setTextareaValue(textarea, "single"); });
		expect(textarea.style.height).toBe("24px");

		// Ghost text appears in mirror only and never enters the sizer or changes composer height.
		env.ghostSuffix = "\npredicted line 2\npredicted line 3\npredicted line 4";
		await act(async () => { setTextareaValue(textarea, "single "); });
		expect(element.querySelector("[data-composer-ghost]")?.textContent).toBe(env.ghostSuffix);
		expect(sizer.textContent).not.toContain("predicted line 2");
		expect(textarea.style.height).toBe("24px");

		expect(scrollHeightReads).toBe(0);
		expect(heightWrites).toEqual(expect.arrayContaining(["200px", "48px", "24px"]));
		expect(heightWrites.filter(v => v === "0px" || v === "0")).toEqual([]);
	});

	it("reopens slash and model-tag menus after Escape on Backspace, identical retype, or external insert while keeping caret moves closed", async () => {
		env.assistItems = [{ value: "claude-sonnet", description: "Sonnet" }];
		const { textarea } = await mountComposer("perf-menus");
		await act(async () => {
			textarea.focus();
			setTextareaValue(textarea, "/hel");
			await Promise.resolve();
		});
		expect(element.querySelector('[role="listbox"]')?.textContent).toContain("/help");

		// Escape closes the slash menu; moving the caret keeps it closed.
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		expect(element.querySelector('[role="listbox"]')).toBeNull();
		await act(async () => {
			textarea.setSelectionRange(2, 2);
			textarea.dispatchEvent(new Event("select", { bubbles: true }));
		});
		expect(element.querySelector('[role="listbox"]')).toBeNull();

		// Backspace reopens, and retyping the identical text "/hel" keeps it open via monotonic draftRevisions.
		await act(async () => {
			setTextareaValue(textarea, "/he");
		});
		expect(element.querySelector('[role="listbox"]')).not.toBeNull();
		await act(async () => {
			setTextareaValue(textarea, "/hel");
		});
		expect(element.querySelector('[role="listbox"]')?.textContent).toContain("/help");

		// Escape then external insert reopens.
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		expect(element.querySelector('[role="listbox"]')).toBeNull();
		await act(async () => {
			useComposerDrafts.getState().setDraft("perf-menus", "/hello");
			textarea.setSelectionRange(6, 6);
			textarea.dispatchEvent(new Event("select", { bubbles: true }));
		});
		expect(element.querySelector('[role="listbox"]')?.textContent).toContain("/hello");

		// Model tag menu (^cl) follows the same Escape -> Backspace -> retype contract.
		await act(async () => {
			setTextareaValue(textarea, "^cl");
		});
		await act(async () => {
			vi.advanceTimersByTime(120);
			await Promise.resolve();
		});
		expect(element.querySelector('[role="listbox"]')?.textContent).toContain("^claude-sonnet");
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		expect(element.querySelector('[role="listbox"]')).toBeNull();
		await act(async () => {
			setTextareaValue(textarea, "^c");
			setTextareaValue(textarea, "^cl");
		});
		await act(async () => {
			vi.advanceTimersByTime(120);
			await Promise.resolve();
		});
		expect(element.querySelector('[role="listbox"]')?.textContent).toContain("^claude-sonnet");
	});

	it("short-circuits pointermove when keywords are empty, coalesces to one rAF frame when non-empty, and cancels on leave/scroll", async () => {
		const rafCallbacks = new Map<number, FrameRequestCallback>();
		let nextRaf = 1;
		const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation(cb => {
			const id = nextRaf++;
			rafCallbacks.set(id, cb);
			return id;
		});
		const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(id => {
			rafCallbacks.delete(id);
		});
		const rangeSpy = vi.spyOn(document, "createRange");

		const { textarea } = await mountComposer("perf-pointer");
		await act(async () => {
			textarea.focus();
			setTextareaValue(textarea, "plain typing without keywords");
		});
		rafSpy.mockClear();
		rangeSpy.mockClear();

		// Empty assist.keywords -> 0 rAF and 0 Range allocations.
		for (let i = 0; i < 5; i++) {
			textarea.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: i * 10, clientY: 10 }));
		}
		expect(rafSpy).not.toHaveBeenCalled();
		expect(rangeSpy).not.toHaveBeenCalled();

		// Populate assist.keywords -> multiple pointermove events coalesce to 1 rAF using latest coords.
		env.assistKeywords = [{ start: 0, end: 10, description: "Maximum thinking" }];
		await act(async () => {
			setTextareaValue(textarea, "ultrathink now");
			vi.advanceTimersByTime(120);
			await Promise.resolve();
		});
		rafSpy.mockClear();
		cancelSpy.mockClear();

		for (let i = 1; i <= 5; i++) {
			textarea.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: i * 12, clientY: 8 }));
		}
		expect(rafSpy).toHaveBeenCalledTimes(1);

		// Pointer leave (synthesized by React from pointerout) cancels pending rAF before it runs.
		textarea.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: document.body }));
		expect(cancelSpy).toHaveBeenCalledTimes(1);
		expect(rafCallbacks.size).toBe(0);

		// Scroll also cancels pending rAF.
		textarea.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 20, clientY: 8 }));
		expect(rafCallbacks.size).toBe(1);
		textarea.dispatchEvent(new Event("scroll", { bubbles: true }));
		expect(rafCallbacks.size).toBe(0);
	});

	it("keeps @mention responsive, closes immediately on Space/Escape, and picks the latest query match on Tab", async () => {
		const { textarea } = await mountComposer("perf-mention");
		await act(async () => {
			textarea.focus();
			setTextareaValue(textarea, "open @motion");
			await Promise.resolve();
		});
		expect(element.querySelector('[role="listbox"]')?.textContent).toContain("motion.tsx");

		// Space closes mention immediately.
		await act(async () => {
			setTextareaValue(textarea, "open @motion ");
		});
		expect(element.querySelector('[role="listbox"]')).toBeNull();

		// Reopen with @drafts and immediately press Tab to pick drafts.ts.
		await act(async () => {
			setTextareaValue(textarea, "check @drafts");
			await Promise.resolve();
		});
		expect(element.querySelector('[role="listbox"]')?.textContent).toContain("drafts.ts");
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
		});
		expect(useComposerDrafts.getState().drafts["perf-mention"]).toBe("check @src/renderer/src/chat/composer/drafts.ts ");
	});

	it("resets slash subcommand selection and sendsAsTyped across submits, Backspace+retype, and caret-away-and-back", async () => {
		const { session, textarea } = await mountComposer("perf-slash-reset");
		const selectedOption = () => element.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')?.textContent ?? "";

		// Message 1: type `/compact `, move to subcommand index 1 (`fast`), close with Escape, and send bare `/compact `.
		await act(async () => {
			textarea.focus();
			setTextareaValue(textarea, "/compact ");
			await Promise.resolve();
		});
		expect(selectedOption()).toContain("full");
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
		});
		expect(selectedOption()).toContain("fast");
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
			await Promise.resolve();
		});
		expect(env.sendSlashCommand).toHaveBeenCalledTimes(1);
		expect(env.sendSlashCommand).toHaveBeenLastCalledWith(session, "/compact", { now: false });
		expect(useComposerDrafts.getState().drafts["perf-slash-reset"]).toBe("");

		// Message 2: type `/compact ` again -> active index resets to 0 (`full`) and Enter sends bare `/compact` immediately (sendsAsTyped).
		await act(async () => {
			setTextareaValue(textarea, "/compact ");
			await Promise.resolve();
		});
		expect(selectedOption()).toContain("full");
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
			await Promise.resolve();
		});
		expect(env.sendSlashCommand).toHaveBeenCalledTimes(2);
		expect(env.sendSlashCommand).toHaveBeenLastCalledWith(session, "/compact", { now: false });
		expect(useComposerDrafts.getState().drafts["perf-slash-reset"]).toBe("");

		// Message 3: move to index 1 (`fast`), submit via pick + Enter, then message 4 `/compact ` still sends bare on Enter.
		await act(async () => {
			setTextareaValue(textarea, "/compact ");
			await Promise.resolve();
		});
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
		});
		expect(selectedOption()).toContain("fast");
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
			vi.runAllTimers();
		});
		expect(useComposerDrafts.getState().drafts["perf-slash-reset"]).toBe("/compact fast ");
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
			await Promise.resolve();
		});
		expect(env.sendSlashCommand).toHaveBeenCalledTimes(3);
		expect(env.sendSlashCommand).toHaveBeenLastCalledWith(session, "/compact fast", { now: false });

		await act(async () => {
			setTextareaValue(textarea, "/compact ");
			await Promise.resolve();
		});
		expect(selectedOption()).toContain("full");
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
			await Promise.resolve();
		});
		expect(env.sendSlashCommand).toHaveBeenCalledTimes(4);
		expect(env.sendSlashCommand).toHaveBeenLastCalledWith(session, "/compact", { now: false });

		// Backspace + retype on `/compact ` resets slashActive to 0 and slashMoved to false.
		await act(async () => {
			setTextareaValue(textarea, "/compact ");
			await Promise.resolve();
		});
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
		});
		expect(selectedOption()).toContain("fast");
		await act(async () => {
			setTextareaValue(textarea, "/compact");
			setTextareaValue(textarea, "/compact ");
		});
		expect(selectedOption()).toContain("full");
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
			await Promise.resolve();
		});
		expect(env.sendSlashCommand).toHaveBeenCalledTimes(5);
		expect(env.sendSlashCommand).toHaveBeenLastCalledWith(session, "/compact", { now: false });

		// Caret-away-and-back without editing text resets slashActive to 0 and slashMoved to false.
		await act(async () => {
			setTextareaValue(textarea, "/compact ");
			document.dispatchEvent(new Event("selectionchange"));
			await Promise.resolve();
		});
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
		});
		expect(selectedOption()).toContain("fast");
		await act(async () => {
			moveCaret(textarea, 0);
		});
		expect(element.querySelector('[role="listbox"]')).toBeNull();
		await act(async () => {
			moveCaret(textarea, 9);
		});
		expect(selectedOption()).toContain("full");
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
			await Promise.resolve();
		});
		expect(env.sendSlashCommand).toHaveBeenCalledTimes(6);
		expect(env.sendSlashCommand).toHaveBeenLastCalledWith(session, "/compact", { now: false });
	});

	it("resets slash name and @mention selections on Backspace+retype, caret-away, and preserves fast-typist ArrowDown+Tab", async () => {
		const { textarea } = await mountComposer("perf-b1-retype");
		const options = () => [...element.querySelectorAll<HTMLElement>('[role="option"]')];
		const activeIndex = () => options().findIndex(item => item.getAttribute("aria-selected") === "true");

		// Slash command name Backspace+retype resets active index to 0.
		await act(async () => {
			textarea.focus();
			setTextareaValue(textarea, "/co");
			await Promise.resolve();
		});
		expect(options().length).toBe(2);
		expect(activeIndex()).toBe(0);
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
		});
		expect(activeIndex()).toBe(1);
		await act(async () => {
			setTextareaValue(textarea, "/c");
			setTextareaValue(textarea, "/co");
		});
		expect(activeIndex()).toBe(0);

		// @mention Backspace+retype resets activeMatch to 0.
		await act(async () => {
			setTextareaValue(textarea, "@src");
			await Promise.resolve();
		});
		expect(options().length).toBeGreaterThanOrEqual(2);
		expect(activeIndex()).toBe(0);
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
		});
		expect(activeIndex()).toBe(1);
		await act(async () => {
			setTextareaValue(textarea, "@sr");
			setTextareaValue(textarea, "@src");
		});
		expect(activeIndex()).toBe(0);

		// @mention caret-away-and-back without editing text resets activeMatch to 0.
		await act(async () => {
			setTextareaValue(textarea, "see @src");
			document.dispatchEvent(new Event("selectionchange"));
		});
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
		});
		expect(activeIndex()).toBe(1);
		await act(async () => {
			moveCaret(textarea, 0);
		});
		expect(element.querySelector('[role="listbox"]')).toBeNull();
		await act(async () => {
			moveCaret(textarea, 8);
		});
		expect(activeIndex()).toBe(0);

		// @mention cross-message submit resets activeMatch so the next message picks index 0 on Tab.
		const expectedSrcMatches = fuzzyFiles(env.projectFiles, "src", 40);
		expect(expectedSrcMatches.length).toBeGreaterThanOrEqual(2);
		await act(async () => {
			setTextareaValue(textarea, "@src");
		});
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
		});
		expect(activeIndex()).toBe(1);
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
			await Promise.resolve();
		});
		expect(useComposerDrafts.getState().drafts["perf-b1-retype"]).toBe("");
		await act(async () => {
			setTextareaValue(textarea, "@src");
		});
		expect(activeIndex()).toBe(0);
		await act(async () => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
			vi.runAllTimers();
		});
		expect(useComposerDrafts.getState().drafts["perf-b1-retype"]).toBe(`@${expectedSrcMatches[0]!.path} `);

		// Fast-typist ArrowDown + Tab while deferredMentionQuery is stale picks the arrowed match (index 1), not index 0.
		const expectedComposerMatches = fuzzyFiles(env.projectFiles, "composer", 40);
		expect(expectedComposerMatches.length).toBeGreaterThanOrEqual(2);
		await act(async () => {
			flushSync(() => {
				setTextareaValue(textarea, "@composer");
			});
			flushSync(() => {
				textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
			});
			flushSync(() => {
				textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
			});
		});
		expect(useComposerDrafts.getState().drafts["perf-b1-retype"]).toBe(`@${expectedComposerMatches[1]!.path} `);
	});

	it("requires the full 400 ms hover-intent delay to reopen a keyword tooltip after Escape or pointerleave", async () => {
		const rafCallbacks = new Map<number, FrameRequestCallback>();
		let nextRaf = 1;
		vi.spyOn(window, "requestAnimationFrame").mockImplementation(cb => {
			const id = nextRaf++;
			rafCallbacks.set(id, cb);
			return id;
		});
		vi.spyOn(window, "cancelAnimationFrame").mockImplementation(id => {
			rafCallbacks.delete(id);
		});
		const runRaf = () => {
			const pending = [...rafCallbacks.values()];
			rafCallbacks.clear();
			for (const cb of pending) cb(16);
		};
		const hitRect = { left: 0, right: 80, top: 0, bottom: 24, width: 80, height: 24, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
		const rectSpy = vi.spyOn(Range.prototype, "getClientRects").mockReturnValue([hitRect] as unknown as DOMRectList);
		try {
			env.assistKeywords = [{ start: 0, end: 10, description: "Maximum thinking" }];
			const { textarea } = await mountComposer("perf-keyword-tip");
			await act(async () => {
				textarea.focus();
				setTextareaValue(textarea, "ultrathink now");
				vi.advanceTimersByTime(120);
				await Promise.resolve();
			});

			const hasTip = () => Boolean(document.body.querySelector('[role="tooltip"]'));

			// Hover for 400 ms opens tooltip.
			await act(async () => {
				textarea.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 20, clientY: 10 }));
				runRaf();
			});
			expect(hasTip()).toBe(false);
			await act(async () => {
				vi.advanceTimersByTime(400);
			});
			expect(hasTip()).toBe(true);

			// Escape closes tooltip and re-hovering the same keyword waits the full 400 ms again.
			await act(async () => {
				textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
			});
			expect(hasTip()).toBe(false);
			await act(async () => {
				textarea.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 21, clientY: 10 }));
				runRaf();
			});
			expect(hasTip()).toBe(false);
			await act(async () => {
				vi.advanceTimersByTime(399);
			});
			expect(hasTip()).toBe(false);
			await act(async () => {
				vi.advanceTimersByTime(1);
			});
			expect(hasTip()).toBe(true);

			// Pointer leave also resets the 400 ms delay on re-hover.
			await act(async () => {
				textarea.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: document.body }));
			});
			expect(hasTip()).toBe(false);
			await act(async () => {
				textarea.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 22, clientY: 10 }));
				runRaf();
			});
			expect(hasTip()).toBe(false);
			await act(async () => {
				vi.advanceTimersByTime(400);
			});
			expect(hasTip()).toBe(true);
		} finally {
			rectSpy.mockRestore();
		}
	});
});
