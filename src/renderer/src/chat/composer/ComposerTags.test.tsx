// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
vi.hoisted(() => {
	Object.assign(window, { vomp: { platform: "darwin", on: () => () => {}, invoke: async () => null } });
});
import { ComposerMirror, keywordAtPoint, modelTagAtCaret, useCompactModes, useComposerAssist } from "./ComposerTags";
import { slashAtCaret, slashOptions } from "./SlashMenu";
import type { ComposerAssist, ComposerAssistRequest, ComposerModelItem, SlashCommandInfo } from "@shared/contracts/composer";

it("recognizes only omp's whitespace-delimited model token at the caret", () => {
	for (const [text, query] of [["^", ""], ["use ^gpt-6", "gpt-6"], ["first\n^provider/id:h", "provider/id:h"], ["^local/qwen:8b:", "local/qwen:8b:"]]) {
		expect(modelTagAtCaret(text!, text!.length)).toEqual({ start: text!.lastIndexOf("^"), query });
	}
	for (const text of ["x^model", "(^model", "^model ", "^model\n", "email@example"]) expect(modelTagAtCaret(text, text.length)).toBeNull();
	expect(modelTagAtCaret("^provider/model", 9)).toEqual({ start: 0, query: "provider" });
	expect(modelTagAtCaret("^model", -1)).toBeNull();
});

it("paints only reported prose ranges while preserving all text and @ mentions", () => {
	const text = "ultrathink `ultrathink` @file.ts\n";
	const markup = renderToStaticMarkup(createElement(ComposerMirror, { text, keywords: [{ start: 0, end: 10, description: "Maximum thinking" }] }));
	const mirror = document.createElement("div"); mirror.innerHTML = markup;
	expect(mirror.textContent).toBe(text + " ");
	expect(mirror.querySelectorAll("[data-composer-keyword]")).toHaveLength(1);
	expect(mirror.querySelector("[data-composer-keyword]")?.textContent).toBe("ultrathink");
	expect(mirror.querySelector(".bg-accent-muted")?.textContent).toBe("@file.ts");
});

it("short-circuits keywordAtPoint without querying the DOM when keywords is empty", () => {
	const mirror = document.createElement("div");
	const querySpy = vi.spyOn(mirror, "querySelectorAll");
	expect(keywordAtPoint(mirror, [], 10, 10)).toBeNull();
	expect(querySpy).not.toHaveBeenCalled();
	expect(keywordAtPoint(null, [{ start: 0, end: 5, description: "tip" }], 10, 10)).toBeNull();
});

afterEach(() => vi.useRealTimers());
it("keeps decorations during caret movement, skips keyword rereads and cancels superseded completion", async () => {
	vi.useFakeTimers(); Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	const calls: { request: ComposerAssistRequest; resolve(result: ComposerAssist): void }[] = [];
	const invoke = vi.fn((channel: string, _host: string, _generation: number, request: ComposerAssistRequest | string) => {
		if (channel === "composer:cancelAssist") return Promise.resolve();
		const deferred = Promise.withResolvers<ComposerAssist>();
		calls.push({ request: request as ComposerAssistRequest, resolve: deferred.resolve });
		return deferred.promise;
	});
	Object.assign(window, { vomp: { on: () => () => {}, invoke } });
	let latest: ComposerAssist | undefined;
	const text = "chillax ^fixture/model";
	function Probe({ cursor, generation = 1 }: { cursor: number; generation?: number }) { latest = useComposerAssist("host", generation, text, cursor, true, true); return null; }
	const element = document.createElement("div"); const root = createRoot(element);
	const keywords = [{ start: 0, end: 7, description: "Lowest effort" }];
	try {
		await act(async () => { root.render(createElement(Probe, { cursor: text.length })); });
		await act(async () => { vi.advanceTimersByTime(100); });
		expect(calls).toHaveLength(2);
		const decoration = calls.find(call => call.request.keywords)!;
		const oldCompletion = calls.find(call => call.request.complete)!;
		await act(async () => decoration.resolve({ items: null, keywords }));
		expect(latest?.keywords).toEqual(keywords);
		await act(async () => { root.render(createElement(Probe, { cursor: text.length - 1 })); });
		expect(latest?.keywords).toEqual(keywords);
		await act(async () => { vi.advanceTimersByTime(100); });
		expect(calls.filter(call => call.request.keywords)).toHaveLength(1);
		expect(invoke).toHaveBeenCalledWith("composer:cancelAssist", "host", 1, oldCompletion.request.id);
		await act(async () => oldCompletion.resolve({ items: [{ value: "old", description: "Old" }], keywords: [] }));
		expect(latest?.items).toBeNull();
		await act(async () => calls[2]!.resolve({ items: [{ value: "new", description: "New" }], keywords: [] }));
		expect(latest?.items?.[0]?.value).toBe("new");
		await act(async () => { root.render(createElement(Probe, { cursor: text.length, generation: 2 })); });
		expect(latest?.keywords).toEqual([]);
	} finally { await act(async () => root.unmount()); }
});

