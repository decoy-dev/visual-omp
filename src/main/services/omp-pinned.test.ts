import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	BUILD_MANIFEST_CONTEXT,
	buildPinnedBunInstallArgs,
	buildPinnedMiseUseArgs,
	buildPinnedNpmInstallArgs,
	bunShimMarkerPath,
	classifyOmpInstallTarget,
	isStaleBinaryArtifact,
	parseOmpBuildAnswer,
	resolveNpmRegistry,
	resolveOmpBuildHost,
	resolveOmpBuildOrigin,
	verifyOmpBuildManifest,
} from "./omp-pinned";

const COMMIT = "a".repeat(40);
const DIGEST = "b".repeat(64);

function makeSignedFixture(manifestText: string) {
	const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
	const manifestBytes = Buffer.from(manifestText, "ascii");
	const message = Buffer.concat([Buffer.from(BUILD_MANIFEST_CONTEXT, "utf8"), manifestBytes]);
	const signatureBytes = sign("sha256", message, privateKey);
	return { pubPem, manifestBytes, signatureBytes };
}

describe("omp pinned build metadata and manifest verification", () => {
	it("resolves build hosts across platforms, architectures, and Linux libc", () => {
		expect(resolveOmpBuildHost("darwin", "arm64")).toEqual({ target: "macos-arm64", asset: "darwin-arm64", windows: false });
		expect(resolveOmpBuildHost("darwin", "x64")).toEqual({ target: "macos-x86_64", asset: "darwin-x64", windows: false });
		expect(resolveOmpBuildHost("win32", "x64")).toEqual({ target: "windows-x86_64", asset: "windows-x64", windows: true });
		expect(resolveOmpBuildHost("win32", "arm64")).toEqual({ target: "windows-arm64", asset: "windows-arm64", windows: true });
		expect(resolveOmpBuildHost("linux", "x64", false)).toEqual({ target: "linux-x86_64", asset: "linux-x64", windows: false });
		expect(resolveOmpBuildHost("linux", "arm64", true)).toEqual({ target: "linux-musl-arm64", asset: "linux-musl-arm64", windows: false });
	});

	it("validates PI_BUILD_URL and npm registry overrides", () => {
		expect(resolveOmpBuildOrigin({})).toBe("https://build.stencil.so");
		expect(resolveOmpBuildOrigin({ PI_BUILD_URL: "https://mirror.example.com///" })).toBe("https://mirror.example.com");
		expect(() => resolveOmpBuildOrigin({ PI_BUILD_URL: "http://mirror.example.com" })).toThrow(/Unsupported PI_BUILD_URL/);
		expect(() => resolveOmpBuildOrigin({ PI_BUILD_URL: "https://mirror.example.com?foo=1" })).toThrow(/query strings/);
		expect(() => resolveOmpBuildOrigin({ PI_BUILD_URL: "https://mirror.example.com#frag" })).toThrow(/fragments/);
		expect(resolveOmpBuildOrigin({ PI_BUILD_URL: "http://127.0.0.1:9999" }, true)).toBe("http://127.0.0.1:9999");
		expect(() => resolveOmpBuildOrigin({ PI_BUILD_URL: "https://user:pass@mirror.example.com" })).toThrow(/Unsupported PI_BUILD_URL/);

		expect(resolveNpmRegistry({})).toBe("https://registry.npmjs.org");
		expect(resolveNpmRegistry({ npm_config_registry: "https://npm.example.com/" })).toBe("https://npm.example.com");
		expect(resolveNpmRegistry({ NPM_CONFIG_REGISTRY: "https://npm.example.com/" }, "win32")).toBe("https://npm.example.com");
		expect(resolveNpmRegistry({ NPM_CONFIG_REGISTRY: "", npm_config_registry: "https://npm.example.com/" }, "win32")).toBe("https://npm.example.com");
		expect(() => resolveNpmRegistry({ npm_config_registry: "https://npm.example.com/?x=1" })).toThrow(/query strings/);
		expect(() => resolveNpmRegistry({ npm_config_registry: "https://user:pass@npm.example.com" })).toThrow(/Unsupported npm registry URL/);
	});

	it("validates build answers and enforces HTTPS download URLs by default", () => {
		const host = resolveOmpBuildHost("win32", "x64");
		const answer = {
			build: { version: "19.8.11" },
			file: { name: "omp-windows-x64.exe", size: 1234, sha256: DIGEST },
			download: "https://cdn.example.com/omp-windows-x64.exe?sig=1",
		};
		expect(parseOmpBuildAnswer(answer, "19.8.11", host)).toEqual({
			version: "19.8.11",
			file: { name: "omp-windows-x64.exe", size: 1234, sha256: DIGEST },
			download: "https://cdn.example.com/omp-windows-x64.exe?sig=1",
		});
		expect(() => parseOmpBuildAnswer({ ...answer, build: { version: "19.8.12" } }, "19.8.11", host)).toThrow(/19\.8\.12/);
		expect(() => parseOmpBuildAnswer({ ...answer, file: { ...answer.file, name: "omp-linux-x64" } }, "19.8.11", host)).toThrow(/omp-linux-x64/);
		expect(() => parseOmpBuildAnswer({ ...answer, download: "http://cdn.example.com/omp.exe" }, "19.8.11", host)).toThrow(/Unsupported/);
		expect(parseOmpBuildAnswer({ ...answer, download: "http://127.0.0.1:8080/omp.exe" }, "19.8.11", host, true).download).toBe(
			"http://127.0.0.1:8080/omp.exe",
		);
	});

	it("verifies signed manifests and rejects tampering, wrong keys, duplicates, and metadata mismatches", () => {
		const host = resolveOmpBuildHost("win32", "x64");
		const validManifest = [
			"product omp",
			"version 19.8.11",
			"channel stable",
			`source can1357/oh-my-pi@${COMMIT}`,
			`file ${DIGEST} 4096 windows-x86_64 omp-windows-x64.exe`,
			"",
		].join("\n");
		const { pubPem, manifestBytes, signatureBytes } = makeSignedFixture(validManifest);
		expect(verifyOmpBuildManifest(manifestBytes, signatureBytes, "19.8.11", host, [pubPem])).toEqual({
			version: "19.8.11",
			channel: "stable",
			source: `can1357/oh-my-pi@${COMMIT}`,
			file: { name: "omp-windows-x64.exe", target: "windows-x86_64", size: 4096, sha256: DIGEST },
		});

		const otherKey = makeSignedFixture(validManifest).pubPem;
		expect(() => verifyOmpBuildManifest(manifestBytes, signatureBytes, "19.8.11", host, [otherKey])).toThrow(/did not verify/);

		const tampered = Buffer.from(manifestBytes);
		tampered[0] = "q".charCodeAt(0);
		expect(() => verifyOmpBuildManifest(tampered, signatureBytes, "19.8.11", host, [pubPem])).toThrow(/did not verify/);

		expect(() => verifyOmpBuildManifest(manifestBytes, signatureBytes, "19.8.10", host, [pubPem])).toThrow(/not omp 19\.8\.10/);
		expect(() => verifyOmpBuildManifest(manifestBytes, signatureBytes, "19.8.11", resolveOmpBuildHost("darwin", "arm64"), [pubPem])).toThrow(
			/no omp-darwin-arm64 entry/,
		);

		const dup = makeSignedFixture(
			[
				"product omp",
				"version 19.8.11",
				"version 19.8.11",
				"channel stable",
				`source can1357/oh-my-pi@${COMMIT}`,
				`file ${DIGEST} 4096 windows-x86_64 omp-windows-x64.exe`,
				"",
			].join("\n"),
		);
		expect(() => verifyOmpBuildManifest(dup.manifestBytes, dup.signatureBytes, "19.8.11", host, [dup.pubPem])).toThrow(/twice/);

		const wrongProduct = makeSignedFixture(validManifest.replace("product omp", "product other"));
		expect(() =>
			verifyOmpBuildManifest(wrongProduct.manifestBytes, wrongProduct.signatureBytes, "19.8.11", host, [wrongProduct.pubPem]),
		).toThrow(/not omp 19\.8\.11/);

		const noNewline = makeSignedFixture(validManifest.slice(0, -1));
		expect(() => verifyOmpBuildManifest(noNewline.manifestBytes, noNewline.signatureBytes, "19.8.11", host, [noNewline.pubPem])).toThrow(
			/newline/,
		);

		const nonAscii = makeSignedFixture(`${validManifest}extra \x7f\n`);
		expect(() => verifyOmpBuildManifest(nonAscii.manifestBytes, nonAscii.signatureBytes, "19.8.11", host, [nonAscii.pubPem])).toThrow(
			/non-ASCII/,
		);
	});
});

