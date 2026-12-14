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
	update(path: string, id: string, text: string): void;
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
		if (!trimmed) return;
		set((state) => ({
			byPath: {
				...state.byPath,
				[path]: (state.byPath[path] ?? EMPTY_ANNOTATIONS).map((note) =>
					note.id === id ? { ...note, text: trimmed } : note,
				),
			},
		}));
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
