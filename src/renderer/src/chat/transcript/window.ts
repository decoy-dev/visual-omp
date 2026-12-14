/**
 * The transcript's window over a long chat (DESIGN §3.5): it draws the latest entries and loads earlier ones a window at
 * a time as the reader scrolls up. These rules decide when the window moves and which row keeps its place on screen
 * while rows mount above it.
 */

/** Entries one window adds. */
export const WINDOW = 120;
/** Entries the tail window takes in before its start moves on, by this many at once. */
export const WINDOW_STEP = 40;

/**
 * Where the window starts while it follows the end of a chat of `count` entries: the latest `WINDOW` to
 * `WINDOW + WINDOW_STEP - 1` entries. The start moves on by whole steps instead of with every entry, which keeps the
 * first rows, the "Show earlier messages" count and the scrollbar steady while a turn adds entries. Each move drops
 * rows above the view; the transcript keeps the rows on screen in place through it, as it does when earlier rows load.
 */
export function tailStart(count: number): number {
	return Math.max(0, Math.floor((count - WINDOW) / WINDOW_STEP) * WINDOW_STEP);
}

export interface WindowScroll {
	/** The view was pinned to the bottom before this scroll event. */
	wasPinned: boolean;
	/** The view is pinned to the bottom after it. */
	pinned: boolean;
	/** The window keeps its start (the reader scrolled up or loaded earlier entries) instead of following the tail. */
	held: boolean;
	/** The view is close enough to the top to load the previous window. */
	nearTop: boolean;
}

export interface WindowMove {
	/** Follow the tail again: the reader came back to the end. */
	release: boolean;
	/** Keep the current start, so new entries never shift rows out from under the reader. */
	hold: boolean;
	/** Load the previous window above. */
	earlier: boolean;
}

/**
 * What one scroll event does to the window. Only arriving at the bottom releases it, and only a view away from the
 * bottom loads earlier entries. A short window can be at the bottom and near the top at once; if both moves applied
 * there, each would undo the other on every scroll event.
 */
export function windowOnScroll({ wasPinned, pinned, held, nearTop }: WindowScroll): WindowMove {
	if (pinned) return { release: held && !wasPinned, hold: false, earlier: false };
	return { release: false, hold: !held, earlier: nearTop };
}

/** A row's vertical extent, in the same coordinates as the view's. */
export interface RowExtent {
	top: number;
	bottom: number;
}

/**
 * The row that keeps its place while earlier rows mount above it: the lowest drawn row that starts inside the view,
 * else the row across the view's top. The window's first rows can change shape once the entries before them load (a
 * step group extends upward, a reply loses its header), so the anchor sits as far below them as the view allows.
 * Returns -1 when no drawn row is in view. Rows are in document order.
 */
export function anchorRow(rows: readonly RowExtent[], viewTop: number, viewBottom: number): number {
	let anchor = -1;
	for (const [index, row] of rows.entries()) {
		if (row.top >= viewBottom) break;
		if (row.bottom <= row.top || row.bottom <= viewTop) continue;
		if (row.top >= viewTop || anchor === -1) anchor = index;
	}
	return anchor;
}

/** Upper bound on mounted entries across bidirectional window shifts (`WINDOW + WINDOW_STEP`). */
export const WINDOW_MAX = WINDOW + WINDOW_STEP;

export interface WindowRange {
	start: number;
	end: number;
}

/** Clamp a transcript window to `[0, count]` while preserving up to `WINDOW_MAX` entries. */
export function clampWindowRange(range: WindowRange, count: number): WindowRange {
	if (count <= 0) return { start: 0, end: 0 };
	if (count <= WINDOW_MAX) return { start: 0, end: count };
	let start = Math.max(0, Math.min(range.start, count - 1));
	let end = Math.max(start + 1, Math.min(range.end, count));
	if (end - start > WINDOW_MAX) end = start + WINDOW_MAX;
	if (end - start < WINDOW) {
		end = Math.min(count, start + WINDOW_MAX);
		if (end - start < WINDOW) start = Math.max(0, end - WINDOW_MAX);
	}
	return { start, end };
}

