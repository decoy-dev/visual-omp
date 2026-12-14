/**
 * HostRoomController: resolves collab relay rooms across rotations, polls session location/recaps,
 * diffs scheduled prompts from the native bridge, and manages focus-poll timer cadence.
 */
import { stat } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { HostNotice, HostState } from "@shared/ipc";
import type { TspHostSnapshot } from "@shared/tsp-host";
import { writeDiagnostic } from "../services/diagnostics/events";
import { runOmpJson } from "./cli";
import { discoverCollabRoomHost } from "./collab-registry";
import { readSessionRecapsAsync } from "./host-observations";
import type { NativeBridge } from "./native-bridge";
import type { LoopbackRelay } from "./relay";
import { findRoomHost } from "./room-host";
import { findSessionFile } from "./sessions";

const CollabHost = z.object({
	instanceId: z.string(),
	generation: z.number(),
	pid: z.number(),
	startedAt: z.number(),
	sessionId: z.string().nullable(),
	cwd: z.string(),
});
const CollabHosts = z.object({ hosts: z.array(z.unknown()) });
const CollabLink = z.object({ url: z.string(), generation: z.number() });

/** omp publishes its registry entry shortly after the relay connection opens. */
const LINK_RETRY_MS = 250;
const LINK_RETRY_LIMIT = 40;
const LINK_RETRY_SLOW_MS = 2_000;
const LINK_RETRY_MAX_MS = 30_000;
const FOCUS_POLL_MS = 500;
const FOCUS_POLL_HIDDEN_MS = 10_000;

function noticesEqual(a: readonly HostNotice[] | undefined, b: readonly HostNotice[]): boolean {
	if (!a || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const left = a[i];
		const right = b[i];
		if (!left || !right || left.id !== right.id || left.kind !== right.kind || left.text !== right.text || left.timestamp !== right.timestamp) {
			return false;
		}
	}
	return true;
}

export interface HostRoomContext {
	hostId: string;
	relay: LoopbackRelay;
	state: () => HostState;
	hasPty: () => boolean;
	hasTsp: () => boolean;
	isEnded: () => boolean;
	isClosing: () => boolean;
	getSpawnedAt: () => number;
	getHostEnv: () => NodeJS.ProcessEnv | undefined;
	getNativeBridge: () => NativeBridge | null;
	getTspEpoch: () => number | undefined;
	tspSnapshot: () => TspHostSnapshot | null;
	update: (patch: Partial<HostState>) => void;
	onRoomOpening: () => void;
	onCancelTspRecovery: () => void;
	onRefreshTspRoom: (sessionId: string, epoch: number, roomCurrent: () => boolean) => void;
	onAppearanceTick: () => void;
}

export class HostRoomController {
	readonly #ctx: HostRoomContext;
	#roomId: string | null = null;
	/** A room omp opened while the current one was still open; it is attached once the current room closes. */
	#successorRoomId: string | null = null;
	#collabIdentity: { instanceId: string; pid: number; sessionId: string | null } | null = null;
	#tspRoomRecovery: { instanceId: string; pid: number; sessionId: string; epoch: number } | null = null;
	#linkRetryAbort: AbortController | null = null;
	#linkAttempts = 0;
	#hadCollabRoom = false;
	/** Positive-only cache of the exact `location.sessionFile` confirmed to exist; never caches ENOENT. */
	#verifiedSessionFile: string | null = null;
	#latestScheduledSnapshot: { generation: number; sessionId: string | null; prompts: NonNullable<HostState["scheduledPrompts"]>; total: number } | null = null;
	#recapIdentity: string | null = null;
	#focusTimer: NodeJS.Timeout | null = null;
	#visible = true;
	#polling = false;

	constructor(ctx: HostRoomContext) {
		this.#ctx = ctx;
	}

	get hadCollabRoom(): boolean {
		return this.#hadCollabRoom;
	}

	get visible(): boolean {
		return this.#visible;
	}

	initVisible(visible: boolean): void {
		this.#visible = visible;
	}

	clearRoomRecovery(): void {
		this.#tspRoomRecovery = null;
	}

	invalidateVerifiedSessionFile(): void {
		this.#verifiedSessionFile = null;
	}

	onStateWillUpdate(patch: Partial<HostState>, resetSession: boolean): void {
		if (resetSession) {
			this.#verifiedSessionFile = null;
		} else if (patch.sessionFile !== undefined && patch.sessionFile !== this.#verifiedSessionFile) {
			this.#verifiedSessionFile = null;
		}
	}

