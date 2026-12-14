/**
 * Shared Web Worker pool and transport adapter for collab live-session sharing.
 *
 * Loaded lazily outside unit tests so the main entry bundle stays lean and
 * WebSocket plus AES-256-GCM work runs off the main thread.
 */

import type { GuestFrame, HostFrame, RelayControlMessage } from "@oh-my-pi/pi-wire";
import CollabWorker from "./collab.worker?worker";
import type { CollabWorkerCommand, CollabWorkerEvent } from "./collab.worker";
import type { CollabTransport } from "./socket-core";

interface PendingConnectedSend {
	beforeSend: () => void;
	dispatched?: () => void;
	resolve: () => void;
	reject: (reason: Error) => void;
	stage: "sealing" | "committing";
}

class SharedWorkerPool {
	#worker: Worker | null = null;
	#nextSocketId = 1;
	#nextSendId = 1;
	readonly #sockets = new Map<number, WorkerCollabTransport>();

	allocateId(): number {
		return this.#nextSocketId++;
	}

	nextSendId(): number {
		return this.#nextSendId++;
	}

	register(socketId: number, transport: WorkerCollabTransport): Worker {
		this.#sockets.set(socketId, transport);
		return this.#ensureWorker();
	}

	unregister(socketId: number): void {
		this.#sockets.delete(socketId);
	}

	post(command: CollabWorkerCommand): void {
		this.#ensureWorker().postMessage(command);
	}

	#ensureWorker(): Worker {
		if (this.#worker) return this.#worker;
		const worker = new CollabWorker();
		worker.onmessage = (event: MessageEvent<CollabWorkerEvent>) => {
			const msg = event.data;
			const target = this.#sockets.get(msg.socketId);
			if (target) target.handleWorkerEvent(msg);
		};
		worker.onerror = () => {
			const currentSockets = [...this.#sockets.values()];
			this.#worker = null;
			try {
				worker.terminate();
			} catch {
				// ignore termination failures
			}
			for (const sock of currentSockets) sock.handleWorkerFailure();
		};
		this.#worker = worker;
		return worker;
	}
}

let workerPool: SharedWorkerPool | null = null;

function getWorkerPool(): SharedWorkerPool {
	if (!workerPool) workerPool = new SharedWorkerPool();
	return workerPool;
}

export class WorkerCollabTransport implements CollabTransport {
	onOpen?: () => void;
	onFrame?: (frame: HostFrame, fromPeer: number) => void;
	onControl?: (msg: RelayControlMessage) => void;
	onClose?: (reason: string, willReconnect: boolean) => void;

	#socketId = 0;
	readonly #opts: { wsUrl: string; role: "host" | "guest"; rawKey: Uint8Array };
	readonly #pendingSends = new Map<number, PendingConnectedSend>();
	#created = false;
	#open = false;
	#active = false;
	#closed = false;

	constructor(opts: { wsUrl: string; role: "host" | "guest"; rawKey: Uint8Array }) {
		this.#opts = { wsUrl: opts.wsUrl, role: opts.role, rawKey: new Uint8Array(opts.rawKey) };
	}

	get isOpen(): boolean {
		return this.#open;
	}

