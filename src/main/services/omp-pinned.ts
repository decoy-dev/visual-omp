/**
 * Pure helpers for installing an exact supported omp version when upstream omp has moved past
 * `MAX_SUPPORTED_OMP_VERSION`. Mirrors upstream `can1357/oh-my-pi` classification, package args,
 * and Stencil signed-manifest verification without adding parallel update state.
 */
import { verify } from "node:crypto";
import { posix, win32 } from "node:path";

export const OMP_PACKAGE = "@oh-my-pi/pi-coding-agent";
export const OMP_NATIVES_PACKAGE = "@oh-my-pi/pi-natives";
export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";
export const DEFAULT_OMP_BUILD_URL = "https://build.stencil.so";
export const OMP_HOMEBREW_FORMULA = "can1357/tap/omp";
export const OMP_MISE_TOOL = "github:can1357/oh-my-pi";
export const NIX_STORE_DIR = "/nix/store";

export const BUILD_MANIFEST_CONTEXT = "stencil.build-manifest.v1\n";
export const MAX_BUILD_MANIFEST_BYTES = 64 * 1024;
export const MAX_BUILD_MANIFEST_SIGNATURE_BYTES = 1024;

/**
 * Stencil Labs, Inc. release signing public key (SPKI PEM), copied from
 * `packages/coding-agent/src/cli/build-manifest.ts` in `can1357/oh-my-pi`.
 */
export const STENCIL_RELEASE_KEYS: readonly string[] = [
	`-----BEGIN PUBLIC KEY-----
MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEA2TicY6aI2WCeyXRkWzQi
GpiMU4R7kFR0bF2oj1zlZaG8zlftHHxmlAuJix+AUsalrkBKrJhmsjI3nr1c9aWb
vVhDJsiSh7z9u3BEoiGjgqFOp9XwkcCjKeG8MkkoMlWXLEsAk0XqeI3U+7j1CU+0
nKabtTHUM1yF/gh2MAOW1p/4Gi1JH+GaB+RR6u0WfxRDxvdNNlgeZ6GW/xGDn/9N
eEzFcf6ZH40E4NYrlxDsQrxJvX3Q6pwA47MH1k0cbzOMWp5JK/UC6wDDPtZoCgkS
KM3+qMdfOJS5J0CoALTRm4caW5iecqPB/CA+aTY+MM9iRGvcWbWndcUZnMr9Ux+1
K94E5/tVkTnCsPUwaYHEpB2tsXjfqLldV4XTeEzI1RXt0xf7cgdmDOyvze49ub6Q
DpC9u9oPwOa+sAeydeYpBuFPC9PL53xMtmrsfYCTo0OgJJaDdNxM1tLPf4BPxGoQ
c6riTAkyoC9llu8ohDNiAp5oZsvM+cAk/3QK/ZsLUD97AgMBAAE=
-----END PUBLIC KEY-----
`,
];

export const SUPPORTED_NATIVE_TAGS: ReadonlySet<string> = new Set([
	"linux-x64",
	"linux-arm64",
	"darwin-x64",
	"darwin-arm64",
	"win32-x64",
	"win32-arm64",
]);

const EXACT_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const MISE_TOOL_RE = /^[A-Za-z0-9._:/-]+$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SIZE_RE = /^[1-9][0-9]{0,15}$/;
const SOURCE_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/;
const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const TARGET_RE = /^[a-z0-9]+(?:-[a-z0-9_]+)+$/;
const MANIFEST_SINGLETONS = ["product", "version", "channel", "source"] as const;

const HOST_OS: Partial<Record<NodeJS.Platform, readonly [target: string, file: string]>> = {
	darwin: ["macos", "darwin"],
	win32: ["windows", "windows"],
};
const TARGET_ARCH: Partial<Record<string, string>> = { x64: "x86_64", arm64: "arm64" };

export interface OmpBuildHost {
	target: string;
	asset: string;
	windows: boolean;
}

export interface OmpBuildAnswer {
	version: string;
	file: { name: string; size: number; sha256: string };
	download: string;
}

export interface OmpBuildManifest {
	version: string;
	channel: "stable" | "canary";
	source: string;
	file: { name: string; target: string; size: number; sha256: string };
}

export type PinnedOmpTarget =
	| { method: "brew" }
	| { method: "nix" }
	| { method: "mise"; tool: string }
	| { method: "bun"; path: string }
	| { method: "npm"; path: string }
	| { method: "binary"; path: string; removeBunShimMarker: boolean; validateExistingTarget?: boolean };

