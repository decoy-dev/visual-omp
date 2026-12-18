/**
 * App installer download, SHA-256 verification, outcome tracking, launch, and quit/relaunch orchestration.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, type FileHandle, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { app, shell } from "electron";
import { z } from "zod";
import { compareSemver, parseSemver } from "@shared/semver";
import type { AppDownload, AppInstallMethod, AppUpdateOutcome } from "@shared/contracts/updates";
import { writeText } from "../../files";
import { broadcast } from "../../ipc";
import { flushPrefs, getPrefs, setPrefs } from "../../prefs";
import { InstallOperation } from "../../services/install-operation";
import { appBundlePath, fetchInstaller, hasInstallerSha256, installerAsset, isPathWithin, nsisSilentUpdateArgs, scoopLayout, scoopUpdateScript, toReleaseNotes, verifyInstallerDigest } from "../../services/updates";
import { applyUpdateSkip, checkApp, fetchReleases, getCachedAppStatus, installedVersion, installInfo, readCachedAppVersion, refreshCachedAppStatusSkip, updateSkip } from "./app-check";
import { devFeed, METHODS, PENDING_TTL_MS, pendingFile, PROGRESS_INTERVAL_MS, stagedUpdatesDir, trust } from "./shared";

export const installOperation = new InstallOperation(operation => broadcast("updates:app:operation", operation));

interface PendingWillQuit {
	listener: (event?: Electron.Event) => void;
	rollback?: () => Promise<void>;
}

let download: AppDownload | null = null;
let downloadAbort: AbortController | null = null;
let downloadDigest: string | null = null;
let downloadExpectedSize = 0;
let downloadStarting = false;
let startupUpgradeHandled = false;
let pendingWillQuit: PendingWillQuit | null = null;

function disarmWillQuit(): PendingWillQuit | null {
	const current = pendingWillQuit;
	if (!current) return null;
	pendingWillQuit = null;
	app.off("will-quit", current.listener);
	return current;
}

function armWillQuit(action: (event?: Electron.Event) => void, rollback?: () => Promise<void>): void {
	disarmWillQuit();
	const listener = (event?: Electron.Event) => {
		if (pendingWillQuit?.listener === listener) pendingWillQuit = null;
		action(event);
	};
	pendingWillQuit = { listener, rollback };
	app.once("will-quit", listener);
}

/** Disarms an armed post-quit installer or relaunch hook and reverts pending state if quit aborts. */
export async function cancelPendingAppUpdateLaunch(): Promise<void> {
	const canceled = disarmWillQuit();
	if (!canceled) return;
	try {
		await canceled.rollback?.();
	} finally {
		broadcast("updates:app:launchCanceled", null);
	}
}

export function cancelDownload(): void {
	downloadAbort?.abort();
}

export function getDownloadVersion(): string | undefined {
	return download?.version;
}

async function hashFileSha256(path: string): Promise<{ sha256: string; size: number }> {
	const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const info = await handle.stat();
		if (!info.isFile()) throw new Error("The installer file is not a regular file.");
		const hash = createHash("sha256");
		const buffer = Buffer.allocUnsafe(64 * 1024);
		let size = 0;
		for (;;) {
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, size);
			if (bytesRead === 0) break;
			hash.update(buffer.subarray(0, bytesRead));
			size += bytesRead;
		}
		return { sha256: hash.digest("hex"), size };
	} finally {
		await handle.close();
	}
}

async function verifyExistingInstaller(filePath: string, digest: string | null | undefined, expectedSize: number): Promise<void> {
	const actual = await hashFileSha256(filePath);
	if (expectedSize > 0 && actual.size !== expectedSize) {
		throw new Error("The installer size did not match the release. Download the installer again.");
	}
	verifyInstallerDigest(actual.sha256, digest, trust.anyHost);
}

function publishDownload(): void {
	if (download) broadcast("updates:app:download", { ...download });
}

export async function startDownload(requestedVersion?: string, downloadOnly = false): Promise<AppDownload> {
	if (downloadStarting) throw new Error("An installer download is already starting.");
	installOperation.begin(requestedVersion === app.getVersion() ? "reinstall" : "update");
	downloadStarting = true;
	try {
		return await prepareDownload(requestedVersion, downloadOnly);
	} finally {
		downloadStarting = false;
		if (download?.state !== "downloading" && installOperation.current) installOperation.end(installOperation.current);
	}
}

