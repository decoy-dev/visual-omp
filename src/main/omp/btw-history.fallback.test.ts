import { EventEmitter } from "node:events";
import type * as Fs from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => ({
	watchFile: vi.fn(),
	unwatchFile: vi.fn(),
	watch: vi.fn(),
	hooks: new Map<string, { emitter: EventEmitter; listener: Fs.WatchListener<string | Buffer> }>(),
}));

vi.mock("node:fs", async importOriginal => {
	const actual = await importOriginal<typeof Fs>();
	return {
		...actual,
		watch: (path: Fs.PathLike, options: unknown, listener: Fs.WatchListener<string | Buffer>) => {
			const target = String(path);
			spies.watch(target);
			const inner = actual.watch(path, options as Fs.WatchOptions, listener);
			const wrapper = Object.assign(new EventEmitter(), {
				close: () => inner.close(),
			}) as Fs.FSWatcher;
			spies.hooks.set(target, { emitter: wrapper, listener });
			return wrapper;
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
	spies.hooks.clear();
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

	it("ignores late rename or error callbacks after reconcile removes a scope directory", async () => {
		const root = await mkdtemp(join(tmpdir(), "vomp-btw-orphans-"));
		scratch.push(root);
		const sessionFile = join(root, "session.jsonl");
		const historyDir = join(root, "session", "btw-history");
		const scopeDir = join(historyDir, "sessions", "child-scope");
		await mkdir(scopeDir, { recursive: true });

		const watcher = watchBtwHistory(sessionFile, () => {}, { includeScopes: true });
		await watcher.refresh();
		const captured = spies.hooks.get(scopeDir);
		expect(captured).toBeDefined();

		await rm(scopeDir, { recursive: true, force: true });
		await watcher.refresh();
		spies.watchFile.mockClear();

		captured!.listener("rename", "topic.jsonl");
		captured!.emitter.emit("error", new Error("late watcher error"));
		await delay(30);

		expect(spies.watchFile).not.toHaveBeenCalled();
		watcher.close();
	});
});
