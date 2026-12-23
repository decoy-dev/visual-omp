import { EventEmitter } from "node:events";
import type * as FsPromises from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OmpUpdateNotice, OmpUpdateRun, OmpUpdateStatus } from "@shared/contracts/updates";
import { MAX_SUPPORTED_OMP_VERSION } from "@shared/ompUpdates";
import type * as UpdateService from "../services/updates";
import type { RpcRequestOptions } from "../omp/rpc";

const PROFILE_ROOT = "/tmp/vomp-omp-update-test";
const fake = vi.hoisted(() => ({
	prefs: {} as { ompUpdateNotice?: OmpUpdateNotice; lastAppVersion?: string | null },
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	events: [] as { channel: string; value: unknown }[],
	files: new Map<string, string>(),
	isPackaged: true,
	appVersion: "0.8.11",
	spawn: vi.fn(),
	status: vi.fn(),
	cli: vi.fn(),
	rpc: vi.fn(),
	planPinned: vi.fn(),
	runPinnedBinary: vi.fn(),
}));
vi.mock("electron", () => ({
	app: {
		getPath: () => PROFILE_ROOT,
		get isPackaged() { return fake.isPackaged; },
		getVersion: () => fake.appVersion,
	},
	shell: {},
}));
vi.mock("node:fs/promises", async importOriginal => {
	const actual = await importOriginal<typeof FsPromises>();
	return {
		...actual,
		access: async (path: Parameters<typeof actual.access>[0]) => {
			if (!fake.files.has(String(path))) throw Object.assign(new Error(`ENOENT: ${String(path)}`), { code: "ENOENT" });
		},
		readFile: async (path: Parameters<typeof actual.readFile>[0], encoding?: unknown) => {
			const contents = fake.files.get(String(path));
			if (contents === undefined) throw Object.assign(new Error(`ENOENT: ${String(path)}`), { code: "ENOENT" });
			return encoding ? contents : Buffer.from(contents, "utf8");
		},
		rm: async (path: Parameters<typeof actual.rm>[0]) => {
			fake.files.delete(String(path));
		},
	};
});
vi.mock("node:child_process", () => ({ spawn: fake.spawn }));
vi.mock("../services/updates", async importOriginal => ({
	...(await importOriginal<typeof UpdateService>()),
	detectInstallMethod: () => "brew",
}));
vi.mock("../ipc", () => ({ handle: (channel: string, callback: (...args: unknown[]) => unknown) => fake.handlers.set(channel, callback), broadcast: (channel: string, value: unknown) => fake.events.push({ channel, value }) }));
vi.mock("../env", () => ({ userEnv: async () => ({}) }));
vi.mock("../prefs", () => ({ getPrefs: () => fake.prefs, setPrefs: (patch: typeof fake.prefs) => Object.assign(fake.prefs, patch), flushPrefs: vi.fn() }));
vi.mock("../omp/locate", () => ({ ompPath: async () => "/fixture/omp", ompStatus: fake.status }));
vi.mock("../omp/refused", () => ({ ompStartError: async (error: unknown) => error instanceof Error ? error : new Error(String(error)) }));
vi.mock("../omp/cli", () => ({ runOmp: fake.cli }));
vi.mock("../omp/rpc", () => ({ rpcRequest: fake.rpc }));
vi.mock("./updates/install-switch", () => ({ registerInstallSwitch: vi.fn() }));
vi.mock("./updates/omp-pinned", () => ({
	planPinnedOmpUpdate: fake.planPinned,
	runPinnedBinaryInstall: fake.runPinnedBinary,
}));
beforeEach(async () => {
	vi.resetModules(); vi.useFakeTimers(); fake.handlers.clear(); fake.events.length = 0; fake.files.clear(); fake.spawn.mockReset();
	fake.isPackaged = true;
	fake.appVersion = "0.8.11";
	fake.prefs = {};
	fake.status.mockReset().mockResolvedValue({ version: "18.17.0" });
	fake.cli.mockReset().mockResolvedValue({ code: 0, stdout: "Current version: 18.17.0\nAlready up to date", stderr: "" });
	fake.planPinned.mockReset();
	fake.runPinnedBinary.mockReset();
	vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
	// Reset updater module state for each lifecycle; a static import would retain the previous run.
	(await import("./updates")).register();
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.clearAllTimers(); vi.useRealTimers(); });
function child() { return Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() }); }
const invoke = (channel: string, ...args: unknown[]) => fake.handlers.get(`updates:omp:${channel}`)!(...args);
describe("omp updater ownership", () => {
	it("reports concurrent installer refusal and permits a fresh retry", async () => {
		const refused = child(); fake.spawn.mockReturnValueOnce(refused);
		await invoke("run");
		refused.stderr.emit("data", Buffer.from("Failed to update: Another omp update is already running; try again once it finishes.\n"));
		refused.emit("close", 1);
		await vi.advanceTimersByTimeAsync(0);
		expect(await invoke("lastRun")).toMatchObject({ installBusy: true, exitCode: 1, versionAfter: "18.17.0" });
		const retry = child(); fake.spawn.mockReturnValueOnce(retry);
		const started = await invoke("run") as OmpUpdateRun;
		expect(started.finishedAt).toBeNull(); expect(fake.spawn).toHaveBeenCalledTimes(2);
		retry.emit("close", 0); await vi.advanceTimersByTimeAsync(0);
		expect(await invoke("lastRun")).toMatchObject({ installBusy: false, exitCode: 0 });
	});
	it("reads the installed version even when the network check fails", async () => {
		fake.cli.mockResolvedValueOnce({ code: 1, stdout: "", stderr: "Failed to check for updates: offline" });
		await invoke("check", true);
		expect(fake.events).toContainEqual({ channel: "updates:omp:installed", value: { version: "18.17.0" } });
	});
	it("persists pending notes and acknowledgment across app launches", async () => {
		fake.status.mockResolvedValueOnce({ version: "18.16.0" });
		await invoke("installed");
		expect(await invoke("notice")).toMatchObject({ pendingVersion: null });
		await invoke("installed");
		expect(await invoke("notice")).toMatchObject({ observedVersion: "18.17.0", pendingVersion: "18.17.0" });
		// Simulate a new main process while retaining the on-disk preferences mock.
		vi.clearAllTimers(); vi.resetModules(); (await import("./updates")).register();
		await invoke("installed");
		expect(await invoke("notice")).toMatchObject({ pendingVersion: "18.17.0" });
		await invoke("acknowledge", "18.17.0");
		vi.clearAllTimers(); vi.resetModules(); (await import("./updates")).register();
		await invoke("installed");
		expect(await invoke("notice", "18.17.0")).toMatchObject({ pendingVersion: null, acknowledgedVersion: "18.17.0" });
	});
	it("opens notes through installed omp's local changelog command", async () => {
		fake.rpc.mockImplementationOnce(async (_folder: string, _type: string, options: RpcRequestOptions) => {
			options.onMessage?.({ type: "command_output", text: "# 18.17.0\nChanges" });
			return { agentInvoked: false };
		});
		expect(await invoke("notes")).toBe("# 18.17.0\nChanges");
		expect(fake.rpc).toHaveBeenCalledWith(expect.any(String), "prompt", expect.objectContaining({ flags: expect.arrayContaining(["--no-session", "--no-tools", "--no-extensions"]) }), { message: "/changelog last 1" });
	});
});

