/**
 * Pure read-outs of a chat's transcript for the dock and the chat: the todo checklist and its updates, background
 * shell jobs, dev-server URLs printed by commands, the images and files omp made, the files each call changed, plan
 * checkbox steps, and helpers at work. Tolerant of partial/unknown shapes, since everything here comes from omp's
 * JSON over the wire.
 */
import { type AgentProgress, type AgentSnapshot, type SessionEntry, type SubagentLifecyclePayload, toolIntentLabel, type ToolResultMessage } from "@oh-my-pi/pi-wire";
import type { NativeJob } from "@shared/contracts/native";
import type { PaneMadeFile, PaneMadeQuery } from "@shared/contracts/panes";
import { outputPathInFolder, outputPathKey } from "@shared/outputPaths";
import { IMAGE_EXT } from "@shared/imageTypes";
import type { ActiveTool, GuestSnapshot } from "../../collab/lib/client";
import { isReplyWrite, resolveToolCall } from "../../chat/friendly";
import { type JobStatus, parseNotice } from "../../chat/transcript/notices";
import type { SessionView } from "../../state/session";
import { extractSavedImagePaths, partitionToolCommandImages, toolCommandRecords } from "../../tool-render/toolCommands";
import { isRecord, num, str } from "../../tool-render/util";
import { completionPercentOf, jobWidgetOf, type JobWidgetView } from "./jobWidgets";

export type TodoStatus = "pending" | "in_progress" | "completed" | "abandoned";

export interface TodoTask {
	content: string;
	status: TodoStatus;
}

export interface TodoPhase {
	name: string;
	tasks: TodoTask[];
}

export type JobState = "running" | "completed" | "failed" | "cancelled";

export interface BackgroundJob {
	jobId: string;
	command: string;
	/** What the model said the command is for (the call's `i` intent), the row's title; null for calls without one. */
	intent: string | null;
	/** omp's one-line description of a running job, supplied by the private extension. */
	caption?: string | null;
	state: JobState;
	/** Last output omp saw for this job (start preview, poll snapshot or final result). */
	output: string;
	/** Epoch ms the call started; null when unknown. */
	startedAt: number | null;
	/** omp's own run time from a delivery or job snapshot, once settled; null while running or when omp gave none. */
	durationMs: number | null;
	/** The shell's exit code when the output reports one ("Command exited with code N"). */
	exitCode: number | null;
	/** The call's folder, falling back to its session header when none was specified. */
	cwd?: string | null;
	widget?: JobWidgetView | null;
	/** The tool call that started the job, when its result or live frame names it. omp reuses job ids across processes. */
	toolCallId?: string;
	/** Process-scoped key distinguishing reused job ids across omp restarts, even when toolCallId and startedAt are absent. */
	processKey?: string;
}

type TranscriptItem =
	| {
			kind: "result";
			name: string;
			args: Record<string, unknown>;
			details: Record<string, unknown> | null;
			message: ToolResultMessage;
			/** Epoch ms the call started, never after the result; the result time when unknown. */
			start: number;
			/** The call's intent (omp's `i` argument), when the model gave one. */
			intent: string | null;
			/** True for synthetic sub-command items expanded from `bash` `details.toolCommands`. */
			fromToolCommand?: true;
			/** True for a `bash` item whose images moved to its lone `generate_image` sub-command item. */
			imagesMoved?: true;
	  }
	| { kind: "custom"; customType: string; details: unknown; time: number; entry: Extract<SessionEntry, { type: "custom_message" }> }
	/**
	 * omp's `session_exit` record (`AgentSession.#recordSessionExit` in session/agent-session.ts, written on normal and
	 * fatal teardown): the omp process that wrote the entries before it has ended, and its helpers and jobs with it.
	 * A crash that skips teardown writes none.
	 */
	| { kind: "exit" };

function resultText(message: { content: readonly unknown[] }): string {
	return message.content.map(block => (isRecord(block) && block.type === "text" ? str(block.text) ?? "" : "")).join("");
}

/** When a call started: omp's `tool_execution_start` entry (saved sessions only) or the assistant message that made it. */
function startTime(recorded: number | undefined, called: number | undefined, end: number): number {
	for (const time of [recorded, called]) if (time !== undefined && Number.isFinite(time) && time > 0 && time <= end) return time;
	return end;
}

/** A call's intent: omp records it on the call, and the model sends it as the `i` argument. */
function callIntent(call: { intent?: string; arguments?: unknown }): string | null {
	const raw = (call.intent ?? (isRecord(call.arguments) ? str(call.arguments.i) : null))?.trim();
	return raw ? toolIntentLabel(raw) : null;
}

const transcriptItemsCache = new WeakMap<readonly SessionEntry[], readonly TranscriptItem[]>();

function getTranscriptItems(entries: readonly SessionEntry[]): readonly TranscriptItem[] {
	const cached = transcriptItemsCache.get(entries);
	if (cached) return cached;
	const items = transcriptItems(entries);
	transcriptItemsCache.set(entries, items);
	return items;
}

/**
 * Tool results paired with their calls (normalized like the transcript: `write` → `xd://<tool>`
 * device calls become the device tool, with the device's own details) and custom messages, in order.
 * A call id counts once: a reconnect can deliver the same result again.
 */
function transcriptItems(entries: readonly SessionEntry[]): TranscriptItem[] {
	const calls = new Map<string, { name: string; args: unknown; time: number; intent: string | null }>();
	const starts = new Map<string, number>();
	const answered = new Set<string>();
	const items: TranscriptItem[] = [];
	for (const entry of entries) {
		if (entry.type === "custom") {
			if (entry.customType === "session_exit") items.push({ kind: "exit" });
			if (entry.customType === "tool_execution_start" && isRecord(entry.data)) {
				const id = str(entry.data.toolCallId);
				const rawStart = typeof entry.data.startedAt === "string" && entry.data.startedAt.trim().length > 0 ? entry.data.startedAt : null;
				const parsedStart = rawStart !== null ? Date.parse(rawStart) : Number.NaN;
				const ms = Number.isFinite(parsedStart) ? parsedStart : Date.parse(entry.timestamp);
				if (id && Number.isFinite(ms)) starts.set(id, ms);
			}
			continue;
		}
		if (entry.type === "custom_message") {
			items.push({ kind: "custom", customType: entry.customType, details: entry.details, time: Date.parse(entry.timestamp), entry });
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "toolCall") calls.set(block.id, { name: block.name, args: block.arguments, time: message.timestamp, intent: callIntent(block) });
			}
			continue;
		}
		if (message.role !== "toolResult" || answered.has(message.toolCallId)) continue;
		answered.add(message.toolCallId);
		const call = calls.get(message.toolCallId);
		const view = resolveToolCall({
			name: call?.name ?? message.toolName,
			args: call?.args ?? {},
			result: { content: message.content, details: message.details, isError: message.isError },
			running: false,
		});
		const details = view.result?.details;
		const start = startTime(starts.get(message.toolCallId), call?.time, message.timestamp);
		const commands = view.name === "bash" ? toolCommandRecords(view.result) : [];
		if (commands.length > 0) {
			const { byIndex, remaining } = partitionToolCommandImages(str(view.args.command), view.result, commands);
			const textBlocks = message.content.filter(block => block.type === "text");
			const imagesMoved = byIndex.size > 0;
			const outerMessage: ToolResultMessage = imagesMoved
				? { ...message, content: [...textBlocks, ...(remaining as ToolResultMessage["content"])] }
				: message;
			items.push({ kind: "result", name: view.name, args: view.args, details: isRecord(details) ? details : null, message: outerMessage, start, intent: call?.intent ?? null, ...(imagesMoved ? { imagesMoved: true as const } : {}) });
			for (const [index, record] of commands.entries()) {
				if (record.mode !== "execute") continue;
				items.push({
					kind: "result",
					name: record.tool,
					args: record.args,
					details: isRecord(record.inner) ? record.inner : null,
					message: {
						...message,
						toolName: record.tool,
						content: (byIndex.get(index) ?? []) as ToolResultMessage["content"],
						isError: record.exitCode !== 0,
					},
					start,
					intent: call?.intent ?? null,
					fromToolCommand: true,
				});
			}
		} else {
			items.push({ kind: "result", name: view.name, args: view.args, details: isRecord(details) ? details : null, message, start, intent: call?.intent ?? null });
		}
	}
	return items;
}

const TODO_STATUSES: Record<TodoStatus, true> = { pending: true, in_progress: true, completed: true, abandoned: true };

function isTodoStatus(value: string): value is TodoStatus {
	return Object.hasOwn(TODO_STATUSES, value);
}

/** A `todo` result's `details.phases`, with unknown statuses read as pending. */
export function parsePhases(raw: unknown[]): TodoPhase[] {
	const phases: TodoPhase[] = [];
	for (const phase of raw) {
		if (!isRecord(phase)) continue;
		const tasks: TodoTask[] = [];
		if (Array.isArray(phase.tasks)) {
			for (const task of phase.tasks) {
				if (!isRecord(task)) continue;
				const status = str(task.status) ?? "pending";
				tasks.push({
					content: str(task.content) ?? "",
					status: isTodoStatus(status) ? status : "pending",
				});
			}
		}
		phases.push({ name: str(phase.name) ?? "", tasks });
	}
	return phases;
}

/** Phases from the newest successful `todo` result; null when omp never made a checklist. */
export function latestTodo(entries: readonly SessionEntry[]): TodoPhase[] | null {
	const updates = todoUpdates(entries);
	return updates.at(-1)?.phases ?? null;
}

export interface TodoUpdate {
	/** The `todo` call's id. */
	callId: string;
	phases: TodoPhase[];
	/** The board before this update; null for the chat's first board. */
	previous: TodoPhase[] | null;
}

const todoUpdatesCache = new WeakMap<readonly SessionEntry[], TodoUpdate[]>();

/** Every successful `todo` result that carries a board, oldest first, each with the board it replaced. */
export function todoUpdates(entries: readonly SessionEntry[]): TodoUpdate[] {
	const cached = todoUpdatesCache.get(entries);
	if (cached) return cached;
	const updates: TodoUpdate[] = [];
	for (const item of getTranscriptItems(entries)) {
		if (item.kind !== "result" || item.name !== "todo" || item.message.isError || !Array.isArray(item.details?.phases)) continue;
		updates.push({ callId: item.message.toolCallId, phases: parsePhases(item.details.phases), previous: updates.at(-1)?.phases ?? null });
	}
	todoUpdatesCache.set(entries, updates);
	return updates;
}

export interface TodoCounts {
	done: number;
	total: number;
	abandoned: number;
}

/** Completed of all tasks; abandoned tasks count apart and stay out of the total, since nobody will finish them. */
export function todoCounts(phases: readonly TodoPhase[]): TodoCounts {
	let done = 0;
	let total = 0;
	let abandoned = 0;
	for (const phase of phases) {
		for (const task of phase.tasks) {
			if (task.status === "abandoned") abandoned++;
			else {
				total++;
				if (task.status === "completed") done++;
			}
		}
	}
	return { done, total, abandoned };
}

export type TodoChangeKind = "completed" | "started" | "abandoned" | "reopened" | "added" | "removed";

export interface TodoChange {
	kind: TodoChangeKind;
	task: string;
}

const CHANGE_ORDER: Record<TodoChangeKind, number> = { completed: 0, started: 1, abandoned: 2, reopened: 3, added: 4, removed: 5 };

/**
 * What one board update changed, matched by task text (repeats pair up in order): status moves, then new and dropped
 * tasks. Ordered by kind, then board order.
 */
