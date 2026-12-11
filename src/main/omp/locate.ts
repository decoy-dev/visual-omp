import { execFile } from "node:child_process";
import { resolve } from "node:path";
import type { OmpStatus } from "@shared/ipc";
import { userEnv } from "../env";
import { getPrefs } from "../prefs";
import { compareSemver } from "@shared/semver";
import { OmpRefusedError, ompStartError } from "./refused";
import { resolveExecutable } from "../services/executable";
import { writeDiagnostic } from "../services/diagnostics/events";

import { MAX_SUPPORTED_OMP_VERSION } from "@shared/ompUpdates";

/** Oldest omp supported by visual-omp's native interface and collab handling. */
export const MIN_OMP_VERSION = "18.15.0";
export { MAX_SUPPORTED_OMP_VERSION };

const INSTALL_COMMAND =
	process.platform === "win32" ? "irm https://omp.sh/install.ps1 | iex" : "curl -fsSL https://omp.sh/install | sh";

/** omp's version, or null when it ran and failed or printed none; rejects when it could not start. */
function readVersion(bin: string, env: NodeJS.ProcessEnv): Promise<string | null> {
	const { promise, resolve, reject } = Promise.withResolvers<string | null>();
	try {
		execFile(bin, ["--version"], { env, timeout: 15000, windowsHide: true }, (error, stdout) => {
			resolve(error ? null : (/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/.exec(stdout)?.[1] ?? null));
		});
	} catch (error) {
		reject(error);
	}
	return promise;
}

let cached: OmpStatus | null = null;
let cachedOverride: string | null | undefined;
let checking: { override: string | null; promise: Promise<OmpStatus> } | null = null;
const statusListeners = new Set<(status: OmpStatus) => void>();

/** Observe installed identity changes found by the app's existing status checks. */
export function onOmpStatusChange(listener: (status: OmpStatus) => void): void {
	statusListeners.add(listener);
}

function remember(status: OmpStatus, override: string | null): OmpStatus {
	const previous = cached;
	cached = status;
	cachedOverride = override;
	if (previous && (previous.path !== status.path || previous.version !== status.version)) {
		for (const listener of statusListeners) listener(status);
	}
	return status;
}
/** Several status checks at startup refresh at once, so the event log records a version only when it changes. */
let loggedVersion: string | null | undefined;

export function ompStatus(refresh = false): Promise<OmpStatus> {
	const override = getPrefs().ompPath;
	if (checking?.override === override) return checking.promise;
	if (cached && !refresh && override === cachedOverride) return Promise.resolve(cached);
	const check = {
		override,
		promise: readStatus(override).then(status => {
			// A path preference may change while the old executable is still answering.
			if (checking !== check || getPrefs().ompPath !== override) return ompStatus();
			return remember(status, override);
		}).finally(() => {
			if (checking === check) checking = null;
		}),
	};
	checking = check;
	return check.promise;
}

async function readStatus(override: string | null): Promise<OmpStatus> {
	const env = await userEnv();
	const path = override == null ? await resolveExecutable("omp", env) : resolve(override);
	const base = { minVersion: MIN_OMP_VERSION, installCommand: INSTALL_COMMAND, refused: false };
	if (!path) {
		return { ...base, found: false, path: null, version: null, supported: false, problem: "omp is not installed yet." };
	}
	let version: string | null = null;
	try {
		version = await readVersion(path, env);
	} catch (error) {
		const reason = await ompStartError(error, path);
		if (reason instanceof OmpRefusedError) {
			return { ...base, found: false, path, version: null, supported: false, refused: true, problem: reason.message };
		}
	}
	if (version !== loggedVersion) {
		loggedVersion = version;
		writeDiagnostic({ event: "omp-version", version });
	}
	if (!version) {
		return { ...base, found: false, path, version: null, supported: false, problem: `omp at ${path} did not start.` };
	}
	const supported = compareSemver(version, MIN_OMP_VERSION) >= 0;
	return {
		...base,
		found: true,
		path,
		version,
		supported,
		problem: supported ? null : `omp ${version} is too old. visual-omp needs ${MIN_OMP_VERSION} or newer.`,
	};
}

/** Resolved omp executable path; only the updater may run an unsupported version. */
export async function ompPath(options: { allowUnsupported?: boolean } = {}): Promise<string> {
	const status = await ompStatus();
	if (!status.found || !status.path || (!status.supported && !options.allowUnsupported)) {
		throw new Error(status.problem ?? "omp is not installed.");
	}
	return status.path;
}
