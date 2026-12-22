import type { AssistantMessage, SessionEntry, ToolResultMessage } from "@oh-my-pi/pi-wire";
import { Microphone } from "@phosphor-icons/react";
import type { CustomGreeting } from "@shared/ipc";
import { memo, type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ActiveTool } from "../../collab/lib/client";
import { continuesAssistantModel, modelSetupVisible, type ModelFallback } from "../../collab/lib/modelFallback";
import type { EditTotals } from "../../features/panes/derive";
import type { CommandResultRecord } from "../../features/session-tools/results";
import { thinkingState } from "../../features/session-tools/thinking";
import { thinkingLabel } from "../../features/session-tools/ThinkingLabel";
import { useApp } from "../../state/app";
import type { SessionController } from "../../state/session";
import type { TspNotice } from "../../state/tsp/notices";
import { taskRowContextEqual } from "../../tool-render/tools/task";
import { detailsRecord, isRecord } from "../../tool-render/util";
import { cn, Mark, Rise } from "../../ui";
import { useComposerDrafts } from "../composer/drafts";
import {
	AssistantActions,
	AssistantBlocks,
	AssistantHeader,
	hasAssistantActions,
	inlineActionsBlockIndex,
	type TranscriptMode,
	type WorkView,
} from "./AssistantBlocks";
import { BtwAsideRow } from "./BtwAsideRows";
import type { PlacedBtwAside } from "./btwAsides";
import { CommandResultRow } from "./CommandResultRow";
import { CompactionRow } from "./CompactionRow";
import type { FindRevealTarget } from "./find";
import { pickGreetingForTab } from "./greetingRotation";
import { ModelFallbackNotice } from "./ModelFallbackNotice";
import { NoticeRow } from "./NoticeRow";
import { type LiveTranscriptTurn, noticeIsStep, noticeVisible, parseLiveTranscript, parseNotice } from "./notices";
import { isExecutionMessage, SavedRunRow } from "./RunRow";
export { type LiveTranscriptTurn, parseLiveTranscript };
import { TranscriptTime } from "./TranscriptTime";
import { sameEditTotals, TurnSummary } from "./TurnSummary";
import { type ContentBlock, type EntryLayout, replyText, type TranscriptLayout } from "./turns";
import { Notice, UserMessage } from "./UserMessage";

export interface RowProps {
	entry: SessionEntry;
	/** The previous visible row was already part of this assistant turn. */
	continuesTurn: boolean;
	/** A user message appeared before this entry (session-start model/thinking entries stay hidden). */
	afterFirstPrompt: boolean;
	results: ReadonlyMap<string, ToolResultMessage>;
	active: ReadonlyMap<string, ActiveTool>;
	mode: TranscriptMode;
	onCommand?: (command: string, entryId: string) => void;
	/** Hidden blocks and step groups of this entry; compared by `sig`, so a row re-renders only when its layout does. */
	layout: EntryLayout | undefined;
	work: WorkView;
	fallback?: ModelFallback;
	/** Entrance is read only when the keyed row mounts. */
	arrived: boolean;
	renderUser?: (entry: SessionEntry) => ReactNode;
	files?: string;
	findTarget?: FindRevealTarget;
	readOnly?: boolean;
	onRetry?: (entryId: string) => void;
	onScheduleReset?: () => void;
	retryDisabled?: boolean;
	retryLoading?: boolean;
	onContinue?: () => void;
	continueDisabled?: boolean;
	continueLoading?: boolean;
}

function toolInputsEqual(block: ContentBlock, prev: RowProps, next: RowProps): boolean {
	if (block.type !== "toolCall") return true;
	const live = next.active.get(block.id);
	const result = next.results.get(block.id);
	if (prev.results.get(block.id) !== result || prev.active.get(block.id) !== live) return false;
	if (block.name === "ask" && prev.work.waitingAsks.has(block.id) !== next.work.waitingAsks.has(block.id)) return false;
	if (block.name !== "task") return true;
	if (prev.work.pinned !== next.work.pinned) return false;
	const liveRuns = next.work.helpers.get(block.id);
	if (prev.work.helpers.get(block.id) !== liveRuns) return false;
	if (liveRuns && liveRuns.length > 0) return true;
	const args = live?.args ?? block.arguments;
	const partial = isRecord(live?.partialResult) && isRecord(live.partialResult.details) ? live.partialResult.details : null;
	return taskRowContextEqual(isRecord(args) ? args : {}, detailsRecord(result) ?? partial, prev.work, next.work);
}

