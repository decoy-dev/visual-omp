// @vitest-environment happy-dom
import { act, createElement, type PropsWithChildren } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OmpUpdateRun } from "@shared/contracts/updates";
import type { OmpStatus } from "@shared/ipc";
import { useApp } from "../../state/app";
import { SetupScreen } from "./SetupScreen";
import type { ButtonProps } from "../../ui/Button";
import "../../i18n";

const fake = vi.hoisted(() => ({ invoke: vi.fn(), start: vi.fn(), kill: vi.fn(), ready: vi.fn(), listener: null as { exit(code: number): void } | null, setOmpRun: null as ((run: OmpUpdateRun | null) => void) | null }));
vi.mock("../../state/app", async () => {
	// The mock factory is hoisted ahead of static imports.
	const { create } = await import("zustand");
	return { deferOmpRecovery: vi.fn(), useApp: create(() => ({ omp: null, sheet: null as { id: string; props?: unknown } | null, closeSheet: vi.fn() })) };
});
vi.mock("./terminal", () => ({ CommandRun: { start: fake.start } }));
vi.mock("./InlineTerminal", () => ({ InlineTerminal: () => createElement("div", null, "Mock installer output") }));
vi.mock("./HelpPage", () => ({ HelpView: () => null }));
vi.mock("./updates", async () => {
	const { create } = await import("zustand");
	const { ompUpdateState } = await import("@shared/ompUpdates");
	const useUpdates = create(() => ({ ompRun: null as OmpUpdateRun | null }));
	fake.setOmpRun = ompRun => useUpdates.setState({ ompRun });
	return {
		OMP_UPDATE_SHEET: "onboarding.ompUpdate",
		ompUpdateState,
		useUpdates,
		OmpUpdateSheet: ({ close, props }: { close(): void; props?: { inspectLastRun?: boolean } }) =>
			createElement("button", { "data-inspect-last-run": String(Boolean(props?.inspectLastRun)), onClick: close }, "Close update"),
	};
});
vi.mock("../../ui", () => ({
	Button: ({ children, onClick, disabled, loading, ref }: ButtonProps) => createElement("button", { ref, onClick, disabled: disabled || loading }, children),
	cn: (...values: unknown[]) => values.filter(Boolean).join(" "),
	Expand: ({ children, open }: PropsWithChildren<{ open: boolean }>) => open ? children : null,
	PresenceSwap: ({ children }: PropsWithChildren) => createElement("div", null, children),
	toast: vi.fn(),
}));

const missing: OmpStatus = { found: false, supported: false, path: null, version: null, problem: null, refused: false, minVersion: "18.15.0", installCommand: "mock-installer" };
const ready: OmpStatus = { ...missing, found: true, supported: true, path: "/mock/omp", version: "18.15.0" };
let element: HTMLDivElement;
let root: Root;
const button = (name: string) => [...element.querySelectorAll("button")].find(node => node.textContent === name)!;
const render = async () => { await act(async () => root.render(createElement(SetupScreen, { onReady: fake.ready }))); };

beforeEach(() => {
	vi.useFakeTimers();
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	fake.invoke.mockReset(); fake.start.mockReset(); fake.kill.mockReset(); fake.ready.mockReset(); fake.listener = null;
	fake.invoke.mockImplementation(async (channel: string) => {
		if (channel === "app:info") return { homeDir: "/mock" };
		if (channel === "omp:status") return ready;
		if (channel === "updates:omp:check") return { managedBy: null };
	});
	fake.start.mockResolvedValue({ attach: (listener: { exit(code: number): void }) => { fake.listener = listener; return () => {}; }, kill: fake.kill });
	Object.assign(window, { vomp: { platform: "darwin", invoke: fake.invoke } });
	useApp.setState({ omp: missing, sheet: null });
	fake.setOmpRun?.(null);
	element = document.createElement("div"); document.body.append(element); root = createRoot(element);
});
afterEach(async () => { await act(async () => root.unmount()); element.remove(); vi.useRealTimers(); });

