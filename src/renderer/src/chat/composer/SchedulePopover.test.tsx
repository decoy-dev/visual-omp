// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionController } from "../../state/session";
import { MotionProvider, TooltipProvider } from "../../ui";
import { buildScheduleCommand, SchedulePopoverContent } from "./SchedulePopover";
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

describe("SchedulePopover (A-53)", () => {
	it("builds /schedule commands for delay, time, idle/every, and reset modes", () => {
		expect(buildScheduleCommand({ kind: "delay", prompt: "Run\n  checks", delay: "15m" })).toBe("/schedule 15m Run checks");
		expect(buildScheduleCommand({ kind: "delay", prompt: "Run checks", delay: "soon" })).toBeNull();
		expect(buildScheduleCommand({ kind: "delay", prompt: "", delay: "15m" })).toBeNull();
		expect(buildScheduleCommand({ kind: "at", prompt: "Deploy app", atTime: "14:30" })).toBe("/schedule 14:30 Deploy app");
		expect(buildScheduleCommand({ kind: "at", prompt: "Deploy app", atTime: "25:99" })).toBeNull();
		expect(buildScheduleCommand({ kind: "idle", prompt: "Check logs", every: false })).toBe("/schedule idle Check logs");
		expect(buildScheduleCommand({ kind: "idle", prompt: "Check logs", every: true })).toBe("/schedule every Check logs");
		expect(buildScheduleCommand({ kind: "reset", prompt: "" })).toBe("/schedule reset");
		expect(buildScheduleCommand({ kind: "reset", prompt: "Resume job" })).toBe("/schedule reset Resume job");
	});

	it("submits the built /schedule command through session.command and closes", async () => {
		const command = vi.fn(async () => {});
		const onDone = vi.fn();
		const session = { tabId: "t1", command } as unknown as SessionController;

		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(SchedulePopoverContent, {
							session,
							initialDraft: "Run nightly tests",
							onDone,
						}),
					),
				),
			);
		});

		const form = container.querySelector("form")!;
		await act(async () => {
			form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});

		expect(command).toHaveBeenCalledWith("/schedule 15m Run nightly tests", expect.any(Function));
		expect(onDone).toHaveBeenCalledOnce();
	});
});
