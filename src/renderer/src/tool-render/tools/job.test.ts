// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import "../../i18n";
import { jobRenderer } from "./job";
import { waitRenderer } from "./wait";

describe.each([["job", jobRenderer], ["wait", waitRenderer]] as const)("%s job names", (name, renderer) => {
	it("leads with the purpose and keeps the command as secondary text", () => {
		const container = document.createElement("div");
		container.innerHTML = renderToStaticMarkup(createElement(renderer.Body!, {
			name, args: {}, running: false,
			result: { content: [], details: { jobs: [{ id: "bg_1", type: "bash", status: "running", intent: "Checking the release build", label: "npm run build" }] } },
		}));
		const row = [...container.querySelectorAll(".tv-row")].find(element => element.textContent?.includes("bg_1"))!;
		expect(row.textContent).toContain("Checking the release build");
		expect(row.textContent).not.toContain("npm run build");
		const command = row.nextElementSibling!;
		expect(command.textContent).toBe("npm run build");
		expect(command.classList.contains("text-fg-faint")).toBe(true);
	});

	it.each([undefined, "", "   "])("falls back to the command when intent is %s", intent => {
		const container = document.createElement("div");
		container.innerHTML = renderToStaticMarkup(createElement(renderer.Body!, {
			name, args: {}, running: false,
			result: { content: [], details: { jobs: [{ id: "bg_old", type: "eval", status: "completed", intent, label: "print(results)" }] } },
		}));
		const row = [...container.querySelectorAll(".tv-row")].find(element => element.textContent?.includes("bg_old"))!;
		expect(row.textContent).toContain("print(results)");
		expect(row.nextElementSibling).toBeNull();
	});

	it("shows retry countdown and error reason for running tasks", () => {
		const container = document.createElement("div");
		container.innerHTML = renderToStaticMarkup(createElement(renderer.Body!, {
			name, args: {}, running: false,
			result: {
				content: [],
				details: {
					jobs: [{
						id: "task_1",
						type: "task",
						status: "running",
						label: "task_1",
						retry: { attempt: 7, maxAttempts: 10, remainingMs: 45_000, errorMessage: "rate limit exceeded" },
					}],
				},
			},
		}));
		const retry = container.querySelector("p.text-warn")!;
		expect(retry).not.toBeNull();
		expect(retry.textContent).toBe("retrying 7/10 in 45s: rate limit exceeded");
	});

	it("collapses whitespace and truncates long retry error messages at 160 characters", () => {
		const longError = `  provider\n  busy  ${"x".repeat(200)}`;
		const container = document.createElement("div");
		container.innerHTML = renderToStaticMarkup(createElement(renderer.Body!, {
			name, args: {}, running: false,
			result: {
				content: [],
				details: {
					jobs: [{
						id: "task_long",
						type: "task",
						status: "running",
						label: "task_long",
						retry: { attempt: 3, maxAttempts: 8, remainingMs: 5_000, errorMessage: longError },
					}],
				},
			},
		}));
		const retry = container.querySelector("p.text-warn")!;
		expect(retry.textContent).toBe(`retrying 3/8 in 5.0s: ${`provider busy ${"x".repeat(200)}`.slice(0, 160)}…`);
	});

	it("omits the trailing colon when retry has no errorMessage and omits the countdown when remainingMs is 0", () => {
		const container = document.createElement("div");
		container.innerHTML = renderToStaticMarkup(createElement(renderer.Body!, {
			name, args: {}, running: false,
			result: {
				content: [],
				details: {
					jobs: [
						{
							id: "task_2",
							type: "task",
							status: "running",
							label: "task_2",
							retry: { attempt: 2, maxAttempts: 5, remainingMs: 10_000 },
						},
						{
							id: "task_3",
							type: "task",
							status: "running",
							label: "task_3",
							retry: { attempt: 1, maxAttempts: 3, remainingMs: 0, errorMessage: "   " },
						},
					],
				},
			},
		}));
		const retries = [...container.querySelectorAll("p.text-warn")].map(element => element.textContent);
		expect(retries).toEqual(["retrying 2/5 in 10s", "retrying 1/3"]);
	});

	it("omits retry lines for settled jobs and malformed retry payloads", () => {
		const container = document.createElement("div");
		container.innerHTML = renderToStaticMarkup(createElement(renderer.Body!, {
			name, args: {}, running: false,
			result: {
				content: [],
				details: {
					jobs: [
						{
							id: "task_done",
							type: "task",
							status: "completed",
							label: "task_done",
							retry: { attempt: 2, maxAttempts: 5, remainingMs: 10_000, errorMessage: "stale error" },
						},
						{
							id: "task_failed",
							type: "task",
							status: "failed",
							label: "task_failed",
							retry: { attempt: 5, maxAttempts: 5, remainingMs: 1_000, errorMessage: "stale error" },
						},
						{
							id: "task_bad_attempt",
							type: "task",
							status: "running",
							label: "task_bad_attempt",
							retry: { attempt: 0, maxAttempts: 5, remainingMs: 1_000 },
						},
						{
							id: "task_bad_max",
							type: "task",
							status: "running",
							label: "task_bad_max",
							retry: { attempt: 1, maxAttempts: -2, remainingMs: 1_000 },
						},
						{
							id: "task_bad_remaining",
							type: "task",
							status: "running",
							label: "task_bad_remaining",
							retry: { attempt: 1, maxAttempts: 3, remainingMs: -1 },
						},
						{
							id: "task_bad_shape",
							type: "task",
							status: "running",
							label: "task_bad_shape",
							retry: "soon",
						},
					],
				},
			},
		}));
		expect(container.querySelector("p.text-warn")).toBeNull();
		expect(container.textContent).not.toContain("retrying");
	});
});

describe("interrupted waits", () => {
	// omp 18.18.9 tui/src/tools/wait.ts: the message arrives as its own turn after the wait.
	const interrupted = { content: [{ type: "text", text: "Wait interrupted by message." }], details: { op: "wait", jobs: [], interrupted: true } };
	const render = (component: typeof waitRenderer.Summary, result: unknown) =>
		renderToStaticMarkup(createElement(component, { name: "wait", args: {}, running: false, result: result as never }));

	it("says the wait ended for a message and shows no job snapshot", () => {
		expect(render(waitRenderer.Summary, interrupted)).toContain("interrupted by message");
		expect(render(waitRenderer.Body!, interrupted)).toBe("");
	});

	it("keeps job details for a failed interrupted result", () => {
		const failed = { ...interrupted, isError: true, details: { ...interrupted.details, jobs: [{ id: "bg_7", type: "bash", status: "running", intent: "Checking the release build", label: "npm run build" }] } };
		expect(render(waitRenderer.Summary, failed)).not.toContain("interrupted by message");
		expect(render(waitRenderer.Body!, failed)).toContain("Checking the release build");
	});
});
