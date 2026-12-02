import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
	repoPaths: vi.fn(),
	watchers: [] as Array<{ close: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> }>,
}));

vi.mock("node:fs", () => ({
	watch: vi.fn(() => {
		const watcher = { close: vi.fn(), on: vi.fn() };
		fake.watchers.push(watcher);
		return watcher;
	}),
}));
vi.mock("./repo", () => ({ repoPaths: fake.repoPaths }));
vi.mock("./run", () => ({ runGit: vi.fn() }));

import { activeWatchedRoots, suspendWatchingRoot, unwatchRepo, watchRepo } from "./watch";

beforeEach(() => {
	fake.repoPaths.mockReset();
	fake.watchers.length = 0;
});

describe("suspendWatchingRoot concurrent unwatch reconciliation", () => {
	it("leaves zero active subscriptions when unwatchRepo completes while restore() awaits repoPaths", async () => {
		const wtRoot = resolve("fixture", "wt-linked");
		const paths = { root: wtRoot, gitDir: resolve("fixture", "main", ".git", "worktrees", "wt-linked"), commonDir: resolve("fixture", "main", ".git") };
		fake.repoPaths.mockResolvedValue(paths);

		const emit = vi.fn();
		await watchRepo(wtRoot, emit);
		expect(activeWatchedRoots()).toEqual([wtRoot]);

		const suspended = suspendWatchingRoot(wtRoot);
		expect(activeWatchedRoots()).toEqual([]);

		// Next repoPaths call (inside restore -> watchRepo) is deferred while unwatchRepo completes first.
		let releaseRestoreRepoPaths!: (value: typeof paths) => void;
		let callCount = 0;
		fake.repoPaths.mockImplementation(() => {
			callCount++;
			if (callCount === 1) {
				return new Promise<typeof paths>(r => { releaseRestoreRepoPaths = r; });
			}
			return Promise.resolve(paths);
		});

		const restorePromise = suspended.restore();
		await vi.waitFor(() => expect(releaseRestoreRepoPaths).toBeDefined());

		// unwatchRepo runs and completes while restore's watchRepo is still awaiting repoPaths.
		await unwatchRepo(wtRoot);

		// Now let restore's watchRepo finish; reconciliation must cancel the resurrected subscription.
		releaseRestoreRepoPaths(paths);
		await restorePromise;

		expect(activeWatchedRoots()).toEqual([]);
		expect(fake.watchers.every(watcher => watcher.close.mock.calls.length >= 1)).toBe(true);
	});

	it("reconciles unwatch of cwd B when cwd A is already restored on the same root", async () => {
		const wtRoot = resolve("fixture", "wt-shared");
		const cwdA = wtRoot;
		const cwdB = resolve(wtRoot, "packages", "app");
		const paths = { root: wtRoot, gitDir: resolve("fixture", "main", ".git", "worktrees", "wt-shared"), commonDir: resolve("fixture", "main", ".git") };
		fake.repoPaths.mockResolvedValue(paths);

		const emit = vi.fn();
		await watchRepo(cwdA, emit);
		await watchRepo(cwdB, emit);
		expect(activeWatchedRoots()).toEqual([wtRoot]);

		const suspended = suspendWatchingRoot(wtRoot);
		expect(activeWatchedRoots()).toEqual([]);

		// Restore cwdA immediately, pause restore of cwdB inside repoPaths, unwatch cwdB while active repo has only cwdA.
		let releaseB!: (value: typeof paths) => void;
		let bCalls = 0;
		fake.repoPaths.mockImplementation((cwd: string) => {
			if (cwd === cwdB) {
				bCalls++;
				if (bCalls === 1) return new Promise<typeof paths>(r => { releaseB = r; });
			}
			return Promise.resolve(paths);
		});

		const restorePromise = suspended.restore();
		await vi.waitFor(() => expect(releaseB).toBeDefined());
		// Active repo already holds cwdA, while cwdB is absent and mid-restore.
		expect(activeWatchedRoots()).toEqual([wtRoot]);

		await unwatchRepo(cwdB);
		releaseB(paths);
		await restorePromise;

		// Only cwdA should remain; unwatching cwdA must leave zero active watched roots and close all watchers.
		expect(activeWatchedRoots()).toEqual([wtRoot]);
		await unwatchRepo(cwdA);
		expect(activeWatchedRoots()).toEqual([]);
		expect(fake.watchers.every(watcher => watcher.close.mock.calls.length >= 1)).toBe(true);
	});
});
