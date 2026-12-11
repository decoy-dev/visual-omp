// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPlan } from "./plan";

type InvokeFn = (channel: string, ...args: unknown[]) => Promise<unknown>;

const restoreCallbacks: (() => void)[] = [];

afterEach(() => {
	for (const restore of restoreCallbacks.splice(0)) restore();
	vi.restoreAllMocks();
});

function stubVomp(invokeImpl: InvokeFn) {
	const previous = (window as unknown as { vomp?: unknown }).vomp;
	const invoke = vi.fn(invokeImpl);
	Object.assign(window, { vomp: { invoke, platform: "darwin" } });
	restoreCallbacks.push(() => {
		if (previous === undefined) delete (window as unknown as { vomp?: unknown }).vomp;
		else Object.assign(window, { vomp: previous });
	});
	return invoke;
}

describe("loadPlan", () => {
	it("returns null without invoking IPC when sessionFile is null", async () => {
		const invoke = stubVomp(async () => {
			throw new Error("unexpected invoke");
		});
		expect(await loadPlan(null)).toBeNull();
		expect(invoke).not.toHaveBeenCalled();
	});

	it("invokes fs:list then plan:read (never fs:read) and prefers PLAN.md over other *plan.md files", async () => {
		const invoke = stubVomp(async (channel, arg) => {
			if (channel === "fs:list") {
				expect(arg).toBe("/sessions/proj/chat1/local");
				return [
					{ name: "README.md", path: "/sessions/proj/chat1/local/README.md", kind: "file" },
					{ name: "custom-plan.md", path: "/sessions/proj/chat1/local/custom-plan.md", kind: "file" },
					{ name: "PLAN.md", path: "/sessions/proj/chat1/local/PLAN.md", kind: "file" },
				];
			}
			if (channel === "plan:read") {
				expect(arg).toBe("/sessions/proj/chat1/local/PLAN.md");
				return "# Preferred Plan\n";
			}
			throw new Error(`unexpected channel ${channel}`);
		});

		expect(await loadPlan("/sessions/proj/chat1.jsonl")).toBe("# Preferred Plan\n");
		expect(invoke).toHaveBeenCalledWith("fs:list", "/sessions/proj/chat1/local");
		expect(invoke).toHaveBeenCalledWith("plan:read", "/sessions/proj/chat1/local/PLAN.md");
		expect(invoke.mock.calls.some(([channel]) => channel === "fs:read")).toBe(false);
	});

	it("falls back to case-insensitive *plan.md files and ignores non-plan entries", async () => {
		const invoke = stubVomp(async (channel, arg) => {
			if (channel === "fs:list") {
				return [
					{ name: "README.md", path: "/sessions/proj/chat2/local/README.md", kind: "file" },
					{ name: "notes.txt", path: "/sessions/proj/chat2/local/notes.txt", kind: "file" },
					{ name: "dir-plan.md", path: "/sessions/proj/chat2/local/dir-plan.md", kind: "dir" },
					{ name: "Feature-Plan.MD", path: "/sessions/proj/chat2/local/Feature-Plan.MD", kind: "file" },
				];
			}
			if (channel === "plan:read") {
				expect(arg).toBe("/sessions/proj/chat2/local/Feature-Plan.MD");
				return "# Feature Plan\n";
			}
			throw new Error(`unexpected channel ${channel}`);
		});

		expect(await loadPlan("/sessions/proj/chat2.jsonl")).toBe("# Feature Plan\n");
		expect(invoke).toHaveBeenCalledWith("plan:read", "/sessions/proj/chat2/local/Feature-Plan.MD");
	});

	it("returns null when plan:read rejects or when no plan file exists", async () => {
		stubVomp(async channel => {
			if (channel === "fs:list") {
				return [{ name: "PLAN.md", path: "/sessions/proj/chat3/local/PLAN.md", kind: "file" }];
			}
			throw new Error("outside sessionsDir");
		});
		expect(await loadPlan("/sessions/proj/chat3.jsonl")).toBeNull();

		stubVomp(async channel => {
			if (channel === "fs:list") {
				return [{ name: "README.md", path: "/sessions/proj/chat4/local/README.md", kind: "file" }];
			}
			throw new Error("should not read non-plan file");
		});
		expect(await loadPlan("/sessions/proj/chat4.jsonl")).toBeNull();
	});
});
