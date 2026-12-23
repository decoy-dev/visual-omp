import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUILD_MANIFEST_CONTEXT, resolveOmpBuildHost } from "../../services/omp-pinned";
import { planPinnedOmpUpdate, runPinnedBinaryInstall, type PinnedOmpDeps } from "./omp-pinned";

const COMMIT = "c".repeat(40);
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "vomp-omp-pinned-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

function buildSignedAssets(version: string, bodyBytes: Buffer, host = resolveOmpBuildHost("win32", "x64"), options?: { tamperSig?: boolean; wrongSize?: number }) {
	const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
	const sha256 = createHash("sha256").update(bodyBytes).digest("hex");
	const size = options?.wrongSize ?? bodyBytes.byteLength;
	const manifestText = [
		"product omp",
		`version ${version}`,
		"channel stable",
		`source can1357/oh-my-pi@${COMMIT}`,
		`file ${sha256} ${size} ${host.target} omp-${host.asset}${host.windows ? ".exe" : ""}`,
		"",
	].join("\n");
	const manifestBytes = Buffer.from(manifestText, "ascii");
	const message = Buffer.concat([Buffer.from(BUILD_MANIFEST_CONTEXT, "utf8"), manifestBytes]);
	const signatureBytes = Buffer.from(sign("sha256", message, privateKey));
	if (options?.tamperSig) signatureBytes[0] = (signatureBytes[0] ?? 0) ^ 0xff;
	const answer = {
		build: { version },
		file: { name: `omp-${host.asset}${host.windows ? ".exe" : ""}`, size, sha256 },
		download: "https://downloads.example.com/omp-binary",
	};
	return { pubPem, manifestBytes, signatureBytes, answer };
}

function makeFetchMock(routes: Record<string, () => Response | Promise<Response>>): typeof fetch {
	return vi.fn(async (input: string | URL | Request) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const handler = routes[url];
		if (!handler) return new Response("not found", { status: 404, statusText: "Not Found" });
		return handler();
	}) as typeof fetch;
}

