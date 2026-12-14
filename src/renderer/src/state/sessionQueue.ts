import type { HostState } from "@shared/ipc";
import { expandedPromptTextMatches } from "@shared/prompt-input";
import type { Attachment } from "../chat/composer/drafts";
import { i18n } from "../i18n";
import type { QueuedMessage, SendingNowEntry } from "./sessionTypes";

export type { QueuedMessage, SendingNowEntry };

let nextQueueId = 0;

export function createQueueItemId(): string {
	return `q${nextQueueId++}`;
}

export function createQueuedMessage(
	text: string,
	images: readonly Attachment[],
	options?: { explicitRetry?: true; error?: string },
): QueuedMessage {
	return {
		id: createQueueItemId(),
		text,
		images: [...images],
		...(options?.explicitRetry ? { explicitRetry: true as const } : {}),
		...(options?.error ? { error: options.error } : {}),
	};
}

export function insertQueuedMessage(queue: readonly QueuedMessage[], item: QueuedMessage, index: number): QueuedMessage[] {
	if (queue.some(entry => entry.id === item.id)) return [...queue];
	const next = [...queue];
	next.splice(Math.max(0, Math.min(index, next.length)), 0, item);
	return next;
}

export function editQueuedMessageText(queue: readonly QueuedMessage[], id: string, text: string): QueuedMessage[] {
	return queue.map(entry => (entry.id === id ? { ...entry, text } : entry));
}

export function removeQueuedMessageById(queue: readonly QueuedMessage[], id: string): { queue: QueuedMessage[]; removedFailure: boolean } {
	const removedFailure = queue.find(entry => entry.id === id)?.error !== undefined;
	return { queue: queue.filter(entry => entry.id !== id), removedFailure };
}

export function moveQueuedMessageById(queue: readonly QueuedMessage[], id: string, toIndex: number): QueuedMessage[] {
	const next = [...queue];
	const from = next.findIndex(entry => entry.id === id);
	if (from < 0) return next;
	const [item] = next.splice(from, 1);
	if (item) next.splice(Math.max(0, Math.min(next.length, toIndex)), 0, item);
	return next;
}

/** Compare two `sendingNow` snapshots by id, text and attachment count so unchanged ticks keep referential stability. */
export function sameQueuedMessages(a: readonly QueuedMessage[], b: readonly QueuedMessage[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i]!.id !== b[i]!.id || a[i]!.text !== b[i]!.text || a[i]!.images.length !== b[i]!.images.length) return false;
	}
	return true;
}

/** Normalize queued text the same way omp's QueuedMessagesBand does (3-space tabs, ` ↵ ` line joins). */
export function normalizeTspQueuedText(value: string): string {
	return value.replaceAll("\t", "   ").replace(/\s*\r?\n\s*/g, " ↵ ").trim();
}

