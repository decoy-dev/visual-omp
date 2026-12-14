/// <reference lib="webworker" />
import type { GuestFrame, HostFrame, RelayControlMessage } from "@oh-my-pi/pi-wire";
import { DirectCollabSocket } from "./socket-core";

export type CollabWorkerCommand =
	| { t: "create"; socketId: number; wsUrl: string; role: "host" | "guest"; rawKey: Uint8Array }
	| { t: "connect"; socketId: number }
	| { t: "send"; socketId: number; frame: GuestFrame; targetPeer: number }
	| { t: "prepareSendConnected"; socketId: number; sendId: number; frame: GuestFrame }
	| { t: "commitSendConnected"; socketId: number; sendId: number }
	| { t: "cancelSendConnected"; socketId: number; sendId: number }
	| { t: "close"; socketId: number }
	| { t: "dispose"; socketId: number };

export type CollabWorkerEvent =
	| { t: "open"; socketId: number }
	| { t: "frame"; socketId: number; frame: HostFrame; fromPeer: number }
	| { t: "control"; socketId: number; msg: RelayControlMessage }
	| { t: "close"; socketId: number; reason: string; willReconnect: boolean }
	| { t: "prepared"; socketId: number; sendId: number }
	| { t: "dispatched"; socketId: number; sendId: number }
	| { t: "sendError"; socketId: number; sendId: number; message: string };

interface PendingApproval {
	socketId: number;
	resolve: (approved: boolean) => void;
}

export function attachCollabWorker(post: (event: CollabWorkerEvent) => void): (command: CollabWorkerCommand) => void {
	const sockets = new Map<number, DirectCollabSocket>();
	const pendingApprovals = new Map<number, PendingApproval>();

	const cancelPendingForSocket = (socketId: number) => {
		for (const [sendId, entry] of pendingApprovals) {
			if (entry.socketId !== socketId) continue;
			pendingApprovals.delete(sendId);
			entry.resolve(false);
		}
	};

	return (cmd: CollabWorkerCommand) => {
		switch (cmd.t) {
			case "create": {
				const existing = sockets.get(cmd.socketId);
				if (existing) {
					cancelPendingForSocket(cmd.socketId);
					existing.close();
				}
				const sock = new DirectCollabSocket({ wsUrl: cmd.wsUrl, role: cmd.role, rawKey: cmd.rawKey });
				sock.onOpen = () => post({ t: "open", socketId: cmd.socketId });
				sock.onFrame = (frame, fromPeer) => post({ t: "frame", socketId: cmd.socketId, frame, fromPeer });
				sock.onControl = msg => post({ t: "control", socketId: cmd.socketId, msg });
				sock.onClose = (reason, willReconnect) => {
					cancelPendingForSocket(cmd.socketId);
					post({ t: "close", socketId: cmd.socketId, reason, willReconnect });
				};
				sockets.set(cmd.socketId, sock);
				break;
			}
			case "connect":
				sockets.get(cmd.socketId)?.connect();
				break;
			case "send":
				sockets.get(cmd.socketId)?.send(cmd.frame, cmd.targetPeer);
				break;
			case "prepareSendConnected": {
				const sock = sockets.get(cmd.socketId);
				if (!sock) {
					post({
						t: "sendError",
						socketId: cmd.socketId,
						sendId: cmd.sendId,
						message: "The chat disconnected before the message was sent.",
					});
					break;
				}
				void sock
					.sendConnectedWithApproval(
						cmd.frame,
						() =>
							new Promise<boolean>(resolve => {
								pendingApprovals.set(cmd.sendId, { socketId: cmd.socketId, resolve });
								post({ t: "prepared", socketId: cmd.socketId, sendId: cmd.sendId });
							}),
						() => post({ t: "dispatched", socketId: cmd.socketId, sendId: cmd.sendId }),
					)
					.catch(err => {
						post({
							t: "sendError",
							socketId: cmd.socketId,
							sendId: cmd.sendId,
							message: err instanceof Error ? err.message : String(err),
						});
					});
				break;
			}
			case "commitSendConnected": {
				const pending = pendingApprovals.get(cmd.sendId);
				if (pending && pending.socketId === cmd.socketId) {
					pendingApprovals.delete(cmd.sendId);
					pending.resolve(true);
				}
				break;
			}
			case "cancelSendConnected": {
				const pending = pendingApprovals.get(cmd.sendId);
				if (pending && pending.socketId === cmd.socketId) {
					pendingApprovals.delete(cmd.sendId);
					pending.resolve(false);
				}
				break;
			}
			case "close": {
				cancelPendingForSocket(cmd.socketId);
				sockets.get(cmd.socketId)?.close();
				break;
			}
			case "dispose": {
				cancelPendingForSocket(cmd.socketId);
				const sock = sockets.get(cmd.socketId);
				if (sock) {
					sock.onOpen = undefined;
					sock.onFrame = undefined;
					sock.onControl = undefined;
					sock.onClose = undefined;
					sock.close();
					sockets.delete(cmd.socketId);
				}
				break;
			}
		}
	};
}

if (typeof self !== "undefined" && typeof self.postMessage === "function") {
	const handle = attachCollabWorker(event => self.postMessage(event));
	self.onmessage = (event: MessageEvent<CollabWorkerCommand>) => {
		handle(event.data);
	};
}
