import { app } from "electron";
import { compareSemver } from "@shared/semver";
import { tagScoopShortcut } from "../attention";
import { handle } from "../ipc";
import { caskApps, checkApp, installedVersion, installInfo, reinstallInfo, resumeUpdates, scoopGlobalPath } from "./updates/app-check";
import { cancelDownload, consumeOutcome, getDownloadVersion, installOperation, quitApp, runInstaller, startDownload } from "./updates/app-install";
import { registerInstallSwitch } from "./updates/install-switch";
import { registerOmpUpdateHandlers, runAutoOmpUpdateAfterAppUpgrade, triggerScheduledOmpCheck } from "./updates/omp";
import { CACHE_MS, devFeedFile, FIRST_CHECK_DELAY_MS } from "./updates/shared";

export function register(): void {
	registerInstallSwitch({
		installInfo,
		caskApps,
		scoopGlobalPath,
		beginOperation: kind => installOperation.begin(kind),
		endOperation: kind => installOperation.end(kind),
	});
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
	handle("updates:app:cancelDownload", () => cancelDownload());
	handle("updates:app:runInstaller", async () => {
		const kind = getDownloadVersion() === app.getVersion() ? "reinstall" : "update";
		installOperation.begin(kind);
		try {
			await runInstaller();
		} finally {
			installOperation.end(kind);
		}
	});
	handle("updates:app:installedVersion", async () => {
		const version = await installedVersion();
		return { version, newer: version !== null && compareSemver(version, app.getVersion()) > 0 };
	});
	handle("updates:app:quit", relaunch => {
		if (installOperation.current) throw new Error("An installation is in progress. Wait for it to finish.");
		return quitApp(relaunch);
	});
	handle("updates:app:outcome", () => consumeOutcome(() => void runAutoOmpUpdateAfterAppUpgrade()));

	registerOmpUpdateHandlers();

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
		void Promise.all([checkApp(true), triggerScheduledOmpCheck()]);
	};
	setTimeout(
		() => {
			scheduledCheck();
			setInterval(scheduledCheck, CACHE_MS).unref();
		},
		devFeedFile ? 3000 : FIRST_CHECK_DELAY_MS,
	).unref();
}
