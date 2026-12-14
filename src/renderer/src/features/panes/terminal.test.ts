// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaneProps } from "../../registry/slots";
import { TooltipProvider } from "../../ui";
import { newShell, onTerminalClosed, onTerminalData, shouldPassTerminalKeyToXterm, terminalBuffer, useTerminals } from "./terminal";
import "../../i18n";

const invoke = vi.fn();
const listeners = new Map<string, Set<(payload: unknown) => void>>();

vi.mock("./TerminalView", () => ({
	XTermView: ({ tab }: { tab: { termId: string; cwd: string; seq: number } }) =>
		createElement("div", { "data-xterm": tab.termId }, `Shell ${tab.seq} (${tab.cwd})`),
}));

vi.mock("../../ui", async () => {
	const actual = await vi.importActual<typeof import("../../ui")>("../../ui");
	return {
		...actual,
		PresenceSwap: ({ children }: { children: React.ReactNode }) => createElement("div", null, children),
	};
});

import { TerminalPane } from "./TerminalPane";

let seqId = 0;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	seqId = 0;
	useTerminals.setState({ tabs: [], activeByProject: {} });
	invoke.mockReset().mockImplementation(async (channel: string) => {
		if (channel === "term:start") return `term-${++seqId}`;
		return undefined;
	});
	Object.assign(window, {
		vomp: {
			platform: "linux",
			invoke,
			on: (channel: string, cb: (payload: unknown) => void) => {
				let set = listeners.get(channel);
				if (!set) {
					set = new Set();
					listeners.set(channel, set);
				}
				set.add(cb);
				return () => set.delete(cb);
			},
		},
	});
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
});

function emitData(termId: string, data: string): void {
	for (const cb of listeners.get("term:data") ?? []) cb({ termId, data });
}

