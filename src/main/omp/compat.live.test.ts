import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { COLLAB_PROTO } from "@oh-my-pi/pi-wire";
import { NATIVE_EXTENSION_SOURCE } from "./native-extension";
import { builtinCommandsFor, OMP_BUILTIN_COMMANDS } from "../services/omp-builtin-commands";
import { parseConfigList, parseModels } from "../services/omp-config";
import { parseOmpUpdateCheck } from "../services/updates";
import { compareSemver } from "@shared/semver";

// Keep Electron and the owner's profile outside this process. rpcRequest itself is the app's transport.
const isolated = vi.hoisted(() => ({ env: {} as NodeJS.ProcessEnv, bin: "" }));
vi.mock("../env", () => ({ userEnv: async () => isolated.env }));
vi.mock("../prefs", () => ({ getPrefs: () => ({ ompPath: isolated.bin }) }));
import { MIN_OMP_VERSION } from "./locate";
import { rpcRequest } from "./rpc";

// RPC intentionally omits terminal-only builtins. This is the 18.14 RPC subset of the app's catalog.
const RPC_BUILTINS_1814 = [
	"security", "model", "switch", "fast", "slow", "skillful", "extended-context", "computer", "ratchet", "prewalk",
	"modelpreset", "effort", "advisor", "export", "trace", "dump", "share", "browser", "todo", "session", "jobs",
	"usage", "stats", "changelog", "tools", "context", "mcp", "ssh", "fresh", "compact", "shake", "handoff", "pin",
	"retry", "memory", "rename", "move", "wt", "add-dir", "remove-dir", "dirs", "marketplace", "plugins", "reload-plugins",
	"force", "forget-approvals",
];
const RPC_BUILTINS_1817 = ["unpin"];
const RPC_BUILTINS_18201 = ["commit"];
const RPC_BUILTINS_1930 = ["ultrafast"];
const RPC_BUILTINS_1942 = ["sampling"];
const RPC_BUILTINS_19410 = ["perf"];
const RPC_BUILTINS_1970 = ["refresh"];
const RPC_BUILTINS_1971 = ["reload"] as const;
const RPC_REMOVED_1971 = new Set(["reload-plugins", "refresh"]);
const RPC_BUILTINS_1983 = ["plan"] as const;
const RPC_BUILTINS_1987 = ["goal", "guided-goal", "loop"] as const;
const RPC_BUILTINS_19812 = ["text-tools"] as const;
const RPC_BUILTINS_19813 = ["dose"] as const;
const CommandsSchema = z.object({
	commands: z.array(z.object({
		name: z.string(),
		description: z.string(),
		input: z.object({ hint: z.string() }).optional(),
		subcommands: z.array(z.object({ name: z.string(), description: z.string(), usage: z.string().optional() })).optional(),
		source: z.string(),
	})),
});
const evidence: Record<string, unknown> = {};
let root = "";
let version: string | undefined;

function cli(args: string[], timeout = 30_000): Promise<{ code: number; stdout: string; stderr: string }> {
	const { promise, resolve: resolveResult, reject } = Promise.withResolvers<{ code: number; stdout: string; stderr: string }>();
	execFile(isolated.bin, args, { cwd: root, env: isolated.env, timeout, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
		if (error && typeof error.code !== "number") { reject(error); return; }
		resolveResult({ code: (error?.code as number | undefined) ?? 0, stdout, stderr });
	});
	return promise;
}

function check(name: string, run: () => Promise<unknown>): void {
	it(name, async () => {
		try { evidence[name] = { status: "passed", details: await run() }; }
		catch (error) {
			evidence[name] = { status: "failed", error: error instanceof Error ? error.message : String(error) };
			throw error;
		}
	}, 60_000);
}

