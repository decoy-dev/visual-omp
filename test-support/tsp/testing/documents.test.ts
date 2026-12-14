import { readTspFixture } from "virtual:vomp-tsp-fixtures";
import { expect, it } from "vitest";
import { loadCommandFeedbackRecording, loadFixtureRecording, parseFixtureInputs } from "./documents";

it("keeps application focus, actions and raw keys while excluding only named protocol housekeeping", () => {
	const focus = { verb: "e", body: { ev: "focus", sf: "s:1", id: "field" }, afterMessage: 3 };
	const close = { verb: "e", body: { ev: "action", sf: "s:1", id: "picker", act: "close" }, afterMessage: 4 };
	const key = { keys: "\r", afterMessage: 5 };
	const text = [
		{ verb: "r", body: { r: "hello", v: 1 } },
		...(["ack", "resize", "theme", "motion"].map(ev => ({ verb: "e", body: { ev } }))),
		focus, close, key,
	].map(record => JSON.stringify(record)).join("\n");
	expect(parseFixtureInputs(text)).toEqual([focus, close, key]);
});

it.each([
	{ ev: "future-input", sf: "s:1", id: "picker" },
	{ ev: "constructor" },
	{ ev: "action", sf: "s:1", id: "picker" },
	{ ev: "toString" },
	{ ev: "activate", sf: "s:1", id: "picker" },
	{ ev: "focus", sf: "s:1" },
	{ ev: "action", sf: "s:1", id: "picker", act: "close", unexpected: true },
])("rejects an unsupported or malformed application input instead of dropping it: %j", body => {
	const valid = { verb: "e", body: { ev: "select", sf: "s:1", id: "picker", item: "row" }, afterMessage: 3 };
	const text = [valid, { verb: "e", body, afterMessage: 4 }].map(record => JSON.stringify(record)).join("\n");
	expect(() => parseFixtureInputs(text)).toThrow();
});

it("rejects unknown client verbs and ambiguous key/message records", () => {
	expect(() => parseFixtureInputs(JSON.stringify({ verb: "future", body: {} }))).toThrow("Unsupported recorded client verb");
	expect(() => parseFixtureInputs(JSON.stringify({ verb: "e", keys: "\r", body: { ev: "focus", sf: "s:1", id: "field" } }))).toThrow("cannot also carry");
});

it("loads the recorded extension selection and Close without losing either application input", () => {
	const inputs = loadFixtureRecording("extensions").inputs.filter(input => !("keys" in input) && input.body.ev !== "send");
	expect(inputs.map(input => "keys" in input ? input.keys : input.body.ev)).toEqual(["select", "action"]);
	const last = inputs.at(-1);
	expect(last && !("keys" in last) && last.body.ev === "action" ? last.body.act : null).toBe("close");
});

it("loads an explicit non-default fixture version and reports missing recordings with the expected message", () => {
	const recording = loadFixtureRecording("model-switch", "18.22.0");
	expect(recording.messages.length).toBeGreaterThan(0);
	expect(() => loadFixtureRecording("does-not-exist")).toThrow("Missing omp 18.15.0 does-not-exist.messages.jsonl recording");
	expect(() => loadFixtureRecording("does-not-exist", "18.22.0")).toThrow("Missing omp 18.22.0 does-not-exist.messages.jsonl recording");
});

it("loads recorded command feedback slices and reports missing feedback recordings", () => {
	const slice = loadCommandFeedbackRecording("move-success", "/move /tmp/vomp-fixture/destination");
	expect(slice.messages.length).toBeGreaterThan(0);
	expect(slice.end).toBeGreaterThan(slice.start);
	expect(() => loadCommandFeedbackRecording("does-not-exist", "/move")).toThrow("Missing command feedback recording does-not-exist.messages.jsonl");
});

it("returns fresh mutable recordings on repeated loads so caller mutations do not poison the cache", () => {
	const first = loadFixtureRecording("extensions");
	const originalCount = first.inputs.length;
	expect(originalCount).toBeGreaterThan(0);
	first.inputs.length = 0;
	const second = loadFixtureRecording("extensions");
	expect(second.inputs).toHaveLength(originalCount);
	expect(second).not.toBe(first);
});

it.each([
	"../README.md",
	"/etc/passwd",
	"C:/Windows/win.ini",
	"18.15.0/../../package.json",
	"",
])("rejects unsafe TSP fixture paths: %j", unsafePath => {
	expect(() => readTspFixture(unsafePath)).toThrow("Invalid TSP fixture path");
});
