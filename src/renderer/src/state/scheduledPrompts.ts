/**
 * Scheduled prompt parsing and formatting for omp 19.4+'s `/schedule` command.
 *
 * - Live app-hosted chats receive `host.scheduledPrompts` directly from omp's native extension
 *   (`ctx.sessionManager.getEntries()`), updating within ~250ms of `/schedule`, `/schedule cancel`,
 *   or delivery even before disk flush.
 * - Read-only followed chats (owned by another omp window) read the newest `custom` entry with
 *   `customType === "scheduled_prompts"` from `history.all` streamed from the session `.jsonl` file.
 */
import type { ScheduledPrompt } from "@shared/contracts/native";
import type { SessionView } from "./session";

export type { ScheduledPrompt };

const SCHEDULED_PROMPTS_CUSTOM_TYPE = "scheduled_prompts";

export const EMPTY_SCHEDULED_PROMPTS: readonly ScheduledPrompt[] = [];

export interface ScheduledPromptState {
	prompts: readonly ScheduledPrompt[];
	/** Full count in omp (may exceed `prompts.length` when the native snapshot truncates a very large list). */
	total: number;
	/** Prompts omitted from `prompts` due to native snapshot size limits. */
	omitted: number;
}

export const EMPTY_SCHEDULED_STATE: ScheduledPromptState = { prompts: EMPTY_SCHEDULED_PROMPTS, total: 0, omitted: 0 };

function isScheduledPrompt(value: unknown): value is ScheduledPrompt {
	if (!value || typeof value !== "object") return false;
	const item = value as Record<string, unknown>;
	return (
		typeof item.id === "number"
		&& Number.isSafeInteger(item.id)
		&& item.id > 0
		&& typeof item.text === "string"
		&& typeof item.dueAt === "number"
		&& Number.isFinite(item.dueAt)
		&& typeof item.createdAt === "number"
		&& Number.isFinite(item.createdAt)
	);
}

/**
 * Extract the current pending scheduled prompts from raw session tree entries (`history.all` or journal entries).
 * Matches omp's `packages/coding-agent/src/session/scheduled-prompts.ts`: the newest `scheduled_prompts`
 * custom entry across the whole session is authoritative, sorted by `dueAt` ascending, then `id` ascending.
 */
export function parseScheduledPrompts(entries: readonly unknown[] | null | undefined): readonly ScheduledPrompt[] {
	if (!entries || entries.length === 0) return EMPTY_SCHEDULED_PROMPTS;
	for (let index = entries.length - 1; index >= 0; index--) {
		const raw = entries[index];
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as { type?: unknown; customType?: unknown; data?: unknown };
		if (entry.type !== "custom" || entry.customType !== SCHEDULED_PROMPTS_CUSTOM_TYPE) continue;
		const data = entry.data;
		if (!data || typeof data !== "object" || !Array.isArray((data as { prompts?: unknown }).prompts)) {
			return EMPTY_SCHEDULED_PROMPTS;
		}
		const prompts = (data as { prompts: unknown[] }).prompts.filter(isScheduledPrompt);
		if (prompts.length === 0) return EMPTY_SCHEDULED_PROMPTS;
		return [...prompts].sort((a, b) => a.dueAt - b.dueAt || a.id - b.id);
	}
	return EMPTY_SCHEDULED_PROMPTS;
}

function hostRunning(view: SessionView): boolean {
	return Boolean(view.host && view.host.phase !== "exited" && view.mode !== "exited");
}

function liveHostScheduledState(view: SessionView): ScheduledPromptState {
	const reported = view.host?.scheduledPrompts;
	if (reported !== undefined) {
		const prompts = reported.length > 0 ? reported : EMPTY_SCHEDULED_PROMPTS;
		const total = Math.max(prompts.length, view.host?.scheduledPromptsTotal ?? prompts.length);
		return total === 0 ? EMPTY_SCHEDULED_STATE : { prompts, total, omitted: Math.max(0, total - prompts.length) };
	}
	// Before the first native snapshot arrives on startup, read any persisted prompts from the loaded file.
	const prompts = parseScheduledPrompts(view.history?.all);
	return prompts.length === 0 ? EMPTY_SCHEDULED_STATE : { prompts, total: prompts.length, omitted: 0 };
}

/**
 * Scheduled prompts and true total count shown in the UI (composer tray and hover card).
 * Shown for running chats and followed read-only chats (another omp window runs them), and hidden for
 * stopped saved chats where no omp timer is active.
 */
export function scheduledPromptsStateForDisplay(view: SessionView | null): ScheduledPromptState {
	if (!view) return EMPTY_SCHEDULED_STATE;
	if (view.readOnly) {
		if (view.follow?.ownership !== "elsewhere") return EMPTY_SCHEDULED_STATE;
		const prompts = parseScheduledPrompts(view.history?.all);
		return prompts.length === 0 ? EMPTY_SCHEDULED_STATE : { prompts, total: prompts.length, omitted: 0 };
	}
	if (!hostRunning(view)) return EMPTY_SCHEDULED_STATE;
	return liveHostScheduledState(view);
}

/** Convenience list accessor for callers that only need the visible scheduled prompt rows. */
export function scheduledPromptsForDisplay(view: SessionView | null): readonly ScheduledPrompt[] {
	return scheduledPromptsStateForDisplay(view).prompts;
}

/**
 * Count of scheduled prompts that closing this chat or quitting visual-omp would stop from running.
 * Uses the uncapped total count reported by omp. Only writable chats with a running app-owned omp host count.
 */
export function activeScheduledCount(view: SessionView | null): number {
	if (!view || view.readOnly || !hostRunning(view)) return 0;
	return liveHostScheduledState(view).total;
}

export interface ScheduledDueLabels {
	dueNow: string;
	dueIn(duration: string, clock: string): string;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function sameLocalDay(a: Date, b: Date): boolean {
	return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** Format a scheduled prompt's due time as a compact relative countdown plus local clock time. */
export function formatScheduledDue(dueAt: number, now: number, labels: ScheduledDueLabels, locale?: string): string {
	const remaining = dueAt - now;
	if (remaining <= 0) return labels.dueNow;
	const due = new Date(dueAt);
	const current = new Date(now);
	const clock = sameLocalDay(due, current)
		? due.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" })
		: due.toLocaleString(locale, {
			month: "short",
			day: "numeric",
			...(due.getFullYear() === current.getFullYear() ? {} : { year: "numeric" }),
			hour: "numeric",
			minute: "2-digit",
		});
	let duration: string;
	if (remaining < MINUTE_MS) {
		duration = "<1m";
	} else if (remaining < HOUR_MS) {
		duration = `${Math.ceil(remaining / MINUTE_MS)}m`;
	} else if (remaining < DAY_MS) {
		const totalMinutes = Math.round(remaining / MINUTE_MS);
		const hours = Math.floor(totalMinutes / 60);
		const minutes = totalMinutes % 60;
		duration = minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
	} else {
		const totalHours = Math.round(remaining / HOUR_MS);
		const days = Math.floor(totalHours / 24);
		const hours = totalHours % 24;
		duration = hours > 0 ? `${days}d ${hours}h` : `${days}d`;
	}
	return labels.dueIn(duration, clock);
}