export function todoChanges(previous: readonly TodoPhase[] | null, next: readonly TodoPhase[]): TodoChange[] {
	const before = new Map<string, TodoStatus[]>();
	for (const task of previous?.flatMap(phase => phase.tasks) ?? []) before.set(task.content, [...(before.get(task.content) ?? []), task.status]);
	const changes: TodoChange[] = [];
	for (const task of next.flatMap(phase => phase.tasks)) {
		const statuses = before.get(task.content);
		const was = statuses?.shift();
		if (was === undefined) {
			changes.push({ kind: "added", task: task.content });
			continue;
		}
		if (was === task.status) continue;
		if (task.status === "completed") changes.push({ kind: "completed", task: task.content });
		else if (task.status === "in_progress") changes.push({ kind: "started", task: task.content });
		else if (task.status === "abandoned") changes.push({ kind: "abandoned", task: task.content });
		else changes.push({ kind: "reopened", task: task.content });
	}
	for (const [task, statuses] of before) for (let n = 0; n < statuses.length; n++) changes.push({ kind: "removed", task });
	return changes.map((change, index) => ({ change, index })).sort((a, b) => CHANGE_ORDER[a.change.kind] - CHANGE_ORDER[b.change.kind] || a.index - b.index).map(({ change }) => change);
}

const JOB_STATES: Record<JobState, true> = { running: true, completed: true, failed: true, cancelled: true };

function isJobState(value: unknown): value is JobState {
	return typeof value === "string" && Object.hasOwn(JOB_STATES, value);
}

/** A delivered result's outcome (chat/transcript/notices.ts reads it from omp's `<task-result status>` or exit line). */
const DELIVERED_STATE: Record<JobStatus, JobState> = { ok: "completed", failed: "failed", stopped: "cancelled" };

/** One background job's state as one transcript item reports it. `label` is the command, or the helper's id for a task job. */
interface JobReport {
	id: string;
	type: string | null;
	label: string | null;
	intent: string | null;
	state: JobState;
	output: string | null;
	/** omp's run time for the job, when the report carries one. */
	durationMs: number | null;
	cwd?: string | null;
	widget?: JobWidgetView | null;
	/** An `async-result` delivery, which ends the job; snapshots may say it still runs. */
	delivered: boolean;
}

/** Job states an item reports: omp's `async-result` deliveries and the job lists of `job` polls and `wait` results. */
function jobReports(item: TranscriptItem): JobReport[] {
	if (item.kind === "custom") {
		if (item.customType !== "async-result") return [];
		const notice = parseNotice(item.entry);
		if (notice.kind !== "jobs") return [];
		return notice.jobs.map(job => ({
			id: job.id,
			type: job.type,
			label: job.label,
			intent: null,
			state: DELIVERED_STATE[job.status],
			output: job.result,
			durationMs: job.durationMs,
			delivered: true,
		}));
	}
	if (item.kind !== "result" || (item.name !== "job" && item.name !== "wait") || !Array.isArray(item.details?.jobs)) return [];
	return item.details.jobs.flatMap((job): JobReport[] => {
		if (!isRecord(job)) return [];
		const id = str(job.id);
		const state = job.status;
		if (!id || !isJobState(state)) return [];
		const durationMs = num(job.durationMs);
		return [
			{
				id,
				type: str(job.type),
				label: str(job.agentUrlId) ?? str(job.label),
				intent: (() => { const raw = str(job.intent)?.trim(); return raw ? toolIntentLabel(raw) : null; })(),
				state,
				output: str(job.resultText) || str(job.errorText),
				durationMs: durationMs !== null && durationMs >= 0 ? durationMs : null,
				cwd: str(job.cwd),
				widget: jobWidgetOf(job.widget),
				delivered: false,
			},
		];
	});
}

/** omp's closing line for a shell command that failed (`Command exited with code N`). */
const EXIT_LINE = /(?:^|\n)Command exited with code (-?\d+)\s*$/;

function exitCodeOf(output: string): number | null {
	const code = EXIT_LINE.exec(output.trimEnd())?.[1];
	return code === undefined ? null : Number(code);
}

interface BackgroundJobsCacheSlot {
	ompLive: boolean;
	activeTools: ReadonlyMap<string, ActiveTool> | undefined;
	backgroundTools: ReadonlyMap<string, ActiveTool> | undefined;
	cwd: string | null;
	nativeJobs: readonly NativeJob[] | undefined;
	processStartedAt: number | null | undefined;
	value: BackgroundJob[];
}

const backgroundJobsCache = new WeakMap<readonly SessionEntry[], BackgroundJobsCacheSlot[]>();
const MAX_BACKGROUND_JOB_SLOTS = 4;

/**
 * Background shell jobs: `bash` calls that went async (details.async), updated by `job` and `wait` results and closed
 * by omp's `async-result` deliveries. A job omp never reported finished before its process ended (a `session_exit`
 * record, no omp running this chat now, or a start before the running omp instance registered) shows as cancelled.
 * Running jobs come first, then the rest; newest first within each, as omp's `/jobs` lists them.
 */
