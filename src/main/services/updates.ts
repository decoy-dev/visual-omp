import { posix, win32 } from "node:path";
import { z } from "zod";
import type { CliResult, Platform } from "@shared/ipc";
import type { AppInstallMethod, AppReinstallInfo, AppReleaseNotes, AppUpdateStatus, OmpUpdateChannel, ReleaseAsset } from "@shared/contracts/updates";
import { compareSemver, parseSemver } from "@shared/semver";

const GitHubAsset = z.object({
	name: z.string(),
	browser_download_url: z.string(),
	size: z.number(),
	digest: z.string().nullable().optional(),
});

export const GitHubRelease = z.object({
	tag_name: z.string(),
	name: z.string().nullable().optional(),
	body: z.string().nullable().optional(),
	html_url: z.string(),
	draft: z.boolean(),
	prerelease: z.boolean(),
	published_at: z.string().nullable().optional(),
	assets: z.array(GitHubAsset).default([]),
});
export type GitHubRelease = z.infer<typeof GitHubRelease>;

export const GitHubReleaseList = z.array(GitHubRelease);

export const RELEASES_PAGE_SIZE = 30;

/**
 * GitHub orders releases by publication history, not semantic version. Read every page so a
 * recently published maintenance release cannot hide intermediate versions on a later page.
 */
export async function fetchReleaseHistory(
	fetchPage: (page: number) => Promise<GitHubRelease[]>,
): Promise<GitHubRelease[]> {
	const releases: GitHubRelease[] = [];
	for (let page = 1; ; page++) {
		const batch = await fetchPage(page);
		releases.push(...batch);
		if (batch.length < RELEASES_PAGE_SIZE) return releases;
	}
}

/**
 * The newest non-draft release with a semver tag. Prereleases count only when the running
 * version is itself a prerelease (testers stay on the prerelease track, everyone else does not).
 */
export function selectLatestRelease(releases: GitHubRelease[], currentVersion: string): GitHubRelease | null {
	const includePrereleases = (parseSemver(currentVersion)?.prerelease.length ?? 0) > 0;
	let best: GitHubRelease | null = null;
	for (const release of releases) {
		if (release.draft || (release.prerelease && !includePrereleases) || !parseSemver(release.tag_name)) continue;
		if (!best || compareSemver(release.tag_name, best.tag_name) > 0) best = release;
	}
	return best;
}

/** A rollback boundary remains active through that version, including when it is reinstalled. */
export function effectiveUpdateSkip(currentVersion: string, skippedThroughVersion: string | null): string | null {
	if (!skippedThroughVersion || !parseSemver(skippedThroughVersion)) return null;
	return compareSemver(currentVersion, skippedThroughVersion) > 0 ? null : skippedThroughVersion;
}

/** Eligibility is independent of release publication order and uses normal semver precedence. */
export function updateIsAvailable(latestVersion: string | null, currentVersion: string, skippedThroughVersion: string | null): boolean {
	const skip = effectiveUpdateSkip(currentVersion, skippedThroughVersion);
	return latestVersion !== null && compareSemver(latestVersion, currentVersion) > 0 && (!skip || compareSemver(latestVersion, skip) > 0);
}

/** Notes from published versions, using the update check's existing prerelease track. */
export function toReleaseNotes(releases: GitHubRelease[], currentVersion: string, trust?: InstallerTrust): AppReleaseNotes[] {
	const includePrereleases = (parseSemver(currentVersion)?.prerelease.length ?? 0) > 0;
	return releases
		.filter(release => !release.draft && (!release.prerelease || includePrereleases) && parseSemver(release.tag_name))
		.map(release => ({
			version: release.tag_name.replace(/^v/, ""),
			body: release.body ?? "",
			url: release.html_url,
			publishedAt: release.published_at ? Date.parse(release.published_at) : null,
			...(trust ? { tag: release.tag_name, platformAsset: installerAsset(toAssets(release), release.tag_name, trust) } : {}),
		}));
}