function assertExactSemver(version: string): string {
	if (!EXACT_VERSION_RE.test(version)) {
		throw new Error(`Invalid omp version for pinned install: ${version}`);
	}
	return version;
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

function parseOriginOrUrl(
	raw: string,
	allowInsecureHttp: boolean,
	label: string,
	options?: { forbidQueryOrHash?: boolean },
): URL {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new Error(`Invalid ${label}: ${raw}`);
	}
	const allowedProtocol = parsed.protocol === "https:" || (allowInsecureHttp && parsed.protocol === "http:");
	if (!allowedProtocol || parsed.username || parsed.password) {
		throw new Error(`Unsupported ${label}: ${raw}`);
	}
	if (options?.forbidQueryOrHash && (parsed.search || parsed.hash)) {
		throw new Error(`Unsupported ${label}: query strings and fragments are not allowed.`);
	}
	return parsed;
}

export function isMuslLinuxOutput(alpineRelease: boolean, lddOutput: string): boolean {
	return alpineRelease || /\bmusl\b/i.test(lddOutput);
}

export function resolveOmpBuildHost(platform: NodeJS.Platform, arch: string, musl = false): OmpBuildHost {
	const linux = musl ? "linux-musl" : "linux";
	const hostOs = platform === "linux" ? ([linux, linux] as const) : HOST_OS[platform];
	if (!hostOs) throw new Error(`Unsupported platform for pinned omp binary install: ${platform}`);
	const targetArch = Object.hasOwn(TARGET_ARCH, arch) ? TARGET_ARCH[arch] : undefined;
	if (!targetArch) throw new Error(`Unsupported architecture for pinned omp binary install: ${arch}`);
	return { target: `${hostOs[0]}-${targetArch}`, asset: `${hostOs[1]}-${arch}`, windows: platform === "win32" };
}

export function ompBuildFileName(host: OmpBuildHost): string {
	return `omp-${host.asset}${host.windows ? ".exe" : ""}`;
}

export function resolveOmpBuildOrigin(
	env: Readonly<Record<string, string | undefined>>,
	allowInsecureHttp = false,
	platform: NodeJS.Platform = process.platform,
): string {
	const raw = envValue(env, "PI_BUILD_URL", platform)?.trim().replace(/\/+$/, "");
	if (!raw) return DEFAULT_OMP_BUILD_URL;
	const parsed = parseOriginOrUrl(raw, allowInsecureHttp, "PI_BUILD_URL", { forbidQueryOrHash: true });
	return parsed.toString().replace(/\/+$/, "");
}

export function resolveNpmRegistry(
	env: Readonly<Record<string, string | undefined>>,
	platform: NodeJS.Platform = process.platform,
): string {
	const lower = envValue(env, "npm_config_registry", platform)?.trim();
	const raw = lower || (platform === "win32" ? undefined : env.NPM_CONFIG_REGISTRY?.trim());
	if (!raw) return DEFAULT_NPM_REGISTRY;
	// Allow http:// here because npm supports local and private corporate registries over plain HTTP.
	const parsed = parseOriginOrUrl(raw, true, "npm registry URL", { forbidQueryOrHash: true });
	return parsed.toString().replace(/\/+$/, "");
}

export function parseOmpBuildAnswer(
	body: unknown,
	expectedVersion: string,
	host: OmpBuildHost,
	allowInsecureHttp = false,
): OmpBuildAnswer {
	assertExactSemver(expectedVersion);
	if (typeof body !== "object" || body === null) throw new Error("Build service answer is not an object.");
	const record = body as Record<string, unknown>;
	if (typeof record.build !== "object" || record.build === null) throw new Error("Build service answer has no build object.");
	const build = record.build as Record<string, unknown>;
	if (build.version !== expectedVersion) {
		throw new Error(`Build service returned omp ${String(build.version)} instead of ${expectedVersion}.`);
	}
	const expectedName = ompBuildFileName(host);
	if (typeof record.file !== "object" || record.file === null) throw new Error("Build service answer has no file object.");
	const file = record.file as Record<string, unknown>;
	if (file.name !== expectedName) {
		throw new Error(`Build service returned ${String(file.name)} instead of ${expectedName}.`);
	}
	if (typeof file.size !== "number" || !Number.isSafeInteger(file.size) || file.size <= 0) {
		throw new Error(`Build service returned an invalid file size for ${expectedName}.`);
	}
	if (typeof file.sha256 !== "string" || !SHA256_RE.test(file.sha256)) {
		throw new Error(`Build service returned an invalid SHA-256 digest for ${expectedName}.`);
	}
	if (typeof record.download !== "string") {
		throw new Error(`Build service returned no download URL for ${expectedName}.`);
	}
	const downloadUrl = parseOriginOrUrl(record.download, allowInsecureHttp, "omp build download URL");
	return {
		version: expectedVersion,
		file: { name: expectedName, size: file.size, sha256: file.sha256 },
		download: downloadUrl.href,
	};
}

