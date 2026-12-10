// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ComposerAssist, ComposerAssistRequest, SlashCommandInfo } from "@shared/contracts/composer";
import type { HostState } from "@shared/ipc";
import type { SessionController, SessionView } from "../../state/session";
import { TooltipProvider } from "../../ui/Tooltip";
import { Composer } from "./Composer";
import { useComposerDrafts } from "./drafts";
import "../../i18n";

const staticCompact: SlashCommandInfo = {
	name: "compact",
	aliases: [],
	description: "Manually compact the session context",
	hint: "[remote|snapcompact|handoff|shake|smolscan|soft] [focus]",
	subcommands: [
		{ name: "soft", description: "Local summary", usage: "[focus]" },
		{ name: "remote", description: "Server compaction", usage: "[focus]" },
		{ name: "snapcompact", description: "Bitmap archive", usage: null },
		{ name: "handoff", description: "Handoff summary", usage: "[focus]" },
		{ name: "shake", description: "Elide heavy blocks", usage: null },
		{ name: "smolscan", description: "Extract key turns", usage: "[focus]" },
	],
	source: "builtin",
};

vi.hoisted(() => {
	Object.assign(window, { vomp: { platform: "darwin", invoke: async () => [], on: () => () => {} } });
	Reflect.deleteProperty(Element.prototype, "animate");
});
vi.mock("../transcript/formPresentation", () => ({ usePresentedForm: () => null }));
vi.mock("../../state/app", () => ({
	useApp: (select: (state: { prefs: { voiceInput: boolean }; btwDrawers: Record<string, boolean> }) => unknown) =>
		select({ prefs: { voiceInput: false }, btwDrawers: {} }),
}));
vi.mock("../../features/session-tools/slash", () => ({
	routeSlash: vi.fn(),
	slashCommands: async () => ({ commands: [staticCompact], complete: true }),
}));
vi.mock("../../features/session-tools/typed", () => ({ sendSlashCommand: vi.fn() }));
vi.mock("../../registry/slots", () => ({ chatSlots: { use: () => [] } }));
vi.mock("../branch", () => ({ useBranchEntries: () => [] }));
vi.mock("./attach", () => ({ attachFiles: vi.fn(), attachPaths: vi.fn(), useThumbnail: () => null }));
vi.mock("./MentionPicker", () => ({ MentionPicker: () => null, useProjectFiles: () => null }));
vi.mock("./PromptLibrary", () => ({ PromptLibrary: () => null }));
vi.mock("./QueueTray", () => ({ QueueTray: () => null }));
vi.mock("./VoiceTool", () => ({ VoiceTool: () => null, useVoiceRequests: { getState: () => ({ requestStart: vi.fn() }) } }));
vi.mock("./predictions", () => ({ useGhostText: () => ({ suffix: "" }), ghostSourceUnchanged: () => true }));
vi.mock("./tools", () => ({ QUICK_MODES: [] }));
vi.mock("./PredictionRecovery", () => ({ PredictionRecovery: () => null, acknowledgePrediction: vi.fn(), usePredictionCaptures: { getState: () => ({ merge: vi.fn() }) } }));

let root: Root;
let element: HTMLDivElement;
let fontsDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
	vi.useFakeTimers();
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	fontsDescriptor = Object.getOwnPropertyDescriptor(document, "fonts");
	Object.defineProperty(document, "fonts", { configurable: true, value: new EventTarget() });
	element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
});

afterEach(async () => {
	await act(async () => root.unmount());
	useComposerDrafts.getState().forget("compact-open");
	useComposerDrafts.getState().forget("compact-escape");
	element.remove();
	if (fontsDescriptor) Object.defineProperty(document, "fonts", fontsDescriptor);
	else Reflect.deleteProperty(document, "fonts");
	vi.useRealTimers();
});

function typeDraft(textarea: HTMLTextAreaElement, value: string): void {
	const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
	setValue?.call(textarea, value);
	textarea.setSelectionRange(value.length, value.length);
	textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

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
		host: { hostId: "host", generation: 1, sessionId: "same-session", transport: "tsp" } as HostState,
		error: null,
	};
	return {
		tabId,
		projectPath: "/tmp",
		subscribe: () => () => {},
		getSnapshot: () => view,
		send: vi.fn(),
		steer: vi.fn(),
		preserveFailedMessage: vi.fn(),
		btwLine: () => null,
	} as unknown as SessionController;
}

