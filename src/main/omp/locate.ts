import { execFile } from "node:child_process";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { OmpStatus } from "@shared/ipc";
import { MAX_SUPPORTED_OMP_VERSION } from "@shared/ompUpdates";
import { compareSemver } from "@shared/semver";
import { userEnv } from "../env";
import { getPrefs } from "../prefs";
import { writeDiagnostic } from "../services/diagnostics/events";
import { resolveExecutable } from "../services/executable";
import { OmpRefusedError, ompStartError } from "./refused";

/** Oldest omp supported by visual-omp's native interface and collab handling. */
export const MIN_OMP_VERSION = "19.4.0";
export { MAX_SUPPORTED_OMP_VERSION };

const INSTALL_COMMAND =
	process.platform === "win32" ? "irm https://omp.sh/install.ps1 | iex" : "curl -fsSL https://omp.sh/install | sh";

interface BinaryCacheEntry {
	override: string | null;
	path: string;
	version: string;
	mtimeMs: number;
	size: number;
}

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
let cachedIsOptimistic = false;
let checking: { override: string | null; promise: Promise<OmpStatus> } | null = null;
let revalidating: { override: string | null; promise: Promise<OmpStatus> } | null = null;
let cacheDirOverride: string | null | undefined;
const statusListeners = new Set<(status: OmpStatus) => void>();

/** Override cache folder in tests; Electron resolves userData lazily at runtime. */
export function setOmpCacheDir(dir: string | null): void {
	cacheDirOverride = dir;
}

async function cacheFilePath(): Promise<string | null> {
	if (cacheDirOverride !== undefined) return cacheDirOverride ? join(cacheDirOverride, "omp-binary-cache.json") : null;
	if (!process.versions.electron) return null;
	try {
		const mod: unknown = await import("electron");
		const electronApp = mod && typeof mod === "object" && "app" in mod
			? (mod as { app?: { getPath?: (name: string) => string } }).app
			: undefined;
		const dir = electronApp?.getPath?.("userData");
		return typeof dir === "string" && dir.length > 0 ? join(dir, "omp-binary-cache.json") : null;
	} catch {
		return null;
	}
}

