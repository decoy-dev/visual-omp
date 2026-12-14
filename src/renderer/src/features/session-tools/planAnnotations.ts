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

/**
 * Split Markdown plan text into contiguous blocks with 1-based line numbers so margin annotation
 * buttons align to meaningful headings, list items, paragraphs and fenced code blocks without breaking rendering.
 */
export function splitPlanBlocks(markdown: string): readonly PlanBlock[] {
	const rawLines = markdown.replace(/\r\n?/g, "\n").split("\n");
	const blocks: PlanBlock[] = [];
	let index = 0;
	while (index < rawLines.length) {
		const line = rawLines[index]!;
		if (line.trim() === "") {
			index++;
			continue;
		}
		const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
		if (fenceMatch) {
			const marker = fenceMatch[1]![0]!;
			const minLen = fenceMatch[1]!.length;
			const startLine = index + 1;
			const buf = [line];
			index++;
			while (index < rawLines.length) {
				const cur = rawLines[index]!;
				buf.push(cur);
				index++;
				const close = cur.match(new RegExp(`^\\s*${marker}{${minLen},}\\s*$`));
				if (close) break;
			}
			blocks.push({ key: `${startLine}`, startLine, endLine: index, text: buf.join("\n") });
			continue;
		}
		if (/^\s*(?:#{1,6}\s|[-*+]\s|\d+\.\s|>\s|[-*_]{3,}\s*$)/.test(line)) {
			const startLine = index + 1;
			blocks.push({ key: `${startLine}`, startLine, endLine: startLine, text: line });
			index++;
			continue;
		}
		const startLine = index + 1;
		const buf = [line];
		index++;
		while (
			index < rawLines.length
			&& rawLines[index]!.trim() !== ""
			&& !/^\s*(?:`{3,}|~{3,}|#{1,6}\s|[-*+]\s|\d+\.\s|>\s|[-*_]{3,}\s*$)/.test(rawLines[index]!)
		) {
			buf.push(rawLines[index]!);
			index++;
		}
		blocks.push({ key: `${startLine}`, startLine, endLine: index, text: buf.join("\n") });
	}
	return blocks;
}

/** Format saved plan notes into a refinement prompt for omp. */
export function formatPlanAnnotationsPrompt(notes: readonly PlanAnnotation[], intro = "Refine the plan with these notes:"): string {
	const sorted = [...notes].sort((a, b) => a.line - b.line);
	return [intro, ...sorted.map((note) => `- Line ${note.line}: ${note.text}`)].join("\n");
}
