import { describe, expect, it } from "vitest";
import {
	MAX_SUPPORTED_OMP_VERSION,
	isOmpVersionSupportedForUpdate,
	ompUpdateEligibility,
	ompUpdateTargetVersion,
	pinnedOmpInstallCommand,
} from "./ompUpdates";

describe("omp update support ceiling", () => {
	it("treats versions up to MAX_SUPPORTED_OMP_VERSION as eligible and fails closed on unparseable versions", () => {
		expect(MAX_SUPPORTED_OMP_VERSION).toBe("19.9.1");
		expect(isOmpVersionSupportedForUpdate(MAX_SUPPORTED_OMP_VERSION)).toBe(true);
		expect(isOmpVersionSupportedForUpdate("19.8.2")).toBe(true);
		expect(isOmpVersionSupportedForUpdate("19.8.9")).toBe(true);
		expect(isOmpVersionSupportedForUpdate("19.8.10")).toBe(true);
		expect(isOmpVersionSupportedForUpdate("19.8.11")).toBe(true);
		expect(isOmpVersionSupportedForUpdate("19.8.12")).toBe(true);
		expect(isOmpVersionSupportedForUpdate("19.9.0")).toBe(true);
		expect(isOmpVersionSupportedForUpdate("19.9.1")).toBe(true);
		expect(isOmpVersionSupportedForUpdate("19.9.2")).toBe(false);
		expect(isOmpVersionSupportedForUpdate("19.10.0")).toBe(false);
		expect(isOmpVersionSupportedForUpdate("19.2.1-canary.1", "19.2.1")).toBe(true);
		expect(isOmpVersionSupportedForUpdate("19.1.1", "19.2.1")).toBe(true);
		expect(isOmpVersionSupportedForUpdate("19.2.2", "19.2.1")).toBe(false);
		expect(isOmpVersionSupportedForUpdate("19.3.0", "19.2.1")).toBe(false);
		expect(isOmpVersionSupportedForUpdate("nightly", "19.2.1")).toBe(false);
		expect(isOmpVersionSupportedForUpdate(null, "19.2.1")).toBe(false);
	});

	it("offers updates only when latestVersion is newer than currentVersion and within the cap", () => {
		expect(
			ompUpdateEligibility({ currentVersion: "19.1.1", latestVersion: "19.2.1", maxSupportedVersion: "19.2.1" }),
		).toEqual({ updateAvailable: true, targetVersion: "19.2.1", requiresAppUpdate: false });
		expect(
			ompUpdateEligibility({ currentVersion: "19.1.1", latestVersion: "19.2.1-canary.1", maxSupportedVersion: "19.2.1" }),
		).toEqual({ updateAvailable: true, targetVersion: "19.2.1-canary.1", requiresAppUpdate: false });
	});

	it("targets maxSupportedVersion when currentVersion is below the cap and latestVersion exceeds it", () => {
		expect(
			ompUpdateEligibility({ currentVersion: "19.7.0", latestVersion: "19.8.12", maxSupportedVersion: "19.8.11" }),
		).toEqual({ updateAvailable: true, targetVersion: "19.8.11", requiresAppUpdate: true });
		expect(
			ompUpdateEligibility({ currentVersion: "19.7.0", latestVersion: "19.8.12-canary.1", maxSupportedVersion: "19.8.11" }),
		).toEqual({ updateAvailable: true, targetVersion: "19.8.11", requiresAppUpdate: true });
	});

	it.each(["19.2.2", "19.3.0", "19.2.2-canary.1", "20.0.0", "nightly"])(
		"suppresses updates and flags requiresAppUpdate for unsupported release %s when current is at the cap",
		latestVersion => {
			expect(
				ompUpdateEligibility({ currentVersion: "19.2.1", latestVersion, maxSupportedVersion: "19.2.1" }),
			).toEqual({ updateAvailable: false, targetVersion: null, requiresAppUpdate: true });
		},
	);

	it("fails closed when latestVersion is unparseable or currentVersion is unknown above the cap", () => {
		expect(
			ompUpdateEligibility({ currentVersion: "19.1.1", latestVersion: "nightly", maxSupportedVersion: "19.2.1" }),
		).toEqual({ updateAvailable: false, targetVersion: null, requiresAppUpdate: true });
		expect(
			ompUpdateEligibility({ currentVersion: null, latestVersion: "19.3.0", maxSupportedVersion: "19.2.1" }),
		).toEqual({ updateAvailable: false, targetVersion: null, requiresAppUpdate: true });
		expect(
			ompUpdateEligibility({ currentVersion: "19.8.12", latestVersion: "19.8.13", maxSupportedVersion: "19.8.11" }),
		).toEqual({ updateAvailable: false, targetVersion: null, requiresAppUpdate: true });
	});

	it("does not flag requiresAppUpdate when the installed version is already at or above latestVersion", () => {
		expect(
			ompUpdateEligibility({ currentVersion: "19.3.0", latestVersion: "19.3.0", maxSupportedVersion: "19.2.1" }),
		).toEqual({ updateAvailable: false, targetVersion: null, requiresAppUpdate: false });
		expect(
			ompUpdateEligibility({ currentVersion: "19.3.1", latestVersion: "19.3.0", maxSupportedVersion: "19.2.1" }),
		).toEqual({ updateAvailable: false, targetVersion: null, requiresAppUpdate: false });
	});

	it("returns neither updateAvailable nor requiresAppUpdate for managed installs, errors, or up-to-date checks", () => {
		expect(
			ompUpdateEligibility({ currentVersion: "19.1.1", latestVersion: null, maxSupportedVersion: "19.2.1" }),
		).toEqual({ updateAvailable: false, targetVersion: null, requiresAppUpdate: false });
		expect(
			ompUpdateEligibility({ currentVersion: "19.1.1", latestVersion: "19.3.0", managedBy: "Homebrew" }),
		).toEqual({ updateAvailable: false, targetVersion: null, requiresAppUpdate: false });
		expect(
			ompUpdateEligibility({ currentVersion: "19.1.1", latestVersion: "19.3.0", error: "offline" }),
		).toEqual({ updateAvailable: false, targetVersion: null, requiresAppUpdate: false });
	});

	it("resolves target versions and manual pinned installer commands", () => {
		expect(ompUpdateTargetVersion(null)).toBeNull();
		expect(ompUpdateTargetVersion({ updateAvailable: false, targetVersion: "19.8.11", latestVersion: "19.8.12" })).toBeNull();
		expect(ompUpdateTargetVersion({ updateAvailable: true, targetVersion: null, latestVersion: "19.8.12" })).toBeNull();
		expect(ompUpdateTargetVersion({ updateAvailable: true, targetVersion: "19.8.11", latestVersion: "19.8.12" })).toBe("19.8.11");
		expect(ompUpdateTargetVersion({ updateAvailable: true, latestVersion: "19.8.11" })).toBe("19.8.11");
		expect(pinnedOmpInstallCommand("19.8.11", "win32")).toBe(
			"& ([scriptblock]::Create((irm https://omp.sh/install.ps1))) -Binary -Ref v19.8.11",
		);
		expect(pinnedOmpInstallCommand("19.8.11", "darwin")).toBe(
			"curl -fsSL https://omp.sh/install | sh -s -- --binary --ref v19.8.11",
		);
		expect(pinnedOmpInstallCommand("19.8.11", "linux")).toBe(
			"curl -fsSL https://omp.sh/install | sh -s -- --binary --ref v19.8.11",
		);
	});
});
