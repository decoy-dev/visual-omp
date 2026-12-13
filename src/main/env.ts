import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { resolveExecutable } from "./services/executable";

const MARKER = "__VISUAL_OMP_ENV__";

function shellCaptureCommand(): string {
	// BSD env lacks -0 and mawk/BSD awk drop \0 literals; use /usr/bin/env -0 on Linux and perl or awk %c elsewhere.
	const capture =
		process.platform === "linux"
			? "/usr/bin/env -0"
			: `if [ -x /usr/bin/perl ]; then /usr/bin/perl -e 'print "$_=$ENV{$_}\\0" for keys %ENV'; else /usr/bin/awk 'BEGIN { for (k in ENVIRON) printf "%s=%s%c", k, ENVIRON[k], 0 }'; fi`;
	return `printf '${MARKER}'; ${capture}; printf '${MARKER}'`;
}

let usedFallback = false;
let loading = false;

/**
 * GUI apps on macOS/Linux inherit a minimal PATH, not the user's shell profile. Resolve the login
 * shell environment once so omp, git, gh, bun, etc. are found exactly as in a terminal.
 */
async function loadShellEnv(): Promise<NodeJS.ProcessEnv> {
	const base = { ...process.env };
	if (process.platform === "win32") {
		usedFallback = false;
		return base;
	}
	const shell = await resolveExecutable(process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash"), base);
	if (!shell) {
		usedFallback = true;
		return base;
	}
	const { promise: output, resolve } = Promise.withResolvers<{ error: Error | null; stdout: string }>();
	execFile(
		shell,
		["-ilc", shellCaptureCommand()],
		{ timeout: 8000, env: { ...base, DISABLE_AUTO_UPDATE: "true" }, maxBuffer: 4 * 1024 * 1024 },
		(error, stdout) => resolve({ error, stdout: stdout ?? "" }),
	);
	const { error, stdout } = await output;
	const parts = stdout.split(MARKER);
	const body = parts.length >= 3 ? parts[1] : "";
	if ((error && parts.length < 3) || !body) {
		usedFallback = true;
		return base;
	}
	usedFallback = false;
	const env: NodeJS.ProcessEnv = { ...base };
	for (const entry of body.split("\0")) {
		const eq = entry.indexOf("=");
		if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
	}
	return env;
}

/** Well-known install locations appended to PATH so a fresh omp install is found without a shell restart. */
function extraBinDirs(): string[] {
	const home = homedir();
	if (process.platform === "win32") {
		const local = process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
		return [join(local, "omp"), join(home, ".bun", "bin"), join(home, ".local", "bin")];
	}
	return [
		join(home, ".local", "bin"),
		join(home, ".bun", "bin"),
		join(home, ".omp", "bin"),
		"/opt/homebrew/bin",
		"/usr/local/bin",
		join(home, "homebrew", "bin"),
	];
}

let envPromise: Promise<NodeJS.ProcessEnv> | null = null;

function finalizeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const pathKey = Object.keys(env).find(key => key.toUpperCase() === "PATH") ?? "PATH";
	const parts = (env[pathKey] ?? "").split(delimiter).filter(Boolean);
	for (const dir of extraBinDirs()) if (!parts.includes(dir)) parts.push(dir);
	env[pathKey] = parts.join(delimiter);
	env.TERM = "xterm-256color";
	env.COLORTERM = "truecolor";
	return env;
}

/** The environment every child process (omp, shells, git) is spawned with. */
export function userEnv(options?: { retryIfFallback?: boolean }): Promise<NodeJS.ProcessEnv> {
	if (options?.retryIfFallback && usedFallback && !loading) {
		envPromise = null;
	}
	if (!envPromise) {
		loading = true;
		envPromise = loadShellEnv()
			.then(finalizeEnv)
			.finally(() => {
				loading = false;
			});
	}
	return envPromise;
}

/** node-pty wants `Record<string, string>`; drop unset variables instead of casting them away. */
export function ptyEnv(env: NodeJS.ProcessEnv): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) if (value !== undefined) out[key] = value;
	return out;
}
