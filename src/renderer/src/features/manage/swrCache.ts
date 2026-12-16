import { type DependencyList, type Dispatch, type SetStateAction, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ipcErrorMessage, type Resource } from "./shared";

export type OmpSyncStatus = "idle" | "syncing" | "synced" | "error";

interface CacheEntry {
	data: unknown;
	hasData: boolean;
	error: string | null;
	pending: Promise<unknown> | null;
}

interface SyncState {
	inFlight: number;
	status: OmpSyncStatus;
	listeners: Set<() => void>;
}

interface CacheSpace {
	entries: Map<string, CacheEntry>;
	listeners: Map<string, Set<() => void>>;
	sync: SyncState;
}

const FALLBACK_SCOPE = {};
const spaces = new WeakMap<object, CacheSpace>();

function currentScope(): object {
	if (typeof window !== "undefined" && typeof window.vomp === "object" && window.vomp !== null) {
		return window.vomp;
	}
	return FALLBACK_SCOPE;
}

function getSpace(): CacheSpace {
	const scope = currentScope();
	let space = spaces.get(scope);
	if (!space) {
		space = {
			entries: new Map(),
			listeners: new Map(),
			sync: { inFlight: 0, status: "idle", listeners: new Set() },
		};
		spaces.set(scope, space);
	}
	return space;
}

function emitKey(space: CacheSpace, cacheKey: string): void {
	const set = space.listeners.get(cacheKey);
	if (!set) return;
	for (const listener of [...set]) listener();
}

function emitSync(space: CacheSpace): void {
	for (const listener of [...space.sync.listeners]) listener();
}

export function beginOmpSync(): void {
	const space = getSpace();
	space.sync.inFlight += 1;
	if (space.sync.status !== "syncing") {
		space.sync.status = "syncing";
		emitSync(space);
	}
}

export function endOmpSync(ok: boolean): void {
	const space = getSpace();
	space.sync.inFlight = Math.max(0, space.sync.inFlight - 1);
	if (space.sync.inFlight === 0) {
		const next: OmpSyncStatus = ok ? "synced" : "error";
		if (space.sync.status !== next) {
			space.sync.status = next;
			emitSync(space);
		}
	}
}

export function useOmpSyncStatus(): OmpSyncStatus {
	return useSyncExternalStore(
		listener => {
			const space = getSpace();
			space.sync.listeners.add(listener);
			return () => {
				space.sync.listeners.delete(listener);
			};
		},
		() => getSpace().sync.status,
	);
}

/** Prefetch a cache entry silently before its Settings section mounts. */
export async function prefetchCachedResource<T>(cacheKey: string, load: () => Promise<T>): Promise<T | null> {
	const space = getSpace();
	const existing = space.entries.get(cacheKey);
	if (existing?.hasData) return existing.data as T;
	if (existing?.pending) {
		try {
			return (await existing.pending) as T;
		} catch {
			return null;
		}
	}
	const entry: CacheEntry = existing ?? { data: null, hasData: false, error: null, pending: null };
	space.entries.set(cacheKey, entry);
	const request = load()
		.then(data => {
			entry.data = data;
			entry.hasData = true;
			entry.error = null;
			emitKey(space, cacheKey);
			return data;
		})
		.catch(() => null)
		.finally(() => {
			if (entry.pending === request) entry.pending = null;
		});
	entry.pending = request;
	return request;
}

/** Clear matching cache entries (or the whole cache scope when `prefix` is omitted). */
export function invalidateSwrCache(prefix?: string): void {
	const space = getSpace();
	if (!prefix) {
		space.entries.clear();
		return;
	}
	for (const key of [...space.entries.keys()]) {
		if (key.startsWith(prefix)) space.entries.delete(key);
	}
}

/** Reset the current cache scope (entries and sync state), primarily for tests. */
export function clearSwrCache(): void {
	const space = getSpace();
	space.entries.clear();
	space.sync.inFlight = 0;
	if (space.sync.status !== "idle") {
		space.sync.status = "idle";
		emitSync(space);
	}
}

function initialSnapshot<T>(cacheKey: string): { key: string; data: T | null; error: string | null; loading: boolean } {
	const entry = getSpace().entries.get(cacheKey);
	if (entry?.hasData) {
		return { key: cacheKey, data: entry.data as T, error: null, loading: false };
	}
	return { key: cacheKey, data: null, error: null, loading: true };
}

