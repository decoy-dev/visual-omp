/**
 * Per-tab open state for Find in chat (`Cmd+F` / `Ctrl+F`). Kept tiny so `modes.tsx` can open the bar
 * without pulling the transcript or search engine into the initial renderer chunk.
 */
import { create } from "zustand";

interface TranscriptFindState {
	/** Open tabs mapped to a monotonic focus counter (incremented on repeated Cmd/Ctrl+F). */
	openTabs: Readonly<Record<string, number>>;
	open(tabId: string): void;
	close(tabId: string): void;
}

let nonce = 0;

export const useTranscriptFind = create<TranscriptFindState>()(set => ({
	openTabs: {},
	open: tabId => set(state => ({ openTabs: { ...state.openTabs, [tabId]: ++nonce } })),
	close: tabId => set(state => {
		if (!(tabId in state.openTabs)) return state;
		const { [tabId]: _, ...rest } = state.openTabs;
		return { openTabs: rest };
	}),
}));