describe("planPinnedOmpUpdate", () => {
	it("plans bun global installs with and without --minimum-release-age", async () => {
		const runProbe = vi.fn(async (_file: string, args: string[]) => {
			if (args[0] === "pm") return { code: 0, stdout: "C:\\Users\\Chris\\.bun\\bin\n", stderr: "" };
			if (args[0] === "install") return { code: 0, stdout: "--minimum-release-age\n", stderr: "" };
			return { code: 1, stdout: "", stderr: "" };
		});
		const baseDeps: PinnedOmpDeps = {
			platform: "win32",
			arch: "x64",
			tempDir: resolve("tmp-cwd"),
			lstatPath: async () => ({ isFile: () => true, isSymbolicLink: () => false }),
			fileExists: async p => p.endsWith("omp.bunx"),
			resolveExe: async cmd => (cmd === "bun" ? "C:\\Users\\Chris\\.bun\\bin\\bun.exe" : null),
			runProbe,
			realPath: async p => p,
		};

		const withOverride = await planPinnedOmpUpdate({
			ompBin: "C:\\Users\\Chris\\.bun\\bin\\omp.exe",
			targetVersion: "19.8.11",
			latestVersion: "19.8.12",
			env: {},
			deps: baseDeps,
		});
		expect(withOverride).toMatchObject({
			kind: "command",
			method: "bun",
			file: "C:\\Users\\Chris\\.bun\\bin\\bun.exe",
			argv: [
				"install",
				"-g",
				"--no-cache",
				"--minimum-release-age=0",
				"--registry=https://registry.npmjs.org",
				"@oh-my-pi/pi-coding-agent@19.8.11",
				"@oh-my-pi/pi-natives@19.8.11",
				"@oh-my-pi/pi-natives-win32-x64@19.8.11",
			],
		});

		runProbe.mockImplementation(async (_file: string, args: string[]) => {
			if (args[0] === "pm") return { code: 0, stdout: "C:\\Users\\Chris\\.bun\\bin\n", stderr: "" };
			if (args[0] === "install") return { code: 0, stdout: "usage: bun install\n", stderr: "" };
			return { code: 1, stdout: "", stderr: "" };
		});
		const withoutOverride = await planPinnedOmpUpdate({
			ompBin: "C:\\Users\\Chris\\.bun\\bin\\omp.exe",
			targetVersion: "19.8.11",
			latestVersion: "19.8.12",
			env: {},
			deps: baseDeps,
		});
		expect(withoutOverride.kind === "command" ? withoutOverride.argv : []).not.toContain("--minimum-release-age=0");
	});

	it("plans Windows npm global installs via sibling node.exe and npm-cli.js even when resolveExe returns extensionless npm", async () => {
		const npmDir = "C:\\Program Files\\nodejs";
		const plan = await planPinnedOmpUpdate({
			ompBin: "C:\\Program Files\\nodejs\\omp.cmd",
			targetVersion: "19.8.11",
			latestVersion: "19.8.12",
			env: { PATH: npmDir, NPM_CONFIG_MIN_RELEASE_AGE: "7" },
			deps: {
				platform: "win32",
				arch: "x64",
				tempDir: resolve("tmp-cwd"),
				lstatPath: async () => ({ isFile: () => true, isSymbolicLink: () => false }),
				fileExists: async p =>
					p === "C:\\Program Files\\nodejs\\npm.cmd" ||
					p === "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js" ||
					p === "C:\\Program Files\\nodejs\\node.exe",
				resolveExe: async cmd => (cmd === "npm" ? "C:\\Program Files\\nodejs\\npm" : null),
				runProbe: async (_file, args) => {
					if (args.includes("prefix")) return { code: 0, stdout: `${npmDir}\n`, stderr: "" };
					if (args.includes("min-release-age")) return { code: 0, stdout: "0\n", stderr: "" };
					return { code: 1, stdout: "", stderr: "" };
				},
				realPath: async p => p,
			},
		});
		expect(plan).toMatchObject({
			kind: "command",
			method: "npm",
			file: "C:\\Program Files\\nodejs\\node.exe",
			argv: [
				"C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js",
				"install",
				"-g",
				"--registry=https://registry.npmjs.org",
				"@oh-my-pi/pi-coding-agent@19.8.11",
				"@oh-my-pi/pi-natives@19.8.11",
				"@oh-my-pi/pi-natives-win32-x64@19.8.11",
			],
		});
		expect(plan.kind === "command" ? plan.env.npm_config_min_release_age : undefined).toBe("0");
		expect(plan.kind === "command" ? plan.env.NPM_CONFIG_MIN_RELEASE_AGE : undefined).toBeUndefined();
	});

	it("plans mise pinned installs and refuses Homebrew and Nix installs cleanly", async () => {
		const misePlan = await planPinnedOmpUpdate({
			ompBin: "/home/dev/.local/share/mise/shims/omp",
			targetVersion: "19.8.11",
			latestVersion: "19.8.12",
			env: {},
			deps: {
				platform: "linux",
				arch: "x64",
				homeDir: "/home/dev",
				tempDir: resolve("tmp-cwd"),
				resolveExe: async cmd => (cmd === "mise" ? "/usr/bin/mise" : null),
				runProbe: async (_file, args) => {
					if (args[0] === "which" && args[2] === "--plugin") return { code: 0, stdout: "github:can1357/oh-my-pi\n", stderr: "" };
					if (args[0] === "which") return { code: 0, stdout: "/home/dev/.local/share/mise/installs/github-can1357-oh-my-pi/19.7.0/bin/omp\n", stderr: "" };
					return { code: 1, stdout: "", stderr: "" };
				},
				realPath: async p => p,
			},
		});
		expect(misePlan).toMatchObject({
			kind: "command",
			method: "mise",
			file: "/usr/bin/mise",
			argv: ["use", "-g", "github:can1357/oh-my-pi@19.8.11"],
		});

		await expect(
			planPinnedOmpUpdate({
				ompBin: "/opt/homebrew/bin/omp",
				targetVersion: "19.8.11",
				latestVersion: "19.8.12",
				env: {},
				deps: {
					platform: "darwin",
					arch: "arm64",
					homeDir: "/Users/dev",
					lstatPath: async () => ({ isFile: () => false, isSymbolicLink: () => true }),
					readLink: async () => "../Cellar/omp/19.7.0/bin/omp",
					resolveExe: async cmd => (cmd === "brew" ? "/opt/homebrew/bin/brew" : null),
					runProbe: async (_file, args) => {
						if (args[0] === "--prefix") return { code: 0, stdout: "/opt/homebrew/opt/omp\n", stderr: "" };
						return { code: 1, stdout: "", stderr: "" };
					},
					realPath: async p => {
						if (p === "/opt/homebrew/bin/omp") return "/opt/homebrew/Cellar/omp/19.7.0/bin/omp";
						if (p === "/opt/homebrew/opt/omp/bin") return "/opt/homebrew/Cellar/omp/19.7.0/bin";
						return p;
					},
				},
			}),
		).rejects.toThrow(/Homebrew only installs the newest omp release \(omp 19\.8\.12\)/);

		await expect(
			planPinnedOmpUpdate({
				ompBin: "/nix/store/abc123/bin/omp",
				targetVersion: "19.8.11",
				latestVersion: "19.8.12",
				env: {},
				deps: {
					platform: "linux",
					arch: "x64",
					homeDir: "/home/dev",
					lstatPath: async () => ({ isFile: () => true, isSymbolicLink: () => false }),
					resolveExe: async () => null,
					realPath: async p => p,
				},
			}),
		).rejects.toThrow(/\/nix\/store/);
	});

	it("classifies a standalone Windows omp.exe in .bun\\bin without omp.bunx as a binary install", async () => {
		const runProbe = vi.fn();
		const plan = await planPinnedOmpUpdate({
			ompBin: "C:\\Users\\Chris\\.bun\\bin\\omp.exe",
			targetVersion: "19.8.11",
			latestVersion: "19.8.12",
			env: {},
			deps: {
				platform: "win32",
				arch: "x64",
				lstatPath: async () => ({ isFile: () => true, isSymbolicLink: () => false }),
				fileExists: async () => false,
				resolveExe: async () => "C:\\Users\\Chris\\.bun\\bin\\bun.exe",
				runProbe,
				realPath: async p => p,
			},
		});
		expect(plan).toEqual({
			kind: "binary",
			method: "binary",
			targetPath: "C:\\Users\\Chris\\.bun\\bin\\omp.exe",
			version: "19.8.11",
			removeBunShimMarker: false,
			displayArgs: ["install", "--binary", "--ref", "v19.8.11"],
		});
		expect(runProbe).not.toHaveBeenCalled();
	});
});

