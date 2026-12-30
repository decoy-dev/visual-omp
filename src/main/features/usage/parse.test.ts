import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ClientUsageSchema, parseResetListing, UsageHistorySchema, UsageLimitsSnapshotSchema, UsageStatsSchema, usageArgv } from "./parse";

/** Real omp v18.4.4 outputs with account identities and folder names redacted. */
const fixture = (name: string): unknown => JSON.parse(readFileSync(join(__dirname, "fixtures", name), "utf8"));

describe("omp usage --json", () => {
	const snapshot = UsageLimitsSnapshotSchema.parse(fixture("usage-limits.json"));

	it("keeps every provider report with its limit windows", () => {
		expect(snapshot.reports.map(report => report.provider)).toEqual(["kimi-code", "openai-codex", "anthropic"]);
		const anthropic = snapshot.reports.find(report => report.provider === "anthropic");
		expect(anthropic?.limits.map(limit => limit.id)).toEqual([
			"anthropic:5h",
			"anthropic:7d",
			"anthropic:7d:fable",
			"anthropic:extra",
		]);
		const fiveHour = anthropic?.limits[0];
		expect(fiveHour?.window).toEqual({ id: "5h", label: "5 Hour", durationMs: 18_000_000, resetsAt: 1790802600000 });
		expect(fiveHour?.amount).toMatchObject({ unit: "percent", usedFraction: 0.29, limit: 100 });
		expect(anthropic?.limits[3]).toMatchObject({ status: "exhausted", amount: { unit: "usd" } });
	});

	it("parses banked reset credits and pooled capacity", () => {
		const anthropic = snapshot.reports.find(report => report.provider === "anthropic");
		expect(anthropic?.resetCredits?.redeemableCount).toBe(1);
		expect(anthropic?.resetCredits?.credits?.[0]?.clears).toContain("anthropic:7d");
		expect(anthropic?.resetCredits?.credits?.[0]?.usedFractions?.["anthropic:5h"]).toBe(0.24);
		const codex = snapshot.reports.find(report => report.provider === "openai-codex");
		expect(codex?.resetCredits?.availableCount).toBe(2);
		expect(snapshot.capacity.anthropic?.find(stat => stat.meter === "fable")).toMatchObject({ window: "7d", accounts: 1 });
	});

	it("degrades unknown units and statuses instead of rejecting the report", () => {
		const raw = JSON.parse(JSON.stringify(fixture("usage-limits.json")));
		raw.reports[0].limits[0].amount.unit = "gigawatts";
		raw.reports[0].limits[0].status = "melting";
		const degraded = UsageLimitsSnapshotSchema.parse(raw).reports[0]?.limits[0];
		expect(degraded?.amount.unit).toBe("unknown");
		expect(degraded?.status).toBe("unknown");
	});

	it("retains account policy diagnostics for reported and unavailable accounts", () => {
		const policy = { priority: 4, reservePct: 15, reserveSource: "override", state: "inside-reserve", remainingPct: 9, reclaimAbovePct: 30 };
		const raw = JSON.parse(JSON.stringify(fixture("usage-limits.json")));
		raw.reports[0].policy = policy;
		raw.accountsWithoutUsage = [{ provider: "anthropic", type: "oauth", email: "unknown@example.com", policy: { ...policy, state: "unknown", remainingPct: undefined } }];
		const parsed = UsageLimitsSnapshotSchema.parse(raw);
		expect(parsed.reports[0]?.policy).toEqual(policy);
		expect(parsed.accountsWithoutUsage[0]?.policy).toMatchObject({ state: "unknown", priority: 4, reservePct: 15 });
	});

	it("retains omp 18.18.7 LiteLLM key and user USD budgets from an isolated loopback gateway", () => {
		const parsed = UsageLimitsSnapshotSchema.parse(fixture("usage-litellm-18.18.7.json"));
		expect(parsed.reports).toHaveLength(1);
		expect(parsed.reports[0]).toMatchObject({ provider: "fixture-budget", metadata: { accountId: "fixture-user", email: "fixture@example.invalid" } });
		expect(parsed.reports[0]?.limits).toMatchObject([
			{ id: "fixture-budget:key:budget", label: "Key budget", amount: { unit: "usd", used: 25, limit: 100, usedFraction: 0.25 } },
			{ id: "fixture-budget:user:budget", label: "User budget", amount: { unit: "usd", used: 75, limit: 200, usedFraction: 0.375 } },
		]);
	});
});

