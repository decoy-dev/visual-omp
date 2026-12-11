/**
 * Whether a saved session is open in an omp process outside this app, so it opens read-only (two
 * writers must never share one session file).
 *
 * omp 18.14 holds an OS lease keyed by the session header id. Read that lease first:
 * a lock sidecar on macOS (`flock`) and Linux (`F_OFD_SETLK` OFD record locks in omp 19.0.1+,
 * with legacy abstract-socket check on Linux for omp 18.14 through 19.0.0), or a named mutex on Windows.
 * Lease sidecars are persistent, so their existence alone never establishes ownership.
 * If the header or lease cannot be read, use writable descriptors and terminal breadcrumbs
 * as a conservative fallback. An unreadable fallback keeps the answer unknown.
 */
import { execFile } from "node:child_process";
import { lstat, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { SessionOwnership } from "@shared/ipc";
import { userEnv } from "../env";
import { listHosts } from "./host";
import { agentDir } from "./paths";
import { leaseMemoryName } from "./lease-name";
import { resolveExecutable } from "../services/executable";

interface Run {
	stdout: string;
	stderr: string;
	/** Exit code; null when the process could not start, timed out or overflowed its buffer. */
	code: number | null;
}

async function run(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<Run> {
	const executable = await resolveExecutable(command, env);
	if (!executable) return { stdout: "", stderr: "", code: null };
	const { promise, resolve } = Promise.withResolvers<Run>();
	execFile(executable, args, { env, timeout: 5000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
		const code = error === null ? 0 : typeof error.code === "number" && !error.killed ? error.code : null;
		resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code });
	});
	return promise;
}

