/**
 * omp CLI update check, auto-update, manual update spawning, notice prefs, and changelog RPC handlers.
 */
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import type { Readable } from "node:stream";
import { z } from "zod";
import type { CliResult } from "@shared/ipc";
import { MAX_SUPPORTED_OMP_VERSION, isOmpVersionSupportedForUpdate, ompUpdateEligibility, ompUpdateTargetVersion } from "@shared/ompUpdates";
import type { OmpUpdateOptions, OmpUpdateRun, OmpUpdateStatus } from "@shared/contracts/updates";
import { userEnv } from "../../env";
import { broadcast, handle } from "../../ipc";
import { runOmp } from "../../omp/cli";
import { ompPath, ompStatus } from "../../omp/locate";
import { ompStartError } from "../../omp/refused";
import { rpcRequest } from "../../omp/rpc";
import { flushPrefs, getPrefs, setPrefs } from "../../prefs";
import { parseOmpUpdateCheck } from "../../services/updates";
import { planPinnedOmpUpdate, runPinnedBinaryInstall, type PinnedOmpPlan } from "./omp-pinned";
import { CACHE_MS, devFeed, MAX_RUN_OUTPUT } from "./shared";

let installedOmpStat: { override: string | null; path: string; mtimeMs: number; size: number; version: string } | null = null;
let ompCheck: OmpUpdateStatus | null = null;
let ompCheckInFlight: Promise<OmpUpdateStatus> | null = null;
let installedOmpVersion: string | null = null;
let lastRun: OmpUpdateRun | null = null;
/** Set synchronously on the first request, so requests that arrive while omp is being located share one run. */
let ompRunStarting: Promise<OmpUpdateRun> | null = null;

const OmpNoticeSchema = z.object({
	observedVersion: z.string().nullable(),
	pendingVersion: z.string().nullable(),
	acknowledgedVersion: z.string().nullable(),
});

interface OmpUpdateMeta {
	trigger?: "manual" | "app-update";
	verifiedCheck?: OmpUpdateStatus;
}

function ompNotice() {
	return OmpNoticeSchema.safeParse(getPrefs().ompUpdateNotice).data
		?? { observedVersion: null, pendingVersion: null, acknowledgedVersion: null };
}

function publishInstalledOmp(version: string | null): void {
	if (!version || version === installedOmpVersion) return;
	installedOmpVersion = version;
	const previous = ompNotice();
	setPrefs({ ompUpdateNotice: {
		...previous, observedVersion: version,
		pendingVersion: previous.observedVersion && previous.observedVersion !== version ? version : previous.pendingVersion,
	} });
	broadcast("updates:omp:installed", { version });
}

/** Separate from network checks: auto-update and external installers replace omp too. */
async function refreshInstalledOmp(force = false): Promise<string | null> {
	const override = getPrefs().ompPath;
	if (!force && installedOmpStat && installedOmpStat.override === override) {
		const info = await stat(installedOmpStat.path).catch(() => null);
		if (info?.isFile() && info.mtimeMs === installedOmpStat.mtimeMs && info.size === installedOmpStat.size) {
			publishInstalledOmp(installedOmpStat.version);
			return installedOmpStat.version;
		}
	}
	const status = await ompStatus(true);
	if (status.found && status.path && status.version) {
		const info = await stat(status.path).catch(() => null);
		installedOmpStat = info?.isFile()
			? { override, path: status.path, mtimeMs: info.mtimeMs, size: info.size, version: status.version }
			: null;
	} else {
		installedOmpStat = null;
	}
	publishInstalledOmp(status.version);
	return status.version;
}

