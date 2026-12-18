/**
 * App update release checks, ETag caching, skip-through preferences, and install-method detection.
 */
import { execFile } from "node:child_process";
import { readdir, readFile, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { app } from "electron";
import type { Platform } from "@shared/ipc";
import { compareSemver, parseSemver } from "@shared/semver";
import type { AppInstallInfo, AppReinstallInfo, AppUpdateStatus } from "@shared/contracts/updates";
import { userEnv } from "../../env";
import { writeText } from "../../files";
import { broadcast } from "../../ipc";
import { flushPrefs, getPrefs, setPrefs } from "../../prefs";
import { recordUpdateCheck } from "../../services/update-count";
import {
	type GitHubRelease,
	GitHubReleaseList,
	REPO,
	RELEASES_PAGE_SIZE,
	appBundlePath,
	brewCandidates,
	brewUpgradeCommand,
	caskroomPath,
	detectInstallMethod,
	effectiveUpdateSkip,
	fetchReleaseHistory,
	installerAsset,
	isScoopGlobal,
	WINDOWS_NSIS_APP_GUID,
	parseWindowsMachineInstallDirs,
	plistVersion,
	releaseSummary,
	reinstallAvailability,
	scoopLayout,
	scoopRetainedVersions,
	selectLatestRelease,
	toAssets,
	toReleaseNotes,
	trustedCachedStatus,
	updateIsAvailable,
} from "../../services/updates";
import { CACHE_MS, cacheFile, devFeed, devFeedFile, etagFile, exists, FETCH_TIMEOUT_MS, SIMULATED_BREW_COMMAND, trust } from "./shared";

let appStatus: AppUpdateStatus | null = null;
let appCheckInFlight: Promise<AppUpdateStatus> | null = null;
let appReleasesEtag: string | null = null;
let installCache: Promise<AppInstallInfo> | null = null;

export function getCachedAppStatus(): AppUpdateStatus | null {
	return appStatus;
}

export function refreshCachedAppStatusSkip(): void {
	if (!appStatus) return;
	appStatus = applyUpdateSkip(appStatus);
	broadcast("updates:app", appStatus);
}

/** Older preferences may omit this key or contain a value written by a future app version. */
export function updateSkip(): string | null {
	const stored = getPrefs().appUpdateSkipThrough;
	const skip = effectiveUpdateSkip(app.getVersion(), typeof stored === "string" ? stored : null);
	if (skip !== stored) setPrefs({ appUpdateSkipThrough: skip });
	return skip;
}

export function applyUpdateSkip(status: AppUpdateStatus, includeSkipped = false): AppUpdateStatus {
	const skippedThroughVersion = updateSkip();
	return {
		...status,
		skippedThroughVersion,
		updateAvailable: updateIsAvailable(status.latestVersion, status.currentVersion, includeSkipped ? null : skippedThroughVersion),
	};
}

export async function resumeUpdates(): Promise<void> {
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

export async function fetchReleases(currentVersion: string): Promise<GitHubRelease[]> {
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

export async function checkApp(force: boolean, includeSkipped = false): Promise<AppUpdateStatus> {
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

/** Resolved targets of the `.app` links brew keeps in each installed version of the cask. */
export async function caskApps(brew: string): Promise<string[]> {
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

const MACHINE_INSTALL_KEYS = [
	`HKLM\\Software\\${WINDOWS_NSIS_APP_GUID}`,
	`HKLM\\Software\\WOW6432Node\\${WINDOWS_NSIS_APP_GUID}`,
	`HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${WINDOWS_NSIS_APP_GUID}`,
	`HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${WINDOWS_NSIS_APP_GUID}`,
] as const;

function queryRegistryKey(key: string): Promise<string> {
	const regExe = win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
	return new Promise(resolve => {
		execFile(
			regExe,
			["query", key],
			{ timeout: 3000, windowsHide: true, maxBuffer: 1024 * 1024 },
			(error, stdout) => resolve(error ? "" : stdout),
		);
	});
}

async function findLegacyMachineInstallDir(currentExePath: string): Promise<string | null> {
	const outputs = await Promise.all(MACHINE_INSTALL_KEYS.map(queryRegistryKey));
	const dirs = parseWindowsMachineInstallDirs(outputs.join("\n"), currentExePath);
	for (const dir of dirs) {
		if ((await exists(win32.join(dir, "visual-omp.exe"))) || (await exists(win32.join(dir, "Uninstall visual-omp.exe")))) {
			return dir;
		}
	}
	return null;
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
	const layout = platform === "win32" ? scoopLayout(process.execPath) : null;
	const versionDir = layout ? win32.dirname(process.execPath) : dirname(process.execPath);
	const scoop = layout !== null && ((await exists(win32.join(versionDir, "scoop-install.json"))) || (await exists(win32.join(versionDir, "install.json"))));
	const method =
		feed?.method ??
		detectInstallMethod({ platform, isPackaged: app.isPackaged, bundle, caskApps: brew && bundle ? [bundle] : [], scoop });
	let command: string | null = null;
	if (method === "brew") command = feed ? (feed.brewCommand ?? SIMULATED_BREW_COMMAND) : brewUpgradeCommand(brew ?? "brew");
	const scoopGlobal = feed?.scoopGlobal ?? (scoop && layout !== null && isScoopGlobal(layout.root, process.env, await scoopGlobalPath()));
	const retained = method === "scoop"
		? feed?.scoopRetainedVersions ?? (scoop && layout ? scoopRetainedVersions(await readdir(layout.appDir, { withFileTypes: true }).catch(() => [])) : [])
		: undefined;
	const legacyMachineInstallDir =
		method === "nsis"
			? feed?.legacyMachineInstallDir !== undefined
				? feed.legacyMachineInstallDir
				: platform === "win32" && app.isPackaged
					? await findLegacyMachineInstallDir(process.execPath)
					: null
			: undefined;
	return {
		method,
		appPath,
		command,
		scoopGlobal,
		...(retained ? { scoopRetainedVersions: retained } : {}),
		...(legacyMachineInstallDir ? { legacyMachineInstallDir } : {}),
	};
}

/** The `global_path` setting in Scoop's config.json, where Scoop itself reads it; undefined when unset or unreadable. */
export async function scoopGlobalPath(): Promise<string | undefined> {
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
export function installInfo(): Promise<AppInstallInfo> {
	if (devFeedFile) return detectInstall();
	installCache ??= detectInstall();
	return installCache;
}

/** Reinstall availability never changes update eligibility or the rollback boundary. */
export async function reinstallInfo(): Promise<AppReinstallInfo> {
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
export async function installedVersion(): Promise<string | null> {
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

export async function readCachedAppVersion(): Promise<string | null> {
	try {
		const parsed: unknown = JSON.parse(await readFile(cacheFile, "utf8"));
		if (typeof parsed !== "object" || parsed === null) return null;
		const version = (parsed as { currentVersion?: unknown }).currentVersion;
		return typeof version === "string" && parseSemver(version) ? version : null;
	} catch {
		return null;
	}
}
