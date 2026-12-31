import type { SessionEntry } from "@oh-my-pi/pi-wire";
import { describe, expect, it } from "vitest";
import { MEDIA_USAGE_TIER, type UsageCredits, type UsageLimit, type UsageLimitsSnapshot, type UsageReport } from "@shared/contracts/usage";
import realSnapshot from "../../../../../main/features/usage/fixtures/usage-limits.json";
import litellmSnapshot from "../../../../../main/features/usage/fixtures/usage-litellm-18.18.7.json";
import { chatModel, formatPurchasedCredits, limitApplies, modelsInUse, parseModelSelector, parseWindowDuration, planLimits, planUsage, providerName, providerSummary, rememberModels, type SeenModels, soonestExpiry, summarizeUsageCredits, withSeenProviders } from "./planUsage";
import { formatBarlessAmount } from "./PlanLimits";
import { i18n } from "@/i18n";

/** Real `omp usage --json` output: Kimi, Codex and one Claude account with a Fable tier row and spent extra usage. */
const fixture = realSnapshot as unknown as UsageLimitsSnapshot;

const opus = { provider: "anthropic", modelId: "claude-opus-5-5" };

function limit(id: string, fraction: number, patch: Partial<UsageLimit> = {}): UsageLimit {
	const durationMs = id.endsWith("5h") ? 18_000_000 : 604_800_000;
	return {
		id,
		label: id,
		scope: { provider: id.split(":")[0]!, shared: true },
		window: { id: id.split(":")[1]!, label: id, durationMs, resetsAt: 1_000 },
		amount: { usedFraction: fraction, unit: "percent" },
		status: "ok",
		...patch,
	};
}

function snapshot(reports: UsageReport[], capacity: UsageLimitsSnapshot["capacity"] = {}): UsageLimitsSnapshot {
	return { generatedAt: 0, reports, accountsWithoutUsage: [], disabledCredentials: [], capacity };
}

const report = (provider: string, limits: UsageLimit[], fetchedAt = 10): UsageReport => ({ provider, fetchedAt, limits });

it("keeps LiteLLM key and user budgets distinct when their window durations match", () => {
	const limits = planLimits(litellmSnapshot as UsageLimitsSnapshot);
	expect(limits).toHaveLength(1);
	expect(limits[0]?.provider).toBe("fixture-budget");
	expect(limits[0]?.accounts[0]).toMatchObject({
		name: "fixture@example.invalid",
		rows: [
			{ id: "fixture-budget:key:budget", qualifier: "Key budget", fraction: 0.25 },
			{ id: "fixture-budget:user:budget", qualifier: "User budget", fraction: 0.375 },
		],
	});
});

describe("parseModelSelector", () => {
	it("splits provider and model, dropping a thinking level and a route", () => {
		expect(parseModelSelector("anthropic/claude-opus-5-5:high")).toEqual(opus);
		expect(parseModelSelector("openai-codex/gpt-5.6-luna@azure:low")).toEqual({ provider: "openai-codex", modelId: "gpt-5.6-luna" });
	});

	it("keeps namespaced ids and non-thinking suffixes", () => {
		expect(parseModelSelector("openrouter/anthropic/claude-x:free")).toEqual({ provider: "openrouter", modelId: "anthropic/claude-x:free" });
	});

	it("rejects selectors without a provider", () => {
		expect(parseModelSelector("claude-opus-5-5")).toBeNull();
		expect(parseModelSelector("/claude")).toBeNull();
	});
});

describe("modelsInUse", () => {
	it("lists the chat model, then running subagents' models once each", () => {
		const models = modelsInUse(opus, [
			{ status: "running", resolvedModel: "openai-codex/gpt-5.6-luna:medium" },
			{ status: "pending", resolvedModel: "anthropic/claude-opus-5-5" },
			{ status: "completed", resolvedModel: "kimi-code/kimi-k3" },
			{ status: "running" },
		]);
		expect(models).toEqual([opus, { provider: "openai-codex", modelId: "gpt-5.6-luna" }]);
	});
});

describe("providers seen this session", () => {
	const luna = { provider: "openai-codex", modelId: "gpt-5.6-luna" };
	const fable = { provider: "anthropic", modelId: "claude-fable-5" };
	const kimi = { provider: "kimi-code", modelId: "kimi-k3" };

	it("keeps a helper's provider after its progress goes away, after the chat's own providers", () => {
		let seen: SeenModels = new Map();
		seen = rememberModels(seen, [opus, luna]);
		// The Codex helper finished: only the chat's Claude model is in use now.
		expect(withSeenProviders([opus], seen)).toEqual([opus, luna]);
		// Another chat on Kimi gets focus: Kimi first, then both providers seen earlier.
		seen = rememberModels(seen, [kimi]);
		expect(withSeenProviders([kimi], seen)).toEqual([kimi, opus, luna]);
	});

	it("follows the current models of a provider in use, and keeps every model of one seen before", () => {
		const seen = rememberModels(new Map(), [opus, fable]);
		expect(withSeenProviders([fable], seen)).toEqual([fable]);
		expect(withSeenProviders([luna], seen)).toEqual([luna, opus, fable]);
	});

	it("returns the same map when nothing new is in use, so the store does not notify", () => {
		const seen = rememberModels(new Map(), [opus, luna]);
		expect(rememberModels(seen, [luna, opus])).toBe(seen);
		expect(rememberModels(seen, [fable])).not.toBe(seen);
	});
});

describe("chatModel", () => {
	const base = { parentId: null, timestamp: "2026-10-12T00:00:00Z" };
	const change = (id: string, model: string): SessionEntry => ({ ...base, id, type: "model_change", model });
	/** As omp writes it to the session file: `provider` beside `model`, which the wire type leaves out. */
	const reply = (id: string, provider: string | undefined, model: string): SessionEntry =>
		({ ...base, id, type: "message", message: { role: "assistant", content: [], provider, model, usage: {}, stopReason: "stop", timestamp: 0 } }) as unknown as SessionEntry;
	const user: SessionEntry = { ...base, id: "u", type: "message", message: { role: "user", content: "hi", timestamp: 0 } };

	it("prefers the live model", () => {
		expect(chatModel({ id: "gpt-5.6-luna", name: "GPT", provider: "openai-codex", contextWindow: null }, [change("m", "anthropic/claude-opus-5-5")])).toEqual({
			provider: "openai-codex",
			modelId: "gpt-5.6-luna",
		});
	});

	it("falls back to the saved branch's last model change, ahead of later replies", () => {
		const entries = [change("m1", "openai-codex/gpt-5.6-luna"), reply("a1", "openai-codex", "gpt-5.6-luna"), change("m2", "anthropic/claude-opus-5-5"), user, reply("a2", "kimi-code", "kimi-k3")];
		expect(chatModel(undefined, entries)).toEqual(opus);
	});

	it("uses the last assistant reply when the branch has no model change", () => {
		expect(chatModel(undefined, [reply("a1", "kimi-code", "kimi-k3"), user, reply("a2", "anthropic", "claude-opus-5-5"), user])).toEqual(opus);
		expect(chatModel(undefined, [reply("a1", undefined, "anthropic/claude-opus-5-5")])).toEqual(opus);
	});

	it("finds nothing in a branch without a model", () => {
		expect(chatModel(undefined, [user])).toBeNull();
		expect(chatModel(undefined, [])).toBeNull();
	});
});

