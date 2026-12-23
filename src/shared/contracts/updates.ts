/**
 * Update checks for the app itself (GitHub Releases of decoy-dev/visual-omp) and for the omp
 * engine (`omp update --check` / `omp update`).
 */

/** One downloadable file attached to a GitHub release. */
export interface ReleaseAsset {
	name: string;
	/** Direct download URL (`browser_download_url`). */
	url: string;
	/** Bytes. */
	size: number;
	/** GitHub's asset digest, when supplied (sha256:<hex>). */
	digest?: string | null;
}

/**
 * How this copy of visual-omp was installed, which decides how it updates.
 * - `brew`: Homebrew cask; `brew upgrade --cask visual-omp` runs in a terminal, then the app restarts.
 * - `dmg`: macOS without Homebrew; the disk image downloads to ~/Downloads and opens in Finder.
 * - `scoop`: Windows with Scoop; the app quits, `scoop update visual-omp` runs in a PowerShell
 *   window, and the updated copy starts.
 * - `nsis`: other Windows installs; the installer downloads, runs silently after quit, and relaunches the app.
 * - `manual`: development builds and other platforms; the release page opens in the browser.
 */
export type AppInstallMethod = "brew" | "dmg" | "scoop" | "nsis" | "manual";

export interface AppInstallInfo {
	method: AppInstallMethod;
	/** The running `.app` bundle on macOS; null elsewhere. */
	appPath: string | null;
	/** Shell command that upgrades the cask (`brew` only). */
	command: string | null;
	/**
	 * `scoop` only: Scoop installed this copy for all users (`scoop install --global`). Updating it
	 * needs an administrator PowerShell, so the app shows the command instead of running it.
	 */
	scoopGlobal: boolean;
	/** Version directories Scoop still retains, excluding its `current` link. */
	scoopRetainedVersions?: string[];
	/** Older all-users Windows install directory found in HKLM besides this per-user NSIS copy. */
	legacyMachineInstallDir?: string | null;
}

/** Direct copies can transfer to their platform's package manager. */
export interface AppInstallSwitchInfo {
	manager: "brew" | "scoop";
	available: boolean;
	/** A package-managed copy already exists; reuse it rather than install another copy. */
	existing: boolean;
	target: string | null;
}

export interface AppInstallSwitchRun {
	command: string | null;
	target: string;
	version: string | null;
	existing: boolean;
	canTrash: boolean;
}

export type AppInstallOperation = "update" | "reinstall" | "switch";

/** Availability of reinstalling the running version, checked against its published release. */
export interface AppReinstallInfo {
	version: string;
	available: boolean;
	reason: "development" | "unsupported" | "missing-release" | "missing-installer" | "offline" | null;
	/** Package-manager command only; direct installs use the existing installer download. */
	command: string | null;
}

/** One installer download (`dmg` / `nsis`). Progress streams via `updates:app:download`. */
export interface AppDownload {
	/** Release version this installer belongs to (no leading `v`). */
	version: string;
	fileName: string;
	/** Destination in the Downloads folder. */
	filePath: string;
	/** Managed rollback installers are verified and revealed, and can never be run by the app. */
	downloadOnly?: boolean;
	received: number;
	/** Bytes; null when the server sent no length. */
	total: number | null;
	state: "downloading" | "done" | "failed" | "cancelled";
	error: string | null;
}

/**
 * What the first launch after an in-app update found (recorded before the restart, consumed once).
 * `updated` is false when the running version still equals `from`.
 */
export interface AppUpdateOutcome {
	method: AppInstallMethod;
	from: string;
	to: string;
	running: string;
	updated: boolean;
	operation?: "switch";
	failure?: string | null;
	failureKind?: "install" | "cleanup" | "launch" | null;
}

export interface AppReleaseNotes {
	version: string;
	body: string;
	url: string | null;
	/** Epoch ms, or null when GitHub did not provide a publication date. */
	publishedAt: number | null;
	/** Original published tag and trusted installer for this computer, absent in older caches. */
	tag?: string;
	platformAsset?: ReleaseAsset | null;
}

export interface AppUpdateStatus {
	/** `app.getVersion()` of the running app. */
	currentVersion: string;
	/** Newest published (non-draft) release version without the leading `v`; null when none is published. */
	latestVersion: string | null;
	/** True when a newer release is eligible, respecting the rollback skip unless explicitly checked. */
	updateAvailable: boolean;
	/** Release tag as published, e.g. `v0.2.0`. */
	tag: string | null;
	releaseName: string | null;
	/** Release notes (GitHub-flavoured Markdown). */
	notes: string | null;
	/** Published releases from the same GitHub response. Older on-disk caches may omit this field. */
	releases?: AppReleaseNotes[];
	/** Background checks suppress releases at or below this version after a rollback. */
	skippedThroughVersion?: string | null;
	/** Release page URL. */
	releaseUrl: string | null;
	/** Epoch ms. */
	publishedAt: number | null;
	assets: ReleaseAsset[];
	/** Installer asset for this platform/arch (`.dmg`/`.zip` on macOS, `.exe` on Windows), if any. */
	platformAsset: ReleaseAsset | null;
	/** One line from the release notes for the update toast; null when there are no notes. */
	summary: string | null;
	/** Epoch ms of the last successful GitHub fetch; 0 when it never succeeded. */
	checkedAt: number;
	/** True when served from the 30-minute cache without contacting GitHub. */
	fromCache: boolean;
	/** Last fetch error (network, rate limit); the other fields then hold the last good result. */
	error: string | null;
}

