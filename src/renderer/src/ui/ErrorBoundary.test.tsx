// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";

const fake = vi.hoisted(() => ({
	reportRendererError: vi.fn(),
}));

vi.mock("../state/telemetry", () => ({
	reportRendererError: fake.reportRendererError,
}));

import { ErrorBoundary } from "./ErrorBoundary";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	fake.reportRendererError.mockClear();
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => {
		root.unmount();
	});
	container.remove();
	vi.restoreAllMocks();
});

describe("ErrorBoundary", () => {
	it("catches synchronous render errors, reports boundary telemetry, and recovers on Retry", () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		let shouldThrow = true;

		function ProblemChild(): ReactNode {
			if (shouldThrow) throw new TypeError("Malformed hunks");
			return <div>Recovered pane</div>;
		}

		act(() => {
			root.render(
				<ErrorBoundary scope="pane" resetKey="tab-1|diff">
					<ProblemChild />
				</ErrorBoundary>,
			);
		});

		const alert = container.querySelector('[role="alert"]');
		expect(alert).not.toBeNull();
		expect(alert?.textContent).toContain("Something went wrong in this panel");
		expect(fake.reportRendererError).toHaveBeenCalledOnce();
		expect(fake.reportRendererError.mock.calls[0]?.[0]).toBe("boundary");
		expect(fake.reportRendererError.mock.calls[0]?.[2]).toMatchObject({ scope: "pane" });

		const retry = [...container.querySelectorAll("button")].find(btn => btn.textContent?.includes("Try again"));
		expect(retry).toBeDefined();

		shouldThrow = false;
		act(() => {
			retry?.click();
		});
		expect(container.textContent).toContain("Recovered pane");
		expect(container.querySelector('[role="alert"]')).toBeNull();
	});

	it("resets on resetKey changes and shows Reload window for app scope", () => {
		vi.spyOn(console, "error").mockImplementation(() => {});

		function ThrowOn({ fail }: { fail: boolean }): ReactNode {
			if (fail) throw new Error("App crash");
			return <div>Healthy</div>;
		}

		act(() => {
			root.render(
				<ErrorBoundary scope="app" resetKey="first">
					<ThrowOn fail={true} />
				</ErrorBoundary>,
			);
		});

		expect(container.textContent).toContain("visual-omp ran into a problem");
		const buttons = [...container.querySelectorAll("button")].map(btn => btn.textContent);
		expect(buttons).toContain("Try again");
		expect(buttons).toContain("Reload window");

		act(() => {
			root.render(
				<ErrorBoundary scope="app" resetKey="second">
					<ThrowOn fail={false} />
				</ErrorBoundary>,
			);
		});
		expect(container.textContent).toContain("Healthy");
	});
});
