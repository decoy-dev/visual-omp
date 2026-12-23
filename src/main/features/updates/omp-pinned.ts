/**
 * Resolves the active omp installation method and installs an exact supported omp version when
 * upstream omp has moved past `MAX_SUPPORTED_OMP_VERSION`.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, lstat, open, readdir, readlink, realpath, rename, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, posix, win32 } from "node:path";
import { resolveExecutable } from "../../services/executable";
import {
	MAX_BUILD_MANIFEST_BYTES,
	MAX_BUILD_MANIFEST_SIGNATURE_BYTES,
	NIX_STORE_DIR,
	OMP_HOMEBREW_FORMULA,
	OMP_MISE_TOOL,
	STENCIL_RELEASE_KEYS,
	buildPinnedBunInstallArgs,
	buildPinnedMiseUseArgs,
	buildPinnedNpmInstallArgs,
	bunShimMarkerPath,
	classifyOmpInstallTarget,
	isMuslLinuxOutput,
	isStaleBinaryArtifact,
	isWindowsScriptLauncherPath,
	parseOmpBuildAnswer,
	resolveBunGlobalNodeModulesDir,
	resolveNpmGlobalNodeModulesDir,
	resolveNpmRegistry,
	resolveOmpBuildHost,
	resolveOmpBuildOrigin,
	verifyOmpBuildManifest,
	type OmpBuildHost,
	type PinnedOmpTarget,
} from "../../services/omp-pinned";

const PROBE_TIMEOUT_MS = 10_000;
const METADATA_TIMEOUT_MS = 30_000;
const MAX_BUILD_ANSWER_BYTES = 64 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;
const VERIFY_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;
const SEMVER_IN_OUTPUT_RE = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/;

let attemptSeq = 0;

export interface ProbeResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface PinnedOmpDeps {
	platform?: NodeJS.Platform;
	arch?: string;
	homeDir?: string;
	tempDir?: string;
	fetchImpl?: typeof fetch;
	manifestKeys?: readonly string[];
	allowInsecureHttp?: boolean;
	resolveExe?: (command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => Promise<string | null>;
	runProbe?: (file: string, args: string[], options: { env: NodeJS.ProcessEnv; cwd?: string; timeoutMs: number }) => Promise<ProbeResult>;
	fileExists?: (path: string) => Promise<boolean>;
	statFile?: (path: string) => Promise<{ isFile(): boolean } | null>;
	lstatPath?: (path: string) => Promise<{ isFile(): boolean; isSymbolicLink(): boolean } | null>;
	readLink?: (path: string) => Promise<string | null>;
	realPath?: (path: string) => Promise<string | undefined>;
}

export type PinnedOmpPlan =
	| {
		kind: "command";
		method: "bun" | "npm" | "mise";
		file: string;
		argv: string[];
		env: NodeJS.ProcessEnv;
		cwd: string;
		displayArgs: string[];
		summary: string;
	}
	| {
		kind: "binary";
		method: "binary";
		targetPath: string;
		version: string;
		removeBunShimMarker: boolean;
		validateExistingTarget?: boolean;
		displayArgs: string[];
	};

function defaultRunProbe(
	file: string,
	args: string[],
	options: { env: NodeJS.ProcessEnv; cwd?: string; timeoutMs: number },
): Promise<ProbeResult> {
	return new Promise(resolve => {
		try {
			execFile(
				file,
				args,
				{ env: options.env, cwd: options.cwd, timeout: options.timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true },
				(error, stdout, stderr) => {
					const errCode = error && typeof error === "object" && "code" in error && typeof error.code === "number"
						? error.code
						: error
							? 1
							: 0;
					resolve({ code: errCode, stdout: stdout ?? "", stderr: stderr ?? "" });
				},
			);
		} catch (error) {
			resolve({ code: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) });
		}
	});
}

function defaultExists(path: string): Promise<boolean> {
	return access(path).then(() => true, () => false);
}

function envValue(env: Readonly<Record<string, string | undefined>>, name: string, platform: NodeJS.Platform): string | undefined {
	if (platform !== "win32") return env[name];
	const upper = name.toUpperCase();
	const keys = Object.keys(env).sort().filter(entry => entry.toUpperCase() === upper);
	for (const key of keys) {
		const value = env[key];
		if (value !== undefined && value !== "") return value;
	}
	return keys[0] === undefined ? undefined : env[keys[0]];
}

function isPathInside(filePath: string, dirPath: string, platform: NodeJS.Platform, realMap: Map<string, string | undefined>): boolean {
	const pathMod = platform === "win32" ? win32 : posix;
	const normalize = (value: string) => {
		const resolved = pathMod.resolve(value);
		return platform === "win32" ? resolved.toLowerCase() : resolved;
	};
	const rel = pathMod.relative(normalize(dirPath), normalize(filePath));
	if (rel !== "" && rel !== ".." && !rel.startsWith(`..${pathMod.sep}`) && !pathMod.isAbsolute(rel)) return true;
	const dirReal = realMap.get(pathMod.resolve(dirPath));
	if (!dirReal) return false;
	const resolvedFile = pathMod.resolve(filePath);
	const fileReal = realMap.get(resolvedFile);
	if (fileReal) {
		const realRel = pathMod.relative(normalize(dirReal), normalize(fileReal));
		if (realRel !== "" && realRel !== ".." && !realRel.startsWith(`..${pathMod.sep}`) && !pathMod.isAbsolute(realRel)) return true;
	}
	const fileDirReal = realMap.get(pathMod.dirname(resolvedFile));
	if (!fileDirReal) return false;
	const parentRel = pathMod.relative(normalize(dirReal), normalize(pathMod.join(fileDirReal, pathMod.basename(resolvedFile))));
	return parentRel !== "" && parentRel !== ".." && !parentRel.startsWith(`..${pathMod.sep}`) && !pathMod.isAbsolute(parentRel);
}

async function resolveRealMap(paths: Iterable<string>, realPathFn: (path: string) => Promise<string | undefined>): Promise<Map<string, string | undefined>> {
	const map = new Map<string, string | undefined>();
	const unique = [...new Set(paths)];
	await Promise.all(unique.map(async candidate => {
		map.set(candidate, await realPathFn(candidate));
	}));
	return map;
}

function miseDataDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, homeDir: string): string | undefined {
	const override = envValue(env, "MISE_DATA_DIR", platform);
	if (override) return override;
	if (platform === "win32") {
		const localAppData = envValue(env, "LOCALAPPDATA", platform);
		return localAppData ? win32.join(localAppData, "mise") : undefined;
	}
	const xdgData = envValue(env, "XDG_DATA_HOME", platform);
	return posix.join(xdgData || posix.join(homeDir, ".local", "share"), "mise");
}

function isRuntimeBinDir(
	binDir: string,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	resolveExe: NonNullable<PinnedOmpDeps["resolveExe"]>,
): Promise<boolean> {
	const scopedEnv: NodeJS.ProcessEnv = platform === "win32" ? { ...env, Path: binDir, PATH: binDir } : { ...env, PATH: binDir };
	return Promise.all([
		resolveExe("npm", scopedEnv, platform),
		resolveExe("bun", scopedEnv, platform),
	]).then(([npmExe, bunExe]) => Boolean(npmExe || bunExe));
}

async function detectMiseTool(
	ompBin: string,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	homeDir: string,
	cwd: string,
	resolveExe: NonNullable<PinnedOmpDeps["resolveExe"]>,
	runProbe: NonNullable<PinnedOmpDeps["runProbe"]>,
	realPathFn: NonNullable<PinnedOmpDeps["realPath"]>,
): Promise<string | undefined> {
	const dataDir = miseDataDir(env, platform, homeDir);
	if (!dataDir) return undefined;
	const pathMod = platform === "win32" ? win32 : posix;
	const shimsDir = pathMod.join(dataDir, "shims");
	const installsDir = envValue(env, "MISE_INSTALLS_DIR", platform) ?? pathMod.join(dataDir, "installs");
	const realMap = await resolveRealMap(
		[pathMod.resolve(ompBin), pathMod.dirname(pathMod.resolve(ompBin)), pathMod.resolve(shimsDir), pathMod.resolve(installsDir)],
		realPathFn,
	);
	const isShim = isPathInside(ompBin, shimsDir, platform, realMap);
	const inInstalls = isPathInside(ompBin, installsDir, platform, realMap);
	if (!isShim && !inInstalls) return undefined;
	const miseExe = await resolveExe("mise", env, platform);
	if (!miseExe) return undefined;
	let launcher = ompBin;
	if (isShim) {
		const which = await runProbe(miseExe, ["which", "omp"], { env, cwd, timeoutMs: PROBE_TIMEOUT_MS });
		const resolved = which.code === 0 ? which.stdout.trim() : "";
		if (resolved) launcher = resolved;
	}
	const launcherRealMap = await resolveRealMap(
		[pathMod.resolve(launcher), pathMod.dirname(pathMod.resolve(launcher)), pathMod.resolve(shimsDir)],
		realPathFn,
	);
	if (!isPathInside(launcher, shimsDir, platform, launcherRealMap) && (await isRuntimeBinDir(pathMod.dirname(launcher), env, platform, resolveExe))) {
		return undefined;
	}
	const pluginResult = await runProbe(miseExe, ["which", "omp", "--plugin"], { env, cwd, timeoutMs: PROBE_TIMEOUT_MS });
	const active = pluginResult.code === 0 ? pluginResult.stdout.trim() : "";
	if (isShim) return active || OMP_MISE_TOOL;
	if (!active) return undefined;
	const binPathsResult = await runProbe(miseExe, ["bin-paths", active], { env, cwd, timeoutMs: PROBE_TIMEOUT_MS });
	if (binPathsResult.code !== 0) return undefined;
	const dirs = binPathsResult.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
	const dirsRealMap = await resolveRealMap(
		[pathMod.resolve(ompBin), pathMod.dirname(pathMod.resolve(ompBin)), ...dirs.map(dir => pathMod.resolve(dir))],
		realPathFn,
	);
	return dirs.some(dir => isPathInside(ompBin, dir, platform, dirsRealMap)) ? active : undefined;
}

async function resolveSiblingExecutable(
	ompBin: string,
	name: string,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	resolveExe: NonNullable<PinnedOmpDeps["resolveExe"]>,
	fileExists: NonNullable<PinnedOmpDeps["fileExists"]>,
): Promise<string | null> {
	const found = await resolveExe(name, env, platform);
	if (found) return found;
	const pathMod = platform === "win32" ? win32 : posix;
	const sibling = pathMod.join(pathMod.dirname(ompBin), platform === "win32" ? `${name}.exe` : name);
	return (await fileExists(sibling)) ? sibling : null;
}

function fullyAbsoluteWindows(value: string): boolean {
	return /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(value);
}

/**
 * Resolves npm so child spawning always uses `shell: false`. On Windows, pairs `npm.cmd` with a
 * sibling `node.exe` (or `node.exe` on PATH) and `node_modules/npm/bin/npm-cli.js`.
 */
