import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { compareSemver } from "@shared/semver";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import type { AppInstallMethod, ReleaseAsset } from "@shared/contracts/updates";
import {
	type GitHubRelease,
	type InstallerTrust,
	WINDOWS_NSIS_APP_GUID,
	appBundlePath,
	brewCandidates,
	caskroomPath,
	detectInstallMethod,
	effectiveUpdateSkip,
	fetchInstaller,
	hasInstallerSha256,
	installerAsset,
	isPathWithin,
	isScoopGlobal,
	nsisSilentUpdateArgs,
	parseOmpUpdateCheck,
	parseWindowsMachineInstallDirs,
	plistVersion,
	redirectTarget,
	reinstallAvailability,
	releaseSummary,
	scoopLayout,
	scoopRetainedVersions,
	selectLatestRelease,
	toReleaseNotes,
	trustedCachedStatus,
	updateIsAvailable,
} from "./updates";

describe("compareSemver", () => {
	it("orders by numeric components, not lexically", () => {
		expect(compareSemver("0.10.0", "0.9.9")).toBeGreaterThan(0);
		expect(compareSemver("v1.2.3", "1.2.3")).toBe(0);
		expect(compareSemver("1.2.3+build.5", "1.2.3")).toBe(0);
	});

	it("sorts prereleases before their release and by identifier rules", () => {
		const ordered = [
			"1.0.0-alpha",
			"1.0.0-alpha.1",
			"1.0.0-alpha.beta",
			"1.0.0-beta",
			"1.0.0-beta.2",
			"1.0.0-beta.10",
			"1.0.0-beta.11",
			"1.0.0-rc.1",
			"1.0.0",
			"19.4.0-rc.1",
			"19.4.0",
		];
		for (let i = 1; i < ordered.length; i++) {
			expect(compareSemver(ordered[i]!, ordered[i - 1]!)).toBeGreaterThan(0);
			expect(compareSemver(ordered[i - 1]!, ordered[i]!)).toBeLessThan(0);
		}
	});

	it("ranks unparseable versions lowest", () => {
		expect(compareSemver("nightly", "0.0.1")).toBeLessThan(0);
	});
});

function release(tag: string, extra: Partial<GitHubRelease> = {}): GitHubRelease {
	return { tag_name: tag, html_url: `https://example.test/${tag}`, draft: false, prerelease: false, assets: [], ...extra };
}

describe("selectLatestRelease", () => {
	const releases = [
		release("v0.3.0", { draft: true }),
		release("v0.2.1-beta.1", { prerelease: true }),
		release("v0.10.0"),
		release("v0.9.0"),
		release("latest-build"),
	];

	it("picks the highest non-draft stable release regardless of list order", () => {
		expect(selectLatestRelease(releases, "0.1.0")?.tag_name).toBe("v0.10.0");
	});

	it("offers prereleases only to prerelease users", () => {
		const list = [release("v0.2.0"), release("v0.3.0-beta.1", { prerelease: true })];
		expect(selectLatestRelease(list, "0.2.0")?.tag_name).toBe("v0.2.0");
		expect(selectLatestRelease(list, "0.3.0-beta.0")?.tag_name).toBe("v0.3.0-beta.1");
	});

	it("returns null when nothing is published", () => {
		expect(selectLatestRelease([], "0.1.0")).toBeNull();
	});
});

describe("rollback update skipping", () => {
	it.each([
		{ latest: null, current: "0.7.0", skipped: null, available: false },
		{ latest: "0.7.0", current: "0.7.0", skipped: null, available: false },
		{ latest: "0.6.9", current: "0.7.0", skipped: null, available: false },
		{ latest: "0.7.1", current: "0.7.0", skipped: null, available: true },
		{ latest: "0.7.1", current: "0.7.0", skipped: "0.7.1", available: false },
		{ latest: "0.7.1", current: "0.7.0", skipped: "0.8.0", available: false },
		{ latest: "0.7.2", current: "0.7.0", skipped: "0.7.1", available: true },
		{ latest: "0.10.0", current: "0.7.0", skipped: "0.9.9", available: true },
		{ latest: "v0.7.1+build.2", current: "0.7.0", skipped: "0.7.1", available: false },
		{ latest: "0.8.0-beta.2", current: "0.8.0-beta.1", skipped: "0.8.0-beta.2", available: false },
		{ latest: "0.8.0-beta.11", current: "0.8.0-beta.1", skipped: "0.8.0-beta.2", available: true },
		{ latest: "0.8.0-rc.1", current: "0.8.0-beta.1", skipped: "0.8.0", available: false },
		{ latest: "0.8.0", current: "0.8.0-beta.1", skipped: "0.8.0-rc.1", available: true },
	])("returns $available for $latest from $current with skip $skipped", ({ latest, current, skipped, available }) => {
		expect(updateIsAvailable(latest, current, skipped)).toBe(available);
	});

	it.each([
		{ current: "0.7.0", skipped: null, effective: null },
		{ current: "0.7.0", skipped: "0.7.1", effective: "0.7.1" },
		{ current: "0.7.1", skipped: "0.7.1", effective: "0.7.1" },
		{ current: "v0.7.1+build.2", skipped: "0.7.1", effective: "0.7.1" },
		{ current: "0.7.2", skipped: "0.7.1", effective: null },
		{ current: "0.10.0", skipped: "0.9.9", effective: null },
		{ current: "0.8.0-beta.2", skipped: "0.8.0", effective: "0.8.0" },
		{ current: "0.8.0-beta.11", skipped: "0.8.0-beta.2", effective: null },
		{ current: "0.8.0", skipped: "0.8.0-rc.1", effective: null },
	])("retains skip $skipped until $current is strictly newer", ({ current, skipped, effective }) => {
		expect(effectiveUpdateSkip(current, skipped)).toBe(effective);
	});
});

