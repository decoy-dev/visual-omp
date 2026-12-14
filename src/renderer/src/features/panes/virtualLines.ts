import { type RefObject, useEffect, useLayoutEffect, useState } from "react";

export const DEFAULT_LINE_HEIGHT = 20;
export const DEFAULT_OVERSCAN = 40;

export interface VirtualLineRange {
	virtualized: boolean;
	start: number;
	end: number;
	topPx: number;
	bottomPx: number;
}

export interface ComputeVirtualLineRangeInput {
	count: number;
	scrollTop: number;
	viewportHeight: number;
	contentOffsetTop: number;
	lineHeight?: number;
	overscan?: number;
	threshold?: number;
	disabled?: boolean;
}

/**
 * Pure visible-slice calculation for fixed-height code and diff line lists inside a shared scroll container.
 * When `count <= threshold`, `disabled`, or the container has no measured viewport height (such as headless tests),
 * virtualization is bypassed so every line renders.
 */
export function computeVirtualLineRange({
	count,
	scrollTop,
	viewportHeight,
	contentOffsetTop,
	lineHeight = DEFAULT_LINE_HEIGHT,
	overscan = DEFAULT_OVERSCAN,
	threshold = 200,
	disabled = false,
}: ComputeVirtualLineRangeInput): VirtualLineRange {
	if (count <= 0) {
		return { virtualized: false, start: 0, end: 0, topPx: 0, bottomPx: 0 };
	}
	if (disabled || count <= threshold || viewportHeight <= 0 || lineHeight <= 0) {
		return { virtualized: false, start: 0, end: count, topPx: 0, bottomPx: 0 };
	}
	const relativeTop = Math.max(0, scrollTop - contentOffsetTop);
	const relativeBottom = Math.max(0, scrollTop + viewportHeight - contentOffsetTop);
	const firstVisible = Math.floor(relativeTop / lineHeight);
	const lastVisible = Math.ceil(relativeBottom / lineHeight);
	const start = Math.max(0, Math.min(count, firstVisible - overscan));
	const end = Math.max(start, Math.min(count, lastVisible + overscan));
	return {
		virtualized: true,
		start,
		end,
		topPx: start * lineHeight,
		bottomPx: (count - end) * lineHeight,
	};
}

export interface UseVirtualLinesOptions {
	lineHeight?: number;
	overscan?: number;
	threshold?: number;
	disabled?: boolean;
}

function sameRange(a: VirtualLineRange, b: VirtualLineRange): boolean {
	return a.virtualized === b.virtualized && a.start === b.start && a.end === b.end && a.topPx === b.topPx && a.bottomPx === b.bottomPx;
}

function initialRange(count: number, lineHeight: number, threshold: number, disabled: boolean): VirtualLineRange {
	if (count <= 0) return { virtualized: false, start: 0, end: 0, topPx: 0, bottomPx: 0 };
	if (disabled || count <= threshold) return { virtualized: false, start: 0, end: count, topPx: 0, bottomPx: 0 };
	const end = Math.min(count, 80);
	return { virtualized: true, start: 0, end, topPx: 0, bottomPx: (count - end) * lineHeight };
}

/**
 * Subscribe to a scroll container and return the virtualized line range for `contentRef`.
 * Updates state only when the visible `[start, end)` window or virtualization mode changes.
 */
export function useVirtualLines(
	scrollContainerRef: RefObject<HTMLElement | null> | undefined,
	contentRef: RefObject<HTMLElement | null>,
	count: number,
	options: UseVirtualLinesOptions = {},
): VirtualLineRange {
	const lineHeight = options.lineHeight ?? DEFAULT_LINE_HEIGHT;
	const overscan = options.overscan ?? DEFAULT_OVERSCAN;
	const threshold = options.threshold ?? 200;
	const disabled = options.disabled ?? false;

	const [range, setRange] = useState<VirtualLineRange>(() => initialRange(count, lineHeight, threshold, disabled));

	useLayoutEffect(() => {
		const scrollEl = scrollContainerRef?.current;
		const contentEl = contentRef.current;
		if (!scrollEl || !contentEl || disabled || count <= threshold) {
			const next = computeVirtualLineRange({
				count,
				scrollTop: 0,
				viewportHeight: 0,
				contentOffsetTop: 0,
				lineHeight,
				overscan,
				threshold,
				disabled,
			});
			setRange(prev => (sameRange(prev, next) ? prev : next));
			return;
		}

		const measure = () => {
			const viewportHeight = scrollEl.clientHeight;
			const contentOffsetTop =
				viewportHeight > 0
					? contentEl.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top + scrollEl.scrollTop
					: 0;
			const next = computeVirtualLineRange({
				count,
				scrollTop: scrollEl.scrollTop,
				viewportHeight,
				contentOffsetTop,
				lineHeight,
				overscan,
				threshold,
				disabled,
			});
			setRange(prev => (sameRange(prev, next) ? prev : next));
		};

		measure();
	}, [scrollContainerRef, contentRef, count, lineHeight, overscan, threshold, disabled]);

	useEffect(() => {
		const scrollEl = scrollContainerRef?.current;
		const contentEl = contentRef.current;
		if (!scrollEl || !contentEl || disabled || count <= threshold) return;

		let rafId = 0;
		const update = () => {
			rafId = 0;
			const viewportHeight = scrollEl.clientHeight;
			const contentOffsetTop =
				viewportHeight > 0
					? contentEl.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top + scrollEl.scrollTop
					: 0;
			const next = computeVirtualLineRange({
				count,
				scrollTop: scrollEl.scrollTop,
				viewportHeight,
				contentOffsetTop,
				lineHeight,
				overscan,
				threshold,
				disabled,
			});
			setRange(prev => (sameRange(prev, next) ? prev : next));
		};
		const schedule = () => {
			if (!rafId) rafId = requestAnimationFrame(update);
		};

		scrollEl.addEventListener("scroll", schedule, { passive: true });
		const resizeObserver = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
		resizeObserver?.observe(scrollEl);
		return () => {
			if (rafId) cancelAnimationFrame(rafId);
			scrollEl.removeEventListener("scroll", schedule);
			resizeObserver?.disconnect();
		};
	}, [scrollContainerRef, contentRef, count, lineHeight, overscan, threshold, disabled]);

	return range;
}
