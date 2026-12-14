// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaneProps } from "../../registry/slots";
import { TooltipProvider } from "../../ui";
import { newShell, onTerminalData, terminalBuffer, useTerminals } from "./terminal";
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
});