/** Reinstall is eligible only for the running version's own published, trusted installer. */
export function reinstallAvailability(
	releases: GitHubRelease[], currentVersion: string, trust: InstallerTrust, isPackaged: boolean, method: AppInstallMethod,
): AppReinstallInfo {
	const base = { version: currentVersion, available: false, command: null };
	if (!isPackaged) return { ...base, reason: "development" };
	if (method === "manual") return { ...base, reason: "unsupported" };
	const release = toReleaseNotes(releases, currentVersion, trust).find(candidate => candidate.version === currentVersion.replace(/^v/, ""));
	if (!release) return { ...base, reason: "missing-release" };
	if (!release.platformAsset) return { ...base, reason: "missing-installer" };
	return { ...base, available: true, reason: null };
}

export function toAssets(release: GitHubRelease): ReleaseAsset[] {
	return release.assets.map(asset => ({ name: asset.name, url: asset.browser_download_url, size: asset.size, ...(asset.digest !== undefined ? { digest: asset.digest } : {}) }));
}

/** Every GitHub release installer requires GitHub's published SHA-256 digest before bytes are fetched. */
export function hasInstallerSha256(digest: string | null | undefined): boolean {
	return typeof digest === "string" && /^sha256:[a-fA-F0-9]{64}$/.test(digest);
}

/** Development feeds (`allowMissing`) may omit digests; packaged release downloads fail closed. */
export function verifyInstallerDigest(actualSha256: string, expected: string | null | undefined, allowMissing = false): void {
	if (expected == null) {
		if (allowMissing) return;
		throw new Error("This release has no published SHA-256 checksum for its installer.");
	}
	if (!hasInstallerSha256(expected)) throw new Error("The release supplied an unsupported installer checksum.");
	if (actualSha256.toLowerCase() !== expected.slice("sha256:".length).toLowerCase()) {
		throw new Error("The installer checksum did not match the release. Download the installer again.");
	}
}

/** The GitHub repository that publishes visual-omp releases. */
export const REPO = "decoy-dev/visual-omp";

/**
 * The installer file electron-builder publishes for this platform/arch (`dmg`/`nsis` artifactName
 * in electron-builder.yml), or null where no installer is built.
 */
export function installerName(version: string, platform: Platform, arch: string): string | null {
	if (platform === "darwin" && (arch === "arm64" || arch === "x64")) return `visual-omp-${version}-mac-${arch}.dmg`;
	if (platform === "win32" && arch === "x64") return `visual-omp-${version}-win-${arch}.exe`;
	return null;
}

export interface InstallerTrust {
	platform: Platform;
	arch: string;
	/** Development feeds (`VOMP_UPDATE_FEED`, never packaged builds): any http(s) host is accepted. */
	anyHost: boolean;
}

function parseUrl(raw: string, base?: URL): URL | null {
	try {
		return new URL(raw, base);
	} catch {
		return null;
	}
}

/** `https://github.com/decoy-dev/visual-omp/releases/download/<tag>/<name>`, nothing else. */
function isReleaseDownload(raw: string, tag: string, name: string, anyHost: boolean): boolean {
	const url = parseUrl(raw);
	if (!url) return false;
	if (anyHost) return url.protocol === "https:" || url.protocol === "http:";
	if (url.protocol !== "https:" || url.hostname !== "github.com" || url.port || url.username || url.password || url.search) return false;
	try {
		return decodeURIComponent(url.pathname) === `/${REPO}/releases/download/${tag}/${name}`;
	} catch {
		return false;
	}
}

/**
 * The installer for this computer from release `tag`: only the expected artifact name, and only
 * when its URL is that release's own GitHub download link. Anything else yields null, so the app
 * falls back to the release page.
 */
export function installerAsset(assets: ReleaseAsset[], tag: string, trust: InstallerTrust): ReleaseAsset | null {
	const name = installerName(tag.replace(/^v/, ""), trust.platform, trust.arch);
	const asset = name ? assets.find(candidate => candidate.name === name) : undefined;
	return asset && name && isReleaseDownload(asset.url, tag, name, trust.anyHost) ? asset : null;
}

/** Hosts github.com redirects release downloads to. */
const ASSET_HOSTS: readonly string[] = ["objects.githubusercontent.com", "release-assets.githubusercontent.com"];
const MAX_REDIRECTS = 5;