describe("parseOmpUpdateCheck", () => {
	it("reads an up-to-date check (real omp 18.4.4 output)", () => {
		const parsed = parseOmpUpdateCheck({ code: 0, stdout: "Current version: 18.4.4\n✔ Already up to date\n", stderr: "" });
		expect(parsed).toEqual({
			currentVersion: "18.4.4",
			latestVersion: null,
			updateAvailable: false,
			channel: "stable",
			packageMovedTo: null,
			managedBy: null,
			error: null,
		});
	});

	it("reads an available update on the canary channel with a package rename", () => {
		const stdout = [
			"Current version: 18.4.4",
			"Current channel: canary",
			"New version available: 18.5.0-canary.3",
			"The npm package moved to @oh-my-pi/omp; updating migrates this install.",
		].join("\n");
		const parsed = parseOmpUpdateCheck({ code: 0, stdout, stderr: "" });
		expect(parsed.updateAvailable).toBe(true);
		expect(parsed.latestVersion).toBe("18.5.0-canary.3");
		expect(parsed.channel).toBe("canary");
		expect(parsed.packageMovedTo).toBe("@oh-my-pi/omp");
	});

	it("recognizes omp managed by another app without offering an update", () => {
		const parsed = parseOmpUpdateCheck({
			code: 0,
			stdout: "/Applications/Tern.app/Contents/Resources/omp is installed and kept up to date by Tern; update it from Tern.\n",
			stderr: "",
		});
		expect(parsed).toEqual({
			currentVersion: null,
			latestVersion: null,
			updateAvailable: false,
			channel: "stable",
			packageMovedTo: null,
			managedBy: "Tern",
			error: null,
		});
	});

	it("retains spaces in the managing application's name", () => {
		const parsed = parseOmpUpdateCheck({
			code: 0,
			stdout: "C:\\Apps\\Agent Studio\\omp.exe is installed and kept up to date by Agent Studio; update it from Agent Studio.\n",
			stderr: "",
		});
		expect(parsed.managedBy).toBe("Agent Studio");
		expect(parsed.error).toBeNull();
		expect(parsed.updateAvailable).toBe(false);
	});

	it("surfaces the failure reason", () => {
		const parsed = parseOmpUpdateCheck({
			code: 1,
			stdout: "Current version: 18.4.4\n",
			stderr: "Failed to check for updates: Error: GitHub rate limit exceeded\n",
		});
		expect(parsed.updateAvailable).toBe(false);
		expect(parsed.error).toBe("Error: GitHub rate limit exceeded");
		expect(parsed.currentVersion).toBe("18.4.4");
	});
});

const GITHUB = "https://github.com/decoy-dev/visual-omp/releases/download/v0.2.0";
const releaseAssets = [
	"visual-omp-0.2.0-mac-arm64.dmg",
	"visual-omp-0.2.0-mac-arm64.dmg.blockmap",
	"visual-omp-0.2.0-mac-x64.dmg",
	"visual-omp-0.2.0-win-x64.exe",
	"visual-omp-0.2.0-win-x64.exe.blockmap",
].map((name): ReleaseAsset => ({ name, url: `${GITHUB}/${name}`, size: 100 }));
const packaged = { platform: "darwin" as const, arch: "arm64", anyHost: false };