describe.skipIf(!process.env.OMP_BIN)("live omp compatibility (no sign-in or model requests)", () => {
	beforeAll(async () => {
		isolated.bin = resolve(process.env.OMP_BIN!);
		root = await mkdtemp(join(tmpdir(), "vomp-compat-"));
		const home = join(root, "home");
		const agent = join(root, "agent");
		await Promise.all([mkdir(home), mkdir(agent)]);
		// Explicit allowlist: never inherit API keys, broker credentials, plugins or the owner's config.
		isolated.env = {
			PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
			HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"),
			TMPDIR: root, TMP: root, TEMP: root, PI_CODING_AGENT_DIR: agent, PI_TUI_NATIVE: "0", NO_COLOR: "1",
		};
		await writeFile(join(agent, "config.yml"), "startup:\n  checkUpdate: false\nmarketplace:\n  autoUpdate: off\nrecap:\n  enabled: false\ncomposer:\n  predictions: false\ngit:\n  enabled: false\n");
	});

	afterAll(async () => {
		if (process.env.OMP_COMPAT_REPORT) {
			const target = resolve(process.env.OMP_COMPAT_REPORT);
			await mkdir(dirname(target), { recursive: true });
			await writeFile(target, JSON.stringify({ version, minimumVersion: MIN_OMP_VERSION, checks: evidence }, null, 2));
		}
		if (root) await rm(root, { recursive: true, force: true });
	});

	check("version meets the app minimum", async () => {
		const result = await cli(["--version"]);
		expect(result.code, result.stderr).toBe(0);
		version = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(result.stdout)?.[1];
		expect(version, result.stdout).toBeDefined();
		expect(compareSemver(version!, MIN_OMP_VERSION), `omp ${version} is below required ${MIN_OMP_VERSION}`).toBeGreaterThanOrEqual(0);
		if (process.env.OMP_EXPECTED_VERSION) expect(version).toBe(process.env.OMP_EXPECTED_VERSION);
		return { version, minimum: MIN_OMP_VERSION };
	});

	check("settings parse through the app settings parser", async () => {
		const result = await cli(["config", "list", "--json"]);
		expect(result.code, result.stderr).toBe(0);
		const settings = parseConfigList(JSON.parse(result.stdout));
		expect(settings.size).toBeGreaterThan(0);
		for (const key of ["tools.approvalMode", "modelRoles", "collab.autoStart"]) expect(settings.has(key), key).toBe(true);
		if (version && compareSemver(version, "18.18.7") >= 0) {
			for (const key of ["codexResets.autoRedeem5h", "codexResets.autoRedeemWeekly", "claudeResets.autoRedeem5h", "claudeResets.autoRedeemWeekly", "claudeResets.autoRedeemFable"]) {
				expect(settings.get(key), key).toMatchObject({ type: "enum", value: "unset" });
			}
			for (const key of ["codexResets.autoRedeem", "claudeResets.autoRedeem"]) expect(settings.has(key), key).toBe(false);
		}
		return { settings: settings.size };
	});

	check("models parse through the app model parser", async () => {
		const result = await cli(["models", "--json", "--no-extensions"]);
		expect(result.code, result.stderr).toBe(0);
		const json = JSON.parse(result.stdout);
		const models = parseModels(json);
		// A credential-free Linux profile can legitimately have no available models.
		expect(Array.isArray(json.models)).toBe(true);
		expect(models.length).toBe(json.models.length);
		return { models: models.length, selectors: models.map(model => model.selector) };
	});

	check("RPC builtin commands match the app catalog and the reviewed release subset", async () => {
		const frames: unknown[] = [];
		const data = await rpcRequest(root, "get_available_commands", {
			flags: ["--no-session", "--no-lsp", "--no-title", "--no-rules", "--no-extensions", "--no-skills", "--model", "anthropic/claude-sonnet-4-5"],
			timeoutMs: 45_000,
			messages: { timeout: "RPC command listing timed out", exited: "RPC exited before listing commands", failed: "RPC command listing failed" },
			onMessage: message => frames.push(message),
		});
		const listed = CommandsSchema.parse(data).commands.filter(command => command.source === "builtin");
		const builtin = listed.map(command => command.name).sort();
		const appNames = new Set(OMP_BUILTIN_COMMANDS.map(command => command.name));
		const is1971OrNewer = Boolean(version && compareSemver(version, "19.7.1") >= 0);
		const expected = [
			...RPC_BUILTINS_1814,
			...(version && compareSemver(version, "18.17.0") >= 0 ? RPC_BUILTINS_1817 : []),
			...(version && compareSemver(version, "18.20.1") >= 0 ? RPC_BUILTINS_18201 : []),
			...(version && compareSemver(version, "19.3.0") >= 0 ? RPC_BUILTINS_1930 : []),
			...(version && compareSemver(version, "19.4.2") >= 0 ? RPC_BUILTINS_1942 : []),
			...(version && compareSemver(version, "19.4.10") >= 0 ? RPC_BUILTINS_19410 : []),
			...(version && compareSemver(version, "19.7.0") >= 0 ? RPC_BUILTINS_1970 : []),
			...(is1971OrNewer ? RPC_BUILTINS_1971 : []),
			...(version && compareSemver(version, "19.8.3") >= 0 ? RPC_BUILTINS_1983 : []),
			...(version && compareSemver(version, "19.8.7") >= 0 ? RPC_BUILTINS_1987 : []),
			...(version && compareSemver(version, "19.8.12") >= 0 ? RPC_BUILTINS_19812 : []),
			...(version && compareSemver(version, "19.8.13") >= 0 ? RPC_BUILTINS_19813 : []),
		].filter(name => !is1971OrNewer || !RPC_REMOVED_1971.has(name));
		const baseline = new Set(expected);
		const added = builtin.filter(name => !baseline.has(name));
		const removed = expected.filter(name => !builtin.includes(name));
		const missingFromApp = builtin.filter(name => !appNames.has(name));
		evidence.commandDiff = { added, removed, missingFromApp, rpcBuiltins: builtin, terminalOnly: [...appNames].filter(name => !baseline.has(name)) };
		const ready = frames.find(frame => typeof frame === "object" && frame !== null && "type" in frame && frame.type === "ready");
		expect(ready, "The app expects RPC protocol 1 JSON lines").toMatchObject({ protocolVersion: 1 });
		expect({ added, removed, missingFromApp }, "Review new, removed or uncatalogued RPC commands").toEqual({ added: [], removed: [], missingFromApp: [] });
		const catalog = builtinCommandsFor(version ?? null);
		// omp gives /handoff no separate RPC wording on any supported version, so its RPC text must equal the
		// catalog entry gated to this version (19.0.0 and 19.5.0 changed it).
		const rpcHandoff = listed.find(command => command.name === "handoff");
		const appHandoff = catalog.find(command => command.name === "handoff");
		evidence.handoffText = { rpc: rpcHandoff, app: appHandoff && { description: appHandoff.description, hint: appHandoff.hint } };
		expect({ description: rpcHandoff?.description, hint: rpcHandoff?.input?.hint ?? null }).toEqual({ description: appHandoff?.description, hint: appHandoff?.hint });
		if (version && compareSemver(version, "19.8.12") >= 0) {
			const rpcTextTools = listed.find(command => command.name === "text-tools");
			const appTextTools = catalog.find(command => command.name === "text-tools");
			expect({
				description: rpcTextTools?.description,
				hint: rpcTextTools?.input?.hint ?? null,
				subcommands: rpcTextTools?.subcommands?.map(sub => ({ name: sub.name, description: sub.description })) ?? [],
			}).toEqual({
				description: "Allow tool calls written as text (dangerous)",
				hint: appTextTools?.hint ?? null,
				subcommands: appTextTools?.subcommands.map(sub => ({ name: sub.name, description: sub.description })) ?? [],
			});
		}
		if (version && compareSemver(version, "19.8.13") >= 0) {
			// /dose has no separate RPC wording, so its RPC text must match the catalog entry.
			const rpcDose = listed.find(command => command.name === "dose");
			const appDose = catalog.find(command => command.name === "dose");
			expect({ description: rpcDose?.description, hint: rpcDose?.input?.hint ?? null }).toEqual({
				description: appDose?.description,
				hint: appDose?.hint,
			});
		}
		if (version && compareSemver(version, "19.8.15") >= 0) {
			const rpcExtended = listed.find(command => command.name === "extended-context");
			const rpcReload = listed.find(command => command.name === "reload");
			const appReload = catalog.find(command => command.name === "reload");
			expect(rpcExtended?.description).toBe("Toggle extended context");
			expect(rpcReload?.description).toBe("Reload extensions and context sources and apply them now (`keep` keeps the prompt cache)");
			expect(rpcReload?.subcommands?.find(sub => sub.name === "keep")?.description).toBe(
				appReload?.subcommands.find(sub => sub.name === "keep")?.description,
			);
		}
		return { commands: builtin.length, ready };
	});

	check("update check output parses without installing an update", async () => {
		const result = await cli(["update", "--check"]);
		const parsed = parseOmpUpdateCheck(result);
		if (result.code === 0) expect(parsed.error).toBeNull();
		else {
			// --check may need the network. Preserve an offline failure rather than claiming an update succeeded.
			expect(parsed.error).toBeTruthy();
			expect(`${result.stdout}\n${result.stderr}`).toMatch(/Failed to check for updates:/);
		}
		if (!parsed.managedBy) expect(parsed.currentVersion).toBe(version);
		return { ...parsed, exitCode: result.code };
	});

	check("native extension loads and publishes snapshot through omp", async () => {
		const extDir = await mkdtemp(join(root, "native-ext-"));
		const extPath = join(extDir, "visual-omp-native.mjs");
		await writeFile(extPath, NATIVE_EXTENSION_SOURCE, { mode: 0o600 });
		const gotSnapshot = Promise.withResolvers<{ ompVersion?: string }>();
		void gotSnapshot.promise.catch(() => {});
		const server = createServer((req, res) => {
			if (req.method === "POST" && req.url?.endsWith("/snapshot")) {
				let raw = "";
				req.on("data", chunk => { raw += String(chunk); });
				req.on("end", () => {
					res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
					try { gotSnapshot.resolve(JSON.parse(raw) as { ompVersion?: string }); } catch {}
				});
				return;
			}
			if (req.method === "GET" && req.url?.endsWith("/requests")) {
				res.writeHead(200, { "Content-Type": "application/json" }).end("[]");
				return;
			}
			res.writeHead(404).end();
		});
		await new Promise<void>(resolveListen => server.listen(0, "127.0.0.1", () => resolveListen()));
		const addr = server.address();
		const port = typeof addr === "object" && addr ? addr.port : 0;
		try {
			const child = spawn(isolated.bin, [
				"--mode", "rpc", "--no-session", "--no-lsp", "--no-title", "--no-rules", "--no-skills",
				"--no-extensions", "--extension", extPath, "--model", "anthropic/claude-sonnet-4-5",
			], {
				cwd: root,
				env: { ...isolated.env, VOMP_NATIVE_BRIDGE: `http://127.0.0.1:${port}/probe` },
				stdio: ["pipe", "pipe", "pipe"],
			});
			let buffer = "";
			let stderr = "";
			let initialized = false;
			let exited = false;
			const childExit = Promise.withResolvers<void>();
			const rpcCommands = Promise.withResolvers<{ success?: boolean; count?: number }>();
			void rpcCommands.promise.catch(() => {});
			child.once("error", error => {
				exited = true;
				childExit.resolve();
				rpcCommands.reject(error);
				gotSnapshot.reject(error);
			});
			child.once("exit", (code, signal) => {
				exited = true;
				childExit.resolve();
				const error = new Error(`omp exited prematurely (${code ?? signal ?? "unknown"}). stderr=${stderr}`);
				rpcCommands.reject(error);
				gotSnapshot.reject(error);
			});
			child.stdout.on("data", chunk => {
				buffer += String(chunk);
				for (;;) {
					const newline = buffer.indexOf("\n");
					if (newline < 0) break;
					const line = buffer.slice(0, newline).replace(/\r$/, "").trim();
					buffer = buffer.slice(newline + 1);
					if (!line) continue;
					try {
						const msg = JSON.parse(line) as { type?: string; id?: string; success?: boolean; data?: { commands?: unknown[] } };
						if (msg.type === "ready" && !initialized) {
							initialized = true;
							child.stdin.write(`${JSON.stringify({ id: "cmds", type: "get_available_commands" })}\n`);
						}
						if (msg.id === "cmds") rpcCommands.resolve({ success: msg.success, count: msg.data?.commands?.length });
					} catch {}
				}
			});
			child.stderr.on("data", chunk => { stderr += String(chunk); });
			const timer = setTimeout(() => {
				rpcCommands.reject(new Error(`Timed out waiting for RPC extension load. stderr=${stderr}`));
				gotSnapshot.reject(new Error(`Timed out waiting for extension snapshot. stderr=${stderr}`));
			}, 30_000);
			try {
				const [cmds, snap] = await Promise.all([rpcCommands.promise, gotSnapshot.promise]);
				expect(stderr).not.toMatch(/Failed to load extension|PiTuiImportError|which omp no longer provides/);
				expect(cmds.success).toBe(true);
				expect(cmds.count).toBeGreaterThan(0);
				expect(snap.ompVersion).toBe(version);
				return { ompVersion: snap.ompVersion, commands: cmds.count };
			} finally {
				clearTimeout(timer);
				if (!exited && child.exitCode === null && child.signalCode === null) {
					child.kill("SIGTERM");
					const killTimer = setTimeout(() => {
						if (!exited && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
						childExit.resolve();
					}, 3_000);
					await childExit.promise;
					clearTimeout(killTimer);
				}
			}
		} finally {
			await new Promise<void>(resolveClose => server.close(() => resolveClose()));
		}
	});

	it("collab protocol matches the app when matching release source is provided", async context => {
		if (!process.env.OMP_WIRE_SOURCE) {
			evidence.collabProtocol = { status: "skipped", reason: "OMP_WIRE_SOURCE is unset. RPC does not expose the collab protocol version." };
			context.skip();
			return;
		}
		try {
			const source = await readFile(process.env.OMP_WIRE_SOURCE, "utf8");
			const match = /export\s+const\s+COLLAB_PROTO\s*=\s*(\d+)\s*;/.exec(source);
			expect(match, "Upstream COLLAB_PROTO declaration was not found").not.toBeNull();
			const upstream = Number(match![1]);
			evidence.collabProtocol = { status: upstream === COLLAB_PROTO ? "passed" : "failed", upstream, app: COLLAB_PROTO, provenance: "Matching release source, rather than a live collab handshake" };
			expect(upstream).toBe(COLLAB_PROTO);
		} catch (error) {
			evidence.collabProtocol = { status: "failed", error: error instanceof Error ? error.message : String(error) };
			throw error;
		}
	});
});
