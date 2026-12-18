import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import type * as ChildProcess from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { AppDownload, AppInstallInfo } from "@shared/contracts/updates";
import { installerName, nsisSilentUpdateArgs, WINDOWS_NSIS_APP_GUID } from "../services/updates";

const fake = vi.hoisted(() => ({
	root: "",
	currentVersion: "1.0.2",
	releaseVersion: "1.0.3",
	isPackaged: true,
	digest: "",
	openPath: vi.fn(),
	spawn: vi.fn(),
	execFile: vi.fn(),
	quit: vi.fn(),
	exit: vi.fn(),
	launchCanceledCount: 0,
	willQuitListeners: new Set<(event?: { preventDefault?: () => void }) => void>(),
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	events: [] as AppDownload[],
	existingWindowsPaths: new Set<string>(),
	simulateWindowsFs: false,
}));

vi.mock("node:child_process", async importOriginal => ({
	...(await importOriginal<typeof ChildProcess>()),
	spawn: (...args: unknown[]) => fake.spawn(...args),
	execFile: (...args: unknown[]) => fake.execFile(...args),
}));

vi.mock("node:fs/promises", async importOriginal => {
	const actual = await importOriginal<typeof FsPromises>();
	return {
		...actual,
		access: async (...args: Parameters<typeof actual.access>) => {
			const target = String(args[0]);
			if (fake.simulateWindowsFs && /^[A-Za-z]:\\/.test(target)) {
				if (fake.existingWindowsPaths.has(target.toLowerCase())) return;
				throw Object.assign(new Error(`ENOENT: ${target}`), { code: "ENOENT" });
			}
			return actual.access(...args);
		},
	};
});

vi.mock("electron", () => ({
	app: {
		get isPackaged() { return fake.isPackaged; },
		getPath: () => fake.root,
		getVersion: () => fake.currentVersion,
		on: vi.fn(),
		once: (event: string, listener: (event?: { preventDefault?: () => void }) => void) => {
			if (event === "will-quit") fake.willQuitListeners.add(listener);
		},
		off: (event: string, listener: (event?: { preventDefault?: () => void }) => void) => {
			if (event === "will-quit") fake.willQuitListeners.delete(listener);
		},
		quit: (...args: unknown[]) => fake.quit(...args),
		exit: (...args: unknown[]) => fake.exit(...args),
	},
	shell: {
		openPath: fake.openPath,
		showItemInFolder: vi.fn(),
	},
}));

vi.mock("../attention", () => ({ tagScoopShortcut: vi.fn() }));
vi.mock("../env", () => ({ userEnv: async () => ({}) }));
vi.mock("../ipc", () => ({
	handle: (channel: string, handler: (...args: unknown[]) => unknown) => fake.handlers.set(channel, handler),
	broadcast: (channel: string, value: AppDownload | null) => {
		if (channel === "updates:app:download" && value) fake.events.push({ ...value });
		if (channel === "updates:app:launchCanceled") fake.launchCanceledCount++;
	},
}));
vi.mock("../omp/cli", () => ({ runOmp: vi.fn() }));
vi.mock("../omp/locate", () => ({ ompPath: vi.fn(), ompStatus: vi.fn() }));
vi.mock("../omp/refused", () => ({ ompStartError: vi.fn() }));

const installerBytes = new TextEncoder().encode("nsis silent installer payload");
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
const originalExecPath = Object.getOwnPropertyDescriptor(process, "execPath");
const runningWinExe = "C:\\Users\\Alice\\AppData\\Local\\Programs\\visual-omp\\visual-omp.exe";

function emitWillQuit(event?: { preventDefault?: () => void }): void {
	const listeners = [...fake.willQuitListeners];
	fake.willQuitListeners.clear();
	for (const listener of listeners) listener(event);
}