describe("omp usage --history / clients --json", () => {
	it("parses history snapshots with and without optional identity/reset fields", () => {
		const history = UsageHistorySchema.parse(fixture("usage-history.json"));
		expect(history.entries.length).toBeGreaterThan(0);
		expect(history.entries.some(entry => entry.resetsAt === undefined)).toBe(true);
		expect(history.entries.some(entry => entry.email === undefined)).toBe(true);
		expect(history.entries.every(entry => entry.recordedAt >= history.sinceMs)).toBe(true);
	});

	it("parses an empty client usage report", () => {
		expect(ClientUsageSchema.parse(fixture("usage-clients.json")).clients).toEqual([]);
	});
});

describe("omp stats --json", () => {
	it("parses aggregates and series", () => {
		const stats = UsageStatsSchema.parse(fixture("stats.json"));
		expect(stats.overall.totalRequests).toBe(1389);
		expect(stats.byModel.map(model => model.model)).toContain("claude-opus-5-5");
		expect(stats.byAgentType.map(row => row.agentType)).toEqual(["main", "subagent"]);
		expect(stats.costSeries[0]).toMatchObject({ provider: "anthropic", costCacheRead: expect.any(Number) });
	});

	it("accepts the null averages omp reports for a range without timed requests", () => {
		const raw = JSON.parse(JSON.stringify(fixture("stats.json")));
		raw.overall = { ...raw.overall, avgDuration: null, avgTtft: null, avgTokensPerSecond: null };
		expect(UsageStatsSchema.parse(raw).overall.avgTtft).toBeNull();
	});
});

describe("usageArgv", () => {
	it("passes provider/redact and whole positive days", () => {
		expect(usageArgv(["usage", "--history", "--json"], { provider: "anthropic", redact: true, days: 2.2 })).toEqual([
			"usage",
			"--history",
			"--json",
			"--provider",
			"anthropic",
			"--redact",
			"--days",
			"3",
		]);
	});

	it("drops invalid days so omp applies its default window", () => {
		for (const days of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(usageArgv(["usage", "clients", "--json"], { days })).toEqual(["usage", "clients", "--json"]);
		}
	});
});

