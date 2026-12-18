import type { AssistantMessage, SessionEntry } from "@oh-my-pi/pi-wire";
import {
	Component,
	type MutableRefObject,
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { ActiveTool } from "../../collab/lib/client";
import { type EditTotals, type Helper, transcriptHelperStates } from "../../features/panes/derive";
import { useApp } from "../../state/app";
import { subscribeVisibility } from "../../state/visualSnapshot";
import { useScrollFollow } from "../../ui";
import { waitingAskCalls } from "./askSeries";
import type { TranscriptMode, WorkView } from "./AssistantBlocks";
import { ThoughtChoices } from "./thoughtChoices";
import { sameEditTotals } from "./TurnSummary";
import { liveLayoutEntries, transcriptLayout } from "./turns";
import {
	anchorRow,
	clampWindowRange,
	shiftWindowEarlier,
	tailStart,
	WINDOW,
	WINDOW_MAX,
	windowForScrollJump,
	windowOnScroll,
	type WindowRange,
} from "./window";

/** How close to the top loads the previous window, once the reader has scrolled away from the bottom. */
export const EARLIER_TRIGGER_PX = 240;
/** How close to the bottom still counts as pinned there, so the view keeps following new content. */
export const PINNED_PX = 48;
const DEFAULT_ENTRY_PX = 96;
const MIN_CALIBRATED_ENTRY_PX = 48;
const MAX_CALIBRATED_ENTRY_PX = 200;

export class BoundedMap<K, V> extends Map<K, V> {
	readonly #limit: number;
	constructor(limit: number) {
		super();
		this.#limit = limit;
	}
	override set(key: K, value: V): this {
		if (super.has(key)) super.delete(key);
		super.set(key, value);
		while (this.size > this.#limit) {
			const oldest = this.keys().next().value;
			if (oldest === undefined) break;
			super.delete(oldest);
		}
		return this;
	}
}

interface WindowEdgeProps {
	start: number;
	end: number;
	topSpacerPx?: number;
	/** Records where the view is; called just before React changes the DOM for a new window range. */
	onBefore: () => void;
}

/**
 * Calls `onBefore` just before a commit that moves the window's start or end changes the DOM. `getSnapshotBeforeUpdate` is
 * React's only hook between a render and its DOM changes, and it exists only on class components. The transcript's
 * layout effect compares the view after the commit with that record.
 */
export class WindowEdge extends Component<WindowEdgeProps> {
	getSnapshotBeforeUpdate(previous: Readonly<WindowEdgeProps>): null {
		if (previous.start !== this.props.start || previous.end !== this.props.end || previous.topSpacerPx !== this.props.topSpacerPx) {
			this.props.onBefore();
		}
		return null;
	}

	/** React requires it beside `getSnapshotBeforeUpdate`; the transcript's layout effect does the work. */
	componentDidUpdate(): void {}

	render(): null {
		return null;
	}
}

/** What the previous commit showed, so a render can tell newly arrived rows from history. */
export interface Arrivals {
	/** The transcript had loaded (messages or the empty state) at the previous commit. Until then nothing rises. */
	armed: boolean;
	seen: ReadonlySet<string>;
	/** A reply was streaming at the previous commit; its saved entry replaces the stream row in place. */
	streamed: boolean;
}

const inertListeners = new Set<() => void>();
let inertObserver: MutationObserver | null = null;

function notifyInertChange(): void {
	for (const listener of [...inertListeners]) listener();
}

function subscribeInert(listener: () => void): () => void {
	inertListeners.add(listener);
	if (!inertObserver && typeof MutationObserver !== "undefined" && typeof document !== "undefined" && document.body) {
		inertObserver = new MutationObserver(notifyInertChange);
		inertObserver.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["inert"] });
	}
	return () => {
		inertListeners.delete(listener);
		if (inertListeners.size === 0 && inertObserver) {
			inertObserver.disconnect();
			inertObserver = null;
		}
	};
}

/**
 * True while the chat is out of sight: under a page it opened or the hidden half of a narrow split (both make an
 * ancestor `inert`), or in a hidden window. Presentation animation pauses then; state keeps arriving.
 */
