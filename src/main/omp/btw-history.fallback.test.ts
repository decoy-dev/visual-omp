import type * as Fs from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => ({
	watchFile: vi.fn(),
	unwatchFile: vi.fn(),
	watch: vi.fn(),
}));

vi.mock("node:fs", async importOriginal => {
	const actual = await importOriginal<typeof Fs>();
	return {
		...actual,
		watch: (path: Fs.PathLike, options: unknown, listener: Fs.WatchListener<string | Buffer>) => {
			spies.watch(String(path));
			return actual.watch(path, options as Fs.WatchOptions, listener);
		},
		watchFile: (path: Fs.PathLike, options: unknown, listener: Fs.StatsListener) => {
			spies.watchFile(String(path));
			return actual.watchFile(path, options as { persistent?: boolean; interval?: number }, listener);
		},
		unwatchFile: (path: Fs.PathLike, listener?: Fs.StatsListener) => {
			spies.unwatchFile(String(path));
			return actual.unwatchFile(path, listener);
		},
	};
});

import { watchBtwHistory } from "./btw-history";

const scratch: string[] = [];

afterEach(async () => {
	spies.watch.mockClear();
	spies.watchFile.mockClear();
	spies.unwatchFile.mockClear();
	for (const dir of scratch.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

describe("btw-history fallback polling bounds (A-26)", () => {
	it("never calls watchFile when fs.watch attaches to existing directories", async () => {
		const root = await mkdtemp(join(tmpdir(), "vomp-btw-poll-"));
		scratch.push(root);
		const sessionFile = join(root, "session.jsonl");
		const historyDir = join(root, "session", "btw-history");
		const sessionsDir = join(historyDir, "sessions");
		await mkdir(sessionsDir, { recursive: true });

		const watcher = watchBtwHistory(sessionFile, () => {}, { includeScopes: true });
		await watcher.refresh();

		expect(spies.watch).toHaveBeenCalledWith(historyDir);
		expect(spies.watch).toHaveBeenCalledWith(sessionsDir);
		expect(spies.watchFile).not.toHaveBeenCalled();

		watcher.close();
		expect(spies.unwatchFile).not.toHaveBeenCalled();
	});

	it("uses watchFile polling only while a directory is absent and removes it once recreated", async () => {
		const root = await mkdtemp(join(tmpdir(), "vomp-btw-fallback-"));
		scratch.push(root);
		const sessionFile = join(root, "session.jsonl");
		const historyDir = join(root, "session", "btw-history");

		const watcher = watchBtwHistory(sessionFile, () => {}, { includeScopes: true });
		await watcher.refresh();
		expect(spies.watchFile).toHaveBeenCalledWith(historyDir);

		await mkdir(historyDir, { recursive: true });
		await watcher.refresh();
		expect(spies.unwatchFile).toHaveBeenCalledWith(historyDir);

		watcher.close();
	});
});
