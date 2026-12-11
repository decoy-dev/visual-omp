/**
 * Direct two-connection NDJSON lookup against omp's local Collab host registry
 * (`~/.omp/run/collab-hosts/<entryId>.json`), matching upstream oh-my-pi v19.4.11
 * `collab/registry.ts` and `crates/natives/src/ipc/endpoint.rs`.
 *
 * Read-only consumer: validates directory ownership/permissions, metadata version 1,
 * and strict endpoint shapes before connecting. Any failure returns null so SessionHost
 * falls back cleanly to `omp collab list/link --json`.
 */
import { lstatSync, readdirSync, realpathSync, type Stats } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { findRoomHost, type RegisteredHost } from "./room-host";

export const COLLAB_REGISTRY_VERSION = 1;
const MAX_META_BYTES = 16 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_QUERY_TIMEOUT_MS = 1_500;
const LIST_CONCURRENCY = 8;

const DiscoveryMetaSchema = z.object({
	version: z.literal(COLLAB_REGISTRY_VERSION),
	instanceId: z.string().regex(/^[a-z0-9-]{4,64}$/i),
	pid: z.number().int().positive(),
	endpoint: z.string().min(1).max(1024),
	createdAt: z.number().finite(),
	token: z.string().min(1).max(512),
});

type DiscoveryMeta = z.infer<typeof DiscoveryMetaSchema>;

const SnapshotPayloadSchema = z.object({
	instanceId: z.string().min(1).max(64).optional(),
	generation: z.number().int().positive(),
	pid: z.number().int().positive(),
	startedAt: z.number().finite(),
	sessionId: z.string().nullable().optional(),
	cwd: z.string(),
	access: z.enum(["view", "control"]).optional(),
});

export interface CollabRegistryHost extends RegisteredHost {
	generation: number;
	sessionId: string | null;
	cwd: string;
	access: "view" | "control";
}

export interface CollabRoomDiscoverySearch {
	pid: number | undefined;
	extraPids?: readonly number[];
	spawnedAt: number;
	relayUrl: string;
	roomId: string;
	ruledOut: Set<string>;
	env?: NodeJS.ProcessEnv;
	dir?: string;
	timeoutMs?: number;
}

/** Match upstream `oh-my-pi/crates/natives/src/ipc/endpoint.rs:sanitize_stem`. */
export function sanitizeEndpointStem(name: string): string {
	return name.replace(/[^A-Za-z0-9._-]/g, "_");
}

/** Profile-independent runtime directory matching upstream `collabHostsRuntimeDir()`. */
export function collabHostsDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
	const home = platform === "win32"
		? (env.USERPROFILE || env.HOME || homedir())
		: (env.HOME || homedir());
	const configDir = env.PI_CONFIG_DIR?.trim() || ".omp";
	return join(home, configDir, "run", "collab-hosts");
}

function assertPrivateDirStats(dir: string, st: Stats, platform: NodeJS.Platform): void {
	if (st.isSymbolicLink()) throw new Error(`collab registry directory is a symlink: ${dir}`);
	if (!st.isDirectory()) throw new Error(`collab registry path is not a directory: ${dir}`);
	if (platform === "win32") return;
	const uid = process.geteuid?.() ?? process.getuid?.();
	if (uid !== undefined && st.uid !== uid) {
		throw new Error(`collab registry directory is not owned by the current user: ${dir}`);
	}
	if ((st.mode & 0o077) !== 0) {
		throw new Error(`collab registry directory has unsafe permissions: ${dir}`);
	}
}

/**
 * Verify that `dir` is a real directory owned by the current user with owner-only
 * POSIX permissions (`(mode & 0o077) === 0`). Rejects symlinks on every platform.
 */
export async function assertPrivateDir(dir: string, platform: NodeJS.Platform = process.platform): Promise<void> {
	const st = await lstat(dir);
	assertPrivateDirStats(dir, st, platform);
}

const RELOCATED_UNIX_RE = /^\/tmp\/omp-(\d+)\/([0-9a-f]{16})\.sock$/;
const WINDOWS_PIPE_RE = /^\\\\\.\\pipe\\omp-([A-Za-z0-9._-]+)-([0-9a-f]{16})$/;