function rowEqual(prev: RowProps, next: RowProps): boolean {
	if (prev.entry !== next.entry || prev.mode !== next.mode || prev.continuesTurn !== next.continuesTurn || prev.afterFirstPrompt !== next.afterFirstPrompt) return false;
	if (prev.onCommand !== next.onCommand || prev.onRetry !== next.onRetry || prev.onScheduleReset !== next.onScheduleReset || prev.retryDisabled !== next.retryDisabled || prev.retryLoading !== next.retryLoading || prev.onContinue !== next.onContinue || prev.continueDisabled !== next.continueDisabled || prev.continueLoading !== next.continueLoading || prev.readOnly !== next.readOnly || prev.renderUser !== next.renderUser) {
		return false;
	}
	if (prev.files !== next.files || prev.findTarget !== next.findTarget) return false;
	if (prev.layout?.sig !== next.layout?.sig || prev.fallback !== next.fallback) return false;
	if (prev.work.hold !== next.work.hold || prev.work.holdGroup !== next.work.holdGroup || prev.work.onHelper !== next.work.onHelper || prev.work.synchronizing !== next.work.synchronizing || prev.work.ompRunning !== next.work.ompRunning) {
		return false;
	}
	const entry = next.entry;
	if (entry.type !== "message" || entry.message.role !== "assistant") return true;
	for (const block of entry.message.content) if (!toolInputsEqual(block, prev, next)) return false;
	// Leading rows also render later calls that joined their group.
	for (const [index, plan] of next.layout?.groups ?? []) {
		const before = prev.layout?.groups.get(index)?.items;
		for (const [n, item] of plan.items.entries()) {
			if (before?.[n]?.block !== item.block || !toolInputsEqual(item.block, prev, next)) return false;
		}
	}
	return true;
}

function LiveTranscriptRow({ turn, timestamp }: { turn: LiveTranscriptTurn; timestamp: string }): ReactNode {
	const { t } = useTranslation("chat");
	if (turn.role === "user") {
		return (
			<div className="flex flex-col items-end gap-1" data-live-turn="user">
				<div className="flex items-center gap-1.5 text-xs text-fg-faint">
					<TranscriptTime timestamp={timestamp} />
					<Microphone className="size-3.5 text-fg-muted" aria-hidden />
					<span className="font-medium text-fg-muted">{t("voiceTurn.you")}</span>
				</div>
				<div className="max-w-[85%] min-w-0 rounded-lg border border-border bg-inset px-4 py-3 text-left [overflow-wrap:anywhere]">
					<p className="selectable text-base whitespace-pre-wrap text-fg">{turn.text}</p>
				</div>
			</div>
		);
	}
	return (
		<div className="flex flex-col gap-1.5" data-live-turn="assistant">
			<div className="flex items-center gap-1.5 text-xs text-fg-faint">
				<Microphone className="size-3.5 text-accent" aria-hidden />
				<span className="font-medium text-fg-muted">{t("voiceTurn.assistant")}</span>
				<TranscriptTime timestamp={timestamp} />
			</div>
			<p className="selectable text-base italic whitespace-pre-wrap text-fg-muted [overflow-wrap:anywhere]">{turn.text}</p>
		</div>
	);
}

/**
 * Whether {@link Row} draws anything for `entry`. Hidden entries (tool results, omp's `custom`
 * bookkeeping such as `tool_execution_start`, setup changes) get no row wrapper: an empty wrapper
 * still takes a flex gap, and a run of them opened blank space between tool rounds.
 */
