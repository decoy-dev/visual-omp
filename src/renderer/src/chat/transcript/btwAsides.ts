import type { SessionEntry } from "@oh-my-pi/pi-wire";
import type { TspHostSnapshot } from "@shared/tsp-host";
import { extractBtwAsides, type TspBtwAside } from "@shared/tsp/btw-aside";
import type { PresentationTarget } from "../../state/tsp/presentation-claims";

export interface BtwAsideSlice {
	scope: string | null;
	hostId: string | null;
	generation: number;
	epoch: number;
	cards: readonly TspBtwAside[];
}

export interface PlacedBtwAside {
	card: TspBtwAside;
	target: PresentationTarget;
	generation: number;
	/** Entry id after which a settled card anchors, or null while running / before any entry. */
	anchorEntryId: string | null;
}

export interface BtwAsideProjection {
	items: readonly PlacedBtwAside[];
	scope: string | null;
	settledAnchors: ReadonlyMap<string, { anchor: string | null; question: string }>;
	settledByQuestion: ReadonlyMap<string, readonly (string | null)[]>;
}

const EMPTY_ASIDES: readonly TspBtwAside[] = [];
const EMPTY_ITEMS: readonly PlacedBtwAside[] = [];
const EMPTY_ANCHORS: ReadonlyMap<string, { anchor: string | null; question: string }> = new Map();
const EMPTY_BY_QUESTION: ReadonlyMap<string, readonly (string | null)[]> = new Map();

function cardKey(surfaceId: string, nodeId: string): string {
	return `${surfaceId}\0${nodeId}`;
}

function questionKey(question: string): string {
	return question.replace(/\s+/g, " ").trim();
}

function sameTurns(
	left: TspBtwAside["turns"],
	right: TspBtwAside["turns"],
): boolean {
	if (left === right) return true;
	if (!left || !right || left.length !== right.length) return false;
	for (let index = 0; index < left.length; index++) {
		const a = left[index]!;
		const b = right[index]!;
		if (
			a.question !== b.question
			|| a.answer !== b.answer
			|| a.request !== b.request
			|| a.error !== b.error
			|| a.note?.text !== b.note?.text
			|| a.note?.tone !== b.note?.tone
		) {
			return false;
		}
	}
	return true;
}

function sameCard(left: TspBtwAside, right: TspBtwAside): boolean {
	return left.surfaceId === right.surfaceId
		&& left.nodeId === right.nodeId
		&& left.question === right.question
		&& left.answer === right.answer
		&& left.request === right.request
		&& left.error === right.error
		&& left.running === right.running
		&& left.passed === right.passed
		&& left.folded === right.folded
		&& left.toggleNodeId === right.toggleNodeId
		&& left.toggleAction === right.toggleAction
		&& left.note?.text === right.note?.text
		&& left.note?.tone === right.note?.tone
		&& sameTurns(left.turns, right.turns);
}

/** Extract only live inline `omp.btw.aside` cards so unrelated TSP patches skip Transcript re-renders. */
export function selectBtwAsideSlice(
	snapshot: TspHostSnapshot | null,
	hostId: string | null,
	generation: number | undefined,
): BtwAsideSlice {
	const scope = snapshot ? JSON.stringify([snapshot.hostId, snapshot.generation, snapshot.epoch]) : null;
	if (
		!snapshot
		|| snapshot.hostId !== hostId
		|| snapshot.generation !== generation
		|| snapshot.documentGeneration !== generation
		|| !snapshot.negotiated
		|| snapshot.lifecycle !== "live"
	) {
		return { scope, hostId: null, generation: 0, epoch: 0, cards: EMPTY_ASIDES };
	}
	const surfaces = snapshot.surfaces.filter(
		surface => surface.documentGeneration === generation && !surface.closed && !surface.suspended && surface.open.mode === "inline",
	);
	const cards = extractBtwAsides(surfaces);
	return { scope, hostId: snapshot.hostId, generation: snapshot.generation, epoch: snapshot.epoch, cards: cards.length ? cards : EMPTY_ASIDES };
}

export function sameBtwAsideSlice(previous: BtwAsideSlice, next: BtwAsideSlice): boolean {
	if (previous === next) return true;
	if (
		previous.scope !== next.scope
		|| previous.hostId !== next.hostId
		|| previous.generation !== next.generation
		|| previous.epoch !== next.epoch
		|| previous.cards.length !== next.cards.length
	) {
		return false;
	}
	for (let index = 0; index < previous.cards.length; index++) {
		if (!sameCard(previous.cards[index]!, next.cards[index]!)) return false;
	}
	return true;
}

