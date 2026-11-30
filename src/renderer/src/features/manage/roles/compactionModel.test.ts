import { describe, expect, it } from "vitest";
import type { ModelInfo, SettingInfo } from "@shared/contracts/config";
import { chatCompactionPreview, compactionTicks, matchingCompactionEntry, parseCompactionInput, parseTokenPoint, planCompaction, type CompactionPolicy } from "./compactionModel";

const model: ModelInfo = { selector: "local/test", provider: "local", id: "test", name: "Test", kind: "chat", contextWindow: 200_000, contextWindowTiers: { standard: 200_000, extended: 1_000_000 }, maxOutputTokens: 10_000, reasoning: false, thinkingLevels: [], vision: false, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, longContext: { inputThreshold: 200_000, input: 2, output: 4, cacheRead: 0, cacheWrite: 0 } } };
const policy: CompactionPolicy = { enabled: true, extendedContext: false, thresholdPercent: -1, thresholdTokens: -1 };

describe("compaction input", () => {
	it.each([["90k", 90_000], ["1M", 1_000_000], ["90000", 90_000], ["f400k", "f400000"], ["80%", "80%"], ["12.5%", "12.5%"], ["", null]] as const)("persists %s as %s", (input, expected) => {
		expect(parseCompactionInput(input)).toBe(expected);
	});
	it.each(["0", "0%", "101%", "-1", "1.5k", "f80%", "9007199254740992", "words"])("rejects %s", input => {
		expect(() => parseCompactionInput(input)).toThrow("invalid");
	});
});

describe("compaction previews", () => {
	it("scales a base by the configured policy and drops the global fixed trigger", () => {
		expect(planCompaction(model, "90k", { ...policy, thresholdPercent: 80, thresholdTokens: 100_000 })).toMatchObject({ tokens: 72_000, basis: "base", base: 90_000, opensExtended: false });
		expect(planCompaction(model, "90k", policy).tokens).toBe(73_616);
	});
	it("uses exact fixed triggers, including inside the normal reserve", () => {
		expect(planCompaction(model, "f190k", policy)).toMatchObject({ tokens: 190_000, basis: "fixed", opensExtended: false });
	});
	it("opens extended context for a base above standard or a fixed trigger at standard", () => {
		expect(planCompaction(model, "200k", policy)).toMatchObject({ window: 200_000, opensExtended: false });
		expect(planCompaction(model, "f200k", policy)).toMatchObject({ window: 1_000_000, tokens: 200_000, opensExtended: true, premiumFrom: null });
		expect(planCompaction(model, "400k", policy)).toMatchObject({ window: 1_000_000, tokens: 340_000, opensExtended: true, premiumFrom: 200_000 });
		expect(planCompaction(model, "f400k", policy)).toMatchObject({ tokens: 400_000, opensExtended: true, premiumFrom: 200_000 });
	});
	it("honors an already extended window without another opt-in warning", () => {
		expect(planCompaction(model, "80%", { ...policy, extendedContext: true })).toMatchObject({ window: 1_000_000, tokens: 800_000, opensExtended: false });
	});
	it("clamps percentages and validates token boundaries", () => {
		expect(planCompaction(model, "100%", policy).tokens).toBe(198_000);
		expect(planCompaction(model, "0.5%", policy).tokens).toBe(2_000);
		expect(planCompaction(model, "1m", policy).error).toBeNull();
		expect(planCompaction(model, "1001k", policy).error).toBe("baseTooLarge");
		expect(planCompaction(model, "f1m", policy).error).toBe("fixedTooLarge");
	});
	it("resets to inherited percentages and retains global fixed limits when no entry applies", () => {
		expect(planCompaction(model, "", policy, "80%")).toMatchObject({ entry: null, tokens: 160_000 });
		expect(planCompaction(model, "", { ...policy, thresholdTokens: 400_000 })).toMatchObject({ tokens: 170_000, basis: "capped" });
	});
	it("recovers impossible small-window reserves exactly as omp does", () => {
		const small = { ...model, contextWindow: 8_000, contextWindowTiers: undefined };
		expect(planCompaction(small, "", policy).tokens).toBe(6_800);
		expect(planCompaction(small, "", { ...policy, reserveTokens: 7_000 }).tokens).toBe(1_000);
	});
	it("does not invent a trigger when disabled or the model's window is unknown", () => {
		expect(planCompaction(model, "90k", { ...policy, enabled: false }).tokens).toBeNull();
		expect(planCompaction({ ...model, contextWindow: null, contextWindowTiers: undefined }, "90k", policy).tokens).toBeNull();
	});
	it("marks disabled model limits as future behavior for inherited wildcards and extended-window drafts", () => {
		const disabled = { ...policy, modelThresholdsEnabled: false };
		const inherited = matchingCompactionEntry({ "local/*": "80%" }, model.selector);
		expect(planCompaction(model, "", disabled, inherited?.entry)).toMatchObject({
			appliesWhenEnabled: true, entry: null, tokens: 160_000, window: 200_000, opensExtended: false,
		});
		expect(planCompaction(model, "f400k", disabled, inherited?.entry)).toMatchObject({
			appliesWhenEnabled: true, entry: "f400000", tokens: 400_000, window: 1_000_000, opensExtended: true, premiumFrom: 200_000,
		});
		expect(planCompaction(model, "f400k", policy).appliesWhenEnabled).toBe(false);
	});
	it("caps the bare default trigger at 690K on omp 19.3+ while leaving older engines and explicit overrides uncapped", () => {
		const modern = { ...policy, extendedContext: true, ompVersion: "19.3.0" };
		expect(planCompaction(model, "", modern)).toMatchObject({
			window: 1_000_000,
			tokens: 690_000,
			basis: "fixed",
			base: null,
			percent: null,
		});
		expect(planCompaction(model, "", { ...modern, ompVersion: "19.4.0" })).toMatchObject({
			window: 1_000_000,
			tokens: 690_000,
			basis: "fixed",
		});
		expect(planCompaction(model, "", { ...modern, ompVersion: "19.2.1" })).toMatchObject({
			window: 1_000_000,
			tokens: 850_000,
			basis: "window",
			base: 1_000_000,
		});
		expect(planCompaction(model, "", { ...policy, extendedContext: true })).toMatchObject({
			window: 1_000_000,
			tokens: 850_000,
			basis: "window",
			base: 1_000_000,
		});
		expect(planCompaction(model, "", { ...policy, ompVersion: "19.4.0" })).toMatchObject({ window: 200_000, tokens: 170_000, basis: "window", base: 200_000 });
		expect(planCompaction(model, "1m", modern)).toMatchObject({ window: 1_000_000, tokens: 850_000, basis: "window", base: 1_000_000 });
		expect(planCompaction(model, "900k", modern)).toMatchObject({ window: 1_000_000, tokens: 765_000, basis: "base", base: 900_000 });
		expect(planCompaction(model, "80%", modern)).toMatchObject({ window: 1_000_000, tokens: 800_000, basis: "window" });
		expect(planCompaction(model, "f800k", modern)).toMatchObject({ window: 1_000_000, tokens: 800_000, basis: "fixed" });
	});
	it("selects the exact entry before the longest wildcard prefix and ignores cleared entries", () => {
		const entries = { "local/*": "80%", "local/te*": 90_000, "local/test": "f100000" };
		expect(matchingCompactionEntry(entries, model.selector)).toEqual({ key: "local/test", entry: "f100000" });
		expect(matchingCompactionEntry({ ...entries, "local/test": null }, model.selector)).toEqual({ key: "local/te*", entry: 90_000 });
	});
});

