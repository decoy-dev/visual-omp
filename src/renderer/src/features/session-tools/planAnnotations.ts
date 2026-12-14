import { create } from "zustand";

export interface PlanAnnotation {
	id: string;
	line: number;
	text: string;
}

export interface PlanBlock {
	key: string;
	startLine: number;
	endLine: number;
	text: string;
}

interface PlanAnnotationsState {
	byTab: Record<string, readonly PlanAnnotation[]>;
	add(tabId: string, line: number, text: string): void;
	update(tabId: string, id: string, text: string): void;
	remove(tabId: string, id: string): void;
	clear(tabId: string): void;
}

const EMPTY_NOTES: readonly PlanAnnotation[] = [];

export const usePlanAnnotations = create<PlanAnnotationsState>((set) => ({
	byTab: {},
	add(tabId, line, text) {
		const trimmed = text.trim();
		if (!trimmed) return;
		const note: PlanAnnotation = { id: crypto.randomUUID(), line, text: trimmed };
		set((state) => ({
			byTab: { ...state.byTab, [tabId]: [...(state.byTab[tabId] ?? EMPTY_NOTES), note] },
		}));
	},
	update(tabId, id, text) {
		const trimmed = text.trim();
		if (!trimmed) return;
		set((state) => ({
			byTab: {
				...state.byTab,
				[tabId]: (state.byTab[tabId] ?? EMPTY_NOTES).map((note) =>
					note.id === id ? { ...note, text: trimmed } : note,
				),
			},
		}));
	},
	remove(tabId, id) {
		set((state) => {
			const next = (state.byTab[tabId] ?? EMPTY_NOTES).filter((note) => note.id !== id);
			const copy = { ...state.byTab };
			if (next.length === 0) delete copy[tabId];
			else copy[tabId] = next;
			return { byTab: copy };
		});
	},
	clear(tabId) {
		set((state) => {
			if (!(tabId in state.byTab)) return state;
			const copy = { ...state.byTab };
			delete copy[tabId];
			return { byTab: copy };
		});
	},
}));

const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const HEADING_OR_HR_RE = /^\s*(?:#{1,6}\s|[-*_]{3,}\s*$)/;
const LIST_ITEM_RE = /^\s*(?:[-*+]\s|\d+\.\s)/;
const BLOCKQUOTE_RE = /^\s*>\s?/;
const TABLE_ROW_RE = /^\s*\|/;

/**
 * Split Markdown plan text into contiguous blocks with 1-based line numbers so margin annotation
 * buttons align to headings, list items (with nested/wrapped lines), blockquotes, tables, paragraphs
 * and fenced code blocks without breaking multi-line Markdown structures.
 */
export function splitPlanBlocks(markdown: string): readonly PlanBlock[] {
	const rawLines = markdown.replace(/\r\n?/g, "\n").split("\n");
	const blocks: PlanBlock[] = [];
	let index = 0;
	while (index < rawLines.length) {
		const line = rawLines[index];
		if (line === undefined) break;
		if (line.trim() === "") {
			index++;
			continue;
		}
		const fence = line.match(FENCE_RE)?.[1];
		if (fence) {
			const markerChar = fence.charAt(0);
			const minLen = fence.length;
			const closeRe = new RegExp(`^\\s*${markerChar}{${minLen},}\\s*$`);
			const startLine = index + 1;
			const buf = [line];
			index++;
			while (index < rawLines.length) {
				const cur = rawLines[index];
				if (cur === undefined) break;
				buf.push(cur);
				index++;
				if (closeRe.test(cur)) break;
			}
			blocks.push({ key: `${startLine}`, startLine, endLine: index, text: buf.join("\n") });
			continue;
		}
		if (HEADING_OR_HR_RE.test(line)) {
			const startLine = index + 1;
			blocks.push({ key: `${startLine}`, startLine, endLine: startLine, text: line });
			index++;
			continue;
		}
		if (BLOCKQUOTE_RE.test(line)) {
			const startLine = index + 1;
			const buf = [line];
			index++;
			while (index < rawLines.length) {
				const cur = rawLines[index];
				if (cur === undefined || !BLOCKQUOTE_RE.test(cur)) break;
				buf.push(cur);
				index++;
			}
			blocks.push({ key: `${startLine}`, startLine, endLine: index, text: buf.join("\n") });
			continue;
		}
		if (TABLE_ROW_RE.test(line)) {
			const startLine = index + 1;
			const buf = [line];
			index++;
			while (index < rawLines.length) {
				const cur = rawLines[index];
				if (cur === undefined || !TABLE_ROW_RE.test(cur)) break;
				buf.push(cur);
				index++;
			}
			blocks.push({ key: `${startLine}`, startLine, endLine: index, text: buf.join("\n") });
			continue;
		}
		if (LIST_ITEM_RE.test(line)) {
			const startLine = index + 1;
			const baseIndent = line.search(/\S/);
			const buf = [line];
			index++;
			while (index < rawLines.length) {
				const cur = rawLines[index];
				if (cur === undefined || cur.trim() === "") break;
				if (FENCE_RE.test(cur) || HEADING_OR_HR_RE.test(cur) || BLOCKQUOTE_RE.test(cur) || TABLE_ROW_RE.test(cur)) break;
				const indent = cur.search(/\S/);
				if (LIST_ITEM_RE.test(cur) && indent <= baseIndent) break;
				buf.push(cur);
				index++;
			}
			blocks.push({ key: `${startLine}`, startLine, endLine: index, text: buf.join("\n") });
			continue;
		}
		const startLine = index + 1;
		const buf = [line];
		index++;
		while (index < rawLines.length) {
			const cur = rawLines[index];
			if (
				cur === undefined
				|| cur.trim() === ""
				|| FENCE_RE.test(cur)
				|| HEADING_OR_HR_RE.test(cur)
				|| BLOCKQUOTE_RE.test(cur)
				|| TABLE_ROW_RE.test(cur)
				|| LIST_ITEM_RE.test(cur)
			) {
				break;
			}
			buf.push(cur);
			index++;
		}
		blocks.push({ key: `${startLine}`, startLine, endLine: index, text: buf.join("\n") });
	}
	return blocks;
}

/** Format saved plan notes into a refinement prompt for omp. */
export function formatPlanAnnotationsPrompt(
	notes: readonly PlanAnnotation[],
	intro = "Refine the plan with these notes:",
	formatLine: (line: number, text: string) => string = (line, text) => `- Line ${line}: ${text}`,
): string {
	const sorted = [...notes].sort((a, b) => a.line - b.line);
	return [intro, ...sorted.map((note) => formatLine(note.line, note.text))].join("\n");
}