describe("omp install target classification and arg builders", () => {
	it("distinguishes Windows bun shims from standalone binaries sitting inside .bun\\bin", () => {
		expect(bunShimMarkerPath("C:\\Users\\Chris\\.bun\\bin\\omp.exe", "win32")).toBe("C:\\Users\\Chris\\.bun\\bin\\omp.bunx");
		expect(
			classifyOmpInstallTarget({
				platform: "win32",
				ompPath: "C:\\Users\\Chris\\.bun\\bin\\omp.exe",
				ompIsRegularFile: true,
				ompIsSymlink: false,
				bunShimMarker: true,
				bunBinDir: "C:\\Users\\Chris\\.bun\\bin",
			}),
		).toEqual({ method: "bun", path: "C:\\Users\\Chris\\.bun\\bin\\omp.exe" });

		expect(
			classifyOmpInstallTarget({
				platform: "win32",
				ompPath: "C:\\Users\\Chris\\.bun\\bin\\omp.exe",
				ompIsRegularFile: true,
				ompIsSymlink: false,
				bunShimMarker: false,
				bunBinDir: "C:\\Users\\Chris\\.bun\\bin",
			}),
		).toEqual({ method: "binary", path: "C:\\Users\\Chris\\.bun\\bin\\omp.exe", removeBunShimMarker: false });

		expect(
			classifyOmpInstallTarget({
				platform: "win32",
				ompPath: "C:\\Users\\Chris\\AppData\\Local\\omp\\omp.exe",
				ompIsRegularFile: true,
				ompIsSymlink: false,
				bunShimMarker: false,
			}),
		).toEqual({ method: "binary", path: "C:\\Users\\Chris\\AppData\\Local\\omp\\omp.exe", removeBunShimMarker: false });

		expect(
			classifyOmpInstallTarget({
				platform: "win32",
				ompPath: "C:\\Program Files\\nodejs\\omp.cmd",
				ompIsRegularFile: true,
				ompIsSymlink: false,
				bunShimMarker: false,
				npmBinDir: "C:\\Program Files\\nodejs",
			}),
		).toEqual({ method: "npm", path: "C:\\Program Files\\nodejs\\omp.cmd" });
	});

	it("classifies POSIX standalone binaries, bun/npm symlinks, foreign symlinks, brew, nix, and mise", () => {
		expect(
			classifyOmpInstallTarget({
				platform: "darwin",
				ompPath: "/Users/dev/.local/bin/omp",
				ompIsRegularFile: true,
				ompIsSymlink: false,
				bunShimMarker: false,
			}),
		).toEqual({ method: "binary", path: "/Users/dev/.local/bin/omp", removeBunShimMarker: false });

		expect(
			classifyOmpInstallTarget({
				platform: "darwin",
				ompPath: "/Users/dev/.bun/bin/omp",
				ompIsRegularFile: false,
				ompIsSymlink: true,
				ompLinkTarget: "/Users/dev/.bun/install/global/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js",
				bunShimMarker: false,
				bunBinDir: "/Users/dev/.bun/bin",
			}),
		).toEqual({ method: "bun", path: "/Users/dev/.bun/bin/omp" });

		expect(
			classifyOmpInstallTarget({
				platform: "linux",
				ompPath: "/usr/local/bin/omp",
				ompIsRegularFile: false,
				ompIsSymlink: true,
				ompLinkTarget: "/usr/local/lib/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js",
				bunShimMarker: false,
				npmBinDir: "/usr/local/bin",
			}),
		).toEqual({ method: "npm", path: "/usr/local/bin/omp" });

		expect(
			classifyOmpInstallTarget({
				platform: "darwin",
				ompPath: "/usr/local/bin/omp",
				ompRealpath: "/opt/shared/bin/omp",
				ompIsRegularFile: false,
				ompIsSymlink: true,
				ompLinkTarget: "/opt/shared/bin/omp",
				bunShimMarker: false,
				npmBinDir: "/usr/local/bin",
			}),
		).toEqual({ method: "binary", path: "/opt/shared/bin/omp", removeBunShimMarker: false, validateExistingTarget: true });

		expect(
			classifyOmpInstallTarget({
				platform: "darwin",
				ompPath: "/opt/homebrew/bin/omp",
				ompRealpath: "/opt/homebrew/Cellar/omp/19.7.0/bin/omp",
				ompIsRegularFile: false,
				ompIsSymlink: true,
				homebrewPrefix: "/opt/homebrew/opt/omp",
				bunShimMarker: false,
				realpath: candidate => {
					if (candidate === "/opt/homebrew/opt/omp/bin") return "/opt/homebrew/Cellar/omp/19.7.0/bin";
					if (candidate === "/opt/homebrew/bin/omp") return "/opt/homebrew/Cellar/omp/19.7.0/bin/omp";
					return candidate;
				},
			}),
		).toEqual({ method: "brew" });

		expect(
			classifyOmpInstallTarget({
				platform: "linux",
				ompPath: "/nix/store/abc-omp/bin/omp",
				ompIsRegularFile: true,
				ompIsSymlink: false,
				bunShimMarker: false,
			}),
		).toEqual({ method: "nix" });

		expect(
			classifyOmpInstallTarget({
				platform: "linux",
				ompPath: "/home/dev/.local/share/mise/shims/omp",
				ompIsRegularFile: true,
				ompIsSymlink: false,
				bunShimMarker: false,
				miseTool: "github:can1357/oh-my-pi",
			}),
		).toEqual({ method: "mise", tool: "github:can1357/oh-my-pi" });
	});

	it("builds pinned bun, npm, and mise arguments and rejects invalid values", () => {
		expect(
			buildPinnedBunInstallArgs({ version: "19.8.11", platform: "win32", arch: "x64", supportsReleaseAgeOverride: true }),
		).toEqual([
			"install",
			"-g",
			"--no-cache",
			"--minimum-release-age=0",
			"--registry=https://registry.npmjs.org",
			"@oh-my-pi/pi-coding-agent@19.8.11",
			"@oh-my-pi/pi-natives@19.8.11",
			"@oh-my-pi/pi-natives-win32-x64@19.8.11",
		]);
		expect(
			buildPinnedBunInstallArgs({ version: "19.8.11", platform: "darwin", arch: "arm64", supportsReleaseAgeOverride: false }),
		).toEqual([
			"install",
			"-g",
			"--no-cache",
			"--registry=https://registry.npmjs.org",
			"@oh-my-pi/pi-coding-agent@19.8.11",
			"@oh-my-pi/pi-natives@19.8.11",
			"@oh-my-pi/pi-natives-darwin-arm64@19.8.11",
		]);
		expect(
			buildPinnedNpmInstallArgs({ version: "19.8.11", platform: "linux", arch: "x64", registry: "https://npm.example.com" }),
		).toEqual([
			"install",
			"-g",
			"--registry=https://npm.example.com",
			"@oh-my-pi/pi-coding-agent@19.8.11",
			"@oh-my-pi/pi-natives@19.8.11",
			"@oh-my-pi/pi-natives-linux-x64@19.8.11",
		]);
		expect(buildPinnedMiseUseArgs({ tool: "github:can1357/oh-my-pi", version: "19.8.11" })).toEqual([
			"use",
			"-g",
			"github:can1357/oh-my-pi@19.8.11",
		]);
		expect(() => buildPinnedMiseUseArgs({ tool: "--evil", version: "19.8.11" })).toThrow(/Invalid mise tool/);
		expect(() => buildPinnedNpmInstallArgs({ version: "19.8.11 && rm", platform: "linux", arch: "x64" })).toThrow(/Invalid omp version/);
	});

	it("matches stale binary backup and temporary files strictly", () => {
		expect(isStaleBinaryArtifact("omp.exe", "omp.exe.1700000000.1234.0.bak", "win32")).toBe(true);
		expect(isStaleBinaryArtifact("omp.exe", "OMP.EXE.1700000000.1234.0.new", "win32")).toBe(true);
		expect(isStaleBinaryArtifact("omp", "omp.1700000000.1.patch", "darwin")).toBe(true);
		expect(isStaleBinaryArtifact("omp", "omp.bak", "darwin")).toBe(true);
		expect(isStaleBinaryArtifact("omp", "omp.bunx", "darwin")).toBe(false);
		expect(isStaleBinaryArtifact("omp.exe", "omp.exe.config", "win32")).toBe(false);
	});
});
