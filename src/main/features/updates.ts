import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, type FileHandle, mkdir, open, readdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { app, shell } from "electron";
import type { CliResult, Platform } from "@shared/ipc";
import { MAX_SUPPORTED_OMP_VERSION, isOmpVersionSupportedForUpdate, ompUpdateEligibility } from "@shared/ompUpdates";
import { compareSemver, parseSemver } from "@shared/semver";
import type {
	AppDownload,
	AppInstallInfo,
	AppInstallMethod,
	AppReinstallInfo,
	AppUpdateOutcome,
	AppUpdateStatus,
	OmpUpdateOptions,
	OmpUpdateRun,
	OmpUpdateStatus,
} from "@shared/contracts/updates";
import { tagScoopShortcut } from "../attention";
import { userEnv } from "../env";
import { writeText } from "../files";
import { broadcast, handle } from "../ipc";
import { runOmp } from "../omp/cli";
import { flushPrefs, getPrefs, setPrefs } from "../prefs";
import { ompPath, ompStatus } from "../omp/locate";
import { ompStartError } from "../omp/refused";
import { rpcRequest } from "../omp/rpc";
import { recordUpdateCheck } from "../services/update-count";
import { registerInstallSwitch } from "./updates/install-switch";
import { InstallOperation } from "../services/install-operation";
import {
	type GitHubRelease,
	GitHubReleaseList,
	type InstallerTrust,
	REPO,
	RELEASES_PAGE_SIZE,
	appBundlePath,
	brewCandidates,
	brewUpgradeCommand,
	caskroomPath,
	detectInstallMethod,
	effectiveUpdateSkip,
	fetchInstaller,
	fetchReleaseHistory,
	hasInstallerSha256,
	installerAsset,
	isPathWithin,
	isScoopGlobal,
	parseOmpUpdateCheck,
	plistVersion,
	releaseSummary,
	reinstallAvailability,
	scoopLayout,
	scoopRetainedVersions,
	scoopUpdateScript,
	selectLatestRelease,
	toAssets,
	toReleaseNotes,
	trustedCachedStatus,
	updateIsAvailable,
	verifyInstallerDigest,
} from "../services/updates";

/** Background checks run this often while the app is open, and a result younger than this answers other requests. */
const CACHE_MS = 30 * 60 * 1000;
/** The launch check waits this long, so the network stays off the startup path. */
const FIRST_CHECK_DELAY_MS = 10_000;
const FETCH_TIMEOUT_MS = 20_000;
const MAX_RUN_OUTPUT = 1024 * 1024;
const PROGRESS_INTERVAL_MS = 100;
/** A disk image or installer the user never ran stops counting as a pending update after a week. */
const PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const cacheFile = join(app.getPath("userData"), "update-check.json");
const etagFile = join(app.getPath("userData"), "update-check.etag");
const stagedUpdatesDir = join(app.getPath("userData"), "updates");
const installOperation = new InstallOperation(operation => broadcast("updates:app:operation", operation));
const pendingFile = join(app.getPath("userData"), "update-pending.json");

const METHODS = ["brew", "dmg", "scoop", "nsis", "manual"] as const satisfies readonly AppInstallMethod[];

/**
 * Development-only stand-in for GitHub and the installers (`VOMP_UPDATE_FEED=/path/feed.json`,
 * ignored in packaged builds). `releases` uses the GitHub API shape; the other fields simulate the
 * install method, the brew run, the version brew leaves on disk, a Scoop install for all users,
 * and omp's update check and run, so every update state can be exercised without publishing a
 * release or touching real installs.
 */
const DevFeed = z.object({
	releases: GitHubReleaseList,
	method: z.enum(METHODS).optional(),
	brewCommand: z.string().optional(),
	installedVersion: z.string().nullable().optional(),
	scoopGlobal: z.boolean().optional(),
	scoopRetainedVersions: z.array(z.string()).optional(),
	ompCheck: z
		.object({ code: z.number().default(0), stdout: z.string().default(""), stderr: z.string().default("") })
		.optional(),
	ompUpdateCommand: z.string().optional(),
	/** Version the simulated `omp update` reports afterwards (the real `omp --version` otherwise). */
	ompVersionAfter: z.string().optional(),
});
type DevFeed = z.infer<typeof DevFeed>;

