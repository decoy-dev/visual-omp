import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-wire";
import { ArrowClockwise, ArrowUUpLeft, CaretDown, Clock, Code as CodeIcon, Copy, GitFork, Link as LinkIcon, Play, TerminalWindow, Warning, XCircle } from "@phosphor-icons/react";
import type { FileRef } from "@shared/contracts/fileRefs";
import { Fragment, type ReactNode, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ActiveTool } from "../../collab/lib/client";
import { providerFallback } from "../../collab/lib/modelFallback";
import { type Helper, type HelperStatus, settleHelper } from "../../features/panes/derive";
import { unpinnedRuns } from "../../features/panes/pinnedHelpers";
import { ResultText } from "../../tool-render/parts";
import { helperRunsSummary, TaskRuns, taskRuns } from "../../tool-render/tools/task";
import { TodoBoard, TodoChangeRow } from "../../tool-render/tools/todo";
import { detailsRecord, isRecord } from "../../tool-render/util";
import { StreamingMarkdown } from "../../transcript/Markdown";
import { Button, cn, Expand, IconButton, Mark, Menu, MenuContent, MenuItem, MenuTrigger, Rise, toast } from "../../ui";
import { isReplyWrite, replyWriteUndecided, toolResultReplies } from "../friendly";
import { assistantCopyTargets } from "./copy";
import { LinkedMarkdown, useFileRefs } from "./FileLinks";
import type { FindRevealTarget } from "./find";
import { ModelFallbackNotice } from "./ModelFallbackNotice";
import { type Playout, type PlayoutBlock, revealedPrefix, usePlayout, useRevealed } from "./pace";
import { GroupThought, ThinkingBlock, type ThinkingHeadlinePart, type ThinkingHeadlines, thinkingHeadlines, useThoughtChoices } from "./ThinkingBlock";
import { thoughtKey, type ThoughtChoices, thoughtOpen, writingThought } from "./thoughtChoices";
import { ToolCard } from "./ToolCard";
import { ToolGroup } from "./ToolGroup";
import { TranscriptTime, type TranscriptTimestamp } from "./TranscriptTime";
import { type ContentBlock, type EntryLayout, isRateLimitErrorMessage, replyText, stoppedVisibly, TAIL_ENTRY, type TranscriptLayout, toolSupersedesResult } from "./turns";

export type TranscriptMode = "normal" | "thinking" | "verbose";

/** What the turn layout tells a reply's tool blocks (see `turns.ts`). */
export interface WorkView {
	layout: TranscriptLayout;
	/** Group keys forming while the chat is open (during a turn): they rise in like new rows. */
	arriving: ReadonlySet<string>;
	/** Open groups by key, so a group the reader opened stays open when its row remounts (`ToolGroup`). */
	openGroups: Map<string, boolean>;
	/** Thoughts the reader opened or closed, shared by reply rows and step groups. */
	thoughts: ThoughtChoices;
	/** Live helpers by the task call that started them (`helpersByCall`). */
	helpers: ReadonlyMap<string, readonly Helper[]>;
	/** Running helpers, pinned at the bottom of the chat (`pinnedHelpers`): their cards stay out from under their call. */
	pinned: ReadonlySet<string>;
	/** Each helper's last state the transcript records (`transcriptHelperStates`), for helpers read from their call. */
	recorded: ReadonlyMap<string, HelperStatus>;
	/** An omp process may still run this chat's helpers (`ompRunning`). */
	ompRunning: boolean;
	/** Ask calls still waiting for an answer in the turn omp is running, including after a reload drops the running tools. */
	waitingAsks: ReadonlySet<string>;
	/** Reply frames present during initial load or reconnect show without replaying their reveal. */
	synchronizing: boolean;
	/** Marks a step the reader is using (open, or focus inside it), so it stays a row instead of folding (`turns.ts`). */
	hold: (callId: string, engaged: boolean) => void;
	/** Marks a group the reader is using, by key, so it keeps its own boundary and key (`turns.ts`). */
	holdGroup: (key: string, engaged: boolean) => void;
	onHelper?: (helper: Helper) => void;
}