/**
 * Stale-while-revalidate resource loader:
 * - Warm hits return cached data on frame 0 (`loading: false`) and silently revalidate in the background.
 * - Cold hits wait on any matching in-flight prefetch or invoke `load()` directly.
 * - Explicit `reload()` exposes `loading: true` and surfaces errors cleanly.
 */
export function useCachedResource<T>(cacheKey: string, load: () => Promise<T>, deps: DependencyList): Resource<T> {
	const [state, setState] = useState(() => initialSnapshot<T>(cacheKey));
	if (state.key !== cacheKey) {
		setState(initialSnapshot<T>(cacheKey));
	}

	const loadRef = useRef(load);
	loadRef.current = load;
	const keyRef = useRef(cacheKey);
	keyRef.current = cacheKey;
	const seq = useRef(0);

	const run = useCallback(
		async (silent: boolean) => {
			const space = getSpace();
			const targetKey = cacheKey;
			const mine = ++seq.current;
			if (!silent) {
				setState(prev => ({
					key: targetKey,
					data: prev.key === targetKey ? prev.data : space.entries.get(targetKey)?.hasData ? (space.entries.get(targetKey)!.data as T) : null,
					error: prev.key === targetKey ? prev.error : null,
					loading: true,
				}));
			}
			try {
				const existing = space.entries.get(targetKey);
				const next = !silent && !existing?.hasData && existing?.pending
					? ((await existing.pending) as T | null) ?? (await loadRef.current())
					: await loadRef.current();
				if (mine !== seq.current || keyRef.current !== targetKey) return;
				const current = space.entries.get(targetKey);
				if (current) {
					current.data = next;
					current.hasData = true;
					current.error = null;
				} else {
					space.entries.set(targetKey, { data: next, hasData: true, error: null, pending: null });
				}
				emitKey(space, targetKey);
				setState({ key: targetKey, data: next, error: null, loading: false });
			} catch (err) {
				if (mine !== seq.current || keyRef.current !== targetKey) return;
				const message = ipcErrorMessage(err);
				setState(prev => ({
					key: targetKey,
					data: prev.key === targetKey ? prev.data : space.entries.get(targetKey)?.hasData ? (space.entries.get(targetKey)!.data as T) : null,
					error: message,
					loading: false,
				}));
			}
		},
		// biome-ignore lint/correctness/useExhaustiveDependencies: caller supplies explicit dependency list alongside cacheKey.
		[cacheKey, ...deps],
	);

	const reload = useCallback(() => run(false), [run]);

	useEffect(() => {
		const space = getSpace();
		const warm = Boolean(space.entries.get(cacheKey)?.hasData);
		let set = space.listeners.get(cacheKey);
		if (!set) {
			set = new Set();
			space.listeners.set(cacheKey, set);
		}
		const onCacheUpdate = () => {
			if (keyRef.current !== cacheKey) return;
			const latest = getSpace().entries.get(cacheKey);
			if (!latest) return;
			setState(prev =>
				prev.key === cacheKey && Object.is(prev.data, latest.data) && prev.error === latest.error
					? prev
					: {
							key: cacheKey,
							data: latest.hasData ? (latest.data as T) : null,
							error: latest.error,
							loading: false,
						},
			);
		};
		set.add(onCacheUpdate);
		void run(warm);
		return () => {
			set?.delete(onCacheUpdate);
			if (set?.size === 0) space.listeners.delete(cacheKey);
		};
	}, [cacheKey, run]);

	const stateRef = useRef(state);
	stateRef.current = state;

	const setData: Dispatch<SetStateAction<T | null>> = useCallback(
		updater => {
			const space = getSpace();
			const targetKey = keyRef.current;
			seq.current += 1;
			const entry = space.entries.get(targetKey);
			const base = entry?.hasData ? (entry.data as T) : stateRef.current.key === targetKey ? stateRef.current.data : null;
			const next = typeof updater === "function" ? (updater as (current: T | null) => T | null)(base) : updater;
			if (entry) {
				entry.data = next;
				entry.hasData = next !== null;
				entry.error = null;
			} else {
				space.entries.set(targetKey, { data: next, hasData: next !== null, error: null, pending: null });
			}
			setState({ key: targetKey, data: next, error: null, loading: false });
			emitKey(space, targetKey);
		},
		[],
	);

	return { data: state.data, error: state.error, loading: state.loading, reload, setData };
}
