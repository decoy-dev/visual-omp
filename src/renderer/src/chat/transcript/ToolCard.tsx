import {
	BookOpen,
	Brain,
	CaretRight,
	Check,
	CodeSimple,
	FileMagnifyingGlass,
	FilePlus,
	Globe,
	type Icon,
	ListChecks,
	MagnifyingGlass,
	Minus,
	PencilSimpleLine,
	Question,
	Robot,
	TerminalWindow,
	Wrench,
	X,
} from "@phosphor-icons/react";
import { memo, type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { type FriendlySummary, friendlySummary, resolveToolCall, toolContextReference } from "../friendly";
import { resolveToolRenderer } from "../../tool-render/registry";
import type { ToolRenderHost, ToolResultLike } from "../../tool-render/types";
import { detailsRecord, isRecord, replaceTabs, stripAnsi } from "../../tool-render/util";
import { isMcpResult, mcpProgressOf, McpProgressLine } from "../../tool-render/tools/mcp";
import "../../tool-render/tool-render.css";
import { Button, cn, Expand, PulseDot, Rise } from "../../ui";
import { TranscriptTime, type TranscriptTimestamp } from "./TranscriptTime";
import { LoadFailedSilently, lazyView } from "../../registry/lazy";
import { useSavedBashOutput } from "./savedBashOutput";
import { useShellCommandHost } from "../../features/shell-visualization/ToolCommandHost";

// An optional action over the card row: if it does not load, the card keeps working without it.
const WatchAction = lazyView(() => import("../../features/live-preview/WatchAction").then(module => module.WatchAction), null, LoadFailedSilently);

const ICONS: Record<string, Icon> = {
	edit: PencilSimpleLine,
	apply_patch: PencilSimpleLine,
	ast_edit: PencilSimpleLine,
	write: FilePlus,
	read: BookOpen,
	grep: MagnifyingGlass,
	search: MagnifyingGlass,
	ast_grep: MagnifyingGlass,
	glob: FileMagnifyingGlass,
	find: FileMagnifyingGlass,
	bash: TerminalWindow,
	task: Robot,
	wait: Robot,
	todo: ListChecks,
	web_search: Globe,
	fetch: Globe,
	eval: CodeSimple,
	python: CodeSimple,
	js: CodeSimple,
	notebook: CodeSimple,
	ask: Question,
	retain: Brain,
	recall: Brain,
	reflect: Brain,
	learn: Brain,
};

export interface ToolCardProps {
	name: string;
	args: unknown;
	/** The recorded tool call id used to recover this exact result from its saved session. */
	toolCallId?: string;
	result?: ToolResultLike;
	running: boolean;
	intent?: string;
	partialResult?: unknown;
	/** Start expanded (Verbose view). */
	verbose: boolean;
	/** The call arrived while the reply streams in: the row rises into place. Saved rows render at rest. */
	arriving?: boolean;
	host?: ToolRenderHost;
	/** Replaces the call's own one-liner when the caller knows more, such as a task call whose helpers outlive it. */
	summary?: FriendlySummary;
	/**
	 * Told when the reader starts or stops using the row (it is open, or keyboard focus is inside it), with `engageId`,
	 * so the transcript keeps the row in place instead of folding it into a step group under the reader.
	 */
	onEngage?: (id: string, engaged: boolean) => void;
	engageId?: string;
	timestamp?: TranscriptTimestamp;
	previousTime?: TranscriptTimestamp;
	completedAt?: TranscriptTimestamp;
	/** Temporarily expand while Find in chat targets this tool call. */
	forceOpen?: boolean;
	/** Monotonic jump counter so repeated jumps re-reveal a manually collapsed card. */
	forceOpenNonce?: number;
	/** Highlight as the active Find in chat match. */
	findActive?: boolean;
	/** Turn action buttons shown inline on hover/focus without adding extra row height. */
	inlineActions?: ReactNode;
}

function partialText(partial: unknown): string {
	if (typeof partial === "string") return partial;
	if (partial && typeof partial === "object" && "content" in partial && Array.isArray(partial.content)) {
		return partial.content.map(block => (block && typeof block === "object" && "text" in block && typeof block.text === "string" ? block.text : "")).join("");
	}
	return "";
}

/** A live tool update has the same content/details shape as its eventual result. */
export function partialToolResult(value: unknown): ToolResultLike | undefined {
	if (!isRecord(value) || !Array.isArray(value.content)) return undefined;
	return { content: value.content, details: value.details, isError: value.isError === true };
}

/**
 * One tool call as a quiet inline row (DESIGN §4.7): icon, friendly summary, a status glyph, and a disclosure
 * that expands to omp's own detailed renderer. Consecutive rows stack without gaps, so a run of calls reads as one list.
 */
export const ToolCard = memo(function ToolCard(props: ToolCardProps): ReactNode {
	const { t } = useTranslation("tools");
	const tc = useTranslation("chat").t;
	const [open, setOpen] = useState(props.verbose);
	const forceOpen = Boolean(props.forceOpen);
	const forceOpenNonce = props.forceOpenNonce ?? 0;
	const [forcedState, setForcedState] = useState<{ active: boolean; nonce: number; collapsed: boolean; wasForced: boolean }>({
		active: forceOpen,
		nonce: forceOpenNonce,
		collapsed: false,
		wasForced: false,
	});
	if (forcedState.active !== forceOpen || (forceOpen && forcedState.nonce !== forceOpenNonce)) {
		const previouslyForced = forcedState.active && !forcedState.collapsed && !open;
		setForcedState({ active: forceOpen, nonce: forceOpenNonce, collapsed: false, wasForced: !forceOpen && previouslyForced });
	}
	const shown = open || (forceOpen && !forcedState.collapsed);
	const instant = !open && ((forceOpen && !forcedState.collapsed) || (!forceOpen && forcedState.wasForced));
	const toggleOpen = () => {
		if (shown) {
			setOpen(false);
			setForcedState({ active: forceOpen, nonce: forceOpenNonce, collapsed: forceOpen, wasForced: false });
		} else {
			setOpen(true);
			setForcedState({ active: forceOpen, nonce: forceOpenNonce, collapsed: false, wasForced: false });
		}
	};
	const [focused, setFocused] = useState(false);
	const engaged = open || focused;
	const { onEngage, engageId } = props;
	useEffect(() => {
		if (!onEngage || engageId === undefined || !engaged) return;
		onEngage(engageId, true);
		return () => onEngage(engageId, false);
	}, [onEngage, engageId, engaged]);
	const recovered = useSavedBashOutput({ name: props.name, running: props.running, result: props.result, toolCallId: props.toolCallId });
	const liveResult = recovered.result ?? (props.running ? partialToolResult(props.partialResult) : undefined);
	const call = resolveToolCall({ name: props.name, args: props.args, result: liveResult, running: props.running, intent: props.intent });
	const shell = useShellCommandHost(call.name, props.toolCallId, props.host, call.running, !!props.result);
	const summary = props.summary && (call.result || props.summary.status !== "ok") ? props.summary : friendlySummary(call);
	const reference = toolContextReference(call);
	const renderer = resolveToolRenderer(call.name, call.result?.details);
	const ToolIcon = ICONS[call.name] ?? Wrench;
	const running = summary.status === "running";
	const expired = summary.expired === true;
	const compactExpired = call.name === "wait" && expired && !props.verbose && !forceOpen;
	const details = detailsRecord(call.result);
	const progress = running && isMcpResult(details) ? mcpProgressOf(details?.progress) : null;
	const tail = running && !progress ? stripAnsi(replaceTabs(partialText(props.partialResult))) : "";

	const iconNode = expired ? (
		<span data-tool-expired="" className="relative inline-flex size-4 shrink-0 items-center justify-center text-fg-faint opacity-75" aria-hidden>
			<ToolIcon className="size-4" />
			<svg viewBox="0 0 16 16" aria-hidden="true" className="pointer-events-none absolute inset-0 size-4">
				<line x1="2" y1="14" x2="14" y2="2" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
			</svg>
		</span>
	) : (
		<ToolIcon className={cn("size-4 shrink-0 transition-colors duration-(--dur)", running ? "text-accent" : "text-fg-faint")} aria-hidden />
	);

	const rowBody = (
		<>
			{iconNode}
			<span className={cn("min-w-0 flex-1 truncate text-md transition-colors duration-(--dur)", running ? "text-fg" : expired ? "text-fg-faint" : "text-fg-muted group-hover/tool:text-fg")}>
				{t(summary.key, summary.values)}
			</span>
			<span
				className={cn(
					"ml-auto flex shrink-0 items-center justify-end gap-2.5 transition-opacity duration-(--dur-fast)",
					Boolean(props.inlineActions) &&
						"group-hover/action-row:min-w-36 group-hover/action-row:opacity-0 group-focus-within/action-row:min-w-36 group-focus-within/action-row:opacity-0 group-has-[[data-actions-open]]/action-row:min-w-36 group-has-[[data-actions-open]]/action-row:opacity-0",
				)}
			>
				<TranscriptTime timestamp={props.timestamp} previous={props.previousTime} inControl={!compactExpired} />
				{summary.added !== undefined && (
					<span className="shrink-0 font-mono text-sm">
						<span className="text-diff-add-text">+{summary.added}</span> <span className="text-diff-del-text">−{summary.removed}</span>
					</span>
				)}
			</span>
			<span data-tool-status={summary.status} className="inline-flex size-4 shrink-0 items-center justify-center">
				{running ? (
					<PulseDot label={t("generic.running", { tool: call.name })} />
				) : summary.status === "error" ? (
					<span className="inline-flex text-err" role="img" aria-label={tc("toolFailed")}>
						<X weight="bold" className="size-3.5" aria-hidden />
					</span>
				) : summary.status === "neutral" ? (
					<span className="inline-flex text-fg-faint" role="img" aria-label={summary.statusLabel ? t(summary.statusLabel) : undefined}>
						<Minus weight="bold" className="size-3.5" aria-hidden />
					</span>
				) : (
					<Check weight="bold" className="size-3.5 text-fg-faint" aria-hidden />
				)}
			</span>
			{!compactExpired && (
				<CaretRight
					className={cn(
						"size-3.5 shrink-0 text-fg-faint opacity-0 transition-[rotate,opacity] duration-(--dur) ease-(--ease-out) group-hover/tool:opacity-100 group-focus-within/tool:opacity-100",
						shown && "rotate-90 opacity-100",
					)}
					aria-hidden
				/>
			)}
		</>
	);

	return (
		<Rise
			play={props.arriving ?? false}
			distance={4}
			data-find-tool={props.toolCallId}
			data-find-match={props.findActive ? "active" : undefined}
			className={cn("group/tool", props.findActive && "rounded-md bg-accent-muted/45 px-2 -mx-2 ring-1 ring-accent")}
			onFocus={() => setFocused(true)}
			onBlur={event => {
				if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
			}}
		>
			{shell.availability}
			<div className="group/watch group/action-row relative">
				{compactExpired ? (
					<div
						data-context-tool-path={reference.path}
						data-context-url={reference.url}
						title={call.intent}
						className="-mx-2 flex h-8 w-[calc(100%+1rem)] items-center gap-2.5 rounded-md px-2 text-left transition-colors duration-(--dur-fast) group-hover/action-row:bg-hover"
					>
						{rowBody}
					</div>
				) : (
					<button
						type="button"
						data-context-tool-path={reference.path}
						data-context-url={reference.url}
						data-context-changes={reference.path && ["edit", "apply_patch", "write"].includes(call.name) && summary.status === "ok" ? "" : undefined}
						aria-expanded={shown}
						onClick={toggleOpen}
						title={call.intent}
						className="-mx-2 flex h-8 w-[calc(100%+1rem)] items-center gap-2.5 rounded-md px-2 text-left outline-none transition-colors duration-(--dur-fast) hover:bg-hover group-hover/action-row:bg-hover group-has-[[data-actions-open]]/action-row:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring group-has-[[data-live-watch]]/watch:pr-8.5"
					>
						{rowBody}
					</button>
				)}
				{props.inlineActions && (
					<div
						className={cn(
							"pointer-events-none absolute inset-y-0 z-1 flex items-center group-hover/action-row:pointer-events-auto group-focus-within/action-row:pointer-events-auto group-has-[[data-actions-open]]/action-row:pointer-events-auto",
							compactExpired ? "right-6" : "right-12 group-has-[[data-live-watch]]/watch:right-19",
						)}
					>
						{props.inlineActions}
					</div>
				)}
				{/* Watch follows the caret visually and the row toggle in tab order, with the same icon-center spacing. */}
				<div className="absolute inset-y-0 -right-1.5 z-1 flex items-center">
					<WatchAction name={props.name} args={props.args} callId={props.engageId} />
				</div>
			</div>
			{progress && !shown && <div className="pl-6.5"><McpProgressLine value={progress} /></div>}
			<Expand open={tail.length > 0 && !shown} instant={instant} className="pb-1.5 pl-6.5">
				<pre className="selectable max-h-24 overflow-hidden rounded-md bg-inset px-3 py-2 font-mono text-code whitespace-pre-wrap text-fg-muted">
					{tail.length > 1200 ? `…${tail.slice(-1200)}` : tail}
				</pre>
			</Expand>
			<Expand open={shown} instant={instant} className="selectable pt-1 pb-3 pl-6.5">
				{props.completedAt ? <div className="mb-2"><TranscriptTime timestamp={props.completedAt} label={tc("timestamp.finished")} /></div> : null}
				{call.intent && <p className="mb-2 text-sm text-fg-muted">{call.intent}</p>}
				{recovered.needed && recovered.status !== "ready" && (
					<div className="mb-3 flex flex-wrap items-center gap-2">
						<p role="status" className="text-sm text-fg-muted">
							{t(recovered.loading ? "bash.savedOutput.loading" : recovered.status === "too-large" ? "bash.savedOutput.tooLarge" : "bash.savedOutput.unavailable")}
						</p>
						<Button size="sm" variant="ghost" loading={recovered.loading} disabled={!recovered.canLoad} onClick={recovered.load}>
							{t("bash.savedOutput.load")}
						</Button>
					</div>
				)}
				<div className="tv-card tv-embedded">
					{renderer.Body ? (
						<renderer.Body name={call.name} args={call.args} result={call.result} running={call.running} host={shell.host} />
					) : (
						<div className="tv-body">
							<renderer.Summary name={call.name} args={call.args} result={call.result} running={call.running} host={shell.host} />
						</div>
					)}
				</div>
				{props.verbose && (
					<pre className="mt-2 max-h-60 overflow-auto rounded-md bg-inset px-3 py-2 font-mono text-code text-fg-muted">
						{JSON.stringify(call.args, null, 2)}
					</pre>
				)}
			</Expand>
		</Rise>
	);
});
