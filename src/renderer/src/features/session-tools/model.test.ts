import type { SessionEntry } from "@oh-my-pi/pi-wire";
import { describe, expect, it } from "vitest";
import { displayedEntries } from "../../chat/branch";
import type { SessionView } from "../../state/session";
import { configuredThinking } from "./thinking";

describe("configuredThinking", () => {
	const entry = (thinkingLevel: string | null, configured?: string | null): SessionEntry => ({
		type: "thinking_level_change", id: "t1", parentId: null, timestamp: "2026-11-11T00:00:00Z", thinkingLevel, configured,
	});

	it("keeps Auto while omp displays the level Auto resolved", () => {
		expect(configuredThinking(null, [entry("medium", "auto")], "medium")).toBe("auto");
		expect(configuredThinking("auto", [], "high")).toBe("auto");
	});

	it("trusts omp's latest event over an older entry", () => {
		expect(configuredThinking("high", [entry("medium", "auto")], "high")).toBe("high");
		expect(configuredThinking("off", [entry("high", "high")], "off")).toBe("off");
	});

	it("trusts concrete collab selectors and branch entries over a stale displayed effort", () => {
		expect(configuredThinking("high", [entry("medium", "auto")], "auto")).toBe("high");
		expect(configuredThinking("off", [entry("high", "auto")], "auto")).toBe("off");
		expect(configuredThinking(null, [entry("medium", "medium")], "auto")).toBe("medium");
		expect(configuredThinking(null, [], "auto")).toBe("auto");
	});

	it("falls back to the recorded level when nothing is displayed", () => {
		expect(configuredThinking(null, [entry("medium", "auto")], null)).toBe("auto");
		expect(configuredThinking(null, [entry("high")], null)).toBe("high");
	});

	it("ignores Auto recorded on a branch the chat rewound away from", () => {
		const entries: SessionEntry[] = [
			{ type: "thinking_level_change", id: "root", parentId: null, timestamp: "2026-11-11T00:00:00Z", thinkingLevel: "high", configured: "high" },
			{ type: "thinking_level_change", id: "other", parentId: "root", timestamp: "2026-11-11T00:01:00Z", thinkingLevel: "medium", configured: "auto" },
		];
		const view = { guest: { entries }, history: null, displayLeaf: "root" } as unknown as SessionView;
		expect(configuredThinking(null, displayedEntries(view), "high")).toBe("high");
		expect(configuredThinking(null, displayedEntries(view), null)).toBe("high");
	});
});
