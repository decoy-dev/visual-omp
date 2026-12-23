// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import i18next from "i18next";
import type * as ReactI18next from "react-i18next";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { AppDownload, AppInstallMethod, OmpUpdateRun } from "@shared/contracts/updates";
import messages from "../../i18n/en/onboarding.json";

const fake = vi.hoisted(() => ({
	invoke: vi.fn(),
	listeners: new Map<string, (value: unknown) => void>(),
	appOmp: { minVersion: "18.15.0" } as { minVersion?: string } | null,
	updatesState: {
		app: {
			currentVersion: "0.8.10",
			latestVersion: "0.8.11",
			updateAvailable: true,
			tag: "v0.8.11",
			releaseName: null,
			notes: null,
			releaseUrl: null,
			publishedAt: 1,
			assets: [],
			platformAsset: null,
			summary: "Summary",
			checkedAt: 1,
			fromCache: false,
			error: null,
		},
		install: { method: "brew" as AppInstallMethod, appPath: "/Applications/visual-omp.app" as string | null, command: "brew upgrade --cask visual-omp" as string | null, scoopGlobal: false },
		brew: null,
		download: null as AppDownload | null,
		downloadTarget: null as string | null,
		downloadOperation: "update" as const,
		installerOpened: false,
		omp: { currentVersion: "19.2.1", latestVersion: "19.4.0", updateAvailable: true, managedBy: null as string | null, channel: "stable", packageMovedTo: null, checkedAt: 1, fromCache: false, error: null },
		staleChats: [],
		restartingChats: 0,
		operation: null,
	},
}));

vi.mock("../../registry/sheetPresence", () => ({ useSheetPresence: () => ({ open: true, exited: vi.fn(), claim: vi.fn() }) }));
vi.mock("../../state/app", () => ({
	useApp: Object.assign(
		(selector: (state: { omp: { minVersion?: string } | null }) => unknown) => selector({ omp: fake.appOmp }),
		{ getState: () => ({ refreshOmp: vi.fn(async () => {}), openSheet: vi.fn() }) },
	),
}));
vi.mock("./updates", async () => {
	const { ompUpdateState } = await import("@shared/ompUpdates");
	return {
		useUpdates: Object.assign(
			(selector?: (state: typeof fake.updatesState) => unknown) => (selector ? selector(fake.updatesState) : fake.updatesState),
			{ getState: () => fake.updatesState },
		),
		ompUpdateState,
		loadInstall: vi.fn(async () => fake.updatesState.install),
		openInstaller: vi.fn(),
		openReleaseNotes: vi.fn(),
		quitForUpdate: vi.fn(),
		restartStaleChats: vi.fn(),
		acknowledgeOmpNotes: vi.fn(),
		retryAppDownload: vi.fn(),
		startAppRollback: vi.fn(),
		startAppUpdate: vi.fn(),
		startBrewUpgrade: vi.fn(),
	};
});
vi.mock("./PackageManagerSwitch", () => ({
	PackageManagerSuggestion: () => createElement("div", { "data-testid": "package-manager-suggestion" }, "package-manager-suggestion"),
}));
vi.mock("./InlineTerminal", () => ({ InlineTerminal: () => null }));
vi.mock("./ReleaseNotesViewer", () => ({ ReleaseNotesViewer: () => null }));
vi.mock("../../ui", () => {
	const shell = ({ children, footer, title }: { children?: ReactNode; footer?: ReactNode; title?: string }) =>
		createElement("div", null, title && createElement("h2", null, title), children, footer);
	return {
		Button: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => createElement("button", { onClick }, children),
		Dialog: shell,
		DialogContent: shell,
		Expand: ({ children }: { children?: ReactNode }) => children,
		PageSkeleton: () => null,
		PresenceSwap: shell,
		Progress: () => null,
		WorkingIndicator: ({ label }: { label: string }) => createElement("span", null, label),
		toast: vi.fn(),
	};
});
vi.mock("react-i18next", async importOriginal => {
	const actual = await importOriginal<typeof ReactI18next>();
	const { default: i18n } = await import("i18next");
	return { ...actual, useTranslation: () => ({ t: i18n.getFixedT("en", "onboarding"), i18n }) };
});

