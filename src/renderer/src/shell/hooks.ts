import { useEffect, useState, useSyncExternalStore } from "react";
import { activityKey, friendlySummary, isReplyWrite, resolveToolCall } from "../chat/friendly";
import { replyText } from "../chat/transcript/turns";
import { helpersAtWork } from "../features/panes/derive";
import { questionPresentation, type SessionController, type SessionView } from "../state/session";
import { subscribeVisibility, useVisualSelection, useVisualSnapshot } from "../state/visualSnapshot";

const noSubscribe = () => () => {};
const noSnapshot = () => null;

/** Visual SessionView; semantic consumers subscribe directly to the controller. */
export function useSessionView(controller: SessionController | null): SessionView | null {
	return useVisualSnapshot(controller ? controller.subscribe : noSubscribe, controller ? controller.getSnapshot : noSnapshot);
}

/** Visual readers select only the data they render; semantic subscriptions stay on the controller. */
export function useSessionSelection<T>(controller: SessionController | null, select: (view: SessionView | null) => T, equal: (previous: T, next: T) => boolean = Object.is): T {
	const getSnapshot: () => SessionView | null = controller ? controller.getSnapshot : noSnapshot;
	return useVisualSelection(controller ? controller.subscribe : noSubscribe, getSnapshot, select, equal);
}

/**
 * `working` is omp's own turn; `helpersWorking` is a chat whose own reply is not running while helpers it started
 * still do: its turn ended, or it only waits for their results.
 */
export type ChatStatus = "working" | "helpersWorking" | "needsInput" | "error" | "live" | "idle";

/**
 * omp's own reply only waits for background work: its turn ended until a job result can resume it
 * (`awaitingAsyncWork`), or every tool it runs is omp's `wait`, which blocks until a job, a helper or a peer's
 * message has something new (it takes no arguments from omp 18.15 on).
 */
function replyOnlyWaits(view: SessionView): boolean {
	const guest = view.guest;
	if (!guest) return false;
	if (guest.awaitingAsyncWork) return true;
	if (guest.activeTools.size === 0) return false;
	for (const tool of guest.activeTools.values()) if (tool.toolName !== "wait") return false;
	return true;
}

/**
 * Waiting for an answer, then omp's turn, then helpers at work (the Tasks badge's rule, none without a running omp),
 * then open (omp starting, running or reconnecting), else saved. A turn that only waits for its helpers counts as
 * helpers at work.
 */
export function chatStatus(view: SessionView | null): ChatStatus {
	if (!view) return "idle";
	const status = view.mode === "live" || view.mode === "starting" || view.mode === "reconnecting" ? view.host?.programStatus : null;
	if (view.guest?.uiRequest || questionPresentation(view).pending || status?.state === "blocked") return "needsInput";
	if (status?.state === "error" || view.error) return "error";
	const helpers = helpersAtWork(view);
	if (view.working && !(helpers && replyOnlyWaits(view))) return "working";
	if (helpers) return "helpersWorking";
	return view.mode === "history" || view.mode === "exited" ? "idle" : "live";
}

/** Human title for a chat: omp's live session name, the saved title, the first message, or a fallback. */
export function chatTitle(view: SessionView | null, fallback: string | null): string | null {
	return view?.guest?.state?.sessionName || view?.guest?.header?.title || view?.history?.title || fallback;
}

/** The working row and project board share omp's newest running or streaming activity. */
export function chatActivityKey(view: SessionView): string {
	let tool: ReturnType<NonNullable<SessionView["guest"]>["activeTools"]["get"]>;
	for (const active of view.guest?.activeTools.values() ?? []) tool = active;
	const last = view.guest?.stream?.content.at(-1);
	const call = tool
		? { name: tool.toolName, args: tool.args, intent: tool.intent }
		: last?.type === "toolCall"
			? { name: last.name, args: last.arguments }
			: null;
	if (call) return isReplyWrite(call.name, call.args) ? "chat:activity.writing" : `tools:${activityKey(friendlySummary(resolveToolCall({ ...call, running: true })))}`;
	return last && (replyText(last)?.trim() ?? "") !== "" ? "chat:activity.writing" : "chat:activity.thinking";
}

interface ClockBucket {
	ms: number;
	now: number;
	listeners: Set<() => void>;
	timer: ReturnType<typeof setInterval> | null;
}

