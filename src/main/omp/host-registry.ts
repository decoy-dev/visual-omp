/**
 * Process-wide SessionHost registry, visibility control, state/resync subscriptions, and exited-host eviction.
 */
import type { HostStartOptions, HostState, HostStopMode } from "@shared/ipc";
import { assertWorktreeNotRemoving, hasActiveWorktreeRemovals, resolveWorktreeKeys } from "../git/worktree-guard";
import { setOmpPidSource } from "../services/app-metrics";
import type { SessionHost } from "./host";
import { onSessionsChanged } from "./sessions";

const EXITED_HOST_EVICT_MS = 60_000;
const hosts = new Map<string, SessionHost>();
setOmpPidSource(() =>
	[...hosts.values()].flatMap(host =>
		host.state.phase !== "exited" && typeof host.state.pid === "number" && host.state.pid > 0 ? [host.state.pid] : [],
	),
);
const exitedHostTimers = new Map<string, ReturnType<typeof setTimeout>>();
const hostStateListeners = new Set<(state: HostState) => void>();
const resyncListeners = new Set<(hostId: string) => void>();
let hostsVisible = true;

function evictHost(hostId: string): void {
	const timer = exitedHostTimers.get(hostId);
	if (timer) {
		clearTimeout(timer);
		exitedHostTimers.delete(hostId);
	}
	hosts.delete(hostId);
}

function scheduleExitedHostEviction(hostId: string): void {
	const existing = exitedHostTimers.get(hostId);
	if (existing) clearTimeout(existing);
	const timer = setTimeout(() => {
		exitedHostTimers.delete(hostId);
		if (hosts.get(hostId)?.state.phase === "exited") {
			hosts.delete(hostId);
		}
	}, EXITED_HOST_EVICT_MS);
	timer.unref?.();
	exitedHostTimers.set(hostId, timer);
}

export function isHostsVisible(): boolean {
	return hostsVisible;
}

export function notifyHostState(state: HostState): void {
	for (const listener of hostStateListeners) listener(state);
}

export function notifyCollabResync(hostId: string): void {
	for (const listener of resyncListeners) listener(hostId);
}

export function onHostExited(host: SessionHost): void {
	if (hosts.get(host.id) === host) scheduleExitedHostEviction(host.id);
}

export async function startRegisteredHost(
	options: HostStartOptions,
	createHost: (options: HostStartOptions) => SessionHost,
): Promise<HostState> {
	if (hasActiveWorktreeRemovals()) {
		const cwdKeys = await resolveWorktreeKeys(options.cwd);
		assertWorktreeNotRemoving(cwdKeys);
	}
	if (options.resumeFile) {
		for (const [id, existing] of hosts) {
			if (existing.state.phase === "exited" && existing.state.sessionFile === options.resumeFile) {
				evictHost(id);
			}
		}
	}
	const host = createHost(options);
	hosts.set(host.id, host);
	try {
		await host.start();
	} catch (error) {
		evictHost(host.id);
		throw error;
	}
	if (host.state.phase === "exited") {
		evictHost(host.id);
	}
	return host.state;
}

/** Adjust focus polling across all running hosts when the app window hides or becomes visible. */
export function setHostsVisible(visible: boolean): void {
	if (hostsVisible === visible) return;
	hostsVisible = visible;
	for (const host of hosts.values()) host.setVisible(visible);
}

/** Hears each chat whose window connection was dropped for falling behind and has to resync. */
export function onCollabResync(listener: (hostId: string) => void): () => void {
	resyncListeners.add(listener);
	return () => resyncListeners.delete(listener);
}

/** The bytes waiting to reach the window, per running chat with any waiting. */
export function hostBacklogs(): Map<string, number> {
	const backlogs = new Map<string, number>();
	for (const host of hosts.values()) {
		const bytes = host.guestBacklogBytes();
		if (bytes > 0) backlogs.set(host.id, bytes);
	}
	return backlogs;
}

/** Main-process lifecycle observers, including live sharing across room rotations. */
export function onHostState(listener: (state: HostState) => void): () => void {
	hostStateListeners.add(listener);
	return () => hostStateListeners.delete(listener);
}

// A new chat's session file appears after omp writes its first entry; keep host state current.
// Directory rename/delete events also invalidate the positive-only stat(sessionFile) cache.
onSessionsChanged(info => {
	for (const host of hosts.values()) {
		if (info?.hasRename) host.invalidateVerifiedSessionFile();
		void host.refreshSessionFile();
	}
});

export function getHost(hostId: string): SessionHost {
	const host = hosts.get(hostId);
	if (!host) throw new Error(`no omp session ${hostId}`);
	return host;
}

export function listHosts(): HostState[] {
	return [...hosts.values()].map(host => host.state);
}

export async function stopHost(hostId: string, mode?: HostStopMode): Promise<void> {
	const timer = exitedHostTimers.get(hostId);
	if (timer) {
		clearTimeout(timer);
		exitedHostTimers.delete(hostId);
	}
	const host = hosts.get(hostId);
	if (!host) return;
	await host.stop(mode);
	evictHost(hostId);
}

export async function stopAllHosts(): Promise<void> {
	await Promise.all([...hosts.keys()].map(hostId => stopHost(hostId)));
}