export async function resolveNpmRunner(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	deps: Pick<PinnedOmpDeps, "resolveExe" | "fileExists"> = {},
): Promise<{ file: string; prefixArgs: string[] } | null> {
	const resolveExe = deps.resolveExe ?? resolveExecutable;
	const fileExists = deps.fileExists ?? defaultExists;
	const direct = await resolveExe("npm", env, platform);
	// On Windows, resolveExecutable can return the extensionless `npm` shell script sitting beside
	// `npm.cmd`, which spawn(..., { shell: false }) cannot execute.
	if (direct && (platform !== "win32" || /\.(?:exe|com)$/i.test(direct))) {
		return { file: direct, prefixArgs: [] };
	}
	if (platform !== "win32") return null;
	const pathEnv = envValue(env, "PATH", "win32") ?? "";
	const dirs = pathEnv.split(win32.delimiter);
	for (let dir of dirs) {
		if (dir.startsWith('"') && dir.endsWith('"')) dir = dir.slice(1, -1);
		if (!fullyAbsoluteWindows(dir)) continue;
		const cmdPath = win32.join(dir, "npm.cmd");
		if (!(await fileExists(cmdPath))) continue;
		const cliPath = win32.join(dir, "node_modules", "npm", "bin", "npm-cli.js");
		if (!(await fileExists(cliPath))) continue;
		const siblingNode = win32.join(dir, "node.exe");
		const nodeExe = (await fileExists(siblingNode)) ? siblingNode : await resolveExe("node", env, "win32");
		if (nodeExe) return { file: nodeExe, prefixArgs: [cliPath] };
	}
	return null;
}

