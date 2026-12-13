import type { BtwState, BtwTopic, BtwTopicRef } from "../../../shared/contracts/btw";
import type { TspHostSnapshot } from "../../../shared/tsp-host";
import { btwOverlayTopics, btwTopicKey, mergeBtwTopics, projectBtw, resolveBtwTopic, sameBtwTopic } from "../../../shared/tsp/btw";
import { watchBtwHistory, type BtwHistoryWatcher } from "../btw-history";

/** Read-only disk subscription plus per-host live identities. No answer-completion timers. */
export class BtwHistoryState {
	readonly #publish: (state: BtwState) => void;
	#watcher: BtwHistoryWatcher | null = null;
	#scope = "";
	#snapshot: TspHostSnapshot | null = null;
	#persisted: BtwTopic[] = [];
	#recovered = new Set<string>();
	#initialRead = true;
	#liveSequence = 0;
	#liveKey = "";
	#liveRef: BtwTopicRef = { id: "live:0" };
	#resolvedRef: BtwTopicRef | null = null;
	#liveViews = new Map<string, boolean>();
	#aliases = new Map<string, BtwTopicRef>();
	#sessionFile: string | null = null;
	#state: BtwState | null = null;
	#signature = "";
	#fastSkipKey = "";
	#hadProjection = false;
	#lastNoProjKey = "";
	#persistedVersion = 0;
	#revision = 0;
	readonly #docIds = new WeakMap<object, number>();
	#nextDocId = 0;
	constructor(publish: (state: BtwState) => void) { this.#publish = publish; }
	get state(): BtwState | null { return this.#state; }
	resolveTopicRef(topic: BtwTopicRef): BtwTopicRef { return this.#aliases.get(btwTopicKey(topic)) ?? topic; }
	update(snapshot: TspHostSnapshot, sessionFile: string | null, processStartedAt: number): void {
		const scope = JSON.stringify([snapshot.hostId, snapshot.generation, snapshot.epoch, sessionFile]);
		const sameSession = this.#snapshot?.generation === snapshot.generation && this.#snapshot.epoch === snapshot.epoch && (!this.#sessionFile || this.#sessionFile === sessionFile);
		this.#sessionFile = sessionFile;
		this.#snapshot = snapshot;
		if (scope !== this.#scope) {
			this.#watcher?.close();
			this.#scope = scope;
			this.#persisted = [];
			this.#recovered.clear();
			this.#initialRead = true;
			this.#persistedVersion++;
			this.#fastSkipKey = "";
			if (!sameSession) { this.#liveKey = ""; this.#resolvedRef = null; this.#aliases.clear(); this.#liveViews.clear(); this.#state = null; this.#signature = ""; this.#hadProjection = false; this.#lastNoProjKey = ""; }
			this.#watcher = sessionFile ? watchBtwHistory(sessionFile, topics => {
				if (scope !== this.#scope) return;
				if (this.#initialRead) for (const topic of topics) if (topic.turns.some(turn => turn.status === "running" && (turn.updatedAt ?? turn.createdAt) < processStartedAt)) this.#recovered.add(btwTopicKey(topic));
				this.#initialRead = false;
				this.#persisted = topics;
				this.#persistedVersion++;
				this.#fastSkipKey = "";
				this.#reconcile();
			}, { includeScopes: true }) : null;
		}
		this.#reconcile();
	}
	async refresh(): Promise<BtwState> {
		await this.#watcher?.refresh();
		this.#fastSkipKey = "";
		this.#lastNoProjKey = "";
		this.#reconcile();
		if (!this.#state) throw new Error("The side-question history is unavailable.");
		return this.#state;
	}
	#reconcile(): void {
		const snapshot = this.#snapshot;
		if (!snapshot) return;
		let surfaceSig = "";
		const surfaces = snapshot.lifecycle === "live"
			? snapshot.surfaces.filter(surface => {
				if (surface.documentGeneration !== snapshot.generation) return false;
				let docId = this.#docIds.get(surface.document);
				if (docId === undefined) {
					docId = ++this.#nextDocId;
					this.#docIds.set(surface.document, docId);
				}
				surfaceSig += `${surface.open.id}@${surface.sequence}:${docId}:${surface.closed ? 1 : 0}:${surface.suspended ? 1 : 0};`;
				return true;
			})
			: [];
		const fastKey = `${snapshot.hostId}\0${snapshot.generation}\0${snapshot.epoch}\0${snapshot.lifecycle}\0${this.#persistedVersion}\0${surfaceSig}`;
		if (this.#state !== null && fastKey === this.#fastSkipKey) return;
		this.#fastSkipKey = fastKey;
		const projection = projectBtw(surfaces);
		const noProjKey = `${snapshot.hostId}\0${snapshot.generation}\0${snapshot.epoch}\0${this.#persistedVersion}`;
		if (projection === null && !this.#hadProjection && this.#state !== null && noProjKey === this.#lastNoProjKey) return;
		const resolved = projection ? resolveBtwTopic(projection, this.#persisted) : null;
		const key = projection?.turns.length ? JSON.stringify([projection.surfaceId, projection.nodeId, projection.selectedId, projection.focused, projection.turns[0]?.question]) : "";
		if (key && (key !== this.#liveKey || !!resolved && !!this.#resolvedRef && !sameBtwTopic(resolved, this.#resolvedRef))) {
			this.#liveKey = key;
			this.#liveRef = { id: `live:${++this.#liveSequence}` };
			this.#resolvedRef = null;
		}
		if (projection?.turns.length) this.#liveViews.set(btwTopicKey(this.#liveRef), projection.focused);
		for (const pending of this.#state?.topics ?? []) {
			const pendingKey = btwTopicKey(pending);
			if (!pending.id.startsWith("live:") || this.#aliases.has(pendingKey)) continue;
			const persisted = resolveBtwTopic({ selectedId: null, turns: pending.turns, focused: this.#liveViews.get(pendingKey) }, this.#persisted);
			if (persisted) this.#aliases.set(pendingKey, persisted);
		}
		if (resolved) {
			const liveKey = btwTopicKey(this.#liveRef);
			if (!this.#aliases.has(liveKey)) this.#aliases.set(liveKey, resolved);
			this.#resolvedRef = resolved;
		}
		const persisted = this.#persisted.map(topic => this.#recovered.has(btwTopicKey(topic)) && !sameBtwTopic(topic, resolved)
			? { ...topic, turns: topic.turns.map(turn => turn.status === "running" ? { ...turn, status: "interrupted" as const } : turn) } : topic);
		const topics = mergeBtwTopics(persisted, projection, this.#liveRef);
		for (const pending of this.#state?.topics ?? []) if (pending.id.startsWith("live:") && !this.#aliases.has(btwTopicKey(pending)) && !topics.some(topic => sameBtwTopic(topic, pending))) topics.push({ ...pending, live: false });
		const selectedTopic = projection?.turns.length ? resolved ?? this.#liveRef : null;
		const overlay = projection ? { epoch: snapshot.epoch, surfaceId: projection.surfaceId, nodeId: projection.nodeId, selectedTopic,
			topics: btwOverlayTopics(projection, this.#persisted, selectedTopic), actions: Object.keys(projection.actions), followUp: !!projection.field,
			draft: projection.field?.text ?? null, supported: projection.supported, notice: projection.notice } : null;
		const next = { hostId: snapshot.hostId, generation: snapshot.generation, epoch: snapshot.epoch, topics, overlay };
		this.#hadProjection = projection !== null;
		this.#lastNoProjKey = projection === null ? noProjKey : "";
		const signature = JSON.stringify(next);
		if (signature === this.#signature) return;
		this.#signature = signature;
		this.#state = { ...next, revision: ++this.#revision };
		this.#publish(this.#state);
	}
	close(): void { this.#watcher?.close(); this.#watcher = null; this.#scope = ""; this.#fastSkipKey = ""; this.#hadProjection = false; this.#lastNoProjKey = ""; }
}
