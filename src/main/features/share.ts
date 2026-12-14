import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { app, BrowserWindow, dialog } from "electron";
import type { AnonymizedCopyResult, ImportSource, ShareFileResult, ShareLinkOptions, ShareLinkResult } from "@shared/contracts/share";
import { compareSemver } from "@shared/semver";
import { userEnv } from "../env";
import { handle } from "../ipc";
import { runOmp } from "../omp/cli";
import { ompStatus } from "../omp/locate";
import { readSessionSummary, resolveSessionFile } from "../omp/sessions";
import { defaultExportPlan, exportFileName, parseAnonymizeOutput, parseExportOutput, parseShareOutput, parseTransferOutput } from "../services/share";

const SHARE_TIMEOUT_MS = 180_000;
const EXPORT_TIMEOUT_MS = 180_000;
const AGY_IMPORT_MIN_VERSION = "19.4.11";
const htmlExports = new Map<string, Promise<string>>();

async function shareLink(sessionFile: string, options: ShareLinkOptions = {}): Promise<ShareLinkResult> {
	const file = await resolveSessionFile(sessionFile);
	const result = await runOmp(["share", file, ...(options.gist ? ["--gist"] : [])], {
		timeoutMs: SHARE_TIMEOUT_MS,
	});
	const parsed = result.code === 0 ? parseShareOutput(result.stdout) : null;
	if (!parsed) {
		throw new Error(result.stderr.trim() || result.stdout.trim() || `omp share exited with ${result.code}`);
	}
	return parsed;
}

async function askExportPath(sessionFile: string): Promise<string | null> {
	const session = await readSessionSummary(sessionFile);
	const defaultPath = join(
		app.getPath("downloads"),
		exportFileName(session?.title ?? session?.preview ?? null, session?.id ?? basename(sessionFile, ".jsonl")),
	);
	const options: Electron.SaveDialogOptions = {
		title: "Export chat as HTML",
		defaultPath,
		filters: [{ name: "Web page", extensions: ["html"] }],
		properties: ["createDirectory", "showOverwriteConfirmation"],
	};
	const win = BrowserWindow.getFocusedWindow();
	const choice = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
	return choice.canceled || !choice.filePath ? null : choice.filePath;
}

async function exportHtml(input: string, outputPath?: string): Promise<string | null> {
	const sessionFile = await resolveSessionFile(input);
	const target = outputPath ? resolve(outputPath) : await askExportPath(sessionFile);
	if (!target) return null;
	return writeHtmlExport(sessionFile, target);
}

function writeHtmlExport(sessionFile: string, target: string, cwd?: string): Promise<string> {
	const destination = resolve(target);
	const previous = htmlExports.get(destination);
	const pending = (previous?.catch(() => undefined) ?? Promise.resolve()).then(async () => {
		// argv preserves spaces without involving a shell. CLI exports use omp's default themes.
		const result = await runOmp(["--export", sessionFile, destination], { timeoutMs: EXPORT_TIMEOUT_MS, ...(cwd ? { cwd } : {}) });
		const written = result.code === 0 ? parseExportOutput(result.stdout) : null;
		if (!written) throw new Error(result.stderr.trim() || result.stdout.trim() || `omp --export exited with ${result.code}`);
		return resolve(written);
	}).finally(() => {
		if (htmlExports.get(destination) === pending) htmlExports.delete(destination);
	});
	htmlExports.set(destination, pending);
	return pending;
}

async function askFolder(title: string): Promise<string | null> {
	const options: Electron.OpenDialogOptions = { title, properties: ["openDirectory", "createDirectory"] };
	const win = BrowserWindow.getFocusedWindow();
	const choice = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
	return choice.canceled ? null : choice.filePaths[0] ?? null;
}

async function pack(input: string): Promise<ShareFileResult | null> {
	const sessionFile = await resolveSessionFile(input);
	const options: Electron.SaveDialogOptions = {
		title: "Save chat for another computer",
		defaultPath: join(app.getPath("downloads"), `${basename(sessionFile, ".jsonl")}.tar`),
		filters: [{ name: "omp session archive", extensions: ["tar"] }],
		properties: ["createDirectory", "showOverwriteConfirmation"],
	};
	const win = BrowserWindow.getFocusedWindow();
	const choice = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
	if (choice.canceled || !choice.filePath) return null;
	const result = await runOmp(["session", "pack", sessionFile, choice.filePath], { timeoutMs: EXPORT_TIMEOUT_MS });
	const path = result.code === 0 ? parseTransferOutput(result.stdout) : null;
	if (!path) throw new Error(result.stderr.trim() || result.stdout.trim() || `omp session pack exited with ${result.code}`);
	return { path, report: result.stderr.trim() };
}

