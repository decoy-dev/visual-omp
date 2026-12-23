import { stripIpcError } from "@shared/errors";
import type { HostState } from "@shared/ipc";
import { expandedPromptTextMatches } from "@shared/prompt-input";
import { isTspInputError, TSP_CLASSIC_ACTION_UNAVAILABLE, tspAllowsAskPrompt } from "@shared/tsp-host";
import type { Attachment } from "../chat/composer/drafts";
import { imagePathsText } from "../chat/composer/send";
import { isAskRequest } from "../chat/transcript/askSeries";
import { contentText } from "../chat/transcript/notices";
import { APP_GUEST_NAME, type GuestClient, type GuestSnapshot } from "../collab/lib/client";
import { i18n } from "../i18n";
import { toast } from "../ui/toast";
import { createQueuedMessage, type SessionQueueManager } from "./sessionQueue";
import {
	type Acknowledgement,
	type AskPromptTarget,
	DeliveryFailure,
	isApprovalRequest,
	isResumeErrorNotice,
	isRunResult,
	localRun,
	type PendingSubmission,
	type QueuedMessage,
	type SendOwnership,
	type SessionMode,
	StrandedImagesError,
} from "./sessionTypes";

export interface DeliveryViewState {
	readonly mode: SessionMode;
	readonly host: HostState | null;
	readonly guest: GuestSnapshot | null;
	readonly working: boolean;
	readonly readOnly: boolean;
	readonly strandedImages: boolean;
}

export interface SessionDeliveryHost {
	isDisposed(): boolean;
	getHostId(): string | null;
	getGuest(): GuestClient | null;
	getView(): DeliveryViewState;
	setStrandedImages(strandedImages: boolean): void;
	pendingAsk(view: DeliveryViewState): boolean;
	markInput(): void;
	noteSent(): void;
	recordInput(text: string, timestamp: number): void;
	whenLive(): Promise<void>;
	endMainFeedback(): void;
	getQueue(): SessionQueueManager<Acknowledgement>;
	onQueueResume(): void;
}

export class SessionDeliveryManager {
	readonly #host: SessionDeliveryHost;
	/**
	 * Counts omp rooms (a new collab room, or omp stopping): a write that finishes in a later room than it
	 * started in can't be acknowledged by the room's counters, so it waits for nothing.
	 */
	room = 0;
	/** Turns seen starting (working edges), so an acknowledgement that arrived mid-write is not missed. */
	turnStarts = 0;
	/** A message went to an idle omp and omp has not acknowledged it yet; nothing else drains meanwhile. */
	awaiting: Acknowledgement | null = null;
	/** Exact submitted input retained until collab accepts it or main reports an explicit rejection. */
	#submissions = new Map<string, PendingSubmission>();
	/** Keep consumed entry ids after their watches retire, so repeated text needs a new transcript entry. */
	#submissionEntries = new Set<string>();
	/** Highest consumed aside question count per normalized prompt text when steeringTarget is aside. */
	#consumedAsideCounts = new Map<string, number>();
	/**
	 * While `strandedImages` holds: `restartFrom` is the host generation when `restart` began typing /restart
	 * (null until then, or after that attempt failed). Only a later generation clears the hold, because omp
	 * also opens new rooms without restarting (a new session), and those keep the editor.
	 */
	#strandedSince: { restartFrom: number | null; requiresRelaunch: boolean } | null = null;

	constructor(host: SessionDeliveryHost) {
		this.#host = host;
	}

	hasSubmission(id: string): boolean {
		return this.#submissions.has(id);
	}

	bumpRoom(): void {
		this.#submissions.clear();
		this.#submissionEntries.clear();
		this.#consumedAsideCounts.clear();
		this.awaiting = null;
		this.room++;
	}

	bumpTurnStarts(): void {
		this.turnStarts++;
	}

	exitHost(host: HostState): void {
		this.receivePromptFailures(host);
		this.#submissions.clear();
		this.#submissionEntries.clear();
		this.#consumedAsideCounts.clear();
		// Nothing typed into the omp that stopped is coming back to acknowledge itself, and its editor is gone.
		this.room++;
		this.awaiting = null;
		this.#strandedSince = null;
	}

