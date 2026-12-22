/**
 * The chat transcript (DESIGN §3.5, §4.6). Pairing and windowing follow omp's own collab-web
 * Transcript; tail-follow, pacing and presentation are visual-omp's.
 */
import type { AssistantMessage, SessionEntry, ToolResultMessage } from "@oh-my-pi/pi-wire";
import { ArrowDown } from "@phosphor-icons/react";
import type { TspHostSnapshot } from "@shared/tsp-host";
import { AnimatePresence, motion } from "motion/react";
import { type KeyboardEvent, type MouseEvent, memo, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ActiveTool } from "../../collab/lib/client";
import { continuesAssistantModel, modelFallbacks } from "../../collab/lib/modelFallback";
import { type Helper, helpersByCall, helpersMayRun as mayRunHelpers, type MadeFiles, stabilizeHelpersByCall } from "../../features/panes/derive";
import { openInFiles } from "../../features/panes/files-store";
import { openHelper } from "../../features/panes/helperFocus";
import { useChatOutputs } from "../../features/panes/outputs-store";
import { usePinnedHelpers } from "../../features/panes/pinnedHelpers";
import { useCanonicalProjectPath } from "../../features/projects/folders/canonical";
import { useHomeDir } from "../../features/projects/folders/homeDir";
import { type CommandResultRecord, dismissCommandResult, placeResults, roomKey, useCommandResults } from "../../features/session-tools/results";
import { LiveShellProvider } from "../../features/shell-visualization/context";
import { ObservedShellProvider, type ObservedShellStore } from "../../features/shell-visualization/observed";
import { getCommand } from "../../registry/commands";
import { chatSlots } from "../../registry/slots";
import { liveGuest, type SessionController, type SessionView } from "../../state/session";
import { placeTspNotices, type TspNotice } from "../../state/tsp/notices";
import { useTspSelection } from "../../state/tsp/useTsp";
import { useVisualSnapshot } from "../../state/visualSnapshot";
import { copyCode } from "../../transcript/Markdown";
import { Button, cn, duration, ease, Rise, spring, toast } from "../../ui";
import { TargetContextMenu } from "../../ui/TargetContextMenu";
import { useDisplayedEntries } from "../branch";
import { useContinueAction } from "../ContinueAction";
import { AssistantBlocks, AssistantHeader, type TranscriptMode } from "./AssistantBlocks";
import { FileRefContext, toolBasesByReply } from "./fileRefScope";
import { findMatchGroup, type FindRevealTarget, rowFindTarget } from "./find";
import { useTranscriptFind } from "./findStore";
import { type BtwAsideProjection, placeBtwAsides, type PlacedBtwAside, projectBtwAsides, sameBtwAsideSlice, selectBtwAsideSlice } from "./btwAsides";
import { BtwAsideRows } from "./BtwAsideRows";
import { nativeRuns, type RunProjection, sameUserRunSlice, selectUserRunSlice } from "./localRuns";
import { NativeRunRows } from "./NativeRunRows";
import { type Playout, PlayoutPaused, PlayoutRegistry, synchronizedStream as streamNeedsSync } from "./pace";
import { parseLiveTranscript } from "./notices";
import { usePendingQuestion } from "./QuestionCard";
import { ReplyAnnouncer } from "./ReplyAnnouncer";
import { isExecutionMessage } from "./RunRow";
import { SavedToolOutputContext } from "./savedBashOutput";
import { TranscriptFindBar } from "./TranscriptFindBar";
import { buildTranscriptRows, EmptyChat, renderNoticeRows, renderResultRows } from "./TranscriptRow";
import { TranscriptTime } from "./TranscriptTime";
import {
	type Arrivals,
	BoundedMap,
	useTranscriptScrollAnchor,
	useTranscriptTailFollow,
	useTranscriptWorkView,
	WindowEdge,
} from "./transcriptWindow";
import { replyText, STREAM_ENTRY, TAIL_ENTRY, turnFiles, unsavedToolsMessage } from "./turns";
import { useTranscriptFindJump, useTranscriptFindState } from "./useTranscriptFindState";
import "./transcript.css";