async function unpack(): Promise<ShareFileResult | null> {
	const options: Electron.OpenDialogOptions = {
		title: "Import a chat from another computer",
		filters: [{ name: "omp session archive", extensions: ["tar"] }],
		properties: ["openFile"],
	};
	const win = BrowserWindow.getFocusedWindow();
	const choice = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
	const archive = choice.canceled ? null : choice.filePaths[0];
	if (!archive) return null;
	const cwd = await askFolder("Choose the project folder for this chat");
	if (!cwd) return null;
	const result = await runOmp(["session", "unpack", archive, "--cwd", cwd], { timeoutMs: EXPORT_TIMEOUT_MS });
	const path = result.code === 0 ? parseTransferOutput(result.stdout) : null;
	if (!path) throw new Error(result.stderr.trim() || result.stdout.trim() || `omp session unpack exited with ${result.code}`);
	return { path, report: result.stderr.trim() };
}

async function anonymize(input: string): Promise<AnonymizedCopyResult | null> {
	const sessionFile = await resolveSessionFile(input);
	const target = await askFolder("Choose a new or empty folder for the anonymized copy");
	if (!target) return null;
	const result = await runOmp(["anonymize", sessionFile, "-o", target], { timeoutMs: EXPORT_TIMEOUT_MS });
	const parsed = result.code === 0 ? parseAnonymizeOutput(result.stdout) : null;
	if (!parsed) throw new Error(result.stderr.trim() || result.stdout.trim() || `omp anonymize exited with ${result.code}`);
	return { ...parsed, report: [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n") };
}

/** `.jsonl` transcripts under `dir` (to `depth` levels of subfolders): count and newest mtime. */
async function scanTranscripts(dir: string, depth: number): Promise<{ count: number; newest: number }> {
	let entries: Dirent[];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return { count: 0, newest: 0 };
	}
	let count = 0;
	let newest = 0;
	await Promise.all(
		entries.map(async entry => {
			const full = join(dir, entry.name);
			if (entry.isDirectory() && depth > 0) {
				const inner = await scanTranscripts(full, depth - 1);
				count += inner.count;
				newest = Math.max(newest, inner.newest);
			} else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
				count++;
				newest = Math.max(newest, await stat(full).then(info => info.mtimeMs, () => 0));
			}
		}),
	);
	return { count, newest };
}

export async function importSources(): Promise<ImportSource[]> {
	const [env, status] = await Promise.all([userEnv(), ompStatus().catch(() => null)]);
	const home = env.HOME?.trim() || homedir();
	const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() ? resolve(env.CLAUDE_CONFIG_DIR.trim()) : join(home, ".claude");
	const codexDir = join(home, ".codex");
	const agyDir = join(home, ".gemini", "antigravity-cli");
	const supportsAgy = typeof status?.version === "string" && compareSemver(status.version, AGY_IMPORT_MIN_VERSION) >= 0;
	// Mirrors omp's ClaudeSessionStore (`projects/<encoded-cwd>/*.jsonl`, also `.projects`),
	// CodexSessionStore rollout fallback (`sessions/YYYY/MM/DD/*.jsonl`, `.sessions`, `archived_sessions`),
	// and Antigravity session store (`conversations/<id>/chunks/.../*.jsonl`) on omp 19.4.11+.
	const [claude, codex, agy] = await Promise.all([
		Promise.all(["projects", ".projects"].map(name => scanTranscripts(join(claudeDir, name), 1))),
		Promise.all(["sessions", ".sessions", "archived_sessions"].map(name => scanTranscripts(join(codexDir, name), 4))),
		supportsAgy
			? Promise.all(["conversations"].map(name => scanTranscripts(join(agyDir, name), 5)))
			: Promise.resolve([]),
	]);
	const source = (
		id: ImportSource["id"],
		label: string,
		dataDir: string,
		scans: Array<{ count: number; newest: number }>,
	): ImportSource => {
		const sessionCount = scans.reduce((sum, scan) => sum + scan.count, 0);
		const newest = Math.max(0, ...scans.map(scan => scan.newest));
		return {
			id,
			label,
			dataDir,
			available: sessionCount > 0,
			sessionCount,
			lastModified: newest > 0 ? newest : null,
			launchArgs: [id === "claude" ? "--from-claude" : id === "codex" ? "--from-codex" : "--from-agy"],
		};
	};
	return [
		source("claude", "Claude Code", claudeDir, claude),
		source("codex", "Codex", codexDir, codex),
		...(supportsAgy ? [source("agy", "Antigravity (@agy)", agyDir, agy)] : []),
	];
}

export function register(): void {
	handle("share:link", (sessionFile, options) => shareLink(sessionFile, options));
	handle("share:exportHtml", (sessionFile, outputPath) => exportHtml(sessionFile, outputPath));
	handle("share:defaultExport", async (sessionFile, cwd, useUserThemes) => {
		const plan = defaultExportPlan(sessionFile, cwd, useUserThemes);
		if (plan.command !== null) return plan;
		const downloads = defaultExportPlan(sessionFile, app.getPath("downloads"), useUserThemes);
		if (downloads.command !== null) return { ...downloads, fallback: "downloads" as const };
		return { ...plan, path: await writeHtmlExport(sessionFile, plan.path, cwd), fallback: "cli" as const };
	});
	handle("share:pack", sessionFile => pack(sessionFile));
	handle("share:unpack", () => unpack());
	handle("share:anonymize", sessionFile => anonymize(sessionFile));
	handle("share:importSources", () => importSources());
}
