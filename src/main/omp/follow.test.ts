import { unwatchFile, watchFile } from "node:fs";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	broadcast: vi.fn(),
	sessionOwnership: vi.fn(async () => new Map()),
}));

vi.mock("../ipc", () => ({ broadcast: mocks.broadcast }));
vi.mock("./elsewhere", () => ({ sessionOwnership: mocks.sessionOwnership }));

import { followedSessionFiles, followSessions } from "./follow";

describe("followSessions", () => {
	const tempDirs: string[] = [];
	const cleanupWatchers: Array<() => void> = [];

	afterEach(async () => {
		followSessions([]);
		for (const dispose of cleanupWatchers.splice(0)) dispose();
		for (const dir of tempDirs.splice(0)) {
			await rm(dir, { recursive: true, force: true });
		}
		mocks.broadcast.mockReset();
		mocks.sessionOwnership.mockReset().mockResolvedValue(new Map());
	});

	it("removes only its own watchFile listener when unfollowing a missing session file", async () => {
		const dir = await mkdtemp(join(tmpdir(), "follow-unwatch-"));
		tempDirs.push(dir);
		const file = join(dir, "missing.jsonl");

		let externalHits = 0;
		const externalListener = () => {
			externalHits++;
		};
		watchFile(file, { interval: 50, persistent: false }, externalListener);
		cleanupWatchers.push(() => unwatchFile(file, externalListener));

		// Because `file` does not exist yet, fs.watch throws ENOENT on every platform and Follower falls back to watchFile.
		followSessions([file]);
		expect(followedSessionFiles()).toEqual([file]);

		followSessions([]);
		expect(followedSessionFiles()).toEqual([]);
		mocks.broadcast.mockClear();

		const line = `${JSON.stringify({ type: "session", id: "sess-1", cwd: dir, timestamp: "2026-01-01T00:00:00.000Z" })}\n`;
		await writeFile(file, line, "utf8");
		await new Promise(resolve => setTimeout(resolve, 120));
		await appendFile(file, `${JSON.stringify({ type: "message", id: "m1", parentId: null, message: { role: "user", content: "hi" } })}\n`, "utf8");

		await expect.poll(() => externalHits, { timeout: 2500 }).toBeGreaterThan(0);

		// Give the old poll interval a tick to verify Follower's own listener was removed and no tail events fire.
		await new Promise(resolve => setTimeout(resolve, 200));
		const tailBroadcasts = mocks.broadcast.mock.calls.filter(([channel]) => channel === "sessions:tail");
		expect(tailBroadcasts).toHaveLength(0);
	});
});