describe("installerAsset", () => {
	it("picks the release workflow's installer for each platform and arch", () => {
		expect(installerAsset(releaseAssets, "v0.2.0", packaged)?.name).toBe("visual-omp-0.2.0-mac-arm64.dmg");
		expect(installerAsset(releaseAssets, "v0.2.0", { ...packaged, arch: "x64" })?.name).toBe("visual-omp-0.2.0-mac-x64.dmg");
		expect(installerAsset(releaseAssets, "v0.2.0", { ...packaged, platform: "win32", arch: "x64" })?.name).toBe("visual-omp-0.2.0-win-x64.exe");
		expect(installerAsset(releaseAssets, "v0.2.0", { ...packaged, platform: "win32", arch: "arm64" })).toBeNull();
	});

	it("rejects a foreign https URL, another release's URL and a non-installer file", () => {
		const renamed = (url: string): ReleaseAsset[] => [{ name: "visual-omp-0.2.0-mac-arm64.dmg", url, size: 100 }];
		expect(installerAsset(renamed("https://evil.test/visual-omp-0.2.0-mac-arm64.dmg"), "v0.2.0", packaged)).toBeNull();
		expect(installerAsset(renamed("https://github.com/someone/visual-omp/releases/download/v0.2.0/visual-omp-0.2.0-mac-arm64.dmg"), "v0.2.0", packaged)).toBeNull();
		expect(installerAsset(renamed("https://github.com/decoy-dev/visual-omp/releases/download/v0.1.0/visual-omp-0.2.0-mac-arm64.dmg"), "v0.2.0", packaged)).toBeNull();
		expect(installerAsset(renamed(`http://github.com/decoy-dev/visual-omp/releases/download/v0.2.0/visual-omp-0.2.0-mac-arm64.dmg`), "v0.2.0", packaged)).toBeNull();
		expect(installerAsset([{ name: "visual-omp-0.2.0-mac-arm64.pkg", url: `${GITHUB}/visual-omp-0.2.0-mac-arm64.pkg`, size: 1 }], "v0.2.0", packaged)).toBeNull();
	});

	it("accepts any http(s) host only for development feeds", () => {
		const local: ReleaseAsset[] = [{ name: "visual-omp-0.2.0-mac-arm64.dmg", url: "http://127.0.0.1:8765/x.dmg", size: 1 }];
		expect(installerAsset(local, "v0.2.0", packaged)).toBeNull();
		expect(installerAsset(local, "v0.2.0", { ...packaged, anyHost: true })?.url).toBe("http://127.0.0.1:8765/x.dmg");
	});
});

describe("published installer SHA-256", () => {
	it("requires a complete published SHA-256 digest for managed downloads", () => {
		for (const digest of [undefined, null, "", "sha512:abc", `sha256:${"0".repeat(63)}`, `sha256:${"g".repeat(64)}`]) {
			expect(hasInstallerSha256(digest)).toBe(false);
		}
		expect(hasInstallerSha256(`sha256:${"a".repeat(64)}`)).toBe(true);
		expect(hasInstallerSha256(`sha256:${"A".repeat(64)}`)).toBe(true);
	});
});

describe("reinstallAvailability", () => {
	const current = release("v0.2.0", {
		assets: releaseAssets.map(asset => ({ name: asset.name, browser_download_url: asset.url, size: asset.size })),
	});
	const unavailable = (reason: string) => ({ version: "0.2.0", available: false, reason, command: null });

	it("disables development builds before considering installation method or releases", () => {
		expect(reinstallAvailability([current], "0.2.0", packaged, false, "dmg")).toEqual(unavailable("development"));
		expect(reinstallAvailability([], "0.2.0", packaged, false, "manual")).toEqual(unavailable("development"));
	});

	it("does not offer a reinstall for unsupported manual installations", () => {
		expect(reinstallAvailability([current], "0.2.0", packaged, true, "manual")).toEqual(unavailable("unsupported"));
		expect(reinstallAvailability([], "0.2.0", packaged, true, "manual")).toEqual(unavailable("unsupported"));
	});

	it("requires the exact current release rather than the latest release or equal semver precedence", () => {
		for (const releases of [
			[],
			[release("v0.1.0"), release("v0.3.0")],
			[release("v0.2.0+other-build", { assets: current.assets })],
			[release("nightly", { assets: current.assets })],
			[{ ...current, draft: true }],
		]) {
			expect(reinstallAvailability(releases, "0.2.0", packaged, true, "dmg")).toEqual(unavailable("missing-release"));
		}
		expect(reinstallAvailability([release("v0.3.0"), current, release("v0.1.0")], "0.2.0", packaged, true, "dmg")).toEqual({
			version: "0.2.0", available: true, reason: null, command: null,
		});
	});

	it.each([
		{ method: "dmg", trust: packaged },
		{ method: "brew", trust: packaged },
		{ method: "nsis", trust: { ...packaged, platform: "win32", arch: "x64" } },
		{ method: "scoop", trust: { ...packaged, platform: "win32", arch: "x64" } },
	] satisfies { method: AppInstallMethod; trust: InstallerTrust }[])(
		"allows $method only with matching official release metadata, leaving commands to main",
		({ method, trust }) => {
			expect(reinstallAvailability([current], "0.2.0", trust, true, method)).toEqual({
				version: "0.2.0", available: true, reason: null, command: null,
			});
			expect(reinstallAvailability([{ ...current, assets: [] }], "0.2.0", trust, true, method)).toEqual(unavailable("missing-installer"));
		},
	);

	it("rejects missing, foreign, wrong-release and wrong-architecture installers", () => {
		const asset = current.assets[0]!;
		for (const assets of [
			[],
			[{ ...asset, browser_download_url: `https://evil.test/${asset.name}` }],
			[{ ...asset, browser_download_url: asset.browser_download_url.replace("/v0.2.0/", "/v0.1.0/") }],
			current.assets.filter(candidate => candidate.name.endsWith("-mac-x64.dmg")),
			current.assets.filter(candidate => candidate.name.endsWith(".blockmap")),
		]) {
			expect(reinstallAvailability([{ ...current, assets }], "0.2.0", packaged, true, "dmg")).toEqual(unavailable("missing-installer"));
		}
		expect(reinstallAvailability([current], "0.2.0", { ...packaged, platform: "win32", arch: "arm64" }, true, "nsis")).toEqual(unavailable("missing-installer"));
	});

	it("applies the existing prerelease track to the exact current version and excludes drafts", () => {
		expect(reinstallAvailability([{ ...current, prerelease: true }], "0.2.0", packaged, true, "dmg")).toEqual(unavailable("missing-release"));
		const version = "0.2.0-beta.2";
		const tag = `v${version}`;
		const name = `visual-omp-${version}-mac-arm64.dmg`;
		const prerelease = release(tag, {
			prerelease: true,
			assets: [{ name, browser_download_url: `https://github.com/decoy-dev/visual-omp/releases/download/${tag}/${name}`, size: 100 }],
		});
		expect(reinstallAvailability([current, prerelease], version, packaged, true, "dmg")).toEqual({
			version, available: true, reason: null, command: null,
		});
		expect(reinstallAvailability([{ ...prerelease, draft: true }], version, packaged, true, "dmg")).toEqual({
			version, available: false, reason: "missing-release", command: null,
		});
		expect(reinstallAvailability([prerelease], "0.2.0-beta.1", packaged, true, "dmg")).toEqual({
			version: "0.2.0-beta.1", available: false, reason: "missing-release", command: null,
		});
	});
});