export function backgroundJobs(entries: readonly SessionEntry[], ompLive: boolean, activeTools?: ReadonlyMap<string, ActiveTool>, backgroundTools?: ReadonlyMap<string, ActiveTool>, cwd: string | null = null, nativeJobs?: readonly NativeJob[], processStartedAt?: number | null): BackgroundJob[] {
	const slots = backgroundJobsCache.get(entries);
	if (slots) {
		for (const slot of slots) {
			if (
				Object.is(slot.ompLive, ompLive)
				&& Object.is(slot.activeTools, activeTools)
				&& Object.is(slot.backgroundTools, backgroundTools)
				&& Object.is(slot.cwd, cwd)
				&& Object.is(slot.nativeJobs, nativeJobs)
				&& Object.is(slot.processStartedAt, processStartedAt)
			) {
				return slot.value;
			}
		}
	}
	const jobs = new Map<string, BackgroundJob>();
	const upsert = (jobId: string, patch: Partial<BackgroundJob>) => {
		const existing: BackgroundJob = jobs.get(jobId) ?? {
			jobId,
			command: "",
			intent: null,
			state: "running",
			output: "",
			startedAt: null,
			durationMs: null,
			exitCode: null,
			cwd: null,
			widget: null,
		};
		jobs.set(jobId, { ...existing, ...patch });
	};
	let processEpoch = 0;
	const jobEpoch = new Map<string, number>();
	const jobScope = new Map<string, "previous" | "current">();
	const archivedJobs = new Map<string, BackgroundJob>();
	const archivedJobIds = new Set<string>();
	const savedReports = new Map<string, JobReport>();
	/** When the latest poll or delivery for each job in the active process was saved. */
	const reportedAt = new Map<string, number>();
	const scopeOf = (time: number): "previous" | "current" => (typeof processStartedAt === "number" && time < processStartedAt ? "previous" : "current");
	const reportKey = (jobId: string, scope: "previous" | "current") => `${jobId}:${scope}`;
	const archiveJob = (job: BackgroundJob, epoch: number, scope: "previous" | "current") => {
		const key = `${epoch}:${scope}:${job.jobId}`;
		if (!archivedJobs.has(key)) {
			archivedJobs.set(key, {
				...job,
				processKey: job.processKey ?? `${epoch}:${scope}`,
				state: job.state === "running" ? "cancelled" : job.state,
			});
		}
		archivedJobIds.add(job.jobId);
	};
	const clearActiveJob = (jobId: string) => {
		jobs.delete(jobId);
		jobEpoch.delete(jobId);
		jobScope.delete(jobId);
		savedReports.delete(reportKey(jobId, "current"));
		reportedAt.delete(jobId);
	};
	const archiveEarlierProcess = (jobId: string, time: number) => {
		const existing = jobs.get(jobId);
		if (!existing || scopeOf(time) !== "current" || jobScope.get(jobId) !== "previous") return false;
		archiveJob(existing, jobEpoch.get(jobId) ?? processEpoch, "previous");
		clearActiveJob(jobId);
		return true;
	};
	const stopRunning = (exitingProcess = false) => {
		if (exitingProcess) {
			for (const job of jobs.values()) {
				archiveJob(job, jobEpoch.get(job.jobId) ?? processEpoch, jobScope.get(job.jobId) ?? "current");
			}
			jobs.clear();
			jobEpoch.clear();
			jobScope.clear();
			savedReports.clear();
			reportedAt.clear();
			processEpoch += 1;
			return;
		}
		for (const job of jobs.values()) {
			if (job.state === "running") upsert(job.jobId, { state: "cancelled" });
		}
	};
	for (const item of getTranscriptItems(entries)) {
		if (item.kind === "exit") {
			stopRunning(true);
			continue;
		}
		if (item.kind === "result" && (item.name === "bash" || item.name === "eval") && item.details) {
			const hasAsync = isRecord(item.details.async);
			const published = item.name === "bash" && Array.isArray(item.details.backgroundJobs) ? item.details.backgroundJobs : null;
			if (hasAsync || published) {
				const folder = str(item.details.cwd) ?? str(item.args.cwd);
				const resolvedCwd = folder ? resolveOutputPath(folder, { cwd, home: null }) ?? folder : cwd;
				if (hasAsync) {
					const async = item.details.async as Record<string, unknown>;
					const jobId = str(async.jobId);
					const state = async.state;
					if (jobId && isJobState(state)) {
						const scope = scopeOf(item.start);
						archiveEarlierProcess(jobId, item.start);
						jobEpoch.set(jobId, processEpoch);
						jobScope.set(jobId, scope);
						upsert(jobId, { processKey: `${processEpoch}:${scope}`, command: str(item.args.command) ?? str(item.args.code) ?? "", cwd: resolvedCwd, intent: item.intent, state, output: resultText(item.message), startedAt: item.start, durationMs: null, exitCode: null, caption: null, widget: null, toolCallId: item.message.toolCallId });
					}
				}
				// omp 19.4.10+ foreground `cmd &` shells publish background child jobs on `details.backgroundJobs`.
				// Publication establishes identity and start time while preserving any outcome a `wait` poll already recorded for the same process.
				if (published) {
					const reportScope = scopeOf(item.start);
					for (const raw of published) {
						if (!isRecord(raw)) continue;
						const childId = str(raw.id);
						if (!childId) continue;
						archiveEarlierProcess(childId, item.start);
						const existing = jobs.get(childId);
						const sameProcess = existing !== undefined && jobScope.get(childId) === reportScope;
						const scopeReport = savedReports.get(reportKey(childId, reportScope));
						const prior = sameProcess ? existing : undefined;
						const outcomeState = scopeReport ? scopeReport.state : prior?.state;
						const keepOutcome = outcomeState !== undefined && outcomeState !== "running";
						const outcomeOutput = scopeReport?.output ?? prior?.output ?? "";
						jobEpoch.set(childId, processEpoch);
						jobScope.set(childId, reportScope);
						upsert(childId, {
							processKey: prior?.processKey ?? `${processEpoch}:${reportScope}`,
							command: str(raw.label) || scopeReport?.label || prior?.command || "",
							cwd: scopeReport?.cwd || prior?.cwd || resolvedCwd,
							intent: scopeReport?.intent ?? prior?.intent ?? item.intent,
							state: keepOutcome ? outcomeState : "running",
							output: outcomeOutput,
							startedAt: item.start,
							durationMs: keepOutcome ? (scopeReport?.durationMs ?? prior?.durationMs ?? null) : null,
							exitCode: keepOutcome ? (exitCodeOf(outcomeOutput) ?? prior?.exitCode ?? null) : null,
							caption: keepOutcome ? (prior?.caption ?? null) : null,
							widget: scopeReport?.widget ?? prior?.widget ?? null,
							toolCallId: item.message.toolCallId,
						});
					}
				}
				continue;
			}
		}
		for (const report of jobReports(item)) {
			if (report.type && report.type !== "bash" && report.type !== "eval") continue;
			const reportAt = item.kind === "result" ? item.message.timestamp : item.kind === "custom" ? item.time : 0;
			const reportScope = scopeOf(reportAt);
			archiveEarlierProcess(report.id, reportAt);
			const existing = jobs.get(report.id);
			if (!existing && report.type !== "bash" && report.type !== "eval") continue;
			reportedAt.set(report.id, reportAt);
			if (!existing) {
				jobEpoch.set(report.id, processEpoch);
				jobScope.set(report.id, reportScope);
				upsert(report.id, { processKey: `${processEpoch}:${reportScope}`, command: report.label ?? "", intent: report.intent, state: report.state });
			}
			const currentJob = existing && jobScope.get(report.id) === reportScope ? existing : undefined;
			const key = reportKey(report.id, reportScope);
			const previousReport = savedReports.get(key);
			const reportState = report.delivered && previousReport && previousReport.state !== "running" ? previousReport.state : report.state;
			// A delivery ends a running job. A poll in the same process can establish its outcome.
			const state = report.delivered && currentJob && currentJob.state !== "running" ? currentJob.state : reportState;
			const savedReport: JobReport = {
				...report,
				label: report.label ?? previousReport?.label ?? null,
				intent: report.intent ?? previousReport?.intent ?? null,
				state,
				output: report.output ?? previousReport?.output ?? null,
				durationMs: report.durationMs ?? previousReport?.durationMs ?? null,
				cwd: report.cwd ?? previousReport?.cwd ?? null,
				widget: report.widget ?? previousReport?.widget ?? null,
			};
			savedReports.set(key, savedReport);
			const output = savedReport.output ?? currentJob?.output ?? "";
			upsert(report.id, {
				state,
				output,
				...(savedReport.intent ? { intent: savedReport.intent } : {}),
				...(savedReport.cwd ? { cwd: savedReport.cwd } : {}),
				...(savedReport.widget ? { widget: savedReport.widget } : {}),
				...(state !== "running" ? { durationMs: savedReport.durationMs ?? currentJob?.durationMs ?? null, exitCode: exitCodeOf(output) ?? currentJob?.exitCode ?? null } : {}),
			});
		}
	}
	// A resumed chat's omp cannot be running jobs an earlier process started, even when that process left no exit record.
	if (ompLive && typeof processStartedAt === "number") {
		for (const job of jobs.values()) {
			if (job.state !== "running" || jobScope.get(job.jobId) !== "previous") continue;
			upsert(job.jobId, { state: "cancelled" });
		}
	}
	// Snapshot saved job owners before live frames mutate `jobs`, so ownership checks stay order-independent.
	const savedJobOwners = new Map<string, string>();
	for (const [id, job] of jobs) {
		if (job.toolCallId) savedJobOwners.set(id, job.toolCallId);
	}
	const frameEntries = [
		...(activeTools ? [...activeTools.values()].map(tool => ({ tool, fromBackground: false })) : []),
		...(backgroundTools ? [...backgroundTools.values()].map(tool => ({ tool, fromBackground: true })) : []),
	];
	/**
	 * The job a live frame's call started. Active foreground bash calls also run as managed jobs, so only
	 * explicit async args, already-ended background bash updates (omp 19.4.10+ cmd & / promoted jobs) or a
	 * saved job owned by the same call count.
	 */
	const startedJob = (tool: ActiveTool, fromBackground: boolean): string | null => {
		const details = isRecord(tool.partialResult) && isRecord(tool.partialResult.details) ? tool.partialResult.details : null;
		if (!isRecord(details?.async)) return null;
		const jobId = str(details.async.jobId);
		if (!jobId) return null;
		if (tool.toolName === "eval") return jobId;
		if (fromBackground && tool.toolName === "bash") return jobId;
		if (isRecord(tool.args) && tool.args.async === true) return jobId;
		if (savedJobOwners.get(jobId) === tool.toolCallId) return jobId;
		return null;
	};
	/**
	 * Polls and deliveries name no call, and omp reuses job ids across processes. A settled row takes a call only when
	 * one frame from the current omp process started that job before the report was saved; otherwise the owner stays unknown.
	 */
	const reportOwner = (jobId: string): string | null => {
		const reported = reportedAt.get(jobId);
		if (reported === undefined) return null;
		const ownerIds = new Set<string>();
		for (const { tool, fromBackground } of frameEntries) {
			if (startedJob(tool, fromBackground) === jobId && tool.startedAt <= reported && (typeof processStartedAt !== "number" || tool.startedAt >= processStartedAt)) {
				ownerIds.add(tool.toolCallId);
			}
		}
		return ownerIds.size === 1 ? ([...ownerIds][0] ?? null) : null;
	};
	/**
	 * Live output from a tool update frame. omp's bash producer strips `output` from `onUpdate` details and
	 * puts the text in `partialResult.content`, so both bash and eval fall back to `content` when `details.output` is absent.
	 */
	const liveOutput = (tool: ActiveTool, partial: Record<string, unknown> | null, details: Record<string, unknown> | null): string | null => {
		const fromDetails = str(details?.output);
		if (fromDetails) return fromDetails;
		if ((tool.toolName === "bash" || tool.toolName === "eval") && Array.isArray(partial?.content)) {
			const text = resultText({ content: partial.content });
			if (text) return text;
		}
		return fromDetails;
	};
	const livePolledJobs = new Set<string>();
	const liveTerminalPollAt = new Map<string, number>();
	for (const { tool, fromBackground } of frameEntries) {
		if (typeof processStartedAt === "number" && tool.startedAt < processStartedAt) continue;
		const partial = isRecord(tool.partialResult) ? tool.partialResult : null;
		const details = partial && isRecord(partial.details) ? partial.details : null;
		if (Array.isArray(details?.jobs)) {
			for (const raw of details.jobs) {
				if (!isRecord(raw)) continue;
				const id = str(raw.id);
				if (!id || (raw.type !== "bash" && raw.type !== "eval") || !isJobState(raw.status)) continue;
				archiveEarlierProcess(id, tool.startedAt);
				const existing = jobs.get(id);
				if (existing && existing.startedAt !== null && tool.startedAt < existing.startedAt) continue;
				livePolledJobs.add(id);
				if (existing && existing.state !== "running") continue;
				if (raw.status !== "running") {
					const previous = liveTerminalPollAt.get(id);
					if (previous === undefined || tool.startedAt > previous) liveTerminalPollAt.set(id, tool.startedAt);
				}
				const output = str(raw.resultText) || str(raw.errorText);
				const widget = jobWidgetOf(raw.widget);
				const rawIntent = str(raw.intent)?.trim();
				const intent = rawIntent ? toolIntentLabel(rawIntent) : undefined;
				const scope = scopeOf(tool.startedAt);
				jobEpoch.set(id, processEpoch);
				jobScope.set(id, scope);
				upsert(id, {
					processKey: existing?.processKey ?? `${processEpoch}:${scope}`,
					command: existing?.command || str(raw.label) || "",
					...(intent ? { intent } : {}),
					state: raw.status,
					...(output ? { output } : {}),
					...(widget ? { widget } : {}),
					...(str(raw.cwd) ? { cwd: str(raw.cwd) } : {}),
				});
			}
		}
		const jobId = startedJob(tool, fromBackground);
		if (!jobId) continue;
		const args = isRecord(tool.args) ? tool.args : null;
		archiveEarlierProcess(jobId, tool.startedAt);
		const async = isRecord(details?.async) ? details.async : null;
		const output = liveOutput(tool, partial, details);
		const existing = jobs.get(jobId);
		// A saved poll or delivery can be newer than the last live frame kept for this call.
		if (existing && existing.state !== "running") {
			if (!existing.toolCallId && reportOwner(jobId) === tool.toolCallId) upsert(jobId, { toolCallId: tool.toolCallId });
			continue;
		}
		const state = isJobState(async?.state) ? async.state : existing?.state ?? "running";
		const folder = str(details?.cwd) ?? (args ? str(args.cwd) : null);
		const scope = scopeOf(tool.startedAt);
		jobEpoch.set(jobId, processEpoch);
		jobScope.set(jobId, scope);
		upsert(jobId, {
			processKey: existing?.processKey ?? `${processEpoch}:${scope}`,
			command: (args ? (str(args.command) ?? str(args.code)) : null) ?? existing?.command ?? "",
			intent: callIntent({ intent: tool.intent, arguments: args ?? undefined }) ?? existing?.intent ?? null,
			cwd: folder ? resolveOutputPath(folder, { cwd, home: null }) ?? folder : existing?.cwd ?? cwd,
			state,
			startedAt: existing?.startedAt ?? tool.startedAt,
			toolCallId: tool.toolCallId,
			...(output ? { output } : {}),
		});
	}
	// Metadata cannot revive a settled job or create a shell row for a helper owned by the same session.
	if (ompLive) for (const native of nativeJobs ?? []) {
		const job = jobs.get(native.id);
		if (job?.state === "running") upsert(native.id, { intent: job.intent || native.intent, caption: native.caption });
	}
	if (!ompLive) stopRunning();
	const exitedRows = [...archivedJobs.values()];
	const currentRows = new Map(jobs);
	const currentFrames: BackgroundJob[] = [];
	for (const jobId of archivedJobIds) {
		const savedJob = jobs.get(jobId);
		const savedReport = savedReports.get(reportKey(jobId, "current"));
		const reportOwnerId = reportOwner(jobId);
		const maxArchivedStart = Math.max(-1, ...exitedRows.filter(row => row.jobId === jobId).map(row => row.startedAt ?? -1));
		// Deduplicate by toolCallId (preferring the later backgroundTools frame) if a call transiently appears in both maps.
		const candidatesByCall = new Map<string, ActiveTool>();
		for (const { tool, fromBackground } of frameEntries) {
			if (startedJob(tool, fromBackground) === jobId && tool.startedAt > maxArchivedStart && (typeof processStartedAt !== "number" || tool.startedAt >= processStartedAt)) {
				candidatesByCall.set(tool.toolCallId, tool);
			}
		}
		const candidates = [...candidatesByCall.values()];
		const owners = reportOwnerId ? candidates.filter(tool => tool.toolCallId === reportOwnerId) : candidates;
		currentRows.delete(jobId);
		if (owners.length) {
			const livePollTime = liveTerminalPollAt.get(jobId);
			for (const owner of owners) {
				const report = owner.toolCallId === reportOwnerId ? savedReport : undefined;
				const matchedSaved = savedJob && (
					savedJob.toolCallId === owner.toolCallId
					|| (!savedJob.toolCallId && owners.length === 1 && livePollTime !== undefined && owner.startedAt <= livePollTime)
				) ? savedJob : undefined;
				const args = isRecord(owner.args) ? owner.args : {};
				const partial = isRecord(owner.partialResult) ? owner.partialResult : null;
				const details = partial && isRecord(partial.details) ? partial.details : null;
				const folder = str(details?.cwd) ?? str(args.cwd) ?? report?.cwd;
				const async = isRecord(details?.async) ? details.async : null;
				const frameState = isJobState(async?.state) ? async.state : null;
				const frameOutput = liveOutput(owner, partial, details);
				const reportTerminal = report !== undefined && report.state !== "running";
				const frameTerminal = frameState !== null && frameState !== "running";
				const savedTerminal = matchedSaved !== undefined && matchedSaved.state !== "running";
				const state = reportTerminal
					? report.state
					: frameTerminal
						? frameState
						: savedTerminal
							? matchedSaved.state
							: frameState ?? report?.state ?? matchedSaved?.state ?? "running";
				const output = reportTerminal
					? (report.output ?? frameOutput ?? matchedSaved?.output ?? "")
					: frameTerminal
						? (frameOutput ?? report?.output ?? matchedSaved?.output ?? "")
						: savedTerminal
							? (matchedSaved.output || frameOutput || report?.output || "")
							: (frameOutput ?? report?.output ?? matchedSaved?.output ?? "");
				const native = owners.length === 1 ? nativeJobs?.find(job => job.id === jobId) : undefined;
				currentFrames.push({
					jobId,
					processKey: matchedSaved?.processKey ?? `${processEpoch}:${scopeOf(owner.startedAt)}`,
					command: str(args.command) ?? str(args.code) ?? report?.label ?? matchedSaved?.command ?? "",
					intent: callIntent({ intent: owner.intent, arguments: args }) ?? report?.intent ?? matchedSaved?.intent ?? native?.intent ?? null,
					state,
					output,
					startedAt: matchedSaved?.startedAt ?? owner.startedAt,
					durationMs: report?.durationMs ?? matchedSaved?.durationMs ?? null,
					exitCode: exitCodeOf(output) ?? matchedSaved?.exitCode ?? null,
					cwd: folder ? resolveOutputPath(folder, { cwd, home: null }) ?? folder : matchedSaved?.cwd ?? cwd,
					widget: report?.widget ?? matchedSaved?.widget ?? null,
					...(native?.caption ? { caption: native.caption } : {}),
					toolCallId: owner.toolCallId,
				});
			}
			continue;
		}
		if (savedJob && (savedJob.toolCallId || livePolledJobs.has(jobId))) {
			const report = savedJob.state === "running" && savedReport && savedReport.state !== "running" ? savedReport : undefined;
			const output = report?.output ?? savedJob.output;
			currentRows.set(jobId, {
				...savedJob,
				state: report?.state ?? savedJob.state,
				output,
				durationMs: report?.durationMs ?? savedJob.durationMs,
				exitCode: exitCodeOf(output) ?? savedJob.exitCode,
				widget: report?.widget ?? savedJob.widget,
			});
		}
	}
	const newestFirst = [...exitedRows, ...currentRows.values(), ...currentFrames].reverse().map(job => !ompLive && job.state === "running" ? { ...job, state: "cancelled" as const } : job);
	const result = [...newestFirst.filter(job => job.state === "running"), ...newestFirst.filter(job => job.state !== "running")];
	const nextSlots = slots ?? [];
	if (nextSlots.length >= MAX_BACKGROUND_JOB_SLOTS) nextSlots.shift();
	nextSlots.push({ ompLive, activeTools, backgroundTools, cwd, nativeJobs, processStartedAt, value: result });
	if (!slots) backgroundJobsCache.set(entries, nextSlots);
	return result;
}

