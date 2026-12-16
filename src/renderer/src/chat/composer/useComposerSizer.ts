import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { ComposerMode } from "./drafts";

export const MIN_HEIGHT = 24;
export const MAX_HEIGHT = 200;

/** Shared text metrics for the textarea, highlight mirror, and hidden auto-grow sizer. */
export const boxTextLayout =
	"w-full whitespace-pre-wrap break-words px-0 py-0.5 text-base leading-(--text-base--line-height) [scrollbar-gutter:stable] [overflow-wrap:anywhere]";
/** Textarea and its highlight mirror must lay text out identically in the same grid cell. */
export const textLayout = `col-start-1 row-start-1 ${boxTextLayout}`;

/** Auto-grow 24 -> 200px via an unclipped draft-only sizer (no height="0px" reflow). */
export function useComposerSizer({
	textarea,
	mirror,
	sizer,
	draft,
	mode,
}: {
	textarea: RefObject<HTMLTextAreaElement | null>;
	mirror: RefObject<HTMLDivElement | null>;
	sizer: RefObject<HTMLDivElement | null>;
	draft: string;
	mode: ComposerMode | null;
}): void {
	const lastHeight = useRef<number | null>(null);
	const fitHeight = useCallback(() => {
		const el = textarea.current;
		const measure = sizer.current;
		if (!el || !measure) return;
		const measured = Math.ceil(measure.getBoundingClientRect().height);
		const height = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, measured));
		if (lastHeight.current !== height) {
			lastHeight.current = height;
			el.style.height = `${height}px`;
			if (mirror.current) mirror.current.style.height = `${height}px`;
		}
		if (mirror.current) {
			const targetScrollTop = height >= MAX_HEIGHT ? el.scrollTop : 0;
			if (mirror.current.scrollTop !== targetScrollTop) mirror.current.scrollTop = targetScrollTop;
		}
	}, [textarea, mirror, sizer]);

	useLayoutEffect(() => {
		void draft;
		void mode;
		fitHeight();
	}, [draft, mode, fitHeight]);

	// The same text wraps to a different height when the card's width, text scale, or loaded font changes, so refit then too.
	useEffect(() => {
		const el = textarea.current;
		const measure = sizer.current;
		if (!el || !measure) return;
		const observer = new ResizeObserver(() => {
			fitHeight();
		});
		observer.observe(el);
		observer.observe(measure);
		// Schibsted Grotesk and Sono load on first use, after the first fit with a fallback font.
		document.fonts?.addEventListener("loadingdone", fitHeight);
		return () => {
			observer.disconnect();
			document.fonts?.removeEventListener("loadingdone", fitHeight);
		};
	}, [textarea, sizer, fitHeight]);
}
