import { useMemo } from "react";
import type { TspHostSnapshot } from "@shared/tsp-host";
import { useVisualSelection, useVisualSnapshot } from "../visualSnapshot";
import { tspHost, type TspHostSource } from "./hosts";

const none: TspHostSource = { hostId: "", getSnapshot: () => null, failed: () => false, subscribe: () => () => {} };

/** The host's shared omp screen documents; every component reading one host shares one copy. */
export function useTsp(hostId: string | null) {
	const store = useMemo(() => hostId ? tspHost(hostId) : none, [hostId]);
	const snapshot = useVisualSnapshot(store.subscribe, store.getSnapshot);
	const failed = useVisualSnapshot(store.subscribe, store.failed);
	return { snapshot, failed, store };
}

/** Subscribe to a derived slice of a host's TSP documents; re-renders only when the slice changes. */
export function useTspSelection<S>(
	hostId: string | null,
	select: (snapshot: TspHostSnapshot | null) => S,
	equal: (previous: S, next: S) => boolean = Object.is,
): S {
	const store = useMemo(() => hostId ? tspHost(hostId) : none, [hostId]);
	return useVisualSelection(store.subscribe, store.getSnapshot, select, equal);
}
