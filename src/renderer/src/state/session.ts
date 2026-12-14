/**
 * SessionController: everything one chat tab knows and can do.
 *
 * A chat starts as a read-only view of its saved file (if any). The first time the user interacts,
 * it launches a hidden omp (resuming that file) through main's SessionHost, then mirrors omp's
 * live collab stream through the vendored GuestClient. Messages sent while omp is busy (see `busy`)
 * go to an app-side queue the user can edit, images included; they go out one at a time, each after
 * omp acknowledged the one before, or immediately (steering the current turn) with "Send now".
 */
import type { HostState } from "@shared/ipc";
import type { Attachment } from "../chat/composer/drafts";
import { btwShortcut } from "../chat/composer/send";
import type { GuestClient } from "../collab/lib/client";
import { i18n } from "../i18n";
import { ResumeDeclinedError, type ResumeMessage } from "../registry/guards";
import { continueEligible, supportsContinue } from "./continue";
import {
	type Acknowledgement,
	DeliveryFailure,
	isApprovalRequest,
	pendingAsk,
	questionPresentation,
	type QueuedMessage,
	type SendOwnership,
	type SessionEvent,
	type SessionMode,
	type SessionView,
	StrandedImagesError,
} from "./sessionTypes";
import { SessionDeliveryManager } from "./sessionDelivery";
import { SessionFollowManager } from "./sessionFollow";
import { SessionHostLifecycle } from "./sessionHost";
import { createQueuedMessage, createQueueItemId, SessionQueueManager } from "./sessionQueue";
import { liveEntries, liveGuest } from "./sessionSelectors";
import { TspNoticeStore } from "./tsp/notice-store";
import { TspQuestionSync } from "./tsp-questions";

export {
	isApprovalRequest,
	liveEntries,
	liveGuest,
	pendingAsk,
	questionPresentation,
	type QueuedMessage,
	type SendOwnership,
	type SessionEvent,
	type SessionMode,
	type SessionView,
};

/**
 * Delivers a queued slash command when the queue drains or the user sends it now
 * (`features/session-tools/typed.ts` registers it).
 */
type SlashDelivery = (session: SessionController, line: string, options: { report: boolean }) => Promise<void>;
let slashDelivery: SlashDelivery | null = null;

export function setSlashDelivery(deliver: SlashDelivery): void {
	slashDelivery = deliver;
}

export interface HibernationEligibilityContext {
	isForeground: boolean;
	hasUnsentDraft: boolean;
	hasAttachments: boolean;
	hasUnseen: boolean;
	hasBtwOpen: boolean;
}

export class SessionController {
	readonly tabId: string;
	readonly tspNotices: TspNoticeStore;
	#projectPath: string;
	#sessionFile: string | null;
	#view: SessionView;
	#continuing = false;
	#listeners = new Set<() => void>();
	#eventListeners = new Set<(event: SessionEvent) => void>();
	/**
	 * Something was sent (or is on its way) to omp: a message, command, key press or answer. Set
	 * synchronously before any delivery await, so the chat is never moved to another folder mid-send.
	 */
	#inputSent = false;
	/** Last timestamp when the user interacted with or viewed this tab or omp updated it. */
	#lastActiveAt = Date.now();
	#wasForeground = false;
	/** Terminal: after dispose() nothing starts, follows, connects or updates again. */
	#disposed = false;
	#tspQuestionSync: TspQuestionSync;
	readonly #follow: SessionFollowManager;
	readonly #queue: SessionQueueManager<Acknowledgement>;
	readonly #delivery: SessionDeliveryManager;
	readonly #hostLifecycle: SessionHostLifecycle;

