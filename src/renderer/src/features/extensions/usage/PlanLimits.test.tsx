// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageLimitsSnapshot } from "@shared/contracts/usage";
import { TooltipProvider } from "../../../ui/Tooltip";
import "../../../i18n";

const fake = vi.hoisted(() => ({
	snapshot: null as UsageLimitsSnapshot | null,
	refreshUsageLimits: vi.fn(async () => {}),
	checkUsageLimits: vi.fn(async () => null),
}));

vi.mock("./limitsStore", () => ({
	useUsageLimits: () => fake.snapshot,
	useUsageLimitsStatus: () => ({ checking: false, error: null }),
	refreshUsageLimits: fake.refreshUsageLimits,
	checkUsageLimits: fake.checkUsageLimits,
}));

import { PlanLimitsSection } from "./PlanLimits";
import { useUsageView } from "./viewStore";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	useUsageView.setState({ expanded: new Set(["openai-codex", "stencil", "devin"]) });
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.restoreAllMocks();
});

describe("PlanLimitsSection omp 19.9.0 display", () => {
	it("shows purchased credits separately from saved resets, preserves Stencil media budget, and labels Devin ACU and Spend", async () => {
		const now = Date.now();
		fake.snapshot = {
			generatedAt: now,
			reports: [
				{
					provider: "openai-codex",
					fetchedAt: now,
					metadata: { email: "dev@example.com", accountId: "c1" },
					limits: [
						{
							id: "openai-codex:7d",
							label: "7 days",
							scope: { provider: "openai-codex", windowId: "7d", shared: true },
							window: { id: "7d", label: "7 days", durationMs: 7 * 86_400_000, resetsAt: now + 3_600_000 },
							amount: { used: 100, limit: 100, remaining: 0, usedFraction: 1, unit: "percent" },
							status: "exhausted",
						},
					],
					credits: { balance: "1234.5", unit: "credits", hasCredits: true, funding: "credits" },
					resetCredits: { availableCount: 2, redeemableCount: 1 },
				},
				{
					provider: "stencil",
					fetchedAt: now,
					metadata: { email: "pass@example.com" },
					limits: [
						{
							id: "stencil:5h",
							label: "omp pass",
							scope: { provider: "stencil", windowId: "5h", shared: true },
							window: { id: "5h", label: "5 Hour", durationMs: 5 * 3_600_000, resetsAt: now + 3_600_000 },
							amount: { usedFraction: 0.2, unit: "percent" },
							status: "ok",
						},
						{
							id: "stencil:30d",
							label: "omp pass media",
							scope: { provider: "stencil", windowId: "30d", tier: "media" },
							window: { id: "30d", label: "30 Day", durationMs: 30 * 86_400_000, resetsAt: now + 86_400_000 },
							amount: { usedFraction: 0.95, unit: "percent" },
							status: "exhausted",
						},
					],
				},
				{
					provider: "devin",
					fetchedAt: now,
					metadata: { email: "team@example.com", accountId: "d1" },
					limits: [
						{
							id: "devin:acu",
							label: "ACU",
							scope: { provider: "devin", windowId: "monthly", tier: "Enterprise" },
							window: { id: "monthly", label: "Plan Period", durationMs: 30 * 86_400_000, resetsAt: now + 86_400_000 },
							amount: { used: 40, limit: 100, remaining: 60, usedFraction: 0.4, unit: "credits" },
							status: "ok",
						},
						{
							id: "devin:dollars",
							label: "Spend",
							scope: { provider: "devin", windowId: "monthly", tier: "Enterprise" },
							window: { id: "monthly", label: "Plan Period", durationMs: 30 * 86_400_000, resetsAt: now + 86_400_000 },
							amount: { used: 250, limit: 1000, remaining: 750, usedFraction: 0.25, unit: "usd" },
							status: "ok",
						},
					],
				},
			],
			accountsWithoutUsage: [],
			disabledCredentials: [],
			capacity: {},
		};

		await act(async () => {
			root.render(createElement(TooltipProvider, null, createElement(PlanLimitsSection)));
		});

		const text = container.textContent ?? "";
		expect(text).toContain("Purchased credits");
		expect(text).toContain("1,234.5 credits · paying for requests");
		expect(text).toContain("2 saved resets");
		expect(text).toContain("Spend a reset");
		expect(text).toContain("1,234.5 credits · paying");
		expect(text).toContain("30-day limit");
		expect(text).toContain("Media");
		expect(text).toContain("Enterprise, ACU");
		expect(text).toContain("Enterprise, Spend (USD)");

		// Collapsed Stencil row binds 5h, not the exhausted 30d media budget, while surfacing the alert.
		await act(async () => {
			useUsageView.setState({ expanded: new Set() });
		});
		const collapsed = container.textContent ?? "";
		expect(collapsed).toContain("5-hour limit");
		expect(collapsed).toContain("30-day limit, Media · pass@example.com: Limit reached, 95% used");
		expect(collapsed).toContain("dev@example.com: 1,234.5 credits · paying for requests");
	});
});