	onHostOpen(roomId: string): void {
		// A second relay room must never replace the session this host already owns. Legitimate rotations
		// close the previous room first; a successor seen early waits for that close, and the link lookup
		// still has to prove the room belongs to this omp before the chat uses it.
		if (this.#roomId !== null) {
			this.#successorRoomId = roomId;
			writeDiagnostic({ event: "collab-room", chatId: this.#ctx.hostId, state: "ignored", attempts: this.#linkAttempts });
			return;
		}
		this.#openRoom(roomId);
	}

	onHostClose(roomId: string): void {
		if (this.#successorRoomId === roomId) this.#successorRoomId = null;
		if (this.#roomId !== roomId) return;
		const identity = this.#collabIdentity;
		const semantic = this.#ctx.tspSnapshot();
		const currentSessionId = this.#ctx.state().sessionId;
		this.#ctx.onCancelTspRecovery();
		this.#tspRoomRecovery =
			identity?.sessionId && identity.sessionId === currentSessionId && semantic?.lifecycle === "live"
				? { ...identity, sessionId: identity.sessionId, epoch: semantic.epoch }
				: null;
		this.#roomId = null;
		this.#verifiedSessionFile = null;
		this.#linkRetryAbort?.abort();
		writeDiagnostic({ event: "collab-room", chatId: this.#ctx.hostId, state: "closed", attempts: this.#linkAttempts });
		if (this.#ctx.state().phase !== "exited") this.#ctx.update({ phase: "restarting", link: null });
		const successor = this.#successorRoomId;
		this.#successorRoomId = null;
		if (successor && this.#ctx.relay.hasRoom(successor)) this.#openRoom(successor);
	}

	onBridgeSnapshot(snapshot: NativeBridge["snapshot"]): void {
		const state = this.#ctx.state();
		if (snapshot.asyncJobsGeneration !== state.generation) return;
		const patch: Partial<HostState> = {};
		if (snapshot.ompVersion && snapshot.ompVersion !== state.ompVersion) {
			patch.ompVersion = snapshot.ompVersion;
		}
		if (snapshot.workspaceDirs !== undefined) {
			const prevDirs = state.workspaceDirs ?? [];
			const nextDirs = snapshot.workspaceDirs;
			const changed = prevDirs.length !== nextDirs.length || nextDirs.some((dir, idx) => dir !== prevDirs[idx]);
			if (changed) patch.workspaceDirs = nextDirs;
		}
		if (snapshot.scheduledPrompts !== undefined) {
			const next = snapshot.scheduledPrompts;
			const nextTotal = Math.max(next.length, snapshot.scheduledPromptsTotal ?? next.length);
			const snapshotSessionId = snapshot.location?.sessionId ?? null;
			this.#latestScheduledSnapshot = {
				generation: snapshot.asyncJobsGeneration,
				sessionId: snapshotSessionId,
				prompts: next,
				total: nextTotal,
			};
			const sameSession = !snapshotSessionId || !state.sessionId || snapshotSessionId === state.sessionId;
			if (sameSession) {
				Object.assign(patch, this.#scheduledPromptsPatch(next, nextTotal));
			}
		}
		if (Object.keys(patch).length > 0) this.#ctx.update(patch);
	}

	#openRoom(roomId: string): void {
		if (this.#ctx.isEnded() || this.#ctx.state().phase === "exited") return;
		this.#hadCollabRoom = true;
		this.#ctx.onRoomOpening();
		void this.#resolveLink(roomId);
	}

	async #resolveLink(roomId: string): Promise<void> {
		this.#linkRetryAbort?.abort();
		const abort = new AbortController();
		this.#linkRetryAbort = abort;
		this.#roomId = roomId;
		this.#linkAttempts = 0;
		const current = () =>
			!abort.signal.aborted &&
			!this.#ctx.isEnded() &&
			this.#roomId === roomId &&
			this.#ctx.relay.hasRoom(roomId) &&
			this.#ctx.state().phase !== "exited";
		const ruledOut = new Set<string>();
		const extraPids = (): readonly number[] | undefined => {
			const reportedPid = this.#ctx.getNativeBridge()?.snapshot.pid;
			const ptyPid = this.#ctx.state().pid;
			return typeof reportedPid === "number" && reportedPid !== ptyPid ? [reportedPid] : undefined;
		};
		let retryMs = LINK_RETRY_SLOW_MS;
		try {
			while (current()) {
				this.#linkAttempts++;
				try {
					const knownExtraPids = extraPids();
					const pid = this.#ctx.state().pid ?? undefined;
					// Happy path: direct two-connection NDJSON lookup against ~/.omp/run/collab-hosts (0 CLI spawns).
					let found: { host: z.infer<typeof CollabHost>; link: string } | null = await discoverCollabRoomHost({
						pid,
						extraPids: knownExtraPids,
						spawnedAt: this.#ctx.getSpawnedAt(),
						relayUrl: this.#ctx.relay.url,
						roomId,
						ruledOut,
						env: this.#ctx.getHostEnv(),
					});
					if (!current()) return;
					if (!found) {
						const registry = CollabHosts.parse(await runOmpJson(["collab", "list", "--json"]));
						const hosts = registry.hosts.flatMap(entry => {
							const result = CollabHost.safeParse(entry);
							return result.success ? [result.data] : [];
						});
						if (!current()) return;
						found = await findRoomHost(hosts, {
							pid,
							extraPids: knownExtraPids,
							spawnedAt: this.#ctx.getSpawnedAt(),
							relayUrl: this.#ctx.relay.url,
							roomId,
							ruledOut,
							linkFor: async (instanceId: string) => CollabLink.parse(await runOmpJson(["collab", "link", instanceId, "--json"])).url,
						});
					}
					if (found) {
						const { host, link } = found;
						if (!current()) return;
						const sessionFile = host.sessionId ? await findSessionFile(host.sessionId) : null;
						if (!current()) return;
						const recovery = this.#tspRoomRecovery;
						this.#tspRoomRecovery = null;
						this.#collabIdentity = { instanceId: host.instanceId, pid: host.pid, sessionId: host.sessionId };
						this.#latestScheduledSnapshot = null;
						const nextGeneration = this.#ctx.state().generation + 1;
						this.#ctx.getNativeBridge()?.beginGeneration(nextGeneration);
						this.#ctx.update({
							phase: "live",
							link,
							generation: nextGeneration,
							processStartedAt: host.startedAt,
							sessionId: host.sessionId,
							cwd: host.cwd,
							sessionFile: sessionFile ?? this.#ctx.state().sessionFile,
							scheduledPrompts: undefined,
							scheduledPromptsTotal: undefined,
							error: null,
						});
						if (
							recovery &&
							recovery.instanceId === host.instanceId &&
							recovery.pid === host.pid &&
							recovery.sessionId === host.sessionId &&
							recovery.epoch === this.#ctx.getTspEpoch()
						) {
							this.#ctx.onRefreshTspRoom(recovery.sessionId, recovery.epoch, current);
						}
						writeDiagnostic({ event: "collab-room", chatId: this.#ctx.hostId, state: "attached", attempts: this.#linkAttempts });
						return;
					}
				} catch {}
				if (!current()) return;
				if (this.#linkAttempts < LINK_RETRY_LIMIT) {
					await sleep(LINK_RETRY_MS, undefined, { signal: abort.signal });
				} else {
					if (this.#linkAttempts === LINK_RETRY_LIMIT) {
						this.#ctx.update({ error: "Could not connect to omp's live session." });
						writeDiagnostic({ event: "collab-room", chatId: this.#ctx.hostId, state: "attach-retrying", attempts: this.#linkAttempts });
					}
					await sleep(retryMs, undefined, { signal: abort.signal });
					retryMs = Math.min(retryMs * 2, LINK_RETRY_MAX_MS);
				}
			}
		} catch (error) {
			if (!abort.signal.aborted) throw error;
		} finally {
			if (this.#linkRetryAbort === abort) this.#linkRetryAbort = null;
		}
	}

	#scheduledPromptsPatch(next: NonNullable<HostState["scheduledPrompts"]>, nextTotal: number): Partial<HostState> {
		const state = this.#ctx.state();
		const previous = state.scheduledPrompts;
		const unchanged =
			previous !== undefined &&
			state.scheduledPromptsTotal === nextTotal &&
			previous.length === next.length &&
			previous.every((item, index) => {
				const other = next[index];
				return other !== undefined && item.id === other.id && item.text === other.text && item.dueAt === other.dueAt && item.createdAt === other.createdAt;
			});
		return unchanged ? {} : { scheduledPrompts: next, scheduledPromptsTotal: nextTotal };
	}

	/** Learn the session file once omp creates it (new chats) so reattaching renderers can match it. */
	async refreshSessionFile(): Promise<void> {
		const initial = this.#ctx.state();
		if (initial.sessionFile || !initial.sessionId || initial.phase === "exited") return;
		const file = await findSessionFile(initial.sessionId);
		if (this.#ctx.state() !== initial || !file) return;
		this.#ctx.update({ sessionFile: file });
	}

	/** Adjust focus-poll cadence for window visibility, flushing immediately on show/focus. */
	setVisible(visible: boolean): void {
		if (this.#visible === visible) return;
		this.#visible = visible;
		if (this.#ctx.isEnded() || this.#ctx.isClosing() || !this.#ctx.hasPty() || this.#ctx.state().phase === "exited") return;
		this.armFocusTimer();
		if (visible) void this.pollFocus();
	}

	armFocusTimer(): void {
		clearInterval(this.#focusTimer ?? undefined);
		this.#focusTimer = null;
		if (this.#ctx.isEnded() || this.#ctx.isClosing() || !this.#ctx.hasPty() || this.#ctx.state().phase === "exited") return;
		const intervalMs = this.#visible ? FOCUS_POLL_MS : FOCUS_POLL_HIDDEN_MS;
		this.#focusTimer = setInterval(() => void this.pollFocus(), intervalMs);
		this.#focusTimer.unref();
	}

	stopFocusTimer(): void {
		clearInterval(this.#focusTimer ?? undefined);
		this.#focusTimer = null;
	}

	async pollFocus(): Promise<void> {
		if (!this.#ctx.hasPty() || !this.#ctx.hasTsp() || this.#ctx.state().phase === "exited" || this.#polling) return;
		this.#polling = true;
		try {
			this.#ctx.onAppearanceTick();
			const state = this.#ctx.state();
			const generation = state.generation;
			const location = this.#ctx.getNativeBridge()?.snapshot.location;
			if (location) {
				// omp allocates a path before its first durable write. Empty launches must not become
				// restorable tabs merely because the extension knows that future filename. Cache only
				// positive exists checks per exact path so unwritten paths always re-stat until written.
				if (location.sessionId !== state.sessionId) this.#verifiedSessionFile = null;
				let sessionFile: string | null = null;
				if (location.sessionFile) {
					if (this.#verifiedSessionFile === location.sessionFile) {
						sessionFile = location.sessionFile;
					} else {
						this.#verifiedSessionFile = null;
						const fileExists = await stat(location.sessionFile).then(info => info.isFile(), () => false);
						if (this.#ctx.isEnded() || this.#ctx.state().generation !== generation) return;
						if (fileExists) {
							this.#verifiedSessionFile = location.sessionFile;
							sessionFile = location.sessionFile;
						}
					}
				} else {
					this.#verifiedSessionFile = null;
				}
				if (this.#ctx.isEnded() || this.#ctx.state().generation !== generation) return;
				const latestLocation = this.#ctx.getNativeBridge()?.snapshot.location;
				const locationUnchanged =
					latestLocation?.cwd === location.cwd &&
					latestLocation.sessionFile === location.sessionFile &&
					latestLocation.sessionId === location.sessionId;
				if (locationUnchanged) {
					const currentState = this.#ctx.state();
					const sessionChanged = location.sessionId !== currentState.sessionId;
					if (location.cwd !== currentState.cwd || sessionFile !== currentState.sessionFile || sessionChanged) {
						const patch: Partial<HostState> = { cwd: location.cwd, sessionFile, sessionId: location.sessionId };
						if (sessionChanged) {
							const pending = this.#latestScheduledSnapshot;
							if (pending && pending.generation === currentState.generation && pending.sessionId === location.sessionId) {
								Object.assign(patch, this.#scheduledPromptsPatch(pending.prompts, pending.total));
							} else {
								patch.scheduledPrompts = undefined;
								patch.scheduledPromptsTotal = undefined;
							}
						}
						this.#ctx.update(patch);
					}
				}
			}
			const afterState = this.#ctx.state();
			const historyFile = this.#ctx.getNativeBridge()?.snapshot.historyDbPath;
			if (afterState.sessionId && historyFile) {
				const generation = afterState.generation;
				const sessionId = afterState.sessionId;
				const identity = `${historyFile}\0${sessionId}`;
				const startup = (afterState.notices ?? []).filter(notice => notice.kind === "startup");
				if (this.#recapIdentity !== identity) {
					this.#recapIdentity = identity;
					this.#ctx.update({ notices: startup });
				}
				const recaps = await readSessionRecapsAsync(historyFile, sessionId);
				if (
					this.#ctx.isEnded() ||
					this.#ctx.state().generation !== generation ||
					this.#ctx.state().sessionId !== sessionId ||
					this.#recapIdentity !== identity
				) {
					return;
				}
				// A locked or temporarily unreadable store leaves the last successful journal visible.
				if (recaps !== null) {
					const latestStartup = (this.#ctx.state().notices ?? []).filter(notice => notice.kind === "startup");
					const notices = [...latestStartup, ...recaps];
					if (!noticesEqual(this.#ctx.state().notices, notices)) this.#ctx.update({ notices });
				}
			}
		} catch (error) {
			if (!this.#ctx.isEnded()) {
				this.#ctx.update({ error: error instanceof Error ? error.message : String(error) });
			}
		} finally {
			this.#polling = false;
		}
	}

	clearOnExit(): void {
		this.#latestScheduledSnapshot = null;
		this.#tspRoomRecovery = null;
		this.#linkRetryAbort?.abort();
		this.#roomId = null;
	}

	cleanup(): void {
		this.#latestScheduledSnapshot = null;
		this.#linkRetryAbort?.abort();
		this.stopFocusTimer();
		this.#verifiedSessionFile = null;
	}
}