type ToolCallBlock = Extract<ContentBlock, { type: "toolCall" }>;

/**
 * One text block of a reply. While the reply reveals, only this component re-renders as its text grows; the
 * reply's tool rows and other blocks stay put.
 */
function ReplyText({
	text,
	playout,
	index,
	revealing,
	caret,
	refs,
}: {
	text: string;
	playout: Playout | null;
	index: number;
	revealing: boolean;
	/** The streaming caret follows this block's last character. */
	caret: boolean;
	refs: readonly (FileRef | null)[] | undefined;
}): ReactNode {
	const shown = useRevealed(playout, index, text.length);
	const visible = revealedPrefix(text, shown);
	return (
		<div className="py-2 first:pt-0 last:pb-0" data-streaming={caret ? "" : undefined}>
			{revealing ? <StreamingMarkdown text={visible} blockIn /> : <LinkedMarkdown text={visible} refs={refs} />}
		</div>
	);
}

/** Whether block `index` shows yet: -1 before the reveal reaches it, otherwise its shown length (any positive count once passed). */
function shownLength(playout: Playout | null, index: number, length: number): number {
	return playout ? Math.min(length, playout.visible(index)) : length;
}

/** Each shell reply is complete when emitted, even while its command keeps running. */
function ToolReply({ replyKey, text, live, synchronized }: { replyKey: string; text: string; live: boolean; synchronized: boolean }): ReactNode {
	const [arriving, setArriving] = useState(live && !synchronized);
	useEffect(() => {
		if (arriving) setArriving(false);
	}, [arriving]);
	const playout = usePlayout(replyKey, [{ length: text.length, timed: true }], { pending: arriving, showExisting: !live, synchronized });
	const refs = useFileRefs(playout ? null : replyKey, [text]);
	if (playout && shownLength(playout, 0, text.length) <= 0) return null;
	return <ReplyText text={text} playout={playout} index={0} revealing={playout !== null} caret={playout !== null} refs={refs?.[0]} />;
}

/**
 * One tool call: the turn's latest task board as the full card, an earlier board update as the line of what it
 * changed, a helper run as its row plus a card per helper, anything else as the quiet tool row.
 */