export { AssistantBlocks, type TranscriptMode } from "./AssistantBlocks";

const EMPTY_TOOLS: ReadonlyMap<string, ActiveTool> = new Map();
const noopSubscribe = () => () => {};
const nullSnapshot = (): SessionView | null => null;
const NO_HELPERS: ReadonlyMap<string, readonly Helper[]> = new Map();
const NO_PINNED: ReadonlySet<string> = new Set();
const NO_RESULTS: readonly CommandResultRecord[] = [];
const NO_NOTICES: readonly TspNotice[] = [];
const NO_RUNS: RunProjection["runs"] = [];
const NO_BTW_ASIDES: readonly PlacedBtwAside[] = [];

export interface TranscriptProps {
	session: SessionController;
	view?: SessionView;
	mode: TranscriptMode;
}

interface TranscriptScope {
	tabId: string;
	projectPath: string;
}

/** File-backed conversations share the chat renderer without acquiring its controller, host or input actions. */
export interface TranscriptBodyProps {
	scope: TranscriptScope;
	sessionFile?: string | null;
	outputIdentity?: string;
	entries: readonly SessionEntry[];
	mode: TranscriptMode;
	working?: boolean;
	stream?: AssistantMessage | null;
	streamDone?: boolean;
	activeTools?: ReadonlyMap<string, ActiveTool>;
	phase?: string | null;
	ready: boolean;
	identity: string;
	helpers?: ReadonlyMap<string, readonly Helper[]>;
	pinned?: ReadonlySet<string>;
	helpersMayRun?: boolean;
	commandResults?: readonly CommandResultRecord[];
	room?: string | null;
	tspNotices?: readonly TspNotice[];
	localRuns?: RunProjection["runs"];
	btwAsides?: readonly PlacedBtwAside[];
	pendingQuestion?: { key: string; node: ReactNode; inPlace?: boolean } | null;
	footer?: ReactNode;
	emptyState?: ReactNode;
	onCommand?: (command: string, entryId: string) => void;
	onSent?: (listener: () => void) => () => void;
	onDismissResult?: (id: string) => void;
	renderUser?: (entry: SessionEntry) => ReactNode;
	made?: MadeFiles;
	onHelper?: (helper: Helper) => void;
	readOnly?: boolean;
	onRetry?: (entryId: string) => void;
	onScheduleReset?: () => void;
	retryingEntryId?: string | null;
	lastInterruptedId?: string | null;
	onContinue?: () => void;
	continueDisabled?: boolean;
	continuePending?: boolean;
	/** Enable Find in chat (`useTranscriptFind`) for the primary chat transcript only. */
	findEnabled?: boolean;
}