export function rowShown(entry: SessionEntry, mode: TranscriptMode, afterFirstPrompt: boolean): boolean {
	switch (entry.type) {
		case "message":
			return entry.message.role === "user" || entry.message.role === "assistant" || isExecutionMessage(entry.message);
		case "custom":
			return parseLiveTranscript(entry) !== null;
		case "custom_message":
			return entry.customType === "collab-prompt" || parseLiveTranscript(entry) !== null || (entry.display && noticeVisible(parseNotice(entry)));
		case "compaction":
		case "branch_summary":
			return true;
		case "model_change":
		case "thinking_level_change":
			return modelSetupVisible(entry, mode === "verbose", afterFirstPrompt);
		default:
			return false;
	}
}

function RowContent({
	entry,
	continuesTurn,
	afterFirstPrompt,
	results,
	active,
	mode,
	onCommand,
	layout,
	work,
	fallback,
	arrived,
	files,
	findTarget,
	readOnly,
	onRetry,
	onScheduleReset,
	retryDisabled,
	retryLoading,
	onContinue,
	continueDisabled,
	continueLoading,
}: RowProps): ReactNode {
	const { t } = useTranslation("chat");
	switch (entry.type) {
		case "message": {
			const message = entry.message;
			if (message.role === "user") return <UserMessage entry={entry} onCommand={onCommand} />;
			if (isExecutionMessage(message)) return <SavedRunRow message={message} timestamp={entry.timestamp} />;
			if (message.role !== "assistant") return null;
			const hasVisibleBody = message.content.some((_, index) => !layout?.hidden.has(index)) || message.stopReason === "error" || message.stopReason === "aborted";
			const actionCommand = readOnly ? undefined : onCommand;
			const showActions = (!continuesTurn || hasVisibleBody) && hasAssistantActions(message, actionCommand !== undefined);
			const inlineTarget = showActions ? inlineActionsBlockIndex(message, layout, work, results, active, false) : null;
			const inlineActions =
				showActions && inlineTarget !== null ? <AssistantActions entryId={entry.id} message={message} onCommand={actionCommand} inline /> : undefined;
			return (
				<div className="group flex flex-col gap-2">
					{!continuesTurn ? (
						<AssistantHeader model={message.model} timestamp={message.timestamp} />
					) : (
						message.content.some((block, index) => replyText(block) !== null && !layout?.hidden.has(index)) && (
							<TranscriptTime timestamp={message.timestamp} className="mt-2 self-start" />
						)
					)}
					<AssistantBlocks
						message={message}
						results={results}
						active={active}
						pending={false}
						mode={mode}
						layout={layout}
						work={work}
						files={files}
						findTarget={findTarget}
						readOnly={readOnly}
						onRetry={onRetry ? () => onRetry(entry.id) : undefined}
						onScheduleReset={onScheduleReset}
						retryDisabled={retryDisabled}
						retryLoading={retryLoading}
						onContinue={onContinue}
						continueDisabled={continueDisabled}
						continueLoading={continueLoading}
						inlineActions={inlineActions}
						inlineActionsIndex={inlineTarget}
					/>
					{showActions && inlineTarget === null && <AssistantActions entryId={entry.id} message={message} onCommand={actionCommand} />}
				</div>
			);
		}
		case "custom": {
			const live = parseLiveTranscript(entry);
			return live ? <LiveTranscriptRow turn={live} timestamp={entry.timestamp} /> : null;
		}
		case "custom_message": {
			const live = parseLiveTranscript(entry);
			if (live) return <LiveTranscriptRow turn={live} timestamp={entry.timestamp} />;
			if (entry.customType === "collab-prompt") {
				const details = entry.details;
				const from = details && typeof details === "object" && "from" in details && typeof details.from === "string" ? details.from : undefined;
				return <UserMessage entry={entry} onCommand={onCommand} from={from} />;
			}
			if (!entry.display) return null;
			return <NoticeRow entry={entry} mode={mode} />;
		}
		case "compaction":
			return <CompactionRow entry={entry} arrived={arrived} forceOpen={findTarget?.row === true} forceOpenNonce={findTarget?.revealNonce} />;
		case "branch_summary":
			return <Notice timestamp={entry.timestamp}>{t("branchSummary")}</Notice>;
		case "model_change":
			return fallback ? (
				<ModelFallbackNotice fallback={fallback} timestamp={entry.timestamp} />
			) : modelSetupVisible(entry, mode === "verbose", afterFirstPrompt) ? (
				<Notice timestamp={entry.timestamp}>{t("modelChanged", { model: entry.model })}</Notice>
			) : null;
		case "thinking_level_change":
			return modelSetupVisible(entry, mode === "verbose", afterFirstPrompt) ? (
				<Notice timestamp={entry.timestamp}>
					{t("thinkingChanged", { level: entry.configured === "auto" ? thinkingLabel(thinkingState(null, [entry], null), t) : entry.thinkingLevel ?? "off" })}
				</Notice>
			) : null;
		default:
			return null;
	}
}