async function bootFreshUpdates(): Promise<{ cancelPendingAppUpdateLaunch: () => Promise<void> }> {
	fake.handlers.clear();
	vi.resetModules();
	vi.useFakeTimers();
	(await import("./updates")).register();
	const { cancelPendingAppUpdateLaunch } = await import("./updates/app-install");
	vi.clearAllTimers();
	vi.useRealTimers();
	return { cancelPendingAppUpdateLaunch };
}

async function invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T> {
	const handler = fake.handlers.get(channel);
	if (!handler) throw new Error(`Missing handler: ${channel}`);
	return (await handler(...args)) as T;
}

beforeAll(async () => {
	vi.stubEnv("VOMP_UPDATE_FEED", "");
	Object.defineProperty(process, "platform", { value: "win32", configurable: true });
	Object.defineProperty(process, "arch", { value: "x64", configurable: true });
	Object.defineProperty(process, "execPath", { value: runningWinExe, configurable: true });
	fake.root = await mkdtemp(join(tmpdir(), "vomp-nsis-updates-"));
	fake.digest = `sha256:${createHash("sha256").update(installerBytes).digest("hex")}`;
	vi.stubGlobal("fetch", vi.fn(async (raw: URL | string) => {
		if (String(raw).startsWith("https://api.github.com/")) {
			const versions = [fake.releaseVersion, fake.currentVersion, "1.0.1"];
			return Response.json(versions.map(version => {
				const name = installerName(version, "win32", "x64");
				if (!name) throw new Error(`Missing installer name for ${version}`);
				return {
					tag_name: `v${version}`,
					html_url: `https://github.com/decoy-dev/visual-omp/releases/tag/v${version}`,
					draft: false,
					prerelease: false,
					assets: [{
						name,
						browser_download_url: `https://github.com/decoy-dev/visual-omp/releases/download/v${version}/${name}`,
						size: installerBytes.length,
						digest: fake.digest,
					}],
				};
			}));
		}
		return new Response(installerBytes);
	}));
});

afterAll(async () => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
	if (originalArch) Object.defineProperty(process, "arch", originalArch);
	if (originalExecPath) Object.defineProperty(process, "execPath", originalExecPath);
	await rm(fake.root, { recursive: true, force: true });
});

beforeEach(async () => {
	fake.currentVersion = "1.0.2";
	fake.releaseVersion = "1.0.3";
	fake.isPackaged = true;
	fake.simulateWindowsFs = false;
	fake.existingWindowsPaths.clear();
	fake.willQuitListeners.clear();
	fake.events.length = 0;
	fake.launchCanceledCount = 0;
	fake.openPath.mockReset().mockResolvedValue("");
	fake.quit.mockReset();
	fake.exit.mockReset();
	fake.spawn.mockReset().mockImplementation(() => {
		const child = new EventEmitter() as EventEmitter & { unref: ReturnType<typeof vi.fn> };
		child.unref = vi.fn();
		return child;
	});
	fake.execFile.mockReset().mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
		cb(null, "");
	});
	await rm(join(fake.root, "update-pending.json"), { force: true });
	await rm(join(fake.root, "preferences.json"), { force: true });
});

async function stageInstaller(targetVersion?: string): Promise<AppDownload> {
	await invoke("updates:app:check", true);
	fake.events.length = 0;
	const started = await invoke<AppDownload>("updates:app:download", targetVersion);
	if (started.state !== "done") await expect.poll(() => fake.events.at(-1)?.state).toBe("done");
	return started;
}