export interface HelperJobSnapshot {
	stage: string | null;
	completionPercent: number | null;
	widget: JobWidgetView | null;
}

/** Task-job snapshots carry stages, estimates and widgets that can outlast the task call's initial spawn result. */
export function helperJobSnapshots(entries: readonly SessionEntry[], activeTools?: ReadonlyMap<string, ActiveTool>, backgroundTools?: ReadonlyMap<string, ActiveTool>): ReadonlyMap<string, HelperJobSnapshot> {
	const snapshots = new Map<string, HelperJobSnapshot>();
	const read = (details: unknown) => {
		if (!isRecord(details) || !Array.isArray(details.jobs)) return;
		for (const raw of details.jobs) {
			if (!isRecord(raw) || raw.type !== "task") continue;
			const id = str(raw.agentUrlId) ?? str(raw.id);
			if (!id) continue;
			snapshots.set(id, { stage: str(raw.stage), completionPercent: completionPercentOf(raw.completionPercent), widget: jobWidgetOf(raw.widget) });
		}
	};
	for (const item of getTranscriptItems(entries)) if (item.kind === "result" && (item.name === "job" || item.name === "wait")) read(item.details);
	for (const tool of [...(activeTools?.values() ?? []), ...(backgroundTools?.values() ?? [])]) if (isRecord(tool.partialResult)) read(tool.partialResult.details);
	return snapshots;
}

