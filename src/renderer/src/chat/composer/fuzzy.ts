/**
 * Fuzzy file matching for the @-mention picker: every query character must appear in order in the
 * path. Matches in the file name, at word starts and in consecutive runs rank higher; shorter paths
 * break ties.
 */

import { fileMentions, isMentionBoundary } from "../fileMentions";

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

function isWorseEmpty(a: string, b: string): boolean {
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
			const path = files[i]!;
			if (heap.length < limit) {
				heap.push(path);
				siftUp(heap, heap.length - 1, isWorseEmpty);
			} else if (isWorseEmpty(heap[0]!, path)) {
				heap[0] = path;
				siftDown(heap, isWorseEmpty);
			}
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

/** The live query at the caret, including spaces inside an unclosed quoted prefix. */
export function mentionAtCaret(text: string, caret: number): { start: number; query: string } | null {
	const before = text.slice(0, caret);
	for (const match of before.matchAll(/@(?:"([^"]*)|'([^']*)|((?!["'])[^\s@]*))$/g)) {
		if (isMentionBoundary(before, match.index)) return { start: match.index, query: match[1] ?? match[2] ?? match[3] ?? "" };
	}
	return null;
}

/** Ranges of `@path` mention tokens in `text` (for the chip highlight layer). */
export function mentionRanges(text: string): Array<{ start: number; end: number }> {
	return fileMentions(text).map(({ start, end }) => ({ start, end }));
}
