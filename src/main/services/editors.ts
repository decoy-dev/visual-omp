import { execFile, spawn } from "node:child_process";
import { access, constants, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { EDITOR_CATALOG, type DetectedEditor, type EditorId, editorName, isEditorId } from "@shared/editors";
import { userEnv } from "../env";
import { localFilePath, openFile } from "../fileActions";
import { resolveExecutable } from "./executable";

export interface EditorLaunch {
	executable: string;
	args: string[];
	/** `/usr/bin/open` exits quickly and reports launch errors via exit code, unlike GUI editor binaries. */
	waitForExit?: boolean;
}

export interface EditorDeps {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	home?: string;
	resolveExec?: (command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => Promise<string | null>;
	dirExists?: (path: string) => Promise<boolean>;
	listDirs?: (path: string) => Promise<string[]>;
	fileExecutable?: (path: string, platform: NodeJS.Platform) => Promise<boolean>;
	launch?: (command: EditorLaunch) => Promise<void>;
	resolvePath?: (path: string) => Promise<string>;
	isFile?: (path: string) => Promise<boolean>;
	fallbackOpen?: (path: string) => Promise<void>;
}

type LineFormat = "goto" | "colon" | "line-flag";

interface EditorSpec {
	id: EditorId;
	name: string;
	lineFormat: LineFormat;
	/** Bare CLI command names searched on PATH via `resolveExecutable`. */
	cliNames: readonly string[];
	/** macOS `.app` bundle names checked under `/Applications` and `~/Applications`. */
	macApps?: readonly { bundle: string; cliRel?: string }[];
	/** Windows native `.exe` paths relative to `%LOCALAPPDATA%` or `%ProgramFiles%` (never `.cmd`/`.bat`). */
	winPaths?: readonly { envVar: "LOCALAPPDATA" | "ProgramFiles" | "ProgramFiles(x86)"; rel: string }[];
	/** Windows parent folders containing versioned install dirs (e.g. JetBrains `WebStorm 2025.1`). */
	winVersionedDirs?: readonly { envVar: "LOCALAPPDATA" | "ProgramFiles"; parentRel: string; prefix: string; exeRel: string }[];
}

const SPECS: readonly EditorSpec[] = [
	{
		id: "vscode",
		name: "Visual Studio Code",
		lineFormat: "goto",
		cliNames: ["code"],
		macApps: [{ bundle: "Visual Studio Code.app", cliRel: "Contents/Resources/app/bin/code" }],
		winPaths: [
			{ envVar: "LOCALAPPDATA", rel: "Programs\\Microsoft VS Code\\Code.exe" },
			{ envVar: "ProgramFiles", rel: "Microsoft VS Code\\Code.exe" },
		],
	},
	{
		id: "vscode-insiders",
		name: "Visual Studio Code Insiders",
		lineFormat: "goto",
		cliNames: ["code-insiders"],
		macApps: [{ bundle: "Visual Studio Code - Insiders.app", cliRel: "Contents/Resources/app/bin/code-insiders" }],
		winPaths: [
			{ envVar: "LOCALAPPDATA", rel: "Programs\\Microsoft VS Code Insiders\\Code - Insiders.exe" },
			{ envVar: "ProgramFiles", rel: "Microsoft VS Code Insiders\\Code - Insiders.exe" },
		],
	},
	{
		id: "cursor",
		name: "Cursor",
		lineFormat: "goto",
		cliNames: ["cursor"],
		macApps: [{ bundle: "Cursor.app", cliRel: "Contents/Resources/app/bin/cursor" }],
		winPaths: [
			{ envVar: "LOCALAPPDATA", rel: "Programs\\cursor\\Cursor.exe" },
			{ envVar: "ProgramFiles", rel: "cursor\\Cursor.exe" },
		],
	},
	{
		id: "zed",
		name: "Zed",
		lineFormat: "colon",
		cliNames: ["zed"],
		macApps: [{ bundle: "Zed.app", cliRel: "Contents/MacOS/cli" }],
		winPaths: [
			{ envVar: "LOCALAPPDATA", rel: "Programs\\Zed\\Zed.exe" },
			{ envVar: "ProgramFiles", rel: "Zed\\Zed.exe" },
		],
	},
	{
		id: "windsurf",
		name: "Windsurf",
		lineFormat: "goto",
		cliNames: ["windsurf"],
		macApps: [{ bundle: "Windsurf.app", cliRel: "Contents/Resources/app/bin/windsurf" }],
		winPaths: [
			{ envVar: "LOCALAPPDATA", rel: "Programs\\Windsurf\\Windsurf.exe" },
			{ envVar: "ProgramFiles", rel: "Windsurf\\Windsurf.exe" },
		],
	},
	{
		id: "sublime",
		name: "Sublime Text",
		lineFormat: "colon",
		cliNames: ["subl"],
		macApps: [{ bundle: "Sublime Text.app", cliRel: "Contents/SharedSupport/bin/subl" }],
		winPaths: [
			{ envVar: "ProgramFiles", rel: "Sublime Text\\subl.exe" },
			{ envVar: "ProgramFiles", rel: "Sublime Text\\sublime_text.exe" },
		],
	},
	{
		id: "webstorm",
		name: "WebStorm",
		lineFormat: "line-flag",
		cliNames: ["webstorm"],
		macApps: [{ bundle: "WebStorm.app", cliRel: "Contents/MacOS/webstorm" }],
		winPaths: [
			{ envVar: "LOCALAPPDATA", rel: "Programs\\WebStorm\\bin\\webstorm64.exe" },
			{ envVar: "ProgramFiles", rel: "JetBrains\\WebStorm\\bin\\webstorm64.exe" },
		],
		winVersionedDirs: [
			{ envVar: "ProgramFiles", parentRel: "JetBrains", prefix: "WebStorm", exeRel: "bin\\webstorm64.exe" },
			{ envVar: "LOCALAPPDATA", parentRel: "Programs", prefix: "WebStorm", exeRel: "bin\\webstorm64.exe" },
		],
	},
];

const SPEC_BY_ID = new Map<EditorId, EditorSpec>(SPECS.map(spec => [spec.id, spec]));

async function defaultDirExists(path: string): Promise<boolean> {
	try { return (await stat(path)).isDirectory(); } catch { return false; }
}

async function defaultListDirs(path: string): Promise<string[]> {
	try {
		const entries = await readdir(path, { withFileTypes: true });
		return entries.filter(entry => entry.isDirectory()).map(entry => entry.name);
	} catch { return []; }
}

async function defaultFileExecutable(path: string, platform: NodeJS.Platform): Promise<boolean> {
	try {
		if (!(await stat(path)).isFile()) return false;
		await access(path, platform === "win32" ? constants.F_OK : constants.X_OK);
		return true;
	} catch { return false; }
}

function envLookup(env: NodeJS.ProcessEnv, name: string, windows: boolean): string | undefined {
	if (!windows) return env[name];
	const key = Object.keys(env).find(entry => entry.toUpperCase() === name.toUpperCase());
	return key ? env[key] : undefined;
}

/** Format CLI arguments for opening a validated local file, optionally at a 1-based line number. */
function editorArgs(format: LineFormat, filePath: string, line: number | undefined): string[] {
	if (line === undefined) return [filePath];
	switch (format) {
		case "goto":
			return ["--goto", `${filePath}:${line}`];
		case "colon":
			return [`${filePath}:${line}`];
		case "line-flag":
			return ["--line", String(line), filePath];
	}
}

type ResolvedTarget =
	| { kind: "cli"; executable: string }
	| { kind: "macApp"; bundlePath: string };

async function resolveTarget(spec: EditorSpec, deps: EditorDeps = {}): Promise<ResolvedTarget | null> {
	const platform = deps.platform ?? process.platform;
	const env = deps.env ?? (await userEnv());
	const home = deps.home ?? homedir();
	const resolveExec = deps.resolveExec ?? resolveExecutable;
	const dirExists = deps.dirExists ?? defaultDirExists;
	const fileExecutable = deps.fileExecutable ?? defaultFileExecutable;

	// Prefer native PATH binaries on every platform. On Windows, reject extensionless POSIX shims
	// (such as VS Code's `bin/code` next to `bin/code.cmd`) so we fall through to the native `.exe`.
	for (const cli of spec.cliNames) {
		const found = await resolveExec(cli, env, platform);
		if (found && (platform !== "win32" || /\.(?:exe|com)$/i.test(found))) {
			return { kind: "cli", executable: found };
		}
	}

	if (platform === "darwin" && spec.macApps) {
		const appRoots = ["/Applications", posix.join(home, "Applications")];
		let fallbackBundle: string | null = null;
		for (const app of spec.macApps) {
			for (const root of appRoots) {
				const bundlePath = posix.join(root, app.bundle);
				if (!(await dirExists(bundlePath))) continue;
				if (app.cliRel) {
					const cliPath = posix.join(bundlePath, app.cliRel);
					if (await fileExecutable(cliPath, platform)) {
						return { kind: "cli", executable: cliPath };
					}
				}
				fallbackBundle ??= bundlePath;
			}
		}
		if (fallbackBundle) return { kind: "macApp", bundlePath: fallbackBundle };
	}

	if (platform === "win32" && spec.winPaths) {
		for (const candidate of spec.winPaths) {
			const base = envLookup(env, candidate.envVar, true);
			if (!base) continue;
			const exePath = win32.join(base, candidate.rel);
			if (await fileExecutable(exePath, platform)) {
				return { kind: "cli", executable: exePath };
			}
		}
	}

	if (platform === "win32" && spec.winVersionedDirs) {
		const listDirs = deps.listDirs ?? defaultListDirs;
		for (const rule of spec.winVersionedDirs) {
			const base = envLookup(env, rule.envVar, true);
			if (!base) continue;
			const parentDir = win32.join(base, rule.parentRel);
			const prefixLower = rule.prefix.toLowerCase();
			const matching = (await listDirs(parentDir))
				.filter(name => name.toLowerCase().startsWith(prefixLower))
				.sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: "base" }));
			for (const name of matching) {
				const exePath = win32.join(parentDir, name, rule.exeRel);
				if (await fileExecutable(exePath, platform)) {
					return { kind: "cli", executable: exePath };
				}
			}
		}
	}

	return null;
}

