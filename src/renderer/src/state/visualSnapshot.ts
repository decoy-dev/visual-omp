import { useMemo, useSyncExternalStore } from "react";

type Subscribe = (listener: () => void) => () => void;

const visibilityListeners = new Set<() => void>();
let visibilityAttached = false;

function handleVisibilityChange(): void {
	for (const listener of [...visibilityListeners]) listener();
}

/** Share a single `document` `visibilitychange` subscription across active renderer hooks and stores. */
export function subscribeVisibility(listener: () => void): () => void {
	visibilityListeners.add(listener);
	if (!visibilityAttached && typeof document !== "undefined") {
		document.addEventListener("visibilitychange", handleVisibilityChange);
		visibilityAttached = true;
	}
	return () => {
		visibilityListeners.delete(listener);
		if (visibilityListeners.size === 0 && visibilityAttached && typeof document !== "undefined") {
			document.removeEventListener("visibilitychange", handleVisibilityChange);
			visibilityAttached = false;
		}
	};
}

/** Pause only React's view of a store. Semantic subscribers and the source remain live. */
export function useVisualSnapshot<T>(subscribe: Subscribe, getSnapshot: () => T): T {
	const visual = useMemo(() => {
		let snapshot = getSnapshot();
		return {
			getSnapshot: () => {
				// Retain identity while hidden, including renders caused by an unrelated parent.
				if (typeof document === "undefined" || document.visibilityState !== "hidden") snapshot = getSnapshot();
				return snapshot;
			},
			subscribe: (listener: () => void) => {
				const notify = () => { if (typeof document === "undefined" || document.visibilityState !== "hidden") listener(); };
				const off = subscribe(notify);
				const offVisibility = subscribeVisibility(notify);
				return () => {
					off();
					offVisibility();
				};
			},
		};
	}, [subscribe, getSnapshot]);
	return useSyncExternalStore(visual.subscribe, visual.getSnapshot, getSnapshot);
}

/** Subscribe to a stable visual projection, without changing semantic store notifications. */
export function useVisualSelection<T, S>(subscribe: Subscribe, getSnapshot: () => T, select: (snapshot: T) => S, equal: (previous: S, next: S) => boolean = Object.is): S {
	const getSelection = useMemo(() => {
		let initialized = false;
		let source: T;
		let selection: S;
		return () => {
			const next = getSnapshot();
			if (initialized && Object.is(source, next)) return selection;
			const selected = select(next);
			source = next;
			if (!initialized || !equal(selection, selected)) selection = selected;
			initialized = true;
			return selection;
		};
	}, [getSnapshot, select, equal]);
	return useVisualSnapshot(subscribe, getSelection);
}