async function runOmpCheck(): Promise<OmpUpdateStatus> {
	const checkedAt = Date.now();
	try {
		const installed = await refreshInstalledOmp(true);
		const simulated: CliResult | undefined = (await devFeed().catch(() => null))?.ompCheck;
		const parsed = parseOmpUpdateCheck(simulated ?? (await runOmp(["update", "--check"], { timeoutMs: 60_000, allowUnsupported: true })));
		const eligibility = ompUpdateEligibility({
			currentVersion: parsed.currentVersion ?? installed,
			latestVersion: parsed.latestVersion,
			maxSupportedVersion: MAX_SUPPORTED_OMP_VERSION,
			managedBy: parsed.managedBy,
			error: parsed.error,
		});
		return {
			...parsed,
			...eligibility,
			maxSupportedVersion: MAX_SUPPORTED_OMP_VERSION,
			checkedAt,
			fromCache: false,
		};
	} catch (error) {
		// runOmp rejects only when omp itself cannot be located.
		return {
			currentVersion: null,
			latestVersion: null,
			updateAvailable: false,
			targetVersion: null,
			requiresAppUpdate: false,
			maxSupportedVersion: MAX_SUPPORTED_OMP_VERSION,
			channel: "stable",
			packageMovedTo: null,
			checkedAt,
			fromCache: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export async function checkOmp(force: boolean): Promise<OmpUpdateStatus> {
	if (!force && ompCheck && ompCheck.error === null && Date.now() - ompCheck.checkedAt < CACHE_MS) {
		return { ...ompCheck, fromCache: true };
	}
	if (!ompCheckInFlight) {
		const task: Promise<OmpUpdateStatus> = runOmpCheck()
			.then(status => {
				if (ompCheckInFlight === task) {
					ompCheck = status;
					broadcast("updates:omp", status);
				}
				return status;
			})
			.finally(() => {
				if (ompCheckInFlight === task) ompCheckInFlight = null;
			});
		ompCheckInFlight = task;
	}
	return ompCheckInFlight;
}

export function triggerScheduledOmpCheck(): Promise<OmpUpdateStatus | null> {
	const ompBusy = (lastRun !== null && lastRun.finishedAt === null) || ompRunStarting !== null;
	return ompBusy ? Promise.resolve(ompCheck) : checkOmp(true);
}

export async function runAutoOmpUpdateAfterAppUpgrade(): Promise<void> {
	if ((lastRun && lastRun.finishedAt === null) || ompRunStarting) return;
	const check = await checkOmp(true);
	if (!check.updateAvailable || check.managedBy || check.error) return;
	try {
		await startOmpUpdate({}, { trigger: "app-update", verifiedCheck: check });
	} catch {
		// Pre-flight refusal leaves the app update notice intact.
	}
}

/** Not `async`: the running/starting checks and the reservation happen before anything awaits. */
function startOmpUpdate(options: OmpUpdateOptions = {}, meta: OmpUpdateMeta = {}): Promise<OmpUpdateRun> {
	if (lastRun && lastRun.finishedAt === null) return Promise.resolve({ ...lastRun });
	ompRunStarting ??= spawnOmpUpdate(options, meta).finally(() => {
		ompRunStarting = null;
	});
	return ompRunStarting;
}

async function spawnOmpUpdate(options: OmpUpdateOptions, meta: OmpUpdateMeta = {}): Promise<OmpUpdateRun> {
	let check: OmpUpdateStatus | null = null;
	if (!options.plugins) {
		check = meta.verifiedCheck ?? (await checkOmp(true));
		if (check.error) {
			throw new Error(`Could not verify whether the latest omp release is supported by this version of visual-omp: ${check.error}`);
		}
		if (check.managedBy) {
			throw new Error(`omp is managed by ${check.managedBy}. Update it from ${check.managedBy}.`);
		}
		const targetVersion = ompUpdateTargetVersion(check);
		if (check.requiresAppUpdate && !targetVersion) {
			throw new Error(
				check.latestVersion
					? `omp ${check.latestVersion} is newer than this version of visual-omp supports (up to ${MAX_SUPPORTED_OMP_VERSION}). Update visual-omp first.`
					: `This version of visual-omp only updates omp up to ${MAX_SUPPORTED_OMP_VERSION}. Update visual-omp first.`,
			);
		}
		if (!check.latestVersion && !isOmpVersionSupportedForUpdate(check.currentVersion, MAX_SUPPORTED_OMP_VERSION)) {
			throw new Error(
				check.currentVersion
					? `omp ${check.currentVersion} is newer than this version of visual-omp supports (up to ${MAX_SUPPORTED_OMP_VERSION}). Update visual-omp first.`
					: "Could not verify whether the installed omp release is supported by this version of visual-omp.",
			);
		}
		if (meta.trigger === "app-update" && !check.updateAvailable) {
			throw new Error("omp is already up to date.");
		}
	}
	const targetVersion = check ? ompUpdateTargetVersion(check) : null;
	const args = ["update", ...(options.plugins ? ["--plugins"] : []), ...(options.force ? ["--force"] : [])];
	const [bin, env, feed] = await Promise.all([ompPath({ allowUnsupported: true }), userEnv(), devFeed().catch(() => null)]);
	const needsPinned = Boolean(!options.plugins && !feed?.ompUpdateCommand && check?.requiresAppUpdate && targetVersion);
	let pinnedPlan: PinnedOmpPlan | null = null;
	if (needsPinned && targetVersion) {
		pinnedPlan = await planPinnedOmpUpdate({
			ompBin: bin,
			targetVersion,
			latestVersion: check?.latestVersion ?? null,
			env,
		});
	}
	const run: OmpUpdateRun = {
		runId: randomUUID(),
		args: pinnedPlan ? pinnedPlan.displayArgs : args,
		startedAt: Date.now(),
		finishedAt: null,
		exitCode: null,
		output: "",
		versionAfter: null,
		trigger: meta.trigger ?? "manual",
		versionBefore: check?.currentVersion ?? installedOmpVersion,
		targetVersion,
	};
	const emitOutput = (stream: "stdout" | "stderr", data: string) => {
		if (run.output.length < MAX_RUN_OUTPUT) run.output += data;
		broadcast("updates:omp:output", { runId: run.runId, stream, data });
	};
	let finished = false;
	const finish = async (code: number, extra?: string) => {
		if (finished || run.finishedAt !== null) return;
		finished = true;
		if (extra) emitOutput("stderr", extra);
		installedOmpStat = null;
		const status = await ompStatus(true);
		ompCheck = null;
		ompCheckInFlight = null;
		run.exitCode = code;
		run.installBusy = code !== 0 && /Another omp update is already running; try again once it finishes\./.test(run.output);
		run.versionAfter = feed?.ompVersionAfter ?? status.version;
		publishInstalledOmp(run.versionAfter);
		run.finishedAt = Date.now();
		broadcast("updates:omp:finished", { ...run });
		void checkOmp(true);
	};

	if (pinnedPlan?.kind === "binary") {
		lastRun = run;
		broadcast("updates:omp:started", { ...run });
		void runPinnedBinaryInstall({
			targetPath: pinnedPlan.targetPath,
			version: pinnedPlan.version,
			removeBunShimMarker: pinnedPlan.removeBunShimMarker,
			validateExistingTarget: pinnedPlan.validateExistingTarget,
			env: { ...env, NO_COLOR: "1", FORCE_COLOR: "0" },
			onOutput: emitOutput,
		}).then(
			code => void finish(code),
			error => void finish(1, `${error instanceof Error ? error.message : String(error)}\n`),
		);
		return { ...run };
	}

	const [file, argv]: [string, string[]] = feed?.ompUpdateCommand
		? ["/bin/sh", ["-c", feed.ompUpdateCommand]]
		: pinnedPlan?.kind === "command"
			? [pinnedPlan.file, pinnedPlan.argv]
			: [bin, args];
	const spawnEnv = pinnedPlan?.kind === "command" ? { ...pinnedPlan.env, NO_COLOR: "1", FORCE_COLOR: "0" } : { ...env, NO_COLOR: "1", FORCE_COLOR: "0" };
	let child: ChildProcessByStdio<null, Readable, Readable>;
	try {
		child = spawn(file, argv, {
			cwd: pinnedPlan?.kind === "command" ? pinnedPlan.cwd : undefined,
			env: spawnEnv,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
	} catch (error) {
		const startError = await ompStartError(error, pinnedPlan?.kind === "command" ? pinnedPlan.file : bin);
		if (meta.trigger === "app-update") {
			const message = startError instanceof Error ? startError.message : String(startError);
			const failedRun: OmpUpdateRun = {
				...run,
				finishedAt: Date.now(),
				exitCode: 1,
				output: `${message}\n`,
			};
			lastRun = failedRun;
			broadcast("updates:omp:finished", { ...failedRun });
			return { ...failedRun };
		}
		throw startError;
	}
	// Recorded after the spawn, so a refused start never leaves a run that looks unfinished forever.
	lastRun = run;
	broadcast("updates:omp:started", { ...run });
	if (pinnedPlan?.kind === "command") emitOutput("stdout", pinnedPlan.summary);
	child.stdout.on("data", (chunk: Buffer) => emitOutput("stdout", chunk.toString("utf8")));
	child.stderr.on("data", (chunk: Buffer) => emitOutput("stderr", chunk.toString("utf8")));
	child.on("error", error => void finish(1, `${error.message}\n`));
	child.on("close", code => void finish(code ?? 1));
	return { ...run };
}

export function registerOmpUpdateHandlers(): void {
	handle("updates:omp:check", force => checkOmp(force === true));
	handle("updates:omp:run", options => startOmpUpdate(options));
	handle("updates:omp:lastRun", () => (lastRun ? { ...lastRun } : null));
	handle("updates:omp:installed", () => refreshInstalledOmp());
	handle("updates:omp:notice", async staleVersion => {
		let notice = ompNotice();
		if (staleVersion && staleVersion === installedOmpVersion && notice.acknowledgedVersion !== staleVersion && notice.pendingVersion !== staleVersion) {
			notice = { ...notice, pendingVersion: staleVersion };
			setPrefs({ ompUpdateNotice: notice });
		}
		await flushPrefs();
		return notice;
	});
	handle("updates:omp:acknowledge", async version => {
		const notice = ompNotice();
		if (version !== notice.observedVersion) return notice;
		const acknowledged = { ...notice, pendingVersion: null, acknowledgedVersion: version };
		setPrefs({ ompUpdateNotice: acknowledged });
		await flushPrefs();
		return acknowledged;
	});
	handle("updates:omp:notes", async () => {
		const printed: string[] = [];
		const result = await rpcRequest(homedir(), "prompt", {
			flags: ["--no-session", "--no-lsp", "--no-title", "--no-tools", "--no-skills", "--no-rules", "--no-context-files", "--no-extensions"],
			timeoutMs: 15_000,
			messages: {
				timeout: "omp did not return its release notes in time.",
				exited: "omp stopped before it returned its release notes.",
				failed: "omp could not open its release notes.",
			},
			onMessage: message => {
				if (typeof message !== "object" || message === null) return;
				if ("type" in message && message.type === "command_output" && "text" in message && typeof message.text === "string") printed.push(message.text);
			},
		}, { message: "/changelog last 1" });
		if (!printed.length || typeof result !== "object" || result === null || !("agentInvoked" in result) || result.agentInvoked !== false) {
			throw new Error("omp did not return local release notes.");
		}
		return printed.join("\n");
	});
	setInterval(() => void refreshInstalledOmp().catch(() => {}), 60_000).unref();
}