it("starts the existing installer from Enter and automatically rechecks and advances after success", async () => {
	await render();
	await act(async () => element.querySelector("h1")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
	expect(fake.start).toHaveBeenCalledWith({ command: "mock-installer", cwd: "/mock", cols: 80, rows: 12 });
	await act(async () => fake.listener!.exit(0));
	expect(fake.invoke).toHaveBeenCalledWith("omp:status", true);
	expect(element.querySelector("h1")?.textContent).toBe("omp is ready");
	expect(fake.ready).not.toHaveBeenCalled();
	await act(async () => vi.advanceTimersByTime(600));
	expect(useApp.getState().omp).toEqual(ready);
	expect(fake.ready).toHaveBeenCalledOnce();
});

it("stops a running installer when setup closes", async () => {
	await render(); await act(async () => button("Run installer").click());
	await act(async () => root.unmount()); root = createRoot(element);
	expect(fake.kill).toHaveBeenCalledOnce();
});

it("keeps Windows refusal checks available and retains failed status", async () => {
	const refused = { ...missing, refused: true, path: "C:\\omp\\omp.exe", problem: "Windows refused to start omp." };
	useApp.setState({ omp: refused }); fake.invoke.mockResolvedValueOnce(refused);
	await render();
	expect(button("Check for omp").disabled).toBe(false);
	await act(async () => button("Check for omp").click());
	expect(element.textContent).toContain("Windows still didn't start omp");
	expect(fake.ready).not.toHaveBeenCalled();
});

it("reuses the existing update dialog for an unsupported omp", async () => {
	useApp.setState({ omp: { ...ready, supported: false, version: "18.0.0" } });
	await render(); await act(async () => button("Update omp").click());
	expect(button("Close update")).toBeDefined();
	await act(async () => button("Close update").click());
	expect(fake.invoke).toHaveBeenCalledWith("updates:omp:check", true);
	expect(fake.invoke).toHaveBeenCalledWith("omp:status", true);
	expect(fake.start).not.toHaveBeenCalled();
});

it("disables updating omp when the latest omp release requires a newer visual-omp", async () => {
	useApp.setState({ omp: { ...ready, supported: false, version: "18.0.0" } });
	fake.invoke.mockImplementation(async (channel: string) => {
		if (channel === "app:info") return { homeDir: "/mock" };
		if (channel === "omp:status") return ready;
		if (channel === "updates:omp:check") {
			return {
				currentVersion: "18.0.0",
				latestVersion: "99.0.0",
				updateAvailable: false,
				requiresAppUpdate: true,
				maxSupportedVersion: "19.2.1",
				managedBy: null,
			};
		}
	});
	await render();
	await act(async () => {});
	expect(element.textContent).toContain("The latest omp (99.0.0) needs a newer version of visual-omp.");
	expect(element.querySelector("code")).toBeNull();
	expect(button("Update omp").disabled).toBe(true);
	expect(button("Copy command").disabled).toBe(true);
	expect(button("Check for omp").disabled).toBe(false);
});

it("keeps updating omp enabled with the pinned installer command when tooOld and upstream exceeds the cap", async () => {
	const writeText = vi.fn(async () => {});
	const previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
	Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
	try {
		useApp.setState({ omp: { ...ready, supported: false, version: "19.0.0" } });
		fake.invoke.mockImplementation(async (channel: string) => {
			if (channel === "app:info") return { homeDir: "/mock" };
			if (channel === "omp:status") return ready;
			if (channel === "updates:omp:check") {
				return {
					currentVersion: "19.0.0",
					latestVersion: "19.8.12",
					updateAvailable: true,
					targetVersion: "19.8.11",
					requiresAppUpdate: true,
					maxSupportedVersion: "19.8.11",
					managedBy: null,
				};
			}
		});
		await render();
		await act(async () => {});
		expect(element.textContent).toContain("visual-omp installs omp v19.8.11");
		expect(element.textContent).toContain("omp v19.8.12 needs a newer version of visual-omp.");
		expect(element.querySelector("code")?.textContent).toBe("curl -fsSL https://omp.sh/install | sh -s -- --binary --ref v19.8.11");
		expect(button("Update omp").disabled).toBe(false);
		expect(button("Copy command").disabled).toBe(false);
		await act(async () => button("Copy command").click());
		expect(writeText).toHaveBeenCalledWith("curl -fsSL https://omp.sh/install | sh -s -- --binary --ref v19.8.11");
	} finally {
		if (previousClipboard) Object.defineProperty(navigator, "clipboard", previousClipboard);
		else delete (navigator as { clipboard?: Clipboard }).clipboard;
	}
});

it("shows an installer startup error without leaving the step", async () => {
	fake.start.mockRejectedValueOnce(new Error("Shell unavailable"));
	await render(); await act(async () => button("Run installer").click());
	expect(element.querySelector('[role="alert"]')?.textContent).toContain("Shell unavailable");
	expect(fake.ready).not.toHaveBeenCalled();
});

it("retains a nonzero installer exit and offers a retry without advancing", async () => {
	await render(); await act(async () => button("Run installer").click());
	await act(async () => fake.listener!.exit(9));
	expect(element.textContent).toContain("The installer stopped with an error (code 9)");
	expect(button("Run installer").disabled).toBe(false);
	expect(fake.invoke.mock.calls.some(call => call[0] === "omp:status")).toBe(false);
	expect(fake.ready).not.toHaveBeenCalled();
});

it("keeps setup open when the installer succeeds but omp is still unavailable", async () => {
	fake.invoke.mockImplementation(async (channel: string) => {
		if (channel === "app:info") return { homeDir: "/mock" };
		if (channel === "omp:status") return missing;
	});
	await render(); await act(async () => button("Run installer").click());
	await act(async () => fake.listener!.exit(0));
	expect(element.textContent).toContain("add its folder to PATH");
	expect(button("Check for omp").disabled).toBe(false);
	await act(async () => vi.advanceTimersByTime(1000));
	expect(fake.ready).not.toHaveBeenCalled();
	expect(useApp.getState().omp).toEqual(missing);
});

it("kills a pending installer run that resolves after setup has unmounted", async () => {
	const run = { attach: vi.fn(() => () => {}), kill: fake.kill };
	const pending = Promise.withResolvers<typeof run>();
	fake.start.mockReturnValueOnce(pending.promise);
	await render(); await act(async () => button("Run installer").click());
	await act(async () => root.unmount()); root = createRoot(element);
	await act(async () => pending.resolve(run));
	expect(fake.kill).toHaveBeenCalledOnce();
	expect(run.attach).not.toHaveBeenCalled();
	expect(fake.ready).not.toHaveBeenCalled();
});

it("auto-opens OmpUpdateSheet for an active post-upgrade run and rechecks on completion", async () => {
	const autoRun: OmpUpdateRun = {
		runId: "auto-setup-1",
		args: ["update"],
		startedAt: 1,
		finishedAt: null,
		exitCode: null,
		output: "",
		versionAfter: null,
		trigger: "app-update",
		targetVersion: "19.4.0",
	};
	useApp.setState({ omp: { ...ready, supported: false, version: "18.0.0" } });
	fake.setOmpRun?.(autoRun);
	await render();
	const closeUpdate = button("Close update");
	expect(closeUpdate).toBeDefined();
	expect(closeUpdate.getAttribute("data-inspect-last-run")).toBe("true");
	await act(async () => {
		fake.setOmpRun?.({ ...autoRun, finishedAt: 2, exitCode: 0, versionAfter: "19.4.0" });
	});
	expect(fake.invoke).toHaveBeenCalledWith("omp:status", true);
	await act(async () => vi.advanceTimersByTime(600));
	expect(fake.ready).toHaveBeenCalledOnce();
});