/** Move the window toward earlier entries by `step`, evicting later entries past `WINDOW_MAX`. */
export function shiftWindowEarlier(range: WindowRange, count: number, step = WINDOW_STEP): WindowRange {
	if (count <= WINDOW_MAX) return { start: 0, end: count };
	const start = Math.max(0, range.start - step);
	const end = Math.min(count, start + WINDOW_MAX);
	return { start, end };
}

/** Move the window toward later entries by `step`, evicting earlier entries past `WINDOW_MAX`. */
export function shiftWindowLater(range: WindowRange, count: number, step = WINDOW_STEP): WindowRange {
	if (count <= WINDOW_MAX) return { start: 0, end: count };
	const end = Math.min(count, range.end + step);
	const start = Math.max(0, end - WINDOW_MAX);
	return { start, end };
}

export interface WindowScrollJumpInput {
	count: number;
	scrollTop: number;
	scrollHeight: number;
	clientHeight: number;
	avgEntryPx: number;
	current: WindowRange;
	edgePx: number;
}

/**
 * Decide the next mounted range after a scroll event: supports incremental top/bottom edge steps
 * as well as scrollbar or programmatic jumps directly into the virtualized top or bottom spacer.
 * Returns null when the current window already covers the viewport.
 */
export function windowForScrollJump({
	count,
	scrollTop,
	scrollHeight,
	clientHeight,
	avgEntryPx,
	current,
	edgePx,
}: WindowScrollJumpInput): WindowRange | null {
	if (count <= WINDOW_MAX) return null;
	if (scrollTop <= 4 && current.start > 0) {
		return { start: 0, end: Math.min(count, WINDOW_MAX) };
	}
	const entryPx = Math.max(24, avgEntryPx);
	const topSpacerPx = current.start * entryPx;
	const bottomSpacerPx = Math.max(0, count - current.end) * entryPx;
	const renderedBottom = Math.max(topSpacerPx, scrollHeight - bottomSpacerPx);
	const inTopSpacer = current.start > 0 && scrollTop + clientHeight < topSpacerPx;
	const inBottomSpacer = current.end < count && scrollTop > renderedBottom;
	if (inTopSpacer || inBottomSpacer) {
		const centerY = scrollTop + clientHeight * 0.5;
		const center = inTopSpacer
			? Math.round((centerY / Math.max(1, topSpacerPx)) * current.start)
			: current.end + Math.round(((centerY - renderedBottom) / Math.max(1, scrollHeight - renderedBottom)) * (count - current.end));
		const start = Math.max(0, Math.min(count - WINDOW_MAX, center - Math.floor(WINDOW_MAX / 2)));
		const end = Math.min(count, start + WINDOW_MAX);
		if (start === current.start && end === current.end) return null;
		return { start, end };
	}
	if (current.start > 0 && scrollTop - topSpacerPx <= edgePx) {
		const next = shiftWindowEarlier(current, count, WINDOW_STEP);
		return next.start === current.start && next.end === current.end ? null : next;
	}
	if (current.end < count && renderedBottom - (scrollTop + clientHeight) <= edgePx) {
		const next = shiftWindowLater(current, count, WINDOW_STEP);
		return next.start === current.start && next.end === current.end ? null : next;
	}
	return null;
}

/**
 * Pick a bounded `[start, end)` window containing both `neededStart` (where the match's turn begins)
 * and `matchIndex` when a Find jump targets an entry outside the current window.
 */
export function windowForFind(count: number, neededStart: number, matchIndex: number): WindowRange {
	if (count <= WINDOW_MAX) return { start: 0, end: count };
	const paddedStart = matchIndex - neededStart < WINDOW ? Math.max(0, neededStart - WINDOW_STEP) : neededStart;
	let start = Math.max(0, Math.min(paddedStart, count - WINDOW_MAX));
	let end = Math.min(count, start + WINDOW_MAX);
	if (matchIndex >= end) {
		end = Math.min(count, matchIndex + WINDOW_STEP);
		start = Math.max(0, end - WINDOW_MAX);
	} else if (matchIndex < start) {
		start = Math.max(0, matchIndex);
		end = Math.min(count, start + WINDOW_MAX);
	}
	return { start, end };
}
