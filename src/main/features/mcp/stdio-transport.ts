/**
 * Stdio transport and Windows executable/batch resolution for `mcp:test`.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { win32 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { requireExecutable, resolveExecutable } from "../../services/executable";
import { MAX_HTTP_BODY_BYTES, splitLines, TestFailure, type Transport, type TransportEvents } from "./rpc";

const STDERR_LIMIT = 8 * 1024;
const BATCH_EXTENSIONS = new Set([".cmd", ".bat"]);
const WINDOWS_UNSAFE_BATCH_RE = /[\r\n\0"%]/;
const WINDOWS_SAFE_ARG_RE = /^[A-Za-z0-9_./\\:@+=-]+$/;

function isFullyWindowsAbsolute(path: string): boolean {
	return /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(path);
}

function windowsEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
	const key = Object.keys(env).sort().find(entry => entry.toUpperCase() === name);
	return key === undefined ? undefined : env[key];
}

async function isRegularFile(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch {
		return false;
	}
}

/**
 * Resolve a Windows MCP stdio command into either a directly spawnable binary or a `.cmd`/`.bat`
 * batch shim that requires `cmd.exe`. Consulting `PATHEXT` first lets extensionless `node` or
 * `python` resolve directly to `.exe` without invoking `cmd.exe`.
 */