export async function resolvePinnedOmpTarget(
	ompBin: string,
	env: NodeJS.ProcessEnv,
	deps: PinnedOmpDeps = {},
): Promise<PinnedOmpTarget> {
	const platform = deps.platform ?? process.platform;
	const homeDir = deps.homeDir ?? homedir();
	const cwd = deps.tempDir ?? tmpdir();
	const resolveExe = deps.resolveExe ?? resolveExecutable;
	const runProbe = deps.runProbe ?? defaultRunProbe;
	const fileExists = deps.fileExists ?? defaultExists;
	const lstatPath = deps.lstatPath ?? (target => lstat(target).catch(() => null));
	const readLink = deps.readLink ?? (target => readlink(target).catch(() => null));
	const realPathFn = deps.realPath ?? (target => realpath(target).catch(() => undefined));
	const pathMod = platform === "win32" ? win32 : posix;

	const miseTool = await detectMiseTool(ompBin, env, platform, homeDir, cwd, resolveExe, runProbe, realPathFn);
	if (miseTool) return { method: "mise", tool: miseTool };

	const statInfo = await lstatPath(ompBin);
	const ompIsSymlink = Boolean(statInfo?.isSymbolicLink());
	const ompIsRegularFile = Boolean(statInfo?.isFile() && !ompIsSymlink);
	const bunShimMarker = platform === "win32" && (await fileExists(bunShimMarkerPath(ompBin, platform)));

	let ompLinkTarget: string | undefined;
	let ompRealpath: string | undefined;
	if (ompIsSymlink) {
		const rawTarget = await readLink(ompBin);
		if (rawTarget) {
			const linkDir = pathMod.dirname(ompBin);
			const linkDirReal = (await realPathFn(linkDir)) ?? linkDir;
			ompLinkTarget = pathMod.resolve(linkDirReal, rawTarget);
		}
		ompRealpath = await realPathFn(ompBin);
	}

	let homebrewPrefix: string | undefined;
	if (platform !== "win32") {
		const brewExe = await resolveExe("brew", env, platform);
		if (brewExe) {
			for (const formula of [OMP_HOMEBREW_FORMULA, "omp"]) {
				const result = await runProbe(brewExe, ["--prefix", formula], { env, cwd, timeoutMs: PROBE_TIMEOUT_MS });
				if (result.code === 0 && result.stdout.trim()) {
					homebrewPrefix = result.stdout.trim();
					break;
				}
			}
		}
	}

	const isWindowsScriptLauncher = isWindowsScriptLauncherPath(ompBin, platform);
	const launcherExtension = pathMod.extname(ompBin).toLowerCase();
	const isWindowsManagedLauncher = platform === "win32" && (isWindowsScriptLauncher || launcherExtension === "" || bunShimMarker);
	const isStandaloneRegularFile = ompIsRegularFile && !isWindowsManagedLauncher;

	let bunBinDir: string | undefined;
	let npmBinDir: string | undefined;
	if (!isStandaloneRegularFile) {
		const bunExe = await resolveSiblingExecutable(ompBin, "bun", env, platform, resolveExe, fileExists);
		if (bunExe) {
			const res = await runProbe(bunExe, ["pm", "bin", "-g"], { env, cwd, timeoutMs: PROBE_TIMEOUT_MS });
			if (res.code === 0 && res.stdout.trim()) bunBinDir = res.stdout.trim();
		}
		const npmRunner = await resolveNpmRunner(env, platform, { resolveExe, fileExists });
		if (npmRunner) {
			const res = await runProbe(npmRunner.file, [...npmRunner.prefixArgs, "prefix", "-g"], { env, cwd, timeoutMs: PROBE_TIMEOUT_MS });
			if (res.code === 0 && res.stdout.trim()) {
				const prefix = res.stdout.trim();
				npmBinDir = platform === "win32" ? prefix : posix.join(prefix, "bin");
			}
		}
	}

	const bunGlobalDir = envValue(env, "BUN_INSTALL_GLOBAL_DIR", platform);
	const bunNodeModulesDir = resolveBunGlobalNodeModulesDir({ globalDir: bunGlobalDir, globalBinDir: bunBinDir }, platform);
	const npmNodeModulesDir = resolveNpmGlobalNodeModulesDir(npmBinDir, platform);

	const candidates = [
		pathMod.resolve(ompBin),
		pathMod.dirname(pathMod.resolve(ompBin)),
		...(platform !== "win32" ? [posix.resolve(NIX_STORE_DIR)] : []),
		...(homebrewPrefix && platform !== "win32" ? [posix.resolve(posix.join(homebrewPrefix, "bin"))] : []),
		...(bunBinDir ? [pathMod.resolve(bunBinDir)] : []),
		...(bunNodeModulesDir ? [pathMod.resolve(bunNodeModulesDir)] : []),
		...(npmBinDir ? [pathMod.resolve(npmBinDir)] : []),
		...(npmNodeModulesDir ? [pathMod.resolve(npmNodeModulesDir)] : []),
	];
	const realMap = await resolveRealMap(candidates, realPathFn);

	return classifyOmpInstallTarget({
		platform,
		ompPath: ompBin,
		ompRealpath,
		ompIsRegularFile,
		ompIsSymlink,
		ompLinkTarget,
		bunShimMarker,
		bunBinDir,
		bunGlobalDir,
		npmBinDir,
		homebrewPrefix,
		miseTool,
		realpath: candidate => realMap.get(candidate),
	});
}