describe("omp update support ceiling", () => {
	it("offers updates at or below MAX_SUPPORTED_OMP_VERSION, caps older installs to MAX_SUPPORTED_OMP_VERSION, and suppresses newer ones at the cap", async () => {
		fake.status.mockResolvedValueOnce({ version: "19.1.1" });
		fake.cli.mockResolvedValueOnce({
			code: 0,
			stdout: `Current version: 19.1.1\nNew version available: ${MAX_SUPPORTED_OMP_VERSION}\n`,
			stderr: "",
		});
		const supported = await invoke("check", true) as OmpUpdateStatus;
		expect(supported).toMatchObject({
			currentVersion: "19.1.1",
			latestVersion: MAX_SUPPORTED_OMP_VERSION,
			updateAvailable: true,
			targetVersion: MAX_SUPPORTED_OMP_VERSION,
			requiresAppUpdate: false,
			maxSupportedVersion: MAX_SUPPORTED_OMP_VERSION,
		});

		fake.status.mockResolvedValueOnce({ version: "19.7.0" });
		fake.cli.mockResolvedValueOnce({
			code: 0,
			stdout: "Current version: 19.7.0\nNew version available: 99.0.0\n",
			stderr: "",
		});
		const capped = await invoke("check", true) as OmpUpdateStatus;
		expect(capped).toMatchObject({
			currentVersion: "19.7.0",
			latestVersion: "99.0.0",
			updateAvailable: true,
			targetVersion: MAX_SUPPORTED_OMP_VERSION,
			requiresAppUpdate: true,
			maxSupportedVersion: MAX_SUPPORTED_OMP_VERSION,
		});

		fake.status.mockResolvedValueOnce({ version: MAX_SUPPORTED_OMP_VERSION });
		fake.cli.mockResolvedValueOnce({
			code: 0,
			stdout: `Current version: ${MAX_SUPPORTED_OMP_VERSION}\nNew version available: 99.0.0\n`,
			stderr: "",
		});
		const unsupported = await invoke("check", true) as OmpUpdateStatus;
		expect(unsupported).toMatchObject({
			currentVersion: MAX_SUPPORTED_OMP_VERSION,
			latestVersion: "99.0.0",
			updateAvailable: false,
			targetVersion: null,
			requiresAppUpdate: true,
			maxSupportedVersion: MAX_SUPPORTED_OMP_VERSION,
		});
	});

	it("runs a pinned package-manager command when current is below MAX_SUPPORTED_OMP_VERSION and latest exceeds it", async () => {
		fake.status.mockResolvedValueOnce({ version: "19.7.0" });
		fake.cli.mockResolvedValueOnce({
			code: 0,
			stdout: "Current version: 19.7.0\nNew version available: 99.0.0\n",
			stderr: "",
		});
		fake.planPinned.mockResolvedValueOnce({
			kind: "command",
			method: "bun",
			file: "/fixture/bun",
			argv: ["install", "-g", `@oh-my-pi/pi-coding-agent@${MAX_SUPPORTED_OMP_VERSION}`],
			env: {},
			cwd: "/fixture/tmp",
			displayArgs: ["bun", "install", "-g", `@oh-my-pi/pi-coding-agent@${MAX_SUPPORTED_OMP_VERSION}`],
			summary: `Installing omp ${MAX_SUPPORTED_OMP_VERSION} with bun.\n`,
		});
		const proc = child();
		fake.spawn.mockReturnValueOnce(proc);

		const started = await invoke("run") as OmpUpdateRun;
		expect(started.targetVersion).toBe(MAX_SUPPORTED_OMP_VERSION);
		expect(fake.planPinned).toHaveBeenCalledWith(expect.objectContaining({ targetVersion: MAX_SUPPORTED_OMP_VERSION, latestVersion: "99.0.0" }));
		expect(fake.spawn).toHaveBeenCalledWith(
			"/fixture/bun",
			["install", "-g", `@oh-my-pi/pi-coding-agent@${MAX_SUPPORTED_OMP_VERSION}`],
			expect.objectContaining({ cwd: "/fixture/tmp", windowsHide: true }),
		);
		fake.status.mockResolvedValueOnce({ version: MAX_SUPPORTED_OMP_VERSION });
		proc.emit("close", 0);
		await vi.advanceTimersByTimeAsync(0);
		expect(await invoke("lastRun")).toMatchObject({ exitCode: 0, versionAfter: MAX_SUPPORTED_OMP_VERSION, targetVersion: MAX_SUPPORTED_OMP_VERSION });
	});

	it("runs the pinned signed binary installer when the install target is standalone", async () => {
		fake.status.mockResolvedValueOnce({ version: "19.7.0" });
		fake.cli.mockResolvedValueOnce({
			code: 0,
			stdout: "Current version: 19.7.0\nNew version available: 99.0.0\n",
			stderr: "",
		});
		fake.planPinned.mockResolvedValueOnce({
			kind: "binary",
			method: "binary",
			targetPath: "/fixture/omp",
			version: MAX_SUPPORTED_OMP_VERSION,
			removeBunShimMarker: false,
			displayArgs: ["install", "--binary", "--ref", `v${MAX_SUPPORTED_OMP_VERSION}`],
		});
		fake.runPinnedBinary.mockImplementationOnce(async ({ onOutput }: { onOutput: (stream: "stdout" | "stderr", data: string) => void }) => {
			onOutput("stdout", `Installed omp ${MAX_SUPPORTED_OMP_VERSION}.\n`);
			return 0;
		});
		fake.status.mockResolvedValueOnce({ version: MAX_SUPPORTED_OMP_VERSION });

		const started = await invoke("run") as OmpUpdateRun;
		expect(started.targetVersion).toBe(MAX_SUPPORTED_OMP_VERSION);
		expect(fake.spawn).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(0);
		expect(fake.runPinnedBinary).toHaveBeenCalledWith(expect.objectContaining({ targetPath: "/fixture/omp", version: MAX_SUPPORTED_OMP_VERSION }));
		expect(await invoke("lastRun")).toMatchObject({
			exitCode: 0,
			versionAfter: MAX_SUPPORTED_OMP_VERSION,
			output: expect.stringContaining(`Installed omp ${MAX_SUPPORTED_OMP_VERSION}.`),
		});
	});

	it("rejects without leaving an unfinished lastRun when the pinned planner refuses", async () => {
		fake.status.mockResolvedValueOnce({ version: "19.7.0" });
		fake.cli.mockResolvedValueOnce({
			code: 0,
			stdout: "Current version: 19.7.0\nNew version available: 99.0.0\n",
			stderr: "",
		});
		fake.planPinned.mockRejectedValueOnce(new Error("Homebrew only installs the newest omp release"));
		await expect(invoke("run")).rejects.toThrow(/Homebrew only installs/);
		expect(await invoke("lastRun")).toBeNull();
		expect(fake.spawn).not.toHaveBeenCalled();
	});

	it("refuses omp update when installed is already at MAX_SUPPORTED_OMP_VERSION and latest exceeds it", async () => {
		fake.status.mockResolvedValueOnce({ version: MAX_SUPPORTED_OMP_VERSION });
		fake.cli.mockResolvedValueOnce({
			code: 0,
			stdout: `Current version: ${MAX_SUPPORTED_OMP_VERSION}\nNew version available: 99.0.0\n`,
			stderr: "",
		});
		await expect(invoke("run")).rejects.toThrow(/Update visual-omp first/);
		expect(fake.spawn).not.toHaveBeenCalled();
	});

	it("refuses omp update when the pre-flight check fails, is managed, or installed already exceeds the cap", async () => {
		fake.cli.mockResolvedValueOnce({ code: 1, stdout: "", stderr: "Failed to check for updates: offline" });
		await expect(invoke("run")).rejects.toThrow(/Could not verify whether the latest omp release is supported/);
		expect(fake.spawn).not.toHaveBeenCalled();

		fake.cli.mockResolvedValueOnce({
			code: 0,
			stdout: "/Applications/Tern.app/omp is installed and kept up to date by Tern; update it from Tern.\n",
			stderr: "",
		});
		await expect(invoke("run")).rejects.toThrow(/managed by Tern/);
		expect(fake.spawn).not.toHaveBeenCalled();

		fake.status.mockResolvedValueOnce({ version: "99.0.0" });
		fake.cli.mockResolvedValueOnce({ code: 0, stdout: "Current version: 99.0.0\nAlready up to date\n", stderr: "" });
		await expect(invoke("run", { force: true })).rejects.toThrow(/Update visual-omp first/);
		expect(fake.spawn).not.toHaveBeenCalled();
	});

	it("still allows plugin-only updates even when upstream omp exceeds MAX_SUPPORTED_OMP_VERSION", async () => {
		const pluginChild = child();
		fake.spawn.mockReturnValueOnce(pluginChild);
		const started = await invoke("run", { plugins: true }) as OmpUpdateRun;
		expect(started.args).toEqual(["update", "--plugins"]);
		expect(fake.spawn).toHaveBeenCalledTimes(1);
		pluginChild.emit("close", 0);
		await vi.advanceTimersByTimeAsync(0);
	});
});