export async function resolveWindowsStdioTarget(
	command: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	checkFile: (path: string) => Promise<boolean> = isRegularFile,
): Promise<{ kind: "direct" | "batch"; executable: string } | null> {
	if (!command || command.includes("\0")) return null;
	const hasSeparator = command.includes("/") || command.includes("\\") || /^[a-z]:/i.test(command);
	const resolvedCommand = hasSeparator && !isFullyWindowsAbsolute(command) ? win32.resolve(cwd, command) : command;
	const extension = win32.extname(resolvedCommand).toLowerCase();
	const pathext = (windowsEnvValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD")
		.split(";")
		.filter(suffix => /^\.(?:com|exe|bat|cmd)$/i.test(suffix))
		.map(suffix => suffix.toLowerCase());
	const suffixes = extension
		? [""]
		: [...new Set([...pathext, ".com", ".exe", ".bat", ".cmd", ...(hasSeparator ? [""] : [])])];
	const dirs = hasSeparator
		? [win32.dirname(resolvedCommand)]
		: (windowsEnvValue(env, "PATH") ?? "")
			.split(win32.delimiter)
			.map(entry => (entry.startsWith('"') && entry.endsWith('"') ? entry.slice(1, -1) : entry))
			.filter(dir => isFullyWindowsAbsolute(dir));
	const name = hasSeparator ? win32.basename(resolvedCommand) : resolvedCommand;
	for (const dir of dirs) {
		for (const suffix of suffixes) {
			const candidate = win32.resolve(dir, `${name}${suffix}`);
			if (!(await checkFile(candidate))) continue;
			const candidateExt = win32.extname(candidate).toLowerCase();
			return {
				kind: BATCH_EXTENSIONS.has(candidateExt) ? "batch" : "direct",
				executable: candidate,
			};
		}
	}
	return null;
}

/**
 * Format one `cmd.exe /d /v:off /s /c` command line for a `.cmd`/`.bat` executable. Unlike MSVC
 * programs, `cmd.exe` does not treat `""` as an escaped quote, expands `%VAR%`, and splits on
 * newlines inside double quotes, so those characters are rejected rather than misquoted.
 */
export function formatWindowsBatchCommand(executable: string, args: readonly string[]): string {
	const quote = (token: string): string => {
		if (WINDOWS_UNSAFE_BATCH_RE.test(token)) {
			throw new TestFailure(
				"Arguments passed to a Windows batch script (.cmd or .bat) cannot contain quotes, %, or line breaks. Point to the executable directly instead.",
				{ stage: "spawn" },
			);
		}
		if (token !== "" && WINDOWS_SAFE_ARG_RE.test(token)) return token;
		return `"${token.replace(/\\+$/, slashes => slashes + slashes)}"`;
	};
	return `"${[executable, ...args].map(quote).join(" ")}"`;
}

export class StdioTransport implements Transport {
	readonly respondsInline = false;
	stderr = "";
	#child: ChildProcess | null = null;
	#exited: Promise<void> | null = null;

	constructor(
		private readonly command: string,
		private readonly args: string[],
		private readonly cwd: string,
		private readonly env: NodeJS.ProcessEnv,
		private readonly events: TransportEvents,
	) {}

	#appendStderr(text: string): void {
		this.stderr = (this.stderr + text).slice(-STDERR_LIMIT);
	}

	async open(): Promise<void> {
		const windows = process.platform === "win32";
		let child: ChildProcess;
		if (windows) {
			if (this.command.includes("\0") || this.args.some(arg => arg.includes("\0"))) {
				throw new TestFailure("MCP command arguments cannot contain null bytes.", { stage: "spawn" });
			}
			const target = await resolveWindowsStdioTarget(this.command, this.cwd, this.env);
			if (!target) throw new TestFailure(`Command not found: ${this.command}`, { stage: "spawn" });
			if (target.kind === "direct") {
				child = spawn(target.executable, this.args, {
					cwd: this.cwd,
					env: this.env,
					stdio: ["pipe", "pipe", "pipe"],
					windowsHide: true,
				});
			} else {
				const shell = (await resolveExecutable(this.env.ComSpec ?? this.env.COMSPEC ?? "", this.env))
					?? await requireExecutable("cmd.exe", this.env);
				const commandLine = formatWindowsBatchCommand(target.executable, this.args);
				child = spawn(shell, ["/d", "/v:off", "/s", "/c", commandLine], {
					cwd: this.cwd,
					env: this.env,
					stdio: ["pipe", "pipe", "pipe"],
					windowsHide: true,
					windowsVerbatimArguments: true,
				});
			}
		} else {
			child = spawn(this.command, this.args, { cwd: this.cwd, env: this.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
		}
		this.#child = child;
		const exited = Promise.withResolvers<void>();
		this.#exited = exited.promise;
		const spawned = Promise.withResolvers<void>();

		child.once("spawn", () => spawned.resolve());
		child.once("error", error => {
			const missing = "code" in error && error.code === "ENOENT";
			const failure = new TestFailure(missing ? `Command not found: ${this.command}` : error.message, { stage: "spawn" });
			spawned.reject(failure);
			this.events.onClose(failure);
			exited.resolve();
		});
		child.once("exit", (code, signal) => {
			exited.resolve();
			const how = signal ? `was killed by ${signal}` : `exited with code ${code}`;
			this.events.onClose(new TestFailure(`Server process ${how}`, { exitCode: code, exitSignal: signal }));
		});
		child.stdin?.on("error", () => undefined);
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => this.#appendStderr(chunk));
		let buffer = "";
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			const { lines, rest } = splitLines(buffer + chunk);
			if (Buffer.byteLength(rest) > MAX_HTTP_BODY_BYTES) {
				const failure = new TestFailure(`Server message exceeded ${MAX_HTTP_BODY_BYTES} bytes`);
				buffer = "";
				child.stdout?.destroy();
				spawned.reject(failure);
				this.events.onClose(failure);
				void this.close();
				return;
			}
			buffer = rest;
			for (const line of lines) {
				if (!line.trim()) continue;
				let value: unknown;
				try {
					value = JSON.parse(line);
				} catch {
					this.#appendStderr(`[stdout] ${line}\n`);
					continue;
				}
				this.events.onMessage(value);
			}
		});
		await spawned.promise;
	}

	send(message: Record<string, unknown>): Promise<void> {
		const stdin = this.#child?.stdin;
		if (!stdin || stdin.destroyed) return Promise.reject(new TestFailure("Server stdin is closed"));
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		stdin.write(`${JSON.stringify(message)}\n`, error => (error ? reject(new TestFailure(error.message)) : resolve()));
		return promise;
	}

	setProtocolVersion(): void {}

	/** Close stdin, then SIGTERM the process tree, escalating to SIGKILL after 2 s. */
	async close(): Promise<void> {
		const child = this.#child;
		if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
		child.stdin?.end();
		const pid = child.pid;
		const taskkill = process.platform === "win32" ? await resolveExecutable("taskkill.exe", this.env) : null;
		const kill = (signal: NodeJS.Signals): void => {
			try {
				if (process.platform === "win32") {
					if (taskkill) execFile(taskkill, ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => undefined);
					else child.kill(signal);
				} else process.kill(-pid, signal);
			} catch {
				child.kill(signal);
			}
		};
		kill("SIGTERM");
		const exited = this.#exited ?? Promise.resolve();
		const settled = await Promise.race([exited.then(() => true), sleep(2000).then(() => false)]);
		if (!settled) {
			kill("SIGKILL");
			await Promise.race([exited, sleep(1000)]);
		}
	}
}