describe("rollback release installers", () => {
	const earlier = release("v0.2.0", {
		html_url: "https://github.com/decoy-dev/visual-omp/releases/tag/v0.2.0",
		assets: releaseAssets.map(asset => ({ name: asset.name, browser_download_url: asset.url, size: asset.size })),
	});

	it("retains the earlier release's tag and matching trusted installer", () => {
		const notes = toReleaseNotes([release("v0.3.0"), earlier], "0.3.0", packaged);
		expect(notes.find(entry => entry.version === "0.2.0")).toMatchObject({
			tag: "v0.2.0",
			platformAsset: releaseAssets[0],
		});
	});

	it("selects the earlier release's installer separately for each supported platform", () => {
		expect(toReleaseNotes([earlier], "0.3.0", { ...packaged, arch: "x64" })[0]?.platformAsset?.name).toBe("visual-omp-0.2.0-mac-x64.dmg");
		expect(toReleaseNotes([earlier], "0.3.0", { ...packaged, platform: "win32", arch: "x64" })[0]?.platformAsset?.name).toBe("visual-omp-0.2.0-win-x64.exe");
		expect(toReleaseNotes([earlier], "0.3.0", { ...packaged, platform: "win32", arch: "arm64" })[0]?.platformAsset).toBeNull();
	});

	it("keeps notes but offers no installer for a foreign host, another release or the wrong architecture", () => {
		for (const browser_download_url of [
			"https://evil.test/visual-omp-0.2.0-mac-arm64.dmg",
			"https://github.com/decoy-dev/visual-omp/releases/download/v0.1.0/visual-omp-0.2.0-mac-arm64.dmg",
		]) {
			const notes = toReleaseNotes([{ ...earlier, assets: [{ name: releaseAssets[0]!.name, browser_download_url, size: 100 }] }], "0.3.0", packaged);
			expect(notes[0]).toMatchObject({ version: "0.2.0", tag: "v0.2.0", platformAsset: null });
		}
		expect(toReleaseNotes([{ ...earlier, assets: earlier.assets.filter(asset => asset.name.endsWith("-mac-x64.dmg")) }], "0.3.0", packaged)[0]?.platformAsset).toBeNull();
	});

	it("does not infer an earlier release's installer from a newer release's assets", () => {
		const notes = toReleaseNotes([earlier, release("v0.1.0", { assets: earlier.assets })], "0.3.0", packaged);
		expect(notes.find(entry => entry.version === "0.1.0")?.platformAsset).toBeNull();
	});

	it("preserves the existing prerelease track when attaching rollback installers", () => {
		const prerelease = release("v0.2.0-beta.2", { prerelease: true });
		const releases = [earlier, prerelease, release("v0.1.0", { draft: true }), release("nightly")];
		expect(toReleaseNotes(releases, "0.3.0", packaged).map(entry => entry.version)).toEqual(["0.2.0"]);
		expect(toReleaseNotes(releases, "0.3.0-beta.11", packaged).map(entry => entry.version)).toEqual(["0.2.0", "0.2.0-beta.2"]);
	});
});

describe("fetchInstaller", () => {
	const init = { signal: new AbortController().signal, headers: {}, anyHost: false };
	const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });

	it("follows GitHub's redirect to its release download host", async () => {
		const seen: string[] = [];
		const fake = (async (input: URL) => {
			seen.push(String(input));
			return seen.length === 1 ? redirect("https://release-assets.githubusercontent.com/a?sig=1") : new Response("dmg");
		}) as typeof fetch;
		const response = await fetchInstaller(new URL(`${GITHUB}/visual-omp-0.2.0-mac-arm64.dmg`), init, fake);
		expect(await response.text()).toBe("dmg");
		expect(seen[1]).toBe("https://release-assets.githubusercontent.com/a?sig=1");
	});

	it("refuses a redirect to any other host or to plain http", async () => {
		for (const location of ["https://evil.test/x.dmg", "http://release-assets.githubusercontent.com/a", "https://github.com.evil.test/a"]) {
			const fake = (async () => redirect(location)) as typeof fetch;
			await expect(fetchInstaller(new URL(`${GITHUB}/visual-omp-0.2.0-mac-arm64.dmg`), init, fake)).rejects.toThrow(/not GitHub's release download server/);
		}
		expect(() => redirectTarget(new URL(GITHUB), null, false)).toThrow(/without a valid location/);
	});
});