describe("planUsage", () => {
	it("shows the shared Claude windows for an Opus chat, leaving out the Fable tier and extra usage spend", () => {
		const [claude, ...rest] = planUsage(fixture, [opus]);
		expect(rest).toEqual([]);
		expect(claude?.provider).toBe("anthropic");
		expect(claude?.accounts).toBe(1);
		expect(claude?.windows.map(window => [window.window, window.fraction])).toEqual([
			["5h", 0.29],
			["7d", 0.45],
		]);
		expect(claude?.top).toMatchObject({ window: "5h", fraction: 0.29, tone: "ok", resetsAt: 1790802600000 });
		expect(claude?.fetchedAt).toBe(1790789907366);
	});

	it("adds the Fable tier window for a Fable model and names it apart from the shared 7d window", () => {
		const [claude] = planUsage(fixture, [{ provider: "anthropic", modelId: "claude-fable-5" }]);
		expect(claude?.windows.map(window => window.window)).toEqual(["5h", "7d", "7d fable"]);
	});

	it("follows the model's provider and shows nothing for providers without a report", () => {
		expect(planUsage(fixture, [{ provider: "openai-codex", modelId: "gpt-5.6-luna" }]).map(usage => [usage.provider, usage.top.window, usage.top.fraction])).toEqual([
			["openai-codex", "7d", 0.01],
		]);
		expect(planUsage(fixture, [{ provider: "openai", modelId: "gpt-5" }])).toEqual([]);
		expect(planUsage(null, [opus])).toEqual([]);
	});

	it("keeps one item per provider in the order the models appear", () => {
		const providers = planUsage(fixture, [{ provider: "kimi-code", modelId: "kimi-k3" }, opus, { provider: "anthropic", modelId: "claude-fable-5" }]);
		expect(providers.map(usage => usage.provider)).toEqual(["kimi-code", "anthropic"]);
		expect(providers[1]?.windows).toHaveLength(3);
	});

	it("names Kimi's windows by duration and tells its two weekly meters apart by a readable label", () => {
		const [kimi] = planUsage(fixture, [{ provider: "kimi-code", modelId: "kimi-k3" }]);
		expect(kimi?.windows.map(window => [window.window, window.fraction, window.detail])).toEqual([
			["7d", 0.06, "Weekly limit"],
			["5h", 0.16, undefined],
			["7d", 0, undefined],
		]);
		expect(kimi?.top.window).toBe("5h");
	});

	it("keeps Claude's shared 7d and Fable 7d apart although they reset together", () => {
		const [claude] = planUsage(fixture, [{ provider: "anthropic", modelId: "claude-fable-5" }]);
		expect(claude?.windows.map(window => [window.window, window.fraction, window.detail])).toEqual([
			["5h", 0.29, undefined],
			["7d", 0.45, undefined],
			["7d fable", 0.22, undefined],
		]);
	});

	it("keeps independent quotas of one duration and one reset separate", () => {
		const weekly = (id: string, fraction: number, unit: UsageLimit["amount"]["unit"], label: string) =>
			limit(id, fraction, { label, window: { id: "7d", label: "7 Day", resetsAt: 1_000_000 }, amount: { usedFraction: fraction, unit } });
		const rows = (limits: UsageLimit[]) =>
			planUsage(snapshot([report("synthetic", limits)]), [{ provider: "synthetic", modelId: "s" }])[0]?.windows.map(window => [window.id, window.window, window.fraction, window.detail]);
		expect(rows([weekly("synthetic:requests", 0.1, "requests", "Weekly requests"), weekly("synthetic:usd", 0.3, "usd", "Weekly spend")])).toEqual([
			["synthetic:requests", "7d", 0.1, "Weekly requests"],
			["synthetic:usd", "7d", 0.3, "Weekly spend"],
		]);
		expect(rows([weekly("synthetic:a", 0.1, "percent", "Pro models"), weekly("synthetic:b", 0.3, "percent", "7 days")])).toEqual([
			["synthetic:a", "7d", 0.1, "Pro models"],
			["synthetic:b", "7d", 0.3, undefined],
		]);
	});

	it("falls back to the human window label, then the limit label, when no duration can be read", () => {
		const monthly = limit("cursor:usd", 0.2, { window: { id: "billing-period", label: "Billing period" } });
		const bare = limit("cursor:extra", 0.1, { window: undefined, scope: { provider: "cursor", windowId: "extra" }, label: "On-demand spend" });
		const [cursor] = planUsage(snapshot([report("cursor", [monthly, bare])]), [{ provider: "cursor", modelId: "auto" }]);
		expect(cursor?.windows.map(window => window.window)).toEqual(["Billing period", "On-demand spend"]);
	});

	it("ignores limits scoped to another model", () => {
		const scoped = (modelId: string, fraction: number) => limit(`copilot:${modelId}`, fraction, { scope: { provider: "github-copilot", modelId } });
		const data = snapshot([report("github-copilot", [limit("github-copilot:monthly", 0.1), scoped("gpt-5", 0.8), scoped("claude-opus-5-5", 0.5)])]);
		const [usage] = planUsage(data, [{ provider: "github-copilot", modelId: "claude-opus-5-5" }]);
		expect(usage?.windows.map(window => window.id)).toEqual(["github-copilot:monthly", "copilot:claude-opus-5-5"]);
		expect(usage?.top.fraction).toBe(0.5);
	});

	it("pools several accounts through omp's capacity figures", () => {
		const data = snapshot(
			[
				report("anthropic", [limit("anthropic:5h", 0.2, { window: { id: "5h", label: "5 Hour", durationMs: 18_000_000, resetsAt: 9_000 } })], 30),
				report("anthropic", [limit("anthropic:5h", 0.6, { window: { id: "5h", label: "5 Hour", durationMs: 18_000_000, resetsAt: 4_000 } })], 20),
			],
			{ anthropic: [{ window: "5h", durationMs: 18_000_000, accounts: 2, usedAccounts: 0.9, remainingAccounts: 1.1 }] },
		);
		const [claude] = planUsage(data, [opus]);
		expect(claude?.accounts).toBe(2);
		expect(claude?.top).toMatchObject({ window: "5h", fraction: 0.45, resetsAt: 4_000 });
		expect(claude?.fetchedAt).toBe(20);
	});

	it("matches pooled capacity by meter and averages when omp reports no bucket", () => {
		const fable = { scope: { provider: "anthropic", tier: "fable" } };
		const data = snapshot([report("anthropic", [limit("anthropic:7d", 0.2), limit("anthropic:7d:fable", 0.4, fable)]), report("anthropic", [limit("anthropic:7d", 0.6), limit("anthropic:7d:fable", 0.8, fable)])], {
			anthropic: [
				{ window: "7d", durationMs: 604_800_000, accounts: 2, usedAccounts: 1.0, remainingAccounts: 1 },
				{ window: "7d", durationMs: 604_800_000, meter: "fable", accounts: 2, usedAccounts: 1.6, remainingAccounts: 0.4 },
			],
		});
		const fableModel = [{ provider: "anthropic", modelId: "claude-fable-5" }];
		expect(planUsage(data, fableModel)[0]?.windows.map(window => window.fraction)).toEqual([0.5, 0.8]);
		const averaged = planUsage({ ...data, capacity: {} }, fableModel)[0]?.windows.map(window => window.fraction) ?? [];
		expect(averaged[0]).toBeCloseTo(0.4);
		expect(averaged[1]).toBeCloseTo(0.6);
	});

	it("never lends a Claude window another meter's bucket: a missing bucket falls back to the mean", () => {
		const fable = { scope: { provider: "anthropic", tier: "fable" } };
		const reports = [report("anthropic", [limit("anthropic:7d", 0.2), limit("anthropic:7d:fable", 0.4, fable)]), report("anthropic", [limit("anthropic:7d", 0.6), limit("anthropic:7d:fable", 0.8, fable)])];
		const shared = { window: "7d", durationMs: 604_800_000, accounts: 2, usedAccounts: 1.8, remainingAccounts: 0.2 };
		const tier = { window: "7d", durationMs: 604_800_000, meter: "fable", accounts: 2, usedAccounts: 0.2, remainingAccounts: 1.8 };
		const fractions = (stats: (typeof shared | typeof tier)[]) =>
			planUsage(snapshot(reports, { anthropic: stats }), [{ provider: "anthropic", modelId: "claude-fable-5" }])[0]?.windows.map(window => window.fraction) ?? [];
		// Fable bucket missing: the shared bucket (0.9) stays with the shared window, Fable averages 0.4 and 0.8.
		const noTier = fractions([shared]);
		expect(noTier[0]).toBeCloseTo(0.9);
		expect(noTier[1]).toBeCloseTo(0.6);
		// Shared bucket missing: the Fable bucket (0.1) stays with Fable, the shared window averages 0.2 and 0.6.
		const noShared = fractions([tier]);
		expect(noShared[0]).toBeCloseTo(0.4);
		expect(noShared[1]).toBeCloseTo(0.1);
	});

	it("gives a Codex window its only bucket even when omp names a meter", () => {
		const data = snapshot([report("openai-codex", [limit("openai-codex:7d", 0.1)]), report("openai-codex", [limit("openai-codex:7d", 0.3)])], {
			"openai-codex": [{ window: "7d", durationMs: 604_800_000, meter: "chat", accounts: 2, usedAccounts: 1.2, remainingAccounts: 0.8 }],
		});
		expect(planUsage(data, [{ provider: "openai-codex", modelId: "gpt-5.6-luna" }])[0]?.top.fraction).toBeCloseTo(0.6);
	});

	it("warns a pooled window when one account is exhausted, and errs only when all are", () => {
		const one = snapshot([report("anthropic", [limit("anthropic:5h", 1, { status: "exhausted" })]), report("anthropic", [limit("anthropic:5h", 0)])]);
		expect(planUsage(one, [opus])[0]?.top).toMatchObject({ fraction: 0.5, status: "warning", tone: "warn" });
		const both = snapshot([report("anthropic", [limit("anthropic:5h", 0.5, { status: "exhausted" })]), report("anthropic", [limit("anthropic:5h", 0.5, { status: "exhausted" })])]);
		expect(planUsage(both, [opus])[0]?.top.tone).toBe("err");
	});

	it("shows the 5h window, else 7d, else monthly, taking the most-used of several", () => {
		const top = (limits: UsageLimit[]) => planUsage(snapshot([report("synthetic", limits)]), [{ provider: "synthetic", modelId: "s" }])[0]?.top.id;
		const window = (id: string, fraction: number, durationMs: number | undefined, label = id) =>
			limit(`synthetic:${id}`, fraction, { window: { id, label, durationMs, resetsAt: 1_000 } });
		const day = 86_400_000;
		expect(top([window("7d", 0.6, 7 * day), window("5h", 0.3, 5 * 3_600_000)])).toBe("synthetic:5h");
		expect(top([window("30d", 0.9, 30 * day), window("7d", 0.2, 7 * day), window("weekly-pro", 0.4, 7 * day)])).toBe("synthetic:weekly-pro");
		expect(top([window("1d", 0.9, day), window("30d", 0.1, 30 * day)])).toBe("synthetic:30d");
		expect(top([window("1d", 0.9, day), window("billing", 0.1, undefined, "Monthly")])).toBe("synthetic:billing");
		expect(top([window("1h", 0.2, 3_600_000), window("30m", 0.5, 1_800_000)])).toBe("synthetic:30m");
	});

	it("counts 28 to 31 days, or a month-named window without a duration, as monthly", () => {
		const top = (limits: UsageLimit[]) => planUsage(snapshot([report("synthetic", limits)]), [{ provider: "synthetic", modelId: "s" }])[0]?.top.id;
		const day = 86_400_000;
		const versusDaily = (id: string, durationMs: number, label = id) =>
			top([limit("synthetic:1d", 0.9, { window: { id: "1d", label: "1d", durationMs: day } }), limit(`synthetic:${id}`, 0.1, { window: { id, label, durationMs } })]);
		expect(versusDaily("28d", 28 * day)).toBe("synthetic:28d");
		expect(versusDaily("31d", 31 * day)).toBe("synthetic:31d");
		expect(versusDaily("27d", 27 * day)).toBe("synthetic:1d");
		expect(versusDaily("32d", 32 * day)).toBe("synthetic:1d");
		expect(versusDaily("monthly", 14 * day, "Monthly")).toBe("synthetic:1d");
	});

	it("shows a window the provider reports as exhausted ahead of the 5h window", () => {
		const top = (limits: UsageLimit[]) => planUsage(snapshot([report("anthropic", limits)]), [opus])[0]?.top.id;
		expect(top([limit("anthropic:5h", 0.3), limit("anthropic:7d", 1, { status: "exhausted" })])).toBe("anthropic:7d");
		expect(top([limit("anthropic:5h", 0.3), limit("anthropic:7d", 0.95, { status: "warning" })])).toBe("anthropic:5h");
		expect(top([limit("anthropic:5h", 1, { status: "exhausted" }), limit("anthropic:7d", 1.05, { status: "exhausted" })])).toBe("anthropic:7d");
	});

	it("puts a pooled window first only when every account reports it exhausted", () => {
		const pooled = (second: UsageLimit[]) =>
			planUsage(snapshot([report("anthropic", [limit("anthropic:5h", 0.2), limit("anthropic:7d", 1, { status: "exhausted" })]), report("anthropic", second)]), [opus])[0];
		const missing = pooled([limit("anthropic:5h", 0.4)]);
		expect(missing?.top.id).toBe("anthropic:5h");
		expect(missing?.windows.find(window => window.id === "anthropic:7d")?.status).toBe("warning");
		const mixed = pooled([limit("anthropic:5h", 0.4), limit("anthropic:7d", 0.5)]);
		expect(mixed?.top.id).toBe("anthropic:5h");
		expect(mixed?.windows.find(window => window.id === "anthropic:7d")?.status).toBe("warning");
		const unanimous = pooled([limit("anthropic:5h", 0.4), limit("anthropic:7d", 1, { status: "exhausted" })]);
		expect(unanimous?.top).toMatchObject({ id: "anthropic:7d", status: "exhausted", tone: "err" });
	});

	it("leaves out a provider whose windows report no usable fraction", () => {
		const unknown = limit("anthropic:5h", 0, { amount: { unit: "unknown" } });
		expect(planUsage(snapshot([report("anthropic", [unknown])]), [opus])).toEqual([]);
	});

	it("turns warn at 70% and err at 90%", () => {
		const tone = (fraction: number) => planUsage(snapshot([report("anthropic", [limit("anthropic:5h", fraction)])]), [opus])[0]?.top.tone;
		expect([tone(0.69), tone(0.7), tone(0.89), tone(0.9)]).toEqual(["ok", "warn", "warn", "err"]);
	});
});

