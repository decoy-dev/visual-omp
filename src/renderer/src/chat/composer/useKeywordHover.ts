import type { ComposerKeyword } from "@shared/contracts/composer";
import { type PointerEvent, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { keywordAtPoint } from "./ComposerTags";

export function sameKeyword(a: ComposerKeyword | null, b: ComposerKeyword | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.start === b.start && a.end === b.end && a.description === b.description;
}

export function useKeywordHover({
	draftEditKey,
	keywords,
	mirrorRef,
}: {
	draftEditKey: string;
	keywords: ComposerKeyword[];
	mirrorRef: RefObject<HTMLDivElement | null>;
}) {
	const pointerMoveRaf = useRef<number | null>(null);
	const pointerCoords = useRef<{ x: number; y: number } | null>(null);
	const cancelPointerMove = useCallback(() => {
		if (pointerMoveRaf.current !== null) {
			cancelAnimationFrame(pointerMoveRaf.current);
			pointerMoveRaf.current = null;
		}
		pointerCoords.current = null;
	}, []);
	useEffect(() => cancelPointerMove, [cancelPointerMove]);

	const [hoverKeywordState, setHoverKeywordState] = useState<{ key: string; keyword: ComposerKeyword } | null>(null);
	const hoverKeyword = hoverKeywordState?.key === draftEditKey ? hoverKeywordState.keyword : null;
	const hoverKeywordRef = useRef<ComposerKeyword | null>(null);
	hoverKeywordRef.current = hoverKeyword;
	const draftEditKeyRef = useRef(draftEditKey);
	draftEditKeyRef.current = draftEditKey;
	const assistKeywordsRef = useRef<ComposerKeyword[]>(keywords);
	assistKeywordsRef.current = keywords;
	const [keywordTipFor, setKeywordTipFor] = useState<{ key: string; keyword: ComposerKeyword } | null>(null);

	const clearHoverKeyword = useCallback(() => {
		cancelPointerMove();
		if (hoverKeywordRef.current !== null) {
			hoverKeywordRef.current = null;
			setHoverKeywordState(null);
			setKeywordTipFor(null);
		}
	}, [cancelPointerMove]);

	const keywordTip = hoverKeyword !== null && keywordTipFor?.key === draftEditKey && keywordTipFor.keyword === hoverKeyword;
	useEffect(() => {
		if (!hoverKeyword) return;
		const key = draftEditKey;
		const target = hoverKeyword;
		const timer = setTimeout(() => setKeywordTipFor({ key, keyword: target }), 400);
		return () => clearTimeout(timer);
	}, [hoverKeyword, draftEditKey]);

	const onPointerMove = useCallback(
		(event: PointerEvent<HTMLTextAreaElement>) => {
			if (assistKeywordsRef.current.length === 0) {
				clearHoverKeyword();
				return;
			}
			pointerCoords.current = { x: event.clientX, y: event.clientY };
			if (pointerMoveRaf.current !== null) return;
			pointerMoveRaf.current = requestAnimationFrame(() => {
				pointerMoveRaf.current = null;
				const coords = pointerCoords.current;
				pointerCoords.current = null;
				if (!coords) return;
				const list = assistKeywordsRef.current;
				const hit = list.length > 0 ? keywordAtPoint(mirrorRef.current, list, coords.x, coords.y) : null;
				if (sameKeyword(hoverKeywordRef.current, hit)) return;
				hoverKeywordRef.current = hit;
				setHoverKeywordState(hit ? { key: draftEditKeyRef.current, keyword: hit } : null);
				setKeywordTipFor(null);
			});
		},
		[clearHoverKeyword, mirrorRef],
	);

	return {
		hoverKeyword,
		keywordTip,
		clearHoverKeyword,
		cancelPointerMove,
		onPointerMove,
	};
}
