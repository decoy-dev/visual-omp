import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostFrame } from "@oh-my-pi/pi-wire";
import type { CollabWorkerCommand, CollabWorkerEvent } from "./collab.worker";

const workerEnv = vi.hoisted(() => {
	class FakeWorkerWebSocket {
		static readonly OPEN = 1;
		readyState = 0;
		binaryType = "";
		onopen: (() => void) | null = null;
		onmessage: ((event: MessageEvent) => void) | null = null;
		onerror: (() => void) | null = null;
		onclose: ((event: CloseEvent) => void) | null = null;
		sent: unknown[] = [];

		constructor(readonly url: string) {
			state.sockets.push(this);
		}

		open(): void {
			this.readyState = 1;
			this.onopen?.();
		}

		send(data: unknown): void {
			this.sent.push(data);
		}

		close(code = 1000, reason = ""): void {
			this.readyState = 3;
			this.onclose?.({ code, reason } as CloseEvent);
		}

		emitBinary(bytes: Uint8Array): void {
			this.onmessage?.({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) } as MessageEvent);
		}
	}

	class FakeWorker {
		onmessage: ((event: MessageEvent<CollabWorkerEvent>) => void) | null = null;
		onerror: ((event: ErrorEvent) => void) | null = null;
		readonly terminated = vi.fn();

		constructor() {
			state.createdWorkers++;
			state.workers.push(this);
		}

		postMessage(cmd: CollabWorkerCommand): void {
			queueMicrotask(() => {
				state.workerHandlers?.(cmd);
			});
		}

		terminate(): void {
			this.terminated();
		}
	}

	const state = {
		createdWorkers: 0,
		sockets: [] as FakeWorkerWebSocket[],
		workers: [] as FakeWorker[],
		workerHandlers: null as ((cmd: CollabWorkerCommand) => void) | null,
		FakeWorkerWebSocket,
		FakeWorker,
	};
	return state;
});

vi.mock("./collab.worker?worker", async () => {
	const { attachCollabWorker } = await import("./collab.worker");
	return {
		default: class MockCollabWorker extends workerEnv.FakeWorker {
			constructor() {
				super();
				workerEnv.workerHandlers = attachCollabWorker(event => {
					queueMicrotask(() => {
						this.onmessage?.({ data: event } as MessageEvent<CollabWorkerEvent>);
					});
				});
			}
		},
	};
});

import { importRoomKey, seal } from "./codec";
import { packEnvelope } from "./link";
import { CollabSocket } from "./socket";

const flush = async () => {
	for (let i = 0; i < 16; i++) {
		await Promise.resolve();
	}
};

describe("CollabSocket Web Worker offload", () => {
	beforeEach(() => {
		workerEnv.createdWorkers = 0;
		workerEnv.sockets = [];
		workerEnv.workers = [];
		workerEnv.workerHandlers = null;
		vi.stubGlobal("Worker", workerEnv.FakeWorker);
		vi.stubGlobal("WebSocket", workerEnv.FakeWorkerWebSocket);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("shares one Worker across sockets, opens AES-GCM frames inside the worker, and supports sendConnected ordering", async () => {
		const rawKey1 = new Uint8Array(32).fill(7);
		const rawKey2 = new Uint8Array(32).fill(9);

		const sock1 = new CollabSocket({ wsUrl: "ws://localhost/r/room1", role: "guest", rawKey: rawKey1 });
		const sock2 = new CollabSocket({ wsUrl: "ws://localhost/r/room2", role: "guest", rawKey: rawKey2 });

		const frames1: HostFrame[] = [];
		const open1 = vi.fn();
		sock1.onOpen = open1;
		sock1.onFrame = frame => frames1.push(frame);

		sock1.connect();
		sock2.connect();
		await flush();

		expect(workerEnv.createdWorkers).toBe(1);
		expect(workerEnv.sockets).toHaveLength(2);
		expect(workerEnv.sockets[0]!.url).toBe("ws://localhost/r/room1?role=guest");
		expect(workerEnv.sockets[1]!.url).toBe("ws://localhost/r/room2?role=guest");

		workerEnv.sockets[0]!.open();
		await flush();
		expect(open1).toHaveBeenCalledOnce();
		expect(sock1.isOpen).toBe(true);

		const key1 = await importRoomKey(rawKey1);
		const incoming: HostFrame = { t: "state", state: { isStreaming: false, participants: [] } } as unknown as HostFrame;
		const sealed = await seal(key1, incoming);

		workerEnv.sockets[0]!.emitBinary(packEnvelope(1, sealed));
		await new Promise(resolve => setTimeout(resolve, 25));
		expect(frames1).toEqual([incoming]);

		const events: string[] = [];
		await sock1.sendConnected(
			{ t: "prompt", text: "hello worker" },
			() => {
				expect(workerEnv.sockets[0]!.sent).toHaveLength(0);
				events.push("before");
			},
			() => {
				expect(workerEnv.sockets[0]!.sent).toHaveLength(1);
				events.push("dispatched");
			},
		);
		expect(events).toEqual(["before", "dispatched"]);

		const neverDispatched = vi.fn();
		await expect(
			sock1.sendConnected(
				{ t: "prompt", text: "refused" },
				() => {
					throw new Error("Question replaced");
				},
				neverDispatched,
			),
		).rejects.toThrow("Question replaced");
		await flush();
		expect(neverDispatched).not.toHaveBeenCalled();
		expect(workerEnv.sockets[0]!.sent).toHaveLength(1);

		// Disconnecting while waiting or calling close() resets isOpen synchronously.
		const closeSpy1 = vi.fn();
		sock1.onClose = closeSpy1;
		sock1.close();
		sock2.close();
		await flush();
		expect(sock1.isOpen).toBe(false);
		expect(closeSpy1).toHaveBeenCalledTimes(1);
		expect(closeSpy1).toHaveBeenCalledWith("closed", false);

		// Reconnecting allocates a fresh worker socket without duplicate close events from the disposed socket.
		sock1.connect();
		await flush();
		expect(workerEnv.sockets).toHaveLength(3);
		workerEnv.sockets[2]!.open();
		await flush();
		expect(sock1.isOpen).toBe(true);
		expect(closeSpy1).toHaveBeenCalledTimes(1);
		sock1.close();
	});
});
