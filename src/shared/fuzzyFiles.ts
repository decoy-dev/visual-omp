/**
 * Shared fuzzy and palette file path matching: keeps large-repo path indexing and ranking in one
 * place so main can filter cached path lists before sending bounded results over IPC.
 */

export interface FuzzyMatch {
	path: string;
	score: number;
	/** Indices into `path` of the matched characters (for highlighting). */
	positions: number[];
}

interface IndexedFile {
	readonly path: string;
	readonly lower: string;
	readonly nameStart: number;
}

const indexedFilesCache = new WeakMap<readonly string[], readonly IndexedFile[]>();

function indexFiles(files: readonly string[]): readonly IndexedFile[] {
	const cached = indexedFilesCache.get(files);
	if (cached) return cached;
	const indexed: IndexedFile[] = new Array(files.length);
	for (let i = 0; i < files.length; i++) {
		const path = files[i]!;
		const lower = path.toLowerCase();
		indexed[i] = { path, lower, nameStart: lower.lastIndexOf("/") + 1 };
	}
	indexedFilesCache.set(files, indexed);
	return indexed;
}

function isBoundaryCode(code: number): boolean {
	return code === 47 || code === 95 || code === 45 || code === 46 || code === 32;
}

function isWorsePath(a: string, b: string): boolean {
	return a.length !== b.length ? a.length > b.length : a.localeCompare(b) > 0;
}

function isWorseMatch(a: FuzzyMatch, b: FuzzyMatch): boolean {
	return a.score !== b.score ? a.score < b.score : a.path.localeCompare(b.path) > 0;
}

function isBetterCandidate(score: number, path: string, worst: FuzzyMatch): boolean {
	return score !== worst.score ? score > worst.score : path.localeCompare(worst.path) < 0;
}

function siftUp<T>(heap: T[], index: number, isWorse: (a: T, b: T) => boolean): void {
	let current = index;
	while (current > 0) {
		const parent = (current - 1) >> 1;
		if (!isWorse(heap[current]!, heap[parent]!)) break;
		const swap = heap[parent]!;
		heap[parent] = heap[current]!;
		heap[current] = swap;
		current = parent;
	}
}

function siftDown<T>(heap: T[], isWorse: (a: T, b: T) => boolean): void {
	let current = 0;
	const length = heap.length;
	while (true) {
		const left = current * 2 + 1;
		if (left >= length) break;
		const right = left + 1;
		let worst = left;
		if (right < length && isWorse(heap[right]!, heap[left]!)) worst = right;
		if (!isWorse(heap[worst]!, heap[current]!)) break;
		const swap = heap[current]!;
		heap[current] = heap[worst]!;
		heap[worst] = swap;
		current = worst;
	}
}

function pushBoundedPath(heap: string[], path: string, limit: number): void {
	if (limit <= 0) return;
	if (heap.length < limit) {
		heap.push(path);
		siftUp(heap, heap.length - 1, isWorsePath);
	} else if (isWorsePath(heap[0]!, path)) {
		heap[0] = path;
		siftDown(heap, isWorsePath);
	}
}

function scoreIndexed(file: IndexedFile, needle: string, needleChars: readonly string[], positions: number[]): number | null {
	const { path, lower, nameStart } = file;
	let score = 0;
	let from = 0;
	let previous = -2;
	for (let i = 0; i < needleChars.length; i++) {
		const index = lower.indexOf(needleChars[i]!, from);
		if (index < 0) return null;
		positions[i] = index;
		if (index === previous + 1) score += 6;
		if (index === 0 || isBoundaryCode(lower.charCodeAt(index - 1))) score += 8;
		if (index >= nameStart) score += 4;
		score -= Math.min(index - from, 10) * 0.2;
		previous = index;
		from = index + 1;
	}
	// A query found wholly inside the file name beats one spread across folders.
	if (lower.indexOf(needle, nameStart) >= 0) score += 20;
	score -= path.length * 0.05;
	return score;
}

/** Best `limit` matches for `query` (case-insensitive). An empty query lists the shortest paths. */
export function fuzzyFiles(files: readonly string[], query: string, limit = 50): FuzzyMatch[] {
	if (!(limit >= 1) || files.length === 0) return [];
	const needle = query.trim().toLowerCase();
	if (!needle) {
		const heap: string[] = [];
		for (let i = 0; i < files.length; i++) {
			pushBoundedPath(heap, files[i]!, limit);
		}
		heap.sort((a, b) => a.length - b.length || a.localeCompare(b));
		return heap.map(path => ({ path, score: 0, positions: [] }));
	}
	const indexed = indexFiles(files);
	const needleChars = Array.from(needle);
	const scratchPositions = new Array<number>(needleChars.length);
	const heap: FuzzyMatch[] = [];
	for (let i = 0; i < indexed.length; i++) {
		const file = indexed[i]!;
		const score = scoreIndexed(file, needle, needleChars, scratchPositions);
		if (score === null) continue;
		if (heap.length < limit) {
			heap.push({ path: file.path, score, positions: scratchPositions.slice() });
			siftUp(heap, heap.length - 1, isWorseMatch);
		} else if (isBetterCandidate(score, file.path, heap[0]!)) {
			heap[0] = { path: file.path, score, positions: scratchPositions.slice() };
			siftDown(heap, isWorseMatch);
		}
	}
	heap.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
	return heap;
}

/**
 * Project files for a palette query: names starting with it, then names containing it, then paths
 * containing it (shorter paths first in each tier). Only when nothing contains the text literally
 * do close fuzzy matches show, so long paths never match on scattered letters.
 */
export function rankPaletteFiles(files: readonly string[], query: string, limit: number): string[] {
	if (!(limit >= 1) || files.length === 0) return [];
	const needle = query.trim().toLowerCase();
	if (!needle) return [];
	const indexed = indexFiles(files);
	const tier0: string[] = [];
	const tier1: string[] = [];
	const tier2: string[] = [];
	for (let i = 0; i < indexed.length; i++) {
		const { path, lower, nameStart } = indexed[i]!;
		const nameHit = lower.indexOf(needle, nameStart);
		if (nameHit === nameStart) pushBoundedPath(tier0, path, limit);
		else if (nameHit > nameStart) pushBoundedPath(tier1, path, limit);
		else if (lower.includes(needle)) pushBoundedPath(tier2, path, limit);
	}
	if (tier0.length > 0 || tier1.length > 0 || tier2.length > 0) {
		const compare = (a: string, b: string) => a.length - b.length || a.localeCompare(b);
		tier0.sort(compare);
		if (tier0.length >= limit) return tier0.slice(0, limit);
		tier1.sort(compare);
		const combined = [...tier0, ...tier1];
		if (combined.length >= limit) return combined.slice(0, limit);
		tier2.sort(compare);
		return [...combined, ...tier2].slice(0, limit);
	}
	const minScore = Math.max(8, needle.length * 4);
	const maxSpan = Math.max(needle.length * 4, 24);
	return fuzzyFiles(files, needle, limit)
		.filter(match => {
			if (match.score < minScore) return false;
			if (match.positions.length <= 1) return true;
			const span = match.positions[match.positions.length - 1]! - match.positions[0]!;
			return span <= maxSpan;
		})
		.map(match => match.path);
}
