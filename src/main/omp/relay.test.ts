import { createConnection, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { type BridgeRoom, GuestBacklog, GUEST_BACKLOG_LIMIT, GUEST_BEHIND_BYTES, GUEST_BEHIND_MS, GUEST_STALE_MS, LoopbackRelay, MAX_RELAY_PAYLOAD, RoomBridge, safeSend } from "./relay";
import { setAppRendererUrl } from "../services/app-origin";

const ROOM = "room_ABCDEFGHIJ";

function open(relay: LoopbackRelay, role: "host" | "guest", room = ROOM): Promise<WebSocket> {
	const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/r/${room}?role=${role}`);
	const { promise, resolve, reject } = Promise.withResolvers<WebSocket>();
	ws.once("open", () => resolve(ws));
	ws.once("error", reject);
	return promise;
}

function nextMessage(ws: WebSocket): Promise<{ data: Buffer; binary: boolean }> {
	const { promise, resolve } = Promise.withResolvers<{ data: Buffer; binary: boolean }>();
	ws.once("message", (data, binary) => resolve({ data: Buffer.from(data as Buffer), binary }));
	return promise;
}

function closed(ws: WebSocket): Promise<number> {
	const { promise, resolve } = Promise.withResolvers<number>();
	ws.once("close", code => resolve(code));
	return promise;
}

function frame(peerId: number, payload: string): Buffer {
	const buffer = Buffer.alloc(4 + payload.length);
	buffer.writeUInt32BE(peerId, 0);
	buffer.write(payload, 4);
	return buffer;
}

describe("GuestBacklog", () => {
	it("allows a large welcome snapshot that drains in successive windows", () => {
		const backlog = new GuestBacklog();
		for (let window = 0; window <= 10; window++) {
			expect(backlog.shouldDrop(GUEST_BACKLOG_LIMIT - window * 1024 * 1024, window * GUEST_BEHIND_MS)).toBe(false);
		}
	});

	it.each([0, 1])("drops a flat or growing window with byte growth %i", growth => {
		const backlog = new GuestBacklog();
		const bytes = GUEST_BEHIND_BYTES + 1;
		expect(backlog.shouldDrop(bytes, 0)).toBe(false);
		expect(backlog.shouldDrop(bytes + growth, GUEST_BEHIND_MS - 1)).toBe(false);
		expect(backlog.shouldDrop(bytes + growth, GUEST_BEHIND_MS)).toBe(true);
	});

	it("starts the next drain window at the observed amount", () => {
		const backlog = new GuestBacklog();
		expect(backlog.shouldDrop(GUEST_BEHIND_BYTES + 100, 0)).toBe(false);
		expect(backlog.shouldDrop(GUEST_BEHIND_BYTES + 50, GUEST_BEHIND_MS)).toBe(false);
		expect(backlog.shouldDrop(GUEST_BEHIND_BYTES + 50, GUEST_BEHIND_MS * 2)).toBe(true);
	});

	it("always enforces the hard ceiling, including on a first observation", () => {
		expect(new GuestBacklog().shouldDrop(GUEST_BACKLOG_LIMIT, 0)).toBe(false);
		expect(new GuestBacklog().shouldDrop(GUEST_BACKLOG_LIMIT + 1, 0)).toBe(true);
	});

	it("bounds continuous lag even while the snapshot keeps draining", () => {
		const backlog = new GuestBacklog();
		for (let window = 0; window <= GUEST_STALE_MS / GUEST_BEHIND_MS; window++) {
			expect(backlog.shouldDrop(GUEST_BACKLOG_LIMIT - window, window * GUEST_BEHIND_MS)).toBe(false);
		}
		expect(backlog.shouldDrop(GUEST_BACKLOG_LIMIT - 100, GUEST_STALE_MS + 1)).toBe(true);
	});

	it.each([0, GUEST_BEHIND_BYTES])("resets both lag windows when the queue reaches %i bytes", bytes => {
		const backlog = new GuestBacklog();
		expect(backlog.shouldDrop(GUEST_BEHIND_BYTES + 100, 0)).toBe(false);
		expect(backlog.shouldDrop(bytes, GUEST_STALE_MS)).toBe(false);
		expect(backlog.shouldDrop(GUEST_BEHIND_BYTES + 100, GUEST_STALE_MS + 1)).toBe(false);
		expect(backlog.shouldDrop(GUEST_BEHIND_BYTES + 99, GUEST_STALE_MS + GUEST_BEHIND_MS + 1)).toBe(false);
	});
});

describe("LoopbackRelay", () => {
	let relay: LoopbackRelay;
	afterEach(() => relay.stop());

	it("announces guests to the host and rewrites guest envelopes to their peer id", async () => {
		relay = new LoopbackRelay();
		await relay.start();
		const opened: string[] = [];
		relay.events = { onHostOpen: room => opened.push(room) };
		const host = await open(relay, "host");
		const joined = nextMessage(host);
		const guest = await open(relay, "guest");
		expect(JSON.parse((await joined).data.toString())).toEqual({ t: "peer-joined", peer: 1 });
		expect(opened).toEqual([ROOM]);

		const fromGuest = nextMessage(host);
		guest.send(frame(999, "hello"));
		const received = await fromGuest;
		expect(received.binary).toBe(true);
		expect(received.data.readUInt32BE(0)).toBe(1);
		expect(received.data.subarray(4).toString()).toBe("hello");
		host.close();
		guest.close();
	});

	it("broadcasts peer 0 frames to every guest and targets peer N frames to one guest", async () => {
		relay = new LoopbackRelay();
		await relay.start();
		const host = await open(relay, "host");
		const first = await open(relay, "guest");
		const second = await open(relay, "guest");

		const both = Promise.all([nextMessage(first), nextMessage(second)]);
		host.send(frame(0, "all"));
		for (const message of await both) expect(message.data.subarray(4).toString()).toBe("all");

		let firstGotTargeted = false;
		first.once("message", () => {
			firstGotTargeted = true;
		});
		const targeted = nextMessage(second);
		host.send(frame(2, "only-second"));
		expect((await targeted).data.subarray(4).toString()).toBe("only-second");
		expect(firstGotTargeted).toBe(false);
		host.close();
	});

	it("rejects a second host and closes guests when the host leaves", async () => {
		relay = new LoopbackRelay();
		await relay.start();
		const closedRooms: string[] = [];
		relay.events = { onHostClose: room => closedRooms.push(room) };
		const host = await open(relay, "host");
		const duplicate = await open(relay, "host");
		expect(await closed(duplicate)).toBe(4009);

		const guest = await open(relay, "guest");
		const notice = nextMessage(guest);
		const guestClosed = closed(guest);
		host.close();
		expect(JSON.parse((await notice).data.toString())).toEqual({ t: "room-closed" });
		expect(await guestClosed).toBe(4001);
		await expect.poll(() => closedRooms).toEqual([ROOM]);
	});

	it("refuses guests for rooms that have no host", async () => {
		relay = new LoopbackRelay();
		await relay.start();
		const guest = await open(relay, "guest", "missing_room_1234");
		expect(await closed(guest)).toBe(4004);
	});

	it("rejects browser origins except the app's exact origin", async () => {
		relay = new LoopbackRelay();
		await relay.start();
		setAppRendererUrl("http://localhost:5173");
		const connect = (origin: string) => {
			const { promise, resolve, reject } = Promise.withResolvers<WebSocket>();
			const ws = new WebSocket(`${relay.url}/r/${ROOM}?role=host`, { origin });
			ws.once("open", () => resolve(ws));
			ws.once("error", reject);
			return promise;
		};
		await expect(connect("https://hostile.example")).rejects.toThrow("403");
		await expect(connect("http://localhost:5174")).rejects.toThrow("403");
		await expect(connect("null")).rejects.toThrow("403");
		const host = await connect("http://localhost:5173");
		host.close();
	});

	it("does not reopen a room or notify the host twice after its first host leaves", async () => {
		relay = new LoopbackRelay();
		await relay.start();
		const opened: string[] = [];
		relay.events = { onHostOpen: room => opened.push(room) };
		const host = await open(relay, "host");
		const ended = closed(host);
		host.close();
		await ended;
		await expect.poll(() => relay.hasRoom(ROOM)).toBe(false);
		const replacement = await open(relay, "host");
		expect(await closed(replacement)).toBe(4009);
		expect(opened).toEqual([ROOM]);
	});

	it("closes a peer whose frame exceeds the bounded snapshot size", async () => {
		relay = new LoopbackRelay();
		await relay.start();
		const host = await open(relay, "host");
		const ended = closed(host);
		host.send(Buffer.alloc(MAX_RELAY_PAYLOAD + 1));
		expect(await ended).toBe(1009);
	});

	it("terminates a stalled guest once while a reading guest keeps receiving broadcasts", async () => {
		relay = new LoopbackRelay();
		await relay.start();
		const dropped: { room: string; bytes: number }[] = [];
		relay.events = { onGuestDropped: (room, bytes) => dropped.push({ room, bytes }) };
		const host = await open(relay, "host");
		const hostInbox = inbox(host);
		const slow = await open(relay, "guest");
		expect(text(await hostInbox.next())).toEqual({ t: "peer-joined", peer: 1 });
		const healthy = await open(relay, "guest");
		expect(text(await hostInbox.next())).toEqual({ t: "peer-joined", peer: 2 });
		const welcome = Promise.all([nextMessage(slow), nextMessage(healthy)]);
		host.send(frame(0, "welcome"));
		await welcome;
		const slowClosed = closed(slow);
		const socket = (slow as WebSocket & { _socket: Socket })._socket;
		socket.pause();
		let now = 0;
		const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
		try {
			const payload = Buffer.alloc(256 * 1024);
			for (let sent = 0; sent < 512 && dropped.length === 0; sent++) {
				const received = nextMessage(healthy);
				host.send(payload);
				await received;
				now += 250;
			}
			expect(dropped).toHaveLength(1);
			expect(dropped[0]).toMatchObject({ room: ROOM });
			expect(dropped[0]!.bytes).toBeGreaterThan(GUEST_BEHIND_BYTES);
			expect(text(await hostInbox.next())).toEqual({ t: "peer-left", peer: 1 });
			for (let sent = 0; sent < 3; sent++) {
				const received = nextMessage(healthy);
				host.send(frame(sent === 0 ? 1 : 0, "after-drop"));
				if (sent === 0) host.send(frame(2, "targeted-healthy"));
				await received;
			}
			healthy.send(frame(0, "barrier"));
			expect((await hostInbox.next()).binary).toBe(true);
			expect(hostInbox.pending).toBe(0);
			expect(dropped).toHaveLength(1);
			expect(healthy.readyState).toBe(WebSocket.OPEN);
		} finally {
			clock.mockRestore();
			socket.resume();
			slow.terminate();
			healthy.terminate();
			host.terminate();
		}
		expect(await slowClosed).toBe(1006);
	});

	it("caps concurrent rooms, guests per room, and closed room history", async () => {
		relay = new LoopbackRelay({ maxRooms: 2, maxGuestsPerRoom: 2, maxOpenedRoomsHistory: 2 });
		await relay.start();
		const r1 = await open(relay, "host", "room_0000000001");
		const r2 = await open(relay, "host", "room_0000000002");

		const thirdRoom = await open(relay, "host", "room_0000000003");
		expect(await closed(thirdRoom)).toBe(4029);

		const g1 = await open(relay, "guest", "room_0000000001");
		const g2 = await open(relay, "guest", "room_0000000001");
		const thirdGuest = await open(relay, "guest", "room_0000000001");
		expect(await closed(thirdGuest)).toBe(4029);

		const r1Closed = closed(r1);
		g1.close();
		g2.close();
		r1.close();
		await r1Closed;
		await expect.poll(() => relay.hasRoom("room_0000000001")).toBe(false);

		// Evicts the closed room from history while keeping active room_0000000002 blocked from duplicate hosts.
		const r3 = await open(relay, "host", "room_0000000003");
		const dup2 = await open(relay, "host", "room_0000000002");
		expect(await closed(dup2)).toBe(4009);
		r2.close();
		r3.close();
	});

	it("guards non-open and throwing WebSockets in safeSend", () => {
		for (const readyState of [WebSocket.CONNECTING, WebSocket.CLOSING, WebSocket.CLOSED]) {
			const send = vi.fn();
			const fake = { readyState, send } as unknown as WebSocket;
			expect(safeSend(fake, "payload")).toBe(false);
			expect(send).not.toHaveBeenCalled();
		}

		const throwingSend = vi.fn(() => { throw new Error("socket closed"); });
		const brokenOpen = { readyState: WebSocket.OPEN, send: throwingSend } as unknown as WebSocket;
		expect(safeSend(brokenOpen, Buffer.from("frame"))).toBe(false);
		expect(throwingSend).toHaveBeenCalledTimes(1);

		const okSend = vi.fn();
		const healthyOpen = { readyState: WebSocket.OPEN, send: okSend } as unknown as WebSocket;
		expect(safeSend(healthyOpen, "ok")).toBe(true);
		expect(okSend).toHaveBeenCalledWith("ok", expect.any(Function));
	});

	it("keeps broadcasting after a guest socket is destroyed and closes active HTTP sockets on stop()", async () => {
		relay = new LoopbackRelay();
		await relay.start();
		const host = await open(relay, "host");
		const hostInbox = inbox(host);
		const broken = await open(relay, "guest");
		expect(text(await hostInbox.next())).toEqual({ t: "peer-joined", peer: 1 });
		const healthy = await open(relay, "guest");
		expect(text(await hostInbox.next())).toEqual({ t: "peer-joined", peer: 2 });

		// Open an active HTTP connection with incomplete headers that plain server.close() would leave hanging.
		const incompleteHttp = createConnection({ host: "127.0.0.1", port: relay.port });
		const httpConnected = new Promise<void>((resolve, reject) => {
			incompleteHttp.once("connect", () => resolve());
			incompleteHttp.once("error", reject);
		});
		const httpClosed = new Promise<void>(resolve => incompleteHttp.once("close", () => resolve()));
		await httpConnected;
		incompleteHttp.write("GET /incomplete HTTP/1.1\r\nHost: 127.0.0.1\r\n");

		// Abruptly destroy guest 1's underlying socket and broadcast immediately.
		const brokenSocket = (broken as WebSocket & { _socket: Socket })._socket;
		brokenSocket.destroy();
		const broadcastMsg = nextMessage(healthy);
		host.send(frame(0, "still-alive"));
		expect((await broadcastMsg).data.subarray(4).toString()).toBe("still-alive");

		// Stopping the relay still delivers room-closed + 4001 to the healthy guest and tears down the active HTTP socket.
		const notice = nextMessage(healthy);
		const healthyClosed = closed(healthy);
		relay.stop();
		expect(text(await notice)).toEqual({ t: "room-closed" });
		expect(await healthyClosed).toBe(4001);
		await httpClosed;
		host.terminate();
	});
});

function text(message: { data: Buffer }): unknown {
	return JSON.parse(message.data.toString());
}

/** Collects every message a socket receives, in order, so tests can await the next one of a kind. */
function inbox(ws: WebSocket) {
	const queue: { data: Buffer; binary: boolean }[] = [];
	const waiters: (() => void)[] = [];
	ws.on("message", (data, binary) => {
		queue.push({ data: Buffer.from(data as Buffer), binary });
		for (const wake of waiters.splice(0)) wake();
	});
	return {
		async next(): Promise<{ data: Buffer; binary: boolean }> {
			while (queue.length === 0) {
				const { promise, resolve } = Promise.withResolvers<void>();
				waiters.push(resolve);
				await promise;
			}
			return queue.shift() as { data: Buffer; binary: boolean };
		},
		get pending(): number {
			return queue.length;
		},
	};
}

function liveBridge(bridge: RoomBridge): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	if (bridge.phase === "live") resolve();
	const off = bridge.onStatus(status => {
		if (status.phase !== "live") return;
		off();
		resolve();
	});
	return promise;
}

describe("RoomBridge through a public relay", () => {
	let local: LoopbackRelay;
	let upstream: LoopbackRelay;
	afterEach(() => {
		local.stop();
		upstream.stop();
	});

	async function publishedRoom() {
		local = new LoopbackRelay();
		upstream = new LoopbackRelay();
		await Promise.all([local.start(), upstream.start()]);
		const host = await open(local, "host");
		const hostInbox = inbox(host);
		const localGuest = await open(local, "guest");
		expect(text(await hostInbox.next())).toEqual({ t: "peer-joined", peer: 1 });
		const bridge = local.publish(ROOM, `ws://127.0.0.1:${upstream.port}`);
		await liveBridge(bridge);
		return { host, hostInbox, localGuest, bridge };
	}

	it("gives remote guests local peer ids that never collide with local guests", async () => {
		const { host, hostInbox, localGuest, bridge } = await publishedRoom();
		// The upstream relay numbers its own guests from 1 too; locally that guest becomes peer 2.
		const remote = await open(upstream, "guest");
		expect(text(await hostInbox.next())).toEqual({ t: "peer-joined", peer: 2 });
		expect(bridge.status.remoteGuests).toBe(1);

		remote.send(frame(0, "from-remote"));
		const received = await hostInbox.next();
		expect(received.binary).toBe(true);
		expect(received.data.readUInt32BE(0)).toBe(2);
		expect(received.data.subarray(4).toString()).toBe("from-remote");

		localGuest.send(frame(0, "from-local"));
		expect((await hostInbox.next()).data.readUInt32BE(0)).toBe(1);

		// Targeted host frames reach only their guest, re-addressed to the upstream id for remote guests.
		const remoteInbox = inbox(remote);
		const localInbox = inbox(localGuest);
		host.send(frame(2, "to-remote"));
		const toRemote = await remoteInbox.next();
		expect(toRemote.data.readUInt32BE(0)).toBe(1);
		expect(toRemote.data.subarray(4).toString()).toBe("to-remote");
		host.send(frame(1, "to-local"));
		expect((await localInbox.next()).data.subarray(4).toString()).toBe("to-local");
		expect(remoteInbox.pending).toBe(0);

		host.send(frame(0, "everyone"));
		const [a, b] = await Promise.all([remoteInbox.next(), localInbox.next()]);
		expect(a.data.subarray(4).toString()).toBe("everyone");
		expect(b.data.subarray(4).toString()).toBe("everyone");

		remote.close();
		expect(text(await hostInbox.next())).toEqual({ t: "peer-left", peer: 2 });
		await expect.poll(() => bridge.status.remoteGuests).toBe(0);
	});

	it("drops remote guests and closes the upstream room when sharing stops", async () => {
		const { hostInbox, bridge } = await publishedRoom();
		const remote = await open(upstream, "guest");
		expect(text(await hostInbox.next())).toEqual({ t: "peer-joined", peer: 2 });
		const remoteInbox = inbox(remote);
		const remoteClosed = closed(remote);

		local.unpublish(ROOM);
		expect(text(await hostInbox.next())).toEqual({ t: "peer-left", peer: 2 });
		expect(text(await remoteInbox.next())).toEqual({ t: "room-closed" });
		expect(await remoteClosed).toBe(4001);
		expect(bridge.status).toMatchObject({ phase: "stopped", reason: "stopped", remoteGuests: 0 });
		expect(local.bridgeFor(ROOM)).toBeNull();
		expect(upstream.hasRoom(ROOM)).toBe(false);
	});

	it("stops the bridge when the local room closes", async () => {
		const { host, bridge } = await publishedRoom();
		const remote = await open(upstream, "guest");
		const remoteClosed = closed(remote);
		host.close();
		expect(await remoteClosed).toBe(4001);
		await expect.poll(() => bridge.status.phase).toBe("stopped");
		expect(bridge.status.reason).toBe("room-closed");
	});
});

