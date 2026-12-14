import { type SessionEntry, type ToolResultMessage, toolIntentLabel } from "@oh-my-pi/pi-wire";
import { resolveToolCall } from "../../../chat/friendly";
import { type JobStatus, parseNotice } from "../../../chat/transcript/notices";
import { partitionToolCommandImages, toolCommandRecords } from "../../../tool-render/toolCommands";
import { isRecord, num, str, stripAnsi } from "../../../tool-render/util";
import { type JobWidgetView, jobWidgetOf } from "../jobWidgets";

export type JobState = "running" | "completed" | "failed" | "cancelled";

export type TranscriptItem =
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

export function resultText(message: { content: readonly unknown[] }): string {
	return message.content.map(block => (isRecord(block) && block.type === "text" ? str(block.text) ?? "" : "")).join("");
}

/** When a call started: omp's `tool_execution_start` entry (saved sessions only) or the assistant message that made it. */
function startTime(recorded: number | undefined, called: number | undefined, end: number): number {
	for (const time of [recorded, called]) if (time !== undefined && Number.isFinite(time) && time > 0 && time <= end) return time;
	return end;
}

/** A call's intent: omp records it on the call, and the model sends it as the `i` argument. */
export function callIntent(call: { intent?: string; arguments?: unknown }): string | null {
	const raw = (call.intent ?? (isRecord(call.arguments) ? str(call.arguments.i) : null))?.trim();
	return raw ? toolIntentLabel(raw) : null;
}

const transcriptItemsCache = new WeakMap<readonly SessionEntry[], readonly TranscriptItem[]>();

let transcriptItemsRunner: (entries: readonly SessionEntry[]) => TranscriptItem[] = buildTranscriptItems;

export function setTranscriptItemsRunner(fn: (entries: readonly SessionEntry[]) => TranscriptItem[]): void {
	transcriptItemsRunner = fn;
}

export function getTranscriptItems(entries: readonly SessionEntry[]): readonly TranscriptItem[] {
	const cached = transcriptItemsCache.get(entries);
	if (cached) return cached;
	const items = transcriptItemsRunner(entries);
	transcriptItemsCache.set(entries, items);
	return items;
}

/**
 * Tool results paired with their calls (normalized like the transcript: `write` -> `xd://<tool>`
 * device calls become the device tool, with the device's own details) and custom messages, in order.
 * A call id counts once: a reconnect can deliver the same result again.
 */
export function buildTranscriptItems(entries: readonly SessionEntry[]): TranscriptItem[] {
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

const JOB_STATES: Record<JobState, true> = { running: true, completed: true, failed: true, cancelled: true };

export function isJobState(value: unknown): value is JobState {
	return typeof value === "string" && Object.hasOwn(JOB_STATES, value);
}

/** A delivered result's outcome (chat/transcript/notices.ts reads it from omp's `<task-result status>` or exit line). */
const DELIVERED_STATE: Record<JobStatus, JobState> = { ok: "completed", failed: "failed", stopped: "cancelled" };

/** One background job's state as one transcript item reports it. `label` is the command, or the helper's id for a task job. */
export interface JobReport {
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
export function jobReports(item: TranscriptItem): JobReport[] {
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

/** Normalizes a printed dev-server URL: 0.0.0.0 / [::] -> localhost, trailing punctuation dropped. */
export function normalizeLocalUrl(raw: string): string {
	return raw
		.replace(/[.,;:]+$/, "")
		.replace(/\/\/(?:0\.0\.0\.0|\[::1?\])/, "//localhost")
		.replace(/\/$/, "");
}

/** Local dev-server URLs printed by commands, newest first, deduplicated. */
export function devServerUrls(entries: readonly SessionEntry[], activeTools?: ReadonlyMap<string, { partialResult?: unknown }>): string[] {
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
		for (const match of stripAnsi(text).matchAll(LOCAL_URL)) {
			const url = normalizeLocalUrl(match[0]);
			if (!seen.has(url)) {
				seen.add(url);
				urls.push(url);
			}
		}
	}
	return urls;
}