/** Shell setup and chatter a summary skips: `set -e`, `cd dir`, `export X=1`, `X=$(…)`, `sleep 10`, `echo …`, comments. */
const SETUP_STEP =
	/^(?:set\s+[-+]\w+|cd\s+\S+|export\s+\S+|sleep\s+\S+|(?:echo|printf)\b[\s\S]*|true|:|[A-Za-z_][A-Za-z0-9_]*=(?:\$\([\s\S]*\)|"[^"]*"|'[^']*'|\S*)|#[\s\S]*)$/;

/**
 * A command's top-level steps, split at `;`, newlines, `&&` and `||` outside quotes, backticks, `(…)` and `$(…)`,
 * with here-document bodies left out. Null when the quoting does not balance, so no fragment is taken for a step.
 */
function shellSteps(command: string): string[] | null {
	const steps: string[] = [];
	const stack: ("'" | '"' | "`" | "(")[] = [];
	let step = "";
	/** An open here-document: its marker, and whether `<<-` lets the closing line start with tabs. */
	let heredoc: { marker: string; tabs: boolean } | null = null;
	const end = () => {
		if (step.trim()) steps.push(step.trim());
		step = "";
	};
	for (let i = 0; i < command.length; i++) {
		const ch = command[i] ?? "";
		const top = stack.at(-1);
		if (top === "'") {
			if (ch === "'") stack.pop();
			step += ch;
			continue;
		}
		if (ch === "\\") {
			step += command.slice(i, i + 2);
			i++;
			continue;
		}
		if (top === '"' || top === "`") {
			if (ch === top) stack.pop();
			else if (top === '"' && ch === "$" && command[i + 1] === "(") {
				stack.push("(");
				step += "$(";
				i++;
				continue;
			} else if (top === '"' && ch === "`") stack.push("`");
			step += ch;
			continue;
		}
		// Outside quotes: at the top level or inside (…) / $(…).
		if (ch === "#" && /(^|[\s;(])$/.test(step.slice(-1) || " ")) {
			const newline = command.indexOf("\n", i);
			i = (newline === -1 ? command.length : newline) - 1;
			continue;
		}
		if (ch === "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
			const opener = /^<<(-?)\s*(['"]?)([A-Za-z_][\w.-]*)\2/.exec(command.slice(i));
			if (opener) {
				heredoc = { marker: opener[3] ?? "", tabs: opener[1] === "-" };
				step += opener[0];
				i += opener[0].length - 1;
				continue;
			}
		}
		if (ch === "'" || ch === '"' || ch === "`" || ch === "(") stack.push(ch);
		else if (ch === ")") {
			if (top !== "(") return null;
			stack.pop();
		}
		if (stack.length === 0 && ch === "\n" && heredoc !== null) {
			// Skip the body through the line that is exactly the marker (after leading tabs, for `<<-`).
			let at = i + 1;
			let closed = -1;
			while (at <= command.length) {
				const lineEnd = command.indexOf("\n", at);
				const line = command.slice(at, lineEnd === -1 ? command.length : lineEnd);
				if ((heredoc.tabs ? line.replace(/^\t+/, "") : line) === heredoc.marker) {
					closed = lineEnd === -1 ? command.length : lineEnd;
					break;
				}
				if (lineEnd === -1) break;
				at = lineEnd + 1;
			}
			if (closed === -1) return null;
			i = closed - 1;
			heredoc = null;
			continue;
		}
		const pair = command.slice(i, i + 2);
		if (stack.length === 0 && (ch === ";" || ch === "\n" || pair === "&&" || pair === "||")) {
			end();
			if (pair === "&&" || pair === "||") i++;
			continue;
		}
		step += ch;
	}
	if (stack.length > 0) return null;
	end();
	return steps;
}

/**
 * A short line for the command under a job's title, and the title itself when the call gave no intent: the first
 * top-level step that does something, skipping shell setup and chatter so rows stop opening on boilerplate. A
 * command whose quoting does not parse falls back to its first line.
 */
export function commandSummary(command: string): string {
	const steps = shellSteps(command);
	const first = steps
		? (steps.find(step => !SETUP_STEP.test(step)) ?? steps[0] ?? "")
		: (command.split("\n").find(line => line.trim()) ?? "").trim();
	const line = first.replace(/\s+/g, " ").trim();
	return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

const LOCAL_URL = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::\d{2,5})?(?:\/[^\s"'`<>)\]]*)?/gi;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strips terminal color codes
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** Normalizes a printed dev-server URL: 0.0.0.0 / [::] → localhost, trailing punctuation dropped. */
export function normalizeLocalUrl(raw: string): string {
	return raw
		.replace(/[.,;:]+$/, "")
		.replace(/\/\/(?:0\.0\.0\.0|\[::1?\])/, "//localhost")
		.replace(/\/$/, "");
}

/** Local dev-server URLs printed by commands, newest first, deduplicated. */
export function devServerUrls(entries: readonly SessionEntry[], activeTools?: ReadonlyMap<string, ActiveTool>): string[] {
	const texts: string[] = [];
	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "toolResult") texts.push(resultText(entry.message));
		else if (entry.type === "message" && entry.message.role === "assistant") {
			for (const block of entry.message.content) if (block.type === "text") texts.push(block.text);
		}
	}
	for (const tool of activeTools?.values() ?? []) {
		const partial = isRecord(tool.partialResult) ? tool.partialResult : null;
		if (partial && Array.isArray(partial.content)) {
			for (const block of partial.content) if (isRecord(block)) texts.push(str(block.text) ?? "");
		}
	}
	const seen = new Set<string>();
	const urls: string[] = [];
	for (let i = texts.length - 1; i >= 0; i--) {
		const text = texts[i];
		if (!text) continue;
		for (const match of text.replace(ANSI, "").matchAll(LOCAL_URL)) {
			const url = normalizeLocalUrl(match[0]);
			if (!seen.has(url)) {
				seen.add(url);
				urls.push(url);
			}
		}
	}
	return urls;
}

// ── outputs ─────────────────────────────────────────────────────────────────────────────────────

/** Image paths the Files viewer and Outputs pane stream through scoped preview grants. */
export { IMAGE_EXT };
export const PDF_EXT = /\.pdf$/i;
/** Raster/PDF toolbar eligibility. Native thumbnails validate bytes; `app:openFile` confirms other regular files. */
export const OPENABLE_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|ico|pdf)$/i;

/** Image data in a tool result: base64 (the live stream may have cut it short) or a saved session's blob id. */
export type InlineImage = { kind: "data"; mimeType: string; data: string } | { kind: "blob"; hash: string };

/** How omp produced an output, for its "Edited 14:32" label. `created`: an `edit` in patch mode that added the file. */
export type OutputAction = "viewed" | "written" | "edited" | "created" | "generated" | "captured" | "made";

/** Actions that create or change the file; `viewed` and `captured` only look at it. */
const PRODUCES: Record<OutputAction, boolean> = { viewed: false, captured: false, written: true, edited: true, created: true, generated: true, made: true };
/**
 * What a chat knows about an output, from the evidence its history carries.
 * - `created`: new for certain. An `edit` in patch mode that reports the `create` operation, or a `generate_image`
 *   result: omp saves each image to a fresh `omp-image-<id>` file in the temp folder, or keeps it inline with no file.
 * - `written`: omp wrote it, or a command left it modified, and nothing earlier in the chat shows it existed. `write`
 *   reports only the path and the bytes, and main's command scan only the modification time, so it may be new or a
 *   replaced file.
 * - `changed`: omp edited it, or wrote it after the chat had read or shown it, so it existed first.
 * - `viewed`: omp only looked at it.
 * The first producing use decides, so a created file stays created when omp edits or views it later.
 */
export type OutputRelation = "created" | "written" | "changed" | "viewed";

/**
 * The relation a producing action gives a file the chat hasn't seen before. An edit without the `create` operation
 * works on text that is already in the file, so the file existed.
 */
const FIRST_PRODUCED: Record<OutputAction, OutputRelation> = {
	viewed: "viewed",
	captured: "viewed",
	created: "created",
	generated: "created",
	written: "written",
	made: "written",
	edited: "changed",
};

export interface ChatOutput {
	/** The path for files, PDFs and image files, else `<toolCallId>#<n>` (one item per image without a file). */
	key: string;
	kind: "image" | "pdf" | "file";
	/** Absolute path, when the tool named one. */
	path: string | null;
	/** Tool that made or showed it: `read`, `write`, `edit`, `ast_edit`, `generate_image`, `bash`, `eval`… */
	tool: string;
	action: OutputAction;
	/** omp made, wrote, generated or edited it in this chat, at this use or an earlier one (a later look keeps it made). */
	produced: boolean;
	relation: OutputRelation;
	/** Epoch ms of the tool result. */
	time: number;
	/** Image data carried in the result; null for files and for images known only by path. */
	inline: InlineImage | null;
}

export interface OutputContext {
	/** The chat's working directory, for relative paths. */
	cwd: string | null;
	/** The home folder, for `~/` paths. */
	home: string | null;
	/** Host platform, for macOS system-folder aliases. */
	platform?: string;
}

/** How saved sessions store image data: an id in omp's blob store (`<agentDir>/blobs/<hash>`). */
const BLOB_REF = /^blob:sha256:([0-9a-f]{64})$/;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const WINDOWS_ABSOLUTE = /^(?:[a-z]:[\\/]|\\\\)/i;
/** `read` selectors after the path: `:50-100`, `:raw`, `:img`, `:conflicts`, video times like `:1h5m42s`. */
const READ_SELECTOR = /(?::(?:raw|img|conflicts|[\d,+\-hms]+))+$/;

/** Base64 that arrived whole: omp's live stream head-truncates long strings and appends an elision note. */
export function isIntactBase64(data: string): boolean {
	return data.length > 0 && data.length % 4 === 0 && !/[^A-Za-z0-9+/=]/.test(data);
}

/** Absolute form of a path a tool named; null for URLs, omp's internal addresses, or a base that is not known yet. */
export function resolveOutputPath(raw: string, context: OutputContext): string | null {
	const path = raw.trim();
	if (!path || URL_SCHEME.test(path)) return null;
	const resolved = path === "~" || path.startsWith("~/")
		? context.home ? context.home.replace(/[\\/]+$/, "") + path.slice(1) : null
		: path.startsWith("/") || WINDOWS_ABSOLUTE.test(path)
			? path
			: context.cwd ? `${context.cwd.replace(/[\\/]+$/, "")}/${path.replace(/^\.\//, "")}` : null;
	return resolved ? outputPathInFolder(resolved, context.cwd, context.platform) : null;
}

function inlineImage(value: unknown): InlineImage | null {
	if (!isRecord(value)) return null;
	const data = str(value.data);
	const mimeType = str(value.mimeType);
	if (!data || !mimeType) return null;
	const blob = BLOB_REF.exec(data);
	return blob?.[1] !== undefined ? { kind: "blob", hash: blob[1] } : { kind: "data", mimeType, data };
}

/** The file a `read` showed: omp's resolved source, else the argument without its selector. */
function readPath(details: Record<string, unknown> | null, args: Record<string, unknown>): string | null {
	const source = details && isRecord(details.meta) && isRecord(details.meta.source) ? details.meta.source : null;
	return (source?.type === "path" ? str(source.value) : null) ?? str(details?.resolvedPath) ?? str(args.path)?.replace(READ_SELECTOR, "") ?? null;
}

/**
 * Files an `edit` changed: each successful `perFileResults` entry, else the single `path`. `created` is set when patch
 * mode reports the `create` operation, the one place omp says a file is new.
 */
function editPaths(details: Record<string, unknown> | null, args: Record<string, unknown>): { path: string; created: boolean }[] {
	const perFile = Array.isArray(details?.perFileResults) ? details.perFileResults.filter(isRecord) : [];
	if (perFile.length > 0) {
		return perFile.flatMap(file => {
			const path = file.isError === true ? null : str(file.path);
			return path ? [{ path, created: file.op === "create" }] : [];
		});
	}
	const single = str(details?.path) ?? str(args.path) ?? str(args.file_path);
	return single ? [{ path: single, created: details?.op === "create" }] : [];
}

function astEditPaths(details: Record<string, unknown> | null): string[] {
	const files = Array.isArray(details?.fileReplacements) ? details.fileReplacements : [];
	return files.flatMap(file => (isRecord(file) ? (str(file.path) ?? []) : []));
}

function kindOf(path: string): ChatOutput["kind"] {
	return IMAGE_EXT.test(path) ? "image" : PDF_EXT.test(path) ? "pdf" : "file";
}

// ── files made by commands ──────────────────────────────────────────────────────────────────────

/** Tools that can make files without naming them as outputs: shells, notebooks and the browser. */
const COMMAND_TOOLS: Record<string, true> = { bash: true, eval: true, browser: true };
const PATHS_PER_CALL = 32;
/** Text read from each source (head and tail); longer outputs rarely name new paths in the middle. */
const TEXT_HEAD = 48_000;
const TEXT_TAIL = 16_000;

const UNQUOTED = String.raw`(?:\\.|[^\s"'\`<>|;&()\\])+`;
const ABSOLUTE = String.raw`(?:~|\.{1,2}|\$\{?[A-Za-z_]\w*\}?)?\/${UNQUOTED}`;
/** `C:\x`, `C:/x` and `\\server\share\x`, matched before shell escapes since backslashes are separators there. */
const WINDOWS = String.raw`[A-Za-z]:[\\/][^\s"'\`<>|;&()]*|\\\\[\w.$-]+\\[^\s"'\`<>|;&()]*`;
const RELATIVE = String.raw`[\w@+-][\w.@+-]*(?:\/[\w.@+-]+)+|[\w@+-][\w.@+-]*\.(?:pdf|png|jpe?g|gif|webp|avif|bmp|ico|svg)\b`;
const BEFORE = String.raw`(?<![\w.~$/@+\\-])`;
/**
 * Not the `//host/page` that follows a URL's scheme (`https://host/page`), which would otherwise read as a rooted path.
 * A `file:` URL keeps its path, and `//` without a scheme stays a path.
 */
const NOT_URL = String.raw`(?!(?<=\b(?!file:)[A-Za-z][A-Za-z0-9+.-]*:)\/\/)`;
/** In arguments (commands, code): quoted strings, Windows paths, `/abs`, `~/x`, `./x`, `$VAR/x`, `a/b` and bare `name.pdf`. */
const ARGUMENT_TOKEN = new RegExp(String.raw`"([^"\n]{1,1024})"|'([^'\n]{1,1024})'|${BEFORE}${NOT_URL}(${WINDOWS}|${ABSOLUTE}|${RELATIVE})`, "g");
/** In printed output, where quotes are often apostrophes: rooted paths only. */
const OUTPUT_TOKEN = new RegExp(String.raw`${BEFORE}${NOT_URL}(${WINDOWS}|${ABSOLUTE})`, "g");
const WINDOWS_ROOTED = /^(?:[A-Za-z]:[\\/]|\\\\)/;
/** Shell assignments (`OUT="/x"`, `export OUT=/x`), so `$OUT/previews` resolves. */
const ASSIGNMENT = /(?:^|[\s;&|(])(?:export\s+|local\s+)?([A-Za-z_]\w*)=(?:"([^"\n]*)"|'([^'\n]*)'|([^\s;&|)'"]+))/g;
const SYSTEM_PATH = /^\/(?:dev|proc|sys)(?:\/|$)/;

function clip(text: string): string {
	return text.length > TEXT_HEAD + TEXT_TAIL ? `${text.slice(0, TEXT_HEAD)}\n${text.slice(-TEXT_TAIL)}` : text;
}

/** Quoted text that names a path: rooted, or one word with a slash or a file extension (so quoted prose is not). */
function quotedLooksLikePath(text: string): boolean {
	if (WINDOWS_ROOTED.test(text) || /^(?:\/|~\/|\.{1,2}\/|\$)/.test(text)) return true;
	return !/\s/.test(text) && (text.includes("/") || /\.[A-Za-z][A-Za-z0-9]{0,4}$/.test(text));
}

/**
 * A token as a path, or null: known `$VARS` resolved, shell escapes removed (POSIX paths only; in Windows paths a
 * backslash is a separator, and doubled ones from printed string literals collapse), a trailing `:12:3` or
 * punctuation dropped, and cut before the first segment that still holds a variable or a glob (`$OUT/*.pdf` names
 * the folder `$OUT`).
 */
