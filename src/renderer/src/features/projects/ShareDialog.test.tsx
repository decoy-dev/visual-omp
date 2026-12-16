// @vitest-environment happy-dom
import { act, createElement, Profiler, type PropsWithChildren } from "react";
import { createRoot, type Root } from "react-dom/client";
import type * as MotionModule from "motion/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Participant } from "@oh-my-pi/pi-wire";
import type { SessionController, SessionView } from "@/state/session";
import { TooltipProvider } from "@/ui/Tooltip";
import { i18n } from "../../i18n";

const fake = vi.hoisted(() => {
	Object.assign(window, {
		vomp: {
			platform: "darwin",
			on: () => () => {},
			invoke: vi.fn(async () => ({ phase: "stopped" })),
		},
	});
	return {
		controller: null as SessionController | null,
	};
});

vi.mock("motion/react", async importOriginal => {
	const actual = await importOriginal<typeof MotionModule>();
	const { createElement } = await import("react");
	const tag = (name: string) => ({ children, initial, animate, exit, transition, layout, layoutDependency, layoutId, variants, custom, ...props }: PropsWithChildren<Record<string, unknown>>) => createElement(name, props, children);
	return { ...actual, AnimatePresence: ({ children }: PropsWithChildren) => children, motion: { ...actual.motion, div: tag("div"), span: tag("span"), li: tag("li") }, useReducedMotionConfig: () => true };
});

vi.mock("@/state/app", () => ({
	controllerFor: () => fake.controller,
	focusedTabId: () => "tab-share",
	useApp: (select: (state: { tabs: unknown[] }) => unknown) => select({ tabs: [] }),
}));

import { ShareDialog } from "./ShareDialog";

let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
	await i18n.loadNamespaces("projectDetails");
});

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	Object.assign(window, {
		vomp: {
			platform: "darwin",
			on: () => () => {},
			invoke: vi.fn(async () => ({ phase: "stopped" })),
		},
	});
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	fake.controller = null;
	vi.restoreAllMocks();
});

describe("ShareDialog narrow selector", () => {
	it("updates immediately when controller.sessionFile resolves via empty-patch snapshot and ignores identical GuestClient state frames", async () => {
		const listeners = new Set<() => void>();
		let sessionFile: string | null = null;
		let currentView = {
			mode: "live",
			host: { hostId: "host-1", generation: 1 },
			guest: {
				phase: "live",
				state: {
					participants: [
						{ name: "omp", role: "host" },
						{ name: "Alice", role: "guest", readOnly: false },
					] as Participant[],
				},
			},
		} as unknown as SessionView;
		const emit = (next: SessionView) => {
			currentView = next;
			for (const listener of [...listeners]) listener();
		};
		const controller = {
			tabId: "tab-share",
			projectPath: "/project",
			get sessionFile() { return sessionFile; },
			subscribe: (listener: () => void) => {
				listeners.add(listener);
				return () => { listeners.delete(listener); };
			},
			getSnapshot: () => currentView,
		} as unknown as SessionController;
		fake.controller = controller;

		let commits = 0;
		await act(async () => {
			root.render(
				createElement(
					TooltipProvider,
					null,
					createElement(
						Profiler,
						{ id: "ShareDialog", onRender: () => { commits++; } },
						createElement(ShareDialog, { props: { tabId: "tab-share", tab: "link" }, close: vi.fn() }),
					),
				),
			);
		});
		const commitsBeforeFrames = commits;
		expect(commitsBeforeFrames).toBeGreaterThan(0);
		const textBeforeFile = document.body.textContent ?? "";

		// 1. Repeated GuestClient state frames with freshly allocated participants arrays holding identical values -> 0 re-renders.
		for (let i = 0; i < 6; i++) {
			await act(async () => {
				emit({
					...currentView,
					guest: {
						...currentView.guest!,
						state: {
							participants: [
								{ name: "omp", role: "host" },
								{ name: "Alice", role: "guest", readOnly: false },
							],
						},
					},
				} as unknown as SessionView);
			});
		}
		expect(commits).toBe(commitsBeforeFrames);

		// 2. Resolve controller.sessionFile via SessionController.#set({}) (new view object reference, same fields) -> immediate re-render.
		sessionFile = "/sessions/new-chat.jsonl";
		await act(async () => {
			emit({ ...currentView });
		});
		expect(commits).toBeGreaterThan(commitsBeforeFrames);
		expect(document.body.textContent ?? "").not.toBe(textBeforeFile);
		const commitsAfterFile = commits;

		// 3. Adding a participant triggers an immediate re-render.
		await act(async () => {
			emit({
				...currentView,
				guest: {
					...currentView.guest!,
					state: {
						participants: [
							{ name: "omp", role: "host" },
							{ name: "Alice", role: "guest", readOnly: false },
							{ name: "Bob", role: "guest", readOnly: true },
						],
					},
				},
			} as unknown as SessionView);
		});
		expect(commits).toBeGreaterThan(commitsAfterFile);
	});
});
