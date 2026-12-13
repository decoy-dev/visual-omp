import { EventEmitter } from "node:events";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { register } from "./config";

const mocks = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
	eventHandlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
	watchFile: vi.fn(),
	unwatchFile: vi.fn(),
	agentDir: vi.fn(),
	configFile: vi.fn(),
}));

vi.mock("node:fs", async importOriginal => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		watchFile: (...args: unknown[]) => mocks.watchFile(...args),
		unwatchFile: (...args: unknown[]) => mocks.unwatchFile(...args),
	};
});

vi.mock("../ipc", () => ({
	handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => mocks.handlers.set(channel, handler),
	handleWithEvent: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => mocks.eventHandlers.set(channel, handler),
	broadcast: vi.fn(),
	onBroadcast: vi.fn(),
}));

vi.mock("../prefs", () => ({ getPrefs: () => ({ newUserApproval: "done" }), setPrefs: vi.fn() }));
vi.mock("../omp/cli", () => ({ runOmp: vi.fn() }));
vi.mock("../omp/locate", () => ({ onOmpStatusChange: vi.fn() }));
vi.mock("../omp/rpc", () => ({ rpcRequest: vi.fn() }));
vi.mock("../omp/config-file", () => ({
	NEUTRAL_CWD: "/tmp",
	configFile: (...args: unknown[]) => mocks.configFile(...args),
	deleteConfigPath: vi.fn(),
	editConfig: vi.fn(),
	isOwnWrite: () => false,
	ompAgentDir: () => mocks.agentDir(),
	setConfigPath: vi.fn(),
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

describe("config watch sender-reset and refcount guards", () => {
	let watchHandler: (event: { sender: FakeSender }, cwd?: string) => Promise<void>;
	let unwatchHandler: (event: { sender: FakeSender }, cwd?: string) => Promise<void>;

	beforeEach(() => {
		mocks.handlers.clear();
		mocks.eventHandlers.clear();
		mocks.watchFile.mockReset();
		mocks.unwatchFile.mockReset();
		mocks.agentDir.mockReset().mockResolvedValue(resolve("/tmp/agent"));
		mocks.configFile.mockReset().mockImplementation(async (_scope: string, cwd?: string) => join(cwd ?? resolve("/tmp/project"), ".omp", "config.yml"));
		register();
		watchHandler = mocks.eventHandlers.get("config:watch") as typeof watchHandler;
		unwatchHandler = mocks.eventHandlers.get("config:unwatch") as typeof unwatchHandler;
	});

	it("ignores stale config:unwatch across sender reset so reloaded page watches stay active", async () => {
		const sender = new FakeSender(101);
		const project = resolve("/tmp/project-a");
		await watchHandler({ sender }, project);
		expect(mocks.watchFile).toHaveBeenCalledTimes(3);

		const deferredAgent = Promise.withResolvers<string>();
		mocks.agentDir.mockReturnValueOnce(deferredAgent.promise);
		const staleUnwatch = unwatchHandler({ sender }, project);

		sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
		expect(mocks.unwatchFile).toHaveBeenCalledTimes(3);
		mocks.unwatchFile.mockClear();

		await watchHandler({ sender }, project);
		expect(mocks.watchFile).toHaveBeenCalledTimes(6);

		deferredAgent.resolve(resolve("/tmp/agent"));
		await staleUnwatch;
		expect(mocks.unwatchFile).not.toHaveBeenCalled();

		await unwatchHandler({ sender }, project);
		expect(mocks.unwatchFile).toHaveBeenCalledTimes(3);
	});

	it("ignores unowned or duplicate config:unwatch calls without stealing another sender's refcount", async () => {
		const sender1 = new FakeSender(201);
		const sender2 = new FakeSender(202);
		const project1 = resolve("/tmp/project-1");
		const project2 = resolve("/tmp/project-2");

		await watchHandler({ sender: sender1 }, project1);
		await watchHandler({ sender: sender2 }, project2);
		mocks.unwatchFile.mockClear();

		await unwatchHandler({ sender: sender1 }, project1);
		expect(mocks.unwatchFile).toHaveBeenCalledTimes(1);

		await unwatchHandler({ sender: sender1 }, project1);
		expect(mocks.unwatchFile).toHaveBeenCalledTimes(1);

		await unwatchHandler({ sender: sender2 }, project2);
		expect(mocks.unwatchFile).toHaveBeenCalledTimes(4);
	});

	it("cleans up onSenderReset when config:watch fails and preserves sibling in-flight watches", async () => {
		const sender = new FakeSender(301);
		const failingAgent = Promise.withResolvers<string>();
		mocks.agentDir.mockReturnValueOnce(failingAgent.promise);

		await expect((() => {
			const call = watchHandler({ sender }, resolve("/tmp/fail"));
			failingAgent.reject(new Error("agent dir missing"));
			return call;
		})()).rejects.toThrow("agent dir missing");
		expect(sender.listenerCount("did-start-navigation")).toBe(0);

		const deferredFail = Promise.withResolvers<string>();
		const deferredOk = Promise.withResolvers<string>();
		mocks.agentDir.mockReturnValueOnce(deferredFail.promise).mockReturnValueOnce(deferredOk.promise);

		const pFail = watchHandler({ sender }, resolve("/tmp/p-fail"));
		const pOk = watchHandler({ sender }, resolve("/tmp/p-ok"));
		deferredFail.reject(new Error("first failed"));
		await expect(pFail).rejects.toThrow("first failed");
		expect(sender.listenerCount("did-start-navigation")).toBe(1);

		deferredOk.resolve(resolve("/tmp/agent"));
		await pOk;
		expect(mocks.watchFile).toHaveBeenCalledTimes(3);

		sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
		expect(mocks.unwatchFile).toHaveBeenCalledTimes(3);
		expect(sender.listenerCount("did-start-navigation")).toBe(0);
	});
});
