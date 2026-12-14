// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../i18n";

const xtermMock = vi.hoisted(() => {
	const writes: string[] = [];
	const instances: FakeTerminal[] = [];

	class FakeTerminal {
		options: Record<string, unknown> = {};
		cols = 80;
		rows = 24;
		dispose = vi.fn();
		focus = vi.fn();
		loadAddon = vi.fn();
		attachCustomKeyEventHandler = vi.fn();
		open = vi.fn((host: HTMLElement) => {
			const canvas = document.createElement("div");
			canvas.dataset.xtermCanvas = "true";
			host.append(canvas);
		});
		write = vi.fn((data: string) => {
			if (data.length > 0) writes.push(data);
		});
		onData = vi.fn(() => ({ dispose: vi.fn() }));

		constructor() {
			instances.push(this);
		}
	}

	return {
		FakeTerminal,
		instances,
		writes,
		FitAddon: class {
			fit = vi.fn();
		},
		WebLinksAddon: class {},
	};
});

vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
vi.mock("@xterm/xterm", () => ({ Terminal: xtermMock.FakeTerminal }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: xtermMock.FitAddon }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: xtermMock.WebLinksAddon }));
vi.mock("../../ui", () => ({
	Expand: ({ children, open }: { children: React.ReactNode; open: boolean }) => (open ? createElement("div", null, children) : null),
	StatusDot: () => null,
}));

import { newShell, useTerminals } from "./terminal";
import { XTermView } from "./TerminalView";

let container: HTMLDivElement;
let root: Root;
let listeners: Map<string, Set<(payload: unknown) => void>>;

beforeEach(() => {
	Object.assign(globalThis, {
		IS_REACT_ACT_ENVIRONMENT: true,
		ResizeObserver: class {
			observe() {}
			disconnect() {}
		},
	});
	xtermMock.instances.length = 0;
	xtermMock.writes.length = 0;
	listeners = new Map();
	useTerminals.setState({ tabs: [], activeByProject: {} });
	let seq = 0;
	Object.assign(window, {
		vomp: {
			platform: "linux",
			invoke: vi.fn(async (channel: string) => (channel === "term:start" ? `xterm-${++seq}` : undefined)),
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

describe("XTermView cached instance lifecycle", () => {
	it("reattaches cached Terminal across unmounts without replaying buffer, and disposes on close", async () => {
		const termId = await newShell("/proj-view", "tab-view");
		for (const cb of listeners.get("term:data") ?? []) cb({ termId, data: "initial-replay\n" });
		const tab = useTerminals.getState().tabs[0];
		if (!tab) throw new Error("Expected terminal tab");

		// Initial mount creates Terminal and replays buffer once.
		await act(async () => root.render(createElement(XTermView, { tab })));
		expect(xtermMock.instances).toHaveLength(1);
		expect(xtermMock.writes).toEqual(["initial-replay\n"]);
		expect(container.querySelector('[data-xterm-canvas="true"]')).not.toBeNull();

		// Unmounting (e.g. Dock pane or chat switch) detaches without disposing or clearing buffer.
		await act(async () => root.render(createElement("div")));
		const instance = xtermMock.instances[0];
		if (!instance) throw new Error("Expected FakeTerminal instance");
		expect(instance.dispose).not.toHaveBeenCalled();

		// Remounting reuses the same Terminal instance without re-running buffer replay.
		await act(async () => root.render(createElement(XTermView, { tab })));
		expect(xtermMock.instances).toHaveLength(1);
		expect(xtermMock.writes).toEqual(["initial-replay\n"]);
		expect(container.querySelector('[data-xterm-canvas="true"]')).not.toBeNull();

		// Closing the terminal tab disposes the cached Terminal instance.
		await act(async () => {
			useTerminals.getState().close(termId);
		});
		expect(instance.dispose).toHaveBeenCalledTimes(1);
	});
});