function buildOmpStatus(path: string, version: string): OmpStatus {
	const base = { minVersion: MIN_OMP_VERSION, installCommand: INSTALL_COMMAND, refused: false };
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

async function loadValidatedDiskCache(override: string | null): Promise<OmpStatus | null> {
	const file = await cacheFilePath();
	if (!file) return null;
	try {
		const raw: unknown = JSON.parse(await readFile(file, "utf8"));
		if (!raw || typeof raw !== "object") return null;
		const entry = raw as Partial<BinaryCacheEntry>;
		if (
			(entry.override !== null && typeof entry.override !== "string")
			|| typeof entry.path !== "string"
			|| !entry.path
			|| typeof entry.version !== "string"
			|| !entry.version
			|| typeof entry.mtimeMs !== "number"
			|| typeof entry.size !== "number"
		) {
			return null;
		}
		if (entry.override !== override) return null;
		const info = await stat(entry.path).catch(() => null);
		if (!info?.isFile() || info.mtimeMs !== entry.mtimeMs || info.size !== entry.size) return null;
		return buildOmpStatus(entry.path, entry.version);
	} catch {
		return null;
	}
}

async function saveDiskCache(override: string | null, status: OmpStatus): Promise<void> {
	const file = await cacheFilePath();
	if (!file || !status.found || !status.path || !status.version) return;
	try {
		const info = await stat(status.path).catch(() => null);
		if (!info?.isFile()) return;
		const entry: BinaryCacheEntry = {
			override,
			path: status.path,
			version: status.version,
			mtimeMs: info.mtimeMs,
			size: info.size,
		};
		await mkdir(dirname(file), { recursive: true });
		const temp = `${file}.tmp`;
		await writeFile(temp, `${JSON.stringify(entry)}\n`, "utf8");
		await rename(temp, file);
	} catch {
		// Cache persistence is best-effort only.
	}
}

/** Observe installed identity changes found by the app's existing status checks. */
export function onOmpStatusChange(listener: (status: OmpStatus) => void): void {
	statusListeners.add(listener);
}

function remember(status: OmpStatus, override: string | null, optimistic: boolean): OmpStatus {
	const previous = cached;
	cached = status;
	cachedOverride = override;
	cachedIsOptimistic = optimistic;
	if (previous && (previous.path !== status.path || previous.version !== status.version)) {
		for (const listener of statusListeners) listener(status);
	}
	return status;
}

/** Several status checks at startup refresh at once, so the event log records a version only when it changes. */
let loggedVersion: string | null | undefined;

function startBackgroundRevalidation(override: string | null): Promise<OmpStatus> {
	if (revalidating?.override === override) return revalidating.promise;
	const task = {
		override,
		promise: new Promise<void>(resolveDelay => {
			const timer = setTimeout(resolveDelay, 0);
			timer.unref?.();
		}).then(async () => {
			if (revalidating !== task || getPrefs().ompPath !== override) return ompStatus();
			const status = await readStatus(override, false);
			if (revalidating !== task || getPrefs().ompPath !== override) return ompStatus();
			const updated = remember(status, override, false);
			await saveDiskCache(override, updated);
			return updated;
		}).finally(() => {
			if (revalidating === task) revalidating = null;
		}),
	};
	revalidating = task;
	return task.promise;
}

export function ompStatus(refresh = false): Promise<OmpStatus> {
	const override = getPrefs().ompPath;
	if (checking?.override === override) return checking.promise;
	if (cached && !refresh && override === cachedOverride) return Promise.resolve(cached);
	if (!refresh) {
		async function checkOptimisticOrLive(): Promise<OmpStatus> {
			const optimistic = await loadValidatedDiskCache(override);
			if (checking !== check || getPrefs().ompPath !== override) return ompStatus();
			if (optimistic) {
				const remembered = remember(optimistic, override, true);
				void startBackgroundRevalidation(override);
				return remembered;
			}
			const live = await readStatus(override, false);
			if (checking !== check || getPrefs().ompPath !== override) return ompStatus();
			const remembered = remember(live, override, false);
			await saveDiskCache(override, remembered);
			return remembered;
		}
		const check = {
			override,
			promise: checkOptimisticOrLive().finally(() => {
				if (checking === check) checking = null;
			}),
		};
		checking = check;
		return check.promise;
	}
	revalidating = null;
	const check = {
		override,
		promise: readStatus(override, true).then(async status => {
			// A path preference may change while the old executable is still answering.
			if (checking !== check || getPrefs().ompPath !== override) return ompStatus();
			const remembered = remember(status, override, false);
			await saveDiskCache(override, remembered);
			return remembered;
		}).finally(() => {
			if (checking === check) checking = null;
		}),
	};
	checking = check;
	return check.promise;
}

async function readStatus(override: string | null, retryEnvIfFallback: boolean): Promise<OmpStatus> {
	const env = await userEnv(retryEnvIfFallback ? { retryIfFallback: true } : undefined);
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
	return buildOmpStatus(path, version);
}

/** Resolved omp executable path; only the updater may run an unsupported version. */
export async function ompPath(options: { allowUnsupported?: boolean } = {}): Promise<string> {
	await userEnv();
	let status = await ompStatus();
	const override = getPrefs().ompPath;
	if (cachedIsOptimistic && revalidating?.override === override) {
		status = await revalidating.promise;
	} else if (cachedIsOptimistic) {
		status = await ompStatus(true);
	}
	if (!status.found || !status.path || (!status.supported && !options.allowUnsupported)) {
		throw new Error(status.problem ?? "omp is not installed.");
	}
	return status.path;
}
