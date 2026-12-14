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
import { type Helper, transcriptHelperStates } from "../../features/panes/derive";
import { useApp } from "../../state/app";
import { useScrollFollow } from "../../ui";
import { waitingAskCalls } from "./askSeries";
import type { TranscriptMode, WorkView } from "./AssistantBlocks";
import { ThoughtChoices } from "./thoughtChoices";
import { liveLayoutEntries, transcriptLayout } from "./turns";
import { anchorRow, tailStart, WINDOW, windowOnScroll } from "./window";

/** How close to the top loads the previous window, once the reader has scrolled away from the bottom. */
export const EARLIER_TRIGGER_PX = 240;
/** How close to the bottom still counts as pinned there, so the view keeps following new content. */
export const PINNED_PX = 48;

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
	/** Records where the view is; called just before React changes the DOM for a new `start`. */
	onBefore: () => void;
}

/**
 * Calls `onBefore` just before a commit that moves the window's start changes the DOM. `getSnapshotBeforeUpdate` is
 * React's only hook between a render and its DOM changes, and it exists only on class components. The transcript's
 * layout effect compares the view after the commit with that record.
 */
export class WindowEdge extends Component<WindowEdgeProps> {
	getSnapshotBeforeUpdate(previous: Readonly<WindowEdgeProps>): null {
		if (previous.start !== this.props.start) this.props.onBefore();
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

/**
 * True while the chat is out of sight: under a page it opened or the hidden half of a narrow split (both make an
 * ancestor `inert`), or in a hidden window. Presentation animation pauses then; state keeps arriving.
 */
export function useOutOfSight(ref: RefObject<HTMLElement | null>): boolean {
	const [hidden, setHidden] = useState(false);
	useEffect(() => {
		const check = () => setHidden(document.visibilityState === "hidden" || ref.current?.closest("[inert]") != null);
		check();
		const observer = new MutationObserver(check);
		observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["inert"] });
		document.addEventListener("visibilitychange", check);
		return () => {
			observer.disconnect();
			document.removeEventListener("visibilitychange", check);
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
	const [pinnedStart, setPinnedStart] = useState<number | null>(null);
	const tail = tailStart(entriesLength);
	const start = pinnedStart === null ? tail : Math.min(pinnedStart, tail);
	const rootRef = useRef<HTMLDivElement | null>(null);
	const contentRef = useRef<HTMLDivElement | null>(null);
	const pinnedRef = useRef(true);
	const [unseen, setUnseen] = useState(false);
	const edgeRef = useRef<{ top: number; anchor: Element | undefined; offset: number } | null>(null);
	const outOfSight = useOutOfSight(rootRef);
	// Pinned to the bottom, the view follows new rows and the content column's own growth in one eased write per frame.
	const follow = useScrollFollow(rootRef, pinnedRef, {
		content: contentRef,
		threshold: PINNED_PX,
		paused: outOfSight,
		instant: inPlaceQuestion || previousInPlaceQuestion.current,
	});

	const recordEdge = () => {
		const el = rootRef.current;
		if (!el) return;
		const view = el.getBoundingClientRect();
		const rows = [...el.querySelectorAll("[data-row]")];
		const anchor = rows[anchorRow(rows.map(row => row.getBoundingClientRect()), view.top, view.bottom)];
		edgeRef.current = { top: el.scrollTop, anchor, offset: anchor ? anchor.getBoundingClientRect().top - view.top : 0 };
	};

	// Every window change mounts or drops rows above the view. Restore anchor drift after commit.
	useLayoutEffect(() => {
		const el = rootRef.current;
		const edge = edgeRef.current;
		edgeRef.current = null;
		if (!el || !edge) return;
		const drift = edge.anchor?.isConnected ? edge.anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - edge.offset : 0;
		if (Math.abs(drift) >= 0.5) el.scrollTop += drift;
		follow.shift(el.scrollTop - edge.top);
	}, [follow, start]);

	const showEarlier = () => {
		if (start > 0) setPinnedStart(Math.max(0, start - WINDOW));
	};

	const [jumps, setJumps] = useState(0);
	const jumpToEnd = useCallback(() => {
		setUnseen(false);
		setPinnedStart(null);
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
		if (pinnedRef.current) setUnseen(false);
		const move = windowOnScroll({
			wasPinned,
			pinned: pinnedRef.current,
			held: pinnedStart !== null,
			nearTop: el.scrollTop <= EARLIER_TRIGGER_PX,
		});
		if (move.release) setPinnedStart(null);
		else if (move.hold) setPinnedStart(start);
		if (move.earlier) showEarlier();
	};

	return {
		start,
		pinnedStart,
		setPinnedStart,
		rootRef,
		contentRef,
		pinnedRef,
		unseen,
		setUnseen,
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
	setPinnedStart,
	setUnseen,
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
	footer,
}: {
	rootRef: RefObject<HTMLDivElement | null>;
	pinnedRef: MutableRefObject<boolean>;
	setPinnedStart(next: number | null): void;
	setUnseen(next: boolean): void;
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
		void footer;
		const formCommit = inPlaceQuestion || previousInPlaceQuestion.current;
		previousInPlaceQuestion.current = inPlaceQuestion;
		const el = rootRef.current;
		if (!formCommit && !pinnedRef.current && el && el.scrollHeight - el.scrollTop - el.clientHeight <= 1) {
			pinnedRef.current = true;
			setPinnedStart(null);
		}
		if (!pinnedRef.current) {
			setUnseen(true);
			return;
		}
		setUnseen(false);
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
		footer,
		previousInPlaceQuestion,
		pinnedRef,
		rootRef,
		setPinnedStart,
		setUnseen,
	]);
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
	const layout = useMemo(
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