/** Where a download redirect leads, or an error when it leaves GitHub's release download servers. */
export function redirectTarget(from: URL, location: string | null, anyHost: boolean): URL {
	const next = location ? parseUrl(location, from) : null;
	if (!next) throw new Error("The download server sent a redirect without a valid location.");
	const allowed = anyHost
		? next.protocol === "https:" || next.protocol === "http:"
		: next.protocol === "https:" && ASSET_HOSTS.includes(next.hostname) && !next.username && !next.password;
	if (!allowed) throw new Error(`The download was redirected to ${next.host}, which is not GitHub's release download server.`);
	return next;
}

/** Fetches an installer, following only the redirects {@link redirectTarget} allows. */
export async function fetchInstaller(
	url: URL,
	init: { signal: AbortSignal; headers: Record<string, string>; anyHost: boolean },
	fetchImpl: typeof fetch = fetch,
): Promise<Response> {
	let current = url;
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const response = await fetchImpl(current, { signal: init.signal, headers: init.headers, redirect: "manual" });
		if (response.status < 300 || response.status >= 400) return response;
		await response.body?.cancel();
		current = redirectTarget(current, response.headers.get("location"), init.anyHost);
	}
	throw new Error("The download redirected too many times.");
}

const ReleaseAssetSchema = z.object({ name: z.string(), url: z.string(), size: z.number(), digest: z.string().nullable().optional() });
export const AppUpdateStatusSchema = z.object({
	currentVersion: z.string(),
	latestVersion: z.string().nullable(),
	updateAvailable: z.boolean(),
	tag: z.string().nullable(),
	releaseName: z.string().nullable(),
	notes: z.string().nullable(),
	releases: z.array(z.object({
		version: z.string(),
		body: z.string(),
		url: z.string().nullable(),
		publishedAt: z.number().nullable(),
		tag: z.string().optional(),
		platformAsset: ReleaseAssetSchema.nullable().optional(),
	})).default([]),
	skippedThroughVersion: z.string().nullable().optional(),
	releaseUrl: z.string().nullable(),
	publishedAt: z.number().nullable(),
	assets: z.array(ReleaseAssetSchema),
	platformAsset: ReleaseAssetSchema.nullable(),
	summary: z.string().nullable(),
	checkedAt: z.number(),
	fromCache: z.boolean(),
	error: z.string().nullable(),
}) satisfies z.ZodType<AppUpdateStatus>;

function isReleasePageUrl(raw: string, anyHost: boolean): boolean {
	const page = parseUrl(raw);
	if (!page) return false;
	if (anyHost) return page.protocol === "https:" || page.protocol === "http:";
	return page.protocol === "https:"
		&& page.hostname === "github.com"
		&& !page.port
		&& !page.username
		&& !page.password
		&& page.pathname.startsWith(`/${REPO}/releases/`);
}

function sameReleaseAsset(a: ReleaseAsset | null | undefined, b: ReleaseAsset | null | undefined): boolean {
	return a?.url === b?.url && a?.name === b?.name && a?.size === b?.size && a?.digest === b?.digest;
}

/**
 * update-check.json as an earlier check wrote it, or null when it is unreadable, belongs to another
 * app version, or does not match what the release metadata vouches for (installer, versions,
 * release page). The file is plain JSON in the profile, so nothing in it is trusted as written.
 */
export function trustedCachedStatus(raw: unknown, currentVersion: string, trust: InstallerTrust, skippedThroughVersion: string | null = null): AppUpdateStatus | null {
	const parsed = AppUpdateStatusSchema.safeParse(raw);
	if (!parsed.success) return null;
	const status = parsed.data;
	if (status.currentVersion !== currentVersion) return null;
	const latest = status.tag ? status.tag.replace(/^v/, "") : null;
	if (status.latestVersion !== latest) return null;
	if (status.updateAvailable !== updateIsAvailable(latest, currentVersion, skippedThroughVersion)) return null;
	const expected = status.tag ? installerAsset(status.assets, status.tag, trust) : null;
	if (!sameReleaseAsset(expected, status.platformAsset)) return null;
	if (status.releaseUrl && !isReleasePageUrl(status.releaseUrl, trust.anyHost)) {
		return null;
	}
	for (const entry of status.releases) {
		if (entry.url && !isReleasePageUrl(entry.url, trust.anyHost)) return null;
		if (entry.platformAsset) {
			if (!entry.tag || entry.tag.replace(/^v/, "") !== entry.version.replace(/^v/, "")) return null;
			const expectedEntryAsset = installerAsset([entry.platformAsset], entry.tag, trust);
			if (!sameReleaseAsset(expectedEntryAsset, entry.platformAsset)) return null;
		}
	}
	return status;
}

