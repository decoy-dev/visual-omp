import type { CollabUiRequest, SessionEntry } from "@oh-my-pi/pi-wire";
import type { FollowState, HostState } from "@shared/ipc";
import type { Attachment } from "../chat/composer/drafts";
import { findRunningFormAsk, isAskRequest } from "../chat/transcript/askSeries";
import type { GuestClient, GuestSnapshot } from "../collab/lib/client";
import type { SessionHistory } from "./history";

export interface QueuedMessage {
	id: string;
	/** Message text; empty for a message that is only images. */
	text: string;
	/** Images omp attaches with the text, in the order they were added. */
	images: readonly Attachment[];
	/** A retained failure that waits for an explicit retry. */
	error?: string;
	/** Transferred input never retries a delivery failure without another explicit send. */
	explicitRetry?: true;
}

/** Submission ownership, not a model-turn acknowledgement. Queue-owned input keeps the queue's recovery controls. */
export type SendOwnership = { kind: "submitted" } | { kind: "queued"; id: string } | { kind: "empty" } | { kind: "transferred" };

/** A shell or Python line omp runs itself, without a model turn, and the result entry it appends for it. */
export interface LocalRun {
	role: "bashExecution" | "pythonExecution";
	/** The entry's `command` (shell) or `code` (Python), as omp parses it from the line. */
	source: string;
}

/**
 * Recognise a line omp runs itself, following omp's input-controller.ts: `!cmd` and `!!cmd` run `cmd` in
 * the shell; `$ code` and `$$ code` (the sigil followed by whitespace) run `code` in Python. omp records the
 * result as a message entry with role `bashExecution` (`command`) or `pythonExecution` (`code`).
 */
export function localRun(text: string): LocalRun | null {
	const shell = /^!!?/.exec(text);
	if (shell) {
		const source = text.slice(shell[0].length).trim();
		return source ? { role: "bashExecution", source } : null;
	}
	const python = /^\$\$?(?=\s)/.exec(text);
	if (python) {
		const source = text.slice(python[0].length).trim();
		return source ? { role: "pythonExecution", source } : null;
	}
	return null;
}

/** True when `entry` is the result omp appended for `run`. */
export function isRunResult(entry: SessionEntry, run: LocalRun): boolean {
	if (entry.type !== "message") return false;
	const message = entry.message;
	return run.role === "bashExecution"
		? message.role === "bashExecution" && message.command === run.source
		: message.role === "pythonExecution" && message.code === run.source;
}

const RESUME_ERROR_PATTERN = /^(?:nothing to resume|resuming is (?:disabled|unavailable)\b)/i;

export function isResumeErrorNotice(notice: { fromErrorFrame?: true; message: string }): boolean {
	return notice.fromErrorFrame === true && RESUME_ERROR_PATTERN.test(notice.message.trim());
}

/**
 * What a message delivered into omp waits for before the next one may go (see `awaitAck`), all within
 * the room `room`: omp starts a turn for it, or for a shell/Python line omp appends its result entry.
 */
export interface Acknowledgement {
	room: number;
	turns: number;
	entries: number;
	run: LocalRun | null;
	steered: boolean;
	collabPrompt?: string;
	asideMatchBefore?: number;
	asideTotalBefore?: number;
	continuationAfter?: number;
	collabResumeNoticeId?: number;
	submissionId?: string;
}

export interface PendingSubmission {
	id: string;
	hostId: string;
	generation: number;
	item: QueuedMessage;
	index: number;
	ack: Acknowledgement;
	deliveryEntry?: string;
	submitted: boolean;
	rejected: boolean;
	retained: boolean;
	acking: boolean;
}

/** A message marked "Send now" that stays visible in the tray until omp appends it to the transcript. */
export interface SendingNowEntry<TAck = Acknowledgement> {
	item: QueuedMessage;
	room: number;
	submissionId?: string;
	ack?: TAck;
	/** Seen in omp's TSP steering queue (`omp.queue.item`), so its removal there clears this entry. */
	seenInTspQueue?: boolean;
}

export interface AskPromptTarget {
	guest: GuestClient;
	room: number;
	connection: number | undefined;
	reqId: number;
}

/** A delivery failed; `pasted` is true when the images were pasted into omp's editor before it did. */
export class DeliveryFailure extends Error {
	constructor(
		readonly reason: unknown,
		readonly pasted: boolean,
		readonly queueError?: string,
	) {
		super(reason instanceof Error ? reason.message : String(reason));
	}
}

/** Thrown while omp's editor may still hold rejected input or images (see `strandedImages`). */
export class StrandedImagesError extends Error {
	constructor() {
		super("omp's message box may still hold input from a message that didn't send. Restart omp to clear it.");
	}
}

export type SessionMode = "history" | "starting" | "live" | "reconnecting" | "exited";

export interface SessionView {
	mode: SessionMode;
	host: HostState | null;
	/** Live mirror; null until omp's room is joined. Kept (stale) while reconnecting. */
	guest: GuestSnapshot | null;
	history: SessionHistory | null;
	queue: readonly QueuedMessage[];
	sendingNow: readonly QueuedMessage[];
	inputHistory: readonly { text: string; timestamp: number }[];
	working: boolean;
	workingSince: number | null;
	readOnly: boolean;
	follow: Omit<FollowState, "file"> | null;
	ownerUnverified: boolean;
	displayLeaf: string | null;
	carryover: readonly SessionEntry[] | null;
	strandedImages: boolean;
	error: string | null;
}

export function isApprovalRequest(request: CollabUiRequest): boolean {
	if (request.kind !== "select") return false;
	const labels = request.options.map(option => typeof option === "string" ? option : option.label);
	return labels.at(-1) === "Deny" && (labels.includes("Approve Once") || labels.includes("Approve"));
}

/** A current, writable ask request whose dialog omp closes when a user prompt steers the turn. */
export function pendingAsk(view: SessionView): boolean {
	const guest = view.guest;
	return view.mode === "live" && guest?.phase === "live" && !view.readOnly && !guest.readOnly
		&& guest.uiRequest !== null && isAskRequest(guest, guest.uiRequest);
}

/** Display ownership survives a live form's request gaps; pendingAsk alone grants prompt authority. */
export function questionPresentation(view: SessionView) {
	const guest = view.guest;
	const form = view.mode === "live" && !view.readOnly && guest?.phase === "live" && !guest.readOnly ? findRunningFormAsk(guest) : null;
	return { pending: form !== null || pendingAsk(view), form };
}

export type SessionEvent =
	| { kind: "finished"; notificationRequested?: boolean }
	| { kind: "needsInput" }
	| { kind: "exited"; code: number | null }
	| { kind: "disposed" }
	/** The user sent something from this window that goes to omp without waiting in the queue (`noteSent`). */
	| { kind: "sent" };