export type OmpUpdateChannel = "stable" | "canary";

export interface OmpUpdateStatus {
	/** Installed omp version reported by `omp update --check`; null if omp is missing or the check failed early. */
	currentVersion: string | null;
	/** Newer version omp offers; null when up to date or unknown. */
	latestVersion: string | null;
	/** True when an in-app update is available (either latestVersion or the supported ceiling). */
	updateAvailable: boolean;
	/** Version visual-omp will install for the current update (latestVersion or maxSupportedVersion); null when none. */
	targetVersion?: string | null;
	/** Newest omp version this visual-omp release supports updating to in-app. */
	maxSupportedVersion?: string;
	/** True when `latestVersion` is newer than this visual-omp release supports updating to. */
	requiresAppUpdate?: boolean;
	channel: OmpUpdateChannel;
	/** omp's npm package was renamed; updating migrates the install to this package. */
	packageMovedTo: string | null;
	/** Application responsible for this omp installation; updating is handled there. */
	managedBy?: string | null;
	/** Epoch ms of the check that produced this result. */
	checkedAt: number;
	/** True when served from the 30-minute cache. */
	fromCache: boolean;
	/** Why the check failed (for example, GitHub rate limit; set GITHUB_TOKEN or GH_TOKEN, or omp is not installed). */
	error: string | null;
}

export interface OmpUpdateOptions {
	/** `--force`: reinstall even when already up to date. */
	force?: boolean;
	/** `--plugins`: upgrade installed omp plugins instead of omp itself. */
	plugins?: boolean;
}

/** One `omp update` invocation. Output is also streamed live via `updates:omp:output`. */
export interface OmpUpdateRun {
	runId: string;
	/** omp argv, e.g. `["update"]`, `["update", "--force"]`. */
	args: string[];
	/** Epoch ms. */
	startedAt: number;
	/** Epoch ms; null while running. */
	finishedAt: number | null;
	/** Process exit code; null while running. */
	exitCode: number | null;
	/** Combined stdout + stderr so far (ANSI-free: runs with NO_COLOR). */
	output: string;
	/** `omp --version` after the run finished; null while running or if omp no longer starts. */
	versionAfter: string | null;
	/** omp refused to acquire its shared installer lock. The other installer is still in charge. */
	installBusy?: boolean;
	/** Whether the run started from an explicit user action or automatically after a forward visual-omp upgrade. */
	trigger?: "manual" | "app-update";
	/** Installed omp version before the run started, when known. */
	versionBefore?: string | null;
	/** Version visual-omp targeted for this run (latestVersion or maxSupportedVersion), when known. */
	targetVersion?: string | null;
}

/** App-owned delivery state, separate from omp's startup changelog marker. */
export interface OmpUpdateNotice {
	observedVersion: string | null;
	pendingVersion: string | null;
	acknowledgedVersion: string | null;
}

