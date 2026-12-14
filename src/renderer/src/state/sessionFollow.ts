import type { FollowState, SessionOwnership } from "@shared/ipc";
import { confirmLargeResume, LARGE_RESUME_BYTES, ResumeDeclinedError, type ResumeMessage, type ResumeRequest } from "../registry/guards";
import { parseSessionHistory, type SessionHistory } from "./history";

/** Saved files the user chose to resume from the large-chat warning; kept for this renderer's lifetime. */
const approvedLargeResumes = new Set<string>();

export interface SessionFollowHost {
	readonly tabId: string;
	getProjectPath(): string;
	getSessionFile(): string | null;
	setSessionFile(file: string): void;
	isDisposed(): boolean;
	hasHost(): boolean;
	isHosted(): boolean;
	getState(): {
		readonly readOnly: boolean;
		readonly ownerUnverified: boolean;
		readonly follow: Omit<FollowState, "file"> | null;
		readonly history: SessionHistory | null;
	};
	setPatch(patch: {
		history?: SessionHistory | null;
		readOnly?: boolean;
		follow?: Omit<FollowState, "file"> | null;
		ownerUnverified?: boolean;
		error?: string | null;
	}): void;
	notifySessionFile(): void;
	ensureLive(): Promise<void>;
}

export class SessionFollowManager {
	readonly #host: SessionFollowHost;
	#ownershipCheck: Promise<void> | null = null;
	#unfollow: (() => void) | null = null;
	/** The followed file's full text arrived; later history comes only from its tail. */
	#tailSynced = false;
	#resolvingFile = false;
	/** Entry count at the last file lookup; lookups rerun only when omp appends entries. */
	#resolvedAtEntries = 0;
	/** The large-chat warning this chat is waiting on; closing the chat aborts it. */
	#resumeGate: AbortController | null = null;

	constructor(host: SessionFollowHost) {
		this.#host = host;
	}