function withEnvOverride(env: NodeJS.ProcessEnv, key: string, value: string, platform: NodeJS.Platform): NodeJS.ProcessEnv {
	if (platform !== "win32") return { ...env, [key]: value };
	const upper = key.toUpperCase();
	const next: NodeJS.ProcessEnv = {};
	for (const [entryKey, entryValue] of Object.entries(env)) {
		if (entryKey.toUpperCase() !== upper) next[entryKey] = entryValue;
	}
	next[key] = value;
	return next;
}

export async function planPinnedOmpUpdate(input: {
	ompBin: string;
	targetVersion: string;
	latestVersion: string | null;
	env: NodeJS.ProcessEnv;
	deps?: PinnedOmpDeps;
}): Promise<PinnedOmpPlan> {
	const deps = input.deps ?? {};
	const platform = deps.platform ?? process.platform;
	const arch = deps.arch ?? process.arch;
	const cwd = deps.tempDir ?? tmpdir();
	const resolveExe = deps.resolveExe ?? resolveExecutable;
	const runProbe = deps.runProbe ?? defaultRunProbe;
	const fileExists = deps.fileExists ?? defaultExists;

	const target = await resolvePinnedOmpTarget(input.ompBin, input.env, deps);
	const newerLabel = input.latestVersion ? `omp ${input.latestVersion}` : "the latest omp release";

	if (target.method === "nix") {
		throw new Error(
			`This omp installation is in ${NIX_STORE_DIR} and cannot be pinned to ${input.targetVersion} automatically. Update it through Nix, or update visual-omp first for ${newerLabel}.`,
		);
	}
	if (target.method === "brew") {
		throw new Error(
			`Homebrew only installs the newest omp release (${newerLabel}), which this version of visual-omp does not support yet. Update visual-omp first, or switch to the standalone omp installer to install ${input.targetVersion}.`,
		);
	}
	if (target.method === "mise") {
		const miseExe = await resolveExe("mise", input.env, platform);
		if (!miseExe) throw new Error(`Could not find mise to install omp ${input.targetVersion}.`);
		const argv = buildPinnedMiseUseArgs({ tool: target.tool, version: input.targetVersion });
		return {
			kind: "command",
			method: "mise",
			file: miseExe,
			argv,
			env: withEnvOverride(input.env, "MISE_MINIMUM_RELEASE_AGE", "0s", platform),
			cwd,
			displayArgs: ["mise", ...argv],
			summary: `Installing omp ${input.targetVersion} with mise (the newest upstream release requires a newer visual-omp).\n`,
		};
	}
	if (target.method === "bun") {
		const bunExe = await resolveSiblingExecutable(input.ompBin, "bun", input.env, platform, resolveExe, fileExists);
		if (!bunExe) throw new Error(`Could not find bun to install omp ${input.targetVersion}.`);
		const help = await runProbe(bunExe, ["install", "--help"], { env: input.env, cwd, timeoutMs: PROBE_TIMEOUT_MS });
		const supportsReleaseAgeOverride = help.code === 0 && /--minimum-release-age\b/.test(`${help.stdout}\n${help.stderr}`);
		const argv = buildPinnedBunInstallArgs({
			version: input.targetVersion,
			platform,
			arch,
			registry: resolveNpmRegistry(input.env, platform),
			supportsReleaseAgeOverride,
		});
		return {
			kind: "command",
			method: "bun",
			file: bunExe,
			argv,
			env: input.env,
			cwd,
			displayArgs: ["bun", ...argv],
			summary: `Installing omp ${input.targetVersion} with bun (the newest upstream release requires a newer visual-omp).\n`,
		};
	}
	if (target.method === "npm") {
		const npmRunner = await resolveNpmRunner(input.env, platform, { resolveExe, fileExists });
		if (!npmRunner) throw new Error(`Could not find npm to install omp ${input.targetVersion}.`);
		const probe = await runProbe(npmRunner.file, [...npmRunner.prefixArgs, "config", "get", "min-release-age"], {
			env: input.env,
			cwd,
			timeoutMs: PROBE_TIMEOUT_MS,
		});
		const supportsReleaseAgeOverride = probe.code === 0 && probe.stdout.trim() !== "undefined";
		const npmArgs = buildPinnedNpmInstallArgs({
			version: input.targetVersion,
			platform,
			arch,
			registry: resolveNpmRegistry(input.env, platform),
		});
		return {
			kind: "command",
			method: "npm",
			file: npmRunner.file,
			argv: [...npmRunner.prefixArgs, ...npmArgs],
			env: supportsReleaseAgeOverride ? withEnvOverride(input.env, "npm_config_min_release_age", "0", platform) : input.env,
			cwd,
			displayArgs: ["npm", ...npmArgs],
			summary: `Installing omp ${input.targetVersion} with npm (the newest upstream release requires a newer visual-omp).\n`,
		};
	}
	return {
		kind: "binary",
		method: "binary",
		targetPath: target.path,
		version: input.targetVersion,
		removeBunShimMarker: target.removeBunShimMarker,
		...(target.validateExistingTarget ? { validateExistingTarget: true } : {}),
		displayArgs: ["install", "--binary", "--ref", `v${input.targetVersion}`],
	};
}