export const Transcript = memo(function Transcript({ session, view: viewProp, mode }: TranscriptProps): ReactNode {
	const { t } = useTranslation("chat");
	const subscribed = useVisualSnapshot(viewProp !== undefined ? noopSubscribe : session.subscribe, viewProp !== undefined ? nullSnapshot : session.getSnapshot);
	const view = viewProp ?? subscribed!;
	const allSlots = chatSlots.use();
	const footer = useMemo(
		() => allSlots.filter(slot => slot.placement === "transcriptEnd").map(slot => <slot.component key={slot.id} session={session} />),
		[allSlots, session],
	);
	const guest = liveGuest(view);
	const entries = useDisplayedEntries(view);
	const tspHost = view.host;
	const tspHostId = tspHost?.hostId ?? null;
	const tspGeneration = tspHost?.generation;
	const selectUserRuns = useCallback(
		(snapshot: TspHostSnapshot | null) => selectUserRunSlice(snapshot, tspHostId, tspGeneration),
		[tspHostId, tspGeneration],
	);
	const userRunSlice = useTspSelection(tspHostId, selectUserRuns, sameUserRunSlice);
	const previousRuns = useRef<RunProjection | undefined>(undefined);
	const runProjection = useMemo(() => nativeRuns(userRunSlice, entries, previousRuns.current), [userRunSlice, entries]);
	useLayoutEffect(() => {
		previousRuns.current = runProjection;
	}, [runProjection]);
	const selectBtwAsides = useCallback(
		(snapshot: TspHostSnapshot | null) => selectBtwAsideSlice(snapshot, tspHostId, tspGeneration),
		[tspHostId, tspGeneration],
	);
	const btwAsideSlice = useTspSelection(tspHostId, selectBtwAsides, sameBtwAsideSlice);
	const previousBtwAsides = useRef<BtwAsideProjection | undefined>(undefined);
	const btwAsideProjection = useMemo(() => projectBtwAsides(btwAsideSlice, entries, previousBtwAsides.current), [btwAsideSlice, entries]);
	useLayoutEffect(() => {
		previousBtwAsides.current = btwAsideProjection;
	}, [btwAsideProjection]);
	const pendingQuestion = usePendingQuestion(session, guest?.uiRequest ?? null);
	const commandResults = useCommandResults(session);
	const tspNotices = useVisualSnapshot(session.tspNotices.subscribe, session.tspNotices.getSnapshot);
	const outputs = useChatOutputs(session, view);
	const agents = guest?.agents;
	const progress = guest?.progress;
	const lifecycle = guest?.lifecycle;
	const helpersMayRun = mayRunHelpers(view);
	const prevHelpersRef = useRef<ReadonlyMap<string, readonly Helper[]>>(NO_HELPERS);
	const rawHelpers = useMemo(
		() => helpersByCall(agents && progress && lifecycle ? { agents, progress, lifecycle } : null, helpersMayRun),
		[agents, progress, lifecycle, helpersMayRun],
	);
	const helpers = useMemo(() => stabilizeHelpersByCall(prevHelpersRef.current, rawHelpers), [rawHelpers]);
	useEffect(() => {
		prevHelpersRef.current = helpers;
	}, [helpers]);
	const pinned = usePinnedHelpers(view).ids;
	const onSent = useCallback((listener: () => void) => session.onEvent(event => { if (event.kind === "sent") listener(); }), [session]);
	useEffect(() => session.onEvent(event => { if (event.kind === "disposed") useTranscriptFind.getState().close(session.tabId); }), [session]);
	const onCommand = useCallback((id: string, entryId: string) => { void getCommand(id)?.run({ session, projectPath: session.projectPath, entryId }); }, [session]);
	const [retrying, setRetrying] = useState<{ entryId: string; submitting: boolean } | null>(null);
	const retryingRef = useRef<{ entryId: string; submitting: boolean } | null>(null);
	const sawWorkingForRetryRef = useRef(false);
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => { mountedRef.current = false; };
	}, []);
	retryingRef.current = retrying;
	useEffect(() => {
		if (!retrying) {
			sawWorkingForRetryRef.current = false;
			return;
		}
		if (view.working) {
			sawWorkingForRetryRef.current = true;
			return;
		}
		if (retrying.submitting) return;
		if (sawWorkingForRetryRef.current) {
			setRetrying(null);
			return;
		}
		const timer = setTimeout(() => { setRetrying(current => (current === retrying ? null : current)); }, 1500);
		return () => clearTimeout(timer);
	}, [view.working, retrying]);
	const onRetry = useCallback((entryId: string) => {
		const current = session.getSnapshot();
		if (current.working || current.readOnly || retryingRef.current) return;
		const next = { entryId, submitting: true };
		retryingRef.current = next;
		sawWorkingForRetryRef.current = false;
		setRetrying(next);
		session.noteSent();
		void session.command("/retry").then(
			() => {
				if (!mountedRef.current) return;
				setRetrying(state => (state?.entryId === entryId ? { entryId, submitting: false } : state));
			},
			error => {
				if (mountedRef.current) setRetrying(null);
				void import("../../features/session-tools/drive").then(({ reportFailure }) => reportFailure(error));
			},
		);
	}, [session]);
	const onScheduleReset = useCallback(() => {
		const current = session.getSnapshot();
		if (current.working || current.readOnly) return;
		session.noteSent();
		void session.command("/schedule reset").then(() => {
			toast({ message: t("retryWhenLimitResetsScheduled") });
		}).catch(error => {
			void import("../../features/session-tools/drive").then(({ reportFailure }) => reportFailure(error));
		});
	}, [session, t]);
	const continueAction = useContinueAction(session);
	const lastInterruptedId = useMemo(() => {
		if (view.working || view.readOnly || !continueAction.supported) return null;
		for (let index = entries.length - 1; index >= 0; index--) {
			const entry = entries[index]!;
			if (entry.type !== "message") continue;
			return entry.message.role === "assistant" && entry.message.stopReason === "aborted" ? entry.id : null;
		}
		return null;
	}, [entries, view.working, view.readOnly, continueAction.supported]);
	const onContinue = useCallback(() => { void continueAction.run(); }, [continueAction.run]);
	const onDismissResult = useCallback((id: string) => dismissCommandResult(session, id), [session]);
	const onHelper = useCallback((helper: Helper) => openHelper(session, helper), [session]);
	const showEmpty = view.mode === "live" || (view.mode === "starting" && !view.history);
	const emptyState = useMemo(() => (showEmpty ? <EmptyChat session={session} /> : null), [showEmpty, session]);
	const observedIdentity = JSON.stringify([view.host?.hostId, view.host?.generation, guest?.header?.id, view.displayLeaf]);
	const observedStore = useMemo<ObservedShellStore>(() => {
		const hostId = view.host?.hostId;
		const generation = view.host?.generation;
		const sessionId = guest?.header?.id;
		const leaf = view.displayLeaf;
		return {
			subscribe: session.subscribe,
			getSnapshot: () => {
				const current = session.getSnapshot();
				return current.mode === "live" &&
					current.guest?.phase === "live" &&
					current.host?.hostId === hostId &&
					current.host?.generation === generation &&
					current.guest.header?.id === sessionId &&
					current.displayLeaf === leaf
					? current.guest
					: null;
			},
		};
	}, [session, view.host?.hostId, view.host?.generation, guest?.header?.id, view.displayLeaf]);
	const body = (
		<TranscriptBody
			scope={session} entries={entries} mode={mode} working={view.working} sessionFile={session.sessionFile}
			outputIdentity={`${view.host?.hostId ?? ""}:${view.host?.generation ?? ""}:${view.guest?.header?.id ?? view.history?.header?.id ?? session.tabId}`}
			stream={guest?.stream ?? null} streamDone={view.guest?.streamDone ?? true} activeTools={guest?.activeTools ?? EMPTY_TOOLS}
			phase={view.guest?.phase} ready={view.guest ? view.guest.phase === "live" && view.guest.loading === null : view.history !== null}
			identity={`${view.guest?.header?.id ?? view.history?.header?.id ?? session.tabId}:${view.displayLeaf ?? ""}`}
			helpers={helpers} pinned={pinned} helpersMayRun={helpersMayRun} commandResults={commandResults} room={roomKey(view)}
			tspNotices={tspNotices} made={outputs?.made} localRuns={runProjection.runs} btwAsides={btwAsideProjection.items} pendingQuestion={pendingQuestion}
			footer={footer} emptyState={emptyState} onSent={onSent} onCommand={onCommand} onDismissResult={onDismissResult}
			onHelper={onHelper} readOnly={view.readOnly} onRetry={onRetry} onScheduleReset={onScheduleReset}
			retryingEntryId={retrying?.entryId ?? null}
			lastInterruptedId={lastInterruptedId}
			onContinue={continueAction.supported ? onContinue : undefined}
			continueDisabled={!continueAction.eligible || continueAction.pending}
			continuePending={continueAction.pending}
			findEnabled
		/>
	);
	const observedBody = view.mode === "live" && guest?.phase === "live"
		? <ObservedShellProvider store={observedStore} identity={observedIdentity} cwd={session.projectPath}>{body}</ObservedShellProvider>
		: body;
	return tspHost && tspHost.tspEpoch !== undefined && view.mode === "live" && view.guest?.phase === "live"
		? <LiveShellProvider hostId={tspHost.hostId} generation={tspHost.generation} epoch={tspHost.tspEpoch} readOnly={view.readOnly}>{observedBody}</LiveShellProvider>
		: observedBody;
});