/** Cask token the release workflow publishes (`decoy-dev/tap/visual-omp`). */
export const CASK = "visual-omp";

/** The `.app` bundle that contains `exePath` (`…/visual-omp.app/Contents/MacOS/visual-omp`), or null. */
export function appBundlePath(exePath: string): string | null {
	const match = /^(.*?\.app)\/Contents\/MacOS\/[^/]+$/.exec(exePath);
	return match?.[1] ?? null;
}

/**
 * Where brew may be: every PATH entry, then the default prefixes (Apple Silicon, Intel, `~/homebrew`).
 * Homebrew only exists on macOS, so PATH is split on the POSIX delimiter on every platform.
 */
export function brewCandidates(pathValue: string, home: string): string[] {
	const dirs = [...pathValue.split(posix.delimiter), "/opt/homebrew/bin", "/usr/local/bin", posix.join(home, "homebrew", "bin")];
	return [...new Set(dirs.filter(dir => dir.startsWith("/")).map(dir => posix.join(dir, "brew")))];
}

/** `<prefix>/Caskroom/visual-omp` for a brew binary at `<prefix>/bin/brew` (symlinks not resolved on purpose). */
export function caskroomPath(brewPath: string): string {
	return posix.join(posix.dirname(posix.dirname(brewPath)), "Caskroom", CASK);
}

export interface InstallProbe {
	platform: Platform;
	isPackaged: boolean;
	/** The running `.app` bundle with symlinks resolved; null when the executable is not inside one. */
	bundle: string | null;
	/**
	 * Where installed casks put visual-omp: the resolved targets of the `.app` links brew keeps in
	 * `<prefix>/Caskroom/visual-omp/<version>/` for every brew on this machine.
	 */
	caskApps: readonly string[];
	/**
	 * Windows: the executable is in a {@link scoopLayout} folder with Scoop's record of the install
	 * beside it (`scoop-install.json`, or `install.json` from Scoop before 0.6).
	 */
	scoop: boolean;
}

/**
 * How this copy was installed, which decides how it updates:
 * - `brew`: a packaged macOS app whose bundle is the one a visual-omp cask installed (`brew upgrade --cask`).
 * - `dmg`: any other packaged macOS app, including a second copy beside a cask install.
 * - `scoop`: a packaged Windows app that Scoop installed (`scoop update visual-omp` after quitting).
 * - `nsis`: any other packaged Windows app (download and run the installer silently).
 * - `manual`: development builds and other platforms (open the release page).
 */
export function detectInstallMethod(probe: InstallProbe): AppInstallMethod {
	if (!probe.isPackaged) return "manual";
	if (probe.platform === "win32") return probe.scoop ? "scoop" : "nsis";
	if (probe.platform !== "darwin" || !probe.bundle) return "manual";
	return probe.caskApps.includes(probe.bundle) ? "brew" : "dmg";
}

/** Scoop app name; the release workflow publishes its manifest as `bucket/visual-omp.json`. */
export const SCOOP_APP = "visual-omp";

export interface ScoopLayout {
	/** Scoop's root folder: `~\scoop`, the folder `$env:SCOOP` names, or the global root. */
	root: string;
	/** `<root>\apps\visual-omp`, which holds every installed version and the `current` link to the newest. */
	appDir: string;
}

/**
 * The Scoop folders around `exePath` when it is `<root>\apps\visual-omp\<version or current>\<exe>`,
 * else null. A custom installer folder can have the same shape, so the caller also checks for
 * Scoop's record of the install beside the executable.
 */
export function scoopLayout(exePath: string): ScoopLayout | null {
	const appDir = win32.dirname(win32.dirname(exePath));
	const apps = win32.dirname(appDir);
	if (win32.basename(appDir).toLowerCase() !== SCOOP_APP || win32.basename(apps).toLowerCase() !== "apps") return null;
	return { root: win32.dirname(apps), appDir };
}