/** Memoize outside the entrance wrapper so settled rows do not re-run Motion for each token. */
export const Row = memo(function Row(props: RowProps): ReactNode {
	const user =
		(props.entry.type === "message" && props.entry.message.role === "user") ||
		(props.entry.type === "custom_message" && props.entry.customType === "collab-prompt");
	const rowMatched = props.findTarget?.row === true;
	const settled = !props.arrived && !rowMatched;
	return (
		<Rise
			data-row
			data-entry-id={props.entry.id}
			data-find-match={rowMatched ? "active" : undefined}
			play={props.arrived}
			distance={6}
			tempo="snappy"
			className={cn(settled && "tr-row-settled", props.continuesTurn && "-mt-6", rowMatched && "rounded-lg bg-accent-muted/45 p-1 -m-1 ring-1 ring-accent")}
		>
			{user && props.renderUser ? props.renderUser(props.entry) : <RowContent {...props} />}
		</Rise>
	);
}, rowEqual);

interface SummaryRowProps {
	totals: EditTotals;
	projectPath: string;
	tabId: string;
	onOpen(path: string): void;
	arrived: boolean;
}

function summaryRowEqual(prev: SummaryRowProps, next: SummaryRowProps): boolean {
	return (
		prev.arrived === next.arrived
		&& prev.projectPath === next.projectPath
		&& prev.tabId === next.tabId
		&& prev.onOpen === next.onOpen
		&& sameEditTotals(prev.totals, next.totals)
	);
}

export const SummaryRow = memo(function SummaryRow({
	totals,
	projectPath,
	tabId,
	onOpen,
	arrived,
}: SummaryRowProps): ReactNode {
	return (
		<Rise play={arrived} distance={6} tempo="snappy" className="-mt-4">
			<TurnSummary totals={totals} projectPath={projectPath} tabId={tabId} onOpen={onOpen} />
		</Rise>
	);
}, summaryRowEqual);

export function EmptyChat({ session }: { session: SessionController }): ReactNode {
	const { t } = useTranslation("chat");
	// `returnObjects` yields the JSON array as authored in i18n/en/chat.json.
	const prompts = t("empty.prompts", { returnObjects: true }) as { title: string; text: string }[];
	const returning = useApp(state => state.projects.some(project => project.sessionCount > 1));
	const [greeting, setGreeting] = useState<CustomGreeting | null>(null);
	useEffect(() => {
		if (typeof window.vomp?.invoke !== "function") return;
		let active = true;
		const load = () => {
			void window.vomp.invoke("app:greeting").then(list => {
				if (active) setGreeting(pickGreetingForTab(session.tabId, Array.isArray(list) ? list : []));
			}).catch(() => {});
		};
		load();
		window.addEventListener("focus", load);
		return () => {
			active = false;
			window.removeEventListener("focus", load);
		};
	}, [session.tabId]);
	const heading = greeting?.headline ?? (returning ? t("empty.returning") : t("empty.first"));
	const subtitle = greeting?.subtitle ?? (!greeting?.headline && !returning ? t("empty.tip") : null);
	return (
		<div className="m-auto flex w-full max-w-130 flex-col gap-6 py-16">
			<div className="flex flex-col items-center gap-4 text-center">
				<Mark size={40} />
				<div>
					<h2 className="text-2xl font-bold tracking-[-0.02em] text-fg">{heading}</h2>
					{subtitle && <p className="mt-1 text-md text-fg-muted">{subtitle}</p>}
				</div>
			</div>
			<ul aria-label={t("empty.promptsLabel")} className="flex flex-col">
				{prompts.map(prompt => (
					<li key={prompt.title}>
						<button
							type="button"
							onClick={() => {
								useComposerDrafts.getState().setDraft(session.tabId, prompt.text);
								useComposerDrafts.getState().focus(session.tabId);
							}}
							className="group/prompt flex w-full items-baseline gap-3 rounded-md px-3 py-2 text-left outline-none transition-colors duration-(--dur-fast) hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
						>
							<span className="shrink-0 text-md font-medium text-fg">{prompt.title}</span>
							<span className="min-w-0 flex-1 truncate text-sm text-fg-faint transition-colors duration-(--dur-fast) group-hover/prompt:text-fg-muted">
								{prompt.text}
							</span>
						</button>
					</li>
				))}
			</ul>
			<p className="text-center text-sm text-fg-faint">{t("empty.hints")}</p>
		</div>
	);
}