export function TranscriptBody({
	scope, sessionFile = null, outputIdentity, entries, mode, working = false, stream = null, streamDone = true,
	activeTools = EMPTY_TOOLS, phase = null, ready, identity, helpers = NO_HELPERS, pinned = NO_PINNED,
	helpersMayRun = false, commandResults = NO_RESULTS, room = "", tspNotices = NO_NOTICES, localRuns = NO_RUNS,
	btwAsides = NO_BTW_ASIDES,
	made, pendingQuestion = null, footer, emptyState, onCommand, onSent, onDismissResult, renderUser, onHelper,
	readOnly = false, onRetry, onScheduleReset, retryingEntryId = null, lastInterruptedId = null, onContinue, continueDisabled = false, continuePending = false, findEnabled = false,
}: TranscriptBodyProps): ReactNode {
	const { t } = useTranslation("chat");
	const inPlaceQuestion = pendingQuestion?.inPlace === true;
	const previousInPlaceQuestion = useRef(false);
	const {
		start, end, topSpacerPx, bottomSpacerPx, pinnedRange, setPinnedRange, rootRef, contentRef, pinnedRef, unseen, setUnseen, scrolledUp, setScrolledUp,
		outOfSight, follow, recordEdge, showEarlier, jumpToEnd, handleScroll,
	} = useTranscriptScrollAnchor({ entriesLength: entries.length, inPlaceQuestion, previousInPlaceQuestion, onSent });

	const {
		findFocusNonce, findOpen, findQuery, findFilter, findMatches, activeFindIndex, activeFindMatch,
		findJumpNonce, pendingJumpRef, onFindQueryChange, onFindFilterChange, stepFind, closeFind,
	} = useTranscriptFindState({ tabId: scope.tabId, findEnabled, identity, entries, verbose: mode === "verbose" });

	const savedOutputScope = useMemo(() => ({ file: sessionFile, identity: outputIdentity ?? identity }), [sessionFile, outputIdentity, identity]);
	const fallbacks = useMemo(() => modelFallbacks(entries), [entries]);
	const replyFiles = useMemo(() => turnFiles(entries, { cwd: scope.projectPath, home: "~", platform: window.vomp.platform }, made, stream), [entries, scope.projectPath, made, stream?.timestamp]);

	const previousGuestPhase = useRef<string | null>(null);
	const synchronized = stream !== null && streamNeedsSync(phase, previousGuestPhase.current);
	useEffect(() => {
		previousGuestPhase.current = phase;
	}, [phase]);

	const visible = useMemo(() => entries.slice(start, end), [entries, start, end]);
	const visibleEntryIds = useMemo(() => new Set(visible.map(entry => entry.id)), [visible]);
	const initialSeenUser = useMemo(() => {
		for (let i = 0; i < start; i++) {
			const entry = entries[i];
			if (!entry) continue;
			if ((entry.type === "message" && entry.message.role === "user") || (entry.type === "custom_message" && (entry.customType === "collab-prompt" || entry.customType === "btw-inject"))) {
				return true;
			}
		}
		return false;
	}, [entries, start]);
	const placedResults = useMemo(() => placeResults(entries.map(entry => entry.id), start, commandResults, room), [entries, start, commandResults, room]);
	const placedNotices = useMemo(() => placeTspNotices(entries, start, tspNotices), [entries, start, tspNotices]);
	const placedAsides = useMemo(() => placeBtwAsides(entries, start, btwAsides), [entries, start, btwAsides]);
	const results = useMemo(() => {
		const map = new Map<string, ToolResultMessage>();
		for (const entry of entries) if (entry.type === "message" && entry.message.role === "toolResult") map.set(entry.message.toolCallId, entry.message);
		return map;
	}, [entries]);
	const committedToolIds = useMemo(() => {
		const ids = new Set<string>();
		for (const entry of entries) {
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			for (const block of entry.message.content) if (block.type === "toolCall") ids.add(block.id);
		}
		return ids;
	}, [entries]);
	const tailMessage = useMemo(() => unsavedToolsMessage(activeTools.values(), committedToolIds, stream), [activeTools, committedToolIds, stream]);
	const [playouts] = useState(() => new BoundedMap<number | string, Playout>(500));

	const openFileLink = (target: EventTarget) => {
		const link = target instanceof Element ? target.closest<HTMLElement>("[data-file-path]") : null;
		const path = link?.dataset.filePath;
		if (!link || !path) return false;
		const selection = window.getSelection();
		if (!selection?.isCollapsed && selection?.containsNode(link, true)) return true;
		openInFiles(scope.projectPath, path, { focus: true, tabId: scope.tabId });
		return true;
	};
	const onClick = (event: MouseEvent<HTMLDivElement>) => {
		if (copyCode(event)) return;
		if (openFileLink(event.target)) {
			event.preventDefault();
			return;
		}
		const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
		if (!anchor) return;
		event.preventDefault();
		const href = anchor.getAttribute("href");
		if (href) void window.vomp.invoke("app:openExternal", href);
	};
	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if ((event.key !== "Enter" && event.key !== " ") || !(event.target instanceof HTMLElement) || !event.target.dataset.filePath) return;
		event.preventDefault();
		openFileLink(event.target);
	};

	const home = useHomeDir();
	const canonicalProjectPath = useCanonicalProjectPath(scope.projectPath);
	const toolBases = useMemo(() => toolBasesByReply(entries, home, window.vomp.platform, stream?.timestamp), [entries, home, stream?.timestamp]);
	const fileRefScope = useMemo(
		() => ({ chat: scope.tabId, bases: [scope.projectPath], toolBasesByReply: toolBases, canonicalProjectPath }),
		[scope.tabId, scope.projectPath, toolBases, canonicalProjectPath],
	);

	const hasMessages = entries.some(
		entry =>
			(entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant" || isExecutionMessage(entry.message)))
			|| entry.type === "custom_message"
			|| parseLiveTranscript(entry) !== null,
	);
	const empty =
		!hasMessages && localRuns.length === 0 && btwAsides.length === 0 && fallbacks.size === 0 && stream === null && !working && !pendingQuestion &&
		placedResults.top.length === 0 && placedResults.after.size === 0 && placedResults.end.length === 0 && tspNotices.length === 0 && ready;

	const arrivalsRef = useRef<Arrivals>({ armed: false, seen: new Set(), streamed: false });
	const streaming = stream !== null;
	const loaded = hasMessages || empty;
	useEffect(() => {
		arrivalsRef.current = { armed: loaded, seen: new Set(visible.map(entry => entry.id)), streamed: streaming };
	}, [visible, loaded, streaming]);
	const arrivals = arrivalsRef.current;

	const synchronizingReplies = !arrivals.armed || Boolean(phase && streamNeedsSync(phase, previousGuestPhase.current));
	const { layout, forming, liveThinking, work } = useTranscriptWorkView({
		entries, stream, tailMessage, working, mode, projectPath: scope.projectPath, home, activeTools, start,
		armed: arrivals.armed, helpers, pinned, helpersMayRun, synchronizing: synchronizingReplies, onHelper,
	});
	const openFile = useCallback((path: string) => openInFiles(scope.projectPath, path, { focus: true, tabId: scope.tabId }), [scope.projectPath, scope.tabId]);
	const activeFindGroup = useMemo(() => (activeFindMatch ? findMatchGroup(layout, activeFindMatch) : null), [layout, activeFindMatch]);
	const activeFindRowKey = activeFindGroup?.leaderEntryId ?? activeFindMatch?.entryId ?? null;
	const activeFindReveal = useMemo<FindRevealTarget | undefined>(
		() => (activeFindRowKey ? rowFindTarget(activeFindRowKey, activeFindMatch, activeFindGroup, findJumpNonce) : undefined),
		[activeFindRowKey, activeFindMatch, activeFindGroup, findJumpNonce],
	);

	// LayoutEffect #3: tail-follow / instant snap for in-place forms (runs before Find jump effect #4).
	useTranscriptTailFollow({
		rootRef, pinnedRef, end, entriesLength: entries.length, setPinnedRange, setUnseen, setScrolledUp, follow, inPlaceQuestion, previousInPlaceQuestion, loaded,
		entries, stream, activeTools, pendingQuestion, working, tspNotices, localRuns, btwAsides, footer,
	});
	// LayoutEffect #4: move window when Find targets an entry outside it and scroll match into view.
	useTranscriptFindJump({ findOpen, findJumpNonce, pendingJumpRef, activeFindMatch, activeFindRowKey, entries, start, end, pinnedRange, setPinnedRange, pinnedRef, rootRef, follow });

	const { rows, previousAssistant } = buildTranscriptRows({
		visible, initialSeenUser, arrivalsSeen: arrivals.seen, arrivalsArmed: arrivals.armed, arrivalsStreamed: arrivals.streamed,
		placedAfterResults: placedResults.after, placedEndResults: end >= entries.length ? placedResults.end : NO_RESULTS, placedAfterNotices: placedNotices.after,
		placedAfterAsides: placedAsides.after, asideHidden: outOfSight,
		results, activeTools, mode, working, onCommand, layout, work, fallbacks, renderUser, replyFiles,
		activeFindRowKey, activeFindReveal, readOnly, onRetry, onScheduleReset, retryingEntryId, lastInterruptedId, onContinue, continueDisabled, continuePending, forming, projectPath: scope.projectPath, tabId: scope.tabId,
		openFile, onDismissResult,
	});

	return (
		<SavedToolOutputContext.Provider value={savedOutputScope}>
			<div className="flex min-h-0 flex-1 flex-col">
				{findOpen && (
					<TranscriptFindBar
						query={findQuery} onQueryChange={onFindQueryChange} filter={findFilter} onFilterChange={onFindFilterChange}
						matchCount={findMatches.length} activeIndex={activeFindIndex}
						onPrevious={() => stepFind(-1)} onNext={() => stepFind(1)} onClose={closeFind} focusNonce={findFocusNonce}
					/>
				)}
				<TargetContextMenu projectPath={scope.projectPath} tabId={scope.tabId}>
					<div className="relative min-h-0 flex-1">
						<motion.div
							layoutScroll ref={rootRef} onClick={onClick} onKeyDown={onKeyDown} onScroll={handleScroll}
							className="absolute inset-0 overflow-y-auto [scrollbar-gutter:stable_both-edges]" role="log" aria-live="off"
						>
							<WindowEdge start={start} end={end} topSpacerPx={topSpacerPx} onBefore={recordEdge} />
							<PlayoutRegistry.Provider value={playouts}>
								<PlayoutPaused.Provider value={outOfSight}>
									<FileRefContext.Provider value={fileRefScope}>
										<div ref={contentRef} className="mx-auto flex min-h-full w-full max-w-(--chat-max) flex-col gap-6 px-6 pt-6 pb-4">
											{empty && emptyState}
											{topSpacerPx > 0 && <div aria-hidden data-transcript-spacer="top" style={{ height: topSpacerPx, flexShrink: 0 }} />}
											{start > 0 && (
												<Button variant="ghost" size="sm" className="self-center" onClick={showEarlier}>
													{t("showEarlier", { count: start })}
												</Button>
											)}
											{renderResultRows(placedResults.top, onDismissResult)}
											{renderNoticeRows(placedNotices.top, mode)}
											{rows}
											{bottomSpacerPx > 0 && <div aria-hidden data-transcript-spacer="bottom" style={{ height: bottomSpacerPx, flexShrink: 0 }} />}
											{end < entries.length && renderResultRows(placedResults.end, onDismissResult)}
											{stream && (
												<Rise data-row play={arrivals.armed && !arrivals.streamed} distance={6} tempo="snappy"
													className={cn("flex flex-col gap-2", continuesAssistantModel(previousAssistant, stream) && "-mt-6")}>
													{!continuesAssistantModel(previousAssistant, stream) ? (
														<AssistantHeader model={stream.model} timestamp={stream.timestamp} />
													) : (
														stream.content.some((block, index) => replyText(block) !== null && !layout.entries.get(STREAM_ENTRY)?.hidden.has(index)) && (
															<TranscriptTime timestamp={stream.timestamp} className="mt-2 self-start" />
														)
													)}
													<AssistantBlocks
														message={stream} results={results} active={activeTools} pending={!streamDone} mode={mode}
														revealFromStart={arrivals.armed} synchronized={synchronized} liveThinking={liveThinking}
														layout={layout.entries.get(STREAM_ENTRY)} work={work} files={replyFiles.get(stream.timestamp)}
													/>
												</Rise>
											)}
											{tailMessage && (
												<Rise data-row play={arrivals.armed} distance={4} tempo="snappy" className="-mt-6 flex flex-col">
													<AssistantBlocks message={tailMessage} results={results} active={activeTools} pending={false} mode={mode} layout={layout.entries.get(TAIL_ENTRY)} work={work} synthetic />
												</Rise>
											)}
											<NativeRunRows items={localRuns} visibleEntries={visibleEntryIds} tabId={scope.tabId} hidden={outOfSight} />
											<BtwAsideRows items={placedAsides.tail} tabId={scope.tabId} hidden={outOfSight} readOnly={readOnly} />
											{pendingQuestion?.inPlace && <div key={pendingQuestion.key}>{pendingQuestion.node}</div>}
											<AnimatePresence initial={false} mode="wait">
												{pendingQuestion && !pendingQuestion.inPlace && (
													<motion.div
														key={pendingQuestion.key}
														initial={{ opacity: 0, y: 8 }}
														animate={{ opacity: 1, y: 0, transition: { y: spring.gentle, opacity: { duration: duration.base, ease: ease.outQuart } } }}
														exit={{ opacity: 0, y: -4, transition: { duration: duration.fast, ease: "easeIn" } }}
													>
														{pendingQuestion.node}
													</motion.div>
												)}
											</AnimatePresence>
											{footer}
										</div>
									</FileRefContext.Provider>
								</PlayoutPaused.Provider>
							</PlayoutRegistry.Provider>
						</motion.div>
						<ReplyAnnouncer entries={entries} stream={stream} active={activeTools} ready={ready} session={identity} />
						<AnimatePresence initial={false}>
							{(unseen || scrolledUp) && (
								<motion.div
									key="jump-to-bottom" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 8 }}
									transition={spring.snappy} className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center"
								>
									<Button
										variant={unseen ? "primary" : "secondary"}
										size="sm"
										icon={<ArrowDown />}
										title={t("jumpToBottom")}
										className="pointer-events-auto shadow-(--shadow-pop)"
										onClick={jumpToEnd}
									>
										{unseen ? t("newActivity") : t("jumpToBottom")}
									</Button>
								</motion.div>
							)}
						</AnimatePresence>
					</div>
				</TargetContextMenu>
			</div>
		</SavedToolOutputContext.Provider>
	);
}
