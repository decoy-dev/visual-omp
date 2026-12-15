// @vitest-environment happy-dom
import type { HostState } from "@shared/ipc";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionController, SessionView } from "../../state/session";
import { clearToasts, MotionProvider, TooltipProvider } from "../../ui";

const defaultVomp = vi.hoisted(() => {
	const api = {
		platform: "darwin",
		invoke: async () => undefined,
		on: () => () => {},
	};
	Object.defineProperty(window, "vomp", { configurable: true, value: api });
	return api;
});

import { RuntimeOptionsButton } from "./RuntimeOptionsButton";
import { RuntimeOptionsContent, useRuntimeOptions } from "./RuntimeOptionsContent";
import "../../i18n";

const originalCancel = window.Animation?.prototype.cancel;
if (originalCancel) {
	window.Animation.prototype.cancel = function (this: Animation) {
		this.finished.catch(() => {});
		originalCancel.call(this);
	};
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	document.documentElement.dataset.motion = "reduced";
	Object.defineProperty(window, "vomp", { configurable: true, value: defaultVomp });
	useRuntimeOptions.setState({ byTab: {} });
	clearToasts();
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	clearToasts();
	useRuntimeOptions.setState({ byTab: {} });
	Object.defineProperty(window, "vomp", { configurable: true, value: defaultVomp });
});

describe("RuntimeOptions (A-54)", () => {
	it("enables the Runtime options trigger on writable chats and disables it when readOnly", async () => {
		let view = { mode: "live", readOnly: false, working: false, host: { hostId: "h1" } } as unknown as SessionView;
		const listeners = new Set<() => void>();
		const session = {
			tabId: "rt-trigger",
			subscribe: (fn: () => void) => {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
			getSnapshot: () => view,
		} as unknown as SessionController;

		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(RuntimeOptionsButton, { session }),
					),
				),
			);
		});

		const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Runtime options"]')!;
		expect(trigger).not.toBeNull();
		expect(trigger.disabled).toBe(false);

		view = { mode: "history", readOnly: true, working: false, host: null } as unknown as SessionView;
		await act(async () => {
			for (const listener of listeners) listener();
		});
		expect(trigger.disabled).toBe(true);
	});

	it("persists speed and extended context state, uses idempotent commands, handles one-shot prewalk, and respects readOnly", async () => {
		const command = vi.fn(async (_line: string, _beforeSubmit?: () => void) => {});
		const session = { tabId: "rt-tab-1", command, send: vi.fn() } as unknown as SessionController;

		const renderPanel = (readOnly = false) =>
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(RuntimeOptionsContent, { session, readOnly, working: true }),
					),
				),
			);

		await act(async () => renderPanel(false));

		const btn = (name: string) =>
			[...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === name)!;

		await act(async () => { btn("Fast").click(); });
		expect(btn("Fast").getAttribute("aria-pressed")).toBe("true");

		// Unmount and remount to confirm per-tab state persists across popover close/reopen.
		await act(async () => root.render(null));
		await act(async () => renderPanel(false));
		expect(btn("Fast").getAttribute("aria-pressed")).toBe("true");

		// Clicking an active speed resets to standard; switching and clicking Extended context updates store.
		await act(async () => { btn("Fast").click(); });
		expect(btn("Fast").getAttribute("aria-pressed")).toBe("false");
		await act(async () => { btn("Slow").click(); });
		await act(async () => { btn("Ultrafast").click(); });

		const switches = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')];
		expect(switches).toHaveLength(1);
		await act(async () => { switches[0]!.click(); });
		expect(switches[0]!.getAttribute("aria-checked")).toBe("true");

		await act(async () => { btn("Arm").click(); });
		await act(async () => { btn("Cancel").click(); });

		expect(command.mock.calls.map(c => c[0])).toEqual([
			"/fast on",
			"/fast off",
			"/slow on",
			"/ultrafast on",
			"/extended-context on",
			"/prewalk",
			"/prewalk off",
		]);
		expect((session.send as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();

		await act(async () => renderPanel(true));
		const controls = [...container.querySelectorAll<HTMLButtonElement>("button, [role='switch']")];
		expect(controls.every(el => el.disabled)).toBe(true);
	});

	it("prefers native:setServiceTier when live before falling back to slash command", async () => {
		const invoke = vi.fn(async () => ({ ok: true }));
		Object.defineProperty(window, "vomp", { configurable: true, value: { platform: "darwin", invoke, on: () => () => {} } });
		const command = vi.fn(async (_line: string, _beforeSubmit?: () => void) => {});
		const session = {
			tabId: "rt-native",
			whenLive: vi.fn(async () => {}),
			getSnapshot: () => ({
				mode: "live",
				readOnly: false,
				host: { hostId: "h-rt", generation: 2 } as HostState,
			} as unknown as SessionView),
			command,
		} as unknown as SessionController;

		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(RuntimeOptionsContent, { session, readOnly: false }),
					),
				),
			);
		});

		const fastBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === "Fast")!;
		await act(async () => { fastBtn.click(); });
		expect(invoke).toHaveBeenCalledWith("native:setServiceTier", "h-rt", 2, { tier: "priority" });
		expect(command).not.toHaveBeenCalled();
	});

	it("falls back to slash commands cleanly when native:setServiceTier reports unavailable", async () => {
		const invoke = vi.fn(async () => ({ ok: false, reason: "unavailable" }));
		Object.defineProperty(window, "vomp", { configurable: true, value: { platform: "darwin", invoke, on: () => () => {} } });
		const command = vi.fn(async (_line: string, _beforeSubmit?: () => void) => {});
		const session = {
			tabId: "rt-fallback",
			whenLive: vi.fn(async () => {}),
			getSnapshot: () => ({
				mode: "live",
				readOnly: false,
				host: { hostId: "h-rt", generation: 2 } as HostState,
			} as unknown as SessionView),
			command,
		} as unknown as SessionController;

		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(RuntimeOptionsContent, { session, readOnly: false }),
					),
				),
			);
		});

		const btn = (name: string) =>
			[...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === name)!;
		await act(async () => { btn("Fast").click(); });
		await act(async () => { btn("Slow").click(); });
		await act(async () => { btn("Ultrafast").click(); });
		expect(command.mock.calls.map(c => c[0])).toEqual(["/fast on", "/slow on", "/ultrafast on"]);
	});
});