export function verifyOmpBuildManifest(
	manifestBytes: Uint8Array,
	signatureBytes: Uint8Array,
	expectedVersion: string,
	host: OmpBuildHost,
	keys: readonly string[] = STENCIL_RELEASE_KEYS,
): OmpBuildManifest {
	assertExactSemver(expectedVersion);
	if (manifestBytes.byteLength === 0 || manifestBytes.byteLength > MAX_BUILD_MANIFEST_BYTES) {
		throw new Error("Signed manifest size is out of bounds.");
	}
	if (signatureBytes.byteLength === 0 || signatureBytes.byteLength > MAX_BUILD_MANIFEST_SIGNATURE_BYTES) {
		throw new Error("Signed manifest signature size is out of bounds.");
	}
	const message = Buffer.concat([Buffer.from(BUILD_MANIFEST_CONTEXT, "utf8"), manifestBytes]);
	const verified = keys.some(key => {
		try {
			return verify("sha256", message, key, signatureBytes);
		} catch {
			return false;
		}
	});
	if (!verified) {
		throw new Error(`The signed manifest for omp ${expectedVersion} did not verify with the release signing key.`);
	}
	if (manifestBytes.some(byte => byte > 0x7e || (byte < 0x20 && byte !== 0x0a))) {
		throw new Error("The signed manifest contains non-ASCII or control characters.");
	}
	const text = Buffer.from(manifestBytes).toString("ascii");
	if (!text.endsWith("\n")) {
		throw new Error("The signed manifest does not end with a newline.");
	}
	const singletons = new Map<string, string>();
	const expectedName = ompBuildFileName(host);
	let matchedFile: { name: string; target: string; size: number; sha256: string } | null = null;
	const seenFiles = new Set<string>();
	for (const line of text.slice(0, -1).split("\n")) {
		const fields = line.split(" ");
		if (fields.some(field => field === "")) {
			throw new Error("The signed manifest contains an empty line or field.");
		}
		const [key, ...values] = fields;
		if ((MANIFEST_SINGLETONS as readonly string[]).includes(key!)) {
			if (values.length !== 1) throw new Error(`The signed manifest has a malformed ${key} line.`);
			if (singletons.has(key!)) throw new Error(`The signed manifest lists ${key} twice.`);
			singletons.set(key!, values[0]!);
		} else if (key === "file") {
			const [sha256, sizeRaw, target, name] = values;
			if (
				values.length !== 4 ||
				!sha256 || !SHA256_RE.test(sha256) ||
				!sizeRaw || !SIZE_RE.test(sizeRaw) ||
				!Number.isSafeInteger(Number(sizeRaw)) ||
				!target || !TARGET_RE.test(target) ||
				!name || !FILE_NAME_RE.test(name)
			) {
				throw new Error("The signed manifest contains an invalid file entry.");
			}
			const fileKey = `${target}\0${name}`;
			if (seenFiles.has(fileKey)) {
				throw new Error(`The signed manifest lists ${name} for ${target} twice.`);
			}
			seenFiles.add(fileKey);
			if (target === host.target && name === expectedName) {
				matchedFile = { name, target, size: Number(sizeRaw), sha256 };
			}
		}
	}
	const product = singletons.get("product");
	const version = singletons.get("version");
	const channel = singletons.get("channel");
	const source = singletons.get("source");
	if (product !== "omp" || version !== expectedVersion) {
		throw new Error(`The signed manifest is for ${product ?? "unknown"} ${version ?? "unknown"}, not omp ${expectedVersion}.`);
	}
	if (channel !== "stable" && channel !== "canary") {
		throw new Error(`The signed manifest has an invalid channel: ${channel ?? "missing"}.`);
	}
	if (!source || !SOURCE_RE.test(source)) {
		throw new Error("The signed manifest has an invalid source entry.");
	}
	if (!matchedFile) {
		throw new Error(`The signed manifest for omp ${expectedVersion} has no ${expectedName} entry for ${host.target}.`);
	}
	return { version, channel, source, file: matchedFile };
}

