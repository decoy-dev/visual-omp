import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	assertPrivateDir,
	COLLAB_REGISTRY_VERSION,
	collabHostsDir,
	discoverCollabRoomHost,
	isValidRegistryEndpoint,
	sanitizeEndpointStem,
} from "./collab-registry";

const servers: Server[] = [];
const dirs: string[] = [];

afterEach(async () => {
	await Promise.all(servers.splice(0).map(server => new Promise<void>(done => server.close(() => done()))));
	await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function tempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

async function listenNdjson(
	endpoint: string,
	onRequest: (request: Record<string, unknown>, connectionIndex: number) => Record<string, unknown>,
): Promise<{ server: Server; requests: Array<{ connection: number; request: Record<string, unknown> }> }> {
	const requests: Array<{ connection: number; request: Record<string, unknown> }> = [];
	let connectionCount = 0;
	const server = createServer(socket => {
		const conn = ++connectionCount;
		let buffer = "";
		socket.on("data", chunk => {
			buffer += chunk.toString("utf8");
			const newline = buffer.indexOf("\n");
			if (newline < 0) return;
			const line = buffer.slice(0, newline).trim();
			buffer = buffer.slice(newline + 1);
			let parsed: Record<string, unknown> = {};
			try { parsed = JSON.parse(line) as Record<string, unknown>; } catch {}
			requests.push({ connection: conn, request: parsed });
			const reply = onRequest(parsed, conn);
			socket.end(`${JSON.stringify(reply)}\n`);
		});
	});
	await new Promise<void>((res, rej) => {
		server.once("error", rej);
		server.listen(endpoint, () => { server.off("error", rej); res(); });
	});
	servers.push(server);
	return { server, requests };
}

describe("collab-registry helpers", () => {
	it("computes the profile-independent runtime directory across POSIX and Windows", () => {
		expect(collabHostsDir({ HOME: "/home/alice" }, "linux")).toBe(join("/home/alice", ".omp", "run", "collab-hosts"));
		expect(collabHostsDir({ HOME: "/home/alice", PI_CONFIG_DIR: ".custom-omp" }, "darwin")).toBe(
			join("/home/alice", ".custom-omp", "run", "collab-hosts"),
		);
		expect(collabHostsDir({ USERPROFILE: "C:\\Users\\Alice" }, "win32")).toBe(
			join("C:\\Users\\Alice", ".omp", "run", "collab-hosts"),
		);
	});

	it("validates only the three endpoint.rs shapes and rejects arbitrary or malformed paths", () => {
		const hostsDir = resolve("/home/alice/.omp/run/collab-hosts");
		const entryId = "inst-1234-1";
		const stem = sanitizeEndpointStem(entryId);

		// Shape 1: direct POSIX socket under collab-hosts
		expect(isValidRegistryEndpoint(resolve(hostsDir, `${stem}.sock`), hostsDir, entryId, { platform: "linux", euid: 1000 })).toBe(true);
		expect(isValidRegistryEndpoint(resolve(hostsDir, "other.sock"), hostsDir, entryId, { platform: "linux", euid: 1000 })).toBe(false);
		expect(isValidRegistryEndpoint("/tmp/evil.sock", hostsDir, entryId, { platform: "linux", euid: 1000 })).toBe(false);
		expect(isValidRegistryEndpoint(`${hostsDir}/../escape/${stem}.sock`, hostsDir, entryId, { platform: "linux", euid: 1000 })).toBe(false);

		// Shape 2: POSIX SUN_PATH_MAX relocated socket under /tmp/omp-<euid>/<16-hex>.sock
		expect(isValidRegistryEndpoint("/tmp/omp-1000/0123456789abcdef.sock", hostsDir, entryId, { platform: "linux", euid: 1000 })).toBe(true);
		expect(isValidRegistryEndpoint("/tmp/omp-9999/0123456789abcdef.sock", hostsDir, entryId, { platform: "linux", euid: 1000 })).toBe(false);
		expect(isValidRegistryEndpoint("/tmp/omp-1000/short.sock", hostsDir, entryId, { platform: "linux", euid: 1000 })).toBe(false);
		expect(isValidRegistryEndpoint("/tmp/omp-1000/0123456789ABCDEF.sock", hostsDir, entryId, { platform: "linux", euid: 1000 })).toBe(false);

		// Shape 3: Windows named pipe \\.\pipe\omp-<stem>-<16-hex>
		expect(isValidRegistryEndpoint(`\\\\.\\pipe\\omp-${stem}-0123456789abcdef`, hostsDir, entryId, { platform: "win32" })).toBe(true);
		expect(isValidRegistryEndpoint("\\\\.\\pipe\\omp-wrong-0123456789abcdef", hostsDir, entryId, { platform: "win32" })).toBe(false);
		expect(isValidRegistryEndpoint("\\\\.\\pipe\\arbitrary", hostsDir, entryId, { platform: "win32" })).toBe(false);
		expect(isValidRegistryEndpoint("/tmp/omp-1000/0123456789abcdef.sock", hostsDir, entryId, { platform: "win32" })).toBe(false);
	});
});

describe.skipIf(process.platform === "win32")("collab-registry POSIX discovery", () => {
	it("discovers a live room via two one-request-per-connection NDJSON exchanges (snapshot then link)", async () => {
		const root = await tempDir("vomp-collab-reg-");
		const hostsDir = join(root, "collab-hosts");
		await mkdir(hostsDir, { mode: 0o700 });
		const entryId = "inst-live-1";
		const sockPath = join(hostsDir, `${entryId}.sock`);
		const relayUrl = "ws://127.0.0.1:45123";
		const roomId = "room-direct-1";
		const expectedLink = `http://localhost:1/#${relayUrl}/r/${roomId}.secretkey`;
		const token = "secret-token-1";

		const { requests } = await listenNdjson(sockPath, req => {
			if (req.token !== token) return { v: COLLAB_REGISTRY_VERSION, ok: false, error: "unauthorized" };
			if (req.op === "snapshot") {
				return {
					v: COLLAB_REGISTRY_VERSION,
					ok: true,
					snapshot: {
						instanceId: entryId,
						generation: 3,
						pid: 4242,
						startedAt: 2000,
						sessionId: "sess-1",
						cwd: "/project",
						access: "control",
					},
				};
			}
			if (req.op === "link") {
				return { v: COLLAB_REGISTRY_VERSION, ok: true, url: expectedLink, generation: req.generation };
			}
			return { v: COLLAB_REGISTRY_VERSION, ok: false, error: "unknown_op" };
		});

		await writeFile(
			join(hostsDir, `${entryId}.json`),
			JSON.stringify({ version: 1, instanceId: entryId, pid: 4242, endpoint: sockPath, createdAt: 2000, token }),
			{ mode: 0o600 },
		);

		const found = await discoverCollabRoomHost({
			pid: 1000,
			extraPids: [4242],
			spawnedAt: 1500,
			relayUrl,
			roomId,
			ruledOut: new Set(),
			dir: hostsDir,
		});

		expect(found).toEqual({
			host: {
				instanceId: entryId,
				generation: 3,
				pid: 4242,
				startedAt: 2000,
				sessionId: "sess-1",
				cwd: "/project",
				access: "control",
			},
			link: expectedLink,
		});
		expect(requests).toHaveLength(2);
		expect(requests[0]).toEqual({ connection: 1, request: { v: 1, token, op: "snapshot" } });
		expect(requests[1]).toEqual({ connection: 2, request: { v: 1, token, op: "link", access: "control", generation: 3 } });
	});

	it("rejects symlinked or world-writable collab-hosts directories, version 2 metadata, arbitrary endpoints, and stale_generation", async () => {
		const root = await tempDir("vomp-collab-sec-");
		const realDir = join(root, "real");
		const symDir = join(root, "sym");
		await mkdir(realDir, { mode: 0o700 });
		await symlink(realDir, symDir);
		await expect(assertPrivateDir(symDir)).rejects.toThrow(/symlink/);
		expect(await discoverCollabRoomHost({ pid: 1, spawnedAt: 0, relayUrl: "ws://127.0.0.1:1", roomId: "r", ruledOut: new Set(), dir: symDir })).toBeNull();

		await chmod(realDir, 0o777);
		await expect(assertPrivateDir(realDir)).rejects.toThrow(/unsafe permissions/);
		expect(await discoverCollabRoomHost({ pid: 1, spawnedAt: 0, relayUrl: "ws://127.0.0.1:1", roomId: "r", ruledOut: new Set(), dir: realDir })).toBeNull();

		await chmod(realDir, 0o700);
		// Arbitrary socket outside collab-hosts must never be dialed.
		const evilSock = join(root, "evil.sock");
		const { requests: evilHits } = await listenNdjson(evilSock, () => ({ v: 1, ok: true }));
		await writeFile(
			join(realDir, "evil-entry.json"),
			JSON.stringify({ version: 1, instanceId: "evil-entry", pid: 77, endpoint: evilSock, createdAt: 1000, token: "t" }),
		);
		// Version 2 metadata must be skipped.
		const v2Sock = join(realDir, "v2-entry.sock");
		const { requests: v2Hits } = await listenNdjson(v2Sock, () => ({ v: 1, ok: true }));
		await writeFile(
			join(realDir, "v2-entry.json"),
			JSON.stringify({ version: 2, instanceId: "v2-entry", pid: 78, endpoint: v2Sock, createdAt: 1000, token: "t" }),
		);
		// stale_generation on link exchange must return null so SessionHost falls back to CLI.
		const staleSock = join(realDir, "stale-entry.sock");
		await listenNdjson(staleSock, req => {
			if (req.op === "snapshot") {
				return { v: 1, ok: true, snapshot: { instanceId: "stale-entry", generation: 1, pid: 79, startedAt: 1000, sessionId: null, cwd: "/p", access: "control" } };
			}
			return { v: 1, ok: false, error: "stale_generation" };
		});
		await writeFile(
			join(realDir, "stale-entry.json"),
			JSON.stringify({ version: 1, instanceId: "stale-entry", pid: 79, endpoint: staleSock, createdAt: 1000, token: "t" }),
		);

		const found = await discoverCollabRoomHost({ pid: 79, spawnedAt: 500, relayUrl: "ws://127.0.0.1:1", roomId: "r", ruledOut: new Set(), dir: realDir });
		expect(found).toBeNull();
		expect(evilHits).toHaveLength(0);
		expect(v2Hits).toHaveLength(0);
	});
});