/**
 * Validate `meta.endpoint` against ONLY the 3 shapes emitted by upstream `endpoint.rs`:
 * 1. `<collabHostsDir>/<sanitizedEntryId>.sock` (POSIX)
 * 2. `/tmp/omp-<euid>/<16-hex>.sock` (POSIX SUN_PATH_MAX relocation)
 * 3. `\\.\pipe\omp-<stem>-<16-hex>` (Windows named pipe)
 */
export function isValidRegistryEndpoint(
	endpoint: string,
	hostsDir: string,
	entryId: string,
	options?: { platform?: NodeJS.Platform; euid?: number; resolvedHostsDir?: string },
): boolean {
	if (!endpoint || endpoint.includes("\0") || endpoint.includes("\n") || endpoint.includes("\r")) return false;
	const platform = options?.platform ?? process.platform;
	const stem = sanitizeEndpointStem(entryId);
	if (!stem) return false;
	if (platform === "win32") {
		const match = WINDOWS_PIPE_RE.exec(endpoint);
		return match !== null && match[1] === stem;
	}
	if (endpoint.split("/").includes("..")) return false;
	const expectedFilename = `${stem}.sock`;
	if (endpoint === resolve(hostsDir, expectedFilename)) return true;
	if (options?.resolvedHostsDir && endpoint === resolve(options.resolvedHostsDir, expectedFilename)) return true;
	const relocated = RELOCATED_UNIX_RE.exec(endpoint);
	if (!relocated) return false;
	const euid = options?.euid ?? process.geteuid?.() ?? process.getuid?.();
	return euid !== undefined && relocated[1] === String(euid);
}

/** One-request-per-connection line-framed NDJSON exchange over Unix socket or Windows named pipe. */
export function ndjsonExchange(
	endpoint: string,
	payload: Record<string, unknown>,
	timeoutMs = DEFAULT_QUERY_TIMEOUT_MS,
): Promise<Record<string, unknown> | null> {
	const { promise, resolve: settle } = Promise.withResolvers<Record<string, unknown> | null>();
	let settled = false;
	let socket: ReturnType<typeof createConnection> | null = null;
	const finish = (value: Record<string, unknown> | null) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		if (socket && !socket.destroyed) socket.destroy();
		settle(value);
	};
	const timer = setTimeout(() => finish(null), timeoutMs);
	timer.unref();
	try {
		socket = createConnection(endpoint);
	} catch {
		finish(null);
		return promise;
	}
	const chunks: Buffer[] = [];
	let totalBytes = 0;
	const tryParseLine = (raw: string) => {
		const line = raw.trim();
		if (!line) { finish(null); return; }
		try {
			const parsed: unknown = JSON.parse(line);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				finish(parsed as Record<string, unknown>);
				return;
			}
		} catch {}
		finish(null);
	};
	socket.on("connect", () => {
		if (settled || !socket) return;
		socket.write(`${JSON.stringify(payload)}\n`);
	});
	socket.on("data", chunk => {
		if (settled) return;
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		totalBytes += buf.byteLength;
		if (totalBytes > MAX_RESPONSE_BYTES) {
			finish(null);
			return;
		}
		chunks.push(buf);
		const newlineIdx = buf.indexOf(0x0a);
		if (newlineIdx >= 0) {
			const text = Buffer.concat(chunks, totalBytes).toString("utf8");
			const nl = text.indexOf("\n");
			tryParseLine(nl >= 0 ? text.slice(0, nl) : text);
		}
	});
	socket.on("end", () => {
		if (settled) return;
		if (totalBytes > 0) tryParseLine(Buffer.concat(chunks, totalBytes).toString("utf8"));
		else finish(null);
	});
	socket.on("error", () => finish(null));
	socket.on("close", () => finish(null));
	return promise;
}

interface VerifiedEntry {
	meta: DiscoveryMeta;
	host: CollabRegistryHost;
}