/** Probe installed allowlisted code editors without executing any third-party binaries. */
export async function detectEditors(deps: EditorDeps = {}): Promise<DetectedEditor[]> {
	const checks = await Promise.all(
		EDITOR_CATALOG.map(async (entry): Promise<DetectedEditor | null> => {
			const spec = SPEC_BY_ID.get(entry.id);
			if (!spec) return null;
			const resolved = await resolveTarget(spec, deps);
			return resolved ? { id: entry.id, name: entry.name } : null;
		}),
	);
	return checks.filter((item): item is DetectedEditor => item !== null);
}

/** Build the exact OS launch argv for an allowlisted editor and validated file path (no shell). */
export async function resolveEditorLaunch(
	id: EditorId,
	filePath: string,
	line?: number,
	deps: EditorDeps = {},
): Promise<EditorLaunch | null> {
	const spec = SPEC_BY_ID.get(id);
	if (!spec) return null;
	const target = await resolveTarget(spec, deps);
	if (!target) return null;
	if (target.kind === "macApp") {
		return { executable: "/usr/bin/open", args: ["-a", target.bundlePath, "--", filePath], waitForExit: true };
	}
	return { executable: target.executable, args: editorArgs(spec.lineFormat, filePath, line) };
}

/** Spawn an editor command directly without a shell. */
export async function launchEditorCommand(command: EditorLaunch, env?: NodeJS.ProcessEnv): Promise<void> {
	const launchEnv = env ?? (await userEnv());
	if (command.waitForExit) {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		execFile(command.executable, command.args, { env: launchEnv, timeout: 15_000, maxBuffer: 64 * 1024, windowsHide: true }, error => {
			if (error) reject(error);
			else resolve();
		});
		return promise;
	}
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	// Keep windowsHide false for detached GUI editors so Win32 apps do not launch with SW_HIDE.
	const child = spawn(command.executable, command.args, { env: launchEnv, detached: true, stdio: "ignore", windowsHide: false });
	const onError = (error: Error) => {
		child.off("spawn", onSpawn);
		reject(error);
	};
	const onSpawn = () => {
		child.off("error", onError);
		child.unref();
		resolve();
	};
	child.once("error", onError);
	child.once("spawn", onSpawn);
	return promise;
}

