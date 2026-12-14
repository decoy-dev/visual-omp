import type { SessionEntry } from "@oh-my-pi/pi-wire";
import { isRecord, str } from "../../../tool-render/util";
import type { Helper } from "./helpers";
import type { BackgroundJob } from "./jobs";
import { getTranscriptItems } from "./transcript";

export type TodoStatus = "pending" | "in_progress" | "completed" | "abandoned";

export interface TodoTask {
	content: string;
	status: TodoStatus;
}

export interface TodoPhase {
	name: string;
	tasks: TodoTask[];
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

export interface TodoUpdate {
	/** The `todo` call's id. */
	callId: string;
	phases: TodoPhase[];
	/** The board before this update; null for the chat's first board. */
	previous: TodoPhase[] | null;
}

const todoUpdatesCache = new WeakMap<readonly SessionEntry[], TodoUpdate[]>();

/** Every successful `todo` result that carries a board, oldest first, each with the board it replaced. */
export function buildTodoUpdates(entries: readonly SessionEntry[]): TodoUpdate[] {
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