/** Terminals (breadcrumb-style names) running an omp this app did not start; null when `ps` failed. */
async function ompTerminals(env: NodeJS.ProcessEnv, ours: ReadonlySet<number>): Promise<Set<string> | null> {
	const { stdout, code } = await run("ps", ["-A", "-o", "pid=,tty=,comm=,args="], env);
	if (code !== 0) return null;
	const terminals = new Set<string>();
	for (const line of stdout.split("\n")) {
		const match = /^\s*(\d+)\s+(\S+)\s+(\S+)\s+(\S+)/.exec(line);
		if (!match?.[1] || !match[2] || !match[3] || !match[4] || ours.has(Number(match[1]))) continue;
		// Installed omp is a compiled binary named `cli.js`; argv[0] is still `omp` when launched by name.
		const names = [basename(match[3]), basename(match[4])];
		if (!names.some(name => name === "omp" || name === "omp.exe")) continue;
		// ps prints mac ttys as "s000" for /dev/ttys000 and Linux as "pts/3"; breadcrumbs use the device name.
		const tty = match[2].replace(/\//g, "-");
		terminals.add(tty);
		terminals.add(`tty${tty}`);
	}
	return terminals;
}

/** Files some process other than this app holds open for writing; null when `lsof` failed. */
async function writtenFiles(files: readonly string[], env: NodeJS.ProcessEnv, ours: ReadonlySet<number>): Promise<Set<string> | null> {
	const written = new Set<string>();
	if (files.length === 0) return written;
	const { stdout, stderr, code } = await run("lsof", ["-w", "-F", "pan", "--", ...files], env);
	// lsof exits 1 when some named file has no holder; anything on stderr is a real error.
	if ((code !== 0 && code !== 1) || stderr.trim()) return null;
	let pid = 0;
	let writable = false;
	for (const line of stdout.split("\n")) {
		const value = line.slice(1);
		if (line.startsWith("p")) pid = Number(value);
		else if (line.startsWith("a")) writable = value === "w" || value === "u";
		else if (line.startsWith("n") && writable && !ours.has(pid)) written.add(value);
	}
	return written;
}

/** Read only omp's bounded header prefix, including its optional title slot. */
async function headerId(file: string): Promise<string | null> {
	const handle = await open(file, "r");
	try {
		const buffer = Buffer.alloc(64 * 1024);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
		for (const line of lines.slice(0, 2)) {
			const entry: unknown = JSON.parse(line ?? "");
			if (!entry || typeof entry !== "object" || !("type" in entry)) return null;
			if (entry.type === "session" && "id" in entry && typeof entry.id === "string") return entry.id;
			if (entry.type !== "title") return null;
		}
		return null;
	} finally {
		await handle.close();
	}
}

/** Machine-global leases ignore PI_CODING_AGENT_DIR and profile selection, as omp does. */
async function ownersDir(env: NodeJS.ProcessEnv): Promise<string | null> {
	if (env.PI_TEST_SESSION_OWNERS_DIR) return resolve(env.PI_TEST_SESSION_OWNERS_DIR);
	if ((process.platform === "linux" || process.platform === "darwin") && env.XDG_STATE_HOME) {
		const root = join(env.XDG_STATE_HOME, "omp");
		try {
			await stat(root);
			return join(root, "run", "session-owners");
		} catch (error) {
			if (!(error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR"))) return null;
		}
	}
	return join(homedir(), env.PI_CONFIG_DIR || ".omp", "run", "session-owners");
}

/**
 * Check a batch of POSIX lock sidecars (`flock` on macOS, `F_OFD_SETLK` on Linux) in a single
 * `lsof` invocation without acquiring or modifying any lease. Entries mapped to `null` request fallback.
 */
async function sidecarOwnershipBatch(
	dir: string,
	sidecars: readonly string[],
	env: NodeJS.ProcessEnv,
	ours: ReadonlySet<number>,
): Promise<Map<string, SessionOwnership | null>> {
	const states = new Map<string, SessionOwnership | null>();
	if (sidecars.length === 0) return states;
	try {
		const parent = await lstat(dir);
		if (!parent.isDirectory() || (process.getuid && parent.uid !== process.getuid()) || (parent.mode & 0o077) !== 0) {
			for (const sidecar of sidecars) states.set(sidecar, null);
			return states;
		}
	} catch (error) {
		const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
		for (const sidecar of sidecars) states.set(sidecar, missing ? "free" : null);
		return states;
	}

	const existing: string[] = [];
	await Promise.all(sidecars.map(async sidecar => {
		try {
			await stat(sidecar);
			existing.push(sidecar);
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") states.set(sidecar, "free");
			else states.set(sidecar, null);
		}
	}));
	if (existing.length === 0) return states;

	// Darwin's lsof does not expose flock state and Linux OFD record locks are per-open-file-description.
	// omp retains this descriptor only while holding the lease; failed contenders immediately close theirs.
	if (existing.length === 1) {
		const sidecar = existing[0]!;
		const reply = await run("lsof", ["-w", "-F", "p", "--", sidecar], env);
		if ((reply.code !== 0 && reply.code !== 1) || reply.stderr.trim()) {
			states.set(sidecar, null);
		} else {
			const held = reply.stdout.split("\n").some(line => /^p\d+$/.test(line) && !ours.has(Number(line.slice(1))));
			states.set(sidecar, held ? "elsewhere" : "free");
		}
		return states;
	}

	const realDir = await realpath(dir).catch(() => null);
	const aliasToSidecar = new Map<string, string>();
	for (const sidecar of existing) {
		aliasToSidecar.set(sidecar, sidecar);
		if (realDir) aliasToSidecar.set(join(realDir, basename(sidecar)), sidecar);
	}
	const reply = await run("lsof", ["-w", "-F", "pn", "--", ...existing], env);
	if ((reply.code !== 0 && reply.code !== 1) || reply.stderr.trim()) {
		for (const sidecar of existing) states.set(sidecar, null);
		return states;
	}
	const held = new Set<string>();
	let pid = 0;
	for (const line of reply.stdout.split("\n")) {
		if (/^p\d+$/.test(line)) {
			pid = Number(line.slice(1));
		} else if (line.startsWith("n") && pid > 0 && !ours.has(pid)) {
			const pathText = line.slice(1);
			const matched = aliasToSidecar.get(pathText) ?? aliasToSidecar.get(resolve(pathText));
			if (matched) held.add(matched);
		}
	}
	for (const sidecar of existing) {
		states.set(sidecar, held.has(sidecar) ? "elsewhere" : "free");
	}
	return states;
}

/** Read Linux `/proc/net/unix` once for a batch of leases. */
async function readLinuxAbstractSockets(): Promise<{ ok: boolean; sockets: Set<string> }> {
	const sockets = new Set<string>();
	try {
		const raw = await readFile("/proc/net/unix", "utf8");
		if (!/^\s*Num\s+RefCount\s+Protocol\s+Flags\s+Type\s+St\s+Inode\s+Path/.test(raw)) {
			return { ok: false, sockets };
		}
		for (const line of raw.split("\n")) {
			const pathField = line.trim().split(/\s+/).at(7);
			if (pathField?.startsWith("@")) sockets.add(pathField);
		}
		return { ok: true, sockets };
	} catch {
		return { ok: false, sockets };
	}
}

const SAFE_WINDOWS_MUTEX_RE = /^Global\\[A-Za-z0-9._-]+$/;

/** Observe a batch of Windows global mutex leases in a single `powershell.exe` invocation. */
async function windowsMutexOwnershipBatch(
	sidecars: readonly string[],
	env: NodeJS.ProcessEnv,
): Promise<Map<string, SessionOwnership | null>> {
	const states = new Map<string, SessionOwnership | null>();
	if (sidecars.length === 0) return states;
	const entries: { sidecar: string; name: string }[] = [];
	for (const sidecar of sidecars) {
		const name = `Global\\${leaseMemoryName(sidecar)}`;
		if (!SAFE_WINDOWS_MUTEX_RE.test(name)) {
			states.set(sidecar, null);
			continue;
		}
		entries.push({ sidecar, name });
	}
	if (entries.length === 0) return states;
	// omp's mutex is held by object lifetime, without thread-affine mutex ownership.
	// OpenExisting only observes each object and never creates or waits on it.
	const literalList = entries.map(entry => `'${entry.name}'`).join(",");
	const script = `$ErrorActionPreference='Stop'; @(${literalList}) | ForEach-Object { try { $m=[System.Threading.Mutex]::OpenExisting($_,[System.Security.AccessControl.MutexRights]::Synchronize); $m.Dispose(); 'held' } catch [System.Threading.WaitHandleCannotBeOpenedException] { 'free' } }`;
	const reply = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], env);
	if (reply.code !== 0 || reply.stderr.trim()) {
		for (const entry of entries) states.set(entry.sidecar, null);
		return states;
	}
	const lines = reply.stdout.trim() ? reply.stdout.trim().split(/\r?\n/).map(line => line.trim()) : [];
	if (lines.length !== entries.length) {
		for (const entry of entries) states.set(entry.sidecar, null);
		return states;
	}
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index]!;
		const token = lines[index];
		states.set(entry.sidecar, token === "held" ? "elsewhere" : token === "free" ? "free" : null);
	}
	return states;
}