export function isWindowsScriptLauncherPath(launcherPath: string, platform: NodeJS.Platform = process.platform): boolean {
	if (platform !== "win32") return false;
	const extension = win32.extname(launcherPath).toLowerCase();
	return extension === ".cmd" || extension === ".ps1" || extension === ".bat";
}

export function bunShimMarkerPath(launcherPath: string, platform: NodeJS.Platform = process.platform): string {
	const pathMod = platform === "win32" ? win32 : posix;
	const base = pathMod.basename(launcherPath, pathMod.extname(launcherPath));
	return pathMod.join(pathMod.dirname(launcherPath), `${base}.bunx`);
}

export function resolveBunGlobalNodeModulesDir(
	locations: { globalDir?: string; globalBinDir?: string },
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	const pathMod = platform === "win32" ? win32 : posix;
	if (locations.globalDir && locations.globalDir.length > 0) {
		return pathMod.join(locations.globalDir, "node_modules");
	}
	if (locations.globalBinDir && locations.globalBinDir.length > 0) {
		return pathMod.join(pathMod.dirname(locations.globalBinDir), "install", "global", "node_modules");
	}
	return undefined;
}

export function resolveNpmGlobalNodeModulesDir(
	globalBinDir: string | undefined,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	if (!globalBinDir) return undefined;
	return platform === "win32"
		? win32.join(globalBinDir, "node_modules")
		: posix.join(posix.dirname(globalBinDir), "lib", "node_modules");
}