describe("parseWindowDuration", () => {
	it("reads one token-bounded duration", () => {
		const day = 86_400_000;
		expect(["limit_7d", "7d", "7 Day", "30 days", "1w", "5h limit", "90 MIN", "2 hrs"].map(parseWindowDuration)).toEqual([7 * day, 7 * day, 7 * day, 30 * day, 7 * day, 5 * 3_600_000, 90 * 60_000, 2 * 3_600_000]);
	});

	it("ignores digits inside other words, several durations and other units", () => {
		expect(["gpt5h", "v2day", "7dx", "abc7d", "Weekly limit", "1mo", "5h and 7d", "monthly", "1.5.2h"].map(parseWindowDuration)).toEqual(Array(9).fill(null));
	});
});

describe("planLimits", () => {
	it("puts limit-reached accounts first while preserving omp's window order within each account", () => {
		const providers = planLimits(fixture);
		expect(providers.map(provider => provider.provider)).toEqual(["anthropic", "kimi-code", "openai-codex"]);

		const claude = providers[0]?.accounts[0];
		if (!claude) throw new Error("Expected anthropic account");
		expect(claude.rows.map(row => [row.id, row.state])).toEqual([
			["anthropic:5h", "ok"],
			["anthropic:7d", "ok"],
			["anthropic:7d:fable", "ok"],
			["anthropic:extra", "reached"],
		]);
		expect(claude.rows[3]).toMatchObject({ label: "Extra Usage", durationMs: null, tone: "err" });
		expect(claude.rows[2]).toMatchObject({ durationMs: 604_800_000, qualifier: "Fable" });

		// Kimi's two 7-day rows report alike but have no shared identity, so both stay; the readable label tells them apart.
		const kimi = providers[1]?.accounts[0]?.rows;
		if (!kimi) throw new Error("Expected kimi rows");
		expect(kimi.map(row => [row.id, row.durationMs, row.qualifier])).toEqual([
			["kimi-code:0", 604_800_000, "Weekly limit"],
			["kimi-code:1", 18_000_000, null],
			["kimi-code:2", 604_800_000, null],
		]);
	});

	it("retains omp's policy for reporting and unavailable accounts without inferring one", () => {
		const policy = { priority: 2, reservePct: 20, reserveSource: "override" as const, state: "inside-reserve" as const, remainingPct: 10 };
		const snapshot: UsageLimitsSnapshot = {
			...fixture,
			reports: fixture.reports.map((report, index) => index === 0 ? { ...report, policy } : report),
			accountsWithoutUsage: [{ provider: "anthropic", type: "oauth", email: "unreported@example.com", policy: { ...policy, state: "unknown" } }],
		};
		const providers = planLimits(snapshot);
		expect(providers.find(provider => provider.provider === fixture.reports[0]?.provider)?.accounts[0]?.policy).toEqual(policy);
		expect(providers.flatMap(provider => provider.accounts).find(account => account.name === "unreported@example.com")?.policy?.state).toBe("unknown");
		expect(providers.find(provider => provider.provider === "openai-codex")?.accounts[0]?.policy).toBeUndefined();
	});

	it("names accounts by email and organization and keeps raw plan ids in the technical details", () => {
		const codex = planLimits(fixture).find(provider => provider.provider === "openai-codex")?.accounts[0];
		expect(codex).toMatchObject({ name: "user1@example.com", detail: "Example Org 1", kind: "report", fetchedAt: 1790789893693 });
		expect(codex?.ids).toContainEqual({ key: "plan", value: "self_serve_business_prolite" });
	});

	it("reads saved resets with their expiries and what the next one clears", () => {
		const providers = planLimits(fixture);
		const codex = providers.find(provider => provider.provider === "openai-codex")?.accounts[0]?.resets;
		expect(codex).toEqual({ count: 2, usable: null, expiries: [Date.parse("2026-10-22T20:27:34.150512Z"), Date.parse("2026-10-29T18:53:17.936235Z")], clears: [] });
		const claude = providers.find(provider => provider.provider === "anthropic")?.accounts[0]?.resets;
		expect(claude).toMatchObject({ count: 1, usable: 1, clears: ["anthropic:5h", "anthropic:7d", "anthropic:reset:seven_day_overage_included"] });
		expect(providers.find(provider => provider.provider === "kimi-code")?.accounts[0]?.resets).toBeNull();
		if (!codex) throw new Error("Expected codex resets");
		// After the first expiry passes, the soonest is the next one; after the last, none.
		expect(soonestExpiry(codex, Date.parse("2026-10-23T00:00:00Z"))).toBe(Date.parse("2026-10-29T18:53:17.936235Z"));
		expect(soonestExpiry(codex, Date.parse("2026-11-01T00:00:00Z"))).toBeNull();
	});

	it("leaves spent credits out of the expiries and an empty bank out entirely", () => {
		const providers = planLimits(
			snapshot([
				{
					...report("openai-codex", [limit("openai-codex:7d", 0.1)]),
					resetCredits: { availableCount: 1, credits: [{ expiresAt: "2026-10-22T00:00:00Z", status: "redeemed" }, { expiresAt: "2026-10-30T00:00:00Z", status: "available" }] },
				},
				{ ...report("anthropic", [limit("anthropic:5h", 0.1)]), resetCredits: { availableCount: 0, credits: [] } },
			]),
		);
		const resets = (provider: string) => providers.find(entry => entry.provider === provider)?.accounts[0]?.resets;
		expect(resets("openai-codex")?.expiries).toEqual([Date.parse("2026-10-30T00:00:00Z")]);
		expect(resets("anthropic")).toBeNull();
	});

	it("names what the next reset clears only when the report identifies the next credit", () => {
		const credit = { id: "grant-1", usable: true, clears: ["anthropic:5h"] };
		const clears = (resetCredits: UsageReport["resetCredits"]) =>
			planLimits(snapshot([{ ...report("anthropic", [limit("anthropic:5h", 0.5)]), resetCredits }]))[0]?.accounts[0]?.resets?.clears;
		expect(clears({ availableCount: 1, nextCreditId: "grant-1", credits: [credit] })).toEqual(["anthropic:5h"]);
		// Without a named next credit, or naming one the report doesn't list, the coverage is unknown.
		expect(clears({ availableCount: 1, credits: [credit] })).toEqual([]);
		expect(clears({ availableCount: 1, nextCreditId: "grant-2", credits: [credit] })).toEqual([]);
	});

	it("reads a missing amount as unavailable and a warning status as near the limit", () => {
		const rows = planLimits(
			snapshot([report("anthropic", [limit("anthropic:5h", 0.2), { ...limit("anthropic:7d", 0), amount: { unit: "unknown" } }, limit("anthropic:7d:x", 0.5, { status: "warning" })])]),
		)[0]?.accounts[0]?.rows;
		expect(rows?.map(row => [row.id, row.state])).toEqual([
			["anthropic:5h", "ok"],
			["anthropic:7d", "unavailable"],
			["anthropic:7d:x", "near"],
		]);
	});

	it("lists disabled credentials first, on their account when it matches, and keeps accounts without a report", () => {
		const providers = planLimits({
			...snapshot([
				{ ...report("anthropic", [limit("anthropic:5h", 0.95)]), metadata: { accountId: "a1" } },
				{ ...report("openai-codex", [limit("openai-codex:7d", 0.1)]), metadata: { accountId: "c1", email: "me@example.com" } },
			]),
			accountsWithoutUsage: [{ provider: "kimi-code", type: "oauth", email: "kimi@example.com" }],
			disabledCredentials: [
				{ id: 1, provider: "openai-codex", type: "oauth", accountId: "c1", cause: "revoked" },
				{ id: 2, provider: "openai-codex", type: "oauth", email: "old@example.com", cause: "expired" },
			],
		});
		expect(providers.map(provider => provider.provider)).toEqual(["openai-codex", "anthropic", "kimi-code"]);
		expect(providers[0]?.accounts.map(account => [account.kind, account.name, account.disabled.map(credential => credential.id)])).toEqual([
			["report", "me@example.com", [1]],
			["disabled", "old@example.com", [2]],
		]);
		expect(providers[2]?.accounts[0]).toMatchObject({ kind: "unavailable", name: "kimi@example.com", rows: [] });
	});
});