export function useOutOfSight(ref: RefObject<HTMLElement | null>): boolean {
	const [hidden, setHidden] = useState(false);
	useEffect(() => {
		const check = () => setHidden(document.visibilityState === "hidden" || ref.current?.closest("[inert]") != null);
		check();
		const offInert = subscribeInert(check);
		const offVisibility = subscribeVisibility(check);
		return () => {
			offInert();
			offVisibility();
		};
	}, [ref]);
	return hidden;
}

/** Ids the reader is using, with a stable toggle that leaves the set as it is when nothing changes. */
export function useHeldSet(): [ReadonlySet<string>, (id: string, engaged: boolean) => void] {
	const [held, setHeld] = useState<ReadonlySet<string>>(() => new Set());
	const toggle = useCallback((id: string, engaged: boolean) => {
		setHeld(current => {
			if (current.has(id) === engaged) return current;
			const next = new Set(current);
			if (engaged) next.add(id);
			else next.delete(id);
			return next;
		});
	}, []);
	return [held, toggle];
}

export function useTranscriptScrollAnchor({
	entriesLength,
	inPlaceQuestion,
	previousInPlaceQuestion,
	onSent,
}: {
	entriesLength: number;
	inPlaceQuestion: boolean;
	previousInPlaceQuestion: MutableRefObject<boolean>;
	onSent?: (listener: () => void) => () => void;
}) {
	const [pinnedRange, setPinnedRange] = useState<WindowRange | null>(null);
	const tail = tailStart(entriesLength);
	const clamped = pinnedRange === null ? null : clampWindowRange(pinnedRange, entriesLength);
	const start = clamped ? clamped.start : tail;
	const end = clamped ? clamped.end : entriesLength;
	const rootRef = useRef<HTMLDivElement | null>(null);
	const contentRef = useRef<HTMLDivElement | null>(null);
	const pinnedRef = useRef(true);
	const [unseen, setUnseen] = useState(false);
	const [scrolledUp, setScrolledUp] = useState(false);
	const [avgEntryPx, setAvgEntryPx] = useState(DEFAULT_ENTRY_PX);
	const calibratedRef = useRef(false);
	const jumpToTopRef = useRef(false);
	const jumpTargetRatioRef = useRef<number | null>(null);
	const edgeRef = useRef<{ top: number; anchor: Element | undefined; offset: number } | null>(null);
	const outOfSight = useOutOfSight(rootRef);
	// Pinned to the bottom, the view follows new rows and the content column's own growth in one eased write per frame.
	const follow = useScrollFollow(rootRef, pinnedRef, {
		content: contentRef,
		threshold: PINNED_PX,
		paused: outOfSight,
		instant: inPlaceQuestion || previousInPlaceQuestion.current,
	});

	useLayoutEffect(() => {
		if (calibratedRef.current) return;
		const el = rootRef.current;
		const count = end - start;
		if (!el || el.clientHeight <= 0 || count <= 0) return;
		const rows = el.querySelectorAll<HTMLElement>("[data-row]");
		if (rows.length === 0) return;
		const first = rows[0]!.getBoundingClientRect();
		const last = rows[rows.length - 1]!.getBoundingClientRect();
		const span = last.bottom - first.top;
		if (span <= 0) return;
		calibratedRef.current = true;
		const measured = Math.round(Math.min(MAX_CALIBRATED_ENTRY_PX, Math.max(MIN_CALIBRATED_ENTRY_PX, (span + 24) / count)));
		if (start > 0 && Math.abs(measured - avgEntryPx) >= 8) setAvgEntryPx(measured);
	}, [start, end, avgEntryPx]);

	const topSpacerPx = start > 0 ? start * avgEntryPx : 0;
	const bottomSpacerPx = end < entriesLength ? (entriesLength - end) * avgEntryPx : 0;

	const recordEdge = () => {
		const el = rootRef.current;
		if (!el) return;
		const view = el.getBoundingClientRect();
		const rows = [...el.querySelectorAll("[data-row]")];
		const anchor = rows[anchorRow(rows.map(row => row.getBoundingClientRect()), view.top, view.bottom)];
		edgeRef.current = { top: el.scrollTop, anchor, offset: anchor ? anchor.getBoundingClientRect().top - view.top : 0 };
	};

	// Every window change or spacer calibration shifts rows above the view. Restore anchor drift or land on spacer jump target.
	useLayoutEffect(() => {
		const el = rootRef.current;
		const edge = edgeRef.current;
		edgeRef.current = null;
		const windowSpan = end - start;
		const jumpRatio = jumpTargetRatioRef.current;
		jumpTargetRatioRef.current = null;
		if (jumpToTopRef.current && start === 0) {
			jumpToTopRef.current = false;
			if (el) {
				el.scrollTop = 0;
				follow.shift(edge ? el.scrollTop - edge.top : 0);
			}
			return;
		}
		jumpToTopRef.current = false;
		if (!el || !edge) return;
		if (edge.anchor?.isConnected) {
			const drift = edge.anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - edge.offset;
			if (Math.abs(drift) >= 0.5) el.scrollTop += drift;
			follow.shift(el.scrollTop - edge.top);
			return;
		}
		if (jumpRatio !== null && windowSpan > 0) {
			const rows = el.querySelectorAll<HTMLElement>("[data-row]");
			const targetRow = rows.length > 0 ? rows[Math.min(rows.length - 1, Math.max(0, Math.round(jumpRatio * (rows.length - 1))))] : undefined;
			if (targetRow) {
				const viewRect = el.getBoundingClientRect();
				const rowRect = targetRow.getBoundingClientRect();
				const rowTop = rowRect.top - viewRect.top + el.scrollTop;
				const rawTop = rowTop - Math.max(0, (el.clientHeight - rowRect.height) * 0.5);
				const minTop = start > 0 ? Math.min(topSpacerPx, rowTop) : 0;
				el.scrollTop = Math.min(Math.max(0, el.scrollHeight - el.clientHeight), Math.max(minTop, rawTop));
				follow.shift(el.scrollTop - edge.top);
				return;
			}
		}
		follow.shift(el.scrollTop - edge.top);
	}, [follow, start, end, topSpacerPx]);

	const showEarlier = () => {
		if (start > 0) setPinnedRange(shiftWindowEarlier({ start, end }, entriesLength, WINDOW));
	};

	const [jumps, setJumps] = useState(0);
	const jumpToEnd = useCallback(() => {
		setUnseen(false);
		setScrolledUp(false);
		setPinnedRange(null);
		setJumps(count => count + 1);
	}, []);
	useLayoutEffect(() => {
		if (jumps > 0) follow.jumpToEnd();
	}, [follow, jumps]);
	useEffect(() => onSent?.(jumpToEnd), [onSent, jumpToEnd]);

	const handleScroll = () => {
		const el = rootRef.current;
		if (!el) return;
		const wasPinned = pinnedRef.current;
		follow.onScroll();
		const atEnd = end >= entriesLength;
		if (atEnd && pinnedRef.current) setUnseen(false);
		const awayFromBottom = !atEnd || el.scrollHeight - el.scrollTop - el.clientHeight > PINNED_PX;
		setScrolledUp(awayFromBottom);
		if (entriesLength <= WINDOW_MAX) {
			const move = windowOnScroll({
				wasPinned,
				pinned: pinnedRef.current,
				held: pinnedRange !== null,
				nearTop: el.scrollTop <= EARLIER_TRIGGER_PX,
			});
			if (move.release) setPinnedRange(null);
			else if (move.hold) setPinnedRange({ start, end });
			if (move.earlier) showEarlier();
			return;
		}
		if (pinnedRef.current && (atEnd ? !wasPinned && pinnedRange !== null : el.scrollHeight - el.scrollTop - el.clientHeight <= PINNED_PX)) {
			setUnseen(false);
			setPinnedRange(null);
			return;
		}
		if (pinnedRef.current && wasPinned && pinnedRange === null) {
			return;
		}
		const next = windowForScrollJump({
			count: entriesLength,
			scrollTop: el.scrollTop,
			scrollHeight: el.scrollHeight,
			clientHeight: el.clientHeight,
			avgEntryPx,
			current: { start, end },
			edgePx: EARLIER_TRIGGER_PX,
		});
		if (next) {
			if (el.scrollTop <= 4 && next.start === 0) {
				jumpToTopRef.current = true;
				jumpTargetRatioRef.current = null;
			} else if (next.end <= start || next.start >= end) {
				const entryPx = Math.max(24, avgEntryPx);
				const curTopSpacerPx = start * entryPx;
				const curBottomSpacerPx = Math.max(0, entriesLength - end) * entryPx;
				const renderedBottom = Math.max(curTopSpacerPx, el.scrollHeight - curBottomSpacerPx);
				const centerY = el.scrollTop + el.clientHeight * 0.5;
				const center =
					start > 0 && el.scrollTop + el.clientHeight < curTopSpacerPx
						? Math.round((centerY / Math.max(1, curTopSpacerPx)) * start)
						: end + Math.round(((centerY - renderedBottom) / Math.max(1, el.scrollHeight - renderedBottom)) * (entriesLength - end));
				jumpTargetRatioRef.current = Math.min(1, Math.max(0, (center - next.start) / Math.max(1, next.end - next.start)));
			} else {
				jumpTargetRatioRef.current = null;
			}
			setPinnedRange(next);
		} else if (pinnedRange === null && !pinnedRef.current) {
			setPinnedRange({ start, end });
		}
	};

	return {
		start,
		end,
		topSpacerPx,
		bottomSpacerPx,
		pinnedRange,
		setPinnedRange,
		rootRef,
		contentRef,
		pinnedRef,
		unseen,
		setUnseen,
		scrolledUp,
		setScrolledUp,
		outOfSight,
		follow,
		recordEdge,
		showEarlier,
		jumpToEnd,
		handleScroll,
	};
}