import { AppUpdateSheet, OmpUpdateSheet } from "./UpdateSheets";

let element: HTMLDivElement;
let root: Root;
beforeAll(async () => {
	await i18next.init({ lng: "en", resources: { en: { onboarding: messages } }, interpolation: { escapeValue: false } });
});
beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	fake.listeners.clear();
	fake.invoke.mockReset();
	fake.appOmp = { minVersion: "18.15.0" };
	fake.updatesState.install = { method: "brew", appPath: "/Applications/visual-omp.app", command: "brew upgrade --cask visual-omp", scoopGlobal: false };
	fake.updatesState.download = null;
	fake.updatesState.installerOpened = false;
	fake.updatesState.downloadTarget = null;
	fake.updatesState.omp.managedBy = null;
	Object.assign(window, {
		vomp: {
			invoke: fake.invoke,
			on: (channel: string, cb: (value: unknown) => void) => { fake.listeners.set(channel, cb); return () => {}; },
		},
	});
	element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
});
afterEach(async () => {
	await act(async () => root.unmount());
	element.remove();
});

it("notes the follow-up omp check in AppUpdateSheet unless omp is externally managed or rolling back", async () => {
	await act(async () => root.render(createElement(AppUpdateSheet, { props: undefined, close: () => {} })));
	expect(element.textContent).toContain("After the new visual-omp starts, it checks for a supported omp update and installs it automatically.");

	fake.updatesState.omp.managedBy = "Homebrew";
	await act(async () => root.render(createElement(AppUpdateSheet, { props: undefined, close: () => {} })));
	expect(element.textContent).not.toContain("checks for a supported omp update");

	fake.updatesState.omp.managedBy = null;
	fake.updatesState.downloadTarget = "0.8.9";
	await act(async () => root.render(createElement(AppUpdateSheet, { props: undefined, close: () => {} })));
	expect(element.textContent).not.toContain("checks for a supported omp update");
});

it("inspects a finished failed run with inspectLastRun without re-spawning, and retries on Try again", async () => {
	const failedRun: OmpUpdateRun = {
		runId: "auto-fail",
		args: ["update"],
		startedAt: 1,
		finishedAt: 2,
		exitCode: 1,
		output: "Network error\n",
		versionAfter: "19.2.1",
		trigger: "app-update",
		targetVersion: "19.4.0",
	};
	const retryRun: OmpUpdateRun = { ...failedRun, runId: "manual-retry", finishedAt: null, exitCode: null, output: "", trigger: "manual" };
	fake.invoke.mockImplementation(async (channel: string) => {
		if (channel === "updates:omp:lastRun") return failedRun;
		if (channel === "updates:omp:run") return retryRun;
		return null;
	});

	await act(async () => root.render(createElement(OmpUpdateSheet, { props: { inspectLastRun: true }, close: () => {} })));
	expect(fake.invoke).toHaveBeenCalledWith("updates:omp:lastRun");
	expect(fake.invoke).not.toHaveBeenCalledWith("updates:omp:run");
	expect(element.textContent).toContain("Network error");
	const retryButton = [...element.querySelectorAll("button")].find(button => button.textContent === "Try again")!;
	expect(retryButton).toBeDefined();
	await act(async () => retryButton.click());
	expect(fake.invoke).toHaveBeenCalledWith("updates:omp:run");
});