/** Prefer the session-id lease (batched per poll), falling back only for files whose lease could not be read. */
export async function sessionOwnership(files: readonly string[]): Promise<Map<string, SessionOwnership>> {
	const result = new Map<string, SessionOwnership>();
	if (!files.length) return result;
	const uniqueFiles = [...new Set(files)];
	const env = await userEnv();
	const dir = await ownersDir(env);
	const ours = new Set(listHosts().flatMap(host => (host.pid ? [host.pid] : [])));
	ours.add(process.pid);

	const fallback: string[] = [];
	if (!dir) {
		fallback.push(...uniqueFiles);
	} else {
		const fileSidecar = new Map<string, string>();
		const uniqueSidecars = new Set<string>();
		const resolvedIds = await Promise.all(uniqueFiles.map(async file => {
			try {
				const id = await headerId(file);
				// omp hashes non-token ids with Bun.wyhash; these unusual headers use the fallback.
				if (!id || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) return null;
				return id;
			} catch {
				return null;
			}
		}));
		for (let index = 0; index < uniqueFiles.length; index++) {
			const file = uniqueFiles[index]!;
			const id = resolvedIds[index];
			if (!id) {
				fallback.push(file);
				continue;
			}
			const sidecar = resolve(dir, `${id}.lock`);
			fileSidecar.set(file, sidecar);
			uniqueSidecars.add(sidecar);
		}

		const sidecarStates = new Map<string, SessionOwnership | null>();
		if (uniqueSidecars.size > 0) {
			const sidecarList = [...uniqueSidecars];
			if (process.platform === "linux") {
				// Read /proc/net/unix once for legacy abstract sockets (omp 18.14 through 19.0.0)
				// and batch all remaining sidecar locks (omp 19.0.1+) in one lsof call.
				const unix = await readLinuxAbstractSockets();
				const remaining: string[] = [];
				for (const sidecar of sidecarList) {
					if (unix.ok && unix.sockets.has(`@${leaseMemoryName(sidecar)}`)) {
						sidecarStates.set(sidecar, "elsewhere");
					} else {
						remaining.push(sidecar);
					}
				}
				const batched = await sidecarOwnershipBatch(dir, remaining, env, ours);
				for (const sidecar of remaining) {
					const state = batched.get(sidecar) ?? null;
					if (state === "elsewhere") sidecarStates.set(sidecar, "elsewhere");
					else sidecarStates.set(sidecar, unix.ok && state === "free" ? "free" : null);
				}
			} else if (process.platform === "win32") {
				const batched = await windowsMutexOwnershipBatch(sidecarList, env);
				for (const [sidecar, state] of batched) sidecarStates.set(sidecar, state);
			} else {
				const batched = await sidecarOwnershipBatch(dir, sidecarList, env, ours);
				for (const [sidecar, state] of batched) sidecarStates.set(sidecar, state);
			}
		}

		for (const [file, sidecar] of fileSidecar) {
			const ownership = sidecarStates.get(sidecar) ?? null;
			if (ownership) result.set(file, ownership);
			else fallback.push(file);
		}
	}

	if (fallback.length) {
		for (const [file, ownership] of await fallbackOwnership(fallback, env, ours)) result.set(file, ownership);
	}
	return result;
}

