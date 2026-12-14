import type { SessionEntry } from "@oh-my-pi/pi-wire";
import { type MutableRefObject, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { useScrollFollow } from "../../ui";
import { useComposerDrafts } from "../composer/drafts";
import {
	type FindFilter,
	findTranscriptMatches,
	type TranscriptFindMatch,
	turnWindowStart,
} from "./find";
import { useTranscriptFind } from "./findStore";
import { WINDOW_MAX, windowForFind, type WindowRange } from "./window";

const NO_MATCHES: readonly TranscriptFindMatch[] = [];

function escapeSelectorAttr(value: string): string {
	return typeof globalThis.CSS?.escape === "function" ? globalThis.CSS.escape(value) : value.replace(/["\\]/g, "\\$&");
}

export function useTranscriptFindState({
	tabId,
	findEnabled,
	identity,
	entries,
	verbose,
}: {
	tabId: string;
	findEnabled: boolean;
	identity: string;
	entries: readonly SessionEntry[];
	verbose: boolean;
}) {
	const findFocusNonce = useTranscriptFind(state => (findEnabled ? state.openTabs[tabId] ?? 0 : 0));
	const findOpen = findEnabled && findFocusNonce > 0;
	const [findQuery, setFindQuery] = useState("");
	const [findFilter, setFindFilter] = useState<FindFilter>("all");
	const [selectedMatchId, setSelectedMatchId] = useState<string | null>(null);
	const [findJumpNonce, setFindJumpNonce] = useState(0);
	const jumpSeqRef = useRef(0);
	const pendingJumpRef = useRef(0);
	const previousFindOpenRef = useRef(false);

	const findMatches = useMemo(
		() => (findOpen ? findTranscriptMatches(entries, findQuery, findFilter, verbose) : NO_MATCHES),
		[findOpen, entries, findQuery, findFilter, verbose],
	);
	const activeFindIndex = useMemo(() => {
		if (!findOpen || findMatches.length === 0) return -1;
		if (selectedMatchId !== null) {
			const existing = findMatches.findIndex(item => item.id === selectedMatchId);
			if (existing !== -1) return existing;
		}
		return 0;
	}, [findOpen, findMatches, selectedMatchId]);
	const activeFindMatch = activeFindIndex >= 0 ? findMatches[activeFindIndex]! : null;

	const requestJump = useCallback(() => {
		const next = ++jumpSeqRef.current;
		pendingJumpRef.current = next;
		setFindJumpNonce(next);
	}, []);
	useEffect(() => {
		setSelectedMatchId(null);
		pendingJumpRef.current = 0;
	}, [identity]);
	useEffect(() => {
		const openedNow = findOpen && !previousFindOpenRef.current;
		previousFindOpenRef.current = findOpen;
		if (openedNow && activeFindMatch) requestJump();
	}, [findOpen, activeFindMatch, requestJump]);

	const onFindQueryChange = useCallback((value: string) => {
		setFindQuery(value);
		setSelectedMatchId(null);
		requestJump();
	}, [requestJump]);
	const onFindFilterChange = useCallback((next: FindFilter) => {
		setFindFilter(next);
		setSelectedMatchId(null);
		requestJump();
	}, [requestJump]);
	const stepFind = useCallback(
		(delta: number) => {
			if (findMatches.length === 0) return;
			const base = activeFindIndex >= 0 ? activeFindIndex : 0;
			const wrapped = ((base + delta) % findMatches.length + findMatches.length) % findMatches.length;
			const target = findMatches[wrapped];
			if (!target) return;
			setSelectedMatchId(target.id);
			requestJump();
		},
		[findMatches, activeFindIndex, requestJump],
	);
	const closeFind = useCallback(() => {
		pendingJumpRef.current = 0;
		useTranscriptFind.getState().close(tabId);
		useComposerDrafts.getState().focus(tabId);
	}, [tabId]);

	return {
		findFocusNonce,
		findOpen,
		findQuery,
		findFilter,
		findMatches,
		activeFindIndex,
		activeFindMatch,
		findJumpNonce,
		pendingJumpRef,
		onFindQueryChange,
		onFindFilterChange,
		stepFind,
		closeFind,
	};
}

/** Move the virtualized transcript window when Find targets an entry outside it, then scroll that match into view. */
export function useTranscriptFindJump({
	findOpen,
	findJumpNonce,
	pendingJumpRef,
	activeFindMatch,
	activeFindRowKey,
	entries,
	start,
	end,
	pinnedRange,
	setPinnedRange,
	pinnedRef,
	rootRef,
	follow,
}: {
	findOpen: boolean;
	findJumpNonce: number;
	pendingJumpRef: MutableRefObject<number>;
	activeFindMatch: TranscriptFindMatch | null;
	activeFindRowKey: string | null;
	entries: readonly SessionEntry[];
	start: number;
	end: number;
	pinnedRange: WindowRange | null;
	setPinnedRange(next: WindowRange | null): void;
	pinnedRef: MutableRefObject<boolean>;
	rootRef: RefObject<HTMLDivElement | null>;
	follow: ReturnType<typeof useScrollFollow>;
}) {
	useLayoutEffect(() => {
		if (!findOpen || !activeFindMatch) {
			pendingJumpRef.current = 0;
			return;
		}
		if (pendingJumpRef.current === 0 || pendingJumpRef.current !== findJumpNonce) return;
		const matchIndex = activeFindMatch.entryIndex;
		const neededStart = turnWindowStart(entries, matchIndex);
		const outsideWindow = matchIndex < start || matchIndex >= end;
		const needTurnStart = neededStart < start && matchIndex - neededStart < WINDOW_MAX;
		if (outsideWindow || needTurnStart) {
			const nextRange = windowForFind(entries.length, neededStart, matchIndex);
			if (nextRange.start !== start || nextRange.end !== end) {
				pinnedRef.current = false;
				setPinnedRange(nextRange);
				return;
			}
		}
		const el = rootRef.current;
		if (!el) return;
		const selector = activeFindMatch.toolCallId
			? `[data-find-tool="${escapeSelectorAttr(activeFindMatch.toolCallId)}"]`
			: activeFindMatch.thoughtKey
				? `[data-find-thought="${escapeSelectorAttr(activeFindMatch.thoughtKey)}"]`
				: `[data-entry-id="${escapeSelectorAttr(activeFindMatch.entryId)}"]`;
		const target =
			el.querySelector<HTMLElement>(selector) ??
			(activeFindRowKey ? el.querySelector<HTMLElement>(`[data-entry-id="${escapeSelectorAttr(activeFindRowKey)}"]`) : null) ??
			el.querySelector<HTMLElement>(`[data-entry-id="${escapeSelectorAttr(activeFindMatch.entryId)}"]`);
		pendingJumpRef.current = 0;
		if (!target) return;
		pinnedRef.current = false;
		if (pinnedRange === null) setPinnedRange({ start, end });
		const rootRect = el.getBoundingClientRect();
		const targetRect = target.getBoundingClientRect();
		if (rootRect.height > 0) {
			const desired = el.scrollTop + (targetRect.top - rootRect.top) - rootRect.height * 0.35;
			el.scrollTop = Math.max(0, Math.min(Math.max(0, el.scrollHeight - el.clientHeight), desired));
		} else if (typeof target.scrollIntoView === "function") {
			target.scrollIntoView({ block: "center" });
		}
		follow.onScroll();
	}, [findOpen, findJumpNonce, pendingJumpRef, activeFindMatch, activeFindRowKey, entries, start, end, pinnedRange, setPinnedRange, pinnedRef, rootRef, follow]);
}
