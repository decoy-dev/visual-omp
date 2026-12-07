import type { SessionEntry, TranscriptFileIdentity } from "@oh-my-pi/pi-wire";
import type { GuestClient, TranscriptFetchOptions, TranscriptResult } from "../../collab/lib/client";
import { parseSessionHistory } from "../../state/history";
import { backgroundJobs, type BackgroundJob } from "./derive";

type TranscriptClient = Pick<GuestClient, "fetchTranscript">;

// omp queues each transcript reply (up to 4 MiB) for the guest and ends the room once its send backlog passes
// 16 MiB or 256 frames. Reading every helper at once overflowed it in chats with many helpers, so the app keeps
// one transcript request in flight per connection.
const tails = new WeakMap<TranscriptClient, Promise<unknown>>();

/** `fetchTranscript` through the connection's single-request queue; a reader cancelled while waiting sends nothing. */
export function fetchHelperTranscript(
	client: TranscriptClient,
	id: string,
	offset: number,
	cancelled: () => boolean = () => false,
	options?: TranscriptFetchOptions,
): Promise<TranscriptResult | null> {
	const run = (tails.get(client) ?? Promise.resolve()).then(() =>
		cancelled() ? null : options ? client.fetchTranscript(id, offset, options) : client.fetchTranscript(id, offset),
	);
	tails.set(client, run.catch(() => undefined));
	return run;
}

export interface HelperJobsSnapshot {
	jobs: readonly BackgroundJob[];
	/** A terminal transcript error. Transient null responses retain the previous snapshot and retry. */
	error: string | null;
}

/**
 * Read one helper incrementally until stopped or omp reports a terminal transcript error. A finished helper's
 * transcript no longer grows, so with `follow` false it is read to the end once and not polled again.
 */
export function watchHelperJobs(
	client: TranscriptClient,
	id: string,
	cwd: string,
	follow: boolean,
	onUpdate: (snapshot: HelperJobsSnapshot) => void,
): () => void {
	let cancelled = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let offset = 0;
	let text = "";
	let file: TranscriptFileIdentity | undefined;
	let atRecordStart = false;
	let pendingResetClear = false;
	let jobs: readonly BackgroundJob[] = [];
	const refresh = async () => {
		let complete = false;
		try {
			let changed = false;
			let restarted = false;
			let error: string | null = null;
			for (;;) {
				const options: TranscriptFetchOptions | undefined =
					offset > 0 && (atRecordStart || file)
						? { ...(atRecordStart ? { atRecordStart: true } : {}), ...(file ? { file } : {}) }
						: undefined;
				const result = await fetchHelperTranscript(client, id, offset, () => cancelled, options);
				if (cancelled) return;
				if (!result) break;
				if (result.kind === "error") {
					error = result.message;
					break;
				}
				if (offset > 0 && result.newSize < offset) {
					if (text.length > 0 || jobs.length > 0) pendingResetClear = true;
					offset = 0;
					text = "";
					file = undefined;
					atRecordStart = false;
					changed = false;
					if (restarted) break;
					restarted = true;
					continue;
				}
				if (result.newSize < offset) break;
				if (offset === 0) file = result.newSize > 0 ? result.file : undefined;
				else if (result.file) file = result.file;
				text += result.text;
				if (result.text.length > 0) {
					atRecordStart = result.text.endsWith("\n");
					changed = true;
				} else if (pendingResetClear && offset === 0 && result.newSize === 0) {
					changed = true;
				}
				if (result.newSize <= offset || !result.text) {
					complete = true;
					break;
				}
				offset = result.newSize;
			}
			if (changed) {
				const history = parseSessionHistory(text);
				jobs = backgroundJobs(history.all as unknown as readonly SessionEntry[], true, undefined, undefined, history.header?.cwd ?? cwd);
				pendingResetClear = false;
			}
			if (changed || error !== null) onUpdate({ jobs, error });
			if (error !== null) return;
		} catch {
			// Transport failures remain retryable while this reader is active.
		}
		if (!cancelled && (follow || !complete)) timer = setTimeout(() => void refresh(), 2000);
	};
	void refresh();
	return () => {
		cancelled = true;
		clearTimeout(timer);
	};
}