async function prepareDownload(requestedVersion?: string, downloadOnly = false): Promise<AppDownload> {
	let version: string | null;
	let asset: ReturnType<typeof installerAsset>;
	if (downloadOnly && requestedVersion === undefined) throw new Error("Choose an earlier release to download its installer.");
	if (requestedVersion !== undefined) {
		version = requestedVersion.replace(/^v/, "");
		const runningVersion = app.getVersion().replace(/^v/, "");
		const order = compareSemver(version, runningVersion);
		if (!parseSemver(version) || order > 0 || (order === 0 && version !== runningVersion)) throw new Error("Choose the exact installed version or a strictly earlier release.");
		const { method } = await installInfo();
		const managed = method === "brew" || method === "scoop";
		if (managed && !downloadOnly) throw new Error("Use the package manager that installed this copy to reinstall it or install an earlier version.");
		if (downloadOnly && (!managed || order >= 0)) throw new Error("Download-only mode requires an earlier release of a package-managed copy.");
		if (version === runningVersion && (!app.isPackaged || method === "manual")) throw new Error("This copy cannot reinstall itself.");
		// Cached renderer metadata never authorizes an installer. Fetch the published release again.
		const releases = toReleaseNotes(await fetchReleases(app.getVersion()), app.getVersion(), trust);
		asset = releases.find(release => release.version === version)?.platformAsset ?? null;
	} else {
		const status = applyUpdateSkip(getCachedAppStatus() ?? (await checkApp(false)));
		version = status.latestVersion;
		asset = status.updateAvailable && status.tag ? installerAsset(status.assets, status.tag, trust) : null;
	}
	if (!version || !asset) throw new Error("This release has no installer for this computer.");
	if (!trust.anyHost && !hasInstallerSha256(asset.digest)) throw new Error("This release has no published SHA-256 checksum for its installer.");
	if (download?.state === "downloading" && (download.version !== version || !!download.downloadOnly !== downloadOnly)) throw new Error("Cancel the current installer download before choosing another version.");
	if (download?.version === version && !!download.downloadOnly === downloadOnly) {
		if (download.state === "downloading") return { ...download };
		if (!downloadOnly && download.state === "done" && isPathWithin(download.filePath, stagedUpdatesDir)) {
			try {
				await verifyExistingInstaller(download.filePath, asset.digest, asset.size);
				downloadDigest = asset.digest ?? null;
				downloadExpectedSize = asset.size || 0;
				return { ...download };
			} catch {
				// Missing or modified staged installer: discard stale state and download again.
			}
		}
	}
	const url = new URL(asset.url);
	const fileName = basename(asset.name);
	let destDir: string;
	if (downloadOnly) {
		destDir = app.getPath("downloads");
	} else {
		destDir = stagedUpdatesDir;
		await mkdir(stagedUpdatesDir, { recursive: true, mode: 0o700 });
		if (process.platform !== "win32") await chmod(stagedUpdatesDir, 0o700).catch(() => {});
		for (const entry of await readdir(stagedUpdatesDir)) {
			await rm(join(stagedUpdatesDir, entry), { recursive: true, force: true });
		}
	}
	const filePath = join(destDir, fileName);
	const current: AppDownload = { version, fileName, filePath, ...(downloadOnly ? { downloadOnly: true } : {}), received: 0, total: asset.size || null, state: "downloading", error: null };
	let rollbackSkip: { previous: string | null } | undefined;
	if (downloadOnly) {
		rollbackSkip = { previous: updateSkip() };
		const boundary = rollbackSkip.previous && compareSemver(rollbackSkip.previous, app.getVersion()) > 0 ? rollbackSkip.previous : app.getVersion();
		try {
			setPrefs({ appUpdateSkipThrough: boundary });
			await flushPrefs();
		} catch (error) {
			setPrefs({ appUpdateSkipThrough: rollbackSkip.previous });
			await flushPrefs();
			throw error;
		}
		refreshCachedAppStatusSkip();
	}
	const abort = new AbortController();
	download = current;
	downloadAbort = abort;
	downloadDigest = asset.digest ?? null;
	downloadExpectedSize = asset.size || 0;
	void receive(url, current, abort.signal, asset.digest, asset.size, rollbackSkip);
	return { ...current };
}