describe("trustedCachedStatus", () => {
	const cached = {
		currentVersion: "0.1.0",
		latestVersion: "0.2.0",
		updateAvailable: true,
		tag: "v0.2.0",
		releaseName: "v0.2.0",
		notes: null,
		releaseUrl: "https://github.com/decoy-dev/visual-omp/releases/tag/v0.2.0",
		publishedAt: null,
		assets: releaseAssets,
		platformAsset: releaseAssets[0] ?? null,
		summary: null,
		checkedAt: 1,
		fromCache: false,
		error: null,
	};

	it("keeps a cache that matches its release metadata", () => {
		expect(trustedCachedStatus(cached, "0.1.0", packaged)?.platformAsset?.name).toBe("visual-omp-0.2.0-mac-arm64.dmg");
	});

	it("discards a spoofed installer, version or release page, and caches from another version", () => {
		const evil = { name: "visual-omp-0.2.0-mac-arm64.dmg", url: "https://evil.test/visual-omp-0.2.0-mac-arm64.dmg", size: 100 };
		const historyEntry = {
			version: "0.2.0", tag: "v0.2.0", body: "Notes",
			url: "https://github.com/decoy-dev/visual-omp/releases/tag/v0.2.0",
			publishedAt: 1, platformAsset: releaseAssets[0]!,
		};
		expect(trustedCachedStatus({ ...cached, platformAsset: evil }, "0.1.0", packaged)).toBeNull();
		expect(trustedCachedStatus({ ...cached, assets: [evil], platformAsset: evil }, "0.1.0", packaged)).toBeNull();
		expect(trustedCachedStatus({ ...cached, latestVersion: "9.9.9" }, "0.1.0", packaged)).toBeNull();
		expect(trustedCachedStatus({ ...cached, releaseUrl: "https://evil.test/release" }, "0.1.0", packaged)).toBeNull();
		expect(trustedCachedStatus({ ...cached, releaseUrl: "https://github.com:8443/decoy-dev/visual-omp/releases/tag/v0.2.0" }, "0.1.0", packaged)).toBeNull();
		expect(trustedCachedStatus({ ...cached, releaseUrl: "https://user:pass@github.com/decoy-dev/visual-omp/releases/tag/v0.2.0" }, "0.1.0", packaged)).toBeNull();
		expect(trustedCachedStatus({ ...cached, releases: [historyEntry] }, "0.1.0", packaged)).not.toBeNull();
		expect(trustedCachedStatus({ ...cached, releases: [{ ...historyEntry, url: "https://evil.test/release" }] }, "0.1.0", packaged)).toBeNull();
		expect(trustedCachedStatus({ ...cached, releases: [{ ...historyEntry, url: "https://github.com:8443/decoy-dev/visual-omp/releases/tag/v0.2.0" }] }, "0.1.0", packaged)).toBeNull();
		expect(trustedCachedStatus({ ...cached, releases: [{ ...historyEntry, platformAsset: evil }] }, "0.1.0", packaged)).toBeNull();
		expect(trustedCachedStatus({ ...cached, releases: [{ ...historyEntry, tag: undefined }] }, "0.1.0", packaged)).toBeNull();
		expect(trustedCachedStatus(cached, "0.1.1", packaged)).toBeNull();
		expect(trustedCachedStatus({ nonsense: true }, "0.1.0", packaged)).toBeNull();
	});

	it("rejects availability computed before a rollback skip was saved", () => {
		expect(trustedCachedStatus(cached, "0.1.0", packaged, "0.2.0")).toBeNull();
	});

	it("accepts a skipped cache only while its availability matches the current skip", () => {
		const skipped = { ...cached, updateAvailable: false, skippedThroughVersion: "0.2.0" };
		expect(trustedCachedStatus(skipped, "0.1.0", packaged, "0.2.0")?.updateAvailable).toBe(false);
		expect(trustedCachedStatus(skipped, "0.1.0", packaged, null)).toBeNull();
		expect(trustedCachedStatus(skipped, "0.1.0", packaged, "0.1.5")).toBeNull();
	});

	it("keeps a newer cached update available above the skipped version", () => {
		expect(trustedCachedStatus(cached, "0.1.0", packaged, "0.1.5")?.updateAvailable).toBe(true);
	});
});

