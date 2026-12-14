import type { HostState } from "@shared/ipc";
import type { GuestSnapshot } from "../collab/lib/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	HIBERNATION_SWEEP_MS,
	IDLE_HIBERNATE_MS,
	selectHibernationCandidates,
	SOFT_CAP_MIN_IDLE_MS,
	SOFT_HOST_CAP,
} from "./idleHibernation";
import { type HibernationEligibilityContext, SessionController } from "./session";

const fakes = vi.hoisted(() => {
	const storage = new Map<string, string>();
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => storage.get(key) ?? null,
		setItem: (key: string, value: string) => void storage.set(key, value),
		removeItem: (key: string) => void storage.delete(key),
	});
	const listeners = new Map<string, Set<(payload: unknown) => void>>();
	const guests: FakeGuest[] = [];
	const invoked: Array<{ channel: string; args: unknown[] }> = [];
	let sessionText = `${JSON.stringify({ type: "session", id: "s1", timestamp: "2026-12-10T00:00:00.000Z", cwd: "/proj" })}\n`;

	class FakeGuest {
		snapshot = {
			phase: "connecting",
			entries: [],
			notices: [],
			working: false,
			uiRequest: null,
			activeTools: new Map(),
		} as unknown as GuestSnapshot;
		readonly listeners = new Set<() => void>();
		closed = false;

		constructor(readonly link: string) {
			guests.push(this);
		}
		subscribe(listener: () => void): () => void {
			this.listeners.add(listener);
			return () => this.listeners.delete(listener);
		}
		getSnapshot(): GuestSnapshot {
			return this.snapshot;
		}
		connect(): void {}
		close(): void {
			this.closed = true;
		}
		setForeground(): void {}
		emit(patch: Partial<GuestSnapshot>): void {
			this.snapshot = { ...this.snapshot, ...patch };
			for (const listener of this.listeners) listener();
		}
	}

	const vomp = {
		platform: "linux" as const,
		on: (channel: string, listener: (payload: unknown) => void) => {
			const set = listeners.get(channel) ?? new Set();
			set.add(listener);
			listeners.set(channel, set);
			return () => set.delete(listener);
		},
		invoke: vi.fn(async (channel: string, ...args: unknown[]): Promise<unknown> => {
			invoked.push({ channel, args });
			if (channel === "sessions:ownership") return "free";
			if (channel === "sessions:size") return 1024;
			if (channel === "sessions:resolve") return args[0];
			if (channel === "sessions:read") return sessionText;
			if (channel === "host:start") {
				const opts = args[0] as { cwd: string; resumeFile?: string };
				return {
					hostId: `h-${invoked.length}`,
					cwd: opts.cwd,
					phase: "live",
					transport: "tsp",
					link: `ws://127.0.0.1/r-${invoked.length}`,
					generation: 1,
					sessionId: "s1",
					sessionFile: opts.resumeFile ?? null,
					pid: 4321,
					exitCode: null,
					exitReason: null,
					resumeFileMissing: false,
					error: null,
					programStatus: null,
					restoreAvailable: false,
					notices: [],
					cols: 120,
					rows: 36,
				} satisfies HostState;
			}
			if (channel === "host:stop") return undefined;
			return null;
		}),
	};
	vi.stubGlobal("window", { vomp });
	const emit = (channel: string, payload: unknown) => {
		for (const listener of listeners.get(channel) ?? []) listener(payload);
	};
	return { FakeGuest, guests, invoked, vomp, emit, setSessionText: (next: string) => { sessionText = next; } };
});

vi.mock("../collab/lib/client", () => ({ APP_GUEST_NAME: "visual-omp", GuestClient: fakes.FakeGuest }));
vi.mock("../ui/toast", () => ({ toast: vi.fn() }));
vi.mock("./sessionFiles", () => ({ watchSessionFile: () => () => {} }));

const BASE_CTX: HibernationEligibilityContext = {
	isForeground: false,
	hasUnsentDraft: false,
	hasAttachments: false,
	hasUnseen: false,
	hasBtwOpen: false,
};

async function startLiveController(sessionFile = "/sessions/s1.jsonl"): Promise<SessionController> {
	const controller = new SessionController({ tabId: "tab-1", projectPath: "/proj", sessionFile });
	await controller.ensureLive();
	const guest = fakes.guests.at(-1)!;
	guest.emit({ phase: "live", working: false, awaitingAsyncWork: false, uiRequest: null, activeTools: new Map() });
	return controller;
}