async function receive(url: URL, current: AppDownload, signal: AbortSignal, digest: string | null | undefined, expectedSize: number, rollbackSkip?: { previous: string | null }): Promise<void> {
	const partPath = join(dirname(current.filePath), `.${current.fileName}.${randomBytes(8).toString("hex")}.download`);
	let file: FileHandle | null = null;
	let lastEmit = 0;
	const hash = createHash("sha256");
	try {
		const response = await fetchInstaller(url, { signal, headers: { "User-Agent": `visual-omp/${app.getVersion()}` }, anyHost: trust.anyHost });
		if (!response.ok || !response.body) throw new Error(`The server answered ${response.status} ${response.statusText}`.trim());
		const length = Number(response.headers.get("content-length"));
		if (length > 0) current.total = length;
		file = await open(partPath, "wx", 0o600);
		const reader = response.body.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			hash.update(value);
			let offset = 0;
			while (offset < value.byteLength) {
				const { bytesWritten } = await file.write(value, offset, value.byteLength - offset);
				if (bytesWritten === 0) throw new Error("The installer could not be written to disk.");
				offset += bytesWritten;
			}
			current.received += value.byteLength;
			if (download === current && Date.now() - lastEmit >= PROGRESS_INTERVAL_MS) {
				lastEmit = Date.now();
				publishDownload();
			}
		}
		await file.close();
		file = null;
		if ((expectedSize > 0 && current.received !== expectedSize) || (length > 0 && current.received !== length)) {
			throw new Error("The installer size did not match the release. Download the installer again.");
		}
		verifyInstallerDigest(hash.digest("hex"), digest, trust.anyHost);
		signal.throwIfAborted();
		await rename(partPath, current.filePath);
		signal.throwIfAborted();
		if (current.downloadOnly) shell.showItemInFolder(current.filePath);
		current.state = "done";
	} catch (error) {
		await file?.close().catch(() => {});
		if (signal.aborted) current.state = "cancelled";
		else Object.assign(current, { state: "failed", error: error instanceof Error ? error.message : String(error) });
		try {
			await rm(partPath, { force: true });
		} catch (cleanupError) {
			Object.assign(current, { state: "failed", error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError) });
		}
		if (rollbackSkip) {
			setPrefs({ appUpdateSkipThrough: rollbackSkip.previous });
			try {
				await flushPrefs();
			} catch (restoreError) {
				Object.assign(current, { state: "failed", error: restoreError instanceof Error ? restoreError.message : String(restoreError) });
			}
			refreshCachedAppStatusSkip();
		}
	}
	if (download === current) {
		downloadAbort = null;
		if (installOperation.current) installOperation.end(installOperation.current);
		publishDownload();
	}
}

const PendingSchema = z.object({
	method: z.enum(METHODS), from: z.string(), to: z.string(), at: z.number(), operation: z.literal("switch").optional(),
	failure: z.string().nullable().optional(), failureKind: z.enum(["install", "cleanup", "launch"]).nullable().optional(),
});

async function canAutoUpdateOmp(): Promise<boolean> {
	if (app.isPackaged) return true;
	return Boolean((await devFeed().catch(() => null))?.ompUpdateCommand);
}

async function handleStartupUpgrade(outcome: AppUpdateOutcome | null, onForwardAppUpgrade: () => void): Promise<void> {
	if (startupUpgradeHandled) return;
	startupUpgradeHandled = true;
	const running = typeof app.getVersion === "function" ? app.getVersion() : null;
	if (!running || !parseSemver(running)) return;
	const rawLast = getPrefs().lastAppVersion;
	const storedLast = typeof rawLast === "string" && parseSemver(rawLast) ? rawLast : null;
	const previousAppVersion = storedLast ?? (await readCachedAppVersion());
	const isSwitch = outcome?.operation === "switch";
	const inAppForward = Boolean(outcome && outcome.updated && !isSwitch && compareSemver(outcome.running, outcome.from) > 0);
	const externalForward = Boolean(!outcome && !isSwitch && previousAppVersion !== null && compareSemver(running, previousAppVersion) > 0);
	if (storedLast !== running) {
		setPrefs({ lastAppVersion: running });
		void Promise.resolve(flushPrefs()).catch(() => {});
	}
	if ((inAppForward || externalForward) && (await canAutoUpdateOmp())) {
		onForwardAppUpgrade();
	}
}