describe("RoomBridge control messages", () => {
	let server: WebSocketServer;
	afterEach(() => server.close());

	/** A scripted upstream relay: the test drives what the bridge's upstream socket receives. */
	async function scriptedUpstream() {
		server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
		const { promise: listening, resolve } = Promise.withResolvers<void>();
		server.once("listening", () => resolve());
		await listening;
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("expected a TCP address");
		const sockets: WebSocket[] = [];
		const waiters: (() => void)[] = [];
		server.on("connection", (ws, req) => {
			expect(req.url).toBe(`/r/${ROOM}?role=host`);
			sockets.push(ws);
			for (const wake of waiters.splice(0)) wake();
		});
		return {
			origin: `ws://127.0.0.1:${address.port}`,
			async connection(index: number): Promise<WebSocket> {
				while (sockets.length <= index) {
					const { promise, resolve: wake } = Promise.withResolvers<void>();
					waiters.push(wake);
					await promise;
				}
				return sockets[index] as WebSocket;
			},
		};
	}

	function fakeRoom() {
		let next = 1;
		const toHost: unknown[] = [];
		const room: BridgeRoom = {
			allocatePeer: () => next++,
			sendToHost: data => toHost.push(typeof data === "string" ? JSON.parse(data) : { frameFor: data.readUInt32BE(0) }),
		};
		return { room, toHost };
	}

	it("ignores malformed and unknown control messages and frames from unknown peers", async () => {
		const upstream = await scriptedUpstream();
		const { room, toHost } = fakeRoom();
		const bridge = new RoomBridge(ROOM, upstream.origin, room);
		bridge.start();
		const ws = await upstream.connection(0);
		await liveBridge(bridge);
		ws.send("not json");
		ws.send(JSON.stringify({ t: "room-closed" }));
		ws.send(JSON.stringify({ t: "peer-joined", peer: "7" }));
		ws.send(frame(9, "who"));
		ws.send(JSON.stringify({ t: "peer-joined", peer: 5 }));
		await expect.poll(() => toHost).toEqual([{ t: "peer-joined", peer: 1 }]);
		bridge.stop("stopped");
	});

	it("retires a reissued upstream id before mapping it again", async () => {
		const upstream = await scriptedUpstream();
		const { room, toHost } = fakeRoom();
		const bridge = new RoomBridge(ROOM, upstream.origin, room);
		bridge.start();
		const ws = await upstream.connection(0);
		await liveBridge(bridge);
		ws.send(JSON.stringify({ t: "peer-joined", peer: 3 }));
		ws.send(JSON.stringify({ t: "peer-joined", peer: 3 }));
		ws.send(frame(3, "hi"));
		ws.send(JSON.stringify({ t: "peer-left", peer: 3 }));
		ws.send(JSON.stringify({ t: "peer-left", peer: 3 }));
		await expect
			.poll(() => toHost)
			.toEqual([
				{ t: "peer-joined", peer: 1 },
				{ t: "peer-left", peer: 1 },
				{ t: "peer-joined", peer: 2 },
				{ frameFor: 2 },
				{ t: "peer-left", peer: 2 },
			]);
		expect(bridge.status.remoteGuests).toBe(0);
		bridge.stop("stopped");
	});

	it("announces every remote guest as gone when upstream drops, then reconnects", async () => {
		const upstream = await scriptedUpstream();
		const { room, toHost } = fakeRoom();
		const bridge = new RoomBridge(ROOM, upstream.origin, room);
		const phases: string[] = [];
		bridge.onStatus(status => phases.push(status.phase));
		bridge.start();
		const first = await upstream.connection(0);
		await liveBridge(bridge);
		first.send(JSON.stringify({ t: "peer-joined", peer: 1 }));
		first.send(JSON.stringify({ t: "peer-joined", peer: 2 }));
		await expect.poll(() => bridge.status.remoteGuests).toBe(2);
		first.close(1011, "relay restart");
		await expect.poll(() => bridge.phase).toBe("reconnecting");
		expect(toHost.slice(2)).toEqual([
			{ t: "peer-left", peer: 1 },
			{ t: "peer-left", peer: 2 },
		]);
		const second = await upstream.connection(1);
		await liveBridge(bridge);
		// Ids restart upstream; locally they are fresh so a stale id can never be confused with a new guest.
		second.send(JSON.stringify({ t: "peer-joined", peer: 1 }));
		await expect.poll(() => toHost.at(-1)).toEqual({ t: "peer-joined", peer: 3 });
		expect(phases).toContain("reconnecting");
		bridge.stop("stopped");
		expect(bridge.status).toMatchObject({ phase: "stopped", reason: "stopped" });
	});

	it("unrefs RoomBridge ping and reconnect timers so they do not keep Node alive", async () => {
		const upstream = await scriptedUpstream();
		const { room } = fakeRoom();
		const bridge = new RoomBridge(ROOM, upstream.origin, room);
		const intervals: NodeJS.Timeout[] = [];
		const timeouts: NodeJS.Timeout[] = [];
		const realSetInterval = globalThis.setInterval;
		const realSetTimeout = globalThis.setTimeout;
		const intervalSpy = vi.spyOn(globalThis, "setInterval").mockImplementation(((...args: Parameters<typeof setInterval>) => {
			const handle = realSetInterval(...args);
			intervals.push(handle);
			return handle;
		}) as typeof setInterval);
		const timeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args: Parameters<typeof setTimeout>) => {
			const handle = realSetTimeout(...args);
			timeouts.push(handle);
			return handle;
		}) as typeof setTimeout);
		try {
			bridge.start();
			const first = await upstream.connection(0);
			await liveBridge(bridge);
			const pingHandle = intervals.at(-1);
			expect(pingHandle).toBeDefined();
			expect(pingHandle?.hasRef()).toBe(false);

			const beforeDrop = timeouts.length;
			first.close(1011, "relay restart");
			await expect.poll(() => bridge.phase).toBe("reconnecting");
			const retryHandle = timeouts.slice(beforeDrop).find(handle => !handle.hasRef());
			expect(retryHandle).toBeDefined();
			expect(retryHandle?.hasRef()).toBe(false);
		} finally {
			bridge.stop("stopped");
			intervalSpy.mockRestore();
			timeoutSpy.mockRestore();
		}
	});
});
