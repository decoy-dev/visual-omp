import { compareSemver } from "@shared/semver";
import { useApp } from "../../state/app";
import type { SessionController } from "../../state/session";

export const SECRETS_MIN_OMP_VERSION = "19.4.2";
export const AGY_IMPORT_MIN_OMP_VERSION = "19.4.11";
export const PRECISE_MIN_OMP_VERSION = "19.6.0";

/** Resolve the running chat's reported omp version, falling back to the detected app binary version. */
export function resolveOmpVersion(session?: SessionController | null): string | null {
	return session?.getSnapshot().host?.ompVersion ?? useApp.getState().omp?.version ?? null;
}

/** True when the effective omp version meets `minVersion`. */
export function supportsOmpFeature(minVersion: string, session?: SessionController | null): boolean {
	const version = resolveOmpVersion(session);
	return typeof version === "string" && version.length > 0 && compareSemver(version, minVersion) >= 0;
}
