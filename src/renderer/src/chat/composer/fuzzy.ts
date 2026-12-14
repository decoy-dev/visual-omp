/**
 * Fuzzy file matching and mention token helpers for the `@` file picker in the composer.
 */

import { fileMentions, isMentionBoundary } from "../fileMentions";

export { type FuzzyMatch, fuzzyFiles } from "@shared/fuzzyFiles";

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