	constructor(options: { tabId: string; projectPath: string; sessionFile: string | null; extraArgs?: string[] }) {
		this.tabId = options.tabId;
		this.#projectPath = options.projectPath;
		this.#sessionFile = options.sessionFile;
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
		this.#follow = new SessionFollowManager({
			tabId: this.tabId,
			getProjectPath: () => this.#projectPath,
			getSessionFile: () => this.#sessionFile,
			setSessionFile: file => { this.#sessionFile = file; },
			isDisposed: () => this.#disposed,
			hasHost: () => Boolean(this.#view.host),
			isHosted: () => this.#hostLifecycle.isHosted(),
			getState: () => this.#view,
			setPatch: patch => this.#set(patch),
			notifySessionFile: () => this.#set({}),
			ensureLive: () => this.ensureLive(),
		});
		this.#queue = new SessionQueueManager<Acknowledgement>({
			isDisposed: () => this.#disposed,
			getRoom: () => this.#delivery.room,
			getState: () => ({
				mode: this.#view.mode,
				working: this.#view.working,
				strandedImages: this.#view.strandedImages,
				continuing: this.#continuing,
				hasUiRequest: Boolean(this.#view.guest?.uiRequest),
				host: this.#view.host,
				queue: this.#view.queue,
				sendingNow: this.#view.sendingNow,
				isAwaitingAck: this.#delivery.awaiting !== null,
			}),
			setQueue: queue => this.#set({ queue }),
			setSendingNow: sendingNow => this.#set({ sendingNow }),
			hasSubmission: id => this.#delivery.hasSubmission(id),
			isAcknowledged: ack => this.#delivery.acknowledged(ack),
			asShortcut: item => this.#asShortcut(item),
			hasSlashDelivery: () => slashDelivery !== null,
			runSlashDelivery: async (line, report) => {
				if (slashDelivery) await slashDelivery(this, line, { report });
			},
			deliverMessage: item => this.#delivery.deliverMessage(item),
			onDrainFailure: (item, error) => this.#delivery.drainFailureError(item, error),
		});
		this.#delivery = new SessionDeliveryManager({
			isDisposed: () => this.#disposed,
			getHostId: () => this.hostId,
			getGuest: () => this.#hostLifecycle.guestClient(),
			getView: () => this.#view,
			setStrandedImages: strandedImages => this.#set({ strandedImages }),
			pendingAsk: view => pendingAsk({ ...this.#view, ...view }),
			markInput: () => this.markInput(),
			noteSent: () => this.noteSent(),
			recordInput: (text, timestamp) => this.recordInput(text, timestamp),
			whenLive: () => this.whenLive(),
			endMainFeedback: () => this.tspNotices.endMainFeedback(),
			getQueue: () => this.#queue,
			onQueueResume: () => this.#queue.resume(),
		});
		this.#hostLifecycle = new SessionHostLifecycle(
			{
				tabId: this.tabId,
				getProjectPath: () => this.#projectPath,
				setProjectPath: path => { this.#projectPath = path; },
				getSessionFile: () => this.#sessionFile,
				setSessionFile: file => { this.#sessionFile = file; },
				isDisposed: () => this.#disposed,
				getView: () => this.#view,
				setPatch: patch => this.#set(patch),
				emit: event => this.#emit(event),
				subscribeView: listener => this.subscribe(listener),
				markInput: () => this.markInput(),
				waitChecksForStart: message => this.#follow.waitChecksForStart(message),
				maybeResolveSessionFile: (sessionId, entryCount) => this.#follow.maybeResolveSessionFile(sessionId, entryCount),
				onRoomReset: () => {
					this.#delivery.bumpRoom();
					this.#queue.clearSendingNow();
				},
				onHostExit: host => {
					this.#delivery.exitHost(host);
					this.#queue.clearSendingNow();
				},
				onReceivePromptFailures: host => this.#delivery.receivePromptFailures(host),
				reconcileTspQueue: host => this.#queue.reconcileTspQueue(host),
				sendingNowList: host => this.#queue.sendingNowList(host),
				clearSendingNow: () => this.#queue.clearSendingNow(),
				clearSettledSendingNow: () => this.#queue.clearSettledSendingNow(),
				tspQueueSettling: () => this.#queue.tspQueueSettling,
				getRestartFromGeneration: () => this.#delivery.restartFromGeneration,
				getRequiresRelaunch: () => this.#delivery.requiresRelaunch,
				clearStranded: () => this.#delivery.clearStranded(),
				markRestartAttempt: generation => this.#delivery.markRestartAttempt(generation),
				clearRestartAttempt: () => this.#delivery.clearRestartAttempt(),
				runCommand: (line, overStrandedImages, beforeSubmit) => this.#delivery.command(line, overStrandedImages, beforeSubmit),
				resumeQueue: () => this.#queue.resume(),
				bumpTurnStarts: () => this.#delivery.bumpTurnStarts(),
				checkGuestUpdates: working => this.#delivery.checkGuestUpdates(working),
			},
			options.extraArgs ?? [],
		);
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

	checkOwnership(): Promise<void> {
		return this.#follow.checkOwnership();
	}

	/** Hide the Windows ownership notice for this chat. */
	dismissOwnerNotice(): void {
		this.#follow.dismissOwnerNotice();
	}

	async continueHere(): Promise<boolean> {
		return this.#follow.continueHere();
	}

	/** Retry the reader without relaxing read-only ownership or starting an omp host. */
	retryFollowing(): Promise<void> {
		return this.#follow.retryFollowing();
	}

	onEvent(listener: (event: SessionEvent) => void): () => void {
		this.#eventListeners.add(listener);
		return () => this.#eventListeners.delete(listener);
	}

	/** Load the saved transcript for instant display. */
	loadHistory(): Promise<void> {
		return this.#follow.loadHistory();
	}

	/** Launch (or resume) the hidden omp for this chat. Idempotent. */
	ensureLive(message?: ResumeMessage): Promise<void> {
		return this.#hostLifecycle.ensureLive(message);
	}

	/** Start omp if needed and resolve once it runs and its live mirror is joined; rejects if omp exits first. */
	whenLive(message?: ResumeMessage): Promise<void> {
		return this.#hostLifecycle.whenLive(message);
	}

	/** Adopt an omp that is already running for this chat (renderer reload, window reopened). */
	attach(host: HostState): void {
		this.#hostLifecycle.attach(host);
	}

	/** Show the branch ending at `entryId` (after omp's /branch or /tree moved the leaf). Cleared by the next entry. */
	setDisplayLeaf(entryId: string | null): void {
		this.#set({ displayLeaf: entryId });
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
		this.#lastActiveAt = Date.now();
		if (this.#inputSent) return;
		this.#inputSent = true;
		this.#set({});
	}

	/** Timestamp of the most recent user interaction, foreground view, or session update. */
	get lastActiveAt(): number {
		return this.#lastActiveAt;
	}

	/** A message sent now must wait its turn in the queue. */
	get busy(): boolean {
		return this.#view.mode !== "live" || this.#hostLifecycle.isHibernating() || this.#lineAhead;
	}

	get #lineAhead(): boolean {
		const view = this.#view;
		return (
			this.#continuing ||
			view.working ||
			view.queue.length > 0 ||
			view.strandedImages ||
			this.#queue.writing > 0 ||
			this.#delivery.awaiting !== null ||
			this.#queue.slashDeliveries > 0 ||
			this.#queue.queueHolds > 0 ||
			(view.host?.tspComposer?.queued.length ?? 0) > 0 ||
			view.host?.tspComposer?.blockedBy === "panel" ||
			view.host?.tspComposer?.blockedBy === "ask"
		);
	}

	noteSent(): void {
		this.#lastActiveAt = Date.now();
		this.#emit({ kind: "sent" });
	}

	/** Remember a delivered input for composer recall; drafts and queued rows are excluded. */
	recordInput(text: string, timestamp = Date.now()): void {
		const trimmed = text.trim();
		if (!trimmed || this.#disposed) return;
		this.#set({ inputHistory: [...this.#view.inputHistory, { text: trimmed, timestamp }] });
	}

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
		this.#delivery.assertTspApproval(message.text);
		const askTarget = side ? undefined : this.#delivery.askPromptTarget(message.text);
		const approval = !side && Boolean(this.#view.host) && (this.#view.host!.tspComposer?.blockedBy === "approval" || (this.#view.guest?.uiRequest && isApprovalRequest(this.#view.guest.uiRequest)));
		if (!this.#hostLifecycle.isHibernating() && (askTarget || approval) && !this.#view.strandedImages) {
			this.markInput();
			this.noteSent();
			return this.#delivery.deliverDirect(message, askTarget);
		}
		this.markInput();
		if (!this.#lineAhead) this.noteSent();
		if (this.busy) {
			const item = createQueuedMessage(message.text, message.images, message.explicitRetry ? { explicitRetry: true } : undefined);
			this.#queue.append(item);
			try {
				await this.whenLive(message);
				this.#delivery.assertTspApproval(message.text);
			} catch (error) {
				if (!this.#disposed) this.#queue.remove(item.id);
				if (error instanceof ResumeDeclinedError && error.transferredMessage === message) return { kind: "transferred" };
				throw error;
			}
			this.#queue.resume();
			return { kind: "queued", id: item.id };
		}
		if (side) {
			await this.#queue.deliverSlash(createQueuedMessage(message.text, message.images, message.explicitRetry ? { explicitRetry: true } : undefined), 0, false, false);
			return { kind: "submitted" };
		}
		return this.#delivery.deliverDirect(message);
	}

	/** Deliver a message and its images right away, steering the turn omp is running ("Send now"). */
	async steer(text: string, images: readonly Attachment[] = []): Promise<void> {
		if (this.#view.strandedImages) return this.send(text, images);
		const message = { text: text.trim(), images: [...images] };
		if (!message.text && message.images.length === 0) return;
		const known = this.btwLine(message.text, message.images);
		this.#delivery.assertTspApproval(known ?? message.text);
		const askTarget = known ? undefined : this.#delivery.askPromptTarget(message.text);
		const sendingId = !known && (this.#view.working || this.#view.mode !== "live" || this.#hostLifecycle.isHibernating()) ? createQueueItemId() : undefined;
		if (sendingId) {
			this.#queue.setSendingNow(sendingId, { item: { id: sendingId, ...message }, room: this.#delivery.room });
			this.#queue.syncSendingNow();
		}
		this.markInput();
		this.noteSent();
		try {
			await this.whenLive(message);
		} catch (error) {
			this.#queue.removeSendingNow(sendingId);
			if (error instanceof ResumeDeclinedError && error.transferredMessage === message) return;
			throw error;
		}
		const side = this.btwLine(message.text, message.images);
		if (side) {
			this.#queue.removeSendingNow(sendingId);
			await this.#queue.deliverSlash(createQueuedMessage(side, message.images), 0, false, false);
			return;
		}
		try {
			const ownership = await this.#delivery.deliverDirect(sendingId ? { id: sendingId, ...message } : message, askTarget);
			if (ownership.kind !== "submitted") this.#queue.removeSendingNow(sendingId);
		} catch (error) {
			this.#queue.removeSendingNow(sendingId);
			throw error;
		}
	}

	get canContinue(): boolean {
		return !this.#continuing && this.#queue.writing === 0 && this.#queue.slashDeliveries === 0 && this.#queue.queueHolds === 0
			&& !this.#delivery.awaiting && continueEligible(this.#view);
	}

	/** Interrupt and resume through omp's collab resume frame on 19.4.8+, or its editor shortcut on older hosts. */
	async continueTurn(): Promise<void> {
		if (!this.canContinue) {
			throw new Error(i18n.t("chat:continue.unavailable"));
		}
		const host = this.#view.host!;
		const room = this.#delivery.room;
		const current = () => {
			if (this.#disposed || this.#delivery.room !== room || this.#view.host?.hostId !== host.hostId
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
			await this.#delivery.continueTurn(current);
		} finally {
			this.#continuing = false;
			this.#queue.resume();
		}
	}

	/** Deliver a queued message right away, steering the current turn. */
	async sendNow(id: string): Promise<void> {
		const index = this.#view.queue.findIndex(entry => entry.id === id);
		const queued = this.#view.queue[index];
		if (!queued) return;
		const item = this.#asShortcut(queued);
		this.#delivery.assertTspApproval(item.text);
		if (this.#view.strandedImages) throw new StrandedImagesError();
		const askTarget = this.#delivery.askPromptTarget(item.text);
		const queue = this.#view.queue.filter(entry => entry.id !== id);
		const slash = this.#queue.isSlash(item);
		if (!slash) {
			this.#queue.setSendingNow(item.id, { item, room: this.#delivery.room });
			this.#set({ queue, sendingNow: this.#queue.sendingNowList() });
		} else {
			this.#set({ queue });
		}
		this.noteSent();
		if (slash) {
			await this.#queue.deliverSlash(item, index, false);
			return;
		}
		try {
			await this.#delivery.deliverMessage(item, askTarget, index);
		} catch (error) {
			this.#queue.removeSendingNow(item.id);
			const err = this.#delivery.sendNowFailureError(item, error);
			this.#queue.requeue({ ...item, error: err }, index);
			throw error instanceof DeliveryFailure ? error.reason : error;
		}
	}

	editQueued(id: string, text: string): void {
		this.#queue.edit(id, text);
	}

	/** omp 19's `? question` shortcut as the `/btw` line the app routes (`HostState.ompVersion`). */
	btwLine(text: string, images: readonly unknown[] = []): string | null {
		return images.length > 0 ? null : btwShortcut(text, this.#view.host?.ompVersion);
	}

	#asShortcut(item: QueuedMessage): QueuedMessage {
		const side = this.btwLine(item.text, item.images);
		return side ? { ...item, text: side } : item;
	}

	removeQueued(id: string): void {
		this.#queue.remove(id);
	}

	/** Preserve a failed submitted message when a newer draft already occupies the composer. */
	preserveFailedMessage(text: string, images: readonly Attachment[]): void {
		this.#queue.requeue(createQueuedMessage(text, images), 0);
	}

	moveQueued(id: string, toIndex: number): void {
		this.#queue.move(id, toIndex);
	}

	async command(line: string, beforeSubmit?: () => void): Promise<void> {
		await this.#delivery.command(line, false, beforeSubmit);
	}

	/** Press keys in omp's TUI (tmux-style tokens: "escape", "down down enter"). */
	async keys(keys: string): Promise<void> {
		if (!this.hostId) return;
		this.markInput();
		const host = this.#view.host;
		await window.vomp.invoke("host:keys", this.hostId, keys, host?.generation, host?.tspEpoch);
	}

	async retryEditorRestore(): Promise<void> {
		await this.#hostLifecycle.retryEditorRestore();
	}

	abort(): void {
		this.#hostLifecycle.abort();
	}

	answer(reqId: number, value: string | undefined): void {
		this.#hostLifecycle.answer(reqId, value);
	}

	/** Steer/kill/revive a running subagent. */
	agentCommand(cmd: "chat" | "kill" | "revive", agentId: string, text?: string): void {
		this.#hostLifecycle.agentCommand(cmd, agentId, text);
	}

	guestClient(): GuestClient | null {
		return this.#hostLifecycle.guestClient();
	}

	/** Whether this chat is on screen. Off screen, updates that only change what it shows publish about once a second. */
	setForeground(foreground: boolean): void {
		if (foreground || this.#wasForeground) this.#lastActiveAt = Date.now();
		this.#wasForeground = foreground;
		this.#hostLifecycle.setForeground(foreground);
	}

	/** Whether this live chat can safely stop its background omp process and return to saved history mode. */
	canHibernate(ctx: HibernationEligibilityContext): boolean {
		if (this.#disposed) return false;
		if (ctx.isForeground || ctx.hasUnsentDraft || ctx.hasAttachments || ctx.hasUnseen || ctx.hasBtwOpen) return false;
		if (!this.#sessionFile || this.#continuing || this.#hostLifecycle.isTransitioning()) return false;
		const view = this.#view;
		if (view.mode !== "live" || view.host?.phase !== "live" || view.readOnly) return false;
		if (view.working || view.guest?.working || view.guest?.awaitingAsyncWork === true) return false;
		if ((view.guest?.activeTools?.size ?? 0) > 0) return false;
		if (view.guest?.uiRequest || (view.guest?.pendingUiRequests?.length ?? 0) > 0 || pendingAsk(view)) return false;
		if (view.host.tspComposer?.blockedBy === "approval" || view.host.tspEditorRestore != null) return false;
		if (view.queue.length > 0 || view.sendingNow.length > 0 || this.#lineAhead) return false;
		if ((view.host.scheduledPromptsTotal ?? 0) > 0 || (view.host.scheduledPrompts?.length ?? 0) > 0) return false;
		return true;
	}

	/** Stop an idle live omp process and revert the tab to saved history mode so it can resume cleanly later. */
	async hibernate(ctx: HibernationEligibilityContext): Promise<boolean> {
		if (!this.canHibernate(ctx)) return false;
		const stopped = await this.#hostLifecycle.hibernate();
		if (!stopped || this.#disposed) return stopped;
		if (this.#sessionFile && this.#view.mode === "history") {
			await this.#follow.loadHistory().catch(() => undefined);
		}
		return true;
	}

	/** Explicit crash recovery can resume pending tools and helpers before requesting a model reply. */
	restore(): Promise<void> {
		return this.#hostLifecycle.restore();
	}

	restart(beforeRestart?: () => void): Promise<void> {
		return this.#hostLifecycle.restart(beforeRestart);
	}

	async dispose(): Promise<void> {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#emit({ kind: "disposed" });
		this.#tspQuestionSync.dispose();
		this.#delivery.dispose();
		this.#queue.clearSendingNow();
		this.tspNotices.dispose();
		this.#follow.dispose();
		this.#hostLifecycle.closeHandles();
		this.#listeners.clear();
		this.#eventListeners.clear();
		await this.#hostLifecycle.stopAfterDispose();
	}

	/** Keep the queue from draining until `until` settles. */
	holdQueue(until: Promise<unknown>): void {
		this.#queue.holdQueue(until);
	}

	#set(patch: Partial<SessionView>): void {
		if (patch.mode !== "history" && (patch.working !== undefined || patch.guest !== undefined || patch.host !== undefined)) {
			this.#lastActiveAt = Date.now();
		}
		this.#view = { ...this.#view, ...patch, ...(patch.working === false ? { workingSince: null } : {}) };
		for (const listener of this.#listeners) listener();
	}

	#emit(event: SessionEvent): void {
		for (const listener of this.#eventListeners) listener(event);
	}
}