/** Only retained version directories authorize Scoop's reset command. */
export function scoopRetainedVersions(entries: readonly { name: string; isDirectory(): boolean }[]): string[] {
	return entries
		.filter(entry => entry.isDirectory() && parseSemver(entry.name) !== null)
		.map(entry => entry.name)
		.sort((a, b) => compareSemver(b, a));
}

/**
 * Whether `root` is a Scoop global root, the one `scoop install --global` uses: `$env:SCOOP_GLOBAL`,
 * the `global_path` setting in Scoop's config.json (`configured`), or `%ProgramData%\scoop`. Scoop
 * uses the first of those that is set; any of them counts here, because treating a global install
 * as a per-user one would start an update that cannot work without administrator rights.
 */
export function isScoopGlobal(root: string, env: Readonly<Record<string, string | undefined>>, configured: string | undefined): boolean {
	const key = (path: string) => win32.normalize(path).replace(/\\+$/, "").toLowerCase();
	const roots = [env.SCOOP_GLOBAL, configured, win32.join(env.ProgramData || "C:\\ProgramData", "scoop")];
	return roots.some(global => global && key(global) === key(root));
}

/** A single-quoted PowerShell string literal, in which only `'` needs escaping (by doubling it). */
function psString(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

/**
 * PowerShell that updates a per-user Scoop install after visual-omp quits. Scoop skips an app while
 * any process runs from its folder, so the script first waits up to a minute for every process
 * from `appDir` to exit. `scoop update` refreshes Scoop and its buckets first, because
 * `scoop update visual-omp` refreshes them only when the last refresh is hours old. visual-omp
 * then starts from `current` either way. The update counts when the installed version is newer
 * than `from` (the version that quit), the same test the app applies on its next launch, and the
 * window stays open when it does not count or visual-omp could not start, so the person can read
 * what went wrong.
 */
export function scoopUpdateScript(layout: ScoopLayout, from: string): string {
	return [
		"$Host.UI.RawUI.WindowTitle = 'Updating visual-omp'",
		`$appDir = ${psString(layout.appDir)}`,
		`$from = ${psString(from)}`,
		`$env:Path = ${psString(`${win32.join(layout.root, "shims")};`)} + $env:Path`,
		"$deadline = (Get-Date).AddMinutes(1)",
		"Write-Host 'Waiting for visual-omp to close...'",
		'while ((Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith("$appDir\\", [StringComparison]::OrdinalIgnoreCase) }) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }',
		"scoop update",
		`scoop update ${SCOOP_APP}`,
		"$current = Join-Path $appDir 'current'",
		// Scoop 0.6 renamed manifest.json to scoop-manifest.json.
		"$manifest = @('scoop-manifest.json', 'manifest.json') | ForEach-Object { Join-Path $current $_ } | Where-Object { Test-Path $_ } | Select-Object -First 1",
		"$installed = if ($manifest) { (Get-Content -Raw $manifest | ConvertFrom-Json).version }",
		// The bucket holds stable releases: X.Y.Z, possibly with +build metadata, which semver ignores and [version]
		// can't parse, so it is dropped first. Anything [version] still can't read counts as not updated.
		"$core = { param($v) if ($v) { [version]($v -replace '\\+.*$', '') } }",
		"$updated = try { (& $core $installed) -gt (& $core $from) } catch { $false }",
		"$started = try { Start-Process -FilePath (Join-Path $current 'visual-omp.exe') -ErrorAction Stop; $true } catch { Write-Host $_; $false }",
		"Write-Host ''",
		"if (-not $updated) { Write-Host \"visual-omp is still version $from. The output above shows what Scoop reported.\" } else { Write-Host \"visual-omp $installed is installed.\" }",
		"if (-not $started) { Write-Host 'visual-omp could not start. Open it from the Start menu.' }",
		"if (-not $updated -or -not $started) { Read-Host 'Press Enter to close this window' }",
	].join("\n");
}

/**
 * Refresh taps first: `brew upgrade` only auto-updates when its last update is older than
 * HOMEBREW_AUTO_UPDATE_SECS, so a release published an hour ago can be invisible to it.
 * The upgrade still runs if `brew update` fails.
 *
 * HOMEBREW_NO_ASK: since Homebrew 6.0, `brew upgrade` in a terminal asks "Do you want to proceed
 * with the upgrade? [y/n]" when its plan names a package the command did not. The plan names the
 * cask by its full tap name (`decoy-dev/tap/visual-omp`), so it always asked, and the user had to
 * type into the terminal. The update button is the consent.
 */
export function brewUpgradeCommand(brewPath: string): string {
	const brew = `'${brewPath.replaceAll("'", `'\\''`)}'`;
	return `${brew} update; HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_ASK=1 ${brew} upgrade --cask ${CASK}`;
}

/** `CFBundleShortVersionString` from an Info.plist in XML form (what electron-builder writes). */
export function plistVersion(xml: string): string | null {
	return /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(xml)?.[1]?.trim() ?? null;
}

const SUMMARY_MAX = 140;

/**
 * One line for the update toast: the first sentence of the notes' first prose paragraph (the
 * CHANGELOG section opens with one), else the first bullet. Markdown links, emphasis and code
 * marks are stripped; long lines are cut at a word boundary.
 */
export function releaseSummary(notes: string | null): string | null {
	if (!notes) return null;
	const lines = notes.split(/\r?\n/).map(line => line.trim());
	const isBullet = (line: string) => /^([-*+]|\d+\.)\s+/.test(line);
	const prose = lines.find(line => line && !line.startsWith("#") && !isBullet(line) && !line.startsWith(">") && !line.startsWith("|"));
	const raw = prose ?? lines.find(isBullet)?.replace(/^([-*+]|\d+\.)\s+/, "");
	if (!raw) return null;
	const plain = raw
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/(\*\*|\*|`)(.+?)\1/g, "$2")
		.replace(/\s+/g, " ")
		.trim();
	const sentence = /^.+?[.!?](?=\s|$)/.exec(plain)?.[0] ?? plain;
	if (sentence.length <= SUMMARY_MAX) return sentence;
	const cut = sentence.slice(0, SUMMARY_MAX - 1);
	return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), SUMMARY_MAX / 2)).replace(/[,;:]$/, "")}…`;
}

export interface OmpUpdateCheck {
	currentVersion: string | null;
	latestVersion: string | null;
	updateAvailable: boolean;
	channel: OmpUpdateChannel;
	packageMovedTo: string | null;
	managedBy: string | null;
	error: string | null;
}

/**
 * Parse `omp update --check` text output (omp has no JSON mode for it):
 * `Current version: X`, optional `Current channel: canary`, then `New version available: Y`,
 * `Already up to date`, an app-managed install notice, or `Failed to check for updates: …` on stderr with exit 1.
 */
export function parseOmpUpdateCheck(result: CliResult): OmpUpdateCheck {
	const text = `${result.stdout}\n${result.stderr}`;
	const currentVersion = /Current version:\s*(\S+)/.exec(text)?.[1] ?? null;
	const latestVersion = /New version available:\s*(\S+)/.exec(text)?.[1] ?? null;
	const channel: OmpUpdateChannel = /Current channel:\s*canary/.test(text) ? "canary" : "stable";
	const packageMovedTo = /The npm package moved to (\S+?);/.exec(text)?.[1] ?? null;
	const managedBy = / is installed and kept up to date by ([^\r\n;]+); update it from \1\./.exec(text)?.[1]?.trim() ?? null;
	let error: string | null = null;
	if (result.code !== 0) {
		error =
			/Failed to check for updates:\s*(.+)/.exec(text)?.[1]?.trim() ||
			result.stderr.trim() ||
			`omp update --check exited with ${result.code}`;
	} else if (!managedBy && !latestVersion && !/Already up to date/.test(text)) {
		error = `Unrecognized omp update output: ${text.trim().slice(0, 200)}`;
	}
	return {
		currentVersion,
		latestVersion: error || managedBy ? null : latestVersion,
		updateAvailable: !error && !managedBy && latestVersion !== null,
		channel,
		packageMovedTo,
		managedBy,
		error,
	};
}

/** True when `target` resolves strictly inside `root` (accepting `..*` filenames while rejecting escapes and cross-drive paths). */
export function isPathWithin(target: string, root: string, platform: NodeJS.Platform = process.platform): boolean {
	if (!target || !root || target.includes("\0") || root.includes("\0")) return false;
	const path = platform === "win32" ? win32 : posix;
	const normalize = (value: string): string => {
		const resolved = path.resolve(value);
		return platform === "win32" ? resolved.toLowerCase() : resolved;
	};
	const rel = path.relative(normalize(root), normalize(target));
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Arguments passed to the NSIS installer when updating, rolling back, or reinstalling silently.
 * `/S` skips the wizard, `--updated` signals an app-initiated update, `--force-run` relaunches
 * the app even on silent runs, and `/currentuser` keeps legacy assisted installers per-user.
 */
export function nsisSilentUpdateArgs(): string[] {
	return ["--updated", "/S", "--force-run", "/currentuser"];
}

/**
 * Electron-builder's UUIDv5 for `appId: ltd.decoy.visualomp` using its NSIS namespace
 * (`50e065bc-3134-11e6-9bab-38c9862bdaf3`). Older per-machine installs write `InstallLocation`
 * under `HKLM\Software\${guid}` and `UninstallString` / `QuietUninstallString` under Uninstall.
 */
export const WINDOWS_NSIS_APP_GUID = "724e21e5-1691-5d43-9f66-e72e6cb9e648";

const hasInvalidWindowsPathChars = (value: string): boolean => {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || '<>"|?*'.includes(value.charAt(i))) return true;
	}
	return false;
};

function extractMachineInstallDir(line: string): string | null {
	const rawLocation = /^\s*InstallLocation\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i.exec(line)?.[1];
	if (rawLocation !== undefined) {
		let candidate = rawLocation.trim();
		if (candidate.startsWith('"')) {
			// Legacy registry entries sometimes preserve a trailing backslash outside quotes (`"C:\...\app"\`).
			const trimmedSlashes = candidate.replace(/[\\/]+$/, "");
			if (!trimmedSlashes.endsWith('"') || trimmedSlashes.length < 2) return null;
			candidate = trimmedSlashes.slice(1, -1).trim();
		}
		return candidate || null;
	}
	const rawCmd = /^\s*(?:Quiet)?UninstallString\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i.exec(line)?.[1];
	if (!rawCmd) return null;
	const cmd = rawCmd.trim();
	const rawExe = (
		cmd.startsWith('"')
			? /^"([A-Za-z]:[^"]+?\.exe)"(?:\s|$)/i.exec(cmd)
			: /^([A-Za-z]:[\\/].+?\.exe)(?:\s|$)/i.exec(cmd)
	)?.[1];
	if (!rawExe) return null;
	const exePath = rawExe.trim();
	if (hasInvalidWindowsPathChars(exePath) || exePath.slice(2).includes(":")) return null;
	return win32.dirname(win32.normalize(exePath));
}

/**
 * Parse `InstallLocation`, `UninstallString`, and `QuietUninstallString` values returned by
 * `reg.exe query` under `HKLM\Software\...`, deduplicating case-insensitively and excluding the
 * directory of `currentExePath`.
 */
export function parseWindowsMachineInstallDirs(stdout: string, currentExePath: string): string[] {
	const currentDir = currentExePath
		? win32.dirname(win32.normalize(currentExePath)).replace(/[\\/]+$/, "").toLowerCase()
		: "";
	const seen = new Set<string>();
	const dirs: string[] = [];
	for (const line of stdout.split(/\r?\n/)) {
		const candidate = extractMachineInstallDir(line);
		if (!candidate || hasInvalidWindowsPathChars(candidate)) continue;
		if (!/^[A-Za-z]:[\\/]/.test(candidate) || candidate.slice(2).includes(":")) continue;
		const normalized = win32.normalize(candidate).replace(/[\\/]+$/, "");
		if (!/^[A-Za-z]:\\[^\\]/.test(normalized)) continue;
		const key = normalized.toLowerCase();
		if (key === currentDir || seen.has(key)) continue;
		seen.add(key);
		dirs.push(normalized);
	}
	return dirs;
}
