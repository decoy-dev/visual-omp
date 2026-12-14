import { create } from "zustand";

export interface FileAnnotation {
	id: string;
	path: string;
	line: number;
	text: string;
}

interface FileAnnotationsState {
	byPath: Record<string, readonly FileAnnotation[]>;
	add(path: string, line: number, text: string): FileAnnotation | null;
	update(path: string, id: string, text: string): FileAnnotation | null;
	remove(path: string, id: string): void;
}

const EMPTY_ANNOTATIONS: readonly FileAnnotation[] = [];

export const useFileAnnotations = create<FileAnnotationsState>((set) => ({
	byPath: {},
	add(path, line, text) {
		const trimmed = text.trim();
		if (!trimmed) return null;
		const note: FileAnnotation = { id: crypto.randomUUID(), path, line, text: trimmed };
		set((state) => ({
			byPath: { ...state.byPath, [path]: [...(state.byPath[path] ?? EMPTY_ANNOTATIONS), note] },
		}));
		return note;
	},
	update(path, id, text) {
		const trimmed = text.trim();
		if (!trimmed) return null;
		let updated: FileAnnotation | null = null;
		set((state) => ({
			byPath: {
				...state.byPath,
				[path]: (state.byPath[path] ?? EMPTY_ANNOTATIONS).map((note) => {
					if (note.id !== id) return note;
					updated = { ...note, text: trimmed };
					return updated;
				}),
			},
		}));
		return updated;
	},
	remove(path, id) {
		set((state) => {
			const next = (state.byPath[path] ?? EMPTY_ANNOTATIONS).filter((note) => note.id !== id);
			const copy = { ...state.byPath };
			if (next.length === 0) delete copy[path];
			else copy[path] = next;
			return { byPath: copy };
		});
	},
}));

/** Format a margin file annotation to append directly into the composer draft. */
export function formatFileAnnotationPrompt(displayPath: string, line: number, text: string): string {
	return `In ${displayPath} at line ${line}: ${text.trim()}`;
}

/** Replace a formatted file annotation inside an existing composer draft when a saved note is edited. */
export function replaceFileAnnotationInDraft(draft: string, prevFormatted: string, nextFormatted: string): string {
	const index = draft.indexOf(prevFormatted);
	if (index === -1) return draft;
	return `${draft.slice(0, index)}${nextFormatted}${draft.slice(index + prevFormatted.length)}`;
}

/** Remove a formatted file annotation from an existing composer draft when a saved note is deleted. */
export function removeFileAnnotationFromDraft(draft: string, formatted: string): string {
	const index = draft.indexOf(formatted);
	if (index === -1) return draft;
	const before = draft.slice(0, index);
	const after = draft.slice(index + formatted.length);
	if (!before) return after.replace(/^[ \n]+/, "");
	if (!after) return before.replace(/[ \n]+$/, "");
	if (before.endsWith("\n") && after.startsWith("\n")) return before + after.slice(1);
	if (before.endsWith(" ") && after.startsWith(" ")) return before + after.slice(1);
	return before + after;
}