function parseAllowedUrl(raw: string, base: URL | undefined, allowInsecureHttp: boolean): URL {
	let parsed: URL;
	try {
		parsed = new URL(raw, base);
	} catch {
		throw new Error(`Invalid URL: ${raw}`);
	}
	const allowed = parsed.protocol === "https:" || (allowInsecureHttp && parsed.protocol === "http:");
	if (!allowed || parsed.username || parsed.password) {
		throw new Error(`Blocked redirect or URL: ${parsed.origin}`);
	}
	return parsed;
}

async function fetchWithValidatedRedirects(
	rawUrl: string,
	options: {
		fetchImpl: typeof fetch;
		allowInsecureHttp: boolean;
		timeoutMs: number;
		accept?: string;
	},
): Promise<Response> {
	let current = parseAllowedUrl(rawUrl, undefined, options.allowInsecureHttp);
	const signal = AbortSignal.timeout(options.timeoutMs);
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const response = await options.fetchImpl(current, {
			redirect: "manual",
			signal,
			headers: options.accept ? { Accept: options.accept } : undefined,
		});
		if (response.status < 300 || response.status >= 400) return response;
		const location = response.headers.get("location");
		await response.body?.cancel();
		if (!location) throw new Error(`Redirect from ${current.origin} did not include a Location header.`);
		current = parseAllowedUrl(location, current, options.allowInsecureHttp);
	}
	throw new Error("The omp download redirected too many times.");
}

