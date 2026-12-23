import type { OmpUpdateRun } from "./contracts/updates";
import { compareSemver, parseSemver } from "./semver";

/** Newest omp version verified and offered for in-app updates by this visual-omp release. */
export const MAX_SUPPORTED_OMP_VERSION = "19.8.11";

/** True when `version` parses as semver and does not exceed `maxSupportedVersion`. */
export function isOmpVersionSupportedForUpdate(
	version: string | null | undefined,
	maxSupportedVersion = MAX_SUPPORTED_OMP_VERSION,
): boolean {
	if (!version || !parseSemver(version) || !parseSemver(maxSupportedVersion)) return false;
	return compareSemver(version, maxSupportedVersion) <= 0;
}

/** Version visual-omp will install for a status entry, or null when no update is available. */
export function ompUpdateTargetVersion(
	status: { updateAvailable: boolean; targetVersion?: string | null; latestVersion: string | null } | null | undefined,
): string | null {
	if (!status?.updateAvailable) return null;
	return status.targetVersion !== undefined ? status.targetVersion : (status.latestVersion ?? null);
}

/** Manual pinned binary installer command for updating omp to an exact supported version. */
export function pinnedOmpInstallCommand(version: string, platform: "darwin" | "win32" | "linux"): string {
	return platform === "win32"
		? `& ([scriptblock]::Create((irm https://omp.sh/install.ps1))) -Binary -Ref v${version}`
		: `curl -fsSL https://omp.sh/install | sh -s -- --binary --ref v${version}`;
}

/**
 * Decides whether `omp update --check` can offer an in-app omp upgrade, targeting
 * `maxSupportedVersion` when installed omp is below the cap and upstream omp moved past it.
 */
export function ompUpdateEligibility(input: {
	currentVersion: string | null;
	latestVersion: string | null;
	maxSupportedVersion?: string | null;
	managedBy?: string | null;
	error?: string | null;
}): { updateAvailable: boolean; targetVersion: string | null; requiresAppUpdate: boolean } {
	if (input.error || input.managedBy || !input.latestVersion) {
		return { updateAvailable: false, targetVersion: null, requiresAppUpdate: false };
	}
	if (
		input.currentVersion &&
		parseSemver(input.currentVersion) &&
		parseSemver(input.latestVersion) &&
		compareSemver(input.latestVersion, input.currentVersion) <= 0
	) {
		return { updateAvailable: false, targetVersion: null, requiresAppUpdate: false };
	}
	const cap = input.maxSupportedVersion ?? MAX_SUPPORTED_OMP_VERSION;
	if (isOmpVersionSupportedForUpdate(input.latestVersion, cap)) {
		return { updateAvailable: true, targetVersion: input.latestVersion, requiresAppUpdate: false };
	}
	if (
		input.currentVersion &&
		parseSemver(input.currentVersion) &&
		parseSemver(input.latestVersion) &&
		parseSemver(cap) &&
		compareSemver(input.currentVersion, cap) < 0
	) {
		return { updateAvailable: true, targetVersion: cap, requiresAppUpdate: true };
	}
	return { updateAvailable: false, targetVersion: null, requiresAppUpdate: true };
}

export type OmpUpdateOutcomeState = "running" | "busy" | "failed" | "unsupported" | "unchanged" | "unverified" | "done";

/** Classifies an `omp update` run consistently across progress toasts, Setup and the output dialog. */
export function ompUpdateState(run: OmpUpdateRun | null, error: string | null, minimum?: string): OmpUpdateOutcomeState {
	if (error) return "failed";
	if (!run || run.finishedAt === null) return "running";
	if (run.installBusy) return "busy";
	if (run.exitCode !== 0) return "failed";
	if (minimum && (!run.versionAfter || compareSemver(run.versionAfter, minimum) < 0)) return "unsupported";
	if (!run.versionAfter) return "unverified";
	if (
		run.versionBefore &&
		run.versionAfter === run.versionBefore &&
		(!run.targetVersion || compareSemver(run.versionAfter, run.targetVersion) < 0)
	) {
		return "unchanged";
	}
	return "done";
}
