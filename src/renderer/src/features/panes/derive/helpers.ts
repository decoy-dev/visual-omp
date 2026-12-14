import { type AgentProgress, type AgentSnapshot, type SessionEntry, type SubagentLifecyclePayload, toolIntentLabel } from "@oh-my-pi/pi-wire";
import type { ActiveTool, GuestSnapshot } from "../../../collab/lib/client";
import type { SessionView } from "../../../state/session";
import { isRecord, num, str } from "../../../tool-render/util";
import { completionPercentOf, type JobWidgetView, jobWidgetOf } from "../jobWidgets";
import type { BackgroundJob } from "./jobs";
import { getTranscriptItems, type JobState, jobReports } from "./transcript";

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

/**
 * A helper's outcome as the app shows it. omp keeps a helper that finished its turn (`idle`, later `parked` with its
 * session saved) so it can take a follow-up message; that helper is done, and `Helper.messageable` records that omp
 * still holds it.
 */
export type HelperStatus = "running" | "done" | "failed" | "stopped";

/** "Anna.Bob" nesting -> "Anna>Bob" breadcrumb (mirrors the TUI's formatTaskId). */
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

export type HelperSources = Pick<GuestSnapshot, "agents" | "progress" | "lifecycle">;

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
export function buildHelpersOf(guest: HelperSources | null | undefined, ompLive: boolean): Helper[] {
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

export const EMPTY_HELPERS_BY_CALL: ReadonlyMap<string, readonly Helper[]> = new Map();

function sameWidgetValue(a: JobWidgetView["headline"], b: JobWidgetView["headline"]): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return (
		a.label === b.label
		&& a.text === b.text
		&& a.tone === b.tone
		&& a.trend?.direction === b.trend?.direction
		&& a.trend?.text === b.trend?.text
		&& a.trend?.tone === b.trend?.tone
	);
}

function sameJobWidget(a: JobWidgetView | null | undefined, b: JobWidgetView | null | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	if (a.title !== b.title || a.stage !== b.stage || !sameWidgetValue(a.headline, b.headline)) return false;
	if (a.blocks.length !== b.blocks.length) return false;
	return JSON.stringify(a.blocks) === JSON.stringify(b.blocks);
}

function sameHelper(a: Helper, b: Helper): boolean {
	if (a === b) return true;
	return (
		a.id === b.id
		&& a.name === b.name
		&& a.status === b.status
		&& a.agentType === b.agentType
		&& a.currentTool === b.currentTool
		&& a.activity === b.activity
		&& a.completionPercent === b.completionPercent
		&& a.tokens === b.tokens
		&& a.toolCount === b.toolCount
		&& a.durationMs === b.durationMs
		&& a.durationAt === b.durationAt
		&& a.contextTokens === b.contextTokens
		&& a.contextWindow === b.contextWindow
		&& a.model === b.model
		&& a.hasTranscript === b.hasTranscript
		&& a.messageable === b.messageable
		&& sameJobWidget(a.widget, b.widget)
	);
}

/**
 * Preserve previous `Helper`, per-call array, and outer Map identities when a new
 * derivation produces identical call helpers, avoiding redundant `Row` / tool-card renders.
 */
export function stabilizeHelpersByCall(
	previous: ReadonlyMap<string, readonly Helper[]>,
	next: ReadonlyMap<string, readonly Helper[]>,
): ReadonlyMap<string, readonly Helper[]> {
	if (previous === next) return previous;
	if (previous.size === 0 && next.size === 0) return previous;
	if (next.size === 0) return EMPTY_HELPERS_BY_CALL;
	let mapChanged = previous.size !== next.size;
	const merged = new Map<string, readonly Helper[]>();
	for (const [callId, nextList] of next) {
		const prevList = previous.get(callId);
		if (prevList && prevList.length === nextList.length) {
			let listChanged = false;
			const nextMerged: Helper[] = [];
			for (let i = 0; i < nextList.length; i++) {
				const prevItem = prevList[i]!;
				const nextItem = nextList[i]!;
				if (sameHelper(prevItem, nextItem)) {
					nextMerged.push(prevItem);
				} else {
					listChanged = true;
					nextMerged.push(nextItem);
				}
			}
			if (!listChanged) {
				merged.set(callId, prevList);
			} else {
				mapChanged = true;
				merged.set(callId, nextMerged);
			}
		} else {
			mapChanged = true;
			merged.set(callId, nextList);
		}
	}
	return mapChanged ? merged : previous;
}

/**
 * The helpers each `task` call started, by tool call id, in the order the call listed them. omp tags progress and
 * lifecycle events with the spawning call (`parentToolCallId`); helpers without that tag are left out. This is the
 * live state: a task call that spawns in the background returns at once while its helpers keep working.
 */
export function buildHelpersByCall(
	guest: HelperSources | null | undefined,
	ompLive: boolean,
): ReadonlyMap<string, readonly Helper[]> {
	if (!guest) return EMPTY_HELPERS_BY_CALL;
	const parents = new Map<string, { call: string; index: number }>();
	for (const payload of guest.progress.values()) {
		if (payload.parentToolCallId) parents.set(payload.progress.id, { call: payload.parentToolCallId, index: payload.index });
	}
	for (const event of guest.lifecycle.values()) {
		if (event.parentToolCallId && !parents.has(event.id)) parents.set(event.id, { call: event.parentToolCallId, index: event.index });
	}
	if (parents.size === 0) return EMPTY_HELPERS_BY_CALL;
	const byCall = new Map<string, { helper: Helper; index: number }[]>();
	for (const helper of buildHelpersOf(guest, ompLive)) {
		const parent = parents.get(helper.id);
		if (!parent) continue;
		byCall.set(parent.call, [...(byCall.get(parent.call) ?? []), { helper, index: parent.index }]);
	}
	if (byCall.size === 0) return EMPTY_HELPERS_BY_CALL;
	const result = new Map<string, readonly Helper[]>();
	for (const [call, list] of byCall) result.set(call, list.sort((a, b) => a.index - b.index).map(item => item.helper));
	return result;
}
