// @vitest-environment happy-dom
import type { HostState } from "@shared/ipc";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScheduledPrompt } from "../../state/scheduledPrompts";
import type { SessionController, SessionView } from "../../state/session";
import { MotionProvider, TooltipProvider } from "../../ui";
import { QueueTray } from "./QueueTray";
import "../../i18n";

const originalCancel = window.Animation?.prototype.cancel;
if (originalCancel) {
	window.Animation.prototype.cancel = function (this: Animation) {
		this.finished.catch(() => {});
		originalCancel.call(this);
	};
}

function makeSnapshot(scheduled: readonly ScheduledPrompt[], overrides: Partial<SessionView> = {}): SessionView {
	return {
		mode: "live",
		readOnly: false,
		host: {
			hostId: "h1",
			generation: 1,
			phase: "live",
			sessionId: "session-a",
			scheduledPrompts: scheduled,
			scheduledPromptsTotal: scheduled.length,
		} as unknown as HostState,
		guest: null,
		history: null,
		...overrides,
	} as unknown as SessionView;
}

let element: HTMLDivElement;
let root: Root;

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	document.documentElement.dataset.motion = "reduced";
	element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
});

afterEach(async () => {
	await act(async () => root.unmount());
	element.remove();
});

describe("QueueTray scheduled prompts", () => {
	it("shows pending scheduled prompts and cancels via scoped /schedule cancel <id>", async () => {
		const deferred = Promise.withResolvers<void>();
		const scheduled: ScheduledPrompt[] = [
			{ id: 7, text: "Check CI after deploy", dueAt: Date.now() + 20 * 60_000, createdAt: Date.now() - 10_000 },
		];
		const snapshot = makeSnapshot(scheduled);
		const submitted: string[] = [];
		const command = vi.fn(async (line: string, beforeSubmit?: () => void) => {
			await deferred.promise;
			beforeSubmit?.();
			submitted.push(line);
		});
		const session = { tabId: "t1", getSnapshot: () => snapshot, command } as unknown as SessionController;

		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(QueueTray, {
							session,
							queue: [],
							scheduled,
							scheduledTotal: 1,
							questionId: null,
							strandedImages: false,
						}),
					),
				),
			);
		});

		const tray = element.querySelector("[data-scheduled-tray]");
		expect(tray).not.toBeNull();
		expect(tray?.textContent).toContain("1 scheduled. Runs while omp stays running in this chat.");
		expect(tray?.textContent).toContain("Check CI after deploy");
		expect(tray?.textContent).toContain("in 20m");

		const cancelBtn = tray!.querySelector<HTMLButtonElement>('button[aria-label="Cancel scheduled prompt"]');
		expect(cancelBtn).not.toBeNull();
		expect(cancelBtn!.disabled).toBe(false);

		await act(async () => { cancelBtn!.click(); });
		expect(command).toHaveBeenCalledTimes(1);
		expect(command).toHaveBeenCalledWith("/schedule cancel 7", expect.any(Function));
		// While cancel is in flight, button stays disabled to prevent duplicate commands.
		expect(cancelBtn!.disabled).toBe(true);

		await act(async () => { deferred.resolve(); await Promise.resolve(); });
		expect(submitted).toEqual(["/schedule cancel 7"]);
		expect(cancelBtn!.disabled).toBe(false);
	});

	it("aborts a queued cancellation when the session switches before submission even if the new chat reuses the same prompt id", async () => {
		const gate = Promise.withResolvers<void>();
		const promptA: ScheduledPrompt = { id: 7, text: "Prompt in chat A", dueAt: Date.now() + 20 * 60_000, createdAt: 1000 };
		const promptB: ScheduledPrompt = { id: 7, text: "Different prompt in chat B", dueAt: Date.now() + 40 * 60_000, createdAt: 2000 };
		let current = makeSnapshot([promptA]);
		const submitted: string[] = [];
		const command = vi.fn(async (line: string, beforeSubmit?: () => void) => {
			await gate.promise;
			beforeSubmit?.();
			submitted.push(line);
		});
		const session = { tabId: "t1", getSnapshot: () => current, command } as unknown as SessionController;

		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(QueueTray, {
							session,
							queue: [],
							scheduled: [promptA],
							scheduledTotal: 1,
							questionId: null,
							strandedImages: false,
						}),
					),
				),
			);
		});

		const cancelBtn = element.querySelector<HTMLButtonElement>('button[aria-label="Cancel scheduled prompt"]')!;
		await act(async () => { cancelBtn.click(); });

		// Simulate a session switch (new generation + sessionId) carrying a different prompt with the same numeric id.
		current = makeSnapshot([promptB], {
			host: {
				hostId: "h1",
				generation: 2,
				phase: "live",
				sessionId: "session-b",
				scheduledPrompts: [promptB],
				scheduledPromptsTotal: 1,
			} as unknown as HostState,
		});
		await act(async () => {
			gate.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(submitted).toEqual([]);
		expect(cancelBtn.disabled).toBe(false);
	});

	it("shows read-only window copy, hides Cancel in read-only mode, collapses >3 rows and notes omitted rows", async () => {
		const now = Date.now();
		const scheduled: ScheduledPrompt[] = [
			{ id: 1, text: "First", dueAt: now + 5 * 60_000, createdAt: now },
			{ id: 2, text: "Second", dueAt: now + 10 * 60_000, createdAt: now },
			{ id: 3, text: "Third", dueAt: now + 15 * 60_000, createdAt: now },
			{ id: 4, text: "Fourth", dueAt: now + 20 * 60_000, createdAt: now },
		];
		const session = { tabId: "t2", getSnapshot: () => makeSnapshot(scheduled, { readOnly: true }), command: vi.fn() } as unknown as SessionController;

		await act(async () => {
			root.render(
				createElement(MotionProvider, null,
					createElement(TooltipProvider, null,
						createElement(QueueTray, {
							session,
							queue: [],
							scheduled,
							scheduledTotal: 54,
							readOnly: true,
							questionId: null,
							strandedImages: false,
						}),
					),
				),
			);
		});

		const tray = element.querySelector("[data-scheduled-tray]")!;
		expect(tray.textContent).toContain("54 scheduled. They run while the other omp window stays open.");
		expect(tray.querySelector('button[aria-label="Cancel scheduled prompt"]')).toBeNull();
		expect(tray.querySelectorAll("[data-scheduled-prompt]")).toHaveLength(3);
		expect(tray.querySelector("[data-scheduled-omitted]")?.textContent).toContain("50 more scheduled prompts are not shown here.");
		const moreBtn = [...tray.querySelectorAll("button")].find(btn => btn.textContent?.includes("Show 1 more"));
		expect(moreBtn).toBeDefined();

		await act(async () => { moreBtn!.click(); });
		expect(tray.querySelectorAll("[data-scheduled-prompt]")).toHaveLength(4);
	});

	it("never flashes an omitted-count notice when the last scheduled prompt exits", async () => {
		const now = Date.now();
		const prompt: ScheduledPrompt = { id: 1, text: "Final check", dueAt: now + 5 * 60_000, createdAt: now };
		const session = { tabId: "t3", getSnapshot: () => makeSnapshot([prompt]), command: vi.fn() } as unknown as SessionController;
		const renderTray = (scheduled: readonly ScheduledPrompt[], scheduledTotal: number) =>
			createElement(MotionProvider, null,
				createElement(TooltipProvider, null,
					createElement(QueueTray, {
						session,
						queue: [],
						scheduled,
						scheduledTotal,
						questionId: null,
						strandedImages: false,
					}),
				),
			);

		await act(async () => { root.render(renderTray([prompt], 1)); });
		expect(element.querySelector("[data-scheduled-omitted]")).toBeNull();

		// Clearing the last prompt must not flash "1 more scheduled prompt is not shown here."
		await act(async () => { root.render(renderTray([], 0)); });
		expect(element.querySelector("[data-scheduled-omitted]")).toBeNull();
	});

	it("closes cleanly when an empty-row truncated scheduled state clears back to zero", async () => {
		const session = { tabId: "t4", getSnapshot: () => makeSnapshot([]), command: vi.fn() } as unknown as SessionController;
		const renderTray = (scheduledTotal: number) =>
			createElement(MotionProvider, null,
				createElement(TooltipProvider, null,
					createElement(QueueTray, {
						session,
						queue: [],
						scheduled: [],
						scheduledTotal,
						questionId: null,
						strandedImages: false,
					}),
				),
			);

		await act(async () => { root.render(renderTray(3)); });
		expect(element.querySelector("[data-scheduled-omitted]")?.textContent).toContain("3 more scheduled prompts are not shown here.");
		await act(async () => { root.render(renderTray(0)); });
		await vi.waitFor(() => expect(element.querySelector("[data-scheduled-tray]")).toBeNull(), { timeout: 2_000 });
	});
});
