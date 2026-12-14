/**
 * Pure read-outs of a chat's transcript for the dock and the chat: the todo checklist and its updates, background
 * shell jobs, dev-server URLs printed by commands, the images and files omp made, the files each call changed, plan
 * checkbox steps, and helpers at work. Tolerant of partial/unknown shapes, since everything here comes from omp's
 * JSON over the wire.
 */
import type { SessionEntry } from "@oh-my-pi/pi-wire";
import type { NativeJob } from "@shared/contracts/native";
import type { ActiveTool, GuestSnapshot } from "../../collab/lib/client";
import { buildFileEdits, type FileEdit } from "./derive/edits";
import { buildHelpersByCall, buildHelpersOf, type Helper } from "./derive/helpers";
import { type BackgroundJob, buildBackgroundJobs } from "./derive/jobs";
import { buildChatOutputs, type ChatOutput, type MadeFiles, type OutputContext } from "./derive/outputs";
import { buildTodoUpdates, type TodoPhase, type TodoUpdate } from "./derive/todo";
import { buildTranscriptItems, setTranscriptItemsRunner, type TranscriptItem } from "./derive/transcript";

export { editTotals, type EditTotals, type FileEdit, type FileEditTotal } from "./derive/edits";
export {
	type ActivitySource,
	activityOf,
	EMPTY_HELPERS_BY_CALL,
	foldHelpers,
	type Helper,
	type HelperFold,
	type HelperJobSnapshot,
	type HelperStatus,
	helperJobSnapshots,
	helpersAtWork,
	helpersMayRun,
	ompRunning,
	progressStatus,
	RECENT_HELPERS,
	runningHelpers,
	settleHelper,
	stabilizeHelpersByCall,
	stripAssignmentPreamble,
	taskIdLabel,
	taskResultStatus,
	transcriptHelperStates,
} from "./derive/helpers";
export type { BackgroundJob } from "./derive/jobs";
export {
	type ChatOutput,
	commandPaths,
	IMAGE_EXT,
	type InlineImage,
	isIntactBase64,
	type MadeCandidate,
	type MadeFiles,
	madeCandidates,
	OPENABLE_EXT,
	type OutputAction,
	type OutputContext,
	type OutputRelation,
	PDF_EXT,
	resolveOutputPath,
} from "./derive/outputs";
export {
	type PlanStep,
	planChecklist,
	parsePhases,
	type TodoChange,
	type TodoChangeKind,
	type TodoCounts,
	type TodoPhase,
	type TodoStatus,
	type TodoTask,
	type TodoUpdate,
	todoChanges,
	todoCounts,
	type WorkSummary,
	workSummary,
} from "./derive/todo";
export { commandSummary, devServerUrls, type JobState, normalizeLocalUrl } from "./derive/transcript";

/**
 * Tool results paired with their calls (normalized like the transcript: `write` -> `xd://<tool>`
 * device calls become the device tool, with the device's own details) and custom messages, in order.
 * A call id counts once: a reconnect can deliver the same result again.
 */
function transcriptItems(entries: readonly SessionEntry[]): TranscriptItem[] {
	return buildTranscriptItems(entries);
}

setTranscriptItemsRunner(transcriptItems);

/** Phases from the newest successful `todo` result; null when omp never made a checklist. */
export function latestTodo(entries: readonly SessionEntry[]): TodoPhase[] | null {
	const updates = todoUpdates(entries);
	return updates.at(-1)?.phases ?? null;
}

/** Every successful `todo` result that carries a board, oldest first, each with the board it replaced. */
export function todoUpdates(entries: readonly SessionEntry[]): TodoUpdate[] {
	return buildTodoUpdates(entries);
}

/**
 * Background shell jobs: `bash` calls that went async (details.async), updated by `job` and `wait` results and closed
 * by omp's `async-result` deliveries.
 */
export function backgroundJobs(
	entries: readonly SessionEntry[],
	ompLive: boolean,
	activeTools?: ReadonlyMap<string, ActiveTool>,
	backgroundTools?: ReadonlyMap<string, ActiveTool>,
	cwd: string | null = null,
	nativeJobs?: readonly NativeJob[],
	processStartedAt?: number | null,
): BackgroundJob[] {
	return buildBackgroundJobs(entries, ompLive, activeTools, backgroundTools, cwd, nativeJobs, processStartedAt);
}

/** Images, PDFs and files omp made or showed in a chat, newest first. */
export function chatOutputs(entries: readonly SessionEntry[], context: OutputContext, made: MadeFiles = {}): ChatOutput[] {
	return buildChatOutputs(entries, context, made);
}

/** Files each successful `edit`, local-file `write` and `ast_edit` call changed, by tool call id. */
export function fileEdits(entries: readonly SessionEntry[], context: OutputContext): Map<string, FileEdit[]> {
	return buildFileEdits(entries, context);
}

/** Subagents from the collab `agents` list merged with their task progress and lifecycle. */
export function helpersOf(guest: Pick<GuestSnapshot, "agents" | "progress" | "lifecycle"> | null | undefined, ompLive: boolean): Helper[] {
	return buildHelpersOf(guest, ompLive);
}

/** The helpers each `task` call started, by tool call id, in the order the call listed them. */
export function helpersByCall(guest: Pick<GuestSnapshot, "agents" | "progress" | "lifecycle"> | null | undefined, ompLive: boolean): ReadonlyMap<string, readonly Helper[]> {
	return buildHelpersByCall(guest, ompLive);
}