function ToolStep({
	block,
	results,
	active,
	pending,
	mode,
	arriving,
	work,
	grouped = false,
	timestamp,
	previousTime,
	findTarget,
	inlineActions,
}: {
	block: ToolCallBlock;
	results: ReadonlyMap<string, ToolResultMessage>;
	active: ReadonlyMap<string, ActiveTool>;
	pending: boolean;
	mode: TranscriptMode;
	arriving: boolean;
	work: WorkView | undefined;
	/** Drawn inside a step group, which already holds it: using it there never reshapes the groups. */
	grouped?: boolean;
	timestamp: TranscriptTimestamp;
	previousTime?: TranscriptTimestamp;
	findTarget?: FindRevealTarget;
	inlineActions?: ReactNode;
}): ReactNode {
	const { t } = useTranslation("tools");
	const live = active.get(block.id);
	const committedResult = results.get(block.id);
	const activeLive = toolSupersedesResult(live, committedResult);
	const result = activeLive ? undefined : committedResult;
	const running = activeLive || (!result && (pending || (block.name === "ask" && work?.waitingAsks.has(block.id) === true)));
	const time = <TranscriptTime timestamp={timestamp} previous={previousTime} className="ml-auto" />;
	const targeted = findTarget?.toolCallId === block.id;
	const todo = work?.layout.todos.get(block.id);
	if (todo?.role === "board") {
		return (
			<Rise
				play={arriving}
				distance={6}
				tempo="snappy"
				data-find-tool={block.id}
				data-find-match={targeted ? "active" : undefined}
				className={cn("py-2", targeted && "rounded-md bg-accent-muted/45 px-1.5 -mx-1.5 ring-1 ring-accent")}
			>
				<div className="mb-1 flex justify-end">{time}</div>
				<TodoBoard phases={todo.update.phases} />
			</Rise>
		);
	}
	if (todo?.role === "change") {
		return (
			<div
				data-find-tool={block.id}
				data-find-match={targeted ? "active" : undefined}
				className={cn(
					"group/action-row relative flex items-start gap-2",
					targeted && "rounded-md bg-accent-muted/45 px-1.5 -mx-1.5 ring-1 ring-accent",
				)}
			>
				<div className="min-w-0 flex-1">
					<TodoChangeRow update={todo.update} />
				</div>
				<span
					className={cn(
						"ml-auto flex h-8 shrink-0 items-center justify-end transition-opacity duration-(--dur-fast)",
						Boolean(inlineActions) &&
							"group-hover/action-row:min-w-36 group-hover/action-row:opacity-0 group-focus-within/action-row:min-w-36 group-focus-within/action-row:opacity-0 group-has-[[data-actions-open]]/action-row:min-w-36 group-has-[[data-actions-open]]/action-row:opacity-0",
					)}
				>
					{time}
				</span>
				{inlineActions && (
					<div className="pointer-events-none absolute top-0 right-0 z-1 flex h-8 items-center group-hover/action-row:pointer-events-auto group-focus-within/action-row:pointer-events-auto group-has-[[data-actions-open]]/action-row:pointer-events-auto">
						{inlineActions}
					</div>
				)}
			</div>
		);
	}
	const args = live?.args ?? block.arguments;
	// A task call's helpers can outlive it (a background spawn returns at once), so its row and cards follow the
	// helpers' live state when omp reports it, else what the call's own result or progress says, updated by what the
	// transcript later records. Without a running omp, nothing still works.
	let runs: readonly Helper[] = [];
	if (block.name === "task") {
		const liveRuns = work?.helpers.get(block.id);
		const partial = isRecord(live?.partialResult) && isRecord(live.partialResult.details) ? live.partialResult.details : null;
		runs =
			liveRuns && liveRuns.length > 0
				? liveRuns
				: taskRuns(isRecord(args) ? args : {}, detailsRecord(result) ?? partial, running).map(run => settleHelper(run, work?.recorded ?? null, work?.ompRunning ?? true));
	}
	const card = (
		<ToolCard
			name={block.name}
			toolCallId={block.id}
			args={args}
			intent={block.intent ?? live?.intent}
			result={result}
			running={running}
			partialResult={live?.partialResult}
			verbose={mode === "verbose"}
			arriving={arriving}
			summary={helperRunsSummary(runs, (status, count) => t(`task.states.${status}`, { count })) ?? undefined}
			onEngage={grouped || mode !== "normal" ? undefined : work?.hold}
			engageId={block.id}
			timestamp={timestamp}
			previousTime={previousTime}
			completedAt={result?.timestamp}
			forceOpen={findTarget?.toolCallId === block.id}
			forceOpenNonce={findTarget?.revealNonce}
			findActive={findTarget?.toolCallId === block.id}
			inlineActions={inlineActions}
		/>
	);
	// A helper pinned at the bottom of the chat while it runs has no card here; the row still counts it.
	const cards = work ? unpinnedRuns(runs, work.pinned) : runs;
	const replies = toolResultReplies(result?.details ?? (isRecord(live?.partialResult) ? live.partialResult.details : undefined));
	if (runs.length === 0) {
		return (
			<>
				{card}
				{replies.map((text, index) => (
					<ToolReply key={index} replyKey={`tool-replies:${block.id}:${index}`} text={text} live={live !== undefined} synchronized={work?.synchronizing ?? false} />
				))}
			</>
		);
	}
	return (
		<div>
			{card}
			<Expand open={cards.length > 0} className="pt-1 pb-2 pl-6.5">
				<TaskRuns runs={cards} onOpen={work?.onHelper} />
			</Expand>
		</div>
	);
}

export function hasAssistantActions(message: AssistantMessage, hasCommand: boolean): boolean {
	if (hasCommand) return true;
	const targets = assistantCopyTargets(message);
	return targets.message !== null || targets.code !== null || targets.command !== null || targets.link !== null;
}

/**
 * When an assistant turn ends with a tool row or thinking block instead of prose or an error banner,
 * render its action buttons inline on that row so back-to-back tool entries do not reserve blank action rows.
 */
