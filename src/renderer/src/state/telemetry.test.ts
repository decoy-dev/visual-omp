// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	prefs: { sendCrashReports: true } as { sendCrashReports: boolean } | null,
	homeDir: "/Users/alice-secret-home" as string | null,
}));

vi.mock("./app", () => ({
	useApp: { getState: () => state },
}));

import { classifyErrorType, installRendererErrorTelemetry, redactHomePaths, reportRendererError } from "./telemetry";

describe("renderer error telemetry", () => {
	const invoke = vi.fn(async (_channel: string, _payload?: unknown) => undefined);
	let cleanup: (() => void) | null = null;

	beforeEach(() => {
		invoke.mockClear();
		state.prefs = { sendCrashReports: true };
		state.homeDir = "/Users/alice-secret-home";
		(window as unknown as { vomp?: unknown }).vomp = { invoke };
		cleanup = installRendererErrorTelemetry();
	});

	afterEach(() => {
		cleanup?.();
		cleanup = null;
	});

	it("redacts POSIX, Windows, and slash-normalized home paths to ~", () => {
		expect(redactHomePaths("/Users/alice-secret-home/repo/index.ts:12", "/Users/alice-secret-home")).toBe("~/repo/index.ts:12");
		expect(redactHomePaths("C:\\Users\\BobSecretHome\\repo\\main.ts", "C:\\Users\\BobSecretHome")).toBe("~\\repo\\main.ts");
		expect(redactHomePaths("C:/Users/BobSecretHome/repo/config.yml", "C:\\Users\\BobSecretHome")).toBe("~/repo/config.yml");
		expect(redactHomePaths("Failed at /home/carol-private/app.ts", null)).toBe("Failed at ~/app.ts");
	});

	it("forwards window error events with redacted paths when enabled", () => {
		const err = new TypeError("Failure in /Users/alice-secret-home/secret.ts");
		window.dispatchEvent(
			new ErrorEvent("error", {
				message: err.message,
				filename: "/Users/alice-secret-home/secret.ts",
				error: err,
			}),
		);

		expect(invoke).toHaveBeenCalledOnce();
		const [channel, payload] = invoke.mock.calls[0]!;
		expect(channel).toBe("app:rendererError");
		expect(payload).toMatchObject({
			kind: "error",
			errorType: "TypeError",
			message: "Failure in ~/secret.ts",
			filename: "~/secret.ts",
		});
		expect(JSON.stringify(payload)).not.toContain("alice-secret-home");
	});

	it("forwards unhandledrejection events with redacted Windows paths", () => {
		state.homeDir = "C:\\Users\\BobSecretHome";
		const event = new Event("unhandledrejection") as PromiseRejectionEvent;
		Object.defineProperty(event, "reason", { value: new RangeError("Failed at C:/Users/BobSecretHome/.omp/config.yml") });
		window.dispatchEvent(event);

		expect(invoke).toHaveBeenCalledOnce();
		const [, payload] = invoke.mock.calls[0]!;
		expect(payload).toMatchObject({
			kind: "unhandledrejection",
			errorType: "RangeError",
			message: "Failed at ~/.omp/config.yml",
		});
		expect(JSON.stringify(payload)).not.toContain("BobSecretHome");
	});

	it("sends zero telemetry calls when sendCrashReports is false or prefs are null", () => {
		state.prefs = { sendCrashReports: false };
		reportRendererError("boundary", new Error("Secret /Users/alice-secret-home/a.ts"), { scope: "pane" });
		window.dispatchEvent(new ErrorEvent("error", { message: "boom", error: new Error("boom") }));
		expect(invoke).not.toHaveBeenCalled();

		state.prefs = null;
		reportRendererError("error", "non-error");
		expect(invoke).not.toHaveBeenCalled();
		expect(classifyErrorType("bad")).toBe("NonError");
	});
});