it("offers /compact spotlight only when the live host advertises it, omitting it on ineligible or unknown sessions", async () => {
	vi.useFakeTimers(); Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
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
	const ctx = slashAtCaret("/compact ", 9)!;
	const spCtx = slashAtCaret("/compact sp", 11)!;

	// Unknown / offline session (no host completions): omits spotlight from both list and hint.
	const unknown = slashOptions([staticCompact], ctx, null);
	expect(unknown.items.map(item => item.label)).not.toContain("spotlight");
	expect(unknown.command?.hint).not.toContain("spotlight");
	expect(slashOptions([staticCompact], spCtx, null).items).toEqual([]);

	// Ineligible live session: host omits spotlight.
	const ineligibleModes: ComposerModelItem[] = [
		{ value: "remote ", description: "Server compaction" },
		{ value: "snapcompact ", description: "Bitmap archive" },
		{ value: "handoff ", description: "Handoff summary" },
		{ value: "shake ", description: "Elide heavy blocks" },
		{ value: "smolscan ", description: "Extract key turns" },
		{ value: "soft ", description: "Local summary" },
	];
	const ineligible = slashOptions([staticCompact], ctx, ineligibleModes);
	expect(ineligible.items.map(item => item.label)).toEqual(["remote", "snapcompact", "handoff", "shake", "smolscan", "soft"]);
	expect(ineligible.command?.hint).toBe("[remote|snapcompact|handoff|shake|smolscan|soft] [focus]");
	expect(slashOptions([staticCompact], spCtx, ineligibleModes).items).toEqual([]);

	// Live eligibility transitions within the same session ID:
	// 1. Ineligible -> eligible after a background probe when typing `/compact sp` (new argument query).
	// 2. Eligible -> pending (omits spotlight while pending on reopen or provider/account switch) -> ineligible.
	const eligibleModes: ComposerModelItem[] = [
		...ineligibleModes.slice(0, 3),
		{ value: "spotlight ", description: "Rank context against a followup query with Spotlight and progressively trim to budget" },
		...ineligibleModes.slice(3),
	];
	const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
	const emit = (channel: string, ...args: unknown[]) => {
		for (const listener of listeners.get(channel) ?? []) listener(...args);
	};
	const pending: { resolve(result: ComposerAssist): void }[] = [];
	const invoke = vi.fn((channel: string, _host: string, _generation: number, request?: ComposerAssistRequest | string) => {
		if (channel === "composer:cancelAssist") return Promise.resolve();
		if (channel === "composer:assist" && typeof request === "object" && request?.text === "/compact ") {
			const deferred = Promise.withResolvers<ComposerAssist>();
			pending.push({ resolve: deferred.resolve });
			return deferred.promise;
		}
		return Promise.resolve({ items: null, keywords: [] });
	});
	Object.assign(window, {
		vomp: {
			platform: "darwin",
			on: (channel: string, listener: (...args: unknown[]) => void) => {
				const set = listeners.get(channel) ?? new Set();
				set.add(listener);
				listeners.set(channel, set);
				return () => set.delete(listener);
			},
			invoke,
		},
	});
	let latest: ComposerModelItem[] | null = null;
	function Probe({ enabled, query = "", provider = "anthropic", hostId = "host" }: { enabled: boolean; query?: string; provider?: string; hostId?: string | null }) {
		latest = useCompactModes(hostId, 1, "same-session", provider, query, enabled).items;
		return null;
	}
	const element = document.createElement("div"); const root = createRoot(element);
	try {
		await act(async () => { root.render(createElement(Probe, { enabled: false })); });
		await act(async () => { vi.advanceTimersByTime(150); });
		expect(invoke).not.toHaveBeenCalled();

		// Open `/compact `: initially ineligible.
		await act(async () => { root.render(createElement(Probe, { enabled: true, query: "" })); });
		await act(async () => { vi.advanceTimersByTime(150); });
		expect(pending).toHaveLength(1);
		expect(slashOptions([staticCompact], ctx, latest).items.map(item => item.label)).not.toContain("spotlight");
		await act(async () => { pending[0]!.resolve({ items: ineligibleModes, keywords: [] }); });
		expect(slashOptions([staticCompact], ctx, latest).items.map(item => item.label)).not.toContain("spotlight");

		// Background probe finishes; typing `/compact sp` triggers a fresh lookup in the same session and picks up spotlight.
		await act(async () => { root.render(createElement(Probe, { enabled: true, query: "sp" })); });
		expect(latest).toBeNull();
		await act(async () => { vi.advanceTimersByTime(150); });
		expect(pending).toHaveLength(2);
		await act(async () => { pending[1]!.resolve({ items: eligibleModes, keywords: [] }); });
		const eligible = slashOptions([staticCompact], ctx, latest);
		expect(eligible.items.map(item => item.label)).toContain("spotlight");
		expect(eligible.items.find(item => item.label === "spotlight")?.usage).toBe("[focus]");
		expect(eligible.command?.hint).toBe("[remote|snapcompact|handoff|spotlight|shake|smolscan|soft] [focus]");
		expect(slashOptions([staticCompact], spCtx, latest).items.map(item => item.label)).toEqual(["spotlight"]);

		// Close and reopen in the same session: omits spotlight while the new lookup is pending, never reusing the prior positive result.
		await act(async () => { root.render(createElement(Probe, { enabled: false, query: "" })); });
		await act(async () => { root.render(createElement(Probe, { enabled: true, query: "" })); });
		expect(latest).toBeNull();
		expect(slashOptions([staticCompact], ctx, latest).items.map(item => item.label)).not.toContain("spotlight");
		await act(async () => { vi.advanceTimersByTime(150); });
		expect(pending).toHaveLength(3);
		await act(async () => { pending[2]!.resolve({ items: eligibleModes, keywords: [] }); });
		expect(slashOptions([staticCompact], ctx, latest).items.map(item => item.label)).toContain("spotlight");

		// Round trip `"" -> "sp" -> ""` before `"sp"` resolves: must not reuse the earlier `""` positive result while pending.
		await act(async () => { root.render(createElement(Probe, { enabled: true, query: "sp" })); });
		expect(latest).toBeNull();
		await act(async () => { vi.advanceTimersByTime(150); });
		expect(pending).toHaveLength(4);
		await act(async () => { root.render(createElement(Probe, { enabled: true, query: "" })); });
		expect(latest).toBeNull();
		expect(slashOptions([staticCompact], ctx, latest).items.map(item => item.label)).not.toContain("spotlight");
		await act(async () => { vi.advanceTimersByTime(150); });
		expect(pending).toHaveLength(5);
		await act(async () => { pending[3]!.resolve({ items: eligibleModes, keywords: [] }); });
		expect(latest).toBeNull();
		await act(async () => { pending[4]!.resolve({ items: eligibleModes, keywords: [] }); });
		expect(slashOptions([staticCompact], ctx, latest).items.map(item => item.label)).toContain("spotlight");

		// Account change via native:changed (same session ID): even the first account update omits spotlight while pending and drops it when ineligible.
		await act(async () => {
			emit("native:changed", { hostId: "host", snapshot: { sessionAccounts: { provider: "anthropic", sessionId: "same-session", accounts: [{ credentialId: 2, label: "b", active: true }] } } });
		});
		expect(latest).toBeNull();
		expect(slashOptions([staticCompact], ctx, latest).items.map(item => item.label)).not.toContain("spotlight");
		await act(async () => { vi.advanceTimersByTime(150); });
		expect(pending).toHaveLength(6);
		await act(async () => { pending[5]!.resolve({ items: ineligibleModes, keywords: [] }); });
		expect(slashOptions([staticCompact], ctx, latest).items.map(item => item.label)).not.toContain("spotlight");

		// Provider change (same session ID) also refreshes.
		await act(async () => { root.render(createElement(Probe, { enabled: true, query: "", provider: "openai-codex" })); });
		expect(latest).toBeNull();
		await act(async () => { vi.advanceTimersByTime(150); });
		expect(pending).toHaveLength(7);
		await act(async () => { pending[6]!.resolve({ items: eligibleModes, keywords: [] }); });
		expect(slashOptions([staticCompact], ctx, latest).items.map(item => item.label)).toContain("spotlight");
	} finally { await act(async () => root.unmount()); }
});
