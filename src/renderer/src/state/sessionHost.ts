import { stripIpcError } from "@shared/errors";
import type { HostState } from "@shared/ipc";
import type { TspEditorRestore } from "@shared/tsp-host";
import { useComposerDrafts } from "../chat/composer/drafts";
import { APP_GUEST_NAME, GuestClient, type GuestSnapshot } from "../collab/lib/client";
import type { ResumeMessage } from "../registry/guards";
import { toast } from "../ui/toast";
import { sameQueuedMessages } from "./sessionQueue";
import { liveEntries, liveGuest } from "./sessionSelectors";
import type { QueuedMessage, SessionEvent, SessionMode, SessionView } from "./sessionTypes";

interface AsyncWaitCheck {
	guest: GuestClient;
	revision: number;
	kind: "asyncWait" | "idle";
	hostId: string;
	generation: number;
	timer?: number;
}

export interface SessionHostCallbacks {
	readonly tabId: string;
	getProjectPath(): string;
	setProjectPath(path: string): void;
	getSessionFile(): string | null;
	setSessionFile(file: string): void;
	isDisposed(): boolean;
	getView(): SessionView;
	setPatch(patch: Partial<SessionView>): void;
	emit(event: SessionEvent): void;
	subscribeView(listener: () => void): () => void;
	markInput(): void;
	waitChecksForStart(message?: ResumeMessage): Promise<void>;
	maybeResolveSessionFile(sessionId: string | undefined, entryCount: number): Promise<void>;
	onRoomReset(): void;
	onHostExit(host: HostState): void;
	onReceivePromptFailures(host: HostState): void;
	reconcileTspQueue(host: HostState): void;
	sendingNowList(host: HostState): readonly QueuedMessage[];
	clearSendingNow(): void;
	clearSettledSendingNow(): void;
	tspQueueSettling(): boolean;
	getRestartFromGeneration(): number | null;
	getRequiresRelaunch(): boolean;
	clearStranded(): void;
	markRestartAttempt(generation: number): void;
	clearRestartAttempt(): void;
	runCommand(line: string, overStrandedImages: boolean, beforeSubmit?: () => void): Promise<void>;
	resumeQueue(): void;
	bumpTurnStarts(): void;
	checkGuestUpdates(working: boolean): void;
}

export class SessionHostLifecycle {
	readonly #host: SessionHostCallbacks;
	/** omp launch flags for the first start only (Claude Code / Codex import opens omp's picker). */
	#extraArgs: string[];
	#guest: GuestClient | null = null;
	#guestLink: string | null = null;
	#unsubscribeGuest: (() => void) | null = null;
	/** On screen in the chat area of a visible window; sets how often the guest publishes visual-only updates. */
	#foreground = false;
	#unsubscribeHost: (() => void) | null = null;
	#unsubscribeNative: (() => void) | null = null;
	#asyncWaitCheck: AsyncWaitCheck | null = null;
	#completionRevision = 0;
	#starting: Promise<void> | null = null;
	#restarting: Promise<void> | null = null;
	#hibernating: Promise<boolean> | null = null;
	#hibernatingHostId: string | null = null;
	#deferredExitedHost: HostState | null = null;
	#restoreNext = false;
	/** omp ran for this chat (started live or adopted), so a relaunch skips the large-chat warning. */
	#hosted = false;
	readonly #restoreAcks = new Set<string>();

	constructor(host: SessionHostCallbacks, extraArgs: string[]) {
		this.#host = host;
		this.#extraArgs = extraArgs;
	}

	isHosted(): boolean {
		return this.#hosted;
	}

	isTransitioning(): boolean {
		return this.#starting !== null || this.#restarting !== null || this.#hibernating !== null;
	}

	isHibernating(): boolean {
		return this.#hibernating !== null;
	}

	guestClient(): GuestClient | null {
		return this.#guest;
	}

	setForeground(foreground: boolean): void {
		this.#foreground = foreground;
		this.#guest?.setForeground(foreground);
	}