const clockBuckets = new Map<number, ClockBucket>();
let offClockVisibility: (() => void) | null = null;

function isDocumentHidden(): boolean {
	return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function startBucketTimer(bucket: ClockBucket): void {
	if (bucket.timer !== null || isDocumentHidden()) return;
	bucket.timer = setInterval(() => {
		bucket.now = Date.now();
		for (const notify of [...bucket.listeners]) notify();
	}, bucket.ms);
}

function stopBucketTimer(bucket: ClockBucket): void {
	if (bucket.timer === null) return;
	clearInterval(bucket.timer);
	bucket.timer = null;
}

function handleClockVisibility(): void {
	if (isDocumentHidden()) {
		for (const bucket of clockBuckets.values()) stopBucketTimer(bucket);
		return;
	}
	const now = Date.now();
	for (const bucket of clockBuckets.values()) {
		bucket.now = now;
		startBucketTimer(bucket);
		for (const notify of [...bucket.listeners]) notify();
	}
}

interface ClockStore {
	subscribe: (listener: () => void) => () => void;
	getSnapshot: () => number;
}

const clockStores = new Map<number, ClockStore>();

function getClockStore(ms: number): ClockStore {
	let store = clockStores.get(ms);
	if (store) return store;
	let fallbackNow: number | null = null;
	store = {
		subscribe: listener => {
			let bucket = clockBuckets.get(ms);
			if (!bucket) {
				const current = Date.now();
				const now = fallbackNow !== null && Math.abs(current - fallbackNow) < ms ? fallbackNow : current;
				bucket = { ms, now, listeners: new Set(), timer: null };
				clockBuckets.set(ms, bucket);
				if (!offClockVisibility) offClockVisibility = subscribeVisibility(handleClockVisibility);
			}
			fallbackNow = null;
			bucket.listeners.add(listener);
			startBucketTimer(bucket);
			return () => {
				const active = clockBuckets.get(ms);
				if (!active) return;
				active.listeners.delete(listener);
				if (active.listeners.size === 0) {
					stopBucketTimer(active);
					clockBuckets.delete(ms);
					fallbackNow = null;
					if (clockBuckets.size === 0 && offClockVisibility) {
						offClockVisibility();
						offClockVisibility = null;
					}
				}
			};
		},
		getSnapshot: () => {
			const bucket = clockBuckets.get(ms);
			if (bucket) return bucket.now;
			if (fallbackNow === null) fallbackNow = Date.now();
			return fallbackNow;
		},
	};
	clockStores.set(ms, store);
	return store;
}

/** Re-render every `ms` using one shared timer per interval bucket, pausing while hidden. */
export function useNow(ms = 30_000): number {
	const store = getClockStore(ms);
	return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

/** True while ⌘ (macOS) or Ctrl (elsewhere) is held down on its own, for showing ⌘1-⌘9 hints. */
export function useModifierHeld(): boolean {
	const [held, setHeld] = useState(false);
	useEffect(() => {
		const key = window.vomp.platform === "darwin" ? "Meta" : "Control";
		const update = (event: globalThis.KeyboardEvent) => setHeld(event.key === key && event.type === "keydown" && !event.shiftKey && !event.altKey);
		const release = () => setHeld(false);
		window.addEventListener("keydown", update);
		window.addEventListener("keyup", release);
		window.addEventListener("blur", release);
		return () => {
			window.removeEventListener("keydown", update);
			window.removeEventListener("keyup", release);
			window.removeEventListener("blur", release);
		};
	}, []);
	return held;
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto", style: "narrow" });

/** Compact relative time: "2m", "1h", "3d", "Sep 12". */
export function shortAgo(then: number, now: number): string {
	const seconds = Math.max(0, Math.round((now - then) / 1000));
	if (seconds < 60) return relative.format(0, "second");
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours}h`;
	const days = Math.round(hours / 24);
	if (days < 7) return `${days}d`;
	return new Date(then).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Elapsed "14s" / "2m 05s" / "1h 02m" for the working row and "Worked for", like `fmtDuration` past a minute. */
export function elapsed(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	const minutes = Math.floor(total / 60);
	if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
	return minutes > 0 ? `${minutes}m ${String(total % 60).padStart(2, "0")}s` : `${total}s`;
}
