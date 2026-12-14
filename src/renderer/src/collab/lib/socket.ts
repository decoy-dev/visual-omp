/**
 * Browser WebSocket wrapper for collab live-session sharing.
 *
 * Lazily loads the Web Worker offload transport (or direct socket fallback when
 * Workers or raw keys are unavailable) outside unit tests so the initial
 * renderer bundle stays minimal.
 */

import type { GuestFrame, HostFrame, RelayControlMessage } from "@oh-my-pi/pi-wire";
import { type CollabSocketOptions, type CollabTransport, DirectCollabSocket } from "./socket-core";
import { WorkerCollabTransport } from "./socket-worker";

export type { CollabSocketOptions } from "./socket-core";

class AsyncCollabTransport implements CollabTransport {
	onOpen?: () => void;
	onFrame?: (frame: HostFrame, fromPeer: number) => void;
	onControl?: (msg: RelayControlMessage) => void;
	onClose?: (reason: string, willReconnect: boolean) => void;

	readonly #opts: CollabSocketOptions;
	#inner: CollabTransport | null = null;
	#loading: Promise<CollabTransport> | null = null;
	#active = false;
	#closed = false;

	constructor(opts: CollabSocketOptions) {
		this.#opts = opts;
	}

	get isOpen(): boolean {
		return this.#inner?.isOpen ?? false;
	}

	connect(): void {
		this.#closed = false;
		this.#active = true;
		if (this.#inner) {
			this.#inner.connect();
			return;
		}
		void this.#ensureInner().then(
			inner => {
				if (!this.#closed && this.#active) inner.connect();
			},
			() => {},
		);
	}

	send(frame: GuestFrame, targetPeer = 0): void {
		if (this.#closed) return;
		if (this.#inner) {
			this.#inner.send(frame, targetPeer);
			return;
		}
		void this.#ensureInner().then(
			inner => {
				if (!this.#closed) inner.send(frame, targetPeer);
			},
			() => {},
		);
	}

	async sendConnected(frame: GuestFrame, beforeSend: () => void, dispatched?: () => void): Promise<void> {
		if (this.#closed) throw new Error("The chat disconnected before the message was sent.");
		const inner = await this.#ensureInner();
		if (this.#closed) throw new Error("The chat disconnected before the message was sent.");
		return inner.sendConnected(frame, beforeSend, dispatched);
	}

	close(): void {
		const hadActivity = this.#active;
		const wasClosed = this.#closed;
		this.#closed = true;
		this.#active = false;
		if (this.#inner) {
			this.#inner.close();
			return;
		}
		if (hadActivity && !wasClosed) this.onClose?.("closed", false);
	}

	#ensureInner(): Promise<CollabTransport> {
		if (this.#inner) return Promise.resolve(this.#inner);
		if (!this.#loading) {
			const opts = this.#opts;
			const rawKey = opts.rawKey;
			const loader =
				typeof Worker !== "undefined" && rawKey !== undefined
					? import("./socket-worker").then(
							({ WorkerCollabTransport: WorkerTransport }) =>
								new WorkerTransport({ wsUrl: opts.wsUrl, role: opts.role, rawKey }),
						)
					: import("./socket-core").then(({ DirectCollabSocket: Core }) => new Core(opts));
			this.#loading = loader
				.then(inner => {
					inner.onOpen = () => this.onOpen?.();
					inner.onFrame = (frame, fromPeer) => this.onFrame?.(frame, fromPeer);
					inner.onControl = msg => this.onControl?.(msg);
					inner.onClose = (reason, willReconnect) => {
						if (!willReconnect) this.#active = false;
						this.onClose?.(reason, willReconnect);
					};
					this.#inner = inner;
					return inner;
				})
				.catch(err => {
					this.#loading = null;
					const hadActivity = this.#active;
					this.#active = false;
					if (hadActivity && !this.#closed) {
						this.#closed = true;
						this.onClose?.("worker error", false);
					}
					throw err;
				});
		}
		return this.#loading;
	}
}

export class CollabSocket {
	/** Fires after every successful (re)connect. */
	onOpen?: () => void;
	onFrame?: (frame: HostFrame, fromPeer: number) => void;
	onControl?: (msg: RelayControlMessage) => void;
	/** Fires on each close; `willReconnect` distinguishes retries from terminal shutdown. */
	onClose?: (reason: string, willReconnect: boolean) => void;

	readonly #transport: CollabTransport;

	constructor(opts: CollabSocketOptions) {
		const transport: CollabTransport =
			import.meta.env.MODE === "test"
				? typeof Worker !== "undefined" && opts.rawKey !== undefined
					? new WorkerCollabTransport({ wsUrl: opts.wsUrl, role: opts.role, rawKey: opts.rawKey })
					: new DirectCollabSocket(opts)
				: new AsyncCollabTransport(opts);
		transport.onOpen = () => this.onOpen?.();
		transport.onFrame = (frame, fromPeer) => this.onFrame?.(frame, fromPeer);
		transport.onControl = msg => this.onControl?.(msg);
		transport.onClose = (reason, willReconnect) => this.onClose?.(reason, willReconnect);
		this.#transport = transport;
	}

	get isOpen(): boolean {
		return this.#transport.isOpen;
	}

	connect(): void {
		this.#transport.connect();
	}

	send(frame: GuestFrame, targetPeer = 0): void {
		this.#transport.send(frame, targetPeer);
	}

	/** A prompt belongs to this connection. It is never buffered or replayed after reconnect. */
	sendConnected(frame: GuestFrame, beforeSend: () => void, dispatched?: () => void): Promise<void> {
		return this.#transport.sendConnected(frame, beforeSend, dispatched);
	}

	/** Intentional close: clears any retry timer, suppresses reconnect. A later connect() starts fresh. */
	close(): void {
		this.#transport.close();
	}
}