const SIMULATED_BREW_COMMAND =
	"printf '==> Simulated brew upgrade --cask visual-omp (VOMP_UPDATE_FEED)\\n'; sleep 2; printf 'visual-omp was successfully upgraded.\\n'";

const devFeedFile = app.isPackaged ? undefined : process.env.VOMP_UPDATE_FEED;

/** Packaged builds accept only this release's GitHub installer; development feeds may use any host. */
const trust: InstallerTrust = { platform: process.platform as Platform, arch: process.arch, anyHost: devFeedFile !== undefined };

/** Re-read on every use so edits to the feed file apply without restarting. */
async function devFeed(): Promise<DevFeed | null> {
	if (!devFeedFile) return null;
	const parsed = DevFeed.safeParse(JSON.parse(await readFile(devFeedFile, "utf8")));
	if (!parsed.success) throw new Error(`VOMP_UPDATE_FEED is not a valid feed: ${z.prettifyError(parsed.error)}`);
	return parsed.data;
}

async function exists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

let appStatus: AppUpdateStatus | null = null;
let appCheckInFlight: Promise<AppUpdateStatus> | null = null;
let appReleasesEtag: string | null = null;
let installedOmpStat: { override: string | null; path: string; mtimeMs: number; size: number; version: string } | null = null;

/** Older preferences may omit this key or contain a value written by a future app version. */
function updateSkip(): string | null {
	const stored = getPrefs().appUpdateSkipThrough;
	const skip = effectiveUpdateSkip(app.getVersion(), typeof stored === "string" ? stored : null);
	if (skip !== stored) setPrefs({ appUpdateSkipThrough: skip });
	return skip;
}

function applyUpdateSkip(status: AppUpdateStatus, includeSkipped = false): AppUpdateStatus {
	const skippedThroughVersion = updateSkip();
	return {
		...status,
		skippedThroughVersion,
		updateAvailable: updateIsAvailable(status.latestVersion, status.currentVersion, includeSkipped ? null : skippedThroughVersion),
	};
}

async function resumeUpdates(): Promise<void> {
	setPrefs({ appUpdateSkipThrough: null });
	await flushPrefs();
	if (appStatus) {
		appStatus = applyUpdateSkip(appStatus);
		broadcast("updates:app", appStatus);
	}
}
async function loadAppCache(): Promise<AppUpdateStatus | null> {
	if (devFeedFile) return null;
	try {
		const status = trustedCachedStatus(JSON.parse(await readFile(cacheFile, "utf8")), app.getVersion(), trust, updateSkip());
		if (!status) {
			appReleasesEtag = null;
			return null;
		}
		appReleasesEtag = await readFile(etagFile, "utf8").then(text => text.trim() || null, () => null);
		return status;
	} catch {
		appReleasesEtag = null;
		return null;
	}
}

class ReleasesNotModifiedError extends Error {
	constructor(readonly etag: string | null) {
		super("Releases not modified");
	}
}

type FetchReleasesResult =
	| { notModified: true; etag: string | null }
	| { notModified: false; releases: GitHubRelease[]; etag: string | null };