declare module "../ipc" {
	interface IpcInvokeMap {
		/**
		 * Latest GitHub release vs the running app. A result younger than 30 minutes answers without
		 * contacting GitHub; `force` bypasses it (the "Check now" button and every background check,
		 * which runs shortly after launch and every 30 minutes). Never rejects: failures land in `error`.
		 * Development builds read releases from the JSON file named by `VOMP_UPDATE_FEED` instead.
		 */
		"updates:app:check": { args: [force?: boolean, includeSkipped?: boolean]; result: AppUpdateStatus };
		/** How this copy was installed (Homebrew cask, disk image, Scoop, NSIS installer) and the cask's upgrade command. */
		"updates:app:install": { args: []; result: AppInstallInfo };
		"updates:app:switchInfo": { args: []; result: AppInstallSwitchInfo | null };
		/** Explicitly approved preparation; Windows defers Scoop installation until after exit. */
		"updates:app:switchStart": { args: []; result: AppInstallSwitchRun };
		/** Verify the package-managed copy, then quit and reopen it. Trash applies only to a separate macOS copy. */
		"updates:app:switchComplete": { args: [trashOld: boolean]; result: void };
		"updates:app:switchSettled": { args: []; result: void };
		"updates:app:operation": { args: []; result: AppInstallOperation | null };
		"updates:app:beginBrew": { args: []; result: string };
		"updates:app:brewSettled": { args: []; result: void };
		/**
		 * Download the latest installer, or a selected earlier or running release fetched from GitHub.
		 * Managed rollback requires explicit download-only mode and a published SHA-256 checksum.
		 */
		"updates:app:download": { args: [version?: string, downloadOnly?: boolean]; result: AppDownload };
		/** Fresh availability and package-manager guidance for reinstalling the running version. */
		"updates:app:reinstallInfo": { args: []; result: AppReinstallInfo };
		/** An explicit choice to update after checking clears the rollback skip. */
		"updates:app:resume": { args: []; result: void };
		"updates:app:cancelDownload": { args: []; result: void };
		/**
		 * Open the downloaded installer: the disk image in Finder, or on Windows quit and launch the
		 * NSIS installer silently after exit so it updates and restarts the app. The renderer confirms
		 * the quit first.
		 */
		"updates:app:runInstaller": { args: []; result: void };
		/**
		 * `CFBundleShortVersionString` of the `.app` on disk (changes when brew replaces it; null if
		 * unreadable) and whether it is a newer semver than the running app.
		 */
		"updates:app:installedVersion": { args: []; result: { version: string | null; newer: boolean } };
		/**
		 * Quit (going through the quit guard, which the renderer approves beforehand) and, with
		 * `relaunch`, open the app again once this process has exited: from the same path, so the
		 * replaced bundle starts, or for Scoop installs after `scoop update visual-omp` has run.
		 * Records the expected version for `updates:app:outcome`. Rejects in development builds.
		 */
		"updates:app:quit": { args: [relaunch: boolean]; result: void };
		/**
		 * The result of the last in-app update, once per update (the record is deleted when read).
		 * Also checks once per launch for a forward visual-omp upgrade and starts an eligible `omp update`.
		 */
		"updates:app:outcome": { args: []; result: AppUpdateOutcome | null };
		/** `omp update --check`, cached 30 minutes; `force` bypasses the cache. Never rejects. */
		"updates:omp:check": { args: [force?: boolean]; result: OmpUpdateStatus };
		/**
		 * Start an omp update. Uses `omp update` when the latest upstream release is within
		 * `MAX_SUPPORTED_OMP_VERSION`. When installed omp is older than `MAX_SUPPORTED_OMP_VERSION`
		 * and upstream omp moved past it, installs `MAX_SUPPORTED_OMP_VERSION` directly via bun, npm,
		 * mise, or the signed standalone binary without upgrading past the ceiling. Refuses updates
		 * when installed omp is already at or above `MAX_SUPPORTED_OMP_VERSION` and upstream is newer.
		 * Also started automatically after a forward visual-omp upgrade when an update is available.
		 * Returns immediately with the run snapshot; launch is announced via `updates:omp:started`,
		 * output streams via `updates:omp:output`, completion via `updates:omp:finished`.
		 * If a run is already in progress, returns that run instead of starting another. Running chat
		 * sessions keep the old engine until they are restarted.
		 */
		"updates:omp:run": { args: [options?: OmpUpdateOptions]; result: OmpUpdateRun };
		/** The current or most recent `omp update` run of this app session, for views opened mid-run. */
		"updates:omp:lastRun": { args: []; result: OmpUpdateRun | null };
		/** Installed engine version, refreshed without a network update check. */
		"updates:omp:installed": { args: []; result: string | null };
		/** Installed omp renders its own latest release notes without starting a model request. */
		"updates:omp:notes": { args: []; result: string };
		/** Retain unseen installed-engine notes; a stale chat can establish the initial pending version. */
		"updates:omp:notice": { args: [staleVersion?: string]; result: OmpUpdateNotice };
		"updates:omp:acknowledge": { args: [version: string]; result: OmpUpdateNotice };
	}
	interface IpcEventMap {
		/** An app release check result: every fresh check, including the background check at launch and every 30 minutes. */
		"updates:app": AppUpdateStatus;
		"updates:app:operation": AppInstallOperation | null;
		"updates:app:launchCanceled": null;
		/** An `omp update --check` result, on the same terms as `updates:app` (and after each `omp update`). */
		"updates:omp": OmpUpdateStatus;
		"updates:omp:installed": { version: string };
		/** Installer download progress (throttled) and its final state. */
		"updates:app:download": AppDownload;
		/** A `omp update` process started (manually or automatically after a forward visual-omp upgrade). */
		"updates:omp:started": OmpUpdateRun;
		/** A chunk of `omp update` output. */
		"updates:omp:output": { runId: string; stream: "stdout" | "stderr"; data: string };
		/** `omp update` exited; omp status and the omp update-check cache are refreshed first. */
		"updates:omp:finished": OmpUpdateRun;
	}
}
