/**
 * Shared configuration, cache paths, dev-feed parsing, and filesystem helpers for app and omp updates.
 */
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { app } from "electron";
import { z } from "zod";
import type { Platform } from "@shared/ipc";
import type { AppInstallMethod } from "@shared/contracts/updates";
import { GitHubReleaseList, type InstallerTrust } from "../../services/updates";

/** Background checks run this often while the app is open, and a result younger than this answers other requests. */
export const CACHE_MS = 30 * 60 * 1000;
/** The launch check waits this long, so the network stays off the startup path. */
export const FIRST_CHECK_DELAY_MS = 10_000;
export const FETCH_TIMEOUT_MS = 20_000;
export const MAX_RUN_OUTPUT = 1024 * 1024;
export const PROGRESS_INTERVAL_MS = 100;
/** A disk image or installer the user never ran stops counting as a pending update after a week. */
export const PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const cacheFile = join(app.getPath("userData"), "update-check.json");
export const etagFile = join(app.getPath("userData"), "update-check.etag");
export const stagedUpdatesDir = join(app.getPath("userData"), "updates");
export const pendingFile = join(app.getPath("userData"), "update-pending.json");

export const METHODS = ["brew", "dmg", "scoop", "nsis", "manual"] as const satisfies readonly AppInstallMethod[];

/**
 * Development-only stand-in for GitHub and the installers (`VOMP_UPDATE_FEED=/path/feed.json`,
 * ignored in packaged builds). `releases` uses the GitHub API shape; the other fields simulate the
 * install method, the brew run, the version brew leaves on disk, a Scoop install for all users,
 * and omp's update check and run, so every update state can be exercised without publishing a
 * release or touching real installs.
 */
export const DevFeed = z.object({
	releases: GitHubReleaseList,
	method: z.enum(METHODS).optional(),
	brewCommand: z.string().optional(),
	installedVersion: z.string().nullable().optional(),
	scoopGlobal: z.boolean().optional(),
	scoopRetainedVersions: z.array(z.string()).optional(),
	legacyMachineInstallDir: z.string().nullable().optional(),
	ompCheck: z
		.object({ code: z.number().default(0), stdout: z.string().default(""), stderr: z.string().default("") })
		.optional(),
	ompUpdateCommand: z.string().optional(),
	/** Version the simulated `omp update` reports afterwards (the real `omp --version` otherwise). */
	ompVersionAfter: z.string().optional(),
});
export type DevFeed = z.infer<typeof DevFeed>;

export const SIMULATED_BREW_COMMAND =
	"printf '==> Simulated brew upgrade --cask visual-omp (VOMP_UPDATE_FEED)\\n'; sleep 2; printf 'visual-omp was successfully upgraded.\\n'";

export const devFeedFile = app.isPackaged ? undefined : process.env.VOMP_UPDATE_FEED;

/** Packaged builds accept only this release's GitHub installer; development feeds may use any host. */
export const trust: InstallerTrust = {
	platform: process.platform as Platform,
	arch: process.arch,
	anyHost: devFeedFile !== undefined,
};

/** Re-read on every use so edits to the feed file apply without restarting. */
export async function devFeed(): Promise<DevFeed | null> {
	if (!devFeedFile) return null;
	const parsed = DevFeed.safeParse(JSON.parse(await readFile(devFeedFile, "utf8")));
	if (!parsed.success) throw new Error(`VOMP_UPDATE_FEED is not a valid feed: ${z.prettifyError(parsed.error)}`);
	return parsed.data;
}

export async function exists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}