/** Remembers what the next launch should be, so it can report whether the update took. */
async function recordPending(method: AppInstallMethod, to: string): Promise<void> {
	await writeText(pendingFile, JSON.stringify({ method, from: app.getVersion(), to, at: Date.now() } satisfies z.infer<typeof PendingSchema>));
}

export async function consumeOutcome(onForwardAppUpgrade: () => void): Promise<AppUpdateOutcome | null> {
	let pending: z.infer<typeof PendingSchema> | null = null;
	try {
		pending = PendingSchema.parse(JSON.parse((await readFile(pendingFile, "utf8")).replace(/^\uFEFF/, "")));
	} catch {
		pending = null;
	}
	let outcome: AppUpdateOutcome | null = null;
	if (pending) {
		const running = app.getVersion();
		const rolledBack = compareSemver(pending.to, pending.from) < 0;
		const updated = pending.operation === "switch"
			? !pending.failure && (await installInfo()).method === pending.method && compareSemver(running, pending.to) === 0
			: rolledBack ? compareSemver(running, pending.to) === 0 : compareSemver(running, pending.from) > 0;
		const expired = Date.now() - pending.at > PENDING_TTL_MS;
		// A disk image or installer the user hasn't run yet is not a failure: stay quiet until it runs.
		// Homebrew, Scoop, and silent NSIS updates run during the restart, so their result is known at the next launch.
		if (!updated && pending.method !== "brew" && pending.method !== "scoop" && pending.method !== "nsis" && !expired) return null;
		await rm(pendingFile, { force: true });
		if (updated || !expired) {
			outcome = {
				method: pending.method, from: pending.from, to: pending.to, running, updated,
				...(pending.operation ? { operation: pending.operation, failure: pending.failure, failureKind: pending.failureKind } : {}),
			};
		}
	}
	await handleStartupUpgrade(outcome, onForwardAppUpgrade);
	return outcome;
}

const NSIS_SPAWN_SETTLE_MS = 1500;

function launchNsisSilentInstaller(filePath: string, event?: Electron.Event): void {
	if (typeof event?.preventDefault !== "function") {
		try {
			const child = spawn(filePath, [...nsisSilentUpdateArgs()], {
				detached: true,
				stdio: "ignore",
				windowsHide: true,
			});
			child.once("error", () => {
				void shell.openPath(filePath);
			});
			child.unref();
		} catch {
			void shell.openPath(filePath);
		}
		return;
	}

	event.preventDefault();
	let settled = false;
	let fallbackStarted = false;
	let timer: ReturnType<typeof setTimeout> | null = null;
	const finish = () => {
		if (settled) return;
		settled = true;
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
		app.exit(0);
	};
	const fallback = () => {
		if (settled || fallbackStarted) return;
		fallbackStarted = true;
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
		void Promise.resolve(shell.openPath(filePath))
			.catch(() => "")
			.finally(finish);
	};
	timer = setTimeout(finish, NSIS_SPAWN_SETTLE_MS);
	try {
		const child = spawn(filePath, [...nsisSilentUpdateArgs()], {
			detached: true,
			stdio: "ignore",
			windowsHide: true,
		});
		child.once("spawn", () => {
			child.unref();
			finish();
		});
		child.once("error", () => {
			fallback();
		});
	} catch {
		fallback();
	}
}