function cleanToken(raw: string, vars: ReadonlyMap<string, string>): string | null {
	const windows = WINDOWS_ROOTED.test(raw);
	const unescaped = windows ? raw.replace(/(?<!^)\\{2,}/g, "\\") : raw.replace(/\\(.)/g, "$1");
	const expanded = unescaped.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (match, name: string) => vars.get(name) ?? match);
	const trimmed = expanded.replace(/(?::\d+){1,2}$/, "").replace(windows ? /[.,:;)\]}'"/\\]+$/ : /[.,:;)\]}'"/]+$/, "");
	const open = trimmed.search(/[$`{}*?[\]]/);
	const separator = open === -1 ? -1 : windows ? Math.max(trimmed.lastIndexOf("/", open), trimmed.lastIndexOf("\\", open)) : trimmed.lastIndexOf("/", open);
	const path = open === -1 ? trimmed : separator > 0 ? trimmed.slice(0, separator) : "";
	if (windows && !WINDOWS_ROOTED.test(path)) return null;
	return path && path !== "~" && path !== "." && path !== ".." ? path : null;
}

function argumentStrings(value: unknown, out: string[], depth = 0): void {
	if (typeof value === "string") out.push(value);
	else if (depth < 3 && Array.isArray(value)) for (const item of value) argumentStrings(item, out, depth + 1);
	else if (depth < 3 && isRecord(value)) for (const key in value) argumentStrings(value[key], out, depth + 1);
}

/** Absolute paths a command call names in its arguments and its printed output, in order, without duplicates. */
export function commandPaths(args: Record<string, unknown>, output: string, context: OutputContext): string[] {
	const texts: string[] = [];
	argumentStrings(args, texts);
	const vars = new Map<string, string>();
	for (const text of texts) {
		for (const match of clip(text).matchAll(ASSIGNMENT)) {
			if (match[1] !== undefined) vars.set(match[1], cleanToken(match[2] ?? match[3] ?? match[4] ?? "", vars) ?? "");
		}
	}
	const cwd = str(args.cwd);
	const base = { ...context, cwd: (cwd && resolveOutputPath(cwd, context)) || context.cwd };
	const paths = new Map<string, string>();
	const take = (raw: string) => {
		const token = cleanToken(raw, vars);
		const path = token ? resolveOutputPath(token, base) : null;
		if (path && path !== "/" && !SYSTEM_PATH.test(path) && paths.size < PATHS_PER_CALL) paths.set(outputPathKey(path, context.platform), path);
	};
	const scanOutput = (text: string) => {
		for (const match of text.matchAll(OUTPUT_TOKEN)) {
			if (match[1] !== undefined) take(match[1]);
		}
	};
	for (const text of texts) {
		for (const match of clip(text).matchAll(ARGUMENT_TOKEN)) {
			const quoted = match[1] ?? match[2];
			if (quoted === undefined) {
				if (match[3] !== undefined) take(match[3]);
			} else if (quotedLooksLikePath(quoted)) take(quoted);
			// A quoted span that isn't a path may be prose between apostrophes; rooted paths inside it still count.
			else scanOutput(quoted);
		}
	}
	scanOutput(clip(output));
	return [...paths.values()];
}

export interface MadeCandidate extends PaneMadeQuery {
	/** The tool call's id. */
	id: string;
}

/**
 * Finished `bash`, `eval` and `browser` calls that name paths, with the window they ran in: from the call's start
 * to its result, or for a background `bash` job to the delivery of its result. Main checks these paths for files
 * modified inside the window (`panes:scanMade`).
 */
export function madeCandidates(entries: readonly SessionEntry[], context: OutputContext): MadeCandidate[] {
	const candidates: MadeCandidate[] = [];
	const byJob = new Map<string, MadeCandidate>();
	for (const item of getTranscriptItems(entries)) {
		if (item.kind === "custom") {
			if (item.customType !== "async-result" || !isRecord(item.details) || !Number.isFinite(item.time)) continue;
			const jobs = Array.isArray(item.details.jobs) ? item.details.jobs : [item.details];
			for (const job of jobs) {
				const candidate = isRecord(job) ? byJob.get(str(job.jobId) ?? "") : undefined;
				if (candidate) candidate.end = Math.max(candidate.end, item.time);
			}
			continue;
		}
		if (item.kind !== "result" || item.fromToolCommand || !Object.hasOwn(COMMAND_TOOLS, item.name)) continue;
		// A bash call whose images moved to its `generate_image` item lists them under the generator's own paths, so
		// bash's `Image saved:` copies are not candidates.
		const rawText = resultText(item.message);
		const scanText = item.imagesMoved ? rawText.replace(/^Image saved: .+$/gm, "") : rawText;
		const paths = commandPaths(item.args, scanText, context);
		if (paths.length === 0) continue;
		const candidate = { id: item.message.toolCallId, paths, start: item.start, end: item.message.timestamp };
		candidates.push(candidate);
		const jobId = item.name === "bash" && isRecord(item.details?.async) ? str(item.details.async.jobId) : null;
		if (jobId) byJob.set(jobId, candidate);
	}
	return candidates;
}

/** Files main found for each candidate (`panes:scanMade`), by tool call id. */
export type MadeFiles = Readonly<Record<string, readonly PaneMadeFile[]>>;

// ── all outputs ─────────────────────────────────────────────────────────────────────────────────

/**
 * Images, PDFs and files omp made or showed in a chat, newest first: image blocks in tool results (with the `read`
 * path when there is one), PDFs omp read, `generate_image` results paired with their saved paths, files written or
 * changed by `write`, `edit` and `ast_edit` (a staged `ast_edit` preview counts once `resolve` applies it), and the
 * files main found that a command made (`made`). A path appears once, at its newest use; images without a path are
 * separate items.
 */
export function chatOutputs(entries: readonly SessionEntry[], context: OutputContext, made: MadeFiles = {}): ChatOutput[] {
	const outputs = new Map<string, ChatOutput>();
	/** Paths the chat read successfully, which shows they existed then (text reads leave no output of their own). */
	const read = new Set<string>();
	const add = (output: Omit<ChatOutput, "produced" | "relation">) => {
		const key = outputPathKey(output.key, context.platform);
		const previous = outputs.get(key);
		const produced = PRODUCES[output.action] || previous?.produced === true;
		// The first producing use decides; a file seen earlier in the chat existed, so producing it changes it.
		const relation: OutputRelation = previous?.produced
			? previous.relation
			: !PRODUCES[output.action]
				? "viewed"
				: previous || read.has(key)
					? "changed"
					: FIRST_PRODUCED[output.action];
		outputs.delete(key);
		outputs.set(key, { ...output, produced, relation });
	};
	const addFile = (raw: string, tool: string, action: OutputAction, time: number, base: OutputContext) => {
		const path = resolveOutputPath(raw, base);
		if (path) add({ key: path, kind: kindOf(path), path, tool, action, time, inline: null });
	};
	let staged: { paths: string[]; base: OutputContext } | null = null;
	for (const item of getTranscriptItems(entries)) {
		if (item.kind !== "result") continue;
		const { name, args, details, message } = item;
		const time = message.timestamp;
		// Null keeps a details image whose data is unreadable aligned with its saved path.
		const images: (InlineImage | null)[] = [];
		let paths: (string | null)[] = [];
		if (name === "generate_image" && details) {
			// Generated images travel in details (out of model context); `imagePaths[i]` is where image i was saved.
			if (Array.isArray(details.images)) for (const image of details.images) images.push(inlineImage(image));
			if (Array.isArray(details.imagePaths)) paths = details.imagePaths.map(path => (typeof path === "string" ? resolveOutputPath(path, context) : null));
		}
		for (const block of message.content) if (block.type === "image") images.push(inlineImage(block));
		if (name === "read") {
			const raw = readPath(details, args);
			const path = raw ? resolveOutputPath(raw, context) : null;
			if (path && !message.isError) read.add(outputPathKey(path, context.platform));
			if (path && PDF_EXT.test(path)) {
				// Rendered pages belong to the PDF, which the pane previews itself.
				images.length = 0;
				if (!message.isError) add({ key: path, kind: "pdf", path, tool: name, action: "viewed", time, inline: null });
			} else if (images.length === 1) paths = [path];
		} else if (name === "bash" && !item.fromToolCommand && images.length > 0) {
			// Pair bash kitty/sixel image blocks with omp 19.1's `Image saved: <path>` lines so Outputs does not duplicate them.
			// Only pair when counts match 1:1 (so a call mixing `generate_image` with another terminal image cannot mislabel it).
			const saved = extractSavedImagePaths(resultText(message)).map(raw => resolveOutputPath(raw, context));
			if (saved.length === images.length) paths = saved;
		}
		const imageAction: OutputAction = name === "read" ? "viewed" : name === "generate_image" ? "generated" : "captured";
		for (let n = 0; n < Math.max(images.length, paths.length); n++) {
			const inline = images[n] ?? null;
			const path = paths[n] ?? null;
			if (!inline && !path) continue;
			// A video frame shares its file's path, so only image files merge by path.
			const key = path && IMAGE_EXT.test(path) ? path : `${message.toolCallId}#${n}`;
			add({ key, kind: "image", path, tool: name, action: imageAction, time, inline });
		}
		// Main returns a call's files newest first; adding them oldest first keeps that order in the result.
		if (!item.fromToolCommand) {
			const ignoredSaved = item.imagesMoved
				? new Set(
					extractSavedImagePaths(resultText(message))
						.map(raw => resolveOutputPath(raw, context))
						.filter((path): path is string => path !== null)
						.map(path => outputPathKey(path, context.platform)),
				)
				: null;
			for (const file of [...(made[message.toolCallId] ?? [])].reverse()) {
				if (ignoredSaved) {
					const resolved = resolveOutputPath(file.path, context);
					if (resolved && ignoredSaved.has(outputPathKey(resolved, context.platform))) continue;
				}
				addFile(file.path, name, "made", time, context);
			}
		}
		if (message.isError) continue;
		if (name === "write" && details?.touchesNoFiles !== true) {
			const raw = str(details?.resolvedPath) ?? str(args.path);
			if (raw) addFile(raw, "write", "written", time, context);
		} else if (name === "edit") {
			for (const file of editPaths(details, args)) addFile(file.path, "edit", file.created ? "created" : "edited", time, context);
		} else if (name === "ast_edit") {
			const base = { ...context, cwd: str(details?.cwd) ?? context.cwd };
			if (details?.applied === false) staged = { paths: astEditPaths(details), base };
			else for (const raw of astEditPaths(details)) addFile(raw, "ast_edit", "edited", time, base);
		} else if (name === "resolve" || name === "reject") {
			const action = str(details?.action) ?? str(args.action) ?? (name === "reject" ? "discard" : "apply");
			const source = str(details?.sourceToolName) ?? "ast_edit";
			if (staged && action === "apply" && source === "ast_edit") for (const raw of staged.paths) addFile(raw, "ast_edit", "edited", time, staged.base);
			staged = null;
		}
	}
	return [...outputs.values()].reverse();
}

// ── files omp changed ───────────────────────────────────────────────────────────────────────────

/** One file one tool call changed. Counts come from omp's own diff for that call; null when the result carries none. */
export interface FileEdit {
	/** Absolute when it could be resolved, else as the tool named it. */
	path: string;
	action: "edited" | "created" | "written";
	added: number | null;
	removed: number | null;
}

function diffLineCounts(diff: string | null): { added: number | null; removed: number | null } {
	if (diff === null) return { added: null, removed: null };
	let added = 0;
	let removed = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("+++") || line.startsWith("---")) continue;
		if (line.startsWith("+")) added++;
		else if (line.startsWith("-")) removed++;
	}
	return { added, removed };
}

interface FileEditsCacheSlot {
	key: string;
	value: Map<string, FileEdit[]>;
}

const fileEditsCache = new WeakMap<readonly SessionEntry[], FileEditsCacheSlot[]>();
const MAX_FILE_EDITS_SLOTS = 4;

/**
 * Files each successful `edit`, local-file `write` and `ast_edit` call changed, by tool call id. Failed calls and failed
 * files are left out; handler writes count only when they report a resolved local path, and file-free writes are
 * excluded. A staged `ast_edit` preview counts only once `resolve` applies it, under the resolve call. `write` reports
 * no diff (it may have replaced a file), and `ast_edit` none that can be counted, so their line counts stay unknown.
 */
export function fileEdits(entries: readonly SessionEntry[], context: OutputContext): Map<string, FileEdit[]> {
	const key = `${context.cwd ?? ""}\0${context.home ?? ""}\0${context.platform ?? ""}`;
	const slots = fileEditsCache.get(entries);
	if (slots) {
		for (const slot of slots) {
			if (slot.key === key) return slot.value;
		}
	}
	const edits = new Map<string, FileEdit[]>();
	const resolve = (raw: string, base: OutputContext) => resolveOutputPath(raw, base) ?? raw;
	let staged: { paths: string[]; base: OutputContext } | null = null;
	for (const item of getTranscriptItems(entries)) {
		if (item.kind !== "result" || item.message.isError) continue;
		const { name, args, details } = item;
		if (isReplyWrite(name, args)) continue;
		const id = item.message.toolCallId;
		const files: FileEdit[] = [];
		if (name === "write") {
			// Handler URLs count only when omp identifies the local file it changed.
			// File-backed writes also report resolvedPath; older results may name a plain path.
			const resolvedPath = str(details?.resolvedPath);
			const raw = resolvedPath ?? str(args.path) ?? str(args.file_path);
			if (details?.touchesNoFiles !== true && raw && (resolvedPath !== null || !URL_SCHEME.test(raw))) {
				files.push({ path: resolve(raw, context), action: "written", added: null, removed: null });
			}
		} else if (name === "edit" || name === "apply_patch") {
			const perFile = Array.isArray(details?.perFileResults) ? details.perFileResults.filter(isRecord) : [];
			const sources = perFile.length > 0 ? perFile : details ? [{ ...details, path: str(details.path) ?? str(args.path) ?? str(args.file_path) }] : [];
			for (const file of sources) {
				const raw = file.isError === true ? null : str(file.path);
				if (raw) files.push({ path: resolve(raw, context), action: file.op === "create" ? "created" : "edited", ...diffLineCounts(str(file.diff)) });
			}
		} else if (name === "ast_edit") {
			const base = { ...context, cwd: str(details?.cwd) ?? context.cwd };
			if (details?.applied === false) staged = { paths: astEditPaths(details), base };
			else for (const raw of astEditPaths(details)) files.push({ path: resolve(raw, base), action: "edited", added: null, removed: null });
		} else if (name === "resolve" || name === "reject") {
			const action = str(details?.action) ?? str(args.action) ?? (name === "reject" ? "discard" : "apply");
			const source = str(details?.sourceToolName) ?? "ast_edit";
			if (staged && action === "apply" && source === "ast_edit") {
				for (const raw of staged.paths) files.push({ path: resolve(raw, staged.base), action: "edited", added: null, removed: null });
			}
			staged = null;
		}
		if (files.length > 0) {
			const prior = edits.get(id);
			edits.set(id, prior ? [...prior, ...files] : files);
		}
	}
	const nextSlots = slots ?? [];
	if (nextSlots.length >= MAX_FILE_EDITS_SLOTS) nextSlots.shift();
	nextSlots.push({ key, value: edits });
	if (!slots) fileEditsCache.set(entries, nextSlots);
	return edits;
}