export function inlineActionsBlockIndex(
	message: AssistantMessage,
	layout: EntryLayout | undefined,
	work: WorkView | undefined,
	results: ReadonlyMap<string, ToolResultMessage>,
	active: ReadonlyMap<string, ActiveTool>,
	pending: boolean,
): number | null {
	if (stoppedVisibly(message)) return null;
	for (let index = message.content.length - 1; index >= 0; index--) {
		if (layout?.hidden.has(index)) continue;
		const block = message.content[index];
		if (!block) continue;
		const text = replyText(block);
		if (text !== null) {
			if (text.trim().length > 0) return null;
			continue;
		}
		if (block.type === "thinking" || block.type === "redactedThinking") return index;
		if (block.type === "fallback") {
			if (providerFallback(block)) return null;
			continue;
		}
		if (block.type === "toolCall") {
			const live = active.get(block.id);
			const args = live?.args ?? block.arguments;
			if ((pending && replyWriteUndecided(block.name, args)) || isReplyWrite(block.name, args)) return null;
			if (work?.layout.todos.get(block.id)?.role === "board") return null;
			const replies = toolResultReplies(results.get(block.id)?.details ?? (isRecord(live?.partialResult) ? live.partialResult.details : undefined));
			if (replies.length > 0) return null;
			return index;
		}
	}
	return null;
}

