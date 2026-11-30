// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { resolveToolRenderer } from "../registry";
import { gitlabRenderer } from "./gitlab";

function renderSummary(args: Record<string, unknown>): HTMLElement {
	const container = document.createElement("div");
	container.innerHTML = renderToStaticMarkup(createElement(gitlabRenderer.Summary, { name: "gitlab", args }));
	return container;
}

function renderBody(args: Record<string, unknown>, result?: { content: []; details?: Record<string, unknown>; isError?: boolean }): HTMLElement {
	const container = document.createElement("div");
	container.innerHTML = renderToStaticMarkup(createElement(gitlabRenderer.Body!, { name: "gitlab", args, result }));
	return container;
}

function renderJob(status?: string, extra: Record<string, unknown> = {}): HTMLElement {
	const container = renderBody(
		{ op: "pipeline_watch", pipeline: "901", repo: "group/project" },
		{
			content: [],
			details: {
				watch: {
					state: "watching",
					repo: "group/project",
					pipelineId: 901,
					ref: "main",
					headSha: "0123456789abcdef0123456789abcdef01234567",
					status: status ?? "running",
					jobs: [{ id: 77, name: "unit-tests", stage: "test", status, durationSeconds: 18, ...extra }],
				},
			},
		},
	);
	return [...container.querySelectorAll<HTMLElement>(".tv-row")].find(row => row.textContent?.includes("unit-tests"))!;
}

describe("GitLab tool renderer", () => {
	it("registers gitlab in the tool renderer registry", () => {
		expect(resolveToolRenderer("gitlab")).toBe(gitlabRenderer);
	});

	it("summarizes search, MR, create, pipeline, job, and file operations", () => {
		expect(renderSummary({ op: "search_code", query: "find  pattern", repo: "group/app" }).textContent).toBe("search_code find pattern group/app");
		expect(renderSummary({ op: "mr_checkout", mr: "42", repo: "group/app" }).textContent).toBe("mr_checkout !42 group/app");
		expect(renderSummary({ op: "mr_update", mr: "!42", repo: "group/app" }).textContent).toBe("mr_update !42 group/app");
		expect(renderSummary({ op: "mr_note", mr: "https://gitlab.example/group/app/-/merge_requests/108" }).textContent).toBe("mr_note !108");
		expect(renderSummary({ op: "mr_discussions", mr: ["1", "2", "3", "4"] }).textContent).toBe("mr_discussions !1, !2, !3, +1 more");
		expect(renderSummary({ op: "mr_create", title: "Add pipeline card" }).textContent).toBe("mr_create Add pipeline card");
		expect(renderSummary({ op: "mr_create", fill: true }).textContent).toBe("mr_create fill from commits");
		expect(renderSummary({ op: "pipeline_watch", pipeline: "901" }).textContent).toBe("pipeline_watch pipeline 901");
		expect(renderSummary({ op: "pipeline_view", mr: "42" }).textContent).toBe("pipeline_view !42 pipeline");
		expect(renderSummary({ op: "pipeline_watch", ref: "release" }).textContent).toBe("pipeline_watch release pipeline");
		expect(renderSummary({ op: "job_log", job: "build-mac", repo: "group/app" }).textContent).toBe("job_log build-mac group/app");
		expect(renderSummary({ op: "file_read", path: "src/index.ts", repo: "group/app", ref: "main" }).textContent).toBe("file_read src/index.ts group/app main");
		expect(renderSummary({}).textContent).toBe("no op ");
	});

	it.each(["pending", "created", "waiting_for_resource", "preparing", "scheduled"])("renders %s pipeline job with pending icon", status => {
		const row = renderJob(status);
		const visual = row.querySelector('[role="img"][aria-label="Pending"]');
		expect(visual).not.toBeNull();
		expect(visual?.querySelector("svg")).not.toBeNull();
		expect(row.textContent).toContain("test: unit-tests");
		expect(row.textContent).toContain("18s");
	});

	it.each([
		["success", "Succeeded", "✓", "tv-ok-text", false],
		["skipped", "Skipped", "⊘", "tv-muted", false],
		["manual", "Manual", "▸", "tv-muted", false],
		["failed", "Failed", "✕", "tv-err-text", false],
		["canceled", "Canceled", "✕", "tv-err-text", false],
		["failed", "Allowed to fail", "!", "tv-warn-text", true],
		["running", "Running", "●", "tv-warn-text", false],
		["constructor", "Unknown status", "○", "tv-faint", false],
		[undefined, "Unknown status", "○", "tv-faint", false],
	])("renders pipeline status %s accurately", (status, label, icon, cls, allowFailure) => {
		const row = renderJob(status, allowFailure ? { allowFailure: true } : {});
		const visual = row.querySelector(`[role="img"][aria-label="${label}"]`);
		expect(visual?.textContent).toBe(icon);
		expect(visual?.classList.contains(cls)).toBe(true);
		if (allowFailure) expect(row.textContent).toContain("(allowed to fail)");
	});

	it("renders watch headers, failed logs, checkouts, and details grids without watch", () => {
		const watchHtml = renderBody(
			{ op: "pipeline_watch", pipeline: "901" },
			{
				content: [],
				details: {
					watch: {
						state: "done",
						repo: "group/project",
						pipelineId: 901,
						ref: "main",
						headSha: "0123456789abcdef",
						status: "failed",
						jobs: [],
						failedLogs: [
							{ jobName: "lint", stage: "verify", jobId: 12, available: true, tail: "error: missing semicolons" },
							{ jobName: "e2e", stage: "test", jobId: 13, available: false },
						],
					},
				},
			},
		);
		expect(watchHtml.textContent).toContain("pipeline #901 (main) 0123456 on group/project");
		expect(watchHtml.textContent).toContain("waiting for pipeline jobs…");
		expect(watchHtml.textContent).toContain("Lint · verify #12");
		expect(watchHtml.textContent).toContain("error: missing semicolons");
		expect(watchHtml.textContent).toContain("e2e · test #13: log tail unavailable");

		const checkoutHtml = renderBody(
			{ op: "mr_checkout", mr: "15" },
			{
				content: [],
				details: {
					repo: "group/project",
					pipelineId: 50,
					failedJobs: ["lint", "test"],
					checkouts: [{ mrIid: 15, branch: "feat/gl", worktreePath: "/Users/alice/repo-wt", reused: true }],
				},
			},
		);
		expect(checkoutHtml.textContent).toContain("!15");
		expect(checkoutHtml.textContent).toContain("feat/gl");
		expect(checkoutHtml.textContent).toContain("~/repo-wt");
		expect(checkoutHtml.textContent).toContain("reused");
		expect(checkoutHtml.textContent).toContain("pipelineId");
		expect(checkoutHtml.textContent).toContain("lint, test");
	});
});