async function readVerifiedEntry(
	dir: string,
	resolvedHostsDir: string | undefined,
	fileName: string,
	ruledOut: ReadonlySet<string>,
	timeoutMs: number,
): Promise<VerifiedEntry | null> {
	const entryId = basename(fileName, ".json");
	if (!entryId || entryId === "." || entryId === "..") return null;
	const metaPath = join(dir, fileName);
	let rawText: string;
	try {
		const st = await lstat(metaPath);
		if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_META_BYTES) return null;
		rawText = await readFile(metaPath, "utf8");
	} catch {
		return null;
	}
	let rawJson: unknown;
	try { rawJson = JSON.parse(rawText); } catch { return null; }
	const parsedMeta = DiscoveryMetaSchema.safeParse(rawJson);
	if (!parsedMeta.success) return null;
	const meta = parsedMeta.data;
	if (ruledOut.has(meta.instanceId)) return null;
	if (!isValidRegistryEndpoint(meta.endpoint, dir, entryId, { resolvedHostsDir })) return null;
	// For POSIX relocated endpoints under /tmp/omp-<euid>/, verify the relocation dir is also private.
	if (process.platform !== "win32" && RELOCATED_UNIX_RE.test(meta.endpoint)) {
		try { await assertPrivateDir(dirname(meta.endpoint)); } catch { return null; }
	}
	// Connection 1: request live snapshot metadata.
	const reply = await ndjsonExchange(meta.endpoint, { v: COLLAB_REGISTRY_VERSION, token: meta.token, op: "snapshot" }, timeoutMs);
	if (!reply || reply.ok !== true || reply.v !== COLLAB_REGISTRY_VERSION) return null;
	const snap = SnapshotPayloadSchema.safeParse(reply.snapshot);
	if (!snap.success) return null;
	if (snap.data.pid !== meta.pid) return null;
	const access = snap.data.access ?? "control";
	if (access !== "control") return null;
	const host: CollabRegistryHost = {
		instanceId: snap.data.instanceId ?? meta.instanceId,
		generation: snap.data.generation,
		pid: snap.data.pid,
		startedAt: snap.data.startedAt,
		sessionId: snap.data.sessionId ?? null,
		cwd: snap.data.cwd,
		access,
	};
	return { meta, host };
}

/**
 * Discover a matching Collab room directly via omp's local NDJSON registry using two
 * one-request-per-connection exchanges (`snapshot` then `link`).
 * Returns null whenever direct discovery is unavailable, fails validation, or finds no match.
 */
export async function discoverCollabRoomHost(
	search: CollabRoomDiscoverySearch,
): Promise<{ host: CollabRegistryHost; link: string } | null> {
	const dir = search.dir ?? collabHostsDir(search.env);
	const timeoutMs = search.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
	let names: string[];
	let resolvedHostsDir: string | undefined;
	try {
		assertPrivateDirStats(dir, lstatSync(dir), process.platform);
		resolvedHostsDir = process.platform !== "win32" ? realpathSync(dir) : undefined;
		names = readdirSync(dir);
	} catch {
		return null;
	}
	const files = names.filter(name => name.endsWith(".json")).sort();
	if (files.length === 0) return null;

	const verified: VerifiedEntry[] = [];
	let cursor = 0;
	const worker = async (): Promise<void> => {
		while (cursor < files.length) {
			const fileName = files[cursor++]!;
			const entry = await readVerifiedEntry(dir, resolvedHostsDir, fileName, search.ruledOut, timeoutMs);
			if (entry) verified.push(entry);
		}
	};
	await Promise.all(Array.from({ length: Math.min(LIST_CONCURRENCY, files.length) }, worker));
	if (verified.length === 0) return null;

	const byInstance = new Map<string, VerifiedEntry>();
	for (const entry of verified) byInstance.set(entry.host.instanceId, entry);

	return findRoomHost(
		verified.map(entry => entry.host),
		{
			pid: search.pid,
			extraPids: search.extraPids,
			spawnedAt: search.spawnedAt,
			relayUrl: search.relayUrl,
			roomId: search.roomId,
			ruledOut: search.ruledOut,
			// Connection 2: request capability link bound to the generation observed on Connection 1.
			linkFor: async instanceId => {
				const entry = byInstance.get(instanceId);
				if (!entry) throw new Error("registry host disappeared");
				const reply = await ndjsonExchange(
					entry.meta.endpoint,
					{
						v: COLLAB_REGISTRY_VERSION,
						token: entry.meta.token,
						op: "link",
						access: "control",
						generation: entry.host.generation,
					},
					timeoutMs,
				);
				if (!reply || reply.ok !== true || reply.v !== COLLAB_REGISTRY_VERSION || typeof reply.url !== "string" || !reply.url) {
					throw new Error(typeof reply?.error === "string" ? reply.error : "link_unavailable");
				}
				return reply.url;
			},
		},
	);
}
