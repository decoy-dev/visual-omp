import { type SessionEntry, toolIntentLabel } from "@oh-my-pi/pi-wire";
import type { NativeJob } from "@shared/contracts/native";
import type { ActiveTool } from "../../../collab/lib/client";
import { isRecord, str } from "../../../tool-render/util";
import { type JobWidgetView, jobWidgetOf } from "../jobWidgets";
import { resolveOutputPath } from "./outputs";
import { callIntent, getTranscriptItems, isJobState, type JobReport, jobReports, type JobState, resultText } from "./transcript";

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
export function buildBackgroundJobs(
	entries: readonly SessionEntry[],
	ompLive: boolean,
	activeTools?: ReadonlyMap<string, ActiveTool>,
	backgroundTools?: ReadonlyMap<string, ActiveTool>,
	cwd: string | null = null,
	nativeJobs?: readonly NativeJob[],
	processStartedAt?: number | null,
): BackgroundJob[] {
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