describe("runPinnedBinaryInstall", () => {
	it("verifies signed manifest, swaps binary atomically, confirms version, and sweeps old artifacts", async () => {
		const dir = await makeTempDir();
		const targetPath = join(dir, "omp.exe");
		const staleBackup = join(dir, "omp.exe.1700000000.1.0.bak");
		await writeFile(targetPath, Buffer.from("old-omp-19.7.0"));
		await writeFile(staleBackup, Buffer.from("ancient"));
		const oldTime = new Date(Date.now() - 20 * 60_000);
		await utimes(staleBackup, oldTime, oldTime);

		const newBytes = Buffer.from("new-omp-19.8.11");
		const host = resolveOmpBuildHost("win32", "x64");
		const { pubPem, manifestBytes, signatureBytes, answer } = buildSignedAssets("19.8.11", newBytes, host);
		const output: string[] = [];
		const code = await runPinnedBinaryInstall({
			targetPath,
			version: "19.8.11",
			removeBunShimMarker: false,
			env: {},
			onOutput: (_stream, data) => output.push(data),
			deps: {
				platform: "win32",
				arch: "x64",
				manifestKeys: [pubPem],
				fetchImpl: makeFetchMock({
					"https://build.stencil.so/api/products/omp/versions/19.8.11/windows-x86_64": () =>
						new Response(JSON.stringify(answer), { status: 200 }),
					"https://build.stencil.so/web/omp/19.8.11/omp-build-manifest.txt": () =>
						new Response(manifestBytes, { status: 200 }),
					"https://build.stencil.so/web/omp/19.8.11/omp-build-manifest.txt.sig": () =>
						new Response(signatureBytes, { status: 200 }),
					"https://downloads.example.com/omp-binary": () =>
						new Response(newBytes, { status: 200 }),
				}),
				runProbe: async () => ({ code: 0, stdout: "19.8.11\n", stderr: "" }),
			},
		});
		expect(code).toBe(0);
		expect(await readFile(targetPath, "utf8")).toBe("new-omp-19.8.11");
		await expect(readFile(staleBackup)).rejects.toThrow();
		expect(output.join("")).toContain("Installed omp 19.8.11.");
	});

	it("rolls back to the original binary when --version verification fails", async () => {
		const dir = await makeTempDir();
		const targetPath = join(dir, "omp.exe");
		await writeFile(targetPath, Buffer.from("old-omp-19.7.0"));

		const newBytes = Buffer.from("bad-omp");
		const host = resolveOmpBuildHost("win32", "x64");
		const { pubPem, manifestBytes, signatureBytes, answer } = buildSignedAssets("19.8.11", newBytes, host);
		const output: string[] = [];
		const code = await runPinnedBinaryInstall({
			targetPath,
			version: "19.8.11",
			removeBunShimMarker: false,
			env: {},
			onOutput: (_stream, data) => output.push(data),
			deps: {
				platform: "win32",
				arch: "x64",
				manifestKeys: [pubPem],
				fetchImpl: makeFetchMock({
					"https://build.stencil.so/api/products/omp/versions/19.8.11/windows-x86_64": () =>
						new Response(JSON.stringify(answer), { status: 200 }),
					"https://build.stencil.so/web/omp/19.8.11/omp-build-manifest.txt": () =>
						new Response(manifestBytes, { status: 200 }),
					"https://build.stencil.so/web/omp/19.8.11/omp-build-manifest.txt.sig": () =>
						new Response(signatureBytes, { status: 200 }),
					"https://downloads.example.com/omp-binary": () =>
						new Response(newBytes, { status: 200 }),
				}),
				runProbe: async () => ({ code: 0, stdout: "19.7.0\n", stderr: "" }),
			},
		});
		expect(code).toBe(1);
		expect(await readFile(targetPath, "utf8")).toBe("old-omp-19.7.0");
		expect(output.join("")).toContain("restoring the previous binary");
	});

	it.each(["checksum", "oversized", "signature", "http-redirect"] as const)(
		"refuses %s violations without replacing the existing binary",
		async mode => {
			const dir = await makeTempDir();
			const targetPath = join(dir, "omp.exe");
			await writeFile(targetPath, Buffer.from("old-omp-19.7.0"));

			const goodBytes = Buffer.from("new-omp-19.8.11");
			const host = resolveOmpBuildHost("win32", "x64");
			const { pubPem, manifestBytes, signatureBytes, answer } = buildSignedAssets("19.8.11", goodBytes, host, {
				tamperSig: mode === "signature",
				wrongSize: mode === "oversized" ? 4 : undefined,
			});
			const downloadBytes =
				mode === "checksum"
					? Buffer.from("Xew-omp-19.8.11")
					: goodBytes;
			const code = await runPinnedBinaryInstall({
				targetPath,
				version: "19.8.11",
				removeBunShimMarker: false,
				env: {},
				onOutput: () => {},
				deps: {
					platform: "win32",
					arch: "x64",
					manifestKeys: [pubPem],
					fetchImpl: makeFetchMock({
						"https://build.stencil.so/api/products/omp/versions/19.8.11/windows-x86_64": () =>
							new Response(JSON.stringify(answer), { status: 200 }),
						"https://build.stencil.so/web/omp/19.8.11/omp-build-manifest.txt": () =>
							new Response(manifestBytes, { status: 200 }),
						"https://build.stencil.so/web/omp/19.8.11/omp-build-manifest.txt.sig": () =>
							new Response(signatureBytes, { status: 200 }),
						"https://downloads.example.com/omp-binary": () =>
							mode === "http-redirect"
								? new Response(null, { status: 302, headers: { location: "http://insecure.example.com/omp.exe" } })
								: new Response(downloadBytes, { status: 200 }),
					}),
				},
			});
			expect(code).toBe(1);
			expect(await readFile(targetPath, "utf8")).toBe("old-omp-19.7.0");
		},
	);

	it("refuses replacing symlinks, directories, or script wrappers on foreign symlink targets", async () => {
		const dir = await makeTempDir();
		const targetPath = join(dir, "omp");
		await writeFile(targetPath, Buffer.from("#!/bin/sh\necho 19.7.0\n"));
		const fetchImpl = vi.fn();

		const symlinkCode = await runPinnedBinaryInstall({
			targetPath,
			version: "19.8.11",
			removeBunShimMarker: false,
			env: {},
			onOutput: () => {},
			deps: {
				platform: "linux",
				arch: "x64",
				lstatPath: async () => ({ isFile: () => false, isSymbolicLink: () => true }),
				fetchImpl: fetchImpl as unknown as typeof fetch,
			},
		});
		expect(symlinkCode).toBe(1);
		expect(fetchImpl).not.toHaveBeenCalled();

		const dirCode = await runPinnedBinaryInstall({
			targetPath,
			version: "19.8.11",
			removeBunShimMarker: false,
			env: {},
			onOutput: () => {},
			deps: {
				platform: "linux",
				arch: "x64",
				lstatPath: async () => ({ isFile: () => false, isSymbolicLink: () => false }),
				fetchImpl: fetchImpl as unknown as typeof fetch,
			},
		});
		expect(dirCode).toBe(1);
		expect(fetchImpl).not.toHaveBeenCalled();

		const scriptOutput: string[] = [];
		const scriptCode = await runPinnedBinaryInstall({
			targetPath,
			version: "19.8.11",
			removeBunShimMarker: false,
			validateExistingTarget: true,
			env: {},
			onOutput: (_stream, data) => scriptOutput.push(data),
			deps: {
				platform: "linux",
				arch: "x64",
				fetchImpl: fetchImpl as unknown as typeof fetch,
			},
		});
		expect(scriptCode).toBe(1);
		expect(scriptOutput.join("")).toContain("script wrapper");
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("caps the build service JSON answer and cancels sibling metadata streams on failure", async () => {
		const dir = await makeTempDir();
		const targetPath = join(dir, "omp.exe");
		await writeFile(targetPath, Buffer.from("old-omp-19.7.0"));
		const cancelManifest = vi.fn(async () => {});
		const cancelSig = vi.fn(async () => {});
		const oversizedJson = JSON.stringify({ pad: "x".repeat(70 * 1024) });
		const makeStreamResponse = (body: string, onCancel?: () => Promise<void>) =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(Buffer.from(body));
						controller.close();
					},
					cancel() {
						return onCancel?.();
					},
				}),
				{ status: 200 },
			);

		const output: string[] = [];
		const code = await runPinnedBinaryInstall({
			targetPath,
			version: "19.8.11",
			removeBunShimMarker: false,
			env: {},
			onOutput: (_stream, data) => output.push(data),
			deps: {
				platform: "win32",
				arch: "x64",
				fetchImpl: makeFetchMock({
					"https://build.stencil.so/api/products/omp/versions/19.8.11/windows-x86_64": () =>
						new Response(oversizedJson, { status: 200 }),
					"https://build.stencil.so/web/omp/19.8.11/omp-build-manifest.txt": () =>
						makeStreamResponse("manifest", cancelManifest),
					"https://build.stencil.so/web/omp/19.8.11/omp-build-manifest.txt.sig": () =>
						makeStreamResponse("sig", cancelSig),
				}),
			},
		});
		expect(code).toBe(1);
		expect(output.join("")).toContain("safety limit");
		expect(await readFile(targetPath, "utf8")).toBe("old-omp-19.7.0");
	});
});