/**
 * Anchor live aside cards at the tail while answering, and lock settled cards to the entry that was last
 * when they settled so newer turns continue beneath them (preserving position if omp moves a card node).
 */
export function projectBtwAsides(
	slice: BtwAsideSlice,
	entries: readonly SessionEntry[],
	previous?: BtwAsideProjection,
): BtwAsideProjection {
	const sameScope = previous?.scope === slice.scope;
	if (slice.hostId === null || slice.cards.length === 0) {
		if (previous && sameScope && previous.items.length === 0) return previous;
		return { items: EMPTY_ITEMS, scope: slice.scope, settledAnchors: EMPTY_ANCHORS, settledByQuestion: EMPTY_BY_QUESTION };
	}
	const prevAnchors = sameScope ? previous.settledAnchors : EMPTY_ANCHORS;
	const pool = new Map<string, (string | null)[]>();
	if (sameScope) {
		for (const [question, list] of previous.settledByQuestion) pool.set(question, [...list]);
	}

	const resolvedAnchors = new Array<string | null>(slice.cards.length);
	const directMatched = new Array<boolean>(slice.cards.length);

	// Pass 1: preserve direct key matches only when the normalized question also matches, removing that anchor from the pool first.
	for (let index = 0; index < slice.cards.length; index++) {
		const card = slice.cards[index]!;
		if (card.running) {
			resolvedAnchors[index] = null;
			continue;
		}
		const key = cardKey(card.surfaceId, card.nodeId);
		const normalized = questionKey(card.question);
		const prev = prevAnchors.get(key);
		if (!prev || prev.question !== normalized) continue;
		resolvedAnchors[index] = prev.anchor;
		directMatched[index] = true;
		const list = pool.get(normalized);
		if (list) {
			const pos = list.indexOf(prev.anchor);
			if (pos >= 0) list.splice(pos, 1);
		}
	}

	const settledAnchors = new Map<string, { anchor: string | null; question: string }>();
	const settledByQuestion = new Map<string, (string | null)[]>();
	const items: PlacedBtwAside[] = [];
	const tailEntryId = entries.at(-1)?.id ?? null;

	// Pass 2: assign orphaned settled anchors (when #placeHeldAside moves a card) or current tail entry.
	for (let index = 0; index < slice.cards.length; index++) {
		const card = slice.cards[index]!;
		const normalized = questionKey(card.question);
		let anchorEntryId: string | null;
		if (card.running) {
			anchorEntryId = null;
		} else if (directMatched[index]) {
			anchorEntryId = resolvedAnchors[index] ?? null;
		} else {
			const queue = pool.get(normalized);
			anchorEntryId = queue && queue.length > 0 ? (queue.shift() ?? null) : tailEntryId;
		}
		if (!card.running) {
			settledAnchors.set(cardKey(card.surfaceId, card.nodeId), { anchor: anchorEntryId, question: normalized });
			const group = settledByQuestion.get(normalized);
			if (group) group.push(anchorEntryId);
			else settledByQuestion.set(normalized, [anchorEntryId]);
		}
		items.push({
			card,
			generation: slice.generation,
			anchorEntryId,
			target: {
				hostId: slice.hostId,
				epoch: slice.epoch,
				surfaceId: card.surfaceId,
				nodeId: card.nodeId,
			},
		});
	}

	return { items, scope: slice.scope, settledAnchors, settledByQuestion };
}

/** Partition live aside cards into anchored rows (after an earlier entry) and tail rows (under live work). */
export function placeBtwAsides(
	entries: readonly SessionEntry[],
	start: number,
	items: readonly PlacedBtwAside[],
): { tail: PlacedBtwAside[]; after: Map<string, PlacedBtwAside[]> } {
	const tail: PlacedBtwAside[] = [];
	const after = new Map<string, PlacedBtwAside[]>();
	if (items.length === 0) return { tail, after };
	const indices = new Map(entries.map((entry, index) => [entry.id, index]));
	const lastId = entries.at(-1)?.id ?? null;
	for (const item of items) {
		if (item.anchorEntryId === null || entries.length === 0 || item.anchorEntryId === lastId) {
			tail.push(item);
			continue;
		}
		const index = indices.get(item.anchorEntryId);
		if (index === undefined || index < start) continue;
		const list = after.get(item.anchorEntryId);
		if (list) list.push(item);
		else after.set(item.anchorEntryId, [item]);
	}
	return { tail, after };
}