export function AssistantBlocks({
	message,
	results,
	active,
	pending,
	mode,
	revealFromStart = false,
	synchronized = false,
	liveThinking = false,
	layout,
	work,
	synthetic = false,
	files = "",
	findTarget,
	readOnly = false,
	onRetry,
	onScheduleReset,
	retryDisabled = false,
	retryLoading = false,
	onContinue,
	continueDisabled = false,
	continueLoading = false,
	inlineActions,
	inlineActionsIndex,
}: {
	message: AssistantMessage;
	results: ReadonlyMap<string, ToolResultMessage>;
	active: ReadonlyMap<string, ActiveTool>;
	pending: boolean;
	mode: TranscriptMode;
	/** A reply that starts streaming while the chat is open reveals from its first character (see `usePlayout`). */
	revealFromStart?: boolean;
	/** The live mirror is synchronizing with an existing stream, rather than receiving new text. */
	synchronized?: boolean;
	/**
	 * Normal view shows the thought omp is writing (the last block while the reply still streams) open as it grows,
	 * and folds it once omp moves on (the "Show thinking as omp thinks" setting).
	 */
	liveThinking?: boolean;
	/** Blocks this reply hides (drawn in an earlier group) and the step groups it leads. */
	layout?: EntryLayout;
	work?: WorkView;
	/** Unsaved active calls have their own recorded start until omp supplies their assistant message. */
	synthetic?: boolean;
	files?: string;
	findTarget?: FindRevealTarget;
	readOnly?: boolean;
	onRetry?: () => void;
	onScheduleReset?: () => void;
	retryDisabled?: boolean;
	retryLoading?: boolean;
	onContinue?: () => void;
	continueDisabled?: boolean;
	continueLoading?: boolean;
	inlineActions?: ReactNode;
	inlineActionsIndex?: number | null;
}): ReactNode {
	const { t } = useTranslation("chat");
	const choices = useThoughtChoices(work?.thoughts);
	const writing = writingThought(message, pending, liveThinking);
	const isOpen = (index: number) => thoughtOpen(mode, choices.get(thoughtKey(message.timestamp, index)), index === writing);
	const toggleThought = (index: number) => work?.thoughts.toggle(mode, thoughtKey(message.timestamp, index), isOpen(index));
	const blockTexts = message.content.map(block => {
		if (block.type !== "toolCall") return replyText(block);
		const live = active.get(block.id);
		const args = live?.args ?? block.arguments;
		if (pending && replyWriteUndecided(block.name, args)) return "";
		if (isReplyWrite(block.name, args)) return isRecord(args) && typeof args.content === "string" ? args.content : "";
		return null;
	});
	type RenderItem =
		| { kind: "block"; index: number }
		| {
				kind: "headlineRun";
				first: number;
				last: number;
				parts: readonly ThinkingHeadlinePart[];
				text: string;
				headlines: ThinkingHeadlines;
				duration: number | undefined;
				keys: readonly string[];
				hasInlineActions: boolean;
		  };
	const renderItems: RenderItem[] = [];
	const runOpenByIndex = new Map<number, boolean>();
	let pendingRun: {
		first: number;
		last: number;
		parts: ThinkingHeadlinePart[];
		texts: string[];
		titles: string[];
		open: boolean;
		duration: number | undefined;
		keys: string[];
		hasInlineActions: boolean;
	} | null = null;
	const flushHeadlineRun = () => {
		if (!pendingRun) return;
		const run = pendingRun;
		pendingRun = null;
		const firstKey = thoughtKey(message.timestamp, run.first);
		const runOpen = thoughtOpen(mode, choices.get(firstKey), run.last === writing);
		for (const part of run.parts) runOpenByIndex.set(part.index, runOpen);
		renderItems.push({
			kind: "headlineRun",
			first: run.first,
			last: run.last,
			parts: run.parts,
			text: run.texts.join("\n\n"),
			headlines: { titles: run.titles, open: run.open },
			duration: run.duration,
			keys: run.keys,
			hasInlineActions: run.hasInlineActions,
		});
	};
	for (let index = 0; index < message.content.length; index++) {
		if (layout?.hidden.has(index)) continue;
		const block = message.content[index];
		if (!block) continue;
		const text = blockTexts[index] ?? null;
		if (text !== null) {
			if (pendingRun && block.type === "text" && text.trim().length === 0) continue;
			flushHeadlineRun();
			renderItems.push({ kind: "block", index });
			continue;
		}
		if (block.type === "thinking") {
			const headlines = thinkingHeadlines(block.thinking);
			if (headlines) {
				const took = typeof block.duration === "number" && Number.isFinite(block.duration) && block.duration >= 0 ? block.duration : undefined;
				const key = thoughtKey(message.timestamp, index);
				const inline = index === inlineActionsIndex;
				if (pendingRun) {
					pendingRun.last = index;
					pendingRun.parts.push({ index, text: block.thinking, headlines });
					pendingRun.texts.push(block.thinking);
					pendingRun.titles.push(...headlines.titles);
					pendingRun.open = headlines.open;
					if (took !== undefined) pendingRun.duration = (pendingRun.duration ?? 0) + took;
					pendingRun.keys.push(key);
					pendingRun.hasInlineActions = pendingRun.hasInlineActions || inline;
				} else {
					pendingRun = {
						first: index,
						last: index,
						parts: [{ index, text: block.thinking, headlines }],
						texts: [block.thinking],
						titles: [...headlines.titles],
						open: headlines.open,
						duration: took,
						keys: [key],
						hasInlineActions: inline,
					};
				}
				continue;
			}
		}
		flushHeadlineRun();
		renderItems.push({ kind: "block", index });
	}
	flushHeadlineRun();
	let tailVisibleIndex = -1;
	for (let index = message.content.length - 1; index >= 0; index--) {
		if (layout?.hidden.has(index)) continue;
		const block = message.content[index];
		if (!block) continue;
		const text = blockTexts[index] ?? null;
		if (text !== null && text.trim().length === 0) continue;
		if (block.type === "fallback" && !providerFallback(block)) continue;
		tailVisibleIndex = index;
		break;
	}
	// Visible text and open thoughts take time to reveal; collapsed thoughts and tool calls show when reached.
	const timeline: PlayoutBlock[] = message.content.map((block, index) => {
		const text = blockTexts[index] ?? null;
		if (text !== null) return { length: text.length, timed: true };
		if (block.type === "thinking") return { length: block.thinking.length, timed: runOpenByIndex.get(index) ?? isOpen(index) };
		return { length: 0, timed: false };
	});
	const playout = usePlayout(message.timestamp, timeline, { pending, showExisting: !revealFromStart, synchronized });
	// The saved entry that replaces the stream row keeps revealing until the reveal catches up.
	const revealing = pending || playout !== null;
	let lastText = -1;
	// A finished reply's file names become links; a growing stream is left alone until it ends.
	const texts = blockTexts.filter((text): text is string => text !== null);
	const refs = useFileRefs(revealing ? null : message.timestamp, texts, files);
	let textOrdinal = 0;
	const textOrdinals = blockTexts.map(text => (text !== null ? textOrdinal++ : -1));
	for (const [index] of message.content.entries()) {
		const text = blockTexts[index] ?? null;
		if (text !== null && shownLength(playout, index, text.length) > 0) lastText = index;
	}
	const failed = !revealing && stoppedVisibly(message);
	return (
		<div className="flex flex-col">
			{renderItems.map(item => {
				if (item.kind === "headlineRun") {
					const firstPart = item.parts[0];
					if (!firstPart || shownLength(playout, item.first, firstPart.text.length) < 0) return null;
					const firstKey = thoughtKey(message.timestamp, item.first);
					const targeted = findTarget?.thoughtKey !== undefined && item.keys.includes(findTarget.thoughtKey);
					const thoughtId = targeted && findTarget?.thoughtKey ? findTarget.thoughtKey : firstKey;
					const runOpen = runOpenByIndex.get(item.first) ?? isOpen(item.first);
					return (
						<ThinkingBlock
							key={item.first}
							thoughtId={thoughtId}
							text={item.text}
							headlines={item.headlines}
							headlineParts={item.parts.length > 1 ? item.parts : undefined}
							streaming={pending && item.last === tailVisibleIndex}
							duration={item.duration}
							playout={playout}
							index={item.first}
							timestamp={message.timestamp}
							open={runOpen}
							localToggle={mode !== "normal"}
							forceOpen={targeted}
							forceOpenNonce={findTarget?.revealNonce}
							findActive={targeted}
							onToggle={() => work?.thoughts.toggle(mode, firstKey, runOpen)}
							inlineActions={item.hasInlineActions ? inlineActions : undefined}
						/>
					);
				}
				const index = item.index;
				const block = message.content[index];
				if (!block) return null;
				const text = blockTexts[index] ?? null;
				if (text !== null) {
					if (shownLength(playout, index, text.length) <= 0 && playout) return null;
					const ordinal = textOrdinals[index] ?? -1;
					return (
						<Fragment key={block.type === "toolCall" ? block.id : index}>
							<ReplyText
								text={text}
								playout={playout}
								index={index}
								revealing={revealing}
								caret={revealing && index === lastText}
								refs={ordinal >= 0 ? refs?.[ordinal] : undefined}
							/>
							{block.type === "toolCall" && isReplyWrite(block.name, block.arguments) && results.get(block.id)?.isError && <ResultText result={results.get(block.id)} />}
						</Fragment>
					);
				}
				switch (block.type) {
					case "thinking": {
						if (shownLength(playout, index, block.thinking.length) < 0) return null;
						const key = thoughtKey(message.timestamp, index);
						const targeted = findTarget?.thoughtKey === key;
						return (
							<ThinkingBlock
								key={index}
								thoughtId={key}
								text={block.thinking}
								duration={block.duration}
								playout={playout}
								index={index}
								timestamp={message.timestamp}
								open={isOpen(index)}
								localToggle={mode !== "normal"}
								forceOpen={targeted}
								forceOpenNonce={findTarget?.revealNonce}
								findActive={targeted}
								onToggle={() => toggleThought(index)}
								inlineActions={index === inlineActionsIndex ? inlineActions : undefined}
							/>
						);
					}
					case "redactedThinking":
						return shownLength(playout, index, 0) < 0 ? null : (
							<ThinkingBlock
								key={index}
								text=""
								redacted
								open={false}
								timestamp={message.timestamp}
								inlineActions={index === inlineActionsIndex ? inlineActions : undefined}
							/>
						);
					case "fallback": {
						const fallback = providerFallback(block);
						return fallback ? <ModelFallbackNotice key={index} fallback={fallback} timestamp={message.timestamp} /> : null;
					}
					case "toolCall": {
						if (shownLength(playout, index, 0) < 0) return null;
						const group = layout?.groups.get(index);
						if (group) {
							return (
								<ToolGroup
									key={block.id}
									plan={group}
									arriving={work?.arriving.has(group.key)}
									openState={work?.openGroups}
									forceOpen={findTarget?.groupKey === group.key}
									forceOpenNonce={findTarget?.revealNonce}
									onEngage={mode === "normal" ? work?.holdGroup : undefined}
									inlineActions={index === inlineActionsIndex ? inlineActions : undefined}
								>
									{group.items.map((item, position) => {
										const previous = group.items[position - 1];
										const previousTime =
											previous?.block.type === "toolCall"
												? previous.entryId === TAIL_ENTRY
													? active.get(previous.block.id)?.startedAt
													: previous.messageTime
												: undefined;
										return item.block.type === "toolCall" ? (
											<ToolStep
												key={item.block.id}
												block={item.block}
												timestamp={item.entryId === TAIL_ENTRY ? active.get(item.block.id)?.startedAt : item.messageTime}
												previousTime={previousTime}
												results={results}
												active={active}
												pending={group.running}
												mode={mode}
												arriving={false}
												work={work}
												grouped
												findTarget={findTarget}
											/>
										) : (
											<GroupThought key={`${item.entryId}:${item.index}`} item={item} thoughts={work?.thoughts} findTarget={findTarget} />
										);
									})}
								</ToolGroup>
							);
						}
						const previous = message.content[index - 1];
						const previousLive = previous?.type === "toolCall" ? active.get(previous.id) : undefined;
						const partial = previousLive?.partialResult;
						const consecutive =
							previous?.type === "toolCall" &&
							blockTexts[index - 1] === null &&
							toolResultReplies(results.get(previous.id)?.details ?? (isRecord(partial) ? partial.details : undefined)).length === 0;
						return (
							<ToolStep
								key={block.id}
								block={block}
								timestamp={synthetic ? active.get(block.id)?.startedAt : message.timestamp}
								previousTime={consecutive && !layout?.hidden.has(index - 1) ? (synthetic ? previousLive?.startedAt : message.timestamp) : undefined}
								results={results}
								active={active}
								pending={pending}
								mode={mode}
								arriving={revealing}
								work={work}
								findTarget={findTarget}
								inlineActions={index === inlineActionsIndex ? inlineActions : undefined}
							/>
						);
					}
					default:
						return null;
				}
			})}
			{failed && (
				<div
					className={cn(
						"mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md px-3 py-2 text-md",
						message.stopReason === "error" ? "bg-err-bg text-err" : "bg-warn-bg text-warn",
					)}
				>
					<span className="flex min-w-0 items-start gap-2">
						{message.stopReason === "error" ? (
							<XCircle weight="fill" className="mt-0.5 size-4 shrink-0" aria-hidden />
						) : (
							<Warning weight="fill" className="mt-0.5 size-4 shrink-0" aria-hidden />
						)}
						<span>
							<span className="font-medium">{message.stopReason === "error" ? t("stopped.error") : t("stopped.aborted")}</span>
							{message.errorMessage && <span className="selectable ml-2 text-fg-muted">{message.errorMessage}</span>}
						</span>
					</span>
					{!pending && !readOnly && (onRetry || (message.stopReason === "error" && isRateLimitErrorMessage(message.errorMessage) && onScheduleReset) || (message.stopReason === "aborted" && onContinue)) && (
						<div className="flex items-center gap-1.5">
							{message.stopReason === "aborted" && onContinue && (
								<Button size="sm" variant="primary" disabled={continueDisabled} loading={continueLoading} icon={<Play aria-hidden />} title={t("continue.stoppedHint")} onClick={onContinue}>
									{t("continue.label")}
								</Button>
							)}
							{message.stopReason === "error" && isRateLimitErrorMessage(message.errorMessage) && onScheduleReset && (
								<Button size="sm" variant="primary" disabled={retryDisabled} icon={<Clock aria-hidden />} title={t("retryWhenLimitResetsHint")} onClick={onScheduleReset}>
									{t("retryWhenLimitResets")}
								</Button>
							)}
							{onRetry && (
								<Button
									size="sm"
									variant="secondary"
									disabled={retryDisabled}
									loading={retryLoading}
									icon={<ArrowClockwise aria-hidden />}
									title={message.stopReason === "aborted" ? t("retryStoppedHint") : t("retryErrorHint")}
									onClick={onRetry}
								>
									{t("retry")}
								</Button>
							)}
						</div>
					)}
				</div>
			)}
		</div>
	);
}