function normalizeLine(line: unknown): number | undefined {
	if (line === undefined || line === null) return undefined;
	if (typeof line !== "number" || !Number.isSafeInteger(line) || line < 1 || line > 10_000_000) {
		throw new Error("Expected a valid positive line number");
	}
	return line;
}

/**
 * Open a validated local regular file in `editorId` (at optional 1-based `line`), or fall back to
 * the system default `openFile` path when `editorId` is null.
 */
export async function openInEditor(
	value: unknown,
	line: unknown,
	editorId: unknown,
	deps: EditorDeps = {},
): Promise<void> {
	const platform = deps.platform ?? process.platform;
	const path = localFilePath(value, platform);
	const parsedLine = normalizeLine(line);
	if (editorId === null || editorId === undefined) {
		const fallback = deps.fallbackOpen ?? openFile;
		await fallback(path);
		return;
	}
	if (!isEditorId(editorId)) {
		throw new Error("Unknown code editor");
	}
	const resolvePath = deps.resolvePath ?? realpath;
	const isFile = deps.isFile ?? (async target => (await stat(target)).isFile());
	const resolved = localFilePath(await resolvePath(path), platform);
	if (!(await isFile(resolved))) throw new Error("Not a file");

	const launch = await resolveEditorLaunch(editorId, resolved, parsedLine, deps);
	if (!launch) {
		throw new Error(`${editorName(editorId)} could not be found. Choose another editor in Settings > General.`);
	}
	const run = deps.launch ?? (cmd => launchEditorCommand(cmd, deps.env));
	await run(launch);
}
