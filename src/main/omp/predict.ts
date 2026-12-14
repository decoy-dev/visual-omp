/** Local word completion shares at most one no-session omp process per project folder, bounded by LRU and idle TTL. */
import { z } from "zod";
import { PersistentRpc } from "./rpc";

export const MAX_ACTIVE_WORKERS = 4;
export const IDLE_TTL_MS = 5 * 60 * 1000;

type WorkerEntry = {
	rpc: PersistentRpc;
	timer: ReturnType<typeof setTimeout> | null;
	inFlight: number;
};

const suffixSchema = z.object({ suffix: z.string().nullable() });
const services = new Map<string, WorkerEntry>();
const owners = new Map<string, Set<string>>();

function clearIdleTimer(entry: WorkerEntry): void {
	if (entry.timer === null) return;
	clearTimeout(entry.timer);
	entry.timer = null;
}

function evictEntry(folder: string, entry: WorkerEntry, force = false): void {
	clearIdleTimer(entry);
	if (services.get(folder) === entry) services.delete(folder);
	entry.rpc.close(force);
}

function armIdleTimer(folder: string, entry: WorkerEntry): void {
	clearIdleTimer(entry);
	const timer = setTimeout(() => {
		entry.timer = null;
		if (services.get(folder) !== entry || entry.inFlight > 0) return;
		evictEntry(folder, entry, false);
	}, IDLE_TTL_MS);
	timer.unref?.();
	entry.timer = timer;
}

function touchEntry(folder: string, entry: WorkerEntry): void {
	services.delete(folder);
	services.set(folder, entry);
}

function evictLeastRecentlyUsed(): void {
	let candidate: [string, WorkerEntry] | undefined;
	for (const entry of services.entries()) {
		if (entry[1].inFlight === 0) {
			candidate = entry;
			break;
		}
	}
	candidate ??= services.entries().next().value;
	if (candidate) evictEntry(candidate[0], candidate[1], false);
}

function acquireService(folder: string): WorkerEntry {
	const existing = services.get(folder);
	if (existing) {
		touchEntry(folder, existing);
		return existing;
	}
	while (services.size >= MAX_ACTIVE_WORKERS) {
		evictLeastRecentlyUsed();
	}
	const created: WorkerEntry = { rpc: new PersistentRpc(folder, []), timer: null, inFlight: 0 };
	services.set(folder, created);
	return created;
}

export function retainPredictionFolder(folder: string, owner: string): void {
	const active = owners.get(folder) ?? new Set<string>();
	active.add(owner);
	owners.set(folder, active);
}

export function releasePredictionFolder(folder: string, owner: string): void {
	const active = owners.get(folder);
	if (!active) return;
	active.delete(owner);
	if (active.size > 0) return;
	owners.delete(folder);
	const entry = services.get(folder);
	if (entry) evictEntry(folder, entry, false);
}

/** No provider usage: omp's auto engine is a local n-gram trained on prompt history. */
export async function predictWord(folder: string, text: string, cursor: number): Promise<string | null> {
	if (!owners.has(folder)) return null;
	const entry = acquireService(folder);
	clearIdleTimer(entry);
	entry.inFlight++;
	try {
		return suffixSchema.parse(await entry.rpc.request("predict_word", { text, cursor })).suffix;
	} finally {
		entry.inFlight--;
		if (services.get(folder) === entry && entry.inFlight === 0) armIdleTimer(folder, entry);
	}
}

export async function predictFeedback(folder: string, text: string, cursor: number, suggestion: string, accepted: boolean): Promise<void> {
	const entry = services.get(folder);
	if (!entry) return;
	touchEntry(folder, entry);
	clearIdleTimer(entry);
	entry.inFlight++;
	try {
		await entry.rpc.request("predict_word_feedback", { text, cursor, suggestion, accepted }, 10_000);
	} finally {
		entry.inFlight--;
		if (services.get(folder) === entry && entry.inFlight === 0) armIdleTimer(folder, entry);
	}
}

/** A config edit must reach the next request, including spelling.autocomplete: off. */
export function closePredictions(force = false): void {
	for (const [folder, entry] of [...services.entries()]) evictEntry(folder, entry, force);
	services.clear();
	if (force) owners.clear();
}