/** Whether a TSP `omp.queue.item` text matches an app-initiated Send-now entry (including multi-line and image-only prompts). */
export function tspQueuedMatches(queuedText: string, item: QueuedMessage): boolean {
	const rawQueued = queuedText.trim();
	const rawTarget = item.text.trim();
	const normalized = normalizeTspQueuedText(queuedText);
	const target = normalizeTspQueuedText(item.text);
	if (normalized === target || rawQueued === rawTarget) return true;
	if (item.images.length <= 0) return false;
	if (!target && /^\[Image\b/.test(normalized)) return true;
	if (expandedPromptTextMatches(normalized, target, item.images.length) || expandedPromptTextMatches(rawQueued, rawTarget, item.images.length)) {
		return true;
	}
	let stripped = normalized;
	let matched = 0;
	for (let index = 1; index <= item.images.length; index++) {
		const prefix = new RegExp(`^(?:\\[Image #${index}(?:, [^\\]]+)?\\]|(?:[^\\s#]{1,8}\\s*)?#${index}(?=\\s|$))\\s*`).exec(stripped);
		if (!prefix) break;
		matched++;
		stripped = stripped.slice(prefix[0].length).trimStart();
	}
	return matched === item.images.length && stripped === target;
}

export interface QueueHostState {
	mode: string;
	working: boolean;
	strandedImages: boolean;
	continuing: boolean;
	hasUiRequest: boolean;
	host: HostState | null;
	queue: readonly QueuedMessage[];
	sendingNow: readonly QueuedMessage[];
	isAwaitingAck: boolean;
}

export interface SessionQueueHost<TAck = unknown> {
	isDisposed(): boolean;
	getRoom(): number;
	getState(): QueueHostState;
	setQueue(queue: readonly QueuedMessage[]): void;
	setSendingNow(sendingNow: readonly QueuedMessage[]): void;
	hasSubmission(submissionId: string): boolean;
	isAcknowledged(ack: TAck): boolean;
	asShortcut(item: QueuedMessage): QueuedMessage;
	hasSlashDelivery(): boolean;
	runSlashDelivery(line: string, report: boolean): Promise<void>;
	deliverMessage(item: QueuedMessage): Promise<void>;
	onDrainFailure(item: QueuedMessage, error: unknown): string | undefined;
}

export class SessionQueueManager<TAck = unknown> {
	readonly #host: SessionQueueHost<TAck>;
	/** Queued slash commands handed to `slashDelivery` and not yet done. */
	slashDeliveries = 0;
	/** Reasons the queue must not drain yet (omp shows a screen of its own, a typed command runs); see `holdQueue`. */
	queueHolds = 0;
	/** Messages and commands being written into omp's editor right now. */
	writing = 0;
	/** The latest write into omp's editor; the next one starts after it, so two messages never interleave. */
	#lastWrite: Promise<void> = Promise.resolve();
	/** Messages sent via "Send now" (steer / sendNow) still waiting for omp to record them in the transcript. */
	#sendingNow = new Map<string, SendingNowEntry<TAck>>();
	/** False while omp's dock queue has no known owner: a helper is focused, or a selector replaced the main editor. */
	#tspQueueOwnerKnown = true;
	/**
	 * True for the first frame after an unknown owner. omp can draw the dock before it puts the main chat's queue back,
	 * so that frame keeps Send now entries it does not show; one still missing from the next frame is gone.
	 */
	tspQueueSettling = false;

	constructor(host: SessionQueueHost<TAck>) {
		this.#host = host;
	}

	/**
	 * Run one write into omp's editor after the writes before it have finished, so two messages never
	 * interleave (one's images pasted into the other). Sends queue and the queue stays put meanwhile.
	 */
	async serializeWrite<T>(work: () => Promise<T>): Promise<T> {
		this.writing++;
		const previous = this.#lastWrite;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#lastWrite = promise;
		try {
			await previous;
			return await work();
		} finally {
			this.writing--;
			resolve();
		}
	}

	hasSlashDelivery(): boolean {
		return this.#host.hasSlashDelivery();
	}

	/** A queued slash command goes through `slashDelivery`; with images it is a message like any other. */
	isSlash(item: QueuedMessage): boolean {
		return this.#host.hasSlashDelivery() && item.images.length === 0 && item.text.startsWith("/");
	}

	/** Put `item` back at `index` (clamped) after a failed delivery. */
	requeue(item: QueuedMessage, index: number): void {
		if (this.#host.isDisposed()) return;
		const current = this.#host.getState().queue;
		if (current.some(entry => entry.id === item.id)) return;
		this.#host.setQueue(insertQueuedMessage(current, item, index));
	}

	append(item: QueuedMessage): void {
		this.#host.setQueue([...this.#host.getState().queue, item]);
	}

	edit(id: string, text: string): void {
		this.#host.setQueue(editQueuedMessageText(this.#host.getState().queue, id, text));
	}

	remove(id: string): void {
		const { queue, removedFailure } = removeQueuedMessageById(this.#host.getState().queue, id);
		this.#host.setQueue(queue);
		if (removedFailure) this.resume();
	}

	move(id: string, toIndex: number): void {
		this.#host.setQueue(moveQueuedMessageById(this.#host.getState().queue, id, toIndex));
	}

	/** Keep the queue from draining until `until` settles while omp shows an overlay screen. */
	holdQueue(until: Promise<unknown>): void {
		this.queueHolds++;
		void until
			.catch(() => undefined)
			.then(() => {
				this.queueHolds--;
				this.resume();
			});
	}

	/** Hand a queued slash line to `slashDelivery`; requeues at `index` and rejects if skipped. */
	async deliverSlash(item: QueuedMessage, index: number, report: boolean, requeue = true): Promise<void> {
		if (!this.#host.hasSlashDelivery()) return;
		this.slashDeliveries++;
		try {
			await this.#host.runSlashDelivery(item.text, report);
		} catch (error) {
			this.slashDeliveries--;
			if (requeue) this.requeue(item.explicitRetry ? { ...item, error: (error instanceof Error ? error.message : String(error)) || i18n.t("composer:send.failed") } : item, index);
			throw error;
		}
		this.slashDeliveries--;
		this.resume();
	}

	/** The one place the queue moves on its own when omp is ready and no holds or writes block it. */
	resume(): void {
		const view = this.#host.getState();
		if (this.#host.isDisposed() || view.queue.length === 0 || view.queue[0]?.error || view.mode !== "live" || view.working || view.strandedImages || view.hasUiRequest) return;
		if (view.continuing || this.writing > 0 || view.isAwaitingAck || this.slashDeliveries > 0 || this.queueHolds > 0) return;
		if (view.host?.tspComposer?.queued.length || view.host?.tspComposer?.blockedBy || view.host?.tspAvailability?.available === false) return;
		this.#drainOne();
	}

	#drainOne(): void {
		const [first, ...rest] = this.#host.getState().queue;
		if (!first) return;
		this.#host.setQueue(rest);
		const next = this.#host.asShortcut(first);
		if (this.isSlash(next)) {
			this.deliverSlash(next, 0, true).catch(() => undefined);
			return;
		}
		this.#host.deliverMessage(next).catch((error: unknown) => {
			const queueError = this.#host.onDrainFailure(next, error);
			this.requeue({ ...next, ...(queueError ? { error: queueError } : {}) }, 0);
		});
	}

	clearSendingNow(): void {
		this.#sendingNow.clear();
	}

	getSendingNow(id: string): SendingNowEntry<TAck> | undefined {
		return this.#sendingNow.get(id);
	}

	setSendingNow(id: string, entry: SendingNowEntry<TAck>): void {
		this.#sendingNow.set(id, entry);
	}

	removeSendingNow(id: string | undefined): void {
		if (id && this.#sendingNow.delete(id)) this.syncSendingNow();
	}

	reconcileTspQueue(host: HostState): void {
		if (host.tspComposer?.queuedItems === undefined) {
			this.#tspQueueOwnerKnown = false;
			return;
		}
		this.tspQueueSettling = !this.#tspQueueOwnerKnown;
		this.#tspQueueOwnerKnown = true;
		const steer = host.tspComposer.queuedItems.filter(item => item.kind === "steer");
		const used = new Set<number>();
		for (const [id, entry] of this.#sendingNow) {
			const matchIndex = steer.findIndex((queued, index) => !used.has(index) && tspQueuedMatches(queued.text, entry.item));
			if (matchIndex >= 0) {
				used.add(matchIndex);
				entry.seenInTspQueue = true;
			} else if (entry.seenInTspQueue && !this.tspQueueSettling) {
				this.#sendingNow.delete(id);
			}
		}
	}

	sendingNowList(host: HostState | null = this.#host.getState().host): readonly QueuedMessage[] {
		if (host?.tspComposer?.queuedItems !== undefined) {
			const steer = host.tspComposer.queuedItems.filter(item => item.kind === "steer");
			const remaining = new Map(this.#sendingNow);
			const list: QueuedMessage[] = [];
			for (const [index, queued] of steer.entries()) {
				let matched: [string, SendingNowEntry<TAck>] | undefined;
				for (const pair of remaining) {
					if (tspQueuedMatches(queued.text, pair[1].item)) { matched = pair; break; }
				}
				if (matched) {
					remaining.delete(matched[0]);
					list.push(matched[1].item);
				} else {
					list.push({ id: `tsp-steer:${index}:${queued.text}`, text: queued.text, images: [] });
				}
			}
			for (const entry of remaining.values()) {
				if (!entry.seenInTspQueue || this.tspQueueSettling) list.push(entry.item);
			}
			return list;
		}
		return [...this.#sendingNow.values()].map(entry => entry.item);
	}

	syncSendingNow(): void {
		if (this.#host.isDisposed()) return;
		const next = this.sendingNowList();
		if (!sameQueuedMessages(this.#host.getState().sendingNow, next)) this.#host.setSendingNow(next);
	}

	reconcileSendingNow(): void {
		const room = this.#host.getRoom();
		let changed = false;
		for (const [id, entry] of this.#sendingNow) {
			if (entry.room !== room) {
				this.#sendingNow.delete(id);
				changed = true;
			} else if (entry.submissionId && !this.#host.hasSubmission(entry.submissionId)) {
				this.#sendingNow.delete(id);
				changed = true;
			} else if (!entry.submissionId && entry.ack && this.#host.isAcknowledged(entry.ack)) {
				this.#sendingNow.delete(id);
				changed = true;
			}
		}
		if (changed) this.syncSendingNow();
	}

	/** Drop submitted Send-now entries once omp is idle and no longer holds them in its steering queue. */
	clearSettledSendingNow(): void {
		if (this.#sendingNow.size === 0) return;
		const steer = this.#host.getState().host?.tspComposer?.queuedItems?.filter(item => item.kind === "steer") ?? [];
		const used = new Set<number>();
		let changed = false;
		for (const [id, entry] of this.#sendingNow) {
			if (entry.ack === undefined) continue;
			const matchIndex = steer.findIndex((queued, index) => !used.has(index) && tspQueuedMatches(queued.text, entry.item));
			if (matchIndex >= 0) {
				used.add(matchIndex);
				continue;
			}
			this.#sendingNow.delete(id);
			changed = true;
		}
		if (changed) this.syncSendingNow();
	}
}