beforeEach(() => {
	vi.clearAllMocks();
	fakes.guests.length = 0;
	fakes.invoked.length = 0;
	fakes.setSessionText(`${JSON.stringify({ type: "session", id: "s1", timestamp: "2026-12-10T00:00:00.000Z", cwd: "/proj" })}\n`);
});

afterEach(() => {
	vi.useRealTimers();
});

describe("selectHibernationCandidates (A-45)", () => {
	it("selects eligible idle chats past idleMs and trims oldest overflow under softCap", () => {
		const now = 1_000_000_000;
		expect(IDLE_HIBERNATE_MS).toBe(15 * 60_000);
		expect(SOFT_HOST_CAP).toBe(8);
		expect(HIBERNATION_SWEEP_MS).toBe(60_000);

		const items = [
			{ tabId: "fg", isLive: true, eligible: false, lastActiveAt: now - IDLE_HIBERNATE_MS * 2 },
			{ tabId: "old-idle", isLive: true, eligible: true, lastActiveAt: now - IDLE_HIBERNATE_MS - 10 },
			// 8 remaining live candidates idle for 2..9 minutes -> soft cap of 8 keeps 7 + 1 fg = 8, evicting oldest eligible ("b1").
			{ tabId: "b1", isLive: true, eligible: true, lastActiveAt: now - 9 * 60_000 },
			{ tabId: "b2", isLive: true, eligible: true, lastActiveAt: now - 8 * 60_000 },
			{ tabId: "b3", isLive: true, eligible: true, lastActiveAt: now - 7 * 60_000 },
			{ tabId: "b4", isLive: true, eligible: true, lastActiveAt: now - 6 * 60_000 },
			{ tabId: "b5", isLive: true, eligible: true, lastActiveAt: now - 5 * 60_000 },
			{ tabId: "b6", isLive: true, eligible: true, lastActiveAt: now - 4 * 60_000 },
			{ tabId: "b7", isLive: true, eligible: true, lastActiveAt: now - 3 * 60_000 },
			// Fresh (< SOFT_CAP_MIN_IDLE_MS): must not be evicted first.
			{ tabId: "fresh", isLive: true, eligible: true, lastActiveAt: now - SOFT_CAP_MIN_IDLE_MS + 10_000 },
			{ tabId: "already-history", isLive: false, eligible: false, lastActiveAt: now - IDLE_HIBERNATE_MS * 3 },
		];

		expect(selectHibernationCandidates(items, now)).toEqual(["old-idle", "b1"]);
	});
});