async function readCappedBytes(response: Response, maxBytes: number, label: string): Promise<Uint8Array> {
	if (!response.ok || !response.body) {
		await response.body?.cancel();
		throw new Error(`${label} returned ${response.status} ${response.statusText}.`);
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel();
				throw new Error(`${label} exceeded the ${maxBytes}-byte safety limit.`);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks, total);
}

async function detectBuildHost(
	platform: NodeJS.Platform,
	arch: string,
	env: NodeJS.ProcessEnv,
	deps: PinnedOmpDeps,
): Promise<OmpBuildHost> {
	if (platform !== "linux") return resolveOmpBuildHost(platform, arch, false);
	const fileExists = deps.fileExists ?? defaultExists;
	const runProbe = deps.runProbe ?? defaultRunProbe;
	const alpine = await fileExists("/etc/alpine-release");
	const ldd = alpine ? { code: 0, stdout: "", stderr: "" } : await runProbe("ldd", ["--version"], { env, timeoutMs: PROBE_TIMEOUT_MS });
	return resolveOmpBuildHost(platform, arch, isMuslLinuxOutput(alpine, `${ldd.stdout}\n${ldd.stderr}`));
}

async function sweepStaleArtifacts(targetPath: string, excludePath: string, platform: NodeJS.Platform): Promise<void> {
	const dir = dirname(targetPath);
	const base = basename(targetPath);
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	const now = Date.now();
	for (const entry of entries) {
		if (!entry.isFile() || !isStaleBinaryArtifact(base, entry.name, platform)) continue;
		const fullPath = join(dir, entry.name);
		if (fullPath === excludePath) continue;
		const info = await stat(fullPath).catch(() => null);
		if (!info || now - info.mtimeMs < DOWNLOAD_TIMEOUT_MS) continue;
		await rm(fullPath, { force: true }).catch(() => {});
	}
}

async function isShebangScript(path: string): Promise<boolean> {
	let handle: Awaited<ReturnType<typeof open>> | null = null;
	try {
		handle = await open(path, constants.O_RDONLY);
		const header = Buffer.alloc(2);
		const { bytesRead } = await handle.read(header, 0, 2, 0);
		return bytesRead === 2 && header[0] === 0x23 && header[1] === 0x21;
	} catch {
		return false;
	} finally {
		await handle?.close().catch(() => {});
	}
}