describe("omp usage reset --json", () => {
	const listing = fixture("usage-reset.json");
	const { readable, accounts } = parseResetListing(listing);

	it("retains targets, structured identities, counts and expiry", () => {
		expect(readable).toBe(true);
		expect(accounts).toHaveLength(4);
		expect(accounts[0]).toMatchObject({
			provider: "openai-codex", credentialId: 4, email: "user1@example.com",
			label: "user1@example.com · self_serve_business_prolite",
			savedCount: 3, usableCount: 3, expiresAt: "2026-10-22T20:27:34.150512Z", unavailable: null,
		});
		expect(accounts[1]).toMatchObject({ credentialId: 6, orgId: "org-2", orgName: "Example Org 2" });
	});

	it("retains provider reasons and distinguishes unreadable account counts", () => {
		expect(accounts[2]).toMatchObject({ credentialId: 9, savedCount: 1, usableCount: 0, unavailable: "the provider did not identify a grant that can be safely spent" });
		expect(accounts[3]).toMatchObject({ credentialId: 12, label: "account-12", savedCount: null, usableCount: null, unavailable: "token refresh failed" });
	});

	it("accepts an understood empty listing", () => {
		expect(parseResetListing({ generatedAt: 1, accounts: [] })).toEqual({ readable: true, accounts: [] });
	});

	it("fails closed on malformed or partly readable JSON data", () => {
		for (const invalid of [null, "", { accounts: [] }, { generatedAt: 1, accounts: [{}] }]) {
			expect(parseResetListing(invalid)).toEqual({ readable: false, accounts: [] });
		}
		for (const credentialId of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "4"]) {
			const raw = JSON.parse(JSON.stringify(listing));
			raw.accounts[1].credentialId = credentialId;
			expect(parseResetListing(raw)).toEqual({ readable: false, accounts: [] });
		}
	});

	it("parses stencil (omp pass) usage reports and saved reset accounts", () => {
		const snapshot = UsageLimitsSnapshotSchema.parse({
			generatedAt: 1,
			reports: [{
				provider: "stencil",
				fetchedAt: 1,
				metadata: { accountId: "pass-user-1", email: "pass@example.com" },
				limits: [{
					id: "stencil:pass",
					label: "omp pass",
					scope: { provider: "stencil", tier: "standard" },
					window: { id: "monthly", label: "Monthly", durationMs: 2_592_000_000, resetsAt: 1791000000000 },
					amount: { unit: "percent", used: 12, limit: 100, remaining: 88, usedFraction: 0.12 },
					status: "ok",
				}],
				resetCredits: { availableCount: 2, redeemableCount: 2 },
			}],
			accountsWithoutUsage: [],
			disabledCredentials: [],
			capacity: {},
		});
		expect(snapshot.reports[0]).toMatchObject({ provider: "stencil", limits: [{ id: "stencil:pass" }] });

		const reset = parseResetListing({
			generatedAt: 1,
			accounts: [{
				provider: "stencil",
				credentialId: 11,
				email: "pass@example.com",
				availableCount: 2,
				redeemableCount: 2,
				soonestExpiry: "2026-12-31T00:00:00Z",
			}],
		});
		expect(reset).toMatchObject({
			readable: true,
			accounts: [{
				provider: "stencil",
				credentialId: 11,
				label: "pass@example.com",
				savedCount: 2,
				usableCount: 2,
				expiresAt: "2026-12-31T00:00:00Z",
				unavailable: null,
			}],
		});
	});

	it("parses neuralwatt kWh energy quotas, negative USD balance, and limit/report notes", () => {
		const snapshot = UsageLimitsSnapshotSchema.parse({
			generatedAt: 1,
			reports: [{
				provider: "neuralwatt",
				fetchedAt: 1,
				notes: ["Metered this month: $4.20 · 0.375 kWh"],
				limits: [
					{
						id: "neuralwatt:daily-free",
						label: "Daily free",
						scope: { provider: "neuralwatt" },
						window: { id: "1d", label: "Daily free", durationMs: 86_400_000, resetsAt: 1791000000000 },
						amount: { used: 0.0875, limit: 0.1, remaining: 0.0125, usedFraction: 0.875, unit: "kwh" },
						status: "warning",
						notes: ["Last 14 days (last seen): ·············▇█ (○ zero, · no data)"],
					},
					{
						id: "neuralwatt:subscription",
						label: "Subscription",
						scope: { provider: "neuralwatt" },
						window: { id: "plan", label: "Subscription", resetsAt: 1793000000000 },
						amount: { used: 12.5, limit: 10, remaining: -2.5, unit: "kwh" },
						status: "warning",
					},
					{
						id: "neuralwatt:credits",
						label: "API credits",
						scope: { provider: "neuralwatt" },
						amount: { used: 11.5, limit: 10, remaining: -1.5, unit: "usd" },
						status: "exhausted",
					},
				],
			}],
			accountsWithoutUsage: [],
			disabledCredentials: [],
			capacity: {},
		});
		expect(snapshot.reports[0]?.limits.map(limit => limit.amount.unit)).toEqual(["kwh", "kwh", "usd"]);
		expect(snapshot.reports[0]?.limits[2]?.amount.remaining).toBe(-1.5);
		expect(snapshot.reports[0]?.notes).toEqual(["Metered this month: $4.20 · 0.375 kWh"]);
	});

	it("parses fireworks-nexus reports, over-100% usedFraction, and reset credits with nextCreditId", () => {
		const snapshot = UsageLimitsSnapshotSchema.parse({
			generatedAt: 1,
			reports: [{
				provider: "fireworks-nexus",
				fetchedAt: 1,
				metadata: { accountId: "accounts/acme/users/dev", email: "dev@example.com", subscriptionPlan: "Ultra" },
				limits: [
					{
						id: "fireworks-nexus:5h",
						label: "5-hour window",
						scope: { provider: "fireworks-nexus", windowId: "5h", shared: true },
						window: { id: "5h", label: "5 Hour", durationMs: 18_000_000, resetsAt: 1791000000000 },
						amount: { used: 107, limit: 100, remaining: 0, usedFraction: 1.07, unit: "percent" },
						status: "exhausted",
					},
					{
						id: "fireworks-nexus:monthly",
						label: "Monthly limit",
						scope: { provider: "fireworks-nexus", windowId: "monthly", shared: true },
						window: { id: "monthly", label: "Monthly", durationMs: 2_592_000_000, resetsAt: 1793000000000 },
						amount: { used: 40, limit: 100, remaining: 60, usedFraction: 0.4, unit: "percent" },
						status: "ok",
					},
				],
			}],
			accountsWithoutUsage: [],
			disabledCredentials: [],
			capacity: {},
		});
		expect(snapshot.reports[0]).toMatchObject({
			provider: "fireworks-nexus",
			metadata: { subscriptionPlan: "Ultra" },
			limits: [{ amount: { usedFraction: 1.07 } }, { amount: { usedFraction: 0.4 } }],
		});

		const reset = parseResetListing({
			generatedAt: 1,
			accounts: [{
				provider: "anthropic",
				credentialId: 5,
				email: "dev@example.com",
				availableCount: 2,
				redeemableCount: 1,
				nextCreditId: "grant-5h",
				credits: [
					{ id: "grant-5h", title: "5h reset", clears: ["anthropic:5h"], usable: true, status: "available", remainingCount: 1 },
					{ id: "grant-7d", title: "7d reset", clears: ["anthropic:7d"], usable: false, status: "available", remainingCount: 1 },
				],
			}],
		});
		expect(reset).toMatchObject({
			readable: true,
			accounts: [{
				provider: "anthropic",
				credentialId: 5,
				nextCreditId: "grant-5h",
				credits: [
					{ id: "grant-5h", clears: ["anthropic:5h"], usable: true },
					{ id: "grant-7d", clears: ["anthropic:7d"], usable: false },
				],
			}],
		});
	});

	it("parses omp 19.9.0 purchased credits with all funding verdicts and null balances", () => {
		const baseReport = (credits: unknown) => ({
			generatedAt: 1,
			reports: [{
				provider: "openai-codex",
				fetchedAt: 1,
				limits: [{
					id: "openai-codex:7d",
					label: "7 days",
					scope: { provider: "openai-codex", windowId: "7d", shared: true },
					amount: { usedFraction: 1, unit: "percent" },
					status: "exhausted",
				}],
				credits,
			}],
			accountsWithoutUsage: [],
			disabledCredentials: [],
			capacity: {},
		});

		const fullCredits = {
			balance: "1234.56",
			unit: "credits",
			hasCredits: true,
			unlimited: false,
			overageLimitReached: false,
			spendCapReached: false,
			includedUsageAllowed: false,
			funding: "credits",
		};
		expect(UsageLimitsSnapshotSchema.parse(baseReport(fullCredits)).reports[0]?.credits).toEqual(fullCredits);

		for (const funding of ["included", "credits", "blocked", "unknown"] as const) {
			const parsed = UsageLimitsSnapshotSchema.parse(baseReport({ balance: null, unit: "credits", funding }));
			expect(parsed.reports[0]?.credits).toEqual({ balance: null, unit: "credits", funding });
		}
	});

	it("degrades malformed credits objects to undefined instead of rejecting the report", () => {
		const malformedCases: unknown[] = [
			null,
			"100",
			{ balance: 100, unit: "credits", funding: "credits" },
			{ balance: "100", unit: "usd", funding: "credits" },
			{ balance: "100", unit: "credits", funding: "future-verdict" },
			{ balance: "100", unit: "credits", hasCredits: "yes", funding: "credits" },
			{},
		];
		for (const credits of malformedCases) {
			const parsed = UsageLimitsSnapshotSchema.parse({
				generatedAt: 1,
				reports: [{
					provider: "openai-codex",
					fetchedAt: 1,
					limits: [{
						id: "openai-codex:7d",
						label: "7 days",
						scope: { provider: "openai-codex", windowId: "7d", shared: true },
						amount: { usedFraction: 0.4, unit: "percent" },
						status: "ok",
					}],
					credits,
				}],
				accountsWithoutUsage: [],
				disabledCredentials: [],
				capacity: {},
			});
			expect(parsed.reports[0]?.limits).toHaveLength(1);
			expect(parsed.reports[0]?.credits).toBeUndefined();
		}
	});
});