/** A file's edit totals over several calls. Counts are null when any of its calls reported none. */
export interface FileEditTotal {
	path: string;
	/** `created` or `written` when the first change made or wrote the file, else `edited`. */
	action: FileEdit["action"];
	added: number | null;
	removed: number | null;
}

export interface EditTotals {
	files: FileEditTotal[];
	/** Sums over the files whose counts are known. Repeated edits to one file all count: this is not a net diff. */
	added: number;
	removed: number;
	/** Some file's counts are unknown, so the sums leave it out. */
	partial: boolean;
}

/** Edit totals for a set of calls, one row per file in first-change order. */
export function editTotals(edits: ReadonlyMap<string, readonly FileEdit[]>, callIds: Iterable<string>): EditTotals {
	const files = new Map<string, FileEditTotal>();
	const seen = new Set<string>();
	for (const id of callIds) {
		if (seen.has(id)) continue;
		seen.add(id);
		for (const edit of edits.get(id) ?? []) {
			const total = files.get(edit.path);
			if (!total) {
				files.set(edit.path, { ...edit });
				continue;
			}
			total.added = total.added === null || edit.added === null ? null : total.added + edit.added;
			total.removed = total.removed === null || edit.removed === null ? null : total.removed + edit.removed;
		}
	}
	let added = 0;
	let removed = 0;
	let partial = false;
	for (const file of files.values()) {
		if (file.added === null || file.removed === null) partial = true;
		else {
			added += file.added;
			removed += file.removed;
		}
	}
	return { files: [...files.values()], added, removed, partial };
}

// ── plan checklist ──────────────────────────────────────────────────────────────────────────────

export interface PlanStep {
	text: string;
	checked: boolean;
	/** Nesting level from the list indent, 0 for top-level steps. */
	depth: number;
}

const CHECKBOX = /^(\s*)(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.+)$/;