it("opens the /compact slash menu with Spotlight when the deferred host lookup resolves", async () => {
	const deferred = Promise.withResolvers<ComposerAssist>();
	const invoke = vi.fn((channel: string, _host: string, _generation: number, request?: ComposerAssistRequest | string) => {
		if (channel === "composer:assist" && typeof request === "object" && request?.text === "/compact ") return deferred.promise;
		if (channel === "composer:assist") return Promise.resolve({ items: null, keywords: [] });
		if (channel === "composer:cancelAssist") return Promise.resolve();
		return Promise.resolve([]);
	});
	Object.assign(window, { vomp: { platform: "darwin", invoke, on: () => () => {} } });
	const session = makeSession("compact-open");

	await act(async () => {
		root.render(createElement(TooltipProvider, null, createElement(Composer, { session })));
		await Promise.resolve();
	});
	const textarea = element.querySelector<HTMLTextAreaElement>("textarea")!;
	await act(async () => {
		textarea.focus();
		typeDraft(textarea, "/compact sp");
		await Promise.resolve();
	});
	await act(async () => {
		vi.advanceTimersByTime(150);
		await Promise.resolve();
	});
	expect(invoke).toHaveBeenCalledWith("composer:assist", "host", 1, expect.objectContaining({ text: "/compact ", complete: true }));
	// Static list has no "sp" match, so the menu stays closed while the lookup is pending.
	expect(element.querySelector('[role="listbox"]')).toBeNull();

	await act(async () => {
		deferred.resolve({
			items: [
				{ value: "remote ", description: "Server compaction" },
				{ value: "spotlight ", description: "Spotlight compaction" },
			],
			keywords: [],
		});
		await Promise.resolve();
		vi.advanceTimersByTime(150);
	});
	const listbox = element.querySelector('[role="listbox"]');
	expect(listbox).not.toBeNull();
	expect(listbox?.textContent).toContain("spotlight");
});

it("dismisses a pending /compact Spotlight lookup on Escape so a late eligible reply cannot reopen the slash menu", async () => {
	const deferred = Promise.withResolvers<ComposerAssist>();
	const invoke = vi.fn((channel: string, _host: string, _generation: number, request?: ComposerAssistRequest | string) => {
		if (channel === "composer:assist" && typeof request === "object" && request?.text === "/compact ") return deferred.promise;
		if (channel === "composer:assist") return Promise.resolve({ items: null, keywords: [] });
		if (channel === "composer:cancelAssist") return Promise.resolve();
		return Promise.resolve([]);
	});
	Object.assign(window, { vomp: { platform: "darwin", invoke, on: () => () => {} } });
	const session = makeSession("compact-escape");

	await act(async () => {
		root.render(createElement(TooltipProvider, null, createElement(Composer, { session })));
		await Promise.resolve();
	});
	const textarea = element.querySelector<HTMLTextAreaElement>("textarea")!;
	expect(textarea).not.toBeNull();
	await act(async () => {
		textarea.focus();
		typeDraft(textarea, "/compact sp");
		await Promise.resolve();
	});
	await act(async () => {
		vi.advanceTimersByTime(150);
		await Promise.resolve();
	});
	expect(invoke).toHaveBeenCalledWith("composer:assist", "host", 1, expect.objectContaining({ text: "/compact ", complete: true }));
	// Static list has no "sp" match, so slashOpen is false while the lookup is pending.
	expect(element.querySelector('[role="listbox"]')).toBeNull();

	// Pressing Escape while the compact lookup is pending closes and cancels it.
	await act(async () => {
		textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		await Promise.resolve();
	});
	expect(invoke).toHaveBeenCalledWith("composer:cancelAssist", "host", 1, expect.any(String));

	// Resolving the deferred eligible response afterward must not reopen the slash menu.
	await act(async () => {
		deferred.resolve({
			items: [
				{ value: "remote ", description: "Server compaction" },
				{ value: "spotlight ", description: "Spotlight compaction" },
			],
			keywords: [],
		});
		await Promise.resolve();
		vi.advanceTimersByTime(150);
	});
	expect(element.querySelector('[role="listbox"]')).toBeNull();
});
