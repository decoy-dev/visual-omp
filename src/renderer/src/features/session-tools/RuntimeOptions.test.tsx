// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionController, SessionView } from "../../state/session";
import { MotionProvider, TooltipProvider } from "../../ui";
import { RuntimeOptionsButton } from "./RuntimeOptionsButton";
import { RuntimeOptionsContent } from "./RuntimeOptionsContent";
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
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
});

describe("RuntimeOptions (A-54)", () => {
	it("enables the Runtime options trigger on writable chats and disables it when readOnly", async () => {
		let view = { mode: "live", readOnly: false, working: false, host: { hostId: "h1" } } as unknown as SessionView;
		const listeners = new Set<() => void>();
		const session = {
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

	it("dispatches /slow, /fast, /ultrafast, /extended-context, and /prewalk and respects readOnly", async () => {
		const command = vi.fn(async (_line: string, _beforeSubmit?: () => void) => {});
		const session = { command, send: vi.fn() } as unknown as SessionController;

		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(RuntimeOptionsContent, { session, readOnly: false, working: false }),
					),
				),
			);
		});

		const btn = (name: string) =>
			[...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === name)!;

		await act(async () => { btn("Slow").click(); });
		await act(async () => { btn("Fast").click(); });
		await act(async () => { btn("Ultrafast").click(); });

		const switches = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')];
		expect(switches).toHaveLength(2);
		await act(async () => { switches[0]!.click(); });
		await act(async () => { switches[0]!.click(); });
		await act(async () => { switches[1]!.click(); });
		await act(async () => { switches[1]!.click(); });

		expect(command.mock.calls.map(c => c[0])).toEqual([
			"/slow",
			"/fast",
			"/ultrafast",
			"/extended-context on",
			"/extended-context off",
			"/prewalk",
			"/prewalk off",
		]);

		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(RuntimeOptionsContent, { session, readOnly: true, working: false }),
					),
				),
			);
		});

		const controls = [...container.querySelectorAll<HTMLButtonElement>("button, [role='switch']")];
		expect(controls.every(el => el.disabled)).toBe(true);
	});
});
