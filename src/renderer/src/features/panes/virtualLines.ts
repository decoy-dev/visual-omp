import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";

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
	rowHeights?: ArrayLike<number>;
}

function rowHeightAt(rowHeights: ArrayLike<number> | undefined, index: number, fallback: number): number {
	const h = rowHeights?.[index];
	return h !== undefined && h > 0 ? h : fallback;
}

/**
 * Visible-slice calculation for code and diff line lists inside a shared scroll container.
 * Uses uniform O(1) geometry when `rowHeights` is omitted and sums measured heights when rows wrap or hold inline comments.
 * When `count <= threshold`, `disabled`, or the container has no measured viewport height, virtualization is bypassed.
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
	rowHeights,
}: ComputeVirtualLineRangeInput): VirtualLineRange {
	if (count <= 0) {
		return { virtualized: false, start: 0, end: 0, topPx: 0, bottomPx: 0 };
	}
	if (disabled || count <= threshold || viewportHeight <= 0 || lineHeight <= 0) {
		return { virtualized: false, start: 0, end: count, topPx: 0, bottomPx: 0 };
	}
	const relativeTop = Math.max(0, scrollTop - contentOffsetTop);
	const relativeBottom = Math.max(0, scrollTop + viewportHeight - contentOffsetTop);
	if (!rowHeights || rowHeights.length === 0) {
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

	let y = 0;
	let firstVisible = count;
	let lastVisible = relativeBottom <= 0 ? 0 : count;
	for (let i = 0; i < count; i++) {
		const h = rowHeightAt(rowHeights, i, lineHeight);
		const nextY = y + h;
		if (firstVisible === count && nextY > relativeTop) firstVisible = i;
		if (relativeBottom > 0 && nextY >= relativeBottom) {
			lastVisible = i + 1;
			break;
		}
		y = nextY;
	}
	if (firstVisible === count) firstVisible = count - 1;
	if (lastVisible < firstVisible) lastVisible = firstVisible;
	const start = Math.max(0, Math.min(count, firstVisible - overscan));
	const end = Math.max(start, Math.min(count, lastVisible + overscan));
	let topPx = 0;
	for (let i = 0; i < start; i++) topPx += rowHeightAt(rowHeights, i, lineHeight);
	let bottomPx = 0;
	for (let i = end; i < count; i++) bottomPx += rowHeightAt(rowHeights, i, lineHeight);
	return { virtualized: true, start, end, topPx, bottomPx };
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
 * Tracks variable rendered row heights (`[data-vline]`) after commit and on resize so wrapped lines and
 * inline comments keep exact scroll spacer geometry.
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
	const heightsRef = useRef<Float64Array>(new Float64Array(0));
	const hasMeasuredRef = useRef(false);
	const widthRef = useRef(0);
	const countRef = useRef(count);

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

		const clientWidth = scrollEl.clientWidth;
		if (countRef.current !== count || heightsRef.current.length !== count || (clientWidth > 0 && widthRef.current !== 0 && widthRef.current !== clientWidth)) {
			countRef.current = count;
			heightsRef.current = new Float64Array(count);
			hasMeasuredRef.current = false;
		}
		if (clientWidth > 0) widthRef.current = clientWidth;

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
			rowHeights: hasMeasuredRef.current ? heightsRef.current : undefined,
		});
		setRange(prev => (sameRange(prev, next) ? prev : next));
	}, [scrollContainerRef, contentRef, count, lineHeight, overscan, threshold, disabled]);

	useLayoutEffect(() => {
		if (!range.virtualized || disabled || count <= threshold) return;
		const scrollEl = scrollContainerRef?.current;
		const contentEl = contentRef.current;
		if (!scrollEl || !contentEl || scrollEl.clientHeight <= 0) return;

		if (countRef.current !== count || heightsRef.current.length !== count) {
			countRef.current = count;
			heightsRef.current = new Float64Array(count);
			hasMeasuredRef.current = false;
		}
		const heights = heightsRef.current;
		const scrollRect = scrollEl.getBoundingClientRect();
		let changed = false;
		let aboveDelta = 0;
		for (const el of contentEl.querySelectorAll<HTMLElement>("[data-vline]")) {
			const idx = Number(el.dataset.vline);
			if (!Number.isInteger(idx) || idx < range.start || idx >= range.end) continue;
			const rect = el.getBoundingClientRect();
			const h = rect.height;
			if (!(h > 0)) continue;
			const prev = heights[idx] ?? 0;
			if (prev === 0 || Math.abs(prev - h) >= 0.5) {
				if (prev === 0 && scrollEl.scrollTop > 0 && rect.bottom <= scrollRect.top) {
					aboveDelta += h - lineHeight;
				}
				if (Math.abs((prev > 0 ? prev : lineHeight) - h) >= 0.5) {
					changed = true;
				}
				heights[idx] = h;
				hasMeasuredRef.current = true;
			}
		}
		if (Math.abs(aboveDelta) >= 0.5) {
			scrollEl.scrollTop += aboveDelta;
		}
		if (!changed) return;
		const viewportHeight = scrollEl.clientHeight;
		const contentOffsetTop =
			viewportHeight > 0
				? contentEl.getBoundingClientRect().top - scrollRect.top + scrollEl.scrollTop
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
			rowHeights: hasMeasuredRef.current ? heights : undefined,
		});
		setRange(prev => (sameRange(prev, next) ? prev : next));
	}, [range.virtualized, range.start, range.end, scrollContainerRef, contentRef, count, lineHeight, overscan, threshold, disabled]);

	useEffect(() => {
		const scrollEl = scrollContainerRef?.current;
		const contentEl = contentRef.current;
		if (!scrollEl || !contentEl || disabled || count <= threshold) return;

		let rafId = 0;
		const update = () => {
			rafId = 0;
			const clientWidth = scrollEl.clientWidth;
			if (countRef.current !== count || heightsRef.current.length !== count || (clientWidth > 0 && widthRef.current !== 0 && widthRef.current !== clientWidth)) {
				countRef.current = count;
				heightsRef.current = new Float64Array(count);
				hasMeasuredRef.current = false;
			}
			if (clientWidth > 0) widthRef.current = clientWidth;
			const heights = heightsRef.current;
			const scrollRect = scrollEl.getBoundingClientRect();
			for (const el of contentEl.querySelectorAll<HTMLElement>("[data-vline]")) {
				const idx = Number(el.dataset.vline);
				if (!Number.isInteger(idx) || idx < 0 || idx >= count) continue;
				const h = el.getBoundingClientRect().height;
				if (!(h > 0)) continue;
				const prev = heights[idx] ?? 0;
				if (prev === 0 || Math.abs(prev - h) >= 0.5) {
					heights[idx] = h;
					hasMeasuredRef.current = true;
				}
			}
			const viewportHeight = scrollEl.clientHeight;
			const contentOffsetTop =
				viewportHeight > 0
					? contentEl.getBoundingClientRect().top - scrollRect.top + scrollEl.scrollTop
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
				rowHeights: hasMeasuredRef.current ? heights : undefined,
			});
			setRange(prev => (sameRange(prev, next) ? prev : next));
		};
		const schedule = () => {
			if (!rafId) rafId = requestAnimationFrame(update);
		};

		scrollEl.addEventListener("scroll", schedule, { passive: true });
		const resizeObserver = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
		if (resizeObserver) {
			resizeObserver.observe(scrollEl);
			if (contentEl !== scrollEl) resizeObserver.observe(contentEl);
			const inner = scrollEl.firstElementChild;
			if (inner && inner !== scrollEl && inner !== contentEl) resizeObserver.observe(inner);
		}
		return () => {
			if (rafId) cancelAnimationFrame(rafId);
			scrollEl.removeEventListener("scroll", schedule);
			resizeObserver?.disconnect();
		};
	}, [scrollContainerRef, contentRef, count, lineHeight, overscan, threshold, disabled]);

	return range;
}