	/**
	 * Ask main whether another omp has this chat's file open. If so, or if that cannot be told
	 * (fail closed), the tab turns read-only and follows the file. Starting omp waits for this.
	 * Windows uses omp's named mutex as its ownership lease. An unreadable lease is unknown
	 * and keeps the chat read-only, just as an unreadable check does on other platforms.
	 */
	checkOwnership(): Promise<void> {
		const file = this.#host.getSessionFile();
		if (!file || this.#host.isDisposed()) return Promise.resolve();
		this.#ownershipCheck ??= (async () => {
			const ownership = await window.vomp.invoke("sessions:ownership", file).catch((): SessionOwnership => "unknown");
			if (this.#host.isDisposed() || this.#host.getSessionFile() !== file) return;
			if (ownership === "unsupported") {
				this.#host.setPatch({ ownerUnverified: true });
				return;
			}
			// A host adopted meanwhile (renderer reload) means this app is the writer.
			if (this.#host.hasHost()) return;
			if (ownership === "elsewhere" || ownership === "unknown") await this.#follow(file, ownership);
		})().finally(async () => {
			this.#ownershipCheck = null;
			if (!this.#host.isDisposed() && this.#host.getSessionFile() !== file && !this.#host.hasHost()) await this.checkOwnership();
		});
		return this.#ownershipCheck;
	}

	/** Hide the Windows ownership notice for this chat. */
	dismissOwnerNotice(): void {
		if (this.#host.getState().ownerUnverified) this.#host.setPatch({ ownerUnverified: false });
	}

	/**
	 * Continue a followed chat here after main reported its file free. Ownership is checked again
	 * right before omp starts, and anything but `free` keeps the tab read-only (returns false).
	 */
	async continueHere(): Promise<boolean> {
		const file = this.#host.getSessionFile();
		const state = this.#host.getState();
		if (!file || this.#host.isDisposed() || !state.readOnly || state.follow?.ownership !== "free") return false;
		const ownership = await window.vomp.invoke("sessions:ownership", file).catch((): SessionOwnership => "unknown");
		if (ownership !== "free" || this.#host.isDisposed() || !this.#host.getState().readOnly) return false;
		this.stopFollowing();
		this.#host.setPatch({ readOnly: false, follow: null });
		await this.#host.ensureLive();
		return true;
	}

	/** Retry the reader without relaxing read-only ownership or starting an omp host. */
	retryFollowing(): Promise<void> {
		const file = this.#host.getSessionFile();
		const state = this.#host.getState();
		if (this.#host.isDisposed() || !file || !state.readOnly || !state.follow) return Promise.resolve();
		this.stopFollowing();
		return this.#follow(file, state.follow.ownership);
	}

	/** Mirror what the other omp appends to the session file; stays read-only until continueHere(). */
	async #follow(file: string, ownership: SessionOwnership): Promise<void> {
		if (this.#host.isDisposed() || this.#unfollow) return;
		this.#host.setPatch({ readOnly: true, follow: { readable: true, error: null, ownership } });
		this.#tailSynced = false;
		let cancelled = false;
		let off: (() => void) | undefined;
		const stop = () => { cancelled = true; off?.(); };
		this.#unfollow = stop;
		try {
			const { watchSessionFile } = await import("./sessionFiles");
			if (cancelled || this.#host.isDisposed()) return;
			off = watchSessionFile(file, (history, state) => {
				if (cancelled || this.#host.isDisposed()) return;
				if (history && history !== this.#host.getState().history) {
					this.#tailSynced = true;
					this.#host.setPatch({ history });
				}
				if (state) this.#host.setPatch({ follow: { readable: state.readable, error: state.error, ownership: state.ownership } });
			});
			if (cancelled || this.#host.isDisposed()) off();
		} catch (error) {
			if (this.#unfollow === stop) { this.#unfollow = null; off?.(); }
			if (!cancelled && !this.#host.isDisposed()) this.#host.setPatch({ follow: { readable: false, error: String(error), ownership } });
		}
	}

	stopFollowing(): void {
		this.#unfollow?.();
		this.#unfollow = null;
		this.#tailSynced = false;
	}

	/** Load the saved transcript for instant display. */
	async loadHistory(): Promise<void> {
		const initial = this.#host.getSessionFile();
		if (!initial) return;
		try {
			// Live hosts report their own destination. Saved views follow omp's linked copies.
			const file = this.#host.hasHost() ? initial : await window.vomp.invoke("sessions:resolve", initial);
			if (this.#host.isDisposed() || this.#host.getSessionFile() !== initial) return;
			if (file !== initial) {
				this.stopFollowing();
				this.#host.setSessionFile(file);
				this.#host.setPatch({ readOnly: false, follow: null, ownerUnverified: false });
				void this.checkOwnership();
			}
			const text = await window.vomp.invoke("sessions:read", file);
			// A followed tab may already hold newer text from the file's tail.
			if (!this.#host.isDisposed() && this.#host.getSessionFile() === file && !this.#tailSynced) {
				this.#host.setPatch({ history: parseSessionHistory(text) });
			}
		} catch (error) {
			if (!this.#host.isDisposed()) this.#host.setPatch({ error: error instanceof Error ? error.message : String(error) });
		}
	}

	/** omp creates a new chat's file lazily with its first entry; look it up once entries exist. */
	async maybeResolveSessionFile(sessionId: string | undefined, entryCount: number): Promise<void> {
		if (this.#host.getSessionFile() || this.#resolvingFile || entryCount === this.#resolvedAtEntries) return;
		this.#resolvedAtEntries = entryCount;
		if (!sessionId) return;
		this.#resolvingFile = true;
		try {
			const file = await window.vomp.invoke("sessions:find", sessionId);
			if (file && !this.#host.isDisposed()) {
				this.#host.setSessionFile(file);
				this.#host.notifySessionFile();
			}
		} finally {
			this.#resolvingFile = false;
		}
	}

	async waitChecksForStart(message?: ResumeMessage): Promise<void> {
		let cleared: string | null | undefined;
		for (;;) {
			await this.#ownershipCheck;
			if (this.#host.isDisposed()) throw new Error("This chat was closed.");
			if (this.#host.getState().readOnly) throw new Error("This chat is open elsewhere.");
			const file = this.#host.getSessionFile();
			if (cleared === file) break;
			cleared = await this.#clearLargeResume(file, message);
		}
	}

	async #clearLargeResume(file: string | null, message?: ResumeMessage): Promise<string | null> {
		if (!file || this.#host.isHosted() || approvedLargeResumes.has(file)) return file;
		const bytes = await window.vomp.invoke("sessions:size", file);
		if (bytes === null || bytes < LARGE_RESUME_BYTES || this.#host.isDisposed() || this.#host.getSessionFile() !== file) return file;
		const gate = new AbortController();
		this.#resumeGate = gate;
		const request: ResumeRequest = { tabId: this.#host.tabId, projectPath: this.#host.getProjectPath(), file, bytes, signal: gate.signal, message };
		try {
			if (!(await confirmLargeResume(request))) throw new ResumeDeclinedError(request.messageTransferred ? message : undefined);
		} finally {
			if (this.#resumeGate === gate) this.#resumeGate = null;
		}
		approvedLargeResumes.add(file);
		return file;
	}

	dispose(): void {
		this.stopFollowing();
		this.#resumeGate?.abort();
	}
}
