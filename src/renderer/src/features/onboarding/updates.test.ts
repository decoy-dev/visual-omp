import type { OmpUpdateRun } from "@shared/contracts/updates";
import { describe, expect, it } from "vitest";
import { ompUpdateState } from "./updates";

const run: OmpUpdateRun = {
	runId: "update", args: ["update"], startedAt: 1, finishedAt: 2,
	exitCode: 0, output: "Update complete", versionAfter: "18.15.0",
};

describe("omp update outcome", () => {
	it("remains running until the updater finishes", () => {
		expect(ompUpdateState(null, null, "18.15.0")).toBe("running");
		expect(ompUpdateState({ ...run, finishedAt: null, versionAfter: null }, null, "18.15.0")).toBe("running");
	});

	it("reports a refused start and nonzero exit as failures", () => {
		expect(ompUpdateState(null, "Permission denied", "18.15.0")).toBe("failed");
		expect(ompUpdateState({ ...run, exitCode: 1 }, null, "18.15.0")).toBe("failed");
	});

	it("offers retry for omp's installer-lock refusal instead of failure or success", () => {
		const busy = { ...run, exitCode: 1, installBusy: true };
		expect(ompUpdateState(busy, null, "18.15.0")).toBe("busy");
		expect(ompUpdateState({ ...busy, finishedAt: null }, null, "18.15.0")).toBe("running");
		expect(ompUpdateState(run, null, "18.15.0")).toBe("done");
	});

	it.each(["18.13.3", "18.14.0", "18.14.1", "18.14.2", "18.15.0-beta.1", null])("keeps setup blocked after a clean exit with unsupported or unknown version %s", versionAfter => {
		expect(ompUpdateState({ ...run, versionAfter }, null, "18.15.0")).toBe("unsupported");
	});

	it.each(["18.15.0", "18.15.1", "19.0.0"])("finishes only after installing supported %s", versionAfter => {
		expect(ompUpdateState({ ...run, versionAfter }, null, "18.15.0")).toBe("done");
	});

	it("classifies zero-exit unchanged or unverified runs when no minimum blocks them", () => {
		expect(ompUpdateState({ ...run, versionBefore: "19.2.1", versionAfter: "19.2.1", targetVersion: "19.4.0" }, null)).toBe("unchanged");
		expect(ompUpdateState({ ...run, versionBefore: "19.2.1", versionAfter: "19.4.0", targetVersion: "19.4.0" }, null)).toBe("done");
		expect(ompUpdateState({ ...run, versionAfter: null }, null)).toBe("unverified");
	});
});