it("arms silent NSIS launch on will-quit for packaged updates, rollbacks, and reinstalls", async () => {
	await bootFreshUpdates();

	// Forward update: records pending, quits, and spawns silently only on will-quit.
	const updateDownload = await stageInstaller();
	await invoke("updates:app:runInstaller");
	expect(fake.openPath).not.toHaveBeenCalled();
	expect(fake.spawn).not.toHaveBeenCalled();
	expect(fake.quit).toHaveBeenCalledTimes(1);
	expect(fake.willQuitListeners.size).toBe(1);
	const pendingUpdate = JSON.parse(await readFile(join(fake.root, "update-pending.json"), "utf8"));
	expect(pendingUpdate).toMatchObject({ method: "nsis", from: "1.0.2", to: "1.0.3" });

	emitWillQuit();
	expect(fake.spawn).toHaveBeenCalledWith(updateDownload.filePath, nsisSilentUpdateArgs(), {
		detached: true,
		stdio: "ignore",
		windowsHide: true,
	});
	const child = fake.spawn.mock.results[0]?.value as { unref: ReturnType<typeof vi.fn> } | undefined;
	expect(child?.unref).toHaveBeenCalledTimes(1);

	// Reinstall: does not write pending file or skip preference, still spawns silently on will-quit.
	await rm(join(fake.root, "update-pending.json"), { force: true });
	fake.spawn.mockClear();
	fake.quit.mockClear();
	const reinstallDownload = await stageInstaller("1.0.2");
	await invoke("updates:app:runInstaller");
	await expect(access(join(fake.root, "update-pending.json"))).rejects.toThrow();
	expect(fake.quit).toHaveBeenCalledTimes(1);
	emitWillQuit();
	expect(fake.spawn).toHaveBeenCalledWith(reinstallDownload.filePath, nsisSilentUpdateArgs(), {
		detached: true,
		stdio: "ignore",
		windowsHide: true,
	});

	// Rollback: sets skip boundary before exit and spawns silently on will-quit.
	fake.spawn.mockClear();
	fake.quit.mockClear();
	const rollbackDownload = await stageInstaller("1.0.1");
	await invoke("updates:app:runInstaller");
	const prefs = JSON.parse(await readFile(join(fake.root, "preferences.json"), "utf8"));
	expect(prefs.appUpdateSkipThrough).toBe("1.0.2");
	const pendingRollback = JSON.parse(await readFile(join(fake.root, "update-pending.json"), "utf8"));
	expect(pendingRollback).toMatchObject({ method: "nsis", from: "1.0.2", to: "1.0.1" });
	emitWillQuit();
	expect(fake.spawn).toHaveBeenCalledWith(rollbackDownload.filePath, nsisSilentUpdateArgs(), {
		detached: true,
		stdio: "ignore",
		windowsHide: true,
	});
});

it("disarms pending will-quit launch and reverts rollback state when quit aborts", async () => {
	const { cancelPendingAppUpdateLaunch } = await bootFreshUpdates();
	const { getPrefs } = await import("../prefs");

	// Canceling when nothing is armed is a no-op and does not notify the renderer.
	await cancelPendingAppUpdateLaunch();
	expect(fake.launchCanceledCount).toBe(0);

	await stageInstaller("1.0.1");
	await invoke("updates:app:runInstaller");
	expect(fake.willQuitListeners.size).toBe(1);
	expect(getPrefs().appUpdateSkipThrough).toBe("1.0.2");
	const checkedWhileArmed = await invoke<{ skippedThroughVersion: string | null }>("updates:app:check", false);
	expect(checkedWhileArmed.skippedThroughVersion).toBe("1.0.2");

	await cancelPendingAppUpdateLaunch();
	expect(fake.launchCanceledCount).toBe(1);
	expect(fake.willQuitListeners.size).toBe(0);
	expect(getPrefs().appUpdateSkipThrough).toBeNull();
	const prefsOnDisk = JSON.parse(await readFile(join(fake.root, "preferences.json"), "utf8"));
	expect(prefsOnDisk.appUpdateSkipThrough).toBeNull();
	const checkedAfterCancel = await invoke<{ skippedThroughVersion: string | null }>("updates:app:check", false);
	expect(checkedAfterCancel.skippedThroughVersion).toBeNull();
	await expect(access(join(fake.root, "update-pending.json"))).rejects.toThrow();

	// Repeated cancellation once disarmed emits nothing further.
	await cancelPendingAppUpdateLaunch();
	expect(fake.launchCanceledCount).toBe(1);

	// Subsequent normal quits never launch the canceled installer.
	emitWillQuit();
	expect(fake.spawn).not.toHaveBeenCalled();
	expect(fake.openPath).not.toHaveBeenCalled();
});