async function validateExistingBinaryTarget(
	targetPath: string,
	validateExistingTarget: boolean,
	env: NodeJS.ProcessEnv,
	lstatPath: NonNullable<PinnedOmpDeps["lstatPath"]>,
	runProbe: NonNullable<PinnedOmpDeps["runProbe"]>,
): Promise<boolean> {
	const existing = await lstatPath(targetPath);
	if (!existing) return false;
	if (existing.isSymbolicLink()) {
		throw new Error(`Refusing to replace symbolic link at ${targetPath} during pinned omp update.`);
	}
	if (!existing.isFile()) {
		throw new Error(`Refusing to replace non-file target at ${targetPath} during pinned omp update.`);
	}
	if (!validateExistingTarget) return true;
	if (await isShebangScript(targetPath)) {
		throw new Error(`Refusing to replace script wrapper at ${targetPath} during pinned omp update.`);
	}
	const probe = await runProbe(targetPath, ["--version"], { env, timeoutMs: VERIFY_TIMEOUT_MS });
	const reported = probe.code === 0 ? SEMVER_IN_OUTPUT_RE.exec(probe.stdout)?.[1] ?? null : null;
	if (!reported) {
		throw new Error(`Refusing to replace ${targetPath}: it did not report a valid omp version before update.`);
	}
	return true;
}

async function cancelResponses(responses: Iterable<Response | undefined>): Promise<void> {
	await Promise.all(
		[...responses].map(response => response?.body?.cancel().catch(() => {})),
	);
}