describe("detectInstallMethod", () => {
	const mac = {
		platform: "darwin" as const,
		isPackaged: true,
		bundle: "/Applications/visual-omp.app",
		caskApps: ["/Applications/visual-omp.app"],
		scoop: false,
	};

	it("treats the bundle a cask installed as Homebrew, wherever its appdir is", () => {
		expect(detectInstallMethod(mac)).toBe("brew");
		expect(detectInstallMethod({ ...mac, bundle: "/Users/me/Applications/visual-omp.app", caskApps: ["/Users/me/Applications/visual-omp.app"] })).toBe("brew");
	});

	it("uses the disk image for any other copy, including one beside a cask install", () => {
		expect(detectInstallMethod({ ...mac, caskApps: [] })).toBe("dmg");
		expect(detectInstallMethod({ ...mac, bundle: "/Users/me/Applications/visual-omp.app" })).toBe("dmg");
		expect(detectInstallMethod({ ...mac, bundle: "/Volumes/visual-omp 0.1.0/visual-omp.app" })).toBe("dmg");
	});

	it("uses Scoop for a Windows copy Scoop installed, the installer otherwise, and the release page for development builds", () => {
		expect(detectInstallMethod({ ...mac, platform: "win32", bundle: null, scoop: true })).toBe("scoop");
		expect(detectInstallMethod({ ...mac, platform: "win32", bundle: null })).toBe("nsis");
		expect(detectInstallMethod({ ...mac, platform: "win32", bundle: null, scoop: true, isPackaged: false })).toBe("manual");
		expect(detectInstallMethod({ ...mac, isPackaged: false })).toBe("manual");
		expect(detectInstallMethod({ ...mac, bundle: null })).toBe("manual");
		expect(detectInstallMethod({ ...mac, platform: "linux" })).toBe("manual");
	});
});

describe("Scoop locations", () => {
	it("reports only retained version directories, ordered newest first", () => {
		const entries = [
			{ name: "current", isDirectory: () => true },
			{ name: "0.7.2", isDirectory: () => true },
			{ name: "0.7.10", isDirectory: () => true },
			{ name: "0.7.12-beta.1", isDirectory: () => true },
			{ name: "0.7.1", isDirectory: () => false },
			{ name: "install.json", isDirectory: () => false },
			{ name: "old-backup", isDirectory: () => true },
		];
		expect(scoopRetainedVersions(entries)).toEqual(["0.7.12-beta.1", "0.7.10", "0.7.2"]);
		expect(scoopRetainedVersions([])).toEqual([]);
	});

	it("finds the app folder and root around the current link or a version folder, in any letter case", () => {
		const layout = { root: "C:\\Users\\me\\scoop", appDir: "C:\\Users\\me\\scoop\\apps\\visual-omp" };
		expect(scoopLayout("C:\\Users\\me\\scoop\\apps\\visual-omp\\current\\visual-omp.exe")).toEqual(layout);
		expect(scoopLayout("C:\\Users\\me\\scoop\\apps\\visual-omp\\0.6.0\\visual-omp.exe")).toEqual(layout);
		expect(scoopLayout("C:\\Users\\me\\scoop\\Apps\\Visual-OMP\\current\\visual-omp.exe")).toEqual({
			root: "C:\\Users\\me\\scoop",
			appDir: "C:\\Users\\me\\scoop\\Apps\\Visual-OMP",
		});
	});

	it("rejects the installer's folders and other apps", () => {
		expect(scoopLayout("C:\\Users\\me\\AppData\\Local\\Programs\\visual-omp\\visual-omp.exe")).toBeNull();
		expect(scoopLayout("C:\\Program Files\\visual-omp\\visual-omp.exe")).toBeNull();
		expect(scoopLayout("C:\\Users\\me\\scoop\\apps\\obsidian\\current\\Obsidian.exe")).toBeNull();
	});

	it("treats SCOOP_GLOBAL, Scoop's global_path setting and ProgramData as global roots, ignoring case and trailing separators", () => {
		expect(isScoopGlobal("C:\\ProgramData\\scoop", { ProgramData: "C:\\ProgramData" }, undefined)).toBe(true);
		expect(isScoopGlobal("c:\\programdata\\Scoop\\", {}, undefined)).toBe(true);
		expect(isScoopGlobal("D:\\GlobalScoop", { SCOOP_GLOBAL: "D:\\GlobalScoop\\" }, undefined)).toBe(true);
		expect(isScoopGlobal("E:\\Shared\\Scoop", { ProgramData: "C:\\ProgramData" }, "e:\\shared\\scoop")).toBe(true);
		expect(isScoopGlobal("C:\\Users\\me\\scoop", { SCOOP_GLOBAL: "D:\\GlobalScoop", ProgramData: "C:\\ProgramData" }, "E:\\Shared\\Scoop")).toBe(false);
	});
});