it("falls back to shell.openPath when silent installer spawn throws or emits an error", async () => {
	await bootFreshUpdates();

	const first = await stageInstaller();
	fake.spawn.mockImplementationOnce(() => {
		throw new Error("spawn EACCES");
	});
	await invoke("updates:app:runInstaller");
	emitWillQuit();
	expect(fake.openPath).toHaveBeenCalledWith(first.filePath);

	fake.openPath.mockClear();
	const emittedChild = new EventEmitter() as EventEmitter & { unref: ReturnType<typeof vi.fn> };
	emittedChild.unref = vi.fn();
	fake.spawn.mockReturnValueOnce(emittedChild);
	const second = await stageInstaller();
	await invoke("updates:app:runInstaller");
	emitWillQuit();
	emittedChild.emit("error", new Error("ENOENT"));
	expect(fake.openPath).toHaveBeenCalledWith(second.filePath);
});

it("defers exit on will-quit until silent NSIS spawn settles or openPath fallback completes", async () => {
	await bootFreshUpdates();

	const first = await stageInstaller();
	const spawnedChild = new EventEmitter() as EventEmitter & { unref: ReturnType<typeof vi.fn> };
	spawnedChild.unref = vi.fn();
	fake.spawn.mockReturnValueOnce(spawnedChild);
	await invoke("updates:app:runInstaller");
	const preventFirst = vi.fn();
	emitWillQuit({ preventDefault: preventFirst });
	expect(preventFirst).toHaveBeenCalledTimes(1);
	expect(fake.spawn).toHaveBeenCalledWith(first.filePath, nsisSilentUpdateArgs(), {
		detached: true,
		stdio: "ignore",
		windowsHide: true,
	});
	expect(fake.exit).not.toHaveBeenCalled();
	spawnedChild.emit("spawn");
	expect(spawnedChild.unref).toHaveBeenCalledTimes(1);
	expect(fake.exit).toHaveBeenCalledWith(0);
	expect(fake.openPath).not.toHaveBeenCalled();

	fake.exit.mockClear();
	let resolveOpenPath: (value: string) => void = () => {};
	fake.openPath.mockImplementationOnce(() => new Promise<string>(resolve => {
		resolveOpenPath = resolve;
	}));
	const errorChild = new EventEmitter() as EventEmitter & { unref: ReturnType<typeof vi.fn> };
	errorChild.unref = vi.fn();
	fake.spawn.mockReturnValueOnce(errorChild);
	const second = await stageInstaller();
	await invoke("updates:app:runInstaller");
	const preventSecond = vi.fn();
	emitWillQuit({ preventDefault: preventSecond });
	expect(preventSecond).toHaveBeenCalledTimes(1);
	errorChild.emit("error", new Error("EACCES"));
	expect(fake.openPath).toHaveBeenCalledWith(second.filePath);
	expect(fake.exit).not.toHaveBeenCalled();
	resolveOpenPath("");
	await expect.poll(() => fake.exit.mock.calls.length).toBe(1);
	expect(fake.exit).toHaveBeenCalledWith(0);
});

it("opens unpackaged development NSIS builds interactively without quitting", async () => {
	fake.isPackaged = false;
	await bootFreshUpdates();
	const staged = await stageInstaller();
	await invoke("updates:app:runInstaller");
	expect(fake.openPath).toHaveBeenCalledWith(staged.filePath);
	expect(fake.quit).not.toHaveBeenCalled();
	expect(fake.spawn).not.toHaveBeenCalled();
});

