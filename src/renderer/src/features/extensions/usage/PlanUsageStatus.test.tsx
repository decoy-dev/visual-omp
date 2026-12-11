// @vitest-environment happy-dom
import { act, createElement, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GuestProgress } from "../../../collab/lib/client";
import type { SessionController, SessionView } from "../../../state/session";
import { TooltipProvider } from "../../../ui/Tooltip";
import "../../../i18n";

const fake = vi.hoisted(() => ({
	snapshot: {
		generatedAt: Date.now(),
		reports: [
			{
				provider: "anthropic",
				accountId: "a1",
				fetchedAt: Date.now(),
				limits: [
					{
						id: "anthropic-5h",
						label: "5h",
						scope: { provider: "anthropic", shared: true },
						window: { id: "5h", label: "5h", durationMs: 5 * 3_600_000, resetsAt: Date.now() + 3_600_000 },
						amount: { used: 40, limit: 100, remaining: 60, unit: "percent" },
						status: "ok",
					},
				],
			},
			{
				provider: "openai",
				accountId: "o1",
				fetchedAt: Date.now(),
				limits: [
					{
						id: "openai-5h",
						label: "5h",
						scope: { provider: "openai", shared: true },
						window: { id: "5h", label: "5h", durationMs: 5 * 3_600_000, resetsAt: Date.now() + 3_600_000 },
						amount: { used: 25, limit: 100, remaining: 75, unit: "percent" },
						status: "ok",
					},
				],
			},
		],
		accountsWithoutUsage: [],
		disabledCredentials: [],
		capacity: {},
	},
	refreshUsageLimits: vi.fn(async () => {}),
}));

vi.mock("./limitsStore", () => ({
	useUsageLimits: () => fake.snapshot,
	refreshUsageLimits: fake.refreshUsageLimits,
}));

import { PlanUsageStatus } from "./PlanUsageStatus";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.restoreAllMocks();
});

function makeProgress(id: string, status: string, resolvedModel: string, toolCount: number): GuestProgress {
	return {
		index: 0,
		agent: "task",
		task: "Build",
		receivedAt: Date.now(),
		progress: { id, status, resolvedModel, toolCount, durationMs: toolCount * 100 },
	} as unknown as GuestProgress;
}

describe("PlanUsageStatus narrow structural model selector", () => {
	it("incurs zero re-renders on fresh GuestClient state frames with identical model primitives and non-model progress ticks, and re-renders on model changes", async () => {
		const listeners = new Set<() => void>();
		let currentView = {
			mode: "live",
			readOnly: false,
			history: null,
			guest: {
				phase: "live",
				state: {
					model: { provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
					contextUsage: { percent: 30 },
				},
				progress: new Map([["h1", makeProgress("h1", "running", "anthropic/claude-sonnet-4-6:high", 1)]]),
			},
		} as unknown as SessionView;
		const emit = (next: SessionView) => {
			currentView = next;
			for (const listener of [...listeners]) listener();
		};
		const session = {
			tabId: "tab-usage",
			projectPath: "/project",
			subscribe: (listener: () => void) => {
				listeners.add(listener);
				return () => { listeners.delete(listener); };
			},
			getSnapshot: () => currentView,
		} as unknown as SessionController;

		let commits = 0;
		const onRender = () => { commits++; };

		await act(async () => {
			root.render(
				createElement(
					TooltipProvider,
					null,
					createElement(Profiler, { id: "PlanUsageStatus", onRender }, createElement(PlanUsageStatus, { session, projectPath: "/project" })),
				),
			);
		});
		const baselineCommits = commits;
		expect(container.querySelectorAll('[role="meter"]')).toHaveLength(1);

		// 1. Fresh GuestClient state frames with freshly allocated state and model objects holding identical primitives.
		for (let i = 0; i < 8; i++) {
			await act(async () => {
				emit({
					...currentView,
					guest: {
						...currentView.guest!,
						state: {
							model: { provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
							contextUsage: { percent: 30 + i },
						},
					},
				} as unknown as SessionView);
			});
		}
		expect(commits).toBe(baselineCommits);

		// 2. Non-model subagent progress ticks (new Map + updated toolCount/durationMs, unchanged status and resolvedModel).
		for (let tick = 2; tick <= 6; tick++) {
			await act(async () => {
				emit({
					...currentView,
					guest: {
						...currentView.guest!,
						progress: new Map([["h1", makeProgress("h1", "running", "anthropic/claude-sonnet-4-6:high", tick)]]),
					},
				} as unknown as SessionView);
			});
		}
		expect(commits).toBe(baselineCommits);

		// 3. Subagent starts using a new provider/model -> must re-render immediately.
		await act(async () => {
			emit({
				...currentView,
				guest: {
					...currentView.guest!,
					progress: new Map([
						["h1", makeProgress("h1", "running", "anthropic/claude-sonnet-4-6:high", 7)],
						["h2", makeProgress("h2", "running", "openai/gpt-5:medium", 1)],
					]),
				},
			} as unknown as SessionView);
		});
		expect(commits).toBeGreaterThan(baselineCommits);
		expect(container.querySelectorAll('[role="meter"]')).toHaveLength(2);
		const afterSubagentCommits = commits;

		// 4. Chat model switches -> must re-render immediately.
		await act(async () => {
			emit({
				...currentView,
				guest: {
					...currentView.guest!,
					state: {
						model: { provider: "openai", id: "gpt-5", name: "GPT-5" },
						contextUsage: { percent: 40 },
					},
				},
			} as unknown as SessionView);
		});
		expect(commits).toBeGreaterThan(afterSubagentCommits);
	});
});