/** Legacy observations are best effort; free requires every required observation to succeed. */
async function fallbackOwnership(files: readonly string[], env: NodeJS.ProcessEnv, ours: ReadonlySet<number>): Promise<Map<string, SessionOwnership>> {
	const result = new Map<string, SessionOwnership>();
	const unknownAll = (state: SessionOwnership) => {
		for (const file of files) result.set(file, state);
		return result;
	};
	if (process.platform === "win32") return unknownAll("unknown");
	const dir = join(agentDir(env), "terminal-sessions");
	let names: string[];
	try {
		names = await readdir(dir);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) return unknownAll("unknown");
		names = [];
	}
	/** Breadcrumb terminal ids naming each file. */
	const crumbs = new Map<string, string[]>();
	try {
		await Promise.all(
			names.map(async name => {
				const [, file] = (await readFile(join(dir, name), "utf8")).split("\n");
				if (file) crumbs.set(file, [...(crumbs.get(file) ?? []), name]);
			}),
		);
	} catch {
		// A breadcrumb that vanished or cannot be read might have named any of the files.
		return unknownAll("unknown");
	}
	const existing = (await Promise.all(files.map(async file => ((await stat(file).then(() => true, () => false)) ? file : null)))).filter(
		(file): file is string => file !== null,
	);
	const [terminals, written] = await Promise.all([ompTerminals(env, ours), writtenFiles(existing, env, ours)]);
	for (const file of files) {
		if (written?.has(file)) {
			result.set(file, "elsewhere");
			continue;
		}
		const ids = crumbs.get(file) ?? [];
		if (terminals && ids.some(id => terminals.has(id))) {
			result.set(file, "elsewhere");
			continue;
		}
		const unverifiable = ids.some(id => !/^(tty|pts-)/.test(id));
		result.set(file, !terminals || !written || !existing.includes(file) || unverifiable ? "unknown" : "free");
	}
	return result;
}