export function useTranscriptTailFollow({
	rootRef,
	pinnedRef,
	end,
	entriesLength,
	setPinnedRange,
	setUnseen,
	setScrolledUp,
	follow,
	inPlaceQuestion,
	previousInPlaceQuestion,
	loaded,
	entries,
	stream,
	activeTools,
	pendingQuestion,
	working,
	tspNotices,
	localRuns,
	btwAsides,
	footer,
}: {
	rootRef: RefObject<HTMLDivElement | null>;
	pinnedRef: MutableRefObject<boolean>;
	end: number;
	entriesLength: number;
	setPinnedRange(next: WindowRange | null): void;
	setUnseen(next: boolean): void;
	setScrolledUp(next: boolean): void;
	follow: ReturnType<typeof useScrollFollow>;
	inPlaceQuestion: boolean;
	previousInPlaceQuestion: MutableRefObject<boolean>;
	loaded: boolean;
	entries: unknown;
	stream: unknown;
	activeTools: unknown;
	pendingQuestion: unknown;
	working: boolean;
	tspNotices: unknown;
	localRuns: unknown;
	btwAsides?: unknown;
	footer: unknown;
}) {
	const settledRef = useRef(false);
	useLayoutEffect(() => {
		void entries;
		void stream;
		void activeTools;
		void pendingQuestion;
		void working;
		void tspNotices;
		void localRuns;
		void btwAsides;
		void footer;
		const formCommit = inPlaceQuestion || previousInPlaceQuestion.current;
		previousInPlaceQuestion.current = inPlaceQuestion;
		const el = rootRef.current;
		if (!formCommit && !pinnedRef.current && end >= entriesLength && el && el.scrollHeight - el.scrollTop - el.clientHeight <= 1) {
			pinnedRef.current = true;
			setPinnedRange(null);
		}
		if (!pinnedRef.current) {
			setUnseen(true);
			return;
		}
		setUnseen(false);
		setScrolledUp(false);
		if (settledRef.current) {
			if (formCommit) follow.snap();
			else follow.follow();
		} else {
			follow.snap();
			settledRef.current = loaded;
		}
	}, [
		follow,
		loaded,
		entries,
		stream,
		activeTools,
		pendingQuestion,
		inPlaceQuestion,
		working,
		tspNotices,
		localRuns,
		btwAsides,
		footer,
		end,
		entriesLength,
		previousInPlaceQuestion,
		pinnedRef,
		rootRef,
		setPinnedRange,
		setUnseen,
		setScrolledUp,
	]);
}