export async function runInstaller(): Promise<void> {
	if (download?.state !== "done") throw new Error("The installer hasn't finished downloading.");
	if (download.downloadOnly) throw new Error("This installer was downloaded for manual installation. Open it from the Downloads folder after following the package-manager steps.");
	const { method } = await installInfo();
	const rollback = compareSemver(download.version, app.getVersion()) < 0;
	const reinstall = compareSemver(download.version, app.getVersion()) === 0;
	if ((rollback || reinstall) && (method === "brew" || method === "scoop")) throw new Error("Use the package manager that installed this copy to reinstall it or install an earlier version.");
	if (!isPathWithin(download.filePath, stagedUpdatesDir)) {
		throw new Error("The installer path is outside the staging directory.");
	}
	try {
		await verifyExistingInstaller(download.filePath, downloadDigest, downloadExpectedSize);
	} catch (error) {
		await rm(download.filePath, { force: true }).catch(() => {});
		const message = error instanceof Error ? error.message : String(error);
		download = { ...download, state: "failed", error: message };
		publishDownload();
		throw error;
	}
	const filePath = download.filePath;
	const silentNsis = method === "nsis" && app.isPackaged;
	if (silentNsis) await cancelPendingAppUpdateLaunch();
	const previousSkip = rollback ? updateSkip() : null;
	const revertPendingState = async () => {
		try {
			if (rollback) {
				setPrefs({ appUpdateSkipThrough: previousSkip });
				await flushPrefs();
				refreshCachedAppStatusSkip();
			}
		} finally {
			if (!reinstall) await rm(pendingFile, { force: true });
		}
	};
	try {
		if (rollback) {
			const boundary = previousSkip && compareSemver(previousSkip, app.getVersion()) > 0 ? previousSkip : app.getVersion();
			setPrefs({ appUpdateSkipThrough: boundary });
			await flushPrefs();
		}
		if (!reinstall) await recordPending(method, download.version);
		if (silentNsis) {
			armWillQuit(event => launchNsisSilentInstaller(filePath, event), revertPendingState);
		} else {
			const failure = await shell.openPath(filePath);
			if (failure) throw new Error(failure);
		}
	} catch (error) {
		if (silentNsis) disarmWillQuit();
		await revertPendingState();
		throw error;
	}
	if (!reinstall) refreshCachedAppStatusSkip();
	// Silent NSIS installs run from will-quit once omp hosts and main resources finish closing.
	if (silentNsis) app.quit();
}

/**
 * macOS: wait for this process to exit, then `open` the bundle path, so LaunchServices starts
 * whatever bundle is there now (the one brew just installed) instead of re-executing the old
 * binary, and the new instance never meets this one's single-instance lock.
 */
function relaunchAfterExit(): void {
	const bundle = appBundlePath(process.execPath);
	if (process.platform !== "darwin" || !bundle) {
		app.relaunch();
		return;
	}
	const script = 'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; exec /usr/bin/open "$0"';
	spawn("/bin/sh", ["-c", script, bundle, String(process.pid)], { detached: true, stdio: "ignore" }).unref();
}

/**
 * Per-user Scoop installs: Scoop skips an app while it runs, so a PowerShell window started on the
 * way out runs the update once this app has exited ({@link scoopUpdateScript}) and starts the
 * updated copy. The window stays visible, so the person sees Scoop working and any error it reports.
 */
function updateWithScoopAfterExit(): void {
	const layout = scoopLayout(process.execPath);
	if (!layout) return;
	const script = scoopUpdateScript(layout, app.getVersion());
	const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
	const powershell = join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
	// -EncodedCommand takes base64 of the script's UTF-16LE text, so nothing in it needs command-line quoting.
	const encoded = Buffer.from(script, "utf16le").toString("base64");
	// A detached powershell.exe gets no console and exits at once (seen on Windows 11), so `start`
	// opens it in a console window of its own, which is also where Scoop's output appears.
	spawn(join(system, "cmd.exe"), ["/d", "/c", `start "" "${powershell}" -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encoded}`], {
		detached: true,
		stdio: "ignore",
		windowsVerbatimArguments: true,
	}).unref();
}

export async function quitApp(relaunch: boolean): Promise<void> {
	if (!app.isPackaged) throw new Error("Development builds don't restart themselves. Quit npm run dev and start it again.");
	const { method, scoopGlobal } = await installInfo();
	if (method === "scoop" && scoopGlobal) throw new Error("This copy was installed for all users, so Scoop needs an administrator PowerShell to update it.");
	await cancelPendingAppUpdateLaunch();
	const to = (method === "brew" ? await installedVersion() : null) ?? download?.version ?? getCachedAppStatus()?.latestVersion;
	const pendingVersion = to && compareSemver(to, app.getVersion()) !== 0 ? to : null;
	if (pendingVersion) await recordPending(method, pendingVersion);
	if (relaunch) {
		armWillQuit(
			method === "scoop" ? updateWithScoopAfterExit : relaunchAfterExit,
			pendingVersion ? () => rm(pendingFile, { force: true }) : undefined,
		);
	}
	app.quit();
}