describe("Homebrew locations", () => {
	it("finds the bundle that contains the executable", () => {
		expect(appBundlePath("/Applications/visual-omp.app/Contents/MacOS/visual-omp")).toBe("/Applications/visual-omp.app");
		expect(appBundlePath("/usr/local/bin/electron")).toBeNull();
	});

	it("checks PATH first, then the default prefixes, once each", () => {
		expect(brewCandidates("/Users/me/homebrew/bin:/usr/bin:relative", "/Users/me")).toEqual([
			"/Users/me/homebrew/bin/brew",
			"/usr/bin/brew",
			"/opt/homebrew/bin/brew",
			"/usr/local/bin/brew",
		]);
	});

	it("maps a brew binary to its prefix's Caskroom without resolving symlinks", () => {
		expect(caskroomPath("/opt/homebrew/bin/brew")).toBe("/opt/homebrew/Caskroom/visual-omp");
		expect(caskroomPath("/usr/local/bin/brew")).toBe("/usr/local/Caskroom/visual-omp");
		expect(caskroomPath("/Users/me/homebrew/bin/brew")).toBe("/Users/me/homebrew/Caskroom/visual-omp");
	});

	it("reads the version from an electron-builder Info.plist", () => {
		const xml = "<dict>\n    <key>CFBundleShortVersionString</key>\n    <string>0.2.0</string>\n</dict>";
		expect(plistVersion(xml)).toBe("0.2.0");
		expect(plistVersion("<dict></dict>")).toBeNull();
	});
});

describe("releaseSummary", () => {
	it("takes the first sentence of the opening paragraph (the CHANGELOG format)", () => {
		const notes = [
			"The first release build of visual-omp. It needs omp 18.4 or later.",
			"",
			"- Each chat runs a full omp session.",
		].join("\n");
		expect(releaseSummary(notes)).toBe("The first release build of visual-omp.");
	});

	it("falls back to the first bullet and strips Markdown", () => {
		expect(releaseSummary("### Fixed\n- **Diff pane** keeps `git` [links](https://x.test) working. More.")).toBe(
			"Diff pane keeps git links working.",
		);
		expect(releaseSummary("")).toBeNull();
		expect(releaseSummary("## Only a heading")).toBeNull();
	});

	it("cuts long sentences at a word boundary", () => {
		const summary = releaseSummary(`${"word ".repeat(60)}end.`);
		expect(summary?.length).toBeLessThanOrEqual(140);
		expect(summary?.endsWith("word…")).toBe(true);
	});
});

describe("isPathWithin", () => {
	it("accepts regular files, nested files, and ..* filenames inside POSIX roots", () => {
		expect(isPathWithin("/tmp/updates/installer.dmg", "/tmp/updates", "linux")).toBe(true);
		expect(isPathWithin("/tmp/updates/sub/installer.dmg", "/tmp/updates", "linux")).toBe(true);
		expect(isPathWithin("/tmp/updates/..notes.txt", "/tmp/updates", "linux")).toBe(true);
		expect(isPathWithin("/tmp/updates/..foo/bar.dmg", "/tmp/updates", "linux")).toBe(true);
		expect(isPathWithin("/tmp/updates/...", "/tmp/updates", "linux")).toBe(true);
		expect(isPathWithin("/tmp/updates/sub/../..notes.txt", "/tmp/updates", "linux")).toBe(true);
	});

	it("rejects root equality, parent escapes, sibling prefix collisions, empty paths, and null bytes on POSIX", () => {
		expect(isPathWithin("", "/tmp/updates", "linux")).toBe(false);
		expect(isPathWithin("/tmp/updates/installer.dmg", "", "linux")).toBe(false);
		expect(isPathWithin("/tmp/updates", "/tmp/updates", "linux")).toBe(false);
		expect(isPathWithin("/tmp", "/tmp/updates", "linux")).toBe(false);
		expect(isPathWithin("/tmp/escape.dmg", "/tmp/updates", "linux")).toBe(false);
		expect(isPathWithin("/tmp/updates/..", "/tmp/updates", "linux")).toBe(false);
		expect(isPathWithin("/tmp/updates/../escape.dmg", "/tmp/updates", "linux")).toBe(false);
		expect(isPathWithin("/tmp/updates/sub/../../escape.dmg", "/tmp/updates", "linux")).toBe(false);
		expect(isPathWithin("/tmp/updates-evil/installer.dmg", "/tmp/updates", "linux")).toBe(false);
		expect(isPathWithin("/tmp/updates/installer\0.dmg", "/tmp/updates", "linux")).toBe(false);
		expect(isPathWithin("/tmp/updates/installer.dmg", "/tmp/updates\0", "linux")).toBe(false);
	});

	it("handles ..* names, case folding, escapes, cross-drive, and UNC paths on Windows", () => {
		const root = "C:\\Users\\a\\updates";
		expect(isPathWithin("C:\\Users\\a\\updates\\setup.exe", root, "win32")).toBe(true);
		expect(isPathWithin("C:\\Users\\a\\updates\\..notes.txt", root, "win32")).toBe(true);
		expect(isPathWithin("C:\\Users\\a\\updates\\..foo\\setup.exe", root, "win32")).toBe(true);
		expect(isPathWithin("C:\\Users\\a\\updates\\...", root, "win32")).toBe(true);
		expect(isPathWithin("C:\\Users\\A\\Updates\\..notes.txt", "c:\\users\\a\\updates", "win32")).toBe(true);

		expect(isPathWithin(root, root, "win32")).toBe(false);
		expect(isPathWithin("C:\\Users\\a", root, "win32")).toBe(false);
		expect(isPathWithin("C:\\Users\\a\\escape.exe", root, "win32")).toBe(false);
		expect(isPathWithin("C:\\Users\\a\\updates\\..\\escape.exe", root, "win32")).toBe(false);
		expect(isPathWithin("C:\\Users\\a\\updates-evil\\setup.exe", root, "win32")).toBe(false);
		expect(isPathWithin("D:\\updates\\setup.exe", root, "win32")).toBe(false);
		expect(isPathWithin("\\\\server\\share\\setup.exe", root, "win32")).toBe(false);
		expect(isPathWithin("C:\\Users\\a\\updates\\setup\0.exe", root, "win32")).toBe(false);
		expect(isPathWithin("C:\\Users\\a\\updates\\setup.exe", `${root}\0`, "win32")).toBe(false);
	});

	it("uses the host platform cleanly by default", () => {
		const root = resolve("staging", "updates");
		expect(isPathWithin(join(root, "..notes.txt"), root)).toBe(true);
		expect(isPathWithin(join(root, "..foo", "installer.bin"), root)).toBe(true);
		expect(isPathWithin(root, root)).toBe(false);
		expect(isPathWithin(resolve(root, "..", "escape.bin"), root)).toBe(false);
		expect(isPathWithin(join(root, "installer\0.bin"), root)).toBe(false);
	});
});