	clearStranded(): void {
		this.#strandedSince = null;
	}

	get restartFromGeneration(): number | null {
		return this.#strandedSince?.restartFrom ?? null;
	}

	get requiresRelaunch(): boolean {
		return this.#strandedSince?.requiresRelaunch ?? false;
	}

	markRestartAttempt(generation: number): void {
		if (this.#strandedSince) this.#strandedSince.restartFrom = generation;
	}

	clearRestartAttempt(): void {
		if (this.#strandedSince) this.#strandedSince.restartFrom = null;
	}

	dispose(): void {
		this.#submissions.clear();
		this.#submissionEntries.clear();
		this.#consumedAsideCounts.clear();
	}

	/** TSP commands must not consume an approval's pending decision. */
	assertTspApproval(text: string): void {
		const view = this.#host.getView();
		if (
			view.host
			&& text.startsWith("/")
			&& (view.host.tspComposer?.blockedBy === "approval"
				|| view.guest?.pendingUiRequests?.some(isApprovalRequest)
				|| (view.guest?.uiRequest && isApprovalRequest(view.guest.uiRequest)))
		) {
			throw new Error("Answer the approval before sending a command.");
		}
	}

	/** Retain one original queue row before retiring main's rejection diagnostic. Never edit the composer. */
	receivePromptFailures(host: HostState): void {
		const queue = this.#host.getQueue();
		for (const failure of host.promptFailures ?? []) {
			const submission = this.#submissions.get(failure.id);
			if (!submission || submission.hostId !== host.hostId || submission.generation !== host.generation
				|| failure.generation !== host.generation || submission.ack.room !== this.room) continue;
			if (!submission.rejected) {
				submission.rejected = true;
				queue.removeSendingNow(submission.item.id);
				if (!failure.cleared) this.strandImages(true);
				if (this.awaiting?.submissionId === submission.id) this.awaiting = null;
				queue.requeue({ ...submission.item, error: failure.diagnostic }, submission.index);
				submission.retained = true;
			}
			this.ackSubmission(submission);
		}
	}

	ackSubmission(submission: PendingSubmission): void {
		if (submission.acking || (submission.rejected && !submission.retained)) return;
		submission.acking = true;
		void window.vomp.invoke("host:ack-submission", submission.hostId, submission.id).then(() => {
			if (this.#submissions.get(submission.id) === submission) this.#submissions.delete(submission.id);
		}, () => {
			// A replayed host state or later collab update can retry the receipt without duplicating its row.
			submission.acking = false;
		});
	}

	checkGuestUpdates(working: boolean): void {
		const queue = this.#host.getQueue();
		for (const submission of this.#submissions.values()) {
			if (!submission.rejected && this.submissionDelivered(submission)) {
				queue.removeSendingNow(submission.item.id);
				if (submission.submitted) this.ackSubmission(submission);
			}
		}
		queue.reconcileSendingNow();
		if (this.awaiting && (this.acknowledged(this.awaiting) || this.collabResumeRejected(this.awaiting))) {
			this.awaiting = null;
			// A shell or Python line finished without a turn: no turn end will move the queue on.
			if (!working) this.#host.onQueueResume();
		}
	}

	async submit(text: string, mode: "steer" | "followUp", submissionId?: string): Promise<void> {
		const hostId = this.#host.getHostId();
		this.#host.markInput();
		if (!hostId) throw new Error("omp is not running");
		this.assertTspApproval(text);
		if (submissionId) await window.vomp.invoke("host:submit", hostId, text, mode, undefined, submissionId);
		else await window.vomp.invoke("host:submit", hostId, text, mode);
	}

	/** Ask-origin messages keep their collab route even if the question ends before the write. */
	askPromptTarget(text: string): AskPromptTarget | undefined {
		const view = this.#host.getView();
		const guest = view.guest;
		const request = guest?.uiRequest;
		if (text.startsWith("/") || localRun(text) !== null || !guest || !request || !isAskRequest(guest, request)) return undefined;
		const target = { guest: this.#host.getGuest()!, room: this.room, connection: guest.uiConnection, reqId: request.reqId };
		this.assertAskPromptTarget(target);
		return target;
	}

	assertAskPromptTarget(target: AskPromptTarget): void {
		const view = this.#host.getView();
		const guest = view.guest;
		if (this.#host.isDisposed() || view.readOnly || guest?.readOnly || !target.guest || target.guest !== this.#host.getGuest()
			|| target.room !== this.room || view.mode !== "live" || guest?.phase !== "live" || guest.uiConnection !== target.connection) {
			throw new Error("The chat changed before the message was sent. Send it again.");
		}
		if (guest.uiRequest && (guest.uiRequest.reqId !== target.reqId || !this.#host.pendingAsk(view))) throw new Error("Answer the question card before sending a message.");
		const availability = view.host?.tspAvailability;
		if (view.host && availability?.available !== true && !(tspAllowsAskPrompt(availability, target.reqId) && this.#host.pendingAsk(view))) {
			throw new Error(availability?.reason ?? "Waiting for omp to open its semantic screen.");
		}
	}

	async command(line: string, overStrandedImages: boolean, beforeSubmit?: () => void): Promise<void> {
		this.#host.markInput();
		await this.#host.getQueue().serializeWrite(async () => {
			const view = this.#host.getView();
			if (view.strandedImages && !overStrandedImages) throw new StrandedImagesError();
			this.assertTspApproval(line);
			await this.#host.whenLive();
			this.assertTspApproval(line);
			const latest = this.#host.getView();
			if (!overStrandedImages && latest.guest?.uiRequest && !isApprovalRequest(latest.guest.uiRequest)) {
				throw new Error("Answer the question card before sending a command.");
			}
			this.#host.endMainFeedback();
			beforeSubmit?.();
			await this.submit(line, "steer");
		});
	}

	async continueTurn(assertCurrent: () => void): Promise<void> {
		const queue = this.#host.getQueue();
		const room = this.room;
		const ack = await queue.serializeWrite(async (): Promise<Acknowledgement> => {
			assertCurrent();
			const guest = this.#host.getView().guest!;
			const useCollabResume = guest.state?.continueShortcuts !== undefined;
			const client = this.#host.getGuest();
			if (useCollabResume && !client) throw new Error(i18n.t("chat:continue.unavailable"));
			const snapshotAck = (source: GuestSnapshot, collab: boolean): Acknowledgement => {
				const previous = source.entries.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
				const continuationAfter = source.stream?.timestamp ?? (previous?.type === "message" ? previous.message.timestamp : undefined) ?? Date.now();
				return {
					room, turns: this.turnStarts, entries: source.entries.length, run: null, steered: false, continuationAfter,
					...(collab ? { collabResumeNoticeId: source.notices.at(-1)?.id ?? 0 } : {}),
				};
			};
			const markSending = () => {
				this.#host.endMainFeedback();
				this.#host.noteSent();
			};
			if (useCollabResume) {
				let before: Acknowledgement | undefined;
				await client!.sendResume(() => {
					assertCurrent();
					before = snapshotAck(this.#host.getView().guest!, true);
					markSending();
				});
				return before ?? snapshotAck(this.#host.getView().guest ?? guest, true);
			}
			const before = snapshotAck(guest, false);
			markSending();
			await this.submit(".", "steer");
			return before;
		});
		// A running Continue must retain its wait across the interrupted turn's idle edge.
		if (ack.room === this.room) this.awaitAck(ack);
	}

	/** Type one message into omp's editor and submit it; rejects with `DeliveryFailure` when the write fails. */
	async deliverMessage(
		item: { id?: string; text: string; images: readonly Attachment[]; explicitRetry?: true },
		askTarget?: AskPromptTarget,
		index = 0,
	): Promise<void> {
		this.#host.markInput();
		const queue = this.#host.getQueue();
		let pasted = false;
		let ack: Acknowledgement;
		let submission: PendingSubmission | undefined;
		try {
			ack = await queue.serializeWrite(async () => {
				const view = this.#host.getView();
				if (view.strandedImages) throw new StrandedImagesError();
				this.assertTspApproval(item.text);
				const target = askTarget ?? this.askPromptTarget(item.text);
				if (target) this.assertAskPromptTarget(target);
				if (item.images.length === 0 && item.text.startsWith("/")) {
					throw new Error(TSP_CLASSIC_ACTION_UNAVAILABLE);
				}
				const hostId = this.#host.getHostId();
				if (!hostId) throw new Error("omp is not running");
				const asides = view.working ? (view.host?.tspComposer?.asideItems ?? []) : [];
				const trimmedItem = item.text.trim();
				const asideMatchBefore = view.working ? this.#matchingAsideCount(asides, trimmedItem, item.images.length) : 0;
				const before: Acknowledgement = {
					room: this.room,
					turns: this.turnStarts,
					entries: view.guest?.entries.length ?? 0,
					run: localRun(item.text),
					steered: view.working,
					...(view.working ? { asideTotalBefore: asides.length, asideMatchBefore } : {}),
				};
				const timestamp = Date.now();
				this.#host.endMainFeedback();
				if (target) {
					const images = [];
					for (const image of item.images) {
						const file = await window.vomp.invoke("panes:readFile", image.path);
						const match = file.kind === "image" && /^data:(image\/(?:png|jpeg|gif|webp));base64,(.+)$/.exec(file.dataUrl);
						if (!match) throw new Error(`Could not attach ${image.name}. Choose a PNG, JPEG, GIF or WebP image up to 8 MB.`);
						images.push({ type: "image" as const, mimeType: match[1]!, data: match[2]! });
					}
					this.assertAskPromptTarget(target);
					await target.guest.sendPrompt(item.text, images, () => this.assertAskPromptTarget(target));
					this.#host.recordInput(item.text, timestamp);
					return { ...before, run: null, steered: true, collabPrompt: item.text };
				}
				if (view.guest?.uiRequest && !isApprovalRequest(view.guest.uiRequest)) {
					throw new Error("Answer the question card before sending a message.");
				}
				if (!item.text.startsWith("/") && before.run === null) {
					const id = crypto.randomUUID();
					before.submissionId = id;
					submission = {
						id, hostId, generation: view.host!.generation,
						item: item.id
							? { id: item.id, text: item.text, images: [...item.images], ...(item.explicitRetry ? { explicitRetry: true } : {}) }
							: createQueuedMessage(item.text, item.images, item.explicitRetry ? { explicitRetry: true } : undefined),
						index, ack: before, submitted: false, rejected: false, retained: false, acking: false,
					};
					this.#submissions.set(id, submission);
					if (item.id) {
						const tracked = queue.getSendingNow(item.id);
						if (tracked) tracked.submissionId = id;
					}
				}
				if (item.images.length > 0) {
					await window.vomp.invoke("host:submit", hostId, item.text, "steer", imagePathsText(item.images.map(image => image.path)), submission?.id);
				} else {
					await this.submit(item.text, "steer", submission?.id);
				}
				if (submission?.rejected) return before;
				if (submission) submission.submitted = true;
				if (before.room === this.room && view.working && !before.run && !item.text.startsWith("/")) {
					const postView = this.#host.getView();
					const liveMatchCount = postView.working
						? this.#matchingAsideCount(postView.host?.tspComposer?.asideItems ?? [], trimmedItem, item.images.length)
						: 0;
					const recorded = this.#consumedAsideCounts.get(trimmedItem);
					if (recorded !== undefined && recorded > liveMatchCount) {
						if (liveMatchCount === 0) this.#consumedAsideCounts.delete(trimmedItem);
						else this.#consumedAsideCounts.set(trimmedItem, liveMatchCount);
					}
				}
				if (before.room === this.room) this.#host.recordInput(item.text, timestamp);
				return before;
			});
		} catch (error) {
			if (submission?.rejected) return;
			if (submission) this.#submissions.delete(submission.id);
			queue.removeSendingNow(item.id);
			const message = error instanceof Error ? stripIpcError(error) : "";
			const restored = /^(?:omp screen:\s*)?Image submission was restored\.\s+([\s\S]+)$/.exec(message)?.[1];
			if (restored) throw new DeliveryFailure(error, false, restored);
			const requiresRelaunch = /^(?:omp screen:\s*)?Image submission needs recovery\./.test(message);
			if (requiresRelaunch) pasted = true;
			if (pasted) this.strandImages(requiresRelaunch);
			throw new DeliveryFailure(error, pasted);
		}
		if (submission?.rejected) {
			queue.removeSendingNow(item.id);
			return;
		}
		if (item.id) {
			const tracked = queue.getSendingNow(item.id);
			if (tracked) {
				tracked.room = ack.room;
				tracked.ack = ack;
				if (ack.room !== this.room || (!submission && this.acknowledged(ack))) queue.removeSendingNow(item.id);
			}
		}
		if (submission && this.#submissions.get(submission.id) === submission && this.submissionDelivered(submission)) {
			queue.removeSendingNow(submission.item.id);
			this.ackSubmission(submission);
		}
		this.settle(ack);
	}

	strandImages(requiresRelaunch = false): void {
		if (requiresRelaunch && this.#strandedSince) this.#strandedSince.requiresRelaunch = true;
		if (this.#host.isDisposed() || this.#host.getView().strandedImages) return;
		this.#strandedSince = { restartFrom: null, requiresRelaunch };
		this.#host.setStrandedImages(true);
	}

	/** Deliver a message from the composer at once; queues on image-paste failures. */
	async deliverDirect(message: { id?: string; text: string; images: readonly Attachment[]; explicitRetry?: true }, askTarget?: AskPromptTarget): Promise<SendOwnership> {
		const queue = this.#host.getQueue();
		if (message.images.length === 0 && message.text.startsWith("/")) {
			if (!queue.hasSlashDelivery()) throw new Error(TSP_CLASSIC_ACTION_UNAVAILABLE);
			await queue.deliverSlash(createQueuedMessage(message.text, message.images, message.explicitRetry ? { explicitRetry: true } : undefined), 0, false, false);
			return { kind: "submitted" };
		}
		try {
			await this.deliverMessage(message, askTarget);
		} catch (error) {
			if (!(error instanceof DeliveryFailure)) throw error;
			if (!error.pasted && !error.queueError) throw error.reason;
			if (!error.queueError) console.error("Could not submit a message after pasting its images", error.reason);
			const queueError = error.queueError || (message.explicitRetry ? error.message || i18n.t("composer:send.failed") : undefined);
			const item = createQueuedMessage(message.text, message.images, {
				...(message.explicitRetry ? { explicitRetry: true } : {}),
				...(queueError ? { error: queueError } : {}),
			});
			queue.requeue(item, 0);
			return { kind: "queued", id: item.id };
		}
		return { kind: "submitted" };
	}

	sendNowFailureError(item: QueuedMessage, error: unknown): string | undefined {
		const failure = error instanceof DeliveryFailure ? error : new DeliveryFailure(error, false);
		return failure.queueError || (item.explicitRetry ? failure.message || i18n.t("composer:send.failed") : undefined);
	}

	drainFailureError(item: QueuedMessage, error: unknown): string | undefined {
		const failure = error instanceof DeliveryFailure ? error : new DeliveryFailure(error, false);
		if (isTspInputError(failure.reason)) {
			toast({ tone: "warn", message: failure.message });
		} else console.error("Could not deliver a queued message", failure.reason);
		return failure.queueError || (item.explicitRetry ? failure.message || i18n.t("composer:send.failed") : undefined);
	}

	settle(ack: Acknowledgement): void {
		if (ack.room !== this.room) return;
		if (this.#host.getView().working && !this.acknowledged(ack)) return;
		this.awaitAck(ack);
	}

	collabResumeRejected(ack: Acknowledgement): boolean {
		if (ack.room !== this.room || ack.collabResumeNoticeId === undefined) return false;
		return this.#host.getView().guest?.notices.some(notice => notice.id > ack.collabResumeNoticeId! && isResumeErrorNotice(notice)) ?? false;
	}

	awaitAck(ack: Acknowledgement): void {
		if (!this.acknowledged(ack) && !this.collabResumeRejected(ack)) {
			this.awaiting = ack;
			return;
		}
		if (!this.#host.getView().working) this.#host.onQueueResume();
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

	#recordAsideCount(key: string, count: number): void {
		if (this.#consumedAsideCounts.has(key)) this.#consumedAsideCounts.delete(key);
		while (this.#consumedAsideCounts.size >= 500) {
			const oldest = this.#consumedAsideCounts.keys().next().value;
			if (oldest === undefined) break;
			this.#consumedAsideCounts.delete(oldest);
		}
		this.#consumedAsideCounts.set(key, count);
	}

	#normalizeAsideQuestion(text: string): string {
		const collapsed = text.replace(/\s+/g, " ").trim();
		const parts = collapsed.split("`");
		return parts.length % 2 === 1 ? parts.join("") : collapsed;
	}

	#matchingAsideCount(asideItems: readonly { question: string }[], trimmedPrompt: string, images: number): number {
		if (trimmedPrompt === "" && images === 0) return 0;
		const normalizedPrompt = this.#normalizeAsideQuestion(trimmedPrompt);
		return asideItems.filter(aside => {
			const q = aside.question.trim();
			return q === trimmedPrompt
				|| (normalizedPrompt !== "" && this.#normalizeAsideQuestion(q) === normalizedPrompt)
				|| expandedPromptTextMatches(q, trimmedPrompt, images);
		}).length;
	}

	/** Match delivery ownership independently of the activity that releases the queue's wait. */
	submissionDelivered(submission: PendingSubmission): boolean {
		const ack = submission.ack;
		if (ack.room !== this.room) return false;
		if (submission.deliveryEntry === undefined) {
			const entries = this.#host.getView().guest?.entries ?? [];
			const trimmedExpected = submission.item.text.trim();
			const expectedImages = submission.item.images.length;
			for (let index = ack.entries; index < entries.length; index++) {
				const entry = entries[index]!;
				if (this.#submissionEntries.has(entry.id) || entry.type !== "message"
					|| entry.message.role !== "user" || entry.message.synthetic) continue;
				const images = typeof entry.message.content === "string" ? 0
					: entry.message.content.filter(block => block.type === "image").length;
				const rawText = contentText(entry.message.content);
				const trimmedText = rawText.trim();
				if (images !== expectedImages
					|| (!expandedPromptTextMatches(rawText, submission.item.text, images)
						&& !expandedPromptTextMatches(trimmedText, trimmedExpected, images))) continue;
				this.#recordSubmissionEntry(entry.id);
				submission.deliveryEntry = entry.id;
				break;
			}
			if (submission.deliveryEntry === undefined && ack.steered && (trimmedExpected !== "" || expectedImages > 0)) {
				const asides = this.#host.getView().host?.tspComposer?.asideItems ?? [];
				const matches = this.#matchingAsideCount(asides, trimmedExpected, expectedImages);
				const needed = Math.max(ack.asideMatchBefore ?? 0, Math.min(this.#consumedAsideCounts.get(trimmedExpected) ?? 0, matches)) + 1;
				if (matches >= needed) {
					this.#recordAsideCount(trimmedExpected, needed);
					submission.deliveryEntry = `aside:${JSON.stringify([trimmedExpected, expectedImages])}:${needed}`;
				}
			}
		}
		return submission.deliveryEntry !== undefined && (ack.steered || this.turnStarts > ack.turns);
	}

	acknowledged(ack: Acknowledgement): boolean {
		if (ack.room !== this.room) return false;
		if (this.turnStarts > ack.turns) return true;
		const guest = this.#host.getView().guest;
		const added = guest?.entries.slice(ack.entries) ?? [];
		if (ack.continuationAfter !== undefined) {
			const after = ack.continuationAfter;
			return (!!guest?.stream && guest.stream.timestamp > after)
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
		if (!ack.steered) return false;
		if (added.some(entry => entry.type === "message" && entry.message.role === "user" && !entry.message.synthetic)) return true;
		return (this.#host.getView().host?.tspComposer?.asideItems?.length ?? 0) > (ack.asideTotalBefore ?? 0);
	}
}