function isPathInDirectoryLexical(filePath: string, dirPath: string, platform: NodeJS.Platform): boolean {
	const pathMod = platform === "win32" ? win32 : posix;
	const normalize = (value: string) => {
		const resolved = pathMod.resolve(value);
		return platform === "win32" ? resolved.toLowerCase() : resolved;
	};
	const rel = pathMod.relative(normalize(dirPath), normalize(filePath));
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${pathMod.sep}`) && !pathMod.isAbsolute(rel);
}

function isPathInDirectory(
	filePath: string,
	dirPath: string,
	platform: NodeJS.Platform,
	realpath?: (candidate: string) => string | undefined,
): boolean {
	if (isPathInDirectoryLexical(filePath, dirPath, platform)) return true;
	if (!realpath) return false;
	const pathMod = platform === "win32" ? win32 : posix;
	const resolvedDir = pathMod.resolve(dirPath);
	const dirReal = realpath(resolvedDir);
	if (!dirReal) return false;
	const resolvedFile = pathMod.resolve(filePath);
	const fileReal = realpath(resolvedFile);
	if (fileReal && isPathInDirectoryLexical(fileReal, dirReal, platform)) return true;
	const fileDirReal = realpath(pathMod.dirname(resolvedFile));
	if (!fileDirReal) return false;
	return isPathInDirectoryLexical(pathMod.join(fileDirReal, pathMod.basename(resolvedFile)), dirReal, platform);
}

function isManagerOwnedBinEntry(
	linkTarget: string | undefined,
	nodeModulesDir: string | undefined,
	platform: NodeJS.Platform,
	realpath?: (candidate: string) => string | undefined,
): boolean {
	if (linkTarget === undefined) return true;
	if (!nodeModulesDir) return false;
	if (isPathInDirectoryLexical(linkTarget, nodeModulesDir, platform)) return true;
	const pathMod = platform === "win32" ? win32 : posix;
	const realRoot = realpath?.(pathMod.resolve(nodeModulesDir));
	return realRoot !== undefined && isPathInDirectoryLexical(linkTarget, realRoot, platform);
}

export interface ClassifyOmpInstallInput {
	platform: NodeJS.Platform;
	ompPath: string;
	ompRealpath?: string;
	ompIsRegularFile: boolean;
	ompIsSymlink: boolean;
	ompLinkTarget?: string;
	bunShimMarker: boolean;
	bunBinDir?: string;
	bunGlobalDir?: string;
	npmBinDir?: string;
	homebrewPrefix?: string;
	miseTool?: string;
	realpath?: (candidate: string) => string | undefined;
}

export function classifyOmpInstallTarget(input: ClassifyOmpInstallInput): PinnedOmpTarget {
	const {
		platform,
		ompPath,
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
		realpath,
	} = input;
	if (miseTool) return { method: "mise", tool: miseTool };
	if (platform !== "win32" && isPathInDirectory(ompPath, NIX_STORE_DIR, platform, realpath)) {
		return { method: "nix" };
	}
	if (homebrewPrefix && platform !== "win32" && isPathInDirectory(ompPath, posix.join(homebrewPrefix, "bin"), platform, realpath)) {
		return { method: "brew" };
	}
	const isWindowsScriptLauncher = isWindowsScriptLauncherPath(ompPath, platform);
	const pathMod = platform === "win32" ? win32 : posix;
	const launcherExtension = pathMod.extname(ompPath).toLowerCase();
	const isWindowsManagedLauncher = platform === "win32" && (isWindowsScriptLauncher || launcherExtension === "" || bunShimMarker);
	const isStandaloneRegularFile = ompIsRegularFile && !isWindowsManagedLauncher;
	const bunNodeModulesDir = resolveBunGlobalNodeModulesDir({ globalDir: bunGlobalDir, globalBinDir: bunBinDir }, platform);
	if (
		bunBinDir &&
		isPathInDirectory(ompPath, bunBinDir, platform, realpath) &&
		!isStandaloneRegularFile &&
		isManagerOwnedBinEntry(ompLinkTarget, bunNodeModulesDir, platform, realpath)
	) {
		return { method: "bun", path: ompPath };
	}
	const npmNodeModulesDir = resolveNpmGlobalNodeModulesDir(npmBinDir, platform);
	if (
		npmBinDir &&
		isPathInDirectory(ompPath, npmBinDir, platform, realpath) &&
		!isStandaloneRegularFile &&
		isManagerOwnedBinEntry(ompLinkTarget, npmNodeModulesDir, platform, realpath)
	) {
		return { method: "npm", path: ompPath };
	}
	if (isWindowsScriptLauncher) return { method: "npm", path: ompPath };
	return {
		method: "binary",
		path: ompIsSymlink ? (ompRealpath ?? ompPath) : ompPath,
		removeBunShimMarker: bunShimMarker,
		...(ompIsSymlink && ompRealpath !== undefined ? { validateExistingTarget: true } : {}),
	};
}

function buildVersionedPackageArgs(version: string, platform: NodeJS.Platform, arch: string): string[] {
	const exact = assertExactSemver(version);
	const args = [`${OMP_PACKAGE}@${exact}`, `${OMP_NATIVES_PACKAGE}@${exact}`];
	const tag = `${platform}-${arch}`;
	if (SUPPORTED_NATIVE_TAGS.has(tag)) {
		args.push(`${OMP_NATIVES_PACKAGE}-${tag}@${exact}`);
	}
	return args;
}

export function buildPinnedBunInstallArgs(options: {
	version: string;
	platform: NodeJS.Platform;
	arch: string;
	registry?: string;
	supportsReleaseAgeOverride?: boolean;
}): string[] {
	return [
		"install",
		"-g",
		"--no-cache",
		...(options.supportsReleaseAgeOverride !== false ? ["--minimum-release-age=0"] : []),
		`--registry=${options.registry ?? DEFAULT_NPM_REGISTRY}`,
		...buildVersionedPackageArgs(options.version, options.platform, options.arch),
	];
}

export function buildPinnedNpmInstallArgs(options: {
	version: string;
	platform: NodeJS.Platform;
	arch: string;
	registry?: string;
}): string[] {
	return [
		"install",
		"-g",
		`--registry=${options.registry ?? DEFAULT_NPM_REGISTRY}`,
		...buildVersionedPackageArgs(options.version, options.platform, options.arch),
	];
}

export function buildPinnedMiseUseArgs(options: { tool: string; version: string }): string[] {
	const exact = assertExactSemver(options.version);
	if (!options.tool || options.tool.startsWith("-") || !MISE_TOOL_RE.test(options.tool)) {
		throw new Error(`Invalid mise tool identifier for pinned install: ${options.tool}`);
	}
	return ["use", "-g", `${options.tool}@${exact}`];
}

export function isStaleBinaryArtifact(baseName: string, fileName: string, platform: NodeJS.Platform = process.platform): boolean {
	const name = platform === "win32" ? fileName.toLowerCase() : fileName;
	const base = platform === "win32" ? baseName.toLowerCase() : baseName;
	if (!name.startsWith(`${base}.`)) return false;
	const rest = name.slice(base.length + 1);
	return rest === "bak" || rest === "new" || /^\d+(?:\.\d+)*\.(?:bak|new|patch)$/.test(rest);
}