function uuidv5(namespace: string, name: string): string {
	const nsBytes = Buffer.from(namespace.replaceAll("-", ""), "hex");
	const digest = createHash("sha1").update(nsBytes).update(name, "utf8").digest();
	digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x50;
	digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
	const hex = digest.subarray(0, 16).toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

describe("Windows NSIS helpers", () => {
	it("returns a fresh silent update argument array", () => {
		const args = nsisSilentUpdateArgs();
		expect(args).toEqual(["--updated", "/S", "--force-run", "/currentuser"]);
		args.push("mutated");
		expect(nsisSilentUpdateArgs()).toEqual(["--updated", "/S", "--force-run", "/currentuser"]);
	});

	it("matches electron-builder UUIDv5 for appId in electron-builder.yml", () => {
		const config = parseYaml(readFileSync(new URL("../../../electron-builder.yml", import.meta.url), "utf8")) as { appId: string };
		expect(WINDOWS_NSIS_APP_GUID).toBe(uuidv5("50e065bc-3134-11e6-9bab-38c9862bdaf3", config.appId));
	});

	it("parses InstallLocation and UninstallString entries with dedupe, exclusion, and rejection", () => {
		const runningExe = "C:\\Users\\Alice\\AppData\\Local\\Programs\\visual-omp\\visual-omp.exe";
		const stdout = [
			"HKEY_LOCAL_MACHINE\\Software\\724e21e5-1691-5d43-9f66-e72e6cb9e648",
			"    InstallLocation    REG_SZ    C:\\Users\\Alice\\AppData\\Local\\Programs\\visual-omp\\",
			"    InstallLocation    REG_SZ    \"C:\\Program Files\\visual-omp\"\\",
			"    InstallLocation    REG_EXPAND_SZ    \"C:\\Program Files\\visual-omp\\\"",
			"    InstallLocation    REG_SZ    c:\\program files\\visual-omp",
			"    InstallLocation    REG_SZ    D:/Apps/visual-omp/",
			"",
			"HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\724e21e5-1691-5d43-9f66-e72e6cb9e648",
			"    UninstallString    REG_SZ    \"C:\\Program Files (x86)\\visual-omp\\Uninstall visual-omp.exe\" /allusers",
			"    QuietUninstallString    REG_SZ    D:\\Legacy\\visual-omp\\Uninstall visual-omp.exe /allusers /S",
			"    UninstallString    REG_SZ    \"C:\\Program Files\\visual-omp\\Uninstall visual-omp.exe\" /allusers",
			"",
			"HKEY_LOCAL_MACHINE\\Software\\Malformed",
			"    InstallLocation    REG_SZ    ",
			"    InstallLocation    REG_SZ    (value not set)",
			"    InstallLocation    REG_SZ    relative\\visual-omp",
			"    InstallLocation    REG_SZ    \\WindowsRelative\\visual-omp",
			"    InstallLocation    REG_SZ    C:driveRelative",
			"    InstallLocation    REG_SZ    C:\\",
			"    InstallLocation    REG_SZ    \"C:\\Program Files\\unclosed",
			"    InstallLocation    REG_SZ    C:\\Program Files\\bad\"dir",
			"    InstallLocation    REG_SZ    C:\\Program Files\\bad*dir",
			"    InstallLocation    REG_SZ    C:\\Program Files\\stream:alt",
			"    InstallLocation    REG_SZ    https://example.test/visual-omp",
			"    UninstallString    REG_SZ    C:\\unins000.exe /allusers",
			"    UninstallString    REG_SZ    \"C:\\bad\"dir\\Uninstall.exe\"",
		].join("\r\n");

		expect(parseWindowsMachineInstallDirs(stdout, runningExe)).toEqual([
			"C:\\Program Files\\visual-omp",
			"D:\\Apps\\visual-omp",
			"C:\\Program Files (x86)\\visual-omp",
			"D:\\Legacy\\visual-omp",
		]);
	});
});