it("uses targetVersion instead of unsupported latestVersion in OmpUpdateSheet title", async () => {
	Object.assign(fake.updatesState.omp, {
		currentVersion: "19.7.0",
		latestVersion: "19.8.12",
		targetVersion: "19.8.11",
		updateAvailable: true,
		requiresAppUpdate: true,
	});
	const pendingRun: OmpUpdateRun = {
		runId: "pinned-1",
		args: ["install", "--binary", "--ref", "v19.8.11"],
		startedAt: 1,
		finishedAt: null,
		exitCode: null,
		output: "",
		versionAfter: null,
		trigger: "manual",
		targetVersion: null,
	};
	fake.invoke.mockImplementation(async (channel: string) => {
		if (channel === "updates:omp:lastRun") return pendingRun;
		return null;
	});
	await act(async () => root.render(createElement(OmpUpdateSheet, { props: undefined, close: () => {} })));
	expect(element.querySelector("h2")?.textContent).toBe("Update omp to 19.8.11");
});

it.each([
	{
		label: "unchanged zero-exit run",
		minVersion: "18.15.0",
		run: {
			runId: "auto-unchanged",
			args: ["update"],
			startedAt: 1,
			finishedAt: 2,
			exitCode: 0,
			output: "Still 19.2.1\n",
			versionBefore: "19.2.1",
			versionAfter: "19.2.1",
			trigger: "app-update" as const,
			targetVersion: "19.4.0",
		},
		expectedText: "omp is still 19.2.1",
		expectedOutput: "Still 19.2.1",
	},
	{
		label: "unverified zero-exit run without minimum",
		minVersion: undefined,
		run: {
			runId: "auto-unverified",
			args: ["update"],
			startedAt: 1,
			finishedAt: 2,
			exitCode: 0,
			output: "Updater output\n",
			versionBefore: "19.2.1",
			versionAfter: null,
			trigger: "app-update" as const,
			targetVersion: "19.4.0",
		},
		expectedText: "visual-omp could not read the installed omp version",
		expectedOutput: "Updater output",
	},
])("keeps Try again and warning copy in OmpUpdateSheet for an $label using real ompUpdateState", async ({ minVersion, run, expectedText, expectedOutput }) => {
	fake.appOmp = minVersion ? { minVersion } : null;
	fake.invoke.mockImplementation(async (channel: string) => (channel === "updates:omp:lastRun" ? run : null));
	await act(async () => root.render(createElement(OmpUpdateSheet, { props: { inspectLastRun: true }, close: () => {} })));
	expect(element.textContent).toContain(expectedText);
	expect(element.textContent).toContain(expectedOutput);
	expect(element.textContent).not.toContain("omp is up to date");
	expect([...element.querySelectorAll("button")].find(button => button.textContent === "Try again")).toBeDefined();
});

it("renders silent restart states and hides PackageManagerSuggestion on nsis", async () => {
	fake.updatesState.download = {
		version: "0.8.11",
		fileName: "visual-omp-0.8.11-win-x64.exe",
		filePath: "C:\\temp\\visual-omp-0.8.11-win-x64.exe",
		received: 10,
		total: 10,
		state: "done",
		error: null,
	};

	fake.updatesState.install = { method: "dmg", appPath: null, command: null, scoopGlobal: false };
	await act(async () => root.render(createElement(AppUpdateSheet, { props: undefined, close: () => {} })));
	expect(element.querySelector('[data-testid="package-manager-suggestion"]')).not.toBeNull();

	fake.updatesState.install = { method: "nsis", appPath: "C:\\Users\\Alice\\AppData\\Local\\Programs\\visual-omp\\visual-omp.exe", command: null, scoopGlobal: false };
	fake.updatesState.installerOpened = false;
	await act(async () => root.render(createElement(AppUpdateSheet, { props: undefined, close: () => {} })));
	expect(element.querySelector('[data-testid="package-manager-suggestion"]')).toBeNull();
	expect(element.textContent).toContain("visual-omp quits, installs the update silently, and opens again when it finishes.");
	expect([...element.querySelectorAll("button")].find(button => button.textContent === "Install and restart")).toBeDefined();

	fake.updatesState.installerOpened = true;
	await act(async () => root.render(createElement(AppUpdateSheet, { props: undefined, close: () => {} })));
	expect(element.textContent).toContain("Installing the update and restarting visual-omp…");
	expect([...element.querySelectorAll("button")].find(button => button.textContent === "Install and restart")).toBeUndefined();
});