	connect(): void {
		if (this.#active && !this.#closed) return;
		this.#closed = false;
		this.#active = true;
		const pool = getWorkerPool();
		if (!this.#created) {
			const socketId = pool.allocateId();
			this.#socketId = socketId;
			pool.register(socketId, this);
			pool.post({
				t: "create",
				socketId,
				wsUrl: this.#opts.wsUrl,
				role: this.#opts.role,
				rawKey: new Uint8Array(this.#opts.rawKey),
			});
			this.#created = true;
		}
		pool.post({ t: "connect", socketId: this.#socketId });
	}

	send(frame: GuestFrame, targetPeer = 0): void {
		if (this.#closed || !this.#created || this.#socketId === 0) return;
		getWorkerPool().post({ t: "send", socketId: this.#socketId, frame, targetPeer });
	}

	sendConnected(frame: GuestFrame, beforeSend: () => void, dispatched?: () => void): Promise<void> {
		if (this.#closed || !this.#open || !this.#created || this.#socketId === 0) {
			return Promise.reject(new Error("The chat disconnected before the message was sent."));
		}
		const pool = getWorkerPool();
		const sendId = pool.nextSendId();
		return new Promise<void>((resolve, reject) => {
			this.#pendingSends.set(sendId, { beforeSend, dispatched, resolve, reject, stage: "sealing" });
			pool.post({ t: "prepareSendConnected", socketId: this.#socketId, sendId, frame });
		});
	}

	close(): void {
		const hadActivity = this.#active || this.#open;
		const wasClosed = this.#closed;
		const socketId = this.#socketId;
		const wasCreated = this.#created && socketId !== 0;
		this.#closed = true;
		this.#open = false;
		this.#active = false;
		this.#created = false;
		this.#socketId = 0;
		this.#rejectPendingSends("The chat disconnected before the message was sent.", wasCreated ? socketId : null);
		if (wasCreated) {
			const pool = getWorkerPool();
			pool.unregister(socketId);
			pool.post({ t: "dispose", socketId });
		}
		if (hadActivity && !wasClosed) this.onClose?.("closed", false);
	}

	handleWorkerEvent(event: CollabWorkerEvent): void {
		if (event.socketId !== this.#socketId) return;
		const pool = getWorkerPool();
		switch (event.t) {
			case "open":
				if (this.#closed) return;
				this.#open = true;
				this.onOpen?.();
				break;
			case "frame":
				if (this.#closed) return;
				this.onFrame?.(event.frame, event.fromPeer);
				break;
			case "control":
				if (this.#closed) return;
				this.onControl?.(event.msg);
				break;
			case "close": {
				if (!event.willReconnect) {
					const socketId = this.#socketId;
					const wasCreated = this.#created && socketId !== 0;
					this.#active = false;
					this.#closed = true;
					this.#created = false;
					this.#socketId = 0;
					if (wasCreated) {
						pool.unregister(socketId);
						pool.post({ t: "dispose", socketId });
					}
				}
				this.#open = false;
				this.#rejectPendingSends("The chat disconnected before the message was sent.", null);
				this.onClose?.(event.reason, event.willReconnect);
				break;
			}
			case "prepared": {
				const entry = this.#pendingSends.get(event.sendId);
				if (!entry) {
					pool.post({ t: "cancelSendConnected", socketId: this.#socketId, sendId: event.sendId });
					return;
				}
				if (this.#closed || !this.#open) {
					this.#pendingSends.delete(event.sendId);
					pool.post({ t: "cancelSendConnected", socketId: this.#socketId, sendId: event.sendId });
					entry.reject(new Error("The chat disconnected before the message was sent."));
					return;
				}
				try {
					entry.beforeSend();
				} catch (err) {
					this.#pendingSends.delete(event.sendId);
					pool.post({ t: "cancelSendConnected", socketId: this.#socketId, sendId: event.sendId });
					entry.reject(err instanceof Error ? err : new Error(String(err)));
					return;
				}
				entry.stage = "committing";
				pool.post({ t: "commitSendConnected", socketId: this.#socketId, sendId: event.sendId });
				break;
			}
			case "dispatched": {
				const entry = this.#pendingSends.get(event.sendId);
				if (!entry) return;
				this.#pendingSends.delete(event.sendId);
				entry.dispatched?.();
				entry.resolve();
				break;
			}
			case "sendError": {
				const entry = this.#pendingSends.get(event.sendId);
				if (!entry) return;
				this.#pendingSends.delete(event.sendId);
				entry.reject(new Error(event.message));
				break;
			}
		}
	}

	handleWorkerFailure(): void {
		const hadActivity = this.#active || this.#open;
		const wasClosed = this.#closed;
		const socketId = this.#socketId;
		this.#created = false;
		this.#open = false;
		this.#active = false;
		this.#closed = true;
		this.#socketId = 0;
		if (socketId !== 0) getWorkerPool().unregister(socketId);
		this.#rejectPendingSends("The chat disconnected before the message was sent.", null);
		if (hadActivity && !wasClosed) this.onClose?.("worker error", false);
	}

	#rejectPendingSends(message: string, cancelSocketId: number | null): void {
		if (this.#pendingSends.size === 0) return;
		const pending = [...this.#pendingSends.entries()];
		this.#pendingSends.clear();
		const pool = getWorkerPool();
		for (const [sendId, entry] of pending) {
			if (entry.stage === "sealing" && cancelSocketId !== null) {
				pool.post({ t: "cancelSendConnected", socketId: cancelSocketId, sendId });
			}
			entry.reject(new Error(message));
		}
	}
}