describe("project-scoped TerminalPane and store (A-33)", () => {
	it("scopes tabs, active selection, close fallback, and UI strictly by project while preserving buffers", async () => {
		const termA1 = await newShell("/proj-a", "tab-a");
		const termA2 = await newShell("/proj-a", "tab-a");
		const termB1 = await newShell("/proj-b", "tab-b");

		emitData(termA1, "proj-a output\n");
		emitData(termB1, "proj-b output\n");

		const state = useTerminals.getState();
		expect(state.tabs.map(t => [t.termId, t.cwd, t.seq])).toEqual([
			[termA1, "/proj-a", 1],
			[termA2, "/proj-a", 2],
			[termB1, "/proj-b", 1],
		]);
		expect(state.activeByProject).toEqual({
			"/proj-a": termA2,
			"/proj-b": termB1,
		});

		const sessionProps = { session: null, projectPath: "/proj-a" } as unknown as PaneProps;
		await act(async () => root.render(createElement(TooltipProvider, null, createElement(TerminalPane, sessionProps))));
		expect(container.textContent).toContain("Shell 1");
		expect(container.textContent).toContain("Shell 2");
		expect(container.textContent).not.toContain("/proj-b");

		// Project C has no terminals: shows empty state without leaking proj-a or proj-b shells.
		await act(async () => root.render(createElement(TooltipProvider, null, createElement(TerminalPane, { session: null, projectPath: "/proj-c" }))));
		expect(container.textContent).toContain("No terminal open");
		expect(container.textContent).not.toContain("Shell 1");

		// Switching back to proj-a restores its shells and retains buffered output.
		await act(async () => root.render(createElement(TooltipProvider, null, createElement(TerminalPane, { session: null, projectPath: "/proj-a" }))));
		expect(container.textContent).toContain("Shell 2");
		expect(terminalBuffer(termA1)).toBe("proj-a output\n");
		expect(terminalBuffer(termB1)).toBe("proj-b output\n");

		const seen: string[] = [];
		const off = onTerminalData(termB1, chunk => seen.push(chunk));
		emitData(termB1, "still alive");
		off();
		expect(seen).toEqual(["still alive"]);

		// Closing active shell in proj-a falls back within proj-a without touching proj-b.
		useTerminals.getState().close(termA2);
		expect(useTerminals.getState().activeByProject).toEqual({
			"/proj-a": termA1,
			"/proj-b": termB1,
		});
		expect(useTerminals.getState().tabs.some(t => t.termId === termB1)).toBe(true);
	});

	it("lets Windows/Linux AltGr characters reach xterm while reserving non-AltGr app shortcuts", () => {
		const keyEvent = (overrides: Partial<KeyboardEvent> & { altGraph?: boolean }) => ({
			key: overrides.key ?? "",
			code: overrides.code ?? "",
			metaKey: overrides.metaKey ?? false,
			ctrlKey: overrides.ctrlKey ?? false,
			altKey: overrides.altKey ?? false,
			shiftKey: overrides.shiftKey ?? false,
			getModifierState: (name: string) => name === "AltGraph" && Boolean(overrides.altGraph),
		});

		// macOS Cmd shortcuts reserved except copy/paste/select-all.
		expect(shouldPassTerminalKeyToXterm(keyEvent({ key: "c", code: "KeyC", metaKey: true }), "darwin")).toBe(true);
		expect(shouldPassTerminalKeyToXterm(keyEvent({ key: "k", code: "KeyK", metaKey: true }), "darwin")).toBe(false);

		// Windows/Linux AltGr printable combinations (Ctrl+Alt with non-app key codes or AltGraph active) reach xterm.
		expect(shouldPassTerminalKeyToXterm(keyEvent({ key: "@", code: "KeyQ", ctrlKey: true, altKey: true }), "win32")).toBe(true);
		expect(shouldPassTerminalKeyToXterm(keyEvent({ key: "\\", code: "Minus", ctrlKey: true, altKey: true, altGraph: true }), "linux")).toBe(true);
		expect(shouldPassTerminalKeyToXterm(keyEvent({ key: "{", code: "Digit7", ctrlKey: true, altKey: true }), "win32")).toBe(true);
		expect(shouldPassTerminalKeyToXterm(keyEvent({ key: "@", code: "Digit2", ctrlKey: true, altKey: true, altGraph: true }), "win32")).toBe(true);

		// Non-AltGr Ctrl+Alt app shortcuts belong to the app shell.
		expect(shouldPassTerminalKeyToXterm(keyEvent({ key: "\\", code: "Backslash", ctrlKey: true, altKey: true }), "linux")).toBe(false);
		expect(shouldPassTerminalKeyToXterm(keyEvent({ key: "2", code: "Digit2", ctrlKey: true, altKey: true }), "win32")).toBe(false);
		expect(shouldPassTerminalKeyToXterm(keyEvent({ key: "b", code: "KeyB", ctrlKey: true, altKey: true }), "linux")).toBe(false);
	});

	it("evicts old chunks past 2 MB with O(1) ring-buffer head trimming and notifies close listeners", async () => {
		const termId = await newShell("/proj-ring", "tab-ring");
		const closedSpy = vi.fn();
		onTerminalClosed(termId, closedSpy);

		// Emit 300 chunks of 10 KB each (~3 MB total > 2 MB BUFFER_LIMIT), exceeding compaction threshold (256).
		const chunkSize = 10 * 1024;
		for (let i = 0; i < 300; i++) {
			const tag = String(i).padStart(4, "0");
			emitData(termId, `${tag}:${"x".repeat(chunkSize - 5)}`);
		}

		const retained = terminalBuffer(termId);
		expect(retained.length).toBeLessThanOrEqual(2 * 1024 * 1024);
		expect(retained).not.toContain("0000:");
		expect(retained).toContain("0299:");
		expect(closedSpy).not.toHaveBeenCalled();

		useTerminals.getState().close(termId);
		expect(closedSpy).toHaveBeenCalledTimes(1);
		expect(terminalBuffer(termId)).toBe("");
	});
});