function stabilizeSummaries(
	previous: ReadonlyMap<string, EditTotals>,
	next: ReadonlyMap<string, EditTotals>,
): ReadonlyMap<string, EditTotals> {
	if (previous === next || (previous.size === 0 && next.size === 0)) return previous.size === 0 ? previous : next;
	let changed = previous.size !== next.size;
	const merged = new Map<string, EditTotals>();
	for (const [id, totals] of next) {
		const prev = previous.get(id);
		if (prev && sameEditTotals(prev, totals)) {
			merged.set(id, prev);
		} else {
			changed = true;
			merged.set(id, totals);
		}
	}
	return changed ? merged : previous;
}

export function useTranscriptWorkView({
	entries,
	stream,
	tailMessage,
	working,
	mode,
	projectPath,
	home,
	activeTools,
	start,
	armed,
	helpers,
	pinned,
	helpersMayRun,
	synchronizing,
	onHelper,
}: {
	entries: readonly SessionEntry[];
	stream: AssistantMessage | null;
	tailMessage: AssistantMessage | null;
	working: boolean;
	mode: TranscriptMode;
	projectPath: string;
	home: string | null;
	activeTools: ReadonlyMap<string, ActiveTool>;
	start: number;
	armed: boolean;
	helpers: ReadonlyMap<string, readonly Helper[]>;
	pinned: ReadonlySet<string>;
	helpersMayRun: boolean;
	synchronizing: boolean;
	onHelper?: (helper: Helper) => void;
}) {
	const live = working || stream !== null;
	const grouped = mode === "normal";
	const laidOut = useMemo(() => liveLayoutEntries(entries, stream, tailMessage, grouped), [entries, stream, tailMessage, grouped]);
	const [heldRows, hold] = useHeldSet();
	const [heldGroups, holdGroup] = useHeldSet();
	const [openGroups] = useState(() => new BoundedMap<string, boolean>(500));
	const [thoughts] = useState(() => new ThoughtChoices());
	const prevSummariesRef = useRef<ReadonlyMap<string, EditTotals>>(new Map());
	const rawLayout = useMemo(
		() =>
			transcriptLayout(laidOut, {
				live,
				group: grouped,
				context: { cwd: projectPath, home },
				active: activeTools,
				from: start,
				hold: heldRows,
				holdGroups: heldGroups,
			}),
		[laidOut, live, grouped, projectPath, home, start, heldRows, heldGroups, activeTools],
	);
	const layout = useMemo(() => {
		const summaries = stabilizeSummaries(prevSummariesRef.current, rawLayout.summaries);
		return summaries === rawLayout.summaries ? rawLayout : { ...rawLayout, summaries };
	}, [rawLayout]);
	useEffect(() => {
		prevSummariesRef.current = layout.summaries;
	}, [layout.summaries]);
	const shownWorkRef = useRef<{ live: boolean; grouped: boolean; start: number; keys: ReadonlySet<string> } | null>(null);
	const shownWork = shownWorkRef.current;
	const workKeys = useMemo(() => {
		const keys = new Set<string>();
		for (const entryLayout of layout.entries.values()) for (const plan of entryLayout.groups.values()) keys.add(plan.key);
		for (const id of layout.summaries.keys()) keys.add(`summary:${id}`);
		return keys;
	}, [layout]);
	const forming = useMemo(() => {
		const keys = new Set<string>();
		const sameView = shownWork !== null && shownWork.grouped === grouped && shownWork.start === start;
		if (sameView && (shownWork.live || live) && armed) for (const key of workKeys) if (!shownWork.keys.has(key)) keys.add(key);
		return keys;
	}, [workKeys, shownWork, live, grouped, start, armed]);
	useEffect(() => {
		shownWorkRef.current = { live, grouped, start, keys: workKeys };
	}, [live, grouped, start, workKeys]);

	const liveThinking = useApp(state => state.prefs?.liveThinking ?? true);
	const recorded = useMemo(() => transcriptHelperStates(entries), [entries]);
	const waitingAsks = useMemo(() => waitingAskCalls(entries, working), [entries, working]);
	const work = useMemo(
		(): WorkView => ({
			layout,
			arriving: forming,
			openGroups,
			thoughts,
			helpers,
			pinned,
			recorded,
			ompRunning: helpersMayRun,
			waitingAsks,
			hold,
			holdGroup,
			synchronizing,
			onHelper,
		}),
		[layout, forming, openGroups, thoughts, helpers, pinned, recorded, helpersMayRun, waitingAsks, hold, holdGroup, synchronizing, onHelper],
	);
	return { layout, forming, liveThinking, work };
}