/** Markdown checkbox steps (`- [ ] step`, `1. [x] step`) in a plan, outside code fences; null when it has none. */
export function planChecklist(text: string): PlanStep[] | null {
	const steps: PlanStep[] = [];
	let fence: string | null = null;
	for (const line of text.split("\n")) {
		const marker = /^\s*(```+|~~~+)/.exec(line)?.[1];
		if (marker) {
			const fenceChar = marker.charAt(0);
			if (fence === null) fence = fenceChar;
			else if (fenceChar === fence) fence = null;
			continue;
		}
		if (fence !== null) continue;
		const match = CHECKBOX.exec(line);
		const [, indentText, stateChar, body] = match ?? [];
		if (indentText === undefined || stateChar === undefined || body === undefined) continue;
		const indent = indentText.replace(/\t/g, "  ").length;
		steps.push({ text: body.trim(), checked: stateChar !== " ", depth: Math.min(3, Math.floor(indent / 2)) });
	}
	return steps.length > 0 ? steps : null;
}

// ── helpers ─────────────────────────────────────────────────────────────────────────────────────

/**
 * A helper's outcome as the app shows it. omp keeps a helper that finished its turn (`idle`, later `parked` with its
 * session saved) so it can take a follow-up message; that helper is done, and `Helper.messageable` records that omp
 * still holds it.
 */
export type HelperStatus = "running" | "done" | "failed" | "stopped";

/** "Anna.Bob" nesting → "Anna>Bob" breadcrumb (mirrors the TUI's formatTaskId). */
export function taskIdLabel(id: string): string {
	return id.includes(".") ? id.split(".").join(">") : id;
}

/**
 * A subagent as the Tasks pane and the chat header show it. Numbers are null when omp has not reported them. `name` is
 * the helper's task id, as omp's own view and the transcript's task cards label it; the agent type ("task") alone
 * would not tell helpers apart.
 */
export interface Helper {
	id: string;
	name: string;
	status: HelperStatus;
	/** omp's agent definition name, independent of the spawned helper's display name. */
	agentType?: string;
	/** The tool running now; absent between calls, when the helper is thinking. */
	currentTool?: string;
	/** What it is doing now, or what it was asked to do. */
	activity: string;
	/** The helper's self-estimated completion. */
	completionPercent?: number | null;
	/** omp's job widget for the helper's task; the card draws only its charts (`helperWidgetCharts`). */
	widget?: JobWidgetView | null;
	tokens: number | null;
	toolCount: number | null;
	/** Run time omp last reported for it. */
	durationMs: number | null;
	/**
	 * `Date.now()` when the app received `durationMs` from omp's live progress, so a working helper's time can run on
	 * between reports; null when it came from the transcript, which records a run time that no longer advances.
	 */
	durationAt: number | null;
	contextTokens: number | null;
	contextWindow: number | null;
	model: string | null;
	hasTranscript: boolean;
	/**
	 * omp holds the helper and takes a message now: it runs, or it finished and omp keeps it (`idle` or `parked`) for a
	 * follow-up, which runs it again. Always false without a running omp, and for helpers read from a task call.
	 */
	messageable: boolean;
}

const SNAPSHOT_STATUS: Record<AgentSnapshot["status"], HelperStatus> = { running: "running", idle: "done", parked: "done", aborted: "stopped" };
const PROGRESS_STATUS: Record<AgentProgress["status"], HelperStatus> = { pending: "running", running: "running", completed: "done", failed: "failed", aborted: "stopped" };
const LIFECYCLE_STATUS: Record<SubagentLifecyclePayload["status"], HelperStatus> = { started: "running", completed: "done", failed: "failed", aborted: "stopped" };
/** A task job's state in a `job`/`wait` snapshot or a delivery, as the helper's status. */
const JOB_HELPER_STATUS: Record<JobState, HelperStatus> = { running: "running", completed: "done", failed: "failed", cancelled: "stopped" };

/** A task progress record's status; anything else reads as running, like omp's pending. */
export function progressStatus(value: unknown): HelperStatus {
	return value === "completed" || value === "failed" || value === "aborted" ? PROGRESS_STATUS[value] : "running";
}

/** How a task call's final result record ended, mirroring the TUI's aborted / done / failed split. */
export function taskResultStatus(result: Record<string, unknown>): HelperStatus {
	if (result.aborted === true) return "stopped";
	return num(result.exitCode) === 0 && !str(result.error) ? "done" : "failed";
}

/**
 * Whether an omp process may still run this chat's helpers and jobs: this tab's own (starting, live or reconnecting),
 * or another process that has the saved file open (the read-only follow, unless the follow found the file free: the
 * tab stays read-only until Continue here, but no other process writes it). A saved chat nobody runs, or one whose
 * omp exited, runs nothing.
 */
export function ompRunning(view: Pick<SessionView, "mode" | "readOnly" | "follow"> | null | undefined): boolean {
	if (!view) return false;
	if (view.readOnly) return view.follow?.ownership !== "free";
	return view.mode === "starting" || view.mode === "live" || view.mode === "reconnecting";
}

/** An ended mirror cannot establish live helper authority; transient reconnects retain it. */
export function helpersMayRun(view: Pick<SessionView, "mode" | "readOnly" | "follow" | "guest"> | null | undefined): boolean {
	return ompRunning(view) && view?.guest?.phase !== "ended";
}

/**
 * Each helper's last state the transcript records, by helper id: what its `task` call's result said (final results,
 * else the progress a background spawn returns with), then the task jobs in `job`/`wait` results and `async-result`
 * deliveries, later reports winning. A delivery for a helper messaged again names the run `<id>-2`; its label is the
 * helper id, so both keys are set. A helper still working at a `session_exit` record stopped with omp.
 */
export function transcriptHelperStates(entries: readonly SessionEntry[]): ReadonlyMap<string, HelperStatus> {
	const states = new Map<string, HelperStatus>();
	for (const item of getTranscriptItems(entries)) {
		if (item.kind === "exit") {
			for (const [id, status] of states) if (status === "running") states.set(id, "stopped");
			continue;
		}
		if (item.kind === "result" && item.name === "task") {
			const results = Array.isArray(item.details?.results) ? item.details.results.filter(isRecord) : [];
			const progress = Array.isArray(item.details?.progress) ? item.details.progress.filter(isRecord) : [];
			for (const record of results.length > 0 ? results : progress) {
				const id = str(record.id);
				if (id) states.set(id, results.length > 0 ? taskResultStatus(record) : progressStatus(record.status));
			}
			continue;
		}
		for (const report of jobReports(item)) {
			if (report.type !== "task") continue;
			states.set(report.id, JOB_HELPER_STATUS[report.state]);
			if (report.label) states.set(report.label, JOB_HELPER_STATUS[report.state]);
		}
	}
	return states;
}

/**
 * A helper's status once the transcript and omp's absence apply. `recorded` (from `transcriptHelperStates`) replaces
 * the status of a helper read from its task call's own result, which a background spawn writes once, at the start;
 * pass null for live helpers, whose status omp keeps current. Without a running omp, a helper still marked working has
 * stopped, and none takes a message: a done helper omp kept for a follow-up stays done.
 */
export function settleHelper(helper: Helper, recorded: ReadonlyMap<string, HelperStatus> | null, ompLive: boolean): Helper {
	const status = recorded?.get(helper.id) ?? helper.status;
	const settled = !ompLive && status === "running" ? "stopped" : status;
	const messageable = ompLive && helper.messageable;
	return settled === helper.status && messageable === helper.messageable ? helper : { ...helper, status: settled, messageable };
}

/**
 * omp sends a helper its assignment wrapped in `prompts/system/subagent-user-prompt.md` ("Complete assignment
 * thoroughly:" then the parent's text) and reports that wrapped text as `progress.task`. omp's own agent views strip
 * it with this same pattern.
 */
const ASSIGNMENT_PREAMBLE = /^\s*Complete assignment thoroughly:\s*/i;

/** The parent's assignment without omp's preamble. */
export function stripAssignmentPreamble(text: string): string {
	return text.replace(ASSIGNMENT_PREAMBLE, "");
}

/** The first line of `text` that says something: blank lines and Markdown heading lines ("# Target") are skipped. */
function firstLine(text: string | null | undefined): string {
	if (!text) return "";
	let heading = "";
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (!line) continue;
		const title = /^#{1,6}\s+(.*)$/.exec(line);
		if (!title) return line;
		heading ||= title[1]?.trim() ?? "";
	}
	return heading;
}

/** The fields a helper's activity line is chosen from: live progress, or a task result record, which lacks some. */
export interface ActivitySource {
	stage?: string | null;
	currentToolIntent?: string | null;
	lastIntent?: string | null;
	recentTools?: readonly { intent?: string | null }[];
	recentOutput?: readonly string[];
	description?: string | null;
	task?: string | null;
}

/**
 * What a helper is doing, latest first: its own stage, the intent of its current call, its last intent, the intent
 * of its latest finished call, its latest line of output; before it has done anything, the label omp generated for
 * the task, then the first line of its assignment (without omp's preamble).
 */
export function activityOf(progress: ActivitySource | undefined): string {
	if (!progress) return "";
	const intent = (value: string | null | undefined) => {
		const line = firstLine(value);
		return line ? toolIntentLabel(line) : "";
	};
	return (
		firstLine(progress.stage) ||
		intent(progress.currentToolIntent) ||
		intent(progress.lastIntent) ||
		intent(progress.recentTools?.find(tool => tool.intent)?.intent) ||
		firstLine(progress.recentOutput?.[0]) ||
		firstLine(progress.description) ||
		firstLine(progress.task && stripAssignmentPreamble(progress.task))
	);
}

function progressFields(
	live: AgentProgress | undefined,
	receivedAt: number | null,
): Pick<Helper, "tokens" | "toolCount" | "durationMs" | "durationAt" | "contextTokens" | "contextWindow" | "model" | "completionPercent"> {
	const positive = (value: number | undefined) => (value !== undefined && Number.isFinite(value) && value > 0 ? value : null);
	const durationMs = positive(live?.durationMs);
	return {
		tokens: live ? live.tokens : null,
		toolCount: live ? live.toolCount : null,
		durationMs,
		durationAt: durationMs !== null ? receivedAt : null,
		contextTokens: positive(live?.contextTokens),
		contextWindow: positive(live?.contextWindow),
		model: live?.resolvedModel ?? null,
		completionPercent: completionPercentOf(live?.completionPercent),
	};
}

type HelperSources = Pick<GuestSnapshot, "agents" | "progress" | "lifecycle">;

/**
 * Each helper's status by id before omp's absence applies (`settleHelper`), in the order `helpersOf` first meets
 * them: the subagents in omp's `agents` list, helpers known only from task progress, then ones known only from their
 * lifecycle. A finished task reports completed or failed in progress while the registry says idle; a lifecycle event
 * is the latest word, so a parked helper a message wakes reads as running again.
 */
function helperStatuses(guest: HelperSources): Map<string, HelperStatus> {
	const statuses = new Map<string, HelperStatus>();
	const reported = new Map<string, AgentProgress>();
	for (const payload of guest.progress.values()) reported.set(payload.progress.id, payload.progress);
	for (const agent of guest.agents) {
		if (agent.kind !== "sub") continue;
		const live = reported.get(agent.id);
		statuses.set(agent.id, live && live.status !== "running" && live.status !== "pending" ? PROGRESS_STATUS[live.status] : SNAPSHOT_STATUS[agent.status]);
	}
	for (const [id, live] of reported) if (!statuses.has(id)) statuses.set(id, PROGRESS_STATUS[live.status]);
	for (const [id, event] of guest.lifecycle) statuses.set(id, LIFECYCLE_STATUS[event.status]);
	return statuses;
}

/**
 * Subagents from the collab `agents` list merged with their task progress and lifecycle: running ones first, in omp's
 * order, then the finished ones newest first (by the app's latest progress report from each, else omp's last activity
 * for it, later-listed helpers first on a tie). A helper omp keeps after its turn (`idle` or `parked`) is done and
 * `messageable`; when a message runs it again, omp reports it started and it reads as running. Without a running omp
 * (`ompLive` false, from `ompRunning`: a stale mirror), none still works or takes a message (`settleHelper`).
 */
export function helpersOf(guest: HelperSources | null | undefined, ompLive: boolean): Helper[] {
	if (!guest) return [];
	const statuses = helperStatuses(guest);
	// Every id listed below has a status: `helperStatuses` walks the same three sources.
	const statusOf = (id: string): HelperStatus => statuses.get(id) ?? "stopped";
	const progress = new Map<string, { live: AgentProgress; receivedAt: number }>();
	for (const payload of guest.progress.values()) progress.set(payload.progress.id, { live: payload.progress, receivedAt: payload.receivedAt });
	const helpers = new Map<string, Helper>();
	const heardAt = new Map<string, number>();
	for (const agent of guest.agents) {
		if (agent.kind !== "sub") continue;
		const { live, receivedAt } = progress.get(agent.id) ?? { live: undefined, receivedAt: null };
		helpers.set(agent.id, {
			id: agent.id,
			name: taskIdLabel(agent.id),
			status: statusOf(agent.id),
			agentType: live?.agent ?? guest.lifecycle.get(agent.id)?.agent,
			currentTool: live?.currentTool,
			activity: activityOf(live),
			...progressFields(live, receivedAt),
			hasTranscript: agent.hasSessionFile,
			messageable: agent.status !== "aborted",
		});
		heardAt.set(agent.id, receivedAt ?? agent.lastActivity);
	}
	for (const [id, { live, receivedAt }] of progress) {
		if (helpers.has(id)) continue;
		helpers.set(id, {
			id,
			name: taskIdLabel(id),
			status: statusOf(id),
			agentType: live.agent,
			currentTool: live.currentTool,
			activity: activityOf(live),
			...progressFields(live, receivedAt),
			hasTranscript: false,
			messageable: false,
		});
		heardAt.set(id, receivedAt);
	}
	for (const [id, event] of guest.lifecycle) {
		const existing = helpers.get(id);
		if (existing) {
			existing.agentType ??= event.agent;
			if (!existing.activity && event.description) existing.activity = event.description;
			continue;
		}
		helpers.set(id, {
			id,
			name: taskIdLabel(id),
			status: statusOf(id),
			agentType: event.agent,
			activity: event.description ?? "",
			...progressFields(undefined, null),
			hasTranscript: Boolean(event.sessionFile),
			messageable: false,
		});
	}
	const listed = [...helpers.values()].map((helper, index) => {
		// A running helper takes a message whichever source reported it.
		if (helper.status === "running") helper.messageable = true;
		return { helper: settleHelper(helper, null, ompLive), index, heardAt: heardAt.get(helper.id) ?? 0 };
	});
	const running = listed.filter(item => item.helper.status === "running");
	const finished = listed.filter(item => item.helper.status !== "running").sort((a, b) => b.heardAt - a.heardAt || b.index - a.index);
	return [...running, ...finished].map(item => item.helper);
}

interface RunningCount {
	progress: HelperSources["progress"];
	lifecycle: HelperSources["lifecycle"];
	count: number;
}

/**
 * The last count per chat, keyed by the chat's `agents` list and checked against its progress and lifecycle maps. The
 * collab client replaces each of the three when a helper update arrives and keeps them otherwise, so streamed text
 * reuses the count.
 */
const runningCounts = new WeakMap<HelperSources["agents"], RunningCount>();

/**
 * How many of the chat's helpers are working now: the running helpers `helpersOf` lists, the rule the Tasks badge and
 * the pinned helper strip use. A helper that finished (omp keeps it idle or parked for a follow-up) is not working, and
 * a mirror without a running omp (`ompRunning`) has none at work.
 */
export function runningHelpers(view: Pick<SessionView, "guest" | "mode" | "readOnly" | "follow"> | null): number {
	const guest = view?.guest;
	if (!guest || !helpersMayRun(view)) return 0;
	const cached = runningCounts.get(guest.agents);
	if (cached && cached.progress === guest.progress && cached.lifecycle === guest.lifecycle) return cached.count;
	let count = 0;
	for (const status of helperStatuses(guest).values()) if (status === "running") count++;
	runningCounts.set(guest.agents, { progress: guest.progress, lifecycle: guest.lifecycle, count });
	return count;
}

/** Whether any of the chat's helpers is working now (`runningHelpers`). */
export function helpersAtWork(view: Pick<SessionView, "guest" | "mode" | "readOnly" | "follow"> | null): boolean {
	return runningHelpers(view) > 0;
}

/**
 * Finished helpers the Tasks pane lists before "Show earlier helpers". A finished card with omp's numbers is about
 * 127px tall in a 312px pane, so three show what just finished in about 400px and leave the running helpers and the
 * background jobs within reach. The composer strip fits its running helpers independently.
 */
export const RECENT_HELPERS = 3;

export interface HelperFold {
	/** The helpers to list, in `helpersOf` order. */
	shown: readonly Helper[];
	/** How many helpers the fold hides; the count stays the same while the list is expanded. */
	earlier: number;
}

/**
 * The Tasks pane's helper list from `helpersOf`: every running helper, the `RECENT_HELPERS` latest finished ones, and
 * any older failed one or helper with running child jobs. The hidden count stays fixed when `expanded` lists every
 * helper, so the collapse action remains available.
 */
export function foldHelpers(helpers: readonly Helper[], expanded: boolean, jobs?: ReadonlyMap<string, readonly BackgroundJob[]>): HelperFold {
	const kept: Helper[] = [];
	let finished = 0;
	for (const helper of helpers) {
		if (helper.status === "running" || finished++ < RECENT_HELPERS || helper.status === "failed" || jobs?.get(helper.id)?.some(job => job.state === "running")) kept.push(helper);
	}
	return { shown: expanded ? helpers : kept, earlier: helpers.length - kept.length };
}

/**
 * The helpers each `task` call started, by tool call id, in the order the call listed them. omp tags progress and
 * lifecycle events with the spawning call (`parentToolCallId`); helpers without that tag are left out. This is the
 * live state: a task call that spawns in the background returns at once while its helpers keep working.
 */
export function helpersByCall(
	guest: Pick<GuestSnapshot, "agents" | "progress" | "lifecycle"> | null | undefined,
	ompLive: boolean,
): ReadonlyMap<string, readonly Helper[]> {
	if (!guest) return new Map();
	const parents = new Map<string, { call: string; index: number }>();
	for (const payload of guest.progress.values()) {
		if (payload.parentToolCallId) parents.set(payload.progress.id, { call: payload.parentToolCallId, index: payload.index });
	}
	for (const event of guest.lifecycle.values()) {
		if (event.parentToolCallId && !parents.has(event.id)) parents.set(event.id, { call: event.parentToolCallId, index: event.index });
	}
	if (parents.size === 0) return new Map();
	const byCall = new Map<string, { helper: Helper; index: number }[]>();
	for (const helper of helpersOf(guest, ompLive)) {
		const parent = parents.get(helper.id);
		if (!parent) continue;
		byCall.set(parent.call, [...(byCall.get(parent.call) ?? []), { helper, index: parent.index }]);
	}
	const result = new Map<string, readonly Helper[]>();
	for (const [call, list] of byCall) result.set(call, list.sort((a, b) => a.index - b.index).map(item => item.helper));
	return result;
}

// ── work summary ────────────────────────────────────────────────────────────────────────────────

export interface WorkSummary {
	/** Null when omp made no checklist. */
	tasks: TodoCounts | null;
	helpersWorking: number;
	jobsRunning: number;
}

/** The counts the chat header's work chip shows. */
export function workSummary(phases: readonly TodoPhase[] | null, helpers: readonly Helper[], jobs: readonly BackgroundJob[]): WorkSummary {
	const tasks = phases ? todoCounts(phases) : null;
	return {
		tasks: tasks && tasks.total + tasks.abandoned > 0 ? tasks : null,
		helpersWorking: helpers.filter(helper => helper.status === "running").length,
		jobsRunning: jobs.filter(job => job.state === "running").length,
	};
}