it("reports failed nsis updates and rollbacks immediately on next launch", async () => {
	await bootFreshUpdates();
	const pendingPath = join(fake.root, "update-pending.json");

	await writeFile(pendingPath, JSON.stringify({ method: "nsis", from: "1.0.2", to: "1.0.3", at: Date.now() }));
	const updateOutcome = await invoke("updates:app:outcome");
	expect(updateOutcome).toEqual({ method: "nsis", from: "1.0.2", to: "1.0.3", running: "1.0.2", updated: false });
	await expect(access(pendingPath)).rejects.toThrow();

	await writeFile(pendingPath, JSON.stringify({ method: "nsis", from: "1.0.3", to: "1.0.2", at: Date.now() }));
	fake.currentVersion = "1.0.3";
	const rollbackOutcome = await invoke("updates:app:outcome");
	expect(rollbackOutcome).toEqual({ method: "nsis", from: "1.0.3", to: "1.0.2", running: "1.0.3", updated: false });
	await expect(access(pendingPath)).rejects.toThrow();
});

it("queries HKLM GUID keys via reg.exe and reports existing legacy all-users installs", async () => {
	fake.simulateWindowsFs = true;
	fake.existingWindowsPaths.add("c:\\program files\\visual-omp\\visual-omp.exe");
	fake.execFile.mockImplementation((bin: string, args: string[], opts: { timeout: number; windowsHide: boolean }, cb: (err: Error | null, stdout: string) => void) => {
		expect(bin).toMatch(/\\system32\\reg\.exe$/i);
		expect(opts.timeout).toBe(3000);
		expect(opts.windowsHide).toBe(true);
		const key = args[1] ?? "";
		if (key === `HKLM\\Software\\${WINDOWS_NSIS_APP_GUID}`) {
			cb(null, `HKEY_LOCAL_MACHINE\\Software\\${WINDOWS_NSIS_APP_GUID}\r\n    InstallLocation    REG_SZ    C:\\Program Files\\visual-omp\r\n`);
			return;
		}
		if (key === `HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${WINDOWS_NSIS_APP_GUID}`) {
			cb(null, `HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${WINDOWS_NSIS_APP_GUID}\r\n    UninstallString    REG_SZ    "D:\\Removed\\visual-omp\\Uninstall visual-omp.exe" /allusers\r\n`);
			return;
		}
		cb(new Error("The system was unable to find the specified registry key"), "");
	});

	await bootFreshUpdates();
	const found = await invoke<AppInstallInfo>("updates:app:install");
	expect(fake.execFile).toHaveBeenCalledTimes(4);
	expect(fake.execFile.mock.calls.map(call => (call[1] as string[])[1])).toEqual([
		`HKLM\\Software\\${WINDOWS_NSIS_APP_GUID}`,
		`HKLM\\Software\\WOW6432Node\\${WINDOWS_NSIS_APP_GUID}`,
		`HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${WINDOWS_NSIS_APP_GUID}`,
		`HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${WINDOWS_NSIS_APP_GUID}`,
	]);
	expect(found.method).toBe("nsis");
	expect(found.legacyMachineInstallDir).toBe("C:\\Program Files\\visual-omp");

	// When the legacy folder is deleted, legacyMachineInstallDir is omitted.
	fake.existingWindowsPaths.clear();
	await bootFreshUpdates();
	const cleaned = await invoke<AppInstallInfo>("updates:app:install");
	expect(cleaned.method).toBe("nsis");
	expect(cleaned.legacyMachineInstallDir).toBeUndefined();
});

it("skips HKLM queries on Scoop installs even when packaged on win32", async () => {
	fake.simulateWindowsFs = true;
	Object.defineProperty(process, "execPath", {
		value: "C:\\Users\\Alice\\scoop\\apps\\visual-omp\\1.0.2\\visual-omp.exe",
		configurable: true,
	});
	fake.existingWindowsPaths.add("c:\\users\\alice\\scoop\\apps\\visual-omp\\1.0.2\\scoop-install.json");
	await bootFreshUpdates();
	try {
		const info = await invoke<AppInstallInfo>("updates:app:install");
		expect(info.method).toBe("scoop");
		expect(info.legacyMachineInstallDir).toBeUndefined();
		expect(fake.execFile).not.toHaveBeenCalled();
	} finally {
		Object.defineProperty(process, "execPath", { value: runningWinExe, configurable: true });
	}
});