describe("providerSummary", () => {
	const summary = (data: UsageLimitsSnapshot) => planLimits(data).map(providerSummary);

	it("shows the status bar's window and keeps other near or reached windows as alerts", () => {
		const [claude] = summary(snapshot([report("anthropic", [limit("anthropic:7d", 0.95), limit("anthropic:5h", 0.4), limit("anthropic:7d:fable", 0.75)])]));
		if (!claude) throw new Error("Expected anthropic summary");
		expect(claude.binding?.row.id).toBe("anthropic:5h");
		expect(claude.alerts.map(alert => [alert.row.id, alert.row.state])).toEqual([
			["anthropic:7d", "near"],
			["anthropic:7d:fable", "near"],
		]);
	});

	it("binds a reached window first, across accounts, and names its account", () => {
		const [claude] = summary(
			snapshot([
				{ ...report("anthropic", [limit("anthropic:5h", 0.2)]), metadata: { email: "a@example.com" } },
				{ ...report("anthropic", [limit("anthropic:5h", 0.3), limit("anthropic:7d", 1)]), metadata: { email: "b@example.com" } },
			]),
		);
		if (!claude) throw new Error("Expected anthropic summary");
		expect(claude.binding).toMatchObject({ account: { name: "b@example.com" }, row: { id: "anthropic:7d", state: "reached" } });
		expect(claude.alerts).toEqual([]);
	});

	it("reads a provider without a usable figure as unknown, and lists disabled sign-ins", () => {
		const [codex, kimi] = summary({
			...snapshot([report("kimi-code", [{ ...limit("kimi-code:5h", 0), amount: { unit: "unknown" } }])]),
			disabledCredentials: [{ id: 1, provider: "openai-codex", type: "oauth", email: "old@example.com", cause: "expired" }],
		});
		if (!codex || !kimi) throw new Error("Expected codex and kimi summaries");
		expect(kimi).toMatchObject({ binding: null, alerts: [], disabled: [] });
		expect(kimi.unknown).toHaveLength(1);
		expect(codex).toMatchObject({ binding: null, unknown: [] });
		expect(codex.disabled.map(account => account.name)).toEqual(["old@example.com"]);
	});

	it("keeps a provider-reported warning without a figure as an alert with no fraction", () => {
		const [claude] = summary(
			snapshot([report("anthropic", [limit("anthropic:5h", 0.2), { ...limit("anthropic:7d", 0, { status: "exhausted" }), amount: { unit: "unknown" } }])]),
		);
		if (!claude) throw new Error("Expected anthropic summary");
		expect(claude.binding?.row.id).toBe("anthropic:5h");
		expect(claude.alerts.map(alert => [alert.row.id, alert.row.state, alert.row.fraction])).toEqual([["anthropic:7d", "reached", null]]);
	});
	it("keeps every account identity visible when no account has a usable window", () => {
		const [claude] = summary(
			snapshot([
				{ ...report("anthropic", [{ ...limit("anthropic:5h", 0), amount: { unit: "unknown" } }]), metadata: { email: "first@example.com" } },
				{ ...report("anthropic", [{ ...limit("anthropic:7d", 0), amount: { unit: "unknown" } }]), metadata: { email: "second@example.com" } },
			]),
		);
		if (!claude) throw new Error("Expected anthropic summary");
		expect(claude.binding).toBeNull();
		expect(claude.unknown.map(account => account.name)).toEqual(["first@example.com", "second@example.com"]);
	});

	it("preserves bar-less credit balances and spend amounts, disambiguates org-scoped keys, and formats localized units", () => {
		// Shapes from omp 19.1.1 packages/ai/src/usage: charm-hyper.ts (balance), devin.ts `devinCreditLimit` (a credit
		// bucket without a limit, one user in two organizations) and claude.ts `buildExtraUsageAmount` (spend without a limit).
		const devinBucket = (orgId: string, used: number, remaining: number): UsageReport => ({
			...report("devin", [{
				id: "devin:credits:flex", label: "Flex Credits", scope: { provider: "devin", accountId: "user-1", orgId, windowId: "plan" },
				amount: { used, remaining, unit: "unknown" },
			}]),
			metadata: { source: "seat-management", email: "user@example.com", accountId: "user-1", orgId },
		});
		const providers = planLimits(
			snapshot([
				{
					...report("charm-hyper", [{ id: "charm-hyper:credits", label: "Credit balance", scope: { provider: "charm-hyper", windowId: "balance", shared: true }, amount: { remaining: 42.5, unit: "credits" }, status: "ok" }]),
				},
				devinBucket("org-a", 12, 88),
				devinBucket("org-b", 30, 70),
				report("anthropic", [{ id: "anthropic:extra", label: "Claude Extra Usage", scope: { provider: "anthropic", windowId: "extra" }, amount: { used: 12.5, unit: "usd" } }]),
			]),
		);
		const hyper = providers.find(provider => provider.provider === "charm-hyper")!;
		const devin = providers.find(provider => provider.provider === "devin")!;
		const claude = providers.find(provider => provider.provider === "anthropic")!;
		expect(new Set(devin.accounts.map(account => account.key)).size).toBe(2);
		expect(hyper.accounts[0]?.rows[0]).toMatchObject({ fraction: null, amount: { kind: "remaining", value: 42.5, unit: "credits" }, state: "ok" });
		expect(devin.accounts[0]?.rows[0]).toMatchObject({ fraction: null, amount: { kind: "remaining", value: 88, unit: "unknown" }, state: "ok" });
		expect(claude.accounts[0]?.rows[0]).toMatchObject({ fraction: null, amount: { kind: "used", value: 12.5, unit: "usd" }, state: "ok" });
		expect(providerSummary(hyper).unknown).toEqual([]);
		expect(providerSummary(devin).unknown).toEqual([]);
		expect(providerSummary(claude).unknown).toEqual([]);

		const t = i18n.getFixedT("en", "extensions");
		expect(formatBarlessAmount(null, "en-US", t)).toBeNull();
		expect(formatBarlessAmount({ kind: "remaining", value: 42.5, unit: "credits" }, "en-US", t)).toBe("42.5 credits remaining");
		expect(formatBarlessAmount({ kind: "used", value: 12.5, unit: "usd" }, "en-US", t)).toBe("$12.50 used");
		expect(formatBarlessAmount({ kind: "remaining", value: 80, unit: "percent" }, "en-US", t)).toBe("80% remaining");
		expect(formatBarlessAmount({ kind: "used", value: 1200, unit: "requests" }, "en-US", t)).toBe("1,200 requests used");
		expect(formatBarlessAmount({ kind: "remaining", value: 5, unit: "unknown" }, "en-US", t)).toBe("5 remaining");
	});

	it("names omp 19.3/19.4 providers and preserves Copilot AI Credits and Google AI Ultra allowance rows", () => {
		expect(providerName("kimi-code-global")).toBe("Kimi Global");
		expect(providerName("arkanecloud")).toBe("ArkaneCloud");
		expect(providerName("umans")).toBe("Umans AI");
		expect(providerName("coralbricks-subscription")).toBe("CoralBricks");
		expect(providerName("opencode-zen")).toBe("OpenCode Console");
		expect(providerName("opencode-go")).toBe("OpenCode Go");
		expect(providerName("minimax")).toBe("MiniMax");
		expect(providerName("minimax-cn")).toBe("MiniMax CN");
		expect(providerName("minimax-code")).toBe("MiniMax");
		expect(providerName("minimax-code-cn")).toBe("MiniMax CN");
		expect(providerName("google-ai-ultra")).toBe("Google AI Ultra");
		const ultraSnapshot = snapshot([
			{
				...report("google-ai-ultra", [
					{
						id: "gemini-3.5-pro:tokens",
						label: "Pro",
						scope: { provider: "google-ai-ultra", accountId: "u1", modelId: "gemini-3.5-pro", windowId: "allowance" },
						window: { id: "allowance", label: "Allowance", resetsAt: 9_000 },
						amount: { usedFraction: 0.15, unit: "percent" },
						status: "ok",
					},
					{
						id: "gemini-3.5-flash-lite:tokens",
						label: "Flash Lite",
						scope: { provider: "google-ai-ultra", accountId: "u1", modelId: "gemini-3.5-flash-lite", windowId: "allowance" },
						window: { id: "allowance", label: "Allowance", resetsAt: 9_000 },
						amount: { usedFraction: 0.05, unit: "percent" },
						status: "ok",
					},
				]),
				metadata: { accountId: "u1", email: "ultra@example.com" },
			},
		]);
		const [ultraUsage] = planUsage(ultraSnapshot, [{ provider: "google-ai-ultra", modelId: "gemini-3.5-pro" }]);
		expect(ultraUsage?.windows).toEqual([
			{
				id: "gemini-3.5-pro:tokens",
				label: "Pro",
				window: "Allowance",
				detail: undefined,
				fraction: 0.15,
				status: "ok",
				tone: "ok",
				resetsAt: 9_000,
			},
		]);
		const [ultraLimits] = planLimits(ultraSnapshot);
		expect(ultraLimits?.accounts[0]?.rows.map(row => [row.id, row.label, row.qualifier, row.fraction])).toEqual([
			["gemini-3.5-pro:tokens", "Pro", "gemini-3.5-pro", 0.15],
			["gemini-3.5-flash-lite:tokens", "Flash Lite", "gemini-3.5-flash-lite", 0.05],
		]);
		const providers = planLimits(
			snapshot([
				report("github-copilot", [
					{
						id: "github-copilot:ai_credits",
						label: "Copilot AI Credits",
						scope: { provider: "github-copilot", windowId: "monthly", shared: true },
						window: { id: "monthly", label: "Monthly", resetsAt: 2_000 },
						amount: { used: 42, limit: 1000, remaining: 958, usedFraction: 0.042, unit: "credits" },
						status: "ok",
					},
					{
						id: "github-copilot:ai_credits_pool",
						label: "Copilot AI Credits Pool",
						scope: { provider: "github-copilot", windowId: "monthly", shared: true },
						amount: { remaining: 250, unit: "credits" },
						status: "ok",
					},
				]),
			]),
		);
		const copilot = providers.find(provider => provider.provider === "github-copilot")!;
		expect(copilot.accounts[0]?.rows[0]).toMatchObject({ id: "github-copilot:ai_credits", fraction: 0.042, amount: null, state: "ok" });
		expect(copilot.accounts[0]?.rows[1]).toMatchObject({ id: "github-copilot:ai_credits_pool", fraction: null, amount: { kind: "remaining", value: 250, unit: "credits" } });
		const t = i18n.getFixedT("en", "extensions");
		expect(formatBarlessAmount(copilot.accounts[0]?.rows[1]?.amount ?? null, "en-US", t)).toBe("250 credits remaining");
		expect(providerName("commandcode")).toBe("Command Code");
		expect(providerName("muse-code")).toBe("Muse Code");
		expect(providerName("amazon-bedrock")).toBe("Amazon Bedrock");
		expect(providerName("bedrock-mantle")).toBe("Bedrock Mantle");
		expect(providerName("anthropic-long-lived")).toBe("Claude");
		expect(providerName("openai-codex-device")).toBe("Codex");
		expect(providerName("antigravity-cli")).toBe("Antigravity CLI");
		expect(providerName("apple")).toBe("Apple Foundation Models");
		expect(providerName("devin-cli")).toBe("Devin CLI");
		expect(providerName("firepass")).toBe("Fire Pass");
		expect(providerName("llama.cpp")).toBe("llama.cpp");
		expect(providerName("lm-studio")).toBe("LM Studio");
		expect(providerName("moonshot")).toBe("Moonshot");
		expect(providerName("perplexity")).toBe("Perplexity");
		expect(providerName("stencil")).toBe("Stencil");
		expect(providerName("vllm")).toBe("vLLM");
		expect(providerName("wafer-serverless")).toBe("Wafer Serverless");
		expect(providerName("zai-coding-plan")).toBe("Z.AI Coding Plan");
		expect(providerName("neuralwatt")).toBe("Neuralwatt");
		expect(providerName("sarvam")).toBe("Sarvam Token Factory");
		expect(providerName("subq")).toBe("SubQ");
		expect(formatBarlessAmount({ kind: "remaining", value: 0.0125, unit: "kwh" }, "en-US", t)).toBe("0.0125 kWh remaining");
		expect(formatBarlessAmount({ kind: "remaining", value: -1.5, unit: "usd" }, "en-US", t)).toBe("$1.50 debt");
		expect(formatBarlessAmount({ kind: "remaining", value: 9.2, unit: "usd" }, "en-US", t)).toBe("$9.20 remaining");
		expect(parseModelSelector("anthropic/claude-opus-5-5:persistent")).toEqual({ provider: "anthropic", modelId: "claude-opus-5-5" });
	});

	it("names fireworks-nexus, records subscriptionPlan, and isolates over-100% accounts in pooled fallback", () => {
		expect(providerName("fireworks-nexus")).toBe("Fireworks Nexus");
		const nexus = snapshot([
			{
				...report("fireworks-nexus", [limit("fireworks-nexus:5h", 1.2, { window: { id: "5h", label: "5 Hour", durationMs: 18_000_000 } })]),
				metadata: { accountId: "accounts/acme/users/a", email: "a@example.com", subscriptionPlan: "Ultra" },
			},
			{
				...report("fireworks-nexus", [limit("fireworks-nexus:5h", 0.5, { window: { id: "5h", label: "5 Hour", durationMs: 18_000_000 } })]),
				metadata: { accountId: "accounts/acme/users/b", email: "b@example.com" },
			},
		]);
		const [usage] = planUsage(nexus, [{ provider: "fireworks-nexus", modelId: "auto" }]);
		expect(usage?.top.fraction).toBeCloseTo(0.75);
		const [limits] = planLimits(nexus);
		expect(limits?.accounts.some(account => account.ids.some(id => id.key === "plan" && id.value === "Ultra"))).toBe(true);

		const allOver = snapshot([
			report("fireworks-nexus", [limit("fireworks-nexus:5h", 1.2, { status: "exhausted" })]),
			report("fireworks-nexus", [limit("fireworks-nexus:5h", 1.07, { status: "exhausted" })]),
		]);
		const [overUsage] = planUsage(allOver, [{ provider: "fireworks-nexus", modelId: "auto" }]);
		expect(overUsage?.top.fraction).toBeCloseTo(1.135);
	});
});

