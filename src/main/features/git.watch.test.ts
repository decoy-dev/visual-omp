import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { register } from "./git";

const mocks = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
	eventHandlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
	watchRepo: vi.fn(),
	unwatchRepo: vi.fn(),
}));

vi.mock("electron", () => ({
	app: { getPath: () => resolve("/tmp/vomp-git-watch-test") },
	shell: { trashItem: vi.fn() },
}));

vi.mock("../omp/host", () => ({ listHosts: () => [] }));
vi.mock("../omp/session-handoff", () => ({ activeHandoffFolders: () => [] }));
vi.mock("../terminals", () => ({ listActiveTerminalCwds: () => [] }));
vi.mock("../git/clone", () => ({ clone: vi.fn(), cancelClone: vi.fn() }));
vi.mock("../git/github", () => ({ authStatus: vi.fn(), ciFailures: vi.fn(), createPr: vi.fn(), prStatus: vi.fn() }));
vi.mock("../git/omp-commit", () => ({ aiCommit: vi.fn(), cancelCommit: vi.fn(), generateCommitMessage: vi.fn() }));
vi.mock("../git/repo", () => ({
	branches: vi.fn(),
	commit: vi.fn(),
	diff: vi.fn(),
	discard: vi.fn(),
	init: vi.fn(),
	log: vi.fn(),
	pushBranch: vi.fn(),
	repoInfo: vi.fn(),
	status: vi.fn(),
	worktreeAdd: vi.fn(),
	worktreeRemove: vi.fn(),
	worktrees: vi.fn(),
}));
vi.mock("../git/worktree-guard", () => ({
	pathInsideWorktreeKeys: vi.fn(),
	resolveWorktreeKeys: vi.fn(),
}));

vi.mock("../ipc", () => ({
	handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => mocks.handlers.set(channel, handler),
	handleWithEvent: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => mocks.eventHandlers.set(channel, handler),
	broadcast: vi.fn(),
}));

vi.mock("../git/watch", () => ({
	watchRepo: (...args: unknown[]) => mocks.watchRepo(...args),
	unwatchRepo: (...args: unknown[]) => mocks.unwatchRepo(...args),
	suspendWatchingRoot: vi.fn(),
}));

class FakeSender extends EventEmitter {
	readonly id: number;
	constructor(id: number) {
		super();
		this.id = id;
	}
	isDestroyed(): boolean {
		return false;
	}
}

describe("git watch sender-reset and concurrency guards", () => {
	let watchHandler: (event: { sender: FakeSender }, cwd: string) => Promise<void>;
	let unwatchHandler: (event: { sender: FakeSender }, cwd: string) => Promise<void>;

	beforeEach(() => {
		mocks.handlers.clear();
		mocks.eventHandlers.clear();
		mocks.watchRepo.mockReset().mockResolvedValue(undefined);
		mocks.unwatchRepo.mockReset().mockResolvedValue(undefined);
		register();
		watchHandler = mocks.eventHandlers.get("git:watch") as typeof watchHandler;
		unwatchHandler = mocks.eventHandlers.get("git:unwatch") as typeof unwatchHandler;
	});

	it("keeps sibling in-flight git:watch intact when an earlier concurrent watch rejects", async () => {
		const sender = new FakeSender(501);
		const first = Promise.withResolvers<void>();
		const second = Promise.withResolvers<void>();
		mocks.watchRepo.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

		const badRepo = resolve("/tmp/non-git");
		const goodRepo = resolve("/tmp/good-git");
		const p1 = watchHandler({ sender }, badRepo);
		const p2 = watchHandler({ sender }, goodRepo);

		first.reject(new Error("not a git repository"));
		await expect(p1).rejects.toThrow("not a git repository");
		expect(sender.listenerCount("did-start-navigation")).toBe(1);

		second.resolve();
		await p2;
		expect(mocks.unwatchRepo).not.toHaveBeenCalled();

		await unwatchHandler({ sender }, goodRepo);
		expect(mocks.unwatchRepo).toHaveBeenCalledTimes(1);
		expect(mocks.unwatchRepo).toHaveBeenCalledWith(goodRepo);
		expect(sender.listenerCount("did-start-navigation")).toBe(0);
	});

	it("skips unwatchRepo on duplicate or post-reset git:unwatch calls", async () => {
		const sender = new FakeSender(502);
		const repo = resolve("/tmp/repo-dup");

		await unwatchHandler({ sender }, repo);
		expect(mocks.unwatchRepo).not.toHaveBeenCalled();

		await watchHandler({ sender }, repo);
		sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
		expect(mocks.unwatchRepo).toHaveBeenCalledTimes(1);

		await unwatchHandler({ sender }, repo);
		expect(mocks.unwatchRepo).toHaveBeenCalledTimes(1);
	});
});