export function AssistantHeader({ model, timestamp }: { model?: string; timestamp?: TranscriptTimestamp }): ReactNode {
	const { t } = useTranslation("chat");
	return (
		<div className="flex items-center gap-2 text-sm text-fg-faint">
			<Mark size={18} />
			<span>{model ?? t("assistant")}</span>
			<TranscriptTime timestamp={timestamp} />
		</div>
	);
}

export function AssistantActions({
	entryId,
	message,
	onCommand,
	inline = false,
}: {
	entryId: string;
	message: AssistantMessage;
	onCommand?: (command: string, entryId: string) => void;
	inline?: boolean;
}): ReactNode {
	const { t } = useTranslation("chat");
	const [menuOpen, setMenuOpen] = useState(false);
	const targets = useMemo(() => assistantCopyTargets(message), [message]);
	const hasCopy = targets.message !== null || targets.code !== null || targets.command !== null || targets.link !== null;
	if (!hasCopy && !onCommand) return null;
	const copyTarget = (value: string | null) => {
		if (!value) return;
		void navigator.clipboard.writeText(value).then(() => toast({ tone: "ok", message: t("copied") })).catch(() => {});
	};
	return (
		<div
			data-assistant-actions={inline ? "inline" : "bottom"}
			data-actions-open={menuOpen ? "" : undefined}
			className={cn(
				"flex items-center transition-opacity duration-(--dur-fast)",
				inline
					? cn(
							"pointer-events-none gap-0.5",
							menuOpen
								? "pointer-events-auto opacity-100"
								: "opacity-0 group-hover/action-row:pointer-events-auto group-hover/action-row:opacity-100 group-focus-within/action-row:pointer-events-auto group-focus-within/action-row:opacity-100",
						)
					: cn(
							"-mt-0.5 gap-1",
							menuOpen ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100",
						),
			)}
		>
			{hasCopy && (
				<Menu open={menuOpen} onOpenChange={setMenuOpen}>
					<MenuTrigger asChild>
						<Button
							size="sm"
							variant="ghost"
							className="h-6 gap-1 px-2 text-xs"
							icon={<Copy aria-hidden />}
							iconRight={<CaretDown className="size-3!" aria-hidden />}
						>
							{t("copyMenu")}
						</Button>
					</MenuTrigger>
					<MenuContent align={inline ? "end" : "start"}>
						<MenuItem icon={<Copy aria-hidden />} disabled={!targets.message} onSelect={() => copyTarget(targets.message)}>
							{t("copyMessage")}
						</MenuItem>
						<MenuItem icon={<CodeIcon aria-hidden />} disabled={!targets.code} onSelect={() => copyTarget(targets.code)}>
							{t("copyCode")}
						</MenuItem>
						<MenuItem icon={<TerminalWindow aria-hidden />} disabled={!targets.command} onSelect={() => copyTarget(targets.command)}>
							{t("copyCommand")}
						</MenuItem>
						<MenuItem icon={<LinkIcon aria-hidden />} disabled={!targets.link} onSelect={() => copyTarget(targets.link)}>
							{t("copyLink")}
						</MenuItem>
					</MenuContent>
				</Menu>
			)}
			{onCommand && (
				<>
					<IconButton size="sm" label={t("rewind")} icon={<ArrowUUpLeft aria-hidden />} onClick={() => onCommand("chat.rewindTo", entryId)} />
					<IconButton size="sm" label={t("fork")} icon={<GitFork aria-hidden />} onClick={() => onCommand("chat.forkFrom", entryId)} />
				</>
			)}
		</div>
	);
}