async function fetchReleasesWithEtag(currentVersion: string, etag: string | null): Promise<FetchReleasesResult> {
	const feed = await devFeed();
	if (feed) return { notModified: false, releases: feed.releases, etag: null };
	const env = await userEnv();
	const token = env.GITHUB_TOKEN || env.GH_TOKEN;
	let page1Etag: string | null = null;
	try {
		const releases = await fetchReleaseHistory(async page => {
			const response = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=${RELEASES_PAGE_SIZE}&page=${page}`, {
				headers: {
					Accept: "application/vnd.github+json",
					"User-Agent": `visual-omp/${currentVersion}`,
					"X-GitHub-Api-Version": "2022-11-28",
					...(page === 1 && etag ? { "If-None-Match": etag } : {}),
					...(token ? { Authorization: `Bearer ${token}` } : {}),
				},
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			});
			if (page === 1 && response.status === 304) {
				throw new ReleasesNotModifiedError(response.headers.get("etag") ?? etag);
			}
			if (!response.ok) {
				const limited = response.status === 403 || response.status === 429;
				throw new Error(
					limited ? "GitHub rate limit reached. Try again later." : `GitHub answered ${response.status} ${response.statusText}`.trim(),
				);
			}
			if (page === 1) page1Etag = response.headers.get("etag");
			const parsed = GitHubReleaseList.safeParse(await response.json());
			if (!parsed.success) throw new Error("GitHub sent release data in a format visual-omp can't read.");
			return parsed.data;
		});
		return { notModified: false, releases, etag: page1Etag };
	} catch (error) {
		if (error instanceof ReleasesNotModifiedError) {
			return { notModified: true, etag: error.etag };
		}
		throw error;
	}
}

async function fetchReleases(currentVersion: string): Promise<GitHubRelease[]> {
	const result = await fetchReleasesWithEtag(currentVersion, null);
	if (result.notModified) return [];
	return result.releases;
}

async function persistAppCache(status: AppUpdateStatus): Promise<void> {
	if (devFeedFile) return;
	await writeText(cacheFile, JSON.stringify(status, null, 2));
	if (appReleasesEtag) await writeText(etagFile, `${appReleasesEtag}\n`);
	else await rm(etagFile, { force: true }).catch(() => {});
}

async function fetchAppStatus(previous: AppUpdateStatus | null): Promise<AppUpdateStatus> {
	const currentVersion = app.getVersion();
	try {
		recordUpdateCheck(currentVersion, app.isPackaged);
		const fetched = await fetchReleasesWithEtag(currentVersion, previous ? appReleasesEtag : null);
		if (fetched.notModified) {
			if (!previous) throw new Error("GitHub returned 304 Not Modified without a prior release cache.");
			appReleasesEtag = fetched.etag;
			const status: AppUpdateStatus = applyUpdateSkip({
				...previous,
				checkedAt: Date.now(),
				fromCache: false,
				error: null,
			});
			await persistAppCache(status);
			return status;
		}
		const { releases } = fetched;
		appReleasesEtag = fetched.etag;
		const release = selectLatestRelease(releases, currentVersion);
		const assets = release ? toAssets(release) : [];
		const latestVersion = release ? release.tag_name.replace(/^v/, "") : null;
		const status: AppUpdateStatus = applyUpdateSkip({
			currentVersion,
			latestVersion,
			updateAvailable: latestVersion !== null && compareSemver(latestVersion, currentVersion) > 0,
			tag: release?.tag_name ?? null,
			releaseName: release?.name || null,
			notes: release?.body || null,
			releases: toReleaseNotes(releases, currentVersion, trust),
			releaseUrl: release?.html_url ?? null,
			publishedAt: release?.published_at ? Date.parse(release.published_at) : null,
			assets,
			platformAsset: release ? installerAsset(assets, release.tag_name, trust) : null,
			summary: releaseSummary(release?.body ?? null),
			checkedAt: Date.now(),
			fromCache: false,
			error: null,
		});
		await persistAppCache(status);
		return status;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const base: AppUpdateStatus = previous ?? {
			currentVersion,
			latestVersion: null,
			updateAvailable: false,
			tag: null,
			releaseName: null,
			notes: null,
			releaseUrl: null,
			publishedAt: null,
			assets: [],
			platformAsset: null,
			summary: null,
			checkedAt: 0,
			fromCache: false,
			error: null,
		};
		return applyUpdateSkip({ ...base, fromCache: false, error: message });
	}
}

async function checkApp(force: boolean, includeSkipped = false): Promise<AppUpdateStatus> {
	appStatus ??= await loadAppCache();
	if (!force && appStatus && appStatus.error === null && Date.now() - appStatus.checkedAt < CACHE_MS) {
		return applyUpdateSkip({ ...appStatus, fromCache: true }, includeSkipped);
	}
	appCheckInFlight ??= fetchAppStatus(appStatus)
		.then(status => {
			appStatus = status;
			broadcast("updates:app", status);
			return status;
		})
		.finally(() => {
			appCheckInFlight = null;
		});
	return applyUpdateSkip(await appCheckInFlight, includeSkipped);
}

let installCache: Promise<AppInstallInfo> | null = null;

/** Resolved targets of the `.app` links brew keeps in each installed version of the cask. */
async function caskApps(brew: string): Promise<string[]> {
	const room = caskroomPath(brew);
	const apps: string[] = [];
	for (const version of await readdir(room).catch(() => [])) {
		if (version.startsWith(".")) continue;
		for (const entry of await readdir(join(room, version)).catch(() => [])) {
			if (!entry.endsWith(".app")) continue;
			const target = await realpath(join(room, version, entry)).catch(() => null);
			if (target) apps.push(target);
		}
	}
	return apps;
}

async function detectInstall(): Promise<AppInstallInfo> {
	const feed = await devFeed().catch(() => null);
	const platform = process.platform as Platform;
	const appPath = platform === "darwin" ? appBundlePath(process.execPath) : null;
	const bundle = appPath ? await realpath(appPath).catch(() => appPath) : null;
	let brew: string | null = null;
	if (platform === "darwin" && bundle) {
		const env = await userEnv();
		for (const candidate of brewCandidates(env.PATH ?? "", homedir())) {
			if ((await exists(candidate)) && (await caskApps(candidate)).includes(bundle)) {
				brew = candidate;
				break;
			}
		}
	}
	// Scoop records each install beside the executable: scoop-install.json, or install.json before Scoop 0.6.
	const versionDir = dirname(process.execPath);
	const layout = platform === "win32" ? scoopLayout(process.execPath) : null;
	const scoop = layout !== null && ((await exists(join(versionDir, "scoop-install.json"))) || (await exists(join(versionDir, "install.json"))));
	const method =
		feed?.method ??
		detectInstallMethod({ platform, isPackaged: app.isPackaged, bundle, caskApps: brew && bundle ? [bundle] : [], scoop });
	let command: string | null = null;
	if (method === "brew") command = feed ? (feed.brewCommand ?? SIMULATED_BREW_COMMAND) : brewUpgradeCommand(brew ?? "brew");
	const scoopGlobal = feed?.scoopGlobal ?? (scoop && layout !== null && isScoopGlobal(layout.root, process.env, await scoopGlobalPath()));
	const retained = method === "scoop"
		? feed?.scoopRetainedVersions ?? (scoop && layout ? scoopRetainedVersions(await readdir(layout.appDir, { withFileTypes: true }).catch(() => [])) : [])
		: undefined;
	return { method, appPath, command, scoopGlobal, ...(retained ? { scoopRetainedVersions: retained } : {}) };
}

/** The `global_path` setting in Scoop's config.json, where Scoop itself reads it; undefined when unset or unreadable. */
async function scoopGlobalPath(): Promise<string | undefined> {
	const home = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
	try {
		const config: unknown = JSON.parse(await readFile(join(home, "scoop", "config.json"), "utf8"));
		const value = typeof config === "object" && config !== null ? (config as Record<string, unknown>).global_path : undefined;
		return typeof value === "string" && value ? value : undefined;
	} catch {
		return undefined;
	}
}

/** Packaged builds detect once; development builds re-read the feed so its `method` can change. */
function installInfo(): Promise<AppInstallInfo> {
	if (devFeedFile) return detectInstall();
	installCache ??= detectInstall();
	return installCache;
}

/** Reinstall availability never changes update eligibility or the rollback boundary. */
async function reinstallInfo(): Promise<AppReinstallInfo> {
	const version = app.getVersion();
	const unavailable = (reason: AppReinstallInfo["reason"]): AppReinstallInfo => ({ version, available: false, reason, command: null });
	if (!app.isPackaged) return unavailable("development");
	const install = await installInfo();
	if (install.method === "manual") return unavailable("unsupported");
	let info: AppReinstallInfo;
	try {
		info = reinstallAvailability(await fetchReleases(version), version, trust, app.isPackaged, install.method);
	} catch {
		return unavailable("offline");
	}
	if (!info.available) return info;
	if (install.method === "brew") return { ...info, command: "brew reinstall --cask visual-omp" };
	if (install.method === "scoop") return { ...info, command: `scoop update visual-omp --force${install.scoopGlobal ? " --global" : ""}` };
	return info;
}

/** Version of the `.app` on disk, which differs from the running one once brew has replaced it. */
async function installedVersion(): Promise<string | null> {
	const feed = await devFeed().catch(() => null);
	if (feed && feed.installedVersion !== undefined) return feed.installedVersion;
	const bundle = appBundlePath(process.execPath);
	if (!bundle) return null;
	try {
		return plistVersion(await readFile(join(bundle, "Contents", "Info.plist"), "utf8"));
	} catch {
		return null;
	}
}

let download: AppDownload | null = null;
let downloadAbort: AbortController | null = null;
let downloadDigest: string | null = null;
let downloadExpectedSize = 0;
let downloadStarting = false;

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

async function startDownload(requestedVersion?: string, downloadOnly = false): Promise<AppDownload> {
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
		const status = applyUpdateSkip(appStatus ?? (await checkApp(false)));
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
		if (appStatus) {
			appStatus = applyUpdateSkip(appStatus);
			broadcast("updates:app", appStatus);
		}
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
			if (appStatus) {
				appStatus = applyUpdateSkip(appStatus);
				broadcast("updates:app", appStatus);
			}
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

let startupUpgradeHandled = false;

async function readCachedAppVersion(): Promise<string | null> {
	try {
		const parsed: unknown = JSON.parse(await readFile(cacheFile, "utf8"));
		if (typeof parsed !== "object" || parsed === null) return null;
		const version = (parsed as { currentVersion?: unknown }).currentVersion;
		return typeof version === "string" && parseSemver(version) ? version : null;
	} catch {
		return null;
	}
}

async function canAutoUpdateOmp(): Promise<boolean> {
	if (app.isPackaged) return true;
	return Boolean((await devFeed().catch(() => null))?.ompUpdateCommand);
}

async function handleStartupUpgrade(outcome: AppUpdateOutcome | null): Promise<void> {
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
		void runAutoOmpUpdateAfterAppUpgrade();
	}
}

/** Remembers what the next launch should be, so it can report whether the update took. */
async function recordPending(method: AppInstallMethod, to: string): Promise<void> {
	await writeText(pendingFile, JSON.stringify({ method, from: app.getVersion(), to, at: Date.now() } satisfies z.infer<typeof PendingSchema>));
}

async function consumeOutcome(): Promise<AppUpdateOutcome | null> {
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
		// Homebrew and Scoop update during the restart, so their result is known at the next launch.
		if (!updated && pending.method !== "brew" && pending.method !== "scoop" && !expired) return null;
		await rm(pendingFile, { force: true });
		if (updated || !expired) {
			outcome = {
				method: pending.method, from: pending.from, to: pending.to, running, updated,
				...(pending.operation ? { operation: pending.operation, failure: pending.failure, failureKind: pending.failureKind } : {}),
			};
		}
	}
	await handleStartupUpgrade(outcome);
	return outcome;
}

async function runInstaller(): Promise<void> {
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
	const previousSkip = rollback ? updateSkip() : null;
	try {
		if (rollback) {
			const boundary = previousSkip && compareSemver(previousSkip, app.getVersion()) > 0 ? previousSkip : app.getVersion();
			setPrefs({ appUpdateSkipThrough: boundary });
			await flushPrefs();
		}
		if (!reinstall) await recordPending(method, download.version);
		const failure = await shell.openPath(download.filePath);
		if (failure) throw new Error(failure);
	} catch (error) {
		try {
			if (rollback) {
				setPrefs({ appUpdateSkipThrough: previousSkip });
				await flushPrefs();
			}
		} finally {
			if (!reinstall) await rm(pendingFile, { force: true });
		}
		throw error;
	}
	if (appStatus && !reinstall) {
		appStatus = applyUpdateSkip(appStatus);
		broadcast("updates:app", appStatus);
	}
	// The NSIS installer can't replace files the running app holds open.
	if (method === "nsis" && app.isPackaged) setTimeout(() => app.quit(), 500);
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

async function quitApp(relaunch: boolean): Promise<void> {
	if (!app.isPackaged) throw new Error("Development builds don't restart themselves. Quit npm run dev and start it again.");
	const { method, scoopGlobal } = await installInfo();
	if (method === "scoop" && scoopGlobal) throw new Error("This copy was installed for all users, so Scoop needs an administrator PowerShell to update it.");
	const to = (method === "brew" ? await installedVersion() : null) ?? download?.version ?? appStatus?.latestVersion;
	if (to && compareSemver(to, app.getVersion()) !== 0) await recordPending(method, to);
	if (relaunch) app.once("will-quit", method === "scoop" ? updateWithScoopAfterExit : relaunchAfterExit);
	app.quit();
}

let ompCheck: OmpUpdateStatus | null = null;
let ompCheckInFlight: Promise<OmpUpdateStatus> | null = null;
let installedOmpVersion: string | null = null;
const OmpNoticeSchema = z.object({
	observedVersion: z.string().nullable(),
	pendingVersion: z.string().nullable(),
	acknowledgedVersion: z.string().nullable(),
});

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

async function checkOmp(force: boolean): Promise<OmpUpdateStatus> {
	if (!force && ompCheck && ompCheck.error === null && Date.now() - ompCheck.checkedAt < CACHE_MS) {
		return { ...ompCheck, fromCache: true };
	}
	ompCheckInFlight ??= runOmpCheck()
		.then(status => {
			ompCheck = status;
			broadcast("updates:omp", status);
			return status;
		})
		.finally(() => {
			ompCheckInFlight = null;
		});
	return ompCheckInFlight;
}

let lastRun: OmpUpdateRun | null = null;
/** Set synchronously on the first request, so requests that arrive while omp is being located share one run. */
let ompRunStarting: Promise<OmpUpdateRun> | null = null;

interface OmpUpdateMeta {
	trigger?: "manual" | "app-update";
	verifiedCheck?: OmpUpdateStatus;
}

async function runAutoOmpUpdateAfterAppUpgrade(): Promise<void> {
	if ((lastRun && lastRun.finishedAt === null) || ompRunStarting) return;
	const check = await checkOmp(true);
	if (!check.updateAvailable || check.managedBy || check.requiresAppUpdate || check.error) return;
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
		if (check.requiresAppUpdate) {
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
	const args = ["update", ...(options.plugins ? ["--plugins"] : []), ...(options.force ? ["--force"] : [])];
	const [bin, env, feed] = await Promise.all([ompPath({ allowUnsupported: true }), userEnv(), devFeed().catch(() => null)]);
	const run: OmpUpdateRun = {
		runId: randomUUID(),
		args,
		startedAt: Date.now(),
		finishedAt: null,
		exitCode: null,
		output: "",
		versionAfter: null,
		trigger: meta.trigger ?? "manual",
		versionBefore: check?.currentVersion ?? installedOmpVersion,
		targetVersion: check?.updateAvailable ? check.latestVersion : null,
	};
	const [file, argv]: [string, string[]] = feed?.ompUpdateCommand ? ["/bin/sh", ["-c", feed.ompUpdateCommand]] : [bin, args];
	let child: ChildProcessByStdio<null, Readable, Readable>;
	try {
		child = spawn(file, argv, {
			env: { ...env, NO_COLOR: "1", FORCE_COLOR: "0" },
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
	} catch (error) {
		const startError = await ompStartError(error, bin);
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
	const onData = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
		const data = chunk.toString("utf8");
		if (run.output.length < MAX_RUN_OUTPUT) run.output += data;
		broadcast("updates:omp:output", { runId: run.runId, stream, data });
	};
	child.stdout.on("data", onData("stdout"));
	child.stderr.on("data", onData("stderr"));
	const finish = async (code: number, extra?: string) => {
		if (run.finishedAt !== null) return;
		if (extra) {
			run.output += extra;
			broadcast("updates:omp:output", { runId: run.runId, stream: "stderr", data: extra });
		}
		installedOmpStat = null;
		const status = await ompStatus(true);
		ompCheck = null;
		run.exitCode = code;
		run.installBusy = code !== 0 && /Another omp update is already running; try again once it finishes\./.test(run.output);
		run.versionAfter = feed?.ompVersionAfter ?? status.version;
		publishInstalledOmp(run.versionAfter);
		run.finishedAt = Date.now();
		broadcast("updates:omp:finished", { ...run });
		void checkOmp(true);
	};
	child.on("error", error => void finish(1, `${error.message}\n`));
	child.on("close", code => void finish(code ?? 1));
	return { ...run };
}

export function register(): void {
	registerInstallSwitch({ installInfo, caskApps, scoopGlobalPath, beginOperation: kind => installOperation.begin(kind), endOperation: kind => installOperation.end(kind) });
	handle("updates:app:operation", () => installOperation.current);
	handle("updates:app:beginBrew", async () => {
		installOperation.begin("update");
		try {
			const install = await installInfo();
			if (install.method !== "brew" || !install.command) throw new Error("This copy does not update through Homebrew.");
			return install.command;
		} catch (error) {
			installOperation.end("update");
			throw error;
		}
	});
	handle("updates:app:brewSettled", () => installOperation.end("update"));
	handle("updates:app:check", (force, includeSkipped) => checkApp(force === true, includeSkipped === true));
	handle("updates:app:install", () => installInfo());
	handle("updates:app:reinstallInfo", () => reinstallInfo());
	handle("updates:app:download", (version, downloadOnly) => startDownload(version, downloadOnly === true));
	handle("updates:app:resume", () => {
		if (installOperation.current) throw new Error("An installation is in progress. Wait for it to finish.");
		return resumeUpdates();
	});
	handle("updates:app:cancelDownload", () => downloadAbort?.abort());
	handle("updates:app:runInstaller", async () => {
		const kind = download?.version === app.getVersion() ? "reinstall" : "update";
		installOperation.begin(kind);
		try { await runInstaller(); } finally { installOperation.end(kind); }
	});
	handle("updates:app:installedVersion", async () => {
		const version = await installedVersion();
		return { version, newer: version !== null && compareSemver(version, app.getVersion()) > 0 };
	});
	handle("updates:app:quit", relaunch => {
		if (installOperation.current) throw new Error("An installation is in progress. Wait for it to finish.");
		return quitApp(relaunch);
	});
	handle("updates:app:outcome", () => consumeOutcome());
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

	// Scoop rewrites its Start Menu shortcut on every update, so a per-user Scoop install restores
	// the ID Windows needs for toasts at every launch.
	if (process.platform === "win32" && app.isPackaged) {
		void installInfo().then(({ method, scoopGlobal }) => {
			if (method === "scoop" && !scoopGlobal) tagScoopShortcut();
		});
	}

	// Every background check goes to GitHub and omp, starting shortly after launch: a result saved by an
	// earlier session never stands in for it. The checks broadcast their own results.
	const scheduledCheck = () => {
		const ompBusy = (lastRun !== null && lastRun.finishedAt === null) || ompRunStarting !== null;
		void Promise.all([checkApp(true), ompBusy ? Promise.resolve(ompCheck) : checkOmp(true)]);
	};
	setTimeout(
		() => {
			scheduledCheck();
			setInterval(scheduledCheck, CACHE_MS).unref();
		},
		devFeedFile ? 3000 : FIRST_CHECK_DELAY_MS,
	).unref();
}