export function renderResultRows(list: readonly CommandResultRecord[] | undefined, onDismissResult?: (id: string) => void): ReactNode[] {
	return (list ?? []).map(result => (
		<Rise key={`result:${result.id}`} data-row play={Date.now() - result.createdAt < 1000} distance={6} tempo="snappy">
			<CommandResultRow result={result} onDismiss={() => onDismissResult?.(result.id)} />
		</Rise>
	));
}

export function renderNoticeRows(list: readonly TspNotice[] | undefined, mode: TranscriptMode): ReactNode[] {
	return (list ?? []).map(notice => (
		<div key={notice.id} data-row>
			<NoticeRow entry={notice} mode={mode} />
		</div>
	));
}

export function buildTranscriptRows({
	visible,
	initialSeenUser = false,
	arrivalsSeen,
	arrivalsArmed,
	arrivalsStreamed,
	placedAfterResults,
	placedEndResults,
	placedAfterNotices,
	placedAfterAsides,
	asideHidden = false,
	results,
	activeTools,
	mode,
	working,
	onCommand,
	layout,
	work,
	fallbacks,
	renderUser,
	replyFiles,
	activeFindRowKey,
	activeFindReveal,
	readOnly,
	onRetry,
	onScheduleReset,
	retryingEntryId = null,
	lastInterruptedId,
	onContinue,
	continueDisabled,
	continuePending = false,
	forming,
	projectPath,
	tabId,
	openFile,
	onDismissResult,
}: {
	visible: readonly SessionEntry[];
	initialSeenUser?: boolean;
	arrivalsSeen: ReadonlySet<string>;
	arrivalsArmed: boolean;
	arrivalsStreamed: boolean;
	placedAfterResults: ReadonlyMap<string, readonly CommandResultRecord[]>;
	placedEndResults: readonly CommandResultRecord[];
	placedAfterNotices: ReadonlyMap<string, readonly TspNotice[]>;
	placedAfterAsides?: ReadonlyMap<string, readonly PlacedBtwAside[]>;
	asideHidden?: boolean;
	results: ReadonlyMap<string, ToolResultMessage>;
	activeTools: ReadonlyMap<string, ActiveTool>;
	mode: TranscriptMode;
	working: boolean;
	onCommand?: (command: string, entryId: string) => void;
	layout: TranscriptLayout;
	work: WorkView;
	fallbacks: ReadonlyMap<string, ModelFallback>;
	renderUser?: (entry: SessionEntry) => ReactNode;
	replyFiles: ReadonlyMap<number, string>;
	activeFindRowKey: string | null;
	activeFindReveal: FindRevealTarget | undefined;
	readOnly: boolean;
	onRetry?: (entryId: string) => void;
	onScheduleReset?: () => void;
	retryingEntryId?: string | null;
	lastInterruptedId?: string | null;
	onContinue?: () => void;
	continueDisabled?: boolean;
	continuePending?: boolean;
	forming: ReadonlySet<string>;
	projectPath: string;
	tabId: string;
	openFile(path: string): void;
	onDismissResult?: (id: string) => void;
}): { rows: ReactNode[]; previousAssistant: AssistantMessage | null } {
	let lastSeen = -1;
	for (let index = visible.length - 1; index >= 0; index--) {
		if (arrivalsSeen.has(visible[index]?.id ?? "")) {
			lastSeen = index;
			break;
		}
	}

	let seenUser = initialSeenUser;
	let previousAssistant: AssistantMessage | null = null;
	const rows: ReactNode[] = [];
	// Consecutive step-style notices share one flex child, so they stack like a tool group's rows.
	let run: { key: string; rows: ReactNode[] } | null = null;
	const endRun = () => {
		if (!run) return;
		rows.push(
			<div key={`run:${run.key}`} className="flex flex-col">
				{run.rows}
			</div>,
		);
		run = null;
	};
	const pushResults = (list: readonly CommandResultRecord[] | undefined) => {
		if (!list?.length) return;
		endRun();
		rows.push(...renderResultRows(list, onDismissResult));
		previousAssistant = null;
	};
	const pushNotices = (list: readonly TspNotice[] | undefined) => {
		if (!list?.length) return;
		endRun();
		rows.push(...renderNoticeRows(list, mode));
		previousAssistant = null;
	};
	const pushAsides = (list: readonly PlacedBtwAside[] | undefined) => {
		if (!list?.length) return;
		endRun();
		for (const item of list) {
			rows.push(<BtwAsideRow key={`aside:${JSON.stringify(item.target)}`} item={item} tabId={tabId} hidden={asideHidden} readOnly={readOnly} />);
		}
		previousAssistant = null;
	};
	visible.forEach((entry, index) => {
		const isUser =
			(entry.type === "message" && entry.message.role === "user") ||
			(entry.type === "custom_message" && (entry.customType === "collab-prompt" || entry.customType === "btw-inject"));
		if (isUser) seenUser = true;
		if (!rowShown(entry, mode, seenUser)) {
			pushResults(placedAfterResults.get(entry.id));
			pushNotices(placedAfterNotices.get(entry.id));
			pushAsides(placedAfterAsides?.get(entry.id));
			return;
		}
		const message = entry.type === "message" && entry.message.role === "assistant" ? entry.message : null;
		const isAssistant = message !== null;
		const continuesTurn = continuesAssistantModel(previousAssistant, message);
		previousAssistant = message;
		const arrived = arrivalsArmed && index > lastSeen && !arrivalsSeen.has(entry.id) && !(isAssistant && arrivalsStreamed);
		const summary = layout.summaries.get(entry.id);
		const row = (
			<Row
				key={entry.id}
				entry={entry}
				continuesTurn={continuesTurn}
				afterFirstPrompt={seenUser}
				results={results}
				active={activeTools}
				mode={mode}
				onCommand={onCommand}
				layout={layout.entries.get(entry.id)}
				work={work}
				fallback={fallbacks.get(entry.id)}
				arrived={arrived}
				renderUser={renderUser}
				files={message ? replyFiles.get(message.timestamp) : undefined}
				findTarget={entry.id === activeFindRowKey ? activeFindReveal : undefined}
				readOnly={readOnly}
				onRetry={onRetry}
				onScheduleReset={onScheduleReset}
				retryDisabled={working || retryingEntryId !== null}
				retryLoading={retryingEntryId === entry.id}
				onContinue={entry.id === lastInterruptedId ? onContinue : undefined}
				continueDisabled={continueDisabled}
				continueLoading={entry.id === lastInterruptedId && continuePending}
			/>
		);
		if (entry.type === "custom_message" && entry.customType !== "collab-prompt" && noticeIsStep(parseNotice(entry))) {
			run ??= { key: entry.id, rows: [] };
			run.rows.push(row);
		} else {
			endRun();
			rows.push(row);
		}
		if (summary) {
			endRun();
			rows.push(<SummaryRow key={`summary:${entry.id}`} arrived={forming.has(`summary:${entry.id}`)} totals={summary} projectPath={projectPath} tabId={tabId} onOpen={openFile} />);
		}
		pushResults(placedAfterResults.get(entry.id));
		pushNotices(placedAfterNotices.get(entry.id));
		pushAsides(placedAfterAsides?.get(entry.id));
	});
	pushResults(placedEndResults);
	endRun();
	return { rows, previousAssistant };
}