describe("chat and global compaction points", () => {
	const settings = (values: Record<string, unknown>) => new Map(Object.entries(values).map(([key, value]) => [key, { key, value } as SettingInfo]));
	const opus: ModelInfo = { ...model, selector: "anthropic/opus", provider: "anthropic", id: "opus", contextWindow: 1_000_000, contextWindowTiers: undefined };

	it("accepts plain token counts and leaves percentages and fixed triggers to per-model limits", () => {
		expect(parseTokenPoint("400k")).toEqual({ ok: true, tokens: 400_000 });
		expect(parseTokenPoint("600000")).toEqual({ ok: true, tokens: 600_000 });
		expect(parseTokenPoint(" ")).toEqual({ ok: true, tokens: null });
		for (const input of ["80%", "f400k", "0", "lots"]) expect(parseTokenPoint(input)).toEqual({ ok: false });
	});

	it("previews the chat's point over omp's settings, and a model's own limit over both", () => {
		const defaults = settings({ "compaction.enabled": true });
		expect(chatCompactionPreview(opus, defaults, null, "19.4.0")).toMatchObject({ source: "settings", tokens: 690_000, enabled: true });
		expect(chatCompactionPreview(opus, defaults, null, "19.2.1")).toMatchObject({ source: "settings", tokens: 850_000, enabled: true });
		expect(chatCompactionPreview(opus, defaults, null)).toMatchObject({ source: "settings", tokens: 850_000, enabled: true });
		expect(chatCompactionPreview(opus, settings({ "compaction.thresholdTokens": 600_000 }), 400_000)).toMatchObject({ source: "chat", tokens: 400_000 });
		const withModel = settings({ "compaction.modelThresholds": { "anthropic/opus": "f300000" } });
		expect(chatCompactionPreview(opus, withModel, 400_000)).toEqual({ source: "model", modelKey: "anthropic/opus", tokens: 300_000, enabled: true });
		// omp ignores model limits while they are switched off, so the chat's point applies.
		expect(chatCompactionPreview(opus, settings({ "compaction.modelThresholds": { "anthropic/opus": "f300000" }, "compaction.modelThresholdsEnabled": false }), 400_000)).toMatchObject({ source: "chat", tokens: 400_000 });
		expect(chatCompactionPreview(opus, settings({ "compaction.enabled": false }), 400_000)).toMatchObject({ enabled: false, tokens: null });
	});
});

describe("compaction slider ticks", () => {
	it("splits a window into equal parts of whole thousands that the slider's steps reach", () => {
		expect(compactionTicks(1_000_000)).toEqual({ min: 100_000, max: 1_000_000, step: 25_000, ticks: [100_000, 200_000, 300_000, 400_000, 500_000, 600_000, 700_000, 800_000, 900_000, 1_000_000] });
		expect(compactionTicks(128_000)).toEqual({ min: 16_000, max: 128_000, step: 4_000, ticks: [16_000, 32_000, 48_000, 64_000, 80_000, 96_000, 112_000, 128_000] });
		// A window with no even split of whole thousands stops at the last whole-thousand quarter inside it.
		expect(compactionTicks(131_072)).toEqual({ min: 32_000, max: 128_000, step: 8_000, ticks: [32_000, 64_000, 96_000, 128_000] });
		for (const window of [1_000_000, 272_000, 200_000, 131_072, 400_000]) {
			const { min, step, ticks } = compactionTicks(window);
			for (const tick of ticks) expect(Number.isInteger((tick - min) / step)).toBe(true);
		}
	});
});
