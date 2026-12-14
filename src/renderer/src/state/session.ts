/**
 * SessionController: everything one chat tab knows and can do.
 *
 * A chat starts as a read-only view of its saved file (if any). The first time the user interacts,
 * it launches a hidden omp (resuming that file) through main's SessionHost, then mirrors omp's
 * live collab stream through the vendored GuestClient. Messages sent while omp is busy (see `busy`)
 * go to an app-side queue the user can edit, images included; they go out one at a time, each after
 * omp acknowledged the one before, or immediately (steering the current turn) with "Send now".
 */
import type { CollabUiRequest, SessionEntry } from "@oh-my-pi/pi-wire";
import type { FollowState, HostState, SessionOwnership } from "@shared/ipc";
import { isTspInputError, tspAllowsAskPrompt, TSP_CLASSIC_ACTION_UNAVAILABLE, type TspEditorRestore } from "@shared/tsp-host";
import { useComposerDrafts, type Attachment } from "../chat/composer/drafts";
import { btwShortcut, imagePathsText } from "../chat/composer/send";
import { findRunningFormAsk, isAskRequest } from "../chat/transcript/askSeries";
import { contentText } from "../chat/transcript/notices";
import { expandedPromptTextMatches } from "@shared/prompt-input";
import { APP_GUEST_NAME, GuestClient, type GuestSnapshot } from "../collab/lib/client";
import { i18n } from "../i18n";
import { confirmLargeResume, LARGE_RESUME_BYTES, ResumeDeclinedError, type ResumeMessage, type ResumeRequest } from "../registry/guards";
import { toast } from "../ui/toast";
import { parseSessionHistory, type SessionHistory } from "./history";
import { TspNoticeStore } from "./tsp/notice-store";
import { TspQuestionSync } from "./tsp-questions";
import { continueEligible, supportsContinue } from "./continue";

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
interface LocalRun {
	role: "bashExecution" | "pythonExecution";
	/** The entry's `command` (shell) or `code` (Python), as omp parses it from the line. */
	source: string;
}

/**
 * Recognise a line omp runs itself, following omp's input-controller.ts: `!cmd` and `!!cmd` run `cmd` in
 * the shell; `$ code` and `$$ code` (the sigil followed by whitespace) run `code` in Python. omp records the
 * result as a message entry with role `bashExecution` (`command`) or `pythonExecution` (`code`).
 */
function localRun(text: string): LocalRun | null {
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
function isRunResult(entry: SessionEntry, run: LocalRun): boolean {
	if (entry.type !== "message") return false;
	const message = entry.message;
	return run.role === "bashExecution"
		? message.role === "bashExecution" && message.command === run.source
		: message.role === "pythonExecution" && message.code === run.source;
}

const RESUME_ERROR_PATTERN = /^(?:nothing to resume|resuming is (?:disabled|unavailable)\b)/i;

function isResumeErrorNotice(notice: { fromErrorFrame?: true; message: string }): boolean {
	return notice.fromErrorFrame === true && RESUME_ERROR_PATTERN.test(notice.message.trim());
}

/**
 * What a message delivered into omp waits for before the next one may go (see `#awaitAck`), all within
 * the room `room`: omp starts a turn for it (a turn start after `turns`), or, for a shell or Python line,
 * omp appends that line's result entry after the first `entries` entries. `steered`: omp was running a
 * turn when the message was typed, so the turn may take it in and end without a new one; omp's user
 * entry for it then acknowledges it too.
 */
interface Acknowledgement {
	room: number;
	turns: number;
	entries: number;
	run: LocalRun | null;
	steered: boolean;
	/** A collab prompt is acknowledged by its own attributed text, never an unrelated guest's message. */
	collabPrompt?: string;
	/** Continue can keep `working` true; a newer assistant request also acknowledges it. */
	continuationAfter?: number;
	/** Latest collab notice id before a collab resume, so a host error reply unlocks the wait promptly. */
	collabResumeNoticeId?: number;
	/** The main-owned rejection watch for an ordinary host submission. */
	submissionId?: string;
}

interface PendingSubmission {
	id: string;
	hostId: string;
	generation: number;
	item: QueuedMessage;
	index: number;
	ack: Acknowledgement;
	/** One transcript entry belongs to at most one submission, including while submit is in flight. */
	deliveryEntry?: string;
	submitted: boolean;
	rejected: boolean;
	retained: boolean;
	acking: boolean;
}

/** Compare two `sendingNow` snapshots by id, text and attachment count so unchanged ticks keep referential stability. */
function sameQueuedMessages(a: readonly QueuedMessage[], b: readonly QueuedMessage[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i]!.id !== b[i]!.id || a[i]!.text !== b[i]!.text || a[i]!.images.length !== b[i]!.images.length) return false;
	}
	return true;
}

/** Normalize queued text the same way omp's QueuedMessagesBand does (3-space tabs, ` ↵ ` line joins). */
function normalizeTspQueuedText(value: string): string {
	return value.replaceAll("\t", "   ").replace(/\s*\r?\n\s*/g, " ↵ ").trim();
}