	/** Stop an idle live omp process cleanly and return the tab to saved history mode for later resume. */
	hibernate(): Promise<boolean> {
		if (this.#hibernating) return this.#hibernating;
		const view = this.#host.getView();
		const host = view.host;
		if (this.#host.isDisposed() || !host || host.phase !== "live" || this.isTransitioning()) return Promise.resolve(false);
		const hostId = host.hostId;
		this.#hibernatingHostId = hostId;
		this.#deferredExitedHost = null;
		const run = (async () => {
			const stopped = await this.#stopHostChecked(hostId);
			if (stopped) this.#deferredExitedHost = null;
			if (!stopped || this.#host.isDisposed()) return stopped;
			this.#hosted = true;
			this.#host.onRoomReset();
			this.closeHandles();
			this.#host.setPatch({
				host: null,
				guest: null,
				mode: "history",
				working: false,
				workingSince: null,
				carryover: null,
				sendingNow: [],
				strandedImages: false,
				error: null,
			});
			return true;
		})().finally(() => {
			if (this.#hibernating === run) this.#hibernating = null;
			if (this.#hibernatingHostId === hostId) this.#hibernatingHostId = null;
			const deferred = this.#deferredExitedHost;
			this.#deferredExitedHost = null;
			if (deferred && !this.#host.isDisposed()) this.#onHostState(deferred);
		});
		this.#hibernating = run;
		return run;
	}

	/** Launch (or resume) the hidden omp for this chat. Idempotent. */
	ensureLive(message?: ResumeMessage): Promise<void> {
		if (this.#hibernating) {
			return this.#hibernating.catch(() => false).then(() => this.ensureLive(message));
		}
		const view = this.#host.getView();
		if (this.#host.isDisposed()) return Promise.reject(new Error("This chat was closed."));
		if (view.readOnly) return Promise.reject(new Error("This chat is open elsewhere."));
		if (view.host && view.host.phase !== "exited") return this.#starting ?? Promise.resolve();
		this.#starting ??= this.#start(message).finally(() => {
			this.#starting = null;
		});
		return this.#starting;
	}

	/** Start omp if needed and resolve once it runs and its live mirror is joined; rejects if omp exits first. */
	async whenLive(message?: ResumeMessage): Promise<void> {
		await this.ensureLive(message);
		const current = this.#host.getView();
		if (current.mode === "live" && current.guest?.phase === "live") return;
		if (current.mode === "exited") throw new Error(current.error ?? "omp stopped");
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const unsubscribe = this.#host.subscribeView(() => {
			const view = this.#host.getView();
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

	#syncNativeSnapshot(
		hostId: string,
		snapshot: {
			scheduledPrompts?: HostState["scheduledPrompts"];
			scheduledPromptsTotal?: number;
			ompVersion?: string;
			workspaceDirs?: HostState["workspaceDirs"];
			asyncJobsGeneration?: number;
		},
	): void {
		if (this.#host.isDisposed()) return;
		const current = this.#host.getView().host;
		if (!current || current.hostId !== hostId) return;
		// Only fenced when the payload carries an asyncJobsGeneration; partial snapshots without it still sync the active host.
		if (snapshot.asyncJobsGeneration !== undefined && snapshot.asyncJobsGeneration !== current.generation) return;
		const nextScheduled = snapshot.scheduledPrompts ?? current.scheduledPrompts;
		const nextTotal = snapshot.scheduledPromptsTotal ?? current.scheduledPromptsTotal;
		const nextVersion = snapshot.ompVersion ?? current.ompVersion;
		const prevDirs = current.workspaceDirs;
		const nextDirs = snapshot.workspaceDirs ?? prevDirs;
		const sameDirs =
			prevDirs === nextDirs ||
			(prevDirs !== undefined &&
				nextDirs !== undefined &&
				prevDirs.length === nextDirs.length &&
				prevDirs.every((dir, idx) => dir === nextDirs[idx]));
		if (
			nextScheduled === current.scheduledPrompts
			&& nextTotal === current.scheduledPromptsTotal
			&& nextVersion === current.ompVersion
			&& sameDirs
		) {
			return;
		}
		this.#host.setPatch({
			host: {
				...current,
				...(nextScheduled !== undefined ? { scheduledPrompts: nextScheduled } : {}),
				...(nextTotal !== undefined ? { scheduledPromptsTotal: nextTotal } : {}),
				...(nextVersion !== undefined ? { ompVersion: nextVersion } : {}),
				...(nextDirs !== undefined ? { workspaceDirs: nextDirs } : {}),
			},
		});
	}

	/** Adopt an omp that is already running for this chat (renderer reload, window reopened). */
	attach(host: HostState): void {
		if (this.#host.isDisposed()) return;
		this.#hosted = true;
		this.#unsubscribeHost?.();
		this.#unsubscribeHost = window.vomp.on("host:state", state => {
			if (state.hostId === host.hostId) this.#onHostState(state);
		});
		this.#unsubscribeNative?.();
		this.#unsubscribeNative = window.vomp.on("native:changed", ({ hostId, snapshot }) => {
			if (hostId === host.hostId) this.#syncNativeSnapshot(hostId, snapshot);
		});
		this.#onHostState(host);
	}

	async #start(message?: ResumeMessage): Promise<void> {
		await this.#host.waitChecksForStart(message);
		this.#host.setPatch({ mode: "starting", error: null });
		this.#unsubscribeHost?.();
		const pending: HostState[] = [];
		const pendingNative: Array<{
			hostId: string;
			snapshot: {
				scheduledPrompts?: HostState["scheduledPrompts"];
				scheduledPromptsTotal?: number;
				ompVersion?: string;
				workspaceDirs?: HostState["workspaceDirs"];
				asyncJobsGeneration?: number;
			};
		}> = [];
		let hostId: string | null = null;
		this.#unsubscribeHost = window.vomp.on("host:state", state => {
			if (hostId === null) pending.push(state);
			else if (state.hostId === hostId) this.#onHostState(state);
		});
		this.#unsubscribeNative?.();
		this.#unsubscribeNative = window.vomp.on("native:changed", ({ hostId: eventHostId, snapshot }) => {
			if (hostId === null) pendingNative.push({ hostId: eventHostId, snapshot });
			else if (eventHostId === hostId) this.#syncNativeSnapshot(eventHostId, snapshot);
		});
		let state: HostState;
		try {
			state = await window.vomp.invoke("host:start", {
				cwd: this.#host.getProjectPath(),
				resumeFile: this.#host.getSessionFile() ?? undefined,
				restore: this.#restoreNext || undefined,
				extraArgs: this.#extraArgs.length > 0 ? this.#extraArgs : undefined,
			});
		} catch (error) {
			const msg = stripIpcError(error);
			this.#unsubscribeHost?.();
			this.#unsubscribeHost = null;
			this.#unsubscribeNative?.();
			this.#unsubscribeNative = null;
			if (!this.#host.isDisposed()) this.#host.setPatch({ mode: "exited", working: false, error: msg });
			throw new Error(msg);
		}
		if (this.#host.isDisposed()) {
			await this.#stopHost(state.hostId);
			throw new Error("This chat was closed.");
		}
		// Launch flags (e.g. --from-claude) apply to the first start only; later starts resume the file.
		this.#extraArgs = [];
		this.#restoreNext = false;
		hostId = state.hostId;
		this.#onHostState(state);
		for (const later of pending) if (later.hostId === hostId) this.#onHostState(later);
		for (const item of pendingNative) if (item.hostId === hostId) this.#syncNativeSnapshot(item.hostId, item.snapshot);
	}

	#onHostState(host: HostState): void {
		if (this.#host.isDisposed()) return;
		const view = this.#host.getView();
		const previous = view.host;
		if (previous?.hostId === host.hostId && host.generation < previous.generation) return;
		if (previous && (previous.hostId !== host.hostId || previous.generation !== host.generation
			|| (host.sessionFile && previous.sessionFile && previous.sessionFile !== host.sessionFile))) {
			this.#host.onRoomReset();
		}
		if (host.tspEditorRestore) this.#receiveEditorRestore(host.tspEditorRestore);
		this.#host.reconcileTspQueue(host);
		const previousStatus = view.host?.programStatus;
		this.#host.setProjectPath(host.cwd);
		const prevSessionFile = this.#host.getSessionFile();
		if (host.sessionFile && prevSessionFile && host.sessionFile !== prevSessionFile) {
			this.#host.setPatch({ inputHistory: [] });
		}
		if (host.sessionFile) this.#host.setSessionFile(host.sessionFile);
		if (host.phase === "exited") {
			if (this.#hibernatingHostId === host.hostId) {
				this.#deferredExitedHost = host;
				return;
			}
			if (view.working) this.#reportCompletion(view.guest, 16);
			this.#host.onHostExit(host);
			this.#closeGuest();
			this.#host.setPatch({ host, mode: "exited", working: false, strandedImages: false, sendingNow: [], error: host.error });
			this.#host.emit({ kind: "exited", code: host.exitCode });
			return;
		}
		if (host.link && host.link !== this.#guestLink) this.#openGuest(host.link);
		this.#host.onReceivePromptFailures(host);
		const mode: SessionMode =
			host.phase === "live" ? "live" : host.phase === "restarting" ? "reconnecting" : this.#guest ? "reconnecting" : "starting";
		if (host.phase === "live") this.#hosted = true;
		const nextSendingNow = this.#host.sendingNowList(host);
		this.#host.setPatch({ host, mode, error: host.error, ...(sameQueuedMessages(this.#host.getView().sendingNow, nextSendingNow) ? {} : { sendingNow: nextSendingNow }) });
		if (host.phase === "live" && !this.#host.getView().working && !this.#host.tspQueueSettling() && host.tspComposer?.queuedItems !== undefined) {
			this.#host.clearSettledSendingNow();
		}
		if (host.tspComposer?.asideItems?.length) {
			this.#host.checkGuestUpdates(this.#host.getView().working);
		}
		this.#syncAsyncWait();
		if (host.programStatus?.state === "blocked" && previousStatus?.state !== "blocked" && !this.#host.getView().guest?.uiRequest) {
			this.#host.emit({ kind: "needsInput" });
		}
		const restartFrom = this.#host.getRestartFromGeneration();
		if (restartFrom != null && host.generation > restartFrom) {
			this.#host.clearStranded();
			this.#host.setPatch({ strandedImages: false });
			this.whenLive().then(
				() => this.#host.resumeQueue(),
				() => undefined,
			);
		}
		this.#host.resumeQueue();
	}

	#openGuest(link: string): void {
		if (this.#host.isDisposed()) return;
		const view = this.#host.getView();
		const carryover = liveEntries(view);
		this.#host.onRoomReset();
		this.#closeGuest();
		this.#completionRevision = 0;
		this.#guestLink = link;
		const guest = new GuestClient(link, APP_GUEST_NAME);
		guest.setForeground(this.#foreground);
		this.#guest = guest;
		this.#unsubscribeGuest = guest.subscribe(() => this.#onGuest(guest.getSnapshot()));
		const patch: Partial<SessionView> = {};
		if (carryover !== view.carryover) patch.carryover = carryover;
		if (view.sendingNow.length > 0) patch.sendingNow = [];
		if (Object.keys(patch).length > 0) this.#host.setPatch(patch);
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

	#onGuest(snapshot: GuestSnapshot): void {
		if (this.#host.isDisposed()) return;
		const prevView = this.#host.getView();
		const wasWorking = prevView.working;
		const hadRequest = prevView.guest?.uiRequest?.reqId;
		const working = snapshot.working || snapshot.awaitingAsyncWork === true;
		const evidence = snapshot.completion && snapshot.completion[0] !== this.#completionRevision ? snapshot.completion : null;
		if (evidence) this.#completionRevision = evidence[0];
		const appended = snapshot.entries.length > (prevView.guest?.entries.length ?? 0);
		const patch: Partial<SessionView> = { guest: snapshot, working, ...(appended ? { displayLeaf: null } : {}) };
		if (working && !wasWorking) {
			patch.workingSince = prevView.guest?.phase === "live" ? Date.now() : null;
			this.#host.bumpTurnStarts();
		}
		if (prevView.carryover && liveGuest({ ...prevView, ...patch })) patch.carryover = null;
		this.#host.setPatch(patch);
		void this.#host.maybeResolveSessionFile(this.#host.getView().host?.sessionId ?? snapshot.header?.id, snapshot.entries.length);
		if (snapshot.uiRequest && snapshot.uiRequest.reqId !== hadRequest) this.#host.emit({ kind: "needsInput" });
		if (hadRequest !== undefined && !snapshot.uiRequest && !working) this.#host.resumeQueue();
		this.#host.checkGuestUpdates(working);
		if (wasWorking && !working) {
			this.#host.clearSettledSendingNow();
			if (this.#host.getView().queue.length > 0) {
				this.#host.resumeQueue();
				if (evidence) this.#reportCompletion(snapshot, 12);
			} else {
				const event: Extract<SessionEvent, { kind: "finished" }> = { kind: "finished", notificationRequested: false };
				this.#host.emit(event);
				if (evidence) this.#reportCompletion(snapshot, 1 | (event.notificationRequested ? 2 : 0));
			}
		} else if (evidence?.[2]) this.#reportCompletion(snapshot, evidence[2] << 2);
		this.#syncAsyncWait();
	}

	#reportCompletion(snapshot: GuestSnapshot | null, result: number): void {
		void import("./completion-diagnostics").then(module => module.reportCompletion(this.#host.tabId, snapshot, result)).catch(() => undefined);
	}

	#clearAsyncWaitCheck(): void {
		if (this.#asyncWaitCheck?.timer !== undefined) clearTimeout(this.#asyncWaitCheck.timer);
		this.#asyncWaitCheck = null;
	}

	/** Native samples settle async waits and confirm state-only idle when a terminal event was missed. */
	#syncAsyncWait(): void {
		const guest = this.#guest;
		const view = this.#host.getView();
		const snapshot = view.guest;
		const host = view.host;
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

	#receiveEditorRestore(capture: TspEditorRestore): void {
		this.#host.clearSendingNow();
		useComposerDrafts.getState().restoreEditor(this.#host.tabId, capture.id, capture.text);
		if (!capture.cleared || this.#restoreAcks.has(capture.id)) return;
		this.#restoreAcks.add(capture.id);
		void window.vomp.invoke("host:ack-editor-restore", capture.hostId, capture.id)
			.catch(error => toast({ tone: "warn", message: "The restored message is saved. Retry editor recovery.", description: String(error) }))
			.finally(() => this.#restoreAcks.delete(capture.id));
	}

	async retryEditorRestore(): Promise<void> {
		const capture = this.#host.getView().host?.tspEditorRestore;
		if (capture) await window.vomp.invoke("host:retry-editor-restore", capture.hostId, capture.id);
	}

	abort(): void {
		this.#guest?.sendAbort();
	}

	answer(reqId: number, value: string | undefined): void {
		this.#host.markInput();
		this.#guest?.sendUiResponse(reqId, value);
	}

	/** Steer/kill/revive a running subagent. */
	agentCommand(cmd: "chat" | "kill" | "revive", agentId: string, text?: string): void {
		if (!this.#guest) {
			toast({ tone: "err", message: this.#host.getView().readOnly ? "This chat is open elsewhere." : "The chat connection is unavailable. Restart omp and try again." });
			return;
		}
		void this.#guest.sendAgentCmd(cmd, agentId, text).catch(error => toast({ tone: "err", message: error instanceof Error ? error.message : String(error) }));
	}

	/** Explicit crash recovery can resume pending tools and helpers before requesting a model reply. */
	async restore(): Promise<void> {
		const view = this.#host.getView();
		if (view.mode !== "exited" || !view.host?.restoreAvailable || !this.#host.getSessionFile()) return;
		this.#restoreNext = true;
		try { await this.ensureLive(); }
		finally { this.#restoreNext = false; }
	}

	async restart(beforeRestart?: () => void): Promise<void> {
		if (this.#hibernating) {
			await this.#hibernating.catch(() => false);
			return this.restart(beforeRestart);
		}
		const view = this.#host.getView();
		const failed = view.host;
		beforeRestart?.();
		const guestEnded = view.guest?.phase === "ended";
		if (failed && failed.phase !== "exited") {
			if (this.#host.isDisposed()) throw new Error("This chat was closed.");
			if (view.readOnly) throw new Error("This chat is open elsewhere.");
			this.#restarting ??= (async () => {
				const prepared = !guestEnded && !failed.tspFailed && !this.#host.getRequiresRelaunch() && await window.vomp.invoke("host:prepare-restart", failed.hostId, failed.generation, failed.tspEpoch);
				const current = this.#host.getView();
				if (this.#host.isDisposed() || current.host?.hostId !== failed.hostId || current.host.generation !== failed.generation) throw new Error("The chat changed before omp could restart.");
				beforeRestart?.();
				if (prepared && current.guest?.phase !== "ended") {
					await this.#restartCommand(beforeRestart);
					return;
				}
				this.#starting ??= (async () => {
					beforeRestart?.();
					if (this.#host.getRequiresRelaunch()) await window.vomp.invoke("host:stop", failed.hostId, "editor-recovery");
					else await window.vomp.invoke("host:stop", failed.hostId);
					if (this.#host.isDisposed()) throw new Error("This chat was closed.");
					this.#closeGuest();
					this.#host.clearStranded();
					this.#host.setPatch({ host: null, mode: "exited", working: false, strandedImages: false });
					await this.#start();
				})().finally(() => { this.#starting = null; });
				await this.#starting;
			})().finally(() => { this.#restarting = null; });
			return this.#restarting;
		}
		if (view.mode === "exited" || !view.host) {
			await this.ensureLive();
			return;
		}
		await this.#restartCommand(beforeRestart);
	}

	async #restartCommand(beforeRestart?: () => void): Promise<void> {
		const markRestart = () => {
			beforeRestart?.();
			this.#host.markRestartAttempt(this.#host.getView().host?.generation ?? 0);
		};
		try {
			await this.#host.runCommand("/restart", true, markRestart);
		} catch (error) {
			this.#host.clearRestartAttempt();
			throw error;
		}
	}

	closeHandles(): void {
		this.#closeGuest();
		this.#unsubscribeHost?.();
		this.#unsubscribeHost = null;
		this.#unsubscribeNative?.();
		this.#unsubscribeNative = null;
	}

	async stopAfterDispose(): Promise<void> {
		const stoppedDuringHibernate = await this.#hibernating?.catch(() => false);
		await this.#starting?.catch(() => undefined);
		if (stoppedDuringHibernate) return;
		const host = this.#host.getView().host;
		if (host && host.phase !== "exited") await this.#stopHost(host.hostId);
	}

	async #stopHost(hostId: string): Promise<void> {
		await this.#stopHostChecked(hostId);
	}

	async #stopHostChecked(hostId: string): Promise<boolean> {
		try {
			await window.vomp.invoke("host:stop", hostId);
			return true;
		} catch (error) {
			console.error(`Could not stop omp host ${hostId}`, error);
			return false;
		}
	}
}