describe("SessionController hibernation safety and resume (A-45)", () => {
	it("enforces safety guards before hibernating", async () => {
		const controller = await startLiveController("/sessions/s1.jsonl");
		expect(controller.canHibernate(BASE_CTX)).toBe(true);

		expect(controller.canHibernate({ ...BASE_CTX, isForeground: true })).toBe(false);
		expect(controller.canHibernate({ ...BASE_CTX, hasUnsentDraft: true })).toBe(false);
		expect(controller.canHibernate({ ...BASE_CTX, hasAttachments: true })).toBe(false);
		expect(controller.canHibernate({ ...BASE_CTX, hasUnseen: true })).toBe(false);
		expect(controller.canHibernate({ ...BASE_CTX, hasBtwOpen: true })).toBe(false);

		const guest = fakes.guests.at(-1)!;
		guest.emit({ working: true });
		expect(controller.canHibernate(BASE_CTX)).toBe(false);
		guest.emit({ working: false, activeTools: new Map([["call-1", { id: "call-1", name: "bash" }]]) as unknown as GuestSnapshot["activeTools"] });
		expect(controller.canHibernate(BASE_CTX)).toBe(false);
		guest.emit({ activeTools: new Map(), awaitingAsyncWork: true });
		expect(controller.canHibernate(BASE_CTX)).toBe(false);
		guest.emit({ awaitingAsyncWork: false, uiRequest: { reqId: 1, title: "Pick", options: [] } as unknown as GuestSnapshot["uiRequest"] });
		expect(controller.canHibernate(BASE_CTX)).toBe(false);
		guest.emit({ uiRequest: null });
		expect(controller.canHibernate(BASE_CTX)).toBe(true);

		// Unsaved chats (no sessionFile) never hibernate so conversation state cannot be lost.
		const unsaved = new SessionController({ tabId: "tab-unsaved", projectPath: "/proj", sessionFile: null });
		expect(unsaved.canHibernate(BASE_CTX)).toBe(false);
	});

	it("stops the child host, returns seamlessly to history mode, and resumes from sessionFile when reactivated", async () => {
		const controller = await startLiveController("/sessions/s1.jsonl");
		const initialGuest = fakes.guests.at(-1)!;
		expect(controller.getSnapshot().mode).toBe("live");
		expect(controller.hostId).toBeTruthy();

		const didHibernate = await controller.hibernate(BASE_CTX);
		expect(didHibernate).toBe(true);
		expect(initialGuest.closed).toBe(true);
		expect(controller.getSnapshot().mode).toBe("history");
		expect(controller.hostId).toBeNull();
		expect(controller.sessionFile).toBe("/sessions/s1.jsonl");
		expect(fakes.invoked.some(call => call.channel === "host:stop")).toBe(true);
		expect(fakes.invoked.some(call => call.channel === "sessions:read" && call.args[0] === "/sessions/s1.jsonl")).toBe(true);

		// Re-activating resumes the saved .jsonl session cleanly.
		await controller.ensureLive();
		expect(controller.getSnapshot().mode).toBe("live");
		const startCalls = fakes.invoked.filter(call => call.channel === "host:start");
		expect(startCalls).toHaveLength(2);
		expect((startCalls[1]!.args[0] as { resumeFile?: string }).resumeFile).toBe("/sessions/s1.jsonl");
	});

	it("serializes ensureLive behind pending hibernation without double-starting", async () => {
		const controller = await startLiveController("/sessions/s1.jsonl");
		const stopDeferred = Promise.withResolvers<void>();
		const origImpl = fakes.vomp.invoke.getMockImplementation()!;
		fakes.vomp.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
			if (channel === "host:stop") {
				fakes.invoked.push({ channel, args });
				return stopDeferred.promise;
			}
			return origImpl(channel, ...args);
		});
		try {
			const hibernating = controller.hibernate(BASE_CTX);
			expect(controller.getSnapshot().mode).toBe("live");
			const resuming = controller.ensureLive();
			// host:start must not run while host:stop is still shutting down the old process.
			await Promise.resolve();
			expect(fakes.invoked.filter(call => call.channel === "host:start")).toHaveLength(1);

			stopDeferred.resolve();
			expect(await hibernating).toBe(true);
			await resuming;
			expect(controller.getSnapshot().mode).toBe("live");
			expect(fakes.invoked.filter(call => call.channel === "host:start")).toHaveLength(2);
		} finally {
			fakes.vomp.invoke.mockImplementation(origImpl);
		}
	});

	it("keeps the host live when host:stop fails instead of orphaning it", async () => {
		const consoleErr = vi.spyOn(console, "error").mockImplementation(() => {});
		const controller = await startLiveController("/sessions/s1.jsonl");
		const origImpl = fakes.vomp.invoke.getMockImplementation()!;
		fakes.vomp.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
			if (channel === "host:stop") {
				fakes.invoked.push({ channel, args });
				throw new Error("stop declined");
			}
			return origImpl(channel, ...args);
		});
		try {
			expect(await controller.hibernate(BASE_CTX)).toBe(false);
			expect(controller.getSnapshot().mode).toBe("live");
			expect(controller.hostId).toBeTruthy();
			expect(fakes.invoked.some(call => call.channel === "sessions:read")).toBe(false);
		} finally {
			fakes.vomp.invoke.mockImplementation(origImpl);
			consoleErr.mockRestore();
		}
	});

	it("waits for an in-flight hibernation stop inside dispose without double-stopping", async () => {
		const controller = await startLiveController("/sessions/s1.jsonl");
		const stopDeferred = Promise.withResolvers<void>();
		const origImpl = fakes.vomp.invoke.getMockImplementation()!;
		fakes.vomp.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
			if (channel === "host:stop") {
				fakes.invoked.push({ channel, args });
				return stopDeferred.promise;
			}
			return origImpl(channel, ...args);
		});
		try {
			const hibernating = controller.hibernate(BASE_CTX);
			const disposing = controller.dispose();
			let disposeResolved = false;
			void disposing.then(() => {
				disposeResolved = true;
			});
			await Promise.resolve();
			expect(disposeResolved).toBe(false);

			stopDeferred.resolve();
			await disposing;
			expect(await hibernating).toBe(true);
			expect(fakes.invoked.filter(call => call.channel === "host:stop")).toHaveLength(1);
		} finally {
			fakes.vomp.invoke.mockImplementation(origImpl);
		}
	});

	it("queues sendWithOwnership behind pending hibernation and delivers after resume instead of submitting to closing host", async () => {
		const controller = await startLiveController("/sessions/s1.jsonl");
		const stopDeferred = Promise.withResolvers<void>();
		const origImpl = fakes.vomp.invoke.getMockImplementation()!;
		fakes.vomp.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
			if (channel === "host:stop") {
				fakes.invoked.push({ channel, args });
				return stopDeferred.promise;
			}
			return origImpl(channel, ...args);
		});
		try {
			const hibernating = controller.hibernate(BASE_CTX);
			expect(controller.busy).toBe(true);

			const sending = controller.sendWithOwnership("resume please");
			await Promise.resolve();
			expect(controller.getSnapshot().queue).toHaveLength(1);
			expect(fakes.invoked.some(call => call.channel === "host:submit")).toBe(false);
			expect(fakes.invoked.filter(call => call.channel === "host:start")).toHaveLength(1);

			stopDeferred.resolve();
			expect(await hibernating).toBe(true);
			await vi.waitFor(() => expect(fakes.guests).toHaveLength(2));
			fakes.guests[1]!.emit({ phase: "live", working: false, awaitingAsyncWork: false, uiRequest: null, activeTools: new Map() });
			await expect(sending).resolves.toMatchObject({ kind: "queued" });
			expect(fakes.invoked.filter(call => call.channel === "host:start")).toHaveLength(2);
		} finally {
			fakes.vomp.invoke.mockImplementation(origImpl);
		}
	});

	it("serializes restart behind pending hibernation without invoking host:prepare-restart on the closing host", async () => {
		const controller = await startLiveController("/sessions/s1.jsonl");
		const stopDeferred = Promise.withResolvers<void>();
		const origImpl = fakes.vomp.invoke.getMockImplementation()!;
		fakes.vomp.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
			if (channel === "host:stop") {
				fakes.invoked.push({ channel, args });
				return stopDeferred.promise;
			}
			return origImpl(channel, ...args);
		});
		try {
			const hibernating = controller.hibernate(BASE_CTX);
			const restarting = controller.restart();
			await Promise.resolve();
			expect(fakes.invoked.some(call => call.channel === "host:prepare-restart")).toBe(false);

			stopDeferred.resolve();
			await expect(hibernating).resolves.toBe(true);
			await restarting;
			expect(fakes.invoked.some(call => call.channel === "host:prepare-restart")).toBe(false);
			expect(fakes.invoked.filter(call => call.channel === "host:start")).toHaveLength(2);
		} finally {
			fakes.vomp.invoke.mockImplementation(origImpl);
		}
	});

	it("replays buffered exited host state if hibernation host:stop fails", async () => {
		const consoleErr = vi.spyOn(console, "error").mockImplementation(() => {});
		const controller = await startLiveController("/sessions/s1.jsonl");
		const hostSnapshot = controller.getSnapshot().host!;
		const stopDeferred = Promise.withResolvers<void>();
		const origImpl = fakes.vomp.invoke.getMockImplementation()!;
		fakes.vomp.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
			if (channel === "host:stop") {
				fakes.invoked.push({ channel, args });
				return stopDeferred.promise;
			}
			return origImpl(channel, ...args);
		});
		try {
			const hibernating = controller.hibernate(BASE_CTX);
			fakes.emit("host:state", { ...hostSnapshot, phase: "exited", exitCode: 1, error: "crashed" });
			expect(controller.getSnapshot().mode).toBe("live");

			stopDeferred.reject(new Error("stop declined"));
			await expect(hibernating).resolves.toBe(false);
			expect(controller.getSnapshot().mode).toBe("exited");
			expect(controller.getSnapshot().host?.exitCode).toBe(1);
		} finally {
			fakes.vomp.invoke.mockImplementation(origImpl);
			consoleErr.mockRestore();
		}
	});
});