/** Whether a TSP `omp.queue.item` text matches an app-initiated Send-now entry (including multi-line and image-only prompts). */
function tspQueuedMatches(queuedText: string, item: QueuedMessage): boolean {
	const rawQueued = queuedText.trim();
	const rawTarget = item.text.trim();
	const normalized = normalizeTspQueuedText(queuedText);
	const target = normalizeTspQueuedText(item.text);
	if (normalized === target || rawQueued === rawTarget) return true;
	if (item.images.length <= 0) return false;
	if (!target && /^\[Image\b/.test(normalized)) return true;
	if (expandedPromptTextMatches(normalized, target, item.images.length) || expandedPromptTextMatches(rawQueued, rawTarget, item.images.length)) {
		return true;
	}
	// omp themes may render attachment indicators with an icon glyph + "#N" rather than "[Image #N]".
	let stripped = normalized;
	let matched = 0;
	for (let index = 1; index <= item.images.length; index++) {
		const prefix = new RegExp(`^(?:\\[Image #${index}(?:, [^\\]]+)?\\]|(?:[^\\s#]{1,8}\\s*)?#${index}(?=\\s|$))\\s*`).exec(stripped);
		if (!prefix) break;
		matched++;
		stripped = stripped.slice(prefix[0].length).trimStart();
	}
	return matched === item.images.length && stripped === target;
}

/** A message marked "Send now" that stays visible in the tray until omp appends it to the transcript. */
interface SendingNowEntry {
	item: QueuedMessage;
	room: number;
	submissionId?: string;
	ack?: Acknowledgement;
	/** Seen in omp's TSP steering queue (`omp.queue.item`), so its removal there clears this entry. */
	seenInTspQueue?: boolean;
}

interface AskPromptTarget {
	guest: GuestClient;
	room: number;
	connection: number | undefined;
	reqId: number;
}

/** A delivery failed; `pasted` is true when the images were pasted into omp's editor before it did. */
class DeliveryFailure extends Error {
	constructor(
		readonly reason: unknown,
		readonly pasted: boolean,
		readonly queueError?: string,
	) {
		super(reason instanceof Error ? reason.message : String(reason));
	}
}

/** Thrown while omp's editor may still hold rejected input or images (see `strandedImages`). */
class StrandedImagesError extends Error {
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
	/** Messages sent with "Send now" that are waiting for omp's next step to record them in the transcript. */
	sendingNow: readonly QueuedMessage[];
	/** Text successfully submitted in this window, including commands absent from the transcript. */
	inputHistory: readonly { text: string; timestamp: number }[];
	/** omp is running a turn or waiting for background work to resume it. */
	working: boolean;
	/**
	 * When this app saw the current turn start (epoch ms), for "Working… 14s". Null when not working, or when the turn
	 * was already under way as the chat joined omp's room, since its real start is unknown then.
	 */
	workingSince: number | null;
	/** The saved session is (or may be) open in another omp process: typing is disabled and the transcript follows its file. */
	readOnly: boolean;
	/** Health and ownership of the followed file while read-only; null otherwise. */
	follow: Omit<FollowState, "file"> | null;
	/** A saved chat on a platform without ownership detection (Windows); shows a notice until dismissed. */
	ownerUnverified: boolean;
	/** Leaf to display after a rewind/tree move until omp appends the next entry (omp sends no frame for leaf moves). */
	displayLeaf: string | null;
	/**
	 * The previous room's entries while a new room (after /restart, /new or a session switch) downloads
	 * its snapshot; null once the new room has synced. Display only: questions and running tools always
	 * come from the current room.
	 */
	carryover: readonly SessionEntry[] | null;
	/**
	 * omp's editor may still hold input or images from a failed submission. Nothing is typed into omp
	 * until omp restarts (`restart`) or stops, which empties the editor; the queue tray offers the restart.
	 */
	strandedImages: boolean;
	error: string | null;
}

/**
 * The live mirror once it can stand in for what is on screen: its snapshot arrived (possibly empty,
 * after /new) or it holds entries. A newly joined room holds none until omp's snapshot finishes
 * downloading (a large chat takes seconds), so until then the previous room's entries or the saved
 * history stay visible. A mirror that reconnects keeps its entries.
 */
export function liveGuest(view: SessionView | null | undefined): GuestSnapshot | null {
	const guest = view?.guest;
	return guest && guest.phase !== "connecting" && (guest.phase === "live" || guest.entries.length > 0) ? guest : null;
}

/** Live entries to show (all branches): the synced mirror's, else the previous room's. Null: show the saved history. */
export function liveEntries(view: SessionView | null | undefined): readonly SessionEntry[] | null {
	return liveGuest(view)?.entries ?? view?.carryover ?? null;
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

export function isApprovalRequest(request: CollabUiRequest): boolean {
	if (request.kind !== "select") return false;
	const labels = request.options.map(option => typeof option === "string" ? option : option.label);
	return labels.at(-1) === "Deny" && (labels.includes("Approve Once") || labels.includes("Approve"));
}

export type SessionEvent =
	| { kind: "finished"; notificationRequested?: boolean }
	| { kind: "needsInput" }
	| { kind: "exited"; code: number | null }
	| { kind: "disposed" }
	/** The user sent something from this window that goes to omp without waiting in the queue (`noteSent`). */
	| { kind: "sent" };

let nextQueueId = 0;

/**
 * Delivers a queued slash command when the queue drains or the user sends it now
 * (`features/session-tools/typed.ts` registers it): the app's routing first, so guarded commands never
 * reach omp and native ones open their screen, else typed into omp with its printed result captured.
 * Resolves once omp is done with it; the queue then continues. Rejects when the line could not be typed
 * (it goes back to its place in the queue); one that found omp's own screen up holds the queue
 * (`holdQueue`) until the screen goes. `report`: show other failures itself; false for Send now, whose
 * caller shows the failure.
 */
type SlashDelivery = (session: SessionController, line: string, options: { report: boolean }) => Promise<void>;
let slashDelivery: SlashDelivery | null = null;

export function setSlashDelivery(deliver: SlashDelivery): void {
	slashDelivery = deliver;
}

/** Saved files the user chose to resume from the large-chat warning; kept for this renderer's lifetime. */
const approvedLargeResumes = new Set<string>();


interface AsyncWaitCheck {
	guest: GuestClient;
	revision: number;
	kind: "asyncWait" | "idle";
	hostId: string;
	generation: number;
	timer?: number;
}

export class SessionController {
	readonly tabId: string;
	readonly tspNotices: TspNoticeStore;
	#projectPath: string;
	#sessionFile: string | null;
	#view: SessionView;
	/** Queued slash commands handed to `slashDelivery` and not yet done (see `#deliverSlash`). */
	#slashDeliveries = 0;
	/** Reasons the queue must not drain yet (omp shows a screen of its own, a typed command runs); see `holdQueue`. */
	#queueHolds = 0;
	/** Messages and commands being written into omp's editor right now (`#deliverMessage`, `command`). */
	#writing = 0;
	/** The latest write into omp's editor; the next one starts after it, so two messages never interleave. */
	#lastWrite: Promise<void> = Promise.resolve();
	/** A message went to an idle omp and omp has not acknowledged it yet; nothing else drains meanwhile. */
	#awaiting: Acknowledgement | null = null;
	/** Exact submitted input retained until collab accepts it or main reports an explicit rejection. */
	#submissions = new Map<string, PendingSubmission>();
	/** Messages sent via "Send now" (steer / sendNow) still waiting for omp to record them in the transcript. */
	#sendingNow = new Map<string, SendingNowEntry>();
	/** False while omp's dock queue has no known owner: a helper is focused, or a selector replaced the main editor. */
	#tspQueueOwnerKnown = true;
	/**
	 * True for the first frame after an unknown owner. omp can draw the dock before it puts the main chat's queue back,
	 * so that frame keeps Send now entries it does not show; one still missing from the next frame is gone.
	 */
	#tspQueueSettling = false;
	/** Keep consumed entry ids after their watches retire, so repeated text needs a new transcript entry. */
	#submissionEntries = new Set<string>();
	/** Turns seen starting (working edges), so an acknowledgement that arrived mid-write is not missed. */
	#turnStarts = 0;
	/**
	 * Counts omp rooms (a new collab room, or omp stopping): a write that finishes in a later room than it
	 * started in can't be acknowledged by the room's counters, so it waits for nothing.
	 */
	#room = 0;
	/**
	 * While `strandedImages` holds: `restartFrom` is the host generation when `restart` began typing /restart
	 * (null until then, or after that attempt failed). Only a later generation clears the hold, because omp
	 * also opens new rooms without restarting (a new session), and those keep the editor.
	 */
	#strandedSince: { restartFrom: number | null; requiresRelaunch: boolean } | null = null;
	#resolvingFile = false;
	/** omp launch flags for the first start only (Claude Code / Codex import opens omp's picker). */
	#extraArgs: string[];
	/** Entry count at the last file lookup; lookups rerun only when omp appends entries. */
	#resolvedAtEntries = 0;
	#guest: GuestClient | null = null;
	#guestLink: string | null = null;
	#unsubscribeGuest: (() => void) | null = null;
	/** On screen in the chat area of a visible window; sets how often the guest publishes visual-only updates. */
	#foreground = false;
	#unsubscribeHost: (() => void) | null = null;
	#asyncWaitCheck: AsyncWaitCheck | null = null;
	#completionRevision = 0;
	#starting: Promise<void> | null = null;
	#restarting: Promise<void> | null = null;
	#continuing = false;
	#listeners = new Set<() => void>();
	#eventListeners = new Set<(event: SessionEvent) => void>();
	#unfollow: (() => void) | null = null;
	/** The followed file's full text arrived; later history comes only from its tail. */
	#tailSynced = false;
	/**
	 * Something was sent (or is on its way) to omp: a message, command, key press or answer. Set
	 * synchronously before any delivery await, so the chat is never moved to another folder mid-send.
	 */
	#inputSent = false;
	/** Terminal: after dispose() nothing starts, follows, connects or updates again. */
	#disposed = false;
	/** The ownership check a start must wait for, so omp never resumes a file before it is known to be free. */
	#ownershipCheck: Promise<void> | null = null;
	#restoreNext = false;
	/** omp ran for this chat (started live or adopted), so a relaunch skips the large-chat warning. */
	#hosted = false;
	/** The large-chat warning this chat is waiting on; closing the chat aborts it. */
	#resumeGate: AbortController | null = null;
	#tspQuestionSync: TspQuestionSync;
	readonly #restoreAcks = new Set<string>();

	constructor(options: { tabId: string; projectPath: string; sessionFile: string | null; extraArgs?: string[] }) {
		this.tabId = options.tabId;
		this.#projectPath = options.projectPath;
		this.#sessionFile = options.sessionFile;
		this.#extraArgs = options.extraArgs ?? [];
		this.#view = {
			mode: options.sessionFile ? "history" : "starting",
			host: null,
			guest: null,
			history: null,
			queue: [],
			sendingNow: [],
			inputHistory: [],
			working: false,
			workingSince: null,
			readOnly: false,
			follow: null,
			ownerUnverified: false,
			displayLeaf: null,
			carryover: null,
			strandedImages: false,
			error: null,
		};
		this.#tspQuestionSync = new TspQuestionSync(this);
		this.tspNotices = new TspNoticeStore(this);
	}

	get projectPath(): string {
		return this.#projectPath;
	}

	/** Main resolves a saved folder before host adoption; the controller already exists for first render. */
	restoreProjectPath(path: string): void {
		if (!this.#view.host) this.#projectPath = path;
	}

	get sessionFile(): string | null {
		return this.#view.host?.sessionFile ?? this.#sessionFile;
	}

	get hostId(): string | null {
		return this.#view.host?.hostId ?? null;
	}

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	getSnapshot = (): SessionView => this.#view;

	/**
	 * Ask main whether another omp has this chat's file open. If so, or if that cannot be told
	 * (fail closed), the tab turns read-only and follows the file. Starting omp waits for this.
	 * Windows uses omp's named mutex as its ownership lease. An unreadable lease is unknown
	 * and keeps the chat read-only, just as an unreadable check does on other platforms.
	 */
	checkOwnership(): Promise<void> {
		const file = this.#sessionFile;
		if (!file || this.#disposed) return Promise.resolve();
		this.#ownershipCheck ??= (async () => {
			const ownership = await window.vomp.invoke("sessions:ownership", file).catch((): SessionOwnership => "unknown");
			if (this.#disposed || this.#sessionFile !== file) return;
			if (ownership === "unsupported") {
				this.#set({ ownerUnverified: true });
				return;
			}
			// A host adopted meanwhile (renderer reload) means this app is the writer.
			if (this.#view.host) return;
			if (ownership === "elsewhere" || ownership === "unknown") await this.#follow(file, ownership);
		})().finally(async () => {
			this.#ownershipCheck = null;
			if (!this.#disposed && this.#sessionFile !== file && !this.#view.host) await this.checkOwnership();
		});
		return this.#ownershipCheck;
	}

	/** Hide the Windows ownership notice for this chat. */
	dismissOwnerNotice(): void {
		if (this.#view.ownerUnverified) this.#set({ ownerUnverified: false });
	}

	/**
	 * Continue a followed chat here after main reported its file free. Ownership is checked again
	 * right before omp starts, and anything but `free` keeps the tab read-only (returns false).
	 *
	 * omp owns the final write-time decision through its session-id lease. If another process
	 * claims the session after this check, omp continues in a sibling file instead of appending
	 * to the other process's journal.
	 */
	async continueHere(): Promise<boolean> {
		const file = this.#sessionFile;
		if (!file || this.#disposed || !this.#view.readOnly || this.#view.follow?.ownership !== "free") return false;
		const ownership = await window.vomp.invoke("sessions:ownership", file).catch((): SessionOwnership => "unknown");
		if (ownership !== "free" || this.#disposed || !this.#view.readOnly) return false;
		this.#stopFollowing();
		this.#set({ readOnly: false, follow: null });
		await this.ensureLive();
		return true;
	}

	/** Retry the reader without relaxing read-only ownership or starting an omp host. */
	retryFollowing(): Promise<void> {
		const file = this.#sessionFile;
		const follow = this.#view.follow;
		if (this.#disposed || !file || !this.#view.readOnly || !follow) return Promise.resolve();
		this.#stopFollowing();
		return this.#follow(file, follow.ownership);
	}

	/** Mirror what the other omp appends to the session file; stays read-only until continueHere(). */
	async #follow(file: string, ownership: SessionOwnership): Promise<void> {
		if (this.#disposed || this.#unfollow) return;
		this.#set({ readOnly: true, follow: { readable: true, error: null, ownership } });
		this.#tailSynced = false;
		let cancelled = false;
		let off: (() => void) | undefined;
		const stop = () => { cancelled = true; off?.(); };
		this.#unfollow = stop;
		try {
			const { watchSessionFile } = await import("./sessionFiles");
			if (cancelled || this.#disposed) return;
			off = watchSessionFile(file, (history, state) => {
				if (cancelled || this.#disposed) return;
				if (history && history !== this.#view.history) {
					this.#tailSynced = true;
					this.#set({ history });
				}
				if (state) this.#set({ follow: { readable: state.readable, error: state.error, ownership: state.ownership } });
			});
			if (cancelled || this.#disposed) off();
		} catch (error) {
			if (this.#unfollow === stop) { this.#unfollow = null; off?.(); }
			if (!cancelled && !this.#disposed) this.#set({ follow: { readable: false, error: String(error), ownership } });
		}
	}

	#stopFollowing(): void {
		this.#unfollow?.();
		this.#unfollow = null;
		this.#tailSynced = false;
	}

	onEvent(listener: (event: SessionEvent) => void): () => void {
		this.#eventListeners.add(listener);
		return () => this.#eventListeners.delete(listener);
	}

	/** Load the saved transcript for instant display. */
	async loadHistory(): Promise<void> {
		if (!this.#sessionFile) return;
		try {
			const requested = this.#sessionFile;
			// Live hosts report their own destination. Saved views follow omp's linked copies.
			const file = this.#view.host ? requested : await window.vomp.invoke("sessions:resolve", requested);
			if (this.#disposed || this.#sessionFile !== requested) return;
			if (file !== requested) {
				this.#stopFollowing();
				this.#sessionFile = file;
				this.#set({ readOnly: false, follow: null, ownerUnverified: false });
				void this.checkOwnership();
			}
			const text = await window.vomp.invoke("sessions:read", file);
			// A followed tab may already hold newer text from the file's tail.
			if (!this.#disposed && this.#sessionFile === file && !this.#tailSynced) this.#set({ history: parseSessionHistory(text) });
		} catch (error) {
			if (!this.#disposed) this.#set({ error: error instanceof Error ? error.message : String(error) });
		}
	}

	/** Launch (or resume) the hidden omp for this chat. Idempotent. */
	ensureLive(message?: ResumeMessage): Promise<void> {
		if (this.#disposed) return Promise.reject(new Error("This chat was closed."));
		if (this.#view.readOnly) return Promise.reject(new Error("This chat is open elsewhere."));
		if (this.#view.host && this.#view.host.phase !== "exited") return this.#starting ?? Promise.resolve();
		this.#starting ??= this.#start(message).finally(() => {
			this.#starting = null;
		});
		return this.#starting;
	}

	/** Start omp if needed and resolve once it runs and its live mirror is joined; rejects if omp exits first. */
	async whenLive(message?: ResumeMessage): Promise<void> {
		await this.ensureLive(message);
		if (this.#view.mode === "live" && this.#view.guest?.phase === "live") return;
		// omp can exit while it starts, before anything below subscribes.
		if (this.#view.mode === "exited") throw new Error(this.#view.error ?? "omp stopped");
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const unsubscribe = this.subscribe(() => {
			const view = this.#view;
			if (view.mode === "live" && view.guest?.phase === "live") {
				unsubscribe();
				resolve();
			} else if (view.mode === "exited") {
				unsubscribe();
				reject(new Error(view.error ?? "omp stopped"));
			}
		});
		return promise;
	}

	/** Adopt an omp that is already running for this chat (renderer reload, window reopened). */
	attach(host: HostState): void {
		if (this.#disposed) return;
		this.#hosted = true;
		this.#unsubscribeHost?.();
		this.#unsubscribeHost = window.vomp.on("host:state", state => {
			if (state.hostId === host.hostId) this.#onHostState(state);
		});
		this.#onHostState(host);
	}

	/**
	 * Ask before omp resumes `file` when it is large (`LARGE_RESUME_BYTES`); resolves with the file it cleared. A chat
	 * that already ran omp, a file approved earlier and an unreadable size go ahead without asking, and a declined
	 * warning throws `ResumeDeclinedError`.
	 */
	async #clearLargeResume(file: string | null, message?: ResumeMessage): Promise<string | null> {
		if (!file || this.#hosted || approvedLargeResumes.has(file)) return file;
		const bytes = await window.vomp.invoke("sessions:size", file);
		if (bytes === null || bytes < LARGE_RESUME_BYTES || this.#disposed || this.#sessionFile !== file) return file;
		const gate = new AbortController();
		this.#resumeGate = gate;
		const request: ResumeRequest = { tabId: this.tabId, projectPath: this.#projectPath, file, bytes, signal: gate.signal, message };
		try {
			if (!(await confirmLargeResume(request))) throw new ResumeDeclinedError(request.messageTransferred ? message : undefined);
		} finally {
			if (this.#resumeGate === gate) this.#resumeGate = null;
		}
		approvedLargeResumes.add(file);
		return file;
	}

	async #start(message?: ResumeMessage): Promise<void> {
		// The ownership check and the large-chat warning both wait, and either can see the chat close, turn read-only or
		// move to omp's newest linked copy meanwhile, so omp starts only once every check holds for the same file.
		let cleared: string | null | undefined;
		for (;;) {
			await this.#ownershipCheck;
			if (this.#disposed) throw new Error("This chat was closed.");
			if (this.#view.readOnly) throw new Error("This chat is open elsewhere.");
			if (cleared === this.#sessionFile) break;
			cleared = await this.#clearLargeResume(this.#sessionFile, message);
		}
		this.#set({ mode: "starting", error: null });
		this.#unsubscribeHost?.();
		const pending: HostState[] = [];
		let hostId: string | null = null;
		// Subscribe before starting so no state transition is missed.
		this.#unsubscribeHost = window.vomp.on("host:state", state => {
			if (hostId === null) pending.push(state);
			else if (state.hostId === hostId) this.#onHostState(state);
		});
		let state: HostState;
		try {
			state = await window.vomp.invoke("host:start", {
				cwd: this.projectPath,
				resumeFile: this.#sessionFile ?? undefined,
				restore: this.#restoreNext || undefined,
				extraArgs: this.#extraArgs.length > 0 ? this.#extraArgs : undefined,
			});
		} catch (error) {
			// Main refused to start omp (e.g. the new-install permission check couldn't read omp's settings):
			// show its message where a failed start shows, with "Start omp again" to retry.
			const message = (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+':\s*(?:\w*Error:\s*)?/, "");
			this.#unsubscribeHost?.();
			this.#unsubscribeHost = null;
			if (!this.#disposed) this.#set({ mode: "exited", working: false, error: message });
			throw new Error(message);
		}
		// Closed while omp was starting: this host has no tab, so stop it instead of adopting it.
		if (this.#disposed) {
			await this.#stopHost(state.hostId);
			throw new Error("This chat was closed.");
		}
		// Launch flags (e.g. --from-claude) apply to the first start only; later starts resume the file.
		this.#extraArgs = [];
		this.#restoreNext = false;
		hostId = state.hostId;
		this.#onHostState(state);
		for (const later of pending) if (later.hostId === hostId) this.#onHostState(later);
	}

	#onHostState(host: HostState): void {
		if (this.#disposed) return;
		const previous = this.#view.host;
		if (previous?.hostId === host.hostId && host.generation < previous.generation) return;
		if (previous && (previous.hostId !== host.hostId || previous.generation !== host.generation
			|| (host.sessionFile && previous.sessionFile && previous.sessionFile !== host.sessionFile))) {
			this.#submissions.clear();
			this.#submissionEntries.clear();
			this.#sendingNow.clear();
			this.#awaiting = null;
			this.#room++;
		}
		if (host.tspEditorRestore) this.#receiveEditorRestore(host.tspEditorRestore);
		this.#reconcileTspQueue(host);
		const previousStatus = this.#view.host?.programStatus;
		this.#projectPath = host.cwd;
		if (host.sessionFile && this.#sessionFile && host.sessionFile !== this.#sessionFile) {
			this.#set({ inputHistory: [] });
		}
		if (host.sessionFile) this.#sessionFile = host.sessionFile;
		if (host.phase === "exited") {
			if (this.#view.working) this.#reportCompletion(this.#view.guest, 16);
			this.#receivePromptFailures(host);
			this.#submissions.clear();
			this.#submissionEntries.clear();
			this.#sendingNow.clear();
			// Nothing typed into the omp that stopped is coming back to acknowledge itself, and its editor is gone:
			// the next omp starts with an empty one.
			this.#room++;
			this.#awaiting = null;
			this.#strandedSince = null;
			this.#closeGuest();
			this.#set({ host, mode: "exited", working: false, strandedImages: false, sendingNow: [], error: host.error });
			this.#emit({ kind: "exited", code: host.exitCode });
			return;
		}
		if (host.link && host.link !== this.#guestLink) this.#openGuest(host.link);
		this.#receivePromptFailures(host);
		const mode: SessionMode =
			host.phase === "live" ? "live" : host.phase === "restarting" ? "reconnecting" : this.#guest ? "reconnecting" : "starting";
		if (host.phase === "live") this.#hosted = true;
		const nextSendingNow = this.#sendingNowList(host);
		this.#set({ host, mode, error: host.error, ...(sameQueuedMessages(this.#view.sendingNow, nextSendingNow) ? {} : { sendingNow: nextSendingNow }) });
		if (host.phase === "live" && !this.#view.working && !this.#tspQueueSettling && host.tspComposer?.queuedItems !== undefined) {
			this.#clearSettledSendingNow();
		}
		this.#syncAsyncWait();
		if (host.programStatus?.state === "blocked" && previousStatus?.state !== "blocked" && !this.#view.guest?.uiRequest) {
			this.#emit({ kind: "needsInput" });
		}
		const restartFrom = this.#strandedSince?.restartFrom;
		if (restartFrom != null && host.generation > restartFrom) {
			// omp restarted as `restart` asked: its editor starts empty. The queue continues once the new room has synced.
			this.#strandedSince = null;
			this.#set({ strandedImages: false });
			this.whenLive().then(
				() => this.#resumeQueue(),
				() => undefined,
			);
		}
		this.#resumeQueue();
	}

	#openGuest(link: string): void {
		if (this.#disposed) return;
		// The new room shows nothing until its snapshot arrives; keep the current entries on screen meanwhile.
		const carryover = liveEntries(this.#view);
		// The new room counts entries and turns afresh, so a wait begun in the old one can't be acknowledged.
		this.#room++;
		this.#awaiting = null;
		this.#submissions.clear();
		this.#submissionEntries.clear();
		this.#sendingNow.clear();
		this.#closeGuest();
		this.#completionRevision = 0;
		this.#guestLink = link;
		const guest = new GuestClient(link, APP_GUEST_NAME);
		guest.setForeground(this.#foreground);
		this.#guest = guest;
		this.#unsubscribeGuest = guest.subscribe(() => this.#onGuest(guest.getSnapshot()));
		const patch: Partial<SessionView> = {};
		if (carryover !== this.#view.carryover) patch.carryover = carryover;
		if (this.#view.sendingNow.length > 0) patch.sendingNow = [];
		if (Object.keys(patch).length > 0) this.#set(patch);
		guest.connect();
	}

	#closeGuest(): void {
		this.#unsubscribeGuest?.();
		this.#clearAsyncWaitCheck();
		this.#unsubscribeGuest = null;
		this.#guest?.close();
		this.#guest = null;
		this.#guestLink = null;
	}

	/** omp creates a new chat's file lazily with its first entry; look it up once entries exist. */
	async #resolveSessionFile(): Promise<void> {
		const sessionId = this.#view.host?.sessionId ?? this.#view.guest?.header?.id;
		if (!sessionId) return;
		this.#resolvingFile = true;
		try {
			const file = await window.vomp.invoke("sessions:find", sessionId);
			if (file && !this.#disposed) {
				this.#sessionFile = file;
				this.#set({});
			}
		} finally {
			this.#resolvingFile = false;
		}
	}

	/** Show the branch ending at `entryId` (after omp's /branch or /tree moved the leaf). Cleared by the next entry. */
	setDisplayLeaf(entryId: string | null): void {
		this.#set({ displayLeaf: entryId });
	}

	#onGuest(snapshot: GuestSnapshot): void {
		if (this.#disposed) return;
		const wasWorking = this.#view.working;
		const hadRequest = this.#view.guest?.uiRequest?.reqId;
		const working = snapshot.working || snapshot.awaitingAsyncWork === true;
		const evidence = snapshot.completion && snapshot.completion[0] !== this.#completionRevision ? snapshot.completion : null;
		if (evidence) this.#completionRevision = evidence[0];
		const appended = snapshot.entries.length > (this.#view.guest?.entries.length ?? 0);
		const patch: Partial<SessionView> = { guest: snapshot, working, ...(appended ? { displayLeaf: null } : {}) };
		// A turn seen starting on a synced mirror gets a start time; one already under way when the mirror joined or
		// reconnected keeps none.
		if (working && !wasWorking) {
			patch.workingSince = this.#view.guest?.phase === "live" ? Date.now() : null;
			this.#turnStarts++;
		}
		// The new room has synced, even to an empty chat after /new: stop showing the previous room's entries.
		if (this.#view.carryover && liveGuest({ ...this.#view, ...patch })) patch.carryover = null;
		this.#set(patch);
		if (!this.#sessionFile && !this.#resolvingFile && snapshot.entries.length !== this.#resolvedAtEntries) {
			this.#resolvedAtEntries = snapshot.entries.length;
			void this.#resolveSessionFile();
		}
		if (snapshot.uiRequest && snapshot.uiRequest.reqId !== hadRequest) this.#emit({ kind: "needsInput" });
		if (hadRequest !== undefined && !snapshot.uiRequest && !working) this.#resumeQueue();
		for (const submission of this.#submissions.values()) {
			if (!submission.rejected && this.#submissionDelivered(submission)) {
				this.#removeSendingNow(submission.item.id);
				if (submission.submitted) this.#ackSubmission(submission);
			}
		}
		this.#reconcileSendingNow();
		if (this.#awaiting && (this.#acknowledged(this.#awaiting) || this.#collabResumeRejected(this.#awaiting))) {
			this.#awaiting = null;
			// A shell or Python line finished without a turn: no turn end will move the queue on.
			if (!working) this.#resumeQueue();
		}
		if (wasWorking && !working) {
			this.#clearSettledSendingNow();
			if (this.#view.queue.length > 0) {
				this.#resumeQueue();
				if (evidence) this.#reportCompletion(snapshot, 12);
			} else {
				const event: Extract<SessionEvent, { kind: "finished" }> = { kind: "finished", notificationRequested: false };
				this.#emit(event);
				if (evidence) this.#reportCompletion(snapshot, 1 | (event.notificationRequested ? 2 : 0));
			}
		}
		else if (evidence?.[2]) this.#reportCompletion(snapshot, evidence[2] << 2);
		this.#syncAsyncWait();
	}

	#reportCompletion(snapshot: GuestSnapshot | null, result: number): void {
		void import("./completion-diagnostics").then(module => module.reportCompletion(this.tabId, snapshot, result)).catch(() => undefined);
	}

	#clearAsyncWaitCheck(): void {
		if (this.#asyncWaitCheck?.timer !== undefined) clearTimeout(this.#asyncWaitCheck.timer);
		this.#asyncWaitCheck = null;
	}

	/** Native samples settle async waits and confirm state-only idle when a terminal event was missed. */
	#syncAsyncWait(): void {
		const guest = this.#guest;
		const snapshot = this.#view.guest;
		const host = this.#view.host;
		const kind = snapshot?.awaitingAsyncWork ? "asyncWait" : snapshot?.idleCheckRevision !== undefined ? "idle" : null;
		if (!guest || snapshot?.phase !== "live" || !kind || host?.phase !== "live") {
			this.#clearAsyncWaitCheck();
			return;
		}
		const revision = (kind === "asyncWait" ? snapshot.asyncWaitRevision : snapshot.idleCheckRevision) ?? 0;
		const current = this.#asyncWaitCheck;
		if (current?.guest === guest && current.kind === kind && current.revision === revision && current.hostId === host.hostId && current.generation === host.generation) return;
		this.#clearAsyncWaitCheck();
		const check: AsyncWaitCheck = { guest, revision, kind, hostId: host.hostId, generation: host.generation };
		this.#asyncWaitCheck = check;
		void this.#pollAsyncWait(check);
	}

	async #pollAsyncWait(check: AsyncWaitCheck): Promise<void> {
		try {
			const pending = await window.vomp.invoke("native:asyncWork", check.hostId, check.generation);
			if (this.#asyncWaitCheck !== check) return;
			if (pending === false) {
				if (check.kind === "asyncWait") check.guest.settleAsyncWait(check.revision);
				else check.guest.settleIdle(check.revision);
				return;
			}
		} catch { /* Missing or interrupted SDK samples retain the wait until the next sample. */ }
		if (this.#asyncWaitCheck === check) check.timer = setTimeout(() => { void this.#pollAsyncWait(check); }, 250);
	}

	/** True once anything was sent or started sending to this chat's omp (see `markInput`). */
	get inputSent(): boolean {
		return this.#inputSent;
	}

	/**
	 * Record that input is about to go to omp. Every delivery path calls this before its first
	 * await; paths outside the controller (the terminal sheet) call it themselves.
	 */
	markInput(): void {
		if (this.#inputSent) return;
		this.#inputSent = true;
		this.#set({});
	}

	/**
	 * A message sent now must wait its turn in the queue: omp is not running yet or runs a turn, messages
	 * wait, something is being typed into omp, a message sent to omp has not been acknowledged, a slash
	 * command is being delivered or still runs (a hold), omp's own full-screen menu is open, or omp's editor
	 * may still hold a failed message's images (`strandedImages`).
	 */
	get busy(): boolean {
		return this.#view.mode !== "live" || this.#lineAhead;
	}

	/**
	 * `busy` without the start: something goes to omp before a message sent now, or omp must finish something first.
	 * A message sent while only omp's start is awaited goes out first once omp runs.
	 */
	get #lineAhead(): boolean {
		const view = this.#view;
		return (
			this.#continuing ||
			view.working ||
			view.queue.length > 0 ||
			view.strandedImages ||
			this.#writing > 0 ||
			this.#awaiting !== null ||
			this.#slashDeliveries > 0 ||
			this.#queueHolds > 0 ||
			(view.host?.tspComposer?.queued.length ?? 0) > 0 ||
			view.host?.tspComposer?.blockedBy === "panel" ||
			view.host?.tspComposer?.blockedBy === "ask"
		);
	}

	/**
	 * Tell this window's views that the user sent something that goes to omp without waiting behind anything, so the
	 * transcript goes to its end to show it (`SessionEvent` "sent"). `send`, `steer` and `sendNow` call it; a slash
	 * command typed at once calls it from `features/session-tools/typed.ts`. Queued messages that go out later don't.
	 * It records the intent to send: callers fire it before anything is typed, so a send that then fails has still
	 * moved the view.
	 */
	noteSent(): void {
		this.#emit({ kind: "sent" });
	}

	/** Remember a delivered input for composer recall; drafts and queued rows are excluded. */
	recordInput(text: string, timestamp = Date.now()): void {
		const trimmed = text.trim();
		if (!trimmed || this.#disposed) return;
		this.#set({ inputHistory: [...this.#view.inputHistory, { text: trimmed, timestamp }] });
	}

	/**
	 * Send a message and its images. It joins the end of the queue while omp is busy (see `busy`) and goes
	 * out in order through `#resumeQueue`; otherwise omp gets it at once. A message nothing waits ahead of
	 * (omp idle, or only starting) counts as sent now (`noteSent`).
	 */
	async send(text: string, images: readonly Attachment[] = []): Promise<void> {
		await this.#send(text, images, false);
	}

	/** A handoff relinquishes its draft only after the host or this controller's queue takes ownership. */
	async sendWithOwnership(text: string, images: readonly Attachment[] = []): Promise<SendOwnership> {
		return this.#send(text, images, true);
	}

	async #send(text: string, images: readonly Attachment[], explicitRetry: boolean): Promise<SendOwnership> {
		const typed = { text: text.trim(), images: [...images], ...(explicitRetry ? { explicitRetry: true as const } : {}) };
		if (!typed.text && typed.images.length === 0) return { kind: "empty" };
		// omp 19 answers `? question` as a side question, not a message: it takes the `/btw` route.
		const side = this.btwLine(typed.text, typed.images);
		const message = side ? { ...typed, text: side } : typed;
		this.#assertTspApproval(message.text);
		// Capture ask intent before any await or listener can change the pending request.
		const askTarget = side ? undefined : this.#askPromptTarget(message.text);
		const approval = !side && Boolean(this.#view.host) && (this.#view.host!.tspComposer?.blockedBy === "approval" || (this.#view.guest?.uiRequest && isApprovalRequest(this.#view.guest.uiRequest)));
		if ((askTarget || approval) && !this.#view.strandedImages) {
			this.markInput();
			this.noteSent();
			return this.#deliverDirect(message, askTarget);
		}
		this.markInput();
		if (!this.#lineAhead) this.noteSent();
		if (this.busy) {
			const item: QueuedMessage = { id: `q${nextQueueId++}`, ...message };
			this.#set({ queue: [...this.#view.queue, item] });
			try {
				await this.whenLive(message);
				this.#assertTspApproval(message.text);
			} catch (error) {
				// omp did not start: the caller gets the message back (the composer restores its draft), so it leaves the queue.
				if (!this.#disposed) this.#set({ queue: this.#view.queue.filter(entry => entry.id !== item.id) });
				if (error instanceof ResumeDeclinedError && error.transferredMessage === message) return { kind: "transferred" };
				throw error;
			}
			this.#resumeQueue();
			return { kind: "queued", id: item.id };
		}
		if (side) {
			await this.#deliverSlash({ id: `q${nextQueueId++}`, ...message }, 0, false, false);
			return { kind: "submitted" };
		}
		return this.#deliverDirect(message);
	}

	/**
	 * Deliver a message and its images right away, steering the turn omp is running ("Send now"). While
	 * omp's editor may still hold another message's images it queues instead, so it can't carry them.
	 */
	async steer(text: string, images: readonly Attachment[] = []): Promise<void> {
		if (this.#view.strandedImages) return this.send(text, images);
		const message = { text: text.trim(), images: [...images] };
		if (!message.text && message.images.length === 0) return;
		const known = this.btwLine(message.text, message.images);
		this.#assertTspApproval(known ?? message.text);
		const askTarget = known ? undefined : this.#askPromptTarget(message.text);
		const sendingId = !known && (this.#view.working || this.#view.mode !== "live") ? `q${nextQueueId++}` : undefined;
		if (sendingId) {
			this.#sendingNow.set(sendingId, { item: { id: sendingId, ...message }, room: this.#room });
			this.#syncSendingNow();
		}
		this.markInput();
		this.noteSent();
		try {
			await this.whenLive(message);
		} catch (error) {
			this.#removeSendingNow(sendingId);
			if (error instanceof ResumeDeclinedError && error.transferredMessage === message) return;
			throw error;
		}
		// A chat without a running omp learns its version only once omp starts, so decide again now.
		const side = this.btwLine(message.text, message.images);
		if (side) {
			this.#removeSendingNow(sendingId);
			await this.#deliverSlash({ id: `q${nextQueueId++}`, ...message, text: side }, 0, false, false);
			return;
		}
		try {
			const ownership = await this.#deliverDirect(sendingId ? { id: sendingId, ...message } : message, askTarget);
			if (ownership.kind !== "submitted") this.#removeSendingNow(sendingId);
		} catch (error) {
			this.#removeSendingNow(sendingId);
			throw error;
		}
	}

	get canContinue(): boolean {
		return !this.#continuing && this.#writing === 0 && this.#slashDeliveries === 0 && this.#queueHolds === 0
			&& !this.#awaiting && continueEligible(this.#view);
	}

	/** Interrupt and resume through omp's collab resume frame on 19.4.8+, or its editor shortcut on older hosts, without a collab prompt or recalled message. */
	async continueTurn(): Promise<void> {
		if (!this.canContinue) {
			throw new Error(i18n.t("chat:continue.unavailable"));
		}
		const host = this.#view.host!;
		const room = this.#room;
		const current = () => {
			if (this.#disposed || this.#room !== room || this.#view.host?.hostId !== host.hostId
				|| this.#view.host.generation !== host.generation || !continueEligible(this.#view)) {
				throw new Error(i18n.t("chat:continue.unavailable"));
			}
		};
		this.#continuing = true;
		this.markInput();
		try {
			const native = await window.vomp.invoke("native:snapshot", host.hostId);
			current();
			if (!supportsContinue(native, this.#view)) throw new Error(i18n.t("chat:continue.unavailable"));
			const ack = await this.#write(async (): Promise<Acknowledgement> => {
				current();
				const guest = this.#view.guest!;
				const useCollabResume = guest.state?.continueShortcuts !== undefined;
				const client = this.#guest;
				if (useCollabResume && !client) throw new Error(i18n.t("chat:continue.unavailable"));
				const snapshotAck = (source: GuestSnapshot, collab: boolean): Acknowledgement => {
					const previous = source.entries.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
					const continuationAfter = source.stream?.timestamp ?? (previous?.type === "message" ? previous.message.timestamp : undefined) ?? Date.now();
					return {
						room, turns: this.#turnStarts, entries: source.entries.length, run: null, steered: false, continuationAfter,
						...(collab ? { collabResumeNoticeId: source.notices.at(-1)?.id ?? 0 } : {}),
					};
				};
				const markSending = () => {
					this.tspNotices.endMainFeedback();
					this.noteSent();
				};
				if (useCollabResume) {
					let before: Acknowledgement | undefined;
					await client!.sendResume(() => {
						current();
						before = snapshotAck(this.#view.guest!, true);
						markSending();
					});
					return before ?? snapshotAck(this.#view.guest ?? guest, true);
				}
				const before = snapshotAck(guest, false);
				markSending();
				await this.#submit(".", "steer");
				return before;
			});
			// A running Continue must retain its wait across the interrupted turn's idle edge.
			if (ack.room === this.#room) this.#awaitAck(ack);
		} finally {
			this.#continuing = false;
			this.#resumeQueue();
		}
	}

	/**
	 * Deliver a queued message right away, steering the current turn. When it can't be delivered it goes
	 * back to its place in the queue and the promise rejects with the reason. Refused while omp's editor
	 * may still hold a failed message's images.
	 */
	async sendNow(id: string): Promise<void> {
		const index = this.#view.queue.findIndex(entry => entry.id === id);
		const queued = this.#view.queue[index];
		if (!queued) return;
		const item = this.#asShortcut(queued);
		this.#assertTspApproval(item.text);
		if (this.#view.strandedImages) throw new StrandedImagesError();
		const askTarget = this.#askPromptTarget(item.text);
		const queue = this.#view.queue.filter(entry => entry.id !== id);
		const slash = this.#isSlash(item);
		if (!slash) {
			this.#sendingNow.set(item.id, { item, room: this.#room });
			this.#set({ queue, sendingNow: this.#sendingNowList() });
		} else {
			this.#set({ queue });
		}
		this.noteSent();
		if (slash) {
			await this.#deliverSlash(item, index, false);
			return;
		}
		try {
			await this.#deliverMessage(item, askTarget, index);
		} catch (error) {
			this.#removeSendingNow(item.id);
			const failure = error instanceof DeliveryFailure ? error : new DeliveryFailure(error, false);
			this.#requeue({ ...item, error: failure.queueError || (item.explicitRetry ? failure.message || i18n.t("composer:send.failed") : undefined) }, index);
			throw failure.reason;
		}
	}

	editQueued(id: string, text: string): void {
		this.#set({ queue: this.#view.queue.map(entry => (entry.id === id ? { ...entry, text } : entry)) });
	}

	/**
	 * omp 19's `? question` shortcut as the `/btw` line the app routes, for the omp this chat runs (`HostState.ompVersion`,
	 * see `btwShortcut`). A message with images stays a message.
	 */
	btwLine(text: string, images: readonly unknown[] = []): string | null {
		return images.length > 0 ? null : btwShortcut(text, this.#view.host?.ompVersion);
	}

	/** A queued `? question` leaves as `/btw` too, decided by the omp running when it leaves the queue. */
	#asShortcut(item: QueuedMessage): QueuedMessage {
		const side = this.btwLine(item.text, item.images);
		return side ? { ...item, text: side } : item;
	}

	removeQueued(id: string): void {
		const removedFailure = this.#view.queue.find(entry => entry.id === id)?.error !== undefined;
		this.#set({ queue: this.#view.queue.filter(entry => entry.id !== id) });
		if (removedFailure) this.#resumeQueue();
	}

	/** Preserve a failed submitted message when a newer draft already occupies the composer. No retry starts here. */
	preserveFailedMessage(text: string, images: readonly Attachment[]): void {
		this.#requeue({ id: `q${nextQueueId++}`, text, images: [...images] }, 0);
	}

	moveQueued(id: string, toIndex: number): void {
		const queue = [...this.#view.queue];
		const from = queue.findIndex(entry => entry.id === id);
		if (from < 0) return;
		const [item] = queue.splice(from, 1);
		if (item) queue.splice(Math.max(0, Math.min(queue.length, toIndex)), 0, item);
		this.#set({ queue });
	}

	/**
	 * Type an omp slash command (e.g. `/restart`, `/compact focus on tests`) into the real TUI. While it is
	 * typed, sends queue and the queue stays put; the caller holds the queue for longer when the command
	 * keeps running (see `holdQueue`). A command does not move the queue on when it is done, because it may
	 * have started a turn the app can't foresee: that turn's end, the caller's hold, the next send or a hold's
	 * end does. Refused while omp's editor may still hold a failed message's images.
	 * `beforeSubmit` rechecks operation scope after earlier writes and live readiness, immediately before submission.
	 */
	async command(line: string, beforeSubmit?: () => void): Promise<void> {
		await this.#command(line, false, beforeSubmit);
	}

	/** `beforeSubmit` runs inside the serialized write, right before the line is typed. */
	async #command(line: string, overStrandedImages: boolean, beforeSubmit?: () => void): Promise<void> {
		this.markInput();
		await this.#write(async () => {
			if (this.#view.strandedImages && !overStrandedImages) throw new StrandedImagesError();
			this.#assertTspApproval(line);
			await this.whenLive();
			this.#assertTspApproval(line);
			if (!overStrandedImages && this.#view.guest?.uiRequest && !isApprovalRequest(this.#view.guest.uiRequest)) {
				throw new Error("Answer the question card before sending a command.");
			}
			this.tspNotices.endMainFeedback();
			beforeSubmit?.();
			await this.#submit(line, "steer");
		});
	}

	/** Press keys in omp's TUI (tmux-style tokens: "escape", "down down enter"). */
	async keys(keys: string): Promise<void> {
		if (!this.hostId) return;
		this.markInput();
		const host = this.#view.host;
		await window.vomp.invoke("host:keys", this.hostId, keys, host?.generation, host?.tspEpoch);
	}

	#receiveEditorRestore(capture: TspEditorRestore): void {
		// omp returned queued input to its editor (Escape, /compact, etc.), so clear pending Send-now entries.
		this.#sendingNow.clear();
		useComposerDrafts.getState().restoreEditor(this.tabId, capture.id, capture.text);
		if (!capture.cleared || this.#restoreAcks.has(capture.id)) return;
		this.#restoreAcks.add(capture.id);
		void window.vomp.invoke("host:ack-editor-restore", capture.hostId, capture.id)
			.catch(error => toast({ tone: "warn", message: "The restored message is saved. Retry editor recovery.", description: String(error) }))
			.finally(() => this.#restoreAcks.delete(capture.id));
	}

	async retryEditorRestore(): Promise<void> {
		const capture = this.#view.host?.tspEditorRestore;
		if (capture) await window.vomp.invoke("host:retry-editor-restore", capture.hostId, capture.id);
	}

	/** Stop the current turn without restoring queued messages into omp's editor. */
	abort(): void {
		this.#guest?.sendAbort();
	}

	/** Answer a pending omp question/approval (`value` = option label or text; undefined = skip). */
	answer(reqId: number, value: string | undefined): void {
		this.markInput();
		this.#guest?.sendUiResponse(reqId, value);
	}

	/** Steer/kill/revive a running subagent. */
	agentCommand(cmd: "chat" | "kill" | "revive", agentId: string, text?: string): void {
		if (!this.#guest) {
			toast({ tone: "err", message: this.#view.readOnly ? "This chat is open elsewhere." : "The chat connection is unavailable. Restart omp and try again." });
			return;
		}
		void this.#guest.sendAgentCmd(cmd, agentId, text).catch(error => toast({ tone: "err", message: error instanceof Error ? error.message : String(error) }));
	}

	guestClient(): GuestClient | null {
		return this.#guest;
	}

	/** Whether this chat is on screen. Off screen, updates that only change what it shows publish about once a second. */
	setForeground(foreground: boolean): void {
		this.#foreground = foreground;
		this.#guest?.setForeground(foreground);
	}

	/** Explicit crash recovery can resume pending tools and helpers before requesting a model reply. */
	async restore(): Promise<void> {
		if (this.#view.mode !== "exited" || !this.#view.host?.restoreAvailable || !this.#sessionFile) return;
		this.#restoreNext = true;
		try { await this.ensureLive(); }
		finally { this.#restoreNext = false; }
	}

	async restart(beforeRestart?: () => void): Promise<void> {
		const failed = this.#view.host;
		beforeRestart?.();
		const guestEnded = this.#view.guest?.phase === "ended";
		if (failed && failed.phase !== "exited") {
			if (this.#disposed) throw new Error("This chat was closed.");
			if (this.#view.readOnly) throw new Error("This chat is open elsewhere.");
			this.#restarting ??= (async () => {
				const prepared = !guestEnded && !failed.tspFailed && !this.#strandedSince?.requiresRelaunch && await window.vomp.invoke("host:prepare-restart", failed.hostId, failed.generation, failed.tspEpoch);
				if (this.#disposed || this.#view.host?.hostId !== failed.hostId || this.#view.host.generation !== failed.generation) throw new Error("The chat changed before omp could restart.");
				beforeRestart?.();
				if (prepared && this.#view.guest?.phase !== "ended") {
					await this.#restartCommand(beforeRestart);
					return;
				}
				// An unavailable editor, failed screen, or required recovery uses a saved-session relaunch.
				this.#starting ??= (async () => {
					beforeRestart?.();
					if (this.#strandedSince?.requiresRelaunch) await window.vomp.invoke("host:stop", failed.hostId, "editor-recovery");
					else await window.vomp.invoke("host:stop", failed.hostId);
					if (this.#disposed) throw new Error("This chat was closed.");
					this.#closeGuest();
					this.#strandedSince = null;
					this.#set({ host: null, mode: "exited", working: false, strandedImages: false });
					await this.#start();
				})().finally(() => { this.#starting = null; });
				await this.#starting;
			})().finally(() => { this.#restarting = null; });
			return this.#restarting;
		}
		if (this.#view.mode === "exited" || !this.#view.host) {
			await this.ensureLive();
			return;
		}
		await this.#restartCommand(beforeRestart);
	}

	async #restartCommand(beforeRestart?: () => void): Promise<void> {
		// The restart empties omp's editor, so it is the one thing typed while a message's images may be stranded
		// there. The hold ends only on a generation newer than the one omp had when /restart was typed (see
		// `#onHostState`); updates in that generation, and a restart that failed to type, keep it.
		const markRestart = () => {
			beforeRestart?.();
			if (this.#strandedSince) this.#strandedSince.restartFrom = this.#view.host?.generation ?? 0;
		};
		try {
			await this.#command("/restart", true, markRestart);
		} catch (error) {
			if (this.#strandedSince) this.#strandedSince.restartFrom = null;
			throw error;
		}
	}

	/**
	 * Stop omp cleanly (session is saved) and release everything. Terminal: a start still in flight
	 * stops its own host when it resolves (see #start), and nothing follows or connects afterwards.
	 */
	async dispose(): Promise<void> {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#emit({ kind: "disposed" });
		this.#tspQuestionSync.dispose();
		this.#submissions.clear();
		this.#submissionEntries.clear();
		this.#sendingNow.clear();
		this.tspNotices.dispose();
		this.#stopFollowing();
		this.#closeGuest();
		this.#unsubscribeHost?.();
		this.#unsubscribeHost = null;
		this.#listeners.clear();
		this.#eventListeners.clear();
		// A start waiting on the large-chat warning ends here instead of holding the close until the user answers.
		this.#resumeGate?.abort();
		await this.#starting?.catch(() => undefined);
		const host = this.#view.host;
		if (host && host.phase !== "exited") await this.#stopHost(host.hostId);
	}

	/**
	 * Stop a host this controller owns. A failure is logged, not thrown: the tab is gone either way,
	 * and main stops every host at quit (the renderer also stops unowned hosts after a reload).
	 */
	async #stopHost(hostId: string): Promise<void> {
		try {
			await window.vomp.invoke("host:stop", hostId);
		} catch (error) {
			console.error(`Could not stop omp host ${hostId}`, error);
		}
	}

	/** TSP commands must not consume an approval's pending decision. */
	#assertTspApproval(text: string): void {
		const view = this.#view;
		if (view.host && text.startsWith("/") && (view.host.tspComposer?.blockedBy === "approval" || view.guest?.pendingUiRequests?.some(isApprovalRequest) || (view.guest?.uiRequest && isApprovalRequest(view.guest.uiRequest)))) throw new Error("Answer the approval before sending a command.");
	}

	/** Retain one original queue row before retiring main's rejection diagnostic. Never edit the composer. */
	#receivePromptFailures(host: HostState): void {
		for (const failure of host.promptFailures ?? []) {
			const submission = this.#submissions.get(failure.id);
			if (!submission || submission.hostId !== host.hostId || submission.generation !== host.generation
				|| failure.generation !== host.generation || submission.ack.room !== this.#room) continue;
			if (!submission.rejected) {
				submission.rejected = true;
				this.#removeSendingNow(submission.item.id);
				if (!failure.cleared) this.#strandImages(true);
				if (this.#awaiting?.submissionId === submission.id) this.#awaiting = null;
				this.#requeue({ ...submission.item, error: failure.diagnostic }, submission.index);
				submission.retained = true;
			}
			this.#ackSubmission(submission);
		}
	}

	#ackSubmission(submission: PendingSubmission): void {
		if (submission.acking || (submission.rejected && !submission.retained)) return;
		submission.acking = true;
		void window.vomp.invoke("host:ack-submission", submission.hostId, submission.id).then(() => {
			if (this.#submissions.get(submission.id) === submission) this.#submissions.delete(submission.id);
		}, () => {
			// A replayed host state or later collab update can retry the receipt without duplicating its row.
			submission.acking = false;
		});
	}

	async #submit(text: string, mode: "steer" | "followUp", submissionId?: string): Promise<void> {
		const hostId = this.hostId;
		this.markInput();
		if (!hostId) throw new Error("omp is not running");
		this.#assertTspApproval(text);
		if (submissionId) await window.vomp.invoke("host:submit", hostId, text, mode, undefined, submissionId);
		else await window.vomp.invoke("host:submit", hostId, text, mode);
	}

	/**
	 * Run one write into omp's editor after the writes before it have finished, so two messages never
	 * interleave (one's images pasted into the other). Sends queue and the queue stays put meanwhile.
	 */
	async #write<T>(work: () => Promise<T>): Promise<T> {
		this.#writing++;
		const previous = this.#lastWrite;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#lastWrite = promise;
		try {
			await previous;
			return await work();
		} finally {
			this.#writing--;
			resolve();
		}
	}

	/** Ask-origin messages keep their collab route even if the question ends before the write. */
	#askPromptTarget(text: string): AskPromptTarget | undefined {
		const view = this.#view;
		const guest = view.guest;
		const request = guest?.uiRequest;
		if (text.startsWith("/") || localRun(text) !== null || !guest || !request || !isAskRequest(guest, request)) return undefined;
		const target = { guest: this.#guest!, room: this.#room, connection: guest.uiConnection, reqId: request.reqId };
		this.#assertAskPromptTarget(target);
		return target;
	}

	#assertAskPromptTarget(target: AskPromptTarget): void {
		const view = this.#view;
		const guest = view.guest;
		if (this.#disposed || view.readOnly || guest?.readOnly || !target.guest || target.guest !== this.#guest
			|| target.room !== this.#room || view.mode !== "live" || guest?.phase !== "live" || guest.uiConnection !== target.connection) {
			throw new Error("The chat changed before the message was sent. Send it again.");
		}
		if (guest.uiRequest && (guest.uiRequest.reqId !== target.reqId || !pendingAsk(view))) throw new Error("Answer the question card before sending a message.");
		const availability = view.host?.tspAvailability;
		if (view.host && availability?.available !== true && !(tspAllowsAskPrompt(availability, target.reqId) && pendingAsk(view))) {
			throw new Error(availability?.reason ?? "Waiting for omp to open its semantic screen.");
		}
	}

	/**
	 * Type one message into omp's editor and submit it. Images travel the way a terminal delivers a file
	 * drag: a bracketed paste of their escaped paths makes omp attach them, and omp holds the keys that
	 * follow until the images are loaded. Refused (before anything is typed) while omp's editor may still
	 * hold a failed message's images. Once the write is done, `#settle` decides what the queue waits for.
	 * Rejects with a `DeliveryFailure` that says whether the images were pasted before it failed.
	 */
	async #deliverMessage(item: { id?: string; text: string; images: readonly Attachment[]; explicitRetry?: true }, askTarget?: AskPromptTarget, index = 0): Promise<void> {
		this.markInput();
		let pasted = false;
		let ack: Acknowledgement;
		let submission: PendingSubmission | undefined;
		try {
			ack = await this.#write(async () => {
				if (this.#view.strandedImages) throw new StrandedImagesError();
				this.#assertTspApproval(item.text);
				const target = askTarget ?? this.#askPromptTarget(item.text);
				if (target) this.#assertAskPromptTarget(target);
				if (item.images.length === 0 && item.text.startsWith("/")) {
					// A slash handler must be registered before this chat can deliver commands.
					throw new Error(TSP_CLASSIC_ACTION_UNAVAILABLE);
				}
				const hostId = this.hostId;
				if (!hostId) throw new Error("omp is not running");
				const before: Acknowledgement = {
					room: this.#room,
					turns: this.#turnStarts,
					entries: this.#view.guest?.entries.length ?? 0,
					run: localRun(item.text),
					steered: this.#view.working,
				};
				const timestamp = Date.now();
				this.tspNotices.endMainFeedback();
				if (target) {
					const images = [];
					for (const image of item.images) {
						const file = await window.vomp.invoke("panes:readFile", image.path);
						const match = file.kind === "image" && /^data:(image\/(?:png|jpeg|gif|webp));base64,(.+)$/.exec(file.dataUrl);
						if (!match) throw new Error(`Could not attach ${image.name}. Choose a PNG, JPEG, GIF or WebP image up to 8 MB.`);
						images.push({ type: "image" as const, mimeType: match[1]!, data: match[2]! });
					}
					this.#assertAskPromptTarget(target);
					// Collab prompts have user attribution, so omp closes ask without aborting the turn.
					// Never paste into the ask selector, whose editor is only a type-to-search field.
					await target.guest.sendPrompt(item.text, images, () => this.#assertAskPromptTarget(target));
					this.recordInput(item.text, timestamp);
					return { ...before, run: null, steered: true, collabPrompt: item.text };
				}
				if (this.#view.guest?.uiRequest && !isApprovalRequest(this.#view.guest.uiRequest)) {
					throw new Error("Answer the question card before sending a message.");
				}
				if (!item.text.startsWith("/") && before.run === null) {
					const id = crypto.randomUUID();
					before.submissionId = id;
					submission = {
						id, hostId, generation: this.#view.host!.generation,
						item: { id: item.id ?? `q${nextQueueId++}`, text: item.text, images: [...item.images], ...(item.explicitRetry ? { explicitRetry: true } : {}) },
						index, ack: before, submitted: false, rejected: false, retained: false, acking: false,
					};
					this.#submissions.set(id, submission);
					if (item.id) {
						const tracked = this.#sendingNow.get(item.id);
						if (tracked) tracked.submissionId = id;
					}
				}
				if (item.images.length > 0) {
					await window.vomp.invoke("host:submit", hostId, item.text, "steer", imagePathsText(item.images.map(image => image.path)), submission?.id);
				} else {
					await this.#submit(item.text, "steer", submission?.id);
				}
				if (submission?.rejected) return before;
				if (submission) submission.submitted = true;
				if (before.room === this.#room) this.recordInput(item.text, timestamp);
				return before;
			});
		} catch (error) {
			// The state event may have retained this rejection before the submit request completed.
			if (submission?.rejected) return;
			if (submission) this.#submissions.delete(submission.id);
			this.#removeSendingNow(item.id);
			const message = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, "") : "";
			const restored = /^(?:omp screen:\s*)?Image submission was restored\.\s+([\s\S]+)$/.exec(message)?.[1];
			if (restored) throw new DeliveryFailure(error, false, restored);
			const requiresRelaunch = /^(?:omp screen:\s*)?Image submission needs recovery\./.test(message);
			if (requiresRelaunch) pasted = true;
			// The paste got through but the submit did not: the images may sit in omp's editor, and anything typed
			// next would carry them. Hold everything until omp restarts or stops (see `strandedImages`).
			if (pasted) this.#strandImages(requiresRelaunch);
			throw new DeliveryFailure(error, pasted);
		}
		if (submission?.rejected) {
			this.#removeSendingNow(item.id);
			return;
		}
		if (item.id) {
			const tracked = this.#sendingNow.get(item.id);
			if (tracked) {
				tracked.room = ack.room;
				tracked.ack = ack;
				if (ack.room !== this.#room || (!submission && this.#acknowledged(ack))) this.#removeSendingNow(item.id);
			}
		}
		if (submission && this.#submissions.get(submission.id) === submission && this.#submissionDelivered(submission)) {
			this.#removeSendingNow(submission.item.id);
			this.#ackSubmission(submission);
		}
		this.#settle(ack);
	}

	#strandImages(requiresRelaunch = false): void {
		if (requiresRelaunch && this.#strandedSince) this.#strandedSince.requiresRelaunch = true;
		if (this.#disposed || this.#view.strandedImages) return;
		this.#strandedSince = { restartFrom: null, requiresRelaunch };
		this.#set({ strandedImages: true });
	}

	/**
	 * Deliver a message from the composer at once. When it fails after its images were pasted, sending it
	 * again from the composer could attach them twice, so it waits first in the queue instead (going out
	 * with a fresh paste after omp restarts), and the promise resolves. Any other failure rejects with the
	 * reason, and the caller gets the message back.
	 */
	async #deliverDirect(message: { id?: string; text: string; images: readonly Attachment[]; explicitRetry?: true }, askTarget?: AskPromptTarget): Promise<SendOwnership> {
		if (message.images.length === 0 && message.text.startsWith("/")) {
			// UI-only commands have no collab user entry or turn acknowledgement.
			if (!slashDelivery) throw new Error(TSP_CLASSIC_ACTION_UNAVAILABLE);
			await this.#deliverSlash({ id: `q${nextQueueId++}`, ...message }, 0, false, false);
			return { kind: "submitted" };
		}
		try {
			await this.#deliverMessage(message, askTarget);
		} catch (error) {
			if (!(error instanceof DeliveryFailure)) throw error;
			if (!error.pasted && !error.queueError) throw error.reason;
			if (!error.queueError) console.error("Could not submit a message after pasting its images", error.reason);
			const queueError = error.queueError || (message.explicitRetry ? error.message || i18n.t("composer:send.failed") : undefined);
			const item = { id: `q${nextQueueId++}`, ...message, ...(queueError ? { error: queueError } : {}) };
			this.#requeue(item, 0);
			return { kind: "queued", id: item.id };
		}
		return { kind: "submitted" };
	}

	/**
	 * A write into omp finished: decide what the queue waits for. A write that began in an earlier room
	 * (omp stopped or moved meanwhile) waits for nothing: that room's counters can't acknowledge it, and
	 * the next send, turn end or hold end moves the queue. A message that steered the turn still running
	 * waits for that turn's end. Otherwise (omp idle, including when the turn ended while it was typed)
	 * it waits for omp to acknowledge it, or the queue moves on at once when omp already did.
	 */
	#settle(ack: Acknowledgement): void {
		if (ack.room !== this.#room) return;
		if (this.#view.working && !this.#acknowledged(ack)) return;
		this.#awaitAck(ack);
	}

	/**
	 * Nothing else drains until omp acknowledges the message (`#acknowledged`). There is no time limit, so a
	 * message omp never acknowledges keeps the queue waiting rather than sending the next one into it; Send
	 * now still delivers a queued message.
	 */
	#collabResumeRejected(ack: Acknowledgement): boolean {
		if (ack.room !== this.#room || ack.collabResumeNoticeId === undefined) return false;
		return this.#view.guest?.notices.some(notice => notice.id > ack.collabResumeNoticeId! && isResumeErrorNotice(notice)) ?? false;
	}

	#awaitAck(ack: Acknowledgement): void {
		if (!this.#acknowledged(ack) && !this.#collabResumeRejected(ack)) {
			this.#awaiting = ack;
			return;
		}
		if (!this.#view.working) this.#resumeQueue();
	}

	#recordSubmissionEntry(id: string): void {
		if (this.#submissionEntries.has(id)) return;
		while (this.#submissionEntries.size >= 500) {
			const oldest = this.#submissionEntries.values().next().value;
			if (oldest === undefined) break;
			this.#submissionEntries.delete(oldest);
		}
		this.#submissionEntries.add(id);
	}

	/** Match delivery ownership independently of the activity that releases the queue's wait. */
	#submissionDelivered(submission: PendingSubmission): boolean {
		const ack = submission.ack;
		if (ack.room !== this.#room) return false;
		if (submission.deliveryEntry === undefined) {
			const entries = this.#view.guest?.entries ?? [];
			const trimmedExpected = submission.item.text.trim();
			for (let index = ack.entries; index < entries.length; index++) {
				const entry = entries[index]!;
				if (this.#submissionEntries.has(entry.id) || entry.type !== "message"
					|| entry.message.role !== "user" || entry.message.synthetic) continue;
				const images = typeof entry.message.content === "string" ? 0
					: entry.message.content.filter(block => block.type === "image").length;
				const rawText = contentText(entry.message.content);
				const trimmedText = rawText.trim();
				if (images !== submission.item.images.length
					|| (!expandedPromptTextMatches(rawText, submission.item.text, images)
						&& !expandedPromptTextMatches(trimmedText, trimmedExpected, images))) continue;
				this.#recordSubmissionEntry(entry.id);
				submission.deliveryEntry = entry.id;
				break;
			}
		}
		return submission.deliveryEntry !== undefined && (ack.steered || this.#turnStarts > ack.turns);
	}

	/**
	 * omp acknowledged the message: a turn started after it was typed, or for a shell or Python line omp
	 * appended that line's result. A message that steered a running turn also counts once omp records it
	 * as a user message, since the turn may take it in and end without starting another; a message sent to
	 * an idle omp waits for its own turn.
	 */
	#acknowledged(ack: Acknowledgement): boolean {
		if (ack.room !== this.#room) return false;
		if (this.#turnStarts > ack.turns) return true;
		const added = this.#view.guest?.entries.slice(ack.entries) ?? [];
		if (ack.continuationAfter !== undefined) {
			const after = ack.continuationAfter;
			return (!!this.#view.guest?.stream && this.#view.guest.stream.timestamp > after)
				|| added.some(entry => entry.type === "message" && entry.message.role === "assistant" && entry.message.timestamp > after);
		}
		const run = ack.run;
		if (run) return added.some(entry => isRunResult(entry, run));
		if (ack.collabPrompt !== undefined) return added.some(entry => {
			if (entry.type !== "custom_message" || entry.customType !== "collab-prompt") return false;
			const content = typeof entry.content === "string" ? entry.content : entry.content.filter(part => part.type === "text").map(part => part.text).join("\n");
			return content === ack.collabPrompt && typeof entry.details === "object" && entry.details !== null
				&& "from" in entry.details && entry.details.from === APP_GUEST_NAME;
		});
		return ack.steered && added.some(entry => entry.type === "message" && entry.message.role === "user" && !entry.message.synthetic);
	}

	/** Put `item` back at `index` (clamped) after a failed delivery. */
	#requeue(item: QueuedMessage, index: number): void {
		if (this.#disposed) return;
		if (this.#view.queue.some(entry => entry.id === item.id)) return;
		const queue = [...this.#view.queue];
		queue.splice(Math.min(index, queue.length), 0, item);
		this.#set({ queue });
	}

	/** A queued slash command goes through `slashDelivery`; with images it is a message like any other. */
	#isSlash(item: QueuedMessage): boolean {
		return slashDelivery !== null && item.images.length === 0 && item.text.startsWith("/");
	}

	#drainOne(): void {
		const [first, ...rest] = this.#view.queue;
		if (!first) return;
		this.#set({ queue: rest });
		const next = this.#asShortcut(first);
		if (this.#isSlash(next)) {
			// Not typed: it goes back first in line. A hold (omp's screen), the next send or a turn end brings it back.
			this.#deliverSlash(next, 0, true).catch(() => undefined);
			return;
		}
		this.#deliverMessage(next).catch((error: unknown) => {
			const failure = error instanceof DeliveryFailure ? error : new DeliveryFailure(error, false);
			if (isTspInputError(failure.reason)) {
				toast({ tone: "warn", message: failure.message });
			} else console.error("Could not deliver a queued message", failure.reason);
			// Transferred input keeps explicit recovery after a failed delivery. Other queued input retains
			// the existing retry rule after a send, turn end or hold end.
			const queueError = failure.queueError || (next.explicitRetry ? failure.message || i18n.t("composer:send.failed") : undefined);
			this.#requeue({ ...next, ...(queueError ? { error: queueError } : {}) }, 0);
		});
	}

	/**
	 * Hand a queued slash line to `slashDelivery`. When it was not typed, the line goes back to `index` in
	 * the queue and the promise rejects. A command that starts no turn never brings a working→idle edge, so
	 * the queue continues when the delivery is done.
	 */
	async #deliverSlash(item: QueuedMessage, index: number, report: boolean, requeue = true): Promise<void> {
		if (!slashDelivery) return;
		this.#slashDeliveries++;
		try {
			await slashDelivery(this, item.text, { report });
		} catch (error) {
			this.#slashDeliveries--;
			if (requeue) this.#requeue(item.explicitRetry ? { ...item, error: (error instanceof Error ? error.message : String(error)) || i18n.t("composer:send.failed") } : item, index);
			throw error;
		}
		this.#slashDeliveries--;
		this.#resumeQueue();
	}

	/**
	 * Keep the queue from draining until `until` settles, because omp shows a screen of its own (a typed
	 * command opened it, or a queued one found it open) and anything typed now would land in it. The
	 * queue continues once the last hold ends and the chat is idle.
	 */
	holdQueue(until: Promise<unknown>): void {
		this.#queueHolds++;
		void until
			.catch(() => undefined)
			.then(() => {
				this.#queueHolds--;
				this.#resumeQueue();
			});
	}

	/**
	 * The one place the queue moves on its own: after a turn ends, a send, a message's write, a slash
	 * delivery, a hold, the acknowledgement of a shell or Python line, or omp's restart clearing stranded
	 * images. Nothing drains while omp works, something is being typed into omp, a message sent to omp has
	 * not been acknowledged, a slash delivery is in flight, a hold stands or omp's editor may hold a failed
	 * message's images, so no item is sent twice and items go one at a time; with omp's full-screen menu
	 * open it holds until the menu closes instead.
	 */
	#resumeQueue(): void {
		const view = this.#view;
		if (this.#disposed || view.queue.length === 0 || view.queue[0]?.error || view.mode !== "live" || view.working || view.strandedImages || view.guest?.uiRequest) return;
		if (this.#continuing || this.#writing > 0 || this.#awaiting !== null || this.#slashDeliveries > 0 || this.#queueHolds > 0) return;
		// A document watch can release before the separate HostState projection arrives.
		// Missing availability leaves readiness to that watch and main's guarded writer.
		if (view.host?.tspComposer?.queued.length || view.host?.tspComposer?.blockedBy || view.host?.tspAvailability?.available === false) return;
		this.#drainOne();
	}

	#reconcileTspQueue(host: HostState): void {
		if (host.tspComposer?.queuedItems === undefined) {
			this.#tspQueueOwnerKnown = false;
			return;
		}
		this.#tspQueueSettling = !this.#tspQueueOwnerKnown;
		this.#tspQueueOwnerKnown = true;
		const steer = host.tspComposer.queuedItems.filter(item => item.kind === "steer");
		const used = new Set<number>();
		for (const [id, entry] of this.#sendingNow) {
			const matchIndex = steer.findIndex((queued, index) => !used.has(index) && tspQueuedMatches(queued.text, entry.item));
			if (matchIndex >= 0) {
				used.add(matchIndex);
				entry.seenInTspQueue = true;
			} else if (entry.seenInTspQueue && !this.#tspQueueSettling) {
				this.#sendingNow.delete(id);
			}
		}
	}

	#sendingNowList(host: HostState | null = this.#view.host): readonly QueuedMessage[] {
		if (host?.tspComposer?.queuedItems !== undefined) {
			const steer = host.tspComposer.queuedItems.filter(item => item.kind === "steer");
			const remaining = new Map(this.#sendingNow);
			const list: QueuedMessage[] = [];
			for (const [index, queued] of steer.entries()) {
				let matched: [string, SendingNowEntry] | undefined;
				for (const pair of remaining) {
					if (tspQueuedMatches(queued.text, pair[1].item)) { matched = pair; break; }
				}
				if (matched) {
					remaining.delete(matched[0]);
					list.push(matched[1].item);
				} else {
					list.push({ id: `tsp-steer:${index}:${queued.text}`, text: queued.text, images: [] });
				}
			}
			for (const entry of remaining.values()) {
				if (!entry.seenInTspQueue || this.#tspQueueSettling) list.push(entry.item);
			}
			return list;
		}
		return [...this.#sendingNow.values()].map(entry => entry.item);
	}

	#syncSendingNow(): void {
		if (this.#disposed) return;
		const next = this.#sendingNowList();
		if (!sameQueuedMessages(this.#view.sendingNow, next)) this.#set({ sendingNow: next });
	}

	#removeSendingNow(id: string | undefined): void {
		if (id && this.#sendingNow.delete(id)) this.#syncSendingNow();
	}

	#reconcileSendingNow(): void {
		let changed = false;
		for (const [id, entry] of this.#sendingNow) {
			if (entry.room !== this.#room) {
				this.#sendingNow.delete(id);
				changed = true;
			} else if (entry.submissionId && !this.#submissions.has(entry.submissionId)) {
				this.#sendingNow.delete(id);
				changed = true;
			} else if (!entry.submissionId && entry.ack && this.#acknowledged(entry.ack)) {
				this.#sendingNow.delete(id);
				changed = true;
			}
		}
		if (changed) this.#syncSendingNow();
	}

	/** Drop submitted Send-now entries once omp is idle and no longer holds them in its steering queue. */
	#clearSettledSendingNow(): void {
		if (this.#sendingNow.size === 0) return;
		const steer = this.#view.host?.tspComposer?.queuedItems?.filter(item => item.kind === "steer") ?? [];
		const used = new Set<number>();
		let changed = false;
		for (const [id, entry] of this.#sendingNow) {
			if (entry.ack === undefined) continue;
			const matchIndex = steer.findIndex((queued, index) => !used.has(index) && tspQueuedMatches(queued.text, entry.item));
			if (matchIndex >= 0) {
				used.add(matchIndex);
				continue;
			}
			this.#sendingNow.delete(id);
			changed = true;
		}
		if (changed) this.#syncSendingNow();
	}

	#set(patch: Partial<SessionView>): void {
		this.#view = { ...this.#view, ...patch, ...(patch.working === false ? { workingSince: null } : {}) };
		for (const listener of this.#listeners) listener();
	}

	#emit(event: SessionEvent): void {
		for (const listener of this.#eventListeners) listener(event);
	}
}