describe("omp 19.9.0 usage reporting", () => {
	it("names StepFun providers", () => {
		expect(providerName("stepfun")).toBe("StepFun");
		expect(providerName("stepfun-cn")).toBe("StepFun (China)");
		expect(providerName("stepfun-plan")).toBe("Step Plan");
		expect(providerName("stepfun-plan-cn")).toBe("Step Plan (China)");
	});

	it("summarizes purchased credits across balances, funding verdicts, and caps", () => {
		const summarize = (credits?: UsageCredits) => summarizeUsageCredits({ credits });
		expect(summarize(undefined)).toBeUndefined();
		expect(summarize({ balance: "0", unit: "credits", hasCredits: false, funding: "included" })).toBeUndefined();
		expect(summarize({ balance: null, unit: "credits", funding: "unknown" })).toBeUndefined();

		expect(summarize({ balance: null, unit: "credits", unlimited: true, funding: "included" })).toEqual({
			balance: "unlimited credits",
			funding: "included",
			text: "unlimited credits",
			short: "unlimited credits",
		});
		expect(summarize({ balance: "1234.567", unit: "credits", hasCredits: true, funding: "credits" })).toEqual({
			balance: "1,234.57 credits",
			funding: "credits",
			text: "1,234.57 credits · paying for requests",
			short: "1,234.57 credits · paying",
			tone: "warning",
		});
		expect(summarize({ balance: "0.004", unit: "credits", hasCredits: true, funding: "included" })).toEqual({
			balance: "<0.01 credits",
			funding: "included",
			text: "<0.01 credits",
			short: "<0.01 credits",
		});
		expect(summarize({ balance: "-0.004", unit: "credits", funding: "blocked" })).toEqual({
			balance: ">-0.01 credits",
			funding: "blocked",
			text: ">-0.01 credits",
			short: ">-0.01 credits",
		});
		expect(summarize({ balance: null, unit: "credits", hasCredits: true, funding: "included" })).toEqual({
			balance: "credits available",
			funding: "included",
			text: "credits available",
			short: "credits available",
		});
		expect(summarize({ balance: null, unit: "credits", hasCredits: false, funding: "blocked" })).toEqual({
			balance: "no credits",
			funding: "blocked",
			text: "no credits",
			short: "no credits",
		});
		expect(summarize({ balance: "  ", unit: "credits", funding: "blocked" })).toEqual({
			balance: "credit balance unknown",
			funding: "blocked",
			text: "credit balance unknown",
			short: "credit balance unknown",
		});
		expect(summarize({ balance: "50", unit: "credits", hasCredits: true, overageLimitReached: true, funding: "included" })).toEqual({
			balance: "50 credits",
			funding: "included",
			text: "50 credits · overage cap reached",
			short: "50 credits · capped",
		});
		expect(summarize({ balance: "50", unit: "credits", hasCredits: true, overageLimitReached: true, funding: "blocked" })).toEqual({
			balance: "50 credits",
			funding: "blocked",
			text: "50 credits · overage cap reached",
			short: "50 credits · capped",
			tone: "error",
		});
		expect(summarize({ balance: "50", unit: "credits", hasCredits: true, spendCapReached: true, funding: "blocked" })).toEqual({
			balance: "50 credits",
			funding: "blocked",
			text: "50 credits · spend cap reached",
			short: "50 credits · capped",
			tone: "error",
		});

		const t = i18n.getFixedT("en", "extensions");
		expect(formatPurchasedCredits({ balance: "50", unit: "credits", hasCredits: true, spendCapReached: true, funding: "blocked" }, "en-US", t)).toEqual({
			balance: "50 credits",
			funding: "blocked",
			text: "50 credits · spend cap reached",
			short: "50 credits · capped",
			tone: "error",
		});
	});

	it("attaches active credits only for unambiguous single-account planUsage results", () => {
		const credits: UsageCredits = { balance: "250", unit: "credits", hasCredits: true, funding: "credits" };
		const single = snapshot([{ ...report("openai-codex", [limit("openai-codex:7d", 1, { status: "exhausted" })]), credits }]);
		expect(planUsage(single, [{ provider: "openai-codex", modelId: "gpt-5.6-luna" }])[0]?.credits).toEqual(credits);

		const included = snapshot([{ ...report("openai-codex", [limit("openai-codex:7d", 0.2)]), credits: { ...credits, funding: "included" } }]);
		expect(planUsage(included, [{ provider: "openai-codex", modelId: "gpt-5.6-luna" }])[0]?.credits).toBeUndefined();

		const pooled = snapshot([
			{ ...report("openai-codex", [limit("openai-codex:7d", 1, { status: "exhausted" })]), credits },
			report("openai-codex", [limit("openai-codex:7d", 0.2)]),
		]);
		expect(planUsage(pooled, [{ provider: "openai-codex", modelId: "gpt-5.6-luna" }])[0]?.credits).toBeUndefined();
	});

	it("excludes media tier budgets from status-bar gating and preferred binding while keeping them in Usage & limits", () => {
		const media = limit("stencil:30d", 1, {
			label: "omp pass media",
			scope: { provider: "stencil", windowId: "30d", tier: MEDIA_USAGE_TIER },
			window: { id: "30d", label: "30 Day", durationMs: 30 * 86_400_000, resetsAt: 5_000 },
			status: "exhausted",
		});
		const fiveHour = limit("stencil:5h", 0.25, {
			label: "omp pass",
			scope: { provider: "stencil", windowId: "5h", shared: true },
			window: { id: "5h", label: "5 Hour", durationMs: 5 * 3_600_000, resetsAt: 2_000 },
		});
		expect(limitApplies(media, ["pass-model"])).toBe(false);
		expect(limitApplies({ ...media, scope: { ...media.scope, provider: "anthropic", modelId: "claude-opus-5-5", shared: true } }, ["claude-opus-5-5"])).toBe(false);

		const data = snapshot([report("stencil", [fiveHour, media])]);
		const [status] = planUsage(data, [{ provider: "stencil", modelId: "pass-model" }]);
		expect(status?.windows.map(window => window.id)).toEqual(["stencil:5h"]);
		expect(status?.top.id).toBe("stencil:5h");
		expect(planUsage(snapshot([report("stencil", [media])]), [{ provider: "stencil", modelId: "pass-model" }])).toEqual([]);

		const [provider] = planLimits(data);
		if (!provider) throw new Error("Expected stencil provider");
		expect(provider.accounts[0]?.rows.map(row => [row.id, row.qualifier, row.media])).toEqual([
			["stencil:5h", null, undefined],
			["stencil:30d", "Media", true],
		]);
		const summary = providerSummary(provider);
		expect(summary.binding?.row.id).toBe("stencil:5h");
		expect(summary.alerts.map(alert => alert.row.id)).toEqual(["stencil:30d"]);

		// A report containing only a media window still displays it instead of claiming no figure.
		const [mediaOnly] = planLimits(snapshot([report("stencil", [media])]));
		if (!mediaOnly) throw new Error("Expected media-only stencil provider");
		expect(providerSummary(mediaOnly).binding?.row.id).toBe("stencil:30d");
	});

	it("preserves Devin ACU and Spend qualifiers on plan-period buckets", () => {
		const planWindow = { id: "monthly", label: "Plan Period", durationMs: 30 * 86_400_000, resetsAt: 9_000 };
		const acu: UsageLimit = {
			id: "devin:acu",
			label: "ACU",
			scope: { provider: "devin", windowId: "monthly", tier: "Enterprise" },
			window: planWindow,
			amount: { used: 40, limit: 100, remaining: 60, usedFraction: 0.4, unit: "credits" },
			status: "ok",
		};
		const dollars: UsageLimit = {
			id: "devin:dollars",
			label: "Spend",
			scope: { provider: "devin", windowId: "monthly", tier: "Enterprise" },
			window: planWindow,
			amount: { used: 250, limit: 1000, remaining: 750, usedFraction: 0.25, unit: "usd" },
			status: "ok",
		};
		const [both] = planLimits(snapshot([report("devin", [acu, dollars])]));
		expect(both?.accounts[0]?.rows.map(row => [row.id, row.qualifier])).toEqual([
			["devin:acu", "Enterprise, ACU"],
			["devin:dollars", "Enterprise, Spend (USD)"],
		]);

		const [usage] = planUsage(snapshot([report("devin", [acu, dollars])]), [{ provider: "devin", modelId: "swe-1" }]);
		expect(usage?.windows.map(window => [window.id, window.detail])).toEqual([
			["devin:acu", "ACU"],
			["devin:dollars", "Spend (USD)"],
		]);

		// Even without a clashing sibling bucket, ACU/Spend remain labeled on a monthly/30d window.
		const [singleDollars] = planLimits(snapshot([report("devin", [{ ...dollars, scope: { provider: "devin", windowId: "monthly" } }])]));
		expect(singleDollars?.accounts[0]?.rows[0]?.qualifier).toBe("Spend (USD)");
	});

	it("suppresses redundant default organization names in account details while keeping identity.orgName", () => {
		const accountReport = (email: string | undefined, orgName: string | undefined, accountId: string) => ({
			...report("anthropic", [limit("anthropic:7d", 0.4)]),
			metadata: { accountId, ...(email ? { email } : {}), ...(orgName ? { orgName } : {}) },
		});
		const [anthropic] = planLimits(snapshot([
			accountReport("me@test", "me@test's Organization", "a1"),
			accountReport("me@test", "me@test", "a2"),
			accountReport("me@test", "Team Org", "a3"),
			accountReport(undefined, "Solo Org", "a4"),
		]));
		expect(anthropic?.accounts.map(acc => [acc.identity.accountId, acc.name, acc.detail, acc.identity.orgName])).toEqual([
			["a1", "me@test", null, "me@test's Organization"],
			["a2", "me@test", null, "me@test"],
			["a3", "me@test", "Team Org", "Team Org"],
			["a4", "Solo Org", null, "Solo Org"],
		]);
	});
});