export async function runPinnedBinaryInstall(input: {
	targetPath: string;
	version: string;
	removeBunShimMarker: boolean;
	validateExistingTarget?: boolean;
	env: NodeJS.ProcessEnv;
	onOutput: (stream: "stdout" | "stderr", data: string) => void;
	deps?: PinnedOmpDeps;
}): Promise<number> {
	const deps = input.deps ?? {};
	const platform = deps.platform ?? process.platform;
	const arch = deps.arch ?? process.arch;
	const fetchImpl = deps.fetchImpl ?? fetch;
	const allowInsecureHttp = deps.allowInsecureHttp === true;
	const manifestKeys = deps.manifestKeys ?? STENCIL_RELEASE_KEYS;
	const runProbe = deps.runProbe ?? defaultRunProbe;
	const lstatPath = deps.lstatPath ?? (target => lstat(target).catch(() => null));

	const attempt = `${Date.now()}.${process.pid}.${attemptSeq++}`;
	const tempPath = `${input.targetPath}.${attempt}.new`;
	const backupPath = `${input.targetPath}.${attempt}.bak`;
	let tempCreated = false;
	let backupReady = false;

	try {
		await validateExistingBinaryTarget(
			input.targetPath,
			input.validateExistingTarget === true,
			input.env,
			lstatPath,
			runProbe,
		);
		const host = await detectBuildHost(platform, arch, input.env, deps);
		const origin = resolveOmpBuildOrigin(input.env, allowInsecureHttp, platform);
		input.onOutput("stdout", `Fetching omp ${input.version} (${host.target}) because the newest upstream release requires a newer visual-omp.\n`);

		const apiUrl = `${origin}/api/products/omp/versions/${encodeURIComponent(input.version)}/${host.target}`;
		const manifestBase = `${origin}/web/omp/${encodeURIComponent(input.version)}`;
		const fetched = await Promise.allSettled([
			fetchWithValidatedRedirects(apiUrl, { fetchImpl, allowInsecureHttp, timeoutMs: METADATA_TIMEOUT_MS, accept: "application/json" }),
			fetchWithValidatedRedirects(`${manifestBase}/omp-build-manifest.txt`, { fetchImpl, allowInsecureHttp, timeoutMs: METADATA_TIMEOUT_MS }),
			fetchWithValidatedRedirects(`${manifestBase}/omp-build-manifest.txt.sig`, { fetchImpl, allowInsecureHttp, timeoutMs: METADATA_TIMEOUT_MS }),
		]);
		const firstRejected = fetched.find((result): result is PromiseRejectedResult => result.status === "rejected");
		if (firstRejected) {
			await cancelResponses(fetched.map(result => (result.status === "fulfilled" ? result.value : undefined)));
			throw firstRejected.reason;
		}
		const [apiResponse, manifestResponse, signatureResponse] = fetched.map(
			result => (result as PromiseFulfilledResult<Response>).value,
		) as [Response, Response, Response];

		const bodies = await Promise.allSettled([
			readCappedBytes(apiResponse, MAX_BUILD_ANSWER_BYTES, "Build service answer"),
			readCappedBytes(manifestResponse, MAX_BUILD_MANIFEST_BYTES, "Signed manifest"),
			readCappedBytes(signatureResponse, MAX_BUILD_MANIFEST_SIGNATURE_BYTES, "Signed manifest signature"),
		]);
		const firstBodyFailure = bodies.find((result): result is PromiseRejectedResult => result.status === "rejected");
		if (firstBodyFailure) {
			await cancelResponses([apiResponse, manifestResponse, signatureResponse]);
			throw firstBodyFailure.reason;
		}
		const [apiBytes, manifestBytes, signatureBytes] = bodies.map(
			result => (result as PromiseFulfilledResult<Uint8Array>).value,
		) as [Uint8Array, Uint8Array, Uint8Array];
		let parsedJson: unknown;
		try {
			parsedJson = JSON.parse(Buffer.from(apiBytes).toString("utf8"));
		} catch {
			throw new Error(`Build service returned invalid JSON for omp ${input.version} (${host.target}).`);
		}
		const answer = parseOmpBuildAnswer(parsedJson, input.version, host, allowInsecureHttp);
		const manifest = verifyOmpBuildManifest(manifestBytes, signatureBytes, input.version, host, manifestKeys);
		input.onOutput("stdout", `Verified signed manifest for omp ${manifest.version}.\n`);

		const downloadResponse = await fetchWithValidatedRedirects(answer.download, {
			fetchImpl,
			allowInsecureHttp,
			timeoutMs: DOWNLOAD_TIMEOUT_MS,
		});
		if (!downloadResponse.ok || !downloadResponse.body) {
			await downloadResponse.body?.cancel();
			throw new Error(`Downloading ${manifest.file.name} returned ${downloadResponse.status} ${downloadResponse.statusText}.`);
		}

		const handle = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o700);
		tempCreated = true;
		const hash = createHash("sha256");
		let written = 0;
		const reader = downloadResponse.body.getReader();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value || value.byteLength === 0) continue;
				written += value.byteLength;
				if (written > manifest.file.size) {
					await reader.cancel();
					throw new Error(`Download for ${manifest.file.name} exceeded the signed manifest size (${manifest.file.size} bytes).`);
				}
				hash.update(value);
				let offset = 0;
				while (offset < value.byteLength) {
					const { bytesWritten } = await handle.write(value, offset, value.byteLength - offset);
					offset += bytesWritten;
				}
			}
		} finally {
			reader.releaseLock();
			await handle.close();
		}

		if (written !== manifest.file.size) {
			throw new Error(`Download for ${manifest.file.name} was ${written} bytes; expected ${manifest.file.size} bytes.`);
		}
		const actualSha = hash.digest("hex");
		if (actualSha !== manifest.file.sha256) {
			throw new Error(`Checksum mismatch for ${manifest.file.name}: expected ${manifest.file.sha256}, got ${actualSha}.`);
		}
		if (platform !== "win32") await chmod(tempPath, 0o755);

		const existsNow = await validateExistingBinaryTarget(
			input.targetPath,
			input.validateExistingTarget === true,
			input.env,
			lstatPath,
			runProbe,
		);
		input.onOutput("stdout", `Installing omp ${manifest.version} to ${input.targetPath}...\n`);
		if (existsNow) {
			await rename(input.targetPath, backupPath);
			backupReady = true;
		}
		await rename(tempPath, input.targetPath);
		tempCreated = false;

		const check = await runProbe(input.targetPath, ["--version"], { env: input.env, timeoutMs: VERIFY_TIMEOUT_MS });
		const reported = check.code === 0 ? SEMVER_IN_OUTPUT_RE.exec(check.stdout)?.[1] ?? null : null;
		if (reported !== input.version) {
			throw new Error(
				`The installed binary reported ${reported ?? `exit code ${check.code}`} instead of ${input.version}; restoring the previous binary.`,
			);
		}

		backupReady = false;
		if (input.removeBunShimMarker) {
			await rm(bunShimMarkerPath(input.targetPath, platform), { force: true }).catch(() => {});
		}
		await rm(backupPath, { force: true }).catch(() => {});
		await sweepStaleArtifacts(input.targetPath, backupPath, platform).catch(() => {});
		input.onOutput("stdout", `Installed omp ${manifest.version}.\n`);
		return 0;
	} catch (error) {
		let rollbackError: string | null = null;
		if (backupReady) {
			try {
				await rm(input.targetPath, { force: true });
				await rename(backupPath, input.targetPath);
			} catch (restoreErr) {
				rollbackError = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
			}
		}
		if (tempCreated) {
			await rm(tempPath, { force: true }).catch(() => {});
		}
		input.onOutput("stderr", `${error instanceof Error ? error.message : String(error)}\n`);
		if (rollbackError) {
			input.onOutput("stderr", `Could not restore the previous binary automatically (${rollbackError}). Backup retained at ${backupPath}.\n`);
		}
		return 1;
	}
}