describe("automatic omp update after forward visual-omp upgrade", () => {
	const pendingPath = () => join(PROFILE_ROOT, "update-pending.json");
	const cachePath = () => join(PROFILE_ROOT, "update-check.json");
	const outcome = () => fake.handlers.get("updates:app:outcome")!();
	const flush = async () => { for (let n = 0; n < 40; n++) await Promise.resolve(); };
	const setupEligibleOmp = () => {
		fake.status.mockResolvedValue({ version: "19.2.1" });
		fake.cli.mockResolvedValue({
			code: 0,
			stdout: `Current version: 19.2.1\nNew version available: ${MAX_SUPPORTED_OMP_VERSION}\n`,
			stderr: "",
		});
	};

	it("starts an automatic omp update after an in-app forward upgrade and notifies listeners", async () => {
		fake.appVersion = "0.8.11";
		fake.files.set(pendingPath(), JSON.stringify({ method: "dmg", from: "0.8.10", to: "0.8.11", at: Date.now() }));
		setupEligibleOmp();
		const proc = child();
		fake.spawn.mockReturnValueOnce(proc);

		const result = await outcome();
		expect(result).toMatchObject({ method: "dmg", from: "0.8.10", to: "0.8.11", running: "0.8.11", updated: true });
		await flush();
		expect(fake.prefs.lastAppVersion).toBe("0.8.11");
		expect(fake.spawn).toHaveBeenCalledTimes(1);
		const started = fake.events.find(event => event.channel === "updates:omp:started")?.value as OmpUpdateRun;
		expect(started).toMatchObject({
			trigger: "app-update",
			versionBefore: "19.2.1",
			targetVersion: MAX_SUPPORTED_OMP_VERSION,
			finishedAt: null,
		});

		fake.status.mockResolvedValue({ version: MAX_SUPPORTED_OMP_VERSION });
		proc.emit("close", 0);
		await flush();
		expect(fake.events).toContainEqual({ channel: "updates:omp:installed", value: { version: MAX_SUPPORTED_OMP_VERSION } });
		expect(fake.events.find(event => event.channel === "updates:omp:finished")?.value).toMatchObject({
			runId: started.runId,
			trigger: "app-update",
			exitCode: 0,
			versionAfter: MAX_SUPPORTED_OMP_VERSION,
		});

		// Second updates:app:outcome call in the same launch does not re-trigger.
		expect(await outcome()).toBeNull();
		await flush();
		expect(fake.spawn).toHaveBeenCalledTimes(1);
	});

	it.each(["prefs", "cache"] as const)("triggers automatic omp update after an external forward upgrade detected from %s", async source => {
		fake.appVersion = "0.8.11";
		if (source === "prefs") fake.prefs.lastAppVersion = "0.8.10";
		else fake.files.set(cachePath(), JSON.stringify({ currentVersion: "0.8.10" }));
		setupEligibleOmp();
		const proc = child();
		fake.spawn.mockReturnValueOnce(proc);

		expect(await outcome()).toBeNull();
		await flush();
		expect(fake.prefs.lastAppVersion).toBe("0.8.11");
		expect(fake.spawn).toHaveBeenCalledTimes(1);
		expect(fake.events.find(event => event.channel === "updates:omp:started")?.value).toMatchObject({
			trigger: "app-update",
			versionBefore: "19.2.1",
			targetVersion: MAX_SUPPORTED_OMP_VERSION,
		});
		proc.emit("close", 0);
		await flush();
	});

	it("skips automatic omp checks and updates on fresh installs, same-version launches, rollbacks, switches, failed updates and unrun installers", async () => {
		const scenarios: { label: string; version: string; lastAppVersion?: string | null; pending?: Record<string, unknown> }[] = [
			{ label: "fresh", version: "0.8.11" },
			{ label: "same-version", version: "0.8.11", lastAppVersion: "0.8.11" },
			{ label: "in-app-rollback", version: "0.8.10", lastAppVersion: "0.8.11", pending: { method: "dmg", from: "0.8.11", to: "0.8.10", at: Date.now() } },
			{ label: "external-downgrade", version: "0.8.10", lastAppVersion: "0.8.11" },
			{ label: "failed-update", version: "0.8.10", lastAppVersion: "0.8.10", pending: { method: "brew", from: "0.8.10", to: "0.8.11", at: Date.now() } },
			{ label: "install-switch", version: "0.8.11", lastAppVersion: "0.8.10", pending: { method: "brew", operation: "switch", from: "0.8.10", to: "0.8.11", at: Date.now() } },
			{ label: "unrun-dmg", version: "0.8.10", lastAppVersion: "0.8.10", pending: { method: "dmg", from: "0.8.10", to: "0.8.11", at: Date.now() } },
		];
		for (const scenario of scenarios) {
			vi.resetModules(); vi.useFakeTimers(); fake.handlers.clear(); fake.events.length = 0; fake.files.clear();
			fake.cli.mockReset(); fake.spawn.mockReset();
			fake.isPackaged = true;
			fake.appVersion = scenario.version;
			fake.prefs = scenario.lastAppVersion !== undefined ? { lastAppVersion: scenario.lastAppVersion } : {};
			if (scenario.pending) fake.files.set(pendingPath(), JSON.stringify(scenario.pending));
			setupEligibleOmp();
			(await import("./updates")).register();
			await outcome();
			await flush();
			expect(fake.cli, scenario.label).not.toHaveBeenCalled();
			expect(fake.spawn, scenario.label).not.toHaveBeenCalled();
			if (scenario.label === "unrun-dmg") {
				expect(fake.files.has(pendingPath()), scenario.label).toBe(true);
				expect(fake.prefs.lastAppVersion, scenario.label).toBe("0.8.10");
			} else {
				expect(fake.prefs.lastAppVersion, scenario.label).toBe(scenario.version);
			}
			vi.clearAllTimers();
		}
	});

	it("skips unpackaged dev builds unless VOMP_UPDATE_FEED defines ompUpdateCommand", async () => {
		fake.isPackaged = false;
		fake.appVersion = "0.8.11";
		fake.prefs.lastAppVersion = "0.8.10";
		setupEligibleOmp();
		await outcome();
		await flush();
		expect(fake.prefs.lastAppVersion).toBe("0.8.11");
		expect(fake.cli).not.toHaveBeenCalled();
		expect(fake.spawn).not.toHaveBeenCalled();

		const feedPath = join(PROFILE_ROOT, "feed.json");
		vi.resetModules(); vi.useFakeTimers(); fake.handlers.clear(); fake.events.length = 0; fake.files.clear();
		fake.cli.mockReset(); fake.spawn.mockReset();
		fake.files.set(feedPath, JSON.stringify({ releases: [], ompUpdateCommand: "echo simulated" }));
		vi.stubEnv("VOMP_UPDATE_FEED", feedPath);
		fake.isPackaged = false;
		fake.appVersion = "0.8.11";
		fake.prefs = { lastAppVersion: "0.8.10" };
		setupEligibleOmp();
		const proc = child();
		fake.spawn.mockReturnValueOnce(proc);
		(await import("./updates")).register();
		await outcome();
		await flush();
		expect(fake.spawn).toHaveBeenCalledWith("/bin/sh", ["-c", "echo simulated"], expect.anything());
		proc.emit("close", 0);
		await flush();
	});

	it("automatically updates omp to MAX_SUPPORTED_OMP_VERSION after a forward visual-omp upgrade even when upstream exceeds the cap", async () => {
		fake.appVersion = "1.0.5";
		fake.prefs.lastAppVersion = "1.0.4";
		fake.status.mockResolvedValue({ version: "19.7.0" });
		fake.cli.mockResolvedValueOnce({
			code: 0,
			stdout: "Current version: 19.7.0\nNew version available: 99.0.0\n",
			stderr: "",
		});
		fake.planPinned.mockResolvedValueOnce({
			kind: "binary",
			method: "binary",
			targetPath: "/fixture/omp",
			version: MAX_SUPPORTED_OMP_VERSION,
			removeBunShimMarker: false,
			displayArgs: ["install", "--binary", "--ref", `v${MAX_SUPPORTED_OMP_VERSION}`],
		});
		fake.runPinnedBinary.mockResolvedValueOnce(0);

		await outcome();
		await flush();
		expect(fake.planPinned).toHaveBeenCalledWith(expect.objectContaining({ targetVersion: MAX_SUPPORTED_OMP_VERSION, latestVersion: "99.0.0" }));
		expect(fake.runPinnedBinary).toHaveBeenCalledWith(expect.objectContaining({ targetPath: "/fixture/omp", version: MAX_SUPPORTED_OMP_VERSION }));
		expect(fake.spawn).not.toHaveBeenCalled();
	});

	it.each([
		{ label: "unsupported upstream at cap", current: MAX_SUPPORTED_OMP_VERSION, res: { code: 0, stdout: `Current version: ${MAX_SUPPORTED_OMP_VERSION}\nNew version available: 99.0.0\n`, stderr: "" } },
		{ label: "managed install", current: "19.2.1", res: { code: 0, stdout: "/Applications/Tern.app/omp is installed and kept up to date by Tern; update it from Tern.\n", stderr: "" } },
		{ label: "up to date", current: MAX_SUPPORTED_OMP_VERSION, res: { code: 0, stdout: `Current version: ${MAX_SUPPORTED_OMP_VERSION}\nAlready up to date\n`, stderr: "" } },
		{ label: "offline error", current: "19.2.1", res: { code: 1, stdout: "", stderr: "Failed to check for updates: offline" } },
	])("does not spawn omp update after upgrade when check is $label", async ({ current, res }) => {
		fake.appVersion = "0.8.11";
		fake.prefs.lastAppVersion = "0.8.10";
		fake.status.mockResolvedValue({ version: current });
		fake.cli.mockResolvedValueOnce(res);
		await outcome();
		await flush();
		expect(fake.cli).toHaveBeenCalledTimes(1);
		expect(fake.planPinned).not.toHaveBeenCalled();
		expect(fake.spawn).not.toHaveBeenCalled();
	});

	it("skips the scheduled 10-second checkOmp poll while an automatic omp update is running", async () => {
		fake.appVersion = "0.8.11";
		fake.prefs.lastAppVersion = "0.8.10";
		setupEligibleOmp();
		const proc = child();
		fake.spawn.mockReturnValueOnce(proc);
		await outcome();
		await flush();
		expect(fake.cli).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(10_500);
		expect(fake.cli).toHaveBeenCalledTimes(1);
		proc.emit("close", 0);
		await flush();
	});

	it("broadcasts a finished failure run if spawning omp update throws synchronously", async () => {
		fake.appVersion = "0.8.11";
		fake.prefs.lastAppVersion = "0.8.10";
		setupEligibleOmp();
		fake.spawn.mockImplementationOnce(() => {
			throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
		});

		await outcome();
		await flush();
		const finished = fake.events.find(event => event.channel === "updates:omp:finished")?.value as OmpUpdateRun;
		expect(finished).toMatchObject({
			trigger: "app-update",
			exitCode: 1,
			versionBefore: "19.2.1",
			targetVersion: MAX_SUPPORTED_OMP_VERSION,
		});
		expect(finished.output).toContain("EACCES");
		expect(await invoke("lastRun")).toEqual(finished);
	});
});
