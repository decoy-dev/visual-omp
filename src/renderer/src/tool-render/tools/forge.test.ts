// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
	CiJobRows,
	ciTone,
	createForgeRenderer,
	FailedLogTail,
	forgeRefId,
	formatIdList,
	shortSha,
} from "./forge";

describe("forge shared tool-render helpers", () => {
	it("shortens full hex SHAs to 7 characters", () => {
		expect(shortSha("0123456789abcdef0123456789abcdef01234567")).toBe("0123456");
		expect(shortSha("abc1234")).toBe("abc1234");
		expect(shortSha("feature-branch-name")).toBe("feature-branch-name");
	});

	it("normalizes forge references with sigil, direct numeric, URL, and fallback truncation", () => {
		const prId = (value: string) => forgeRefId(value, "#", /^(\d+)$/, /\/(?:issues|pull)\/(\d+)/);
		expect(prId("")).toBeNull();
		expect(prId("  42 ")).toBe("#42");
		expect(prId("https://github.com/org/repo/pull/108")).toBe("#108");
		expect(prId("feat/short-name")).toBe("feat/short-name");
		expect(prId("x".repeat(60))).toBe(`${"x".repeat(40)}…`);
		expect(formatIdList(["1", "2", "3", "4"], prId)).toBe("#1, #2, #3, +1 more");
	});

	it("maps CI tones across conclusion and status tables", () => {
		const tables = {
			success: { success: true as const },
			failure: { failure: true as const },
			running: { in_progress: true as const },
		};
		expect(ciTone("success", "completed", tables)).toBe("ok");
		expect(ciTone("failure", "completed", tables)).toBe("err");
		expect(ciTone(null, "in_progress", tables)).toBe("warn");
		expect(ciTone(null, "queued", tables)).toBeUndefined();
	});

	it("renders CiJobRows waiting placeholder and job rows", () => {
		const emptyHtml = renderToStaticMarkup(createElement(CiJobRows, { jobs: [], waiting: "waiting for jobs", renderJob: () => null }));
		expect(emptyHtml).toContain("waiting for jobs");

		const rowHtml = renderToStaticMarkup(
			createElement(CiJobRows, {
				jobs: [{ id: 1, name: "build" }],
				waiting: "waiting for jobs",
				renderJob: job => createElement("span", null, String(job.name)),
			}),
		);
		expect(rowHtml).toContain("build");
	});

	it("renders FailedLogTail unavailable note or tail output", () => {
		const missing = renderToStaticMarkup(createElement(FailedLogTail, { title: "lint", entry: { available: false } }));
		expect(missing).toContain("lint: log tail unavailable");

		const present = renderToStaticMarkup(createElement(FailedLogTail, { title: "test", entry: { tail: "assertion failed" } }));
		expect(present).toContain("assertion failed");
	});

	it("builds a full forge renderer with summary, checkouts, and details", () => {
		const renderer = createForgeRenderer({
			Salient: ({ args }) => createElement("span", null, String(args.repo ?? "")),
			WatchView: () => createElement("div", null, "watch-panel"),
			checkout: { idKey: "prNumber", prefix: "#", label: "PR" },
			detailKeys: ["repo", "headSha"],
		});

		const summary = renderToStaticMarkup(createElement(renderer.Summary, { name: "forge", args: { op: "pr_view", repo: "org/app" } }));
		expect(summary).toContain("pr_view");
		expect(summary).toContain("org/app");

		const bodyWithDetails = renderToStaticMarkup(
			createElement(renderer.Body ?? "div", {
				name: "forge",
				args: { op: "pr_view", body: "PR body text" },
				result: {
					content: [],
					details: {
						repo: "org/app",
						headSha: "0123456789abcdef01234567",
						failedJobs: ["unit-tests"],
						checkouts: [{ prNumber: 9, branch: "fix/issue", worktreePath: "/tmp/wt", reused: true }],
					},
				},
			}),
		);
		expect(bodyWithDetails).toContain("PR body text");
		expect(bodyWithDetails).toContain("0123456");
		expect(bodyWithDetails).toContain("unit-tests");
		expect(bodyWithDetails).toContain("#9");
		expect(bodyWithDetails).toContain("reused");

		const bodyWithWatch = renderToStaticMarkup(
			createElement(renderer.Body ?? "div", {
				name: "forge",
				args: { op: "run_watch" },
				result: { content: [], details: { watch: { state: "watching" } } },
			}),
		);
		expect(bodyWithWatch).toContain("watch-panel");
	});
});
