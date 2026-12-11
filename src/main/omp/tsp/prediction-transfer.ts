import { randomUUID } from "node:crypto";
import type { EditorDraftRequest, EditorDraftResult, PredictionCapture, PredictionTakeRequest } from "@shared/contracts/composer";
import type { TspComposerFacts } from "@shared/tsp-host";

interface EditorInput {
	keys(keys: string, expectedGhost?: string): Promise<void>;
	assertOpen(): void;
}

export interface PredictionHost {
	state: { generation: number; sessionId: string | null; cwd: string; phase: string };
	withEditorInput<T>(operation: (input: EditorInput) => Promise<T>): Promise<T>;
	setEditorTransferBlocked(reason: string | null): void;
	composerFacts(): TspComposerFacts;
}

interface EditorBridge {
	editorDraft(request: EditorDraftRequest): Promise<EditorDraftResult>;
}

interface CaptureRecord {
	view: PredictionCapture;
	sessionId: string;
	nativeDraft: string;
	exposed: boolean;
}

function currentGhost(host: PredictionHost): string | null {
	if (host.state.phase !== "live") return null;
	const facts = host.composerFacts();
	return facts.sendable && !facts.blockedBy && facts.text === "" ? facts.ghost || null : null;
}

/** Exact captures remain recoverable until an explicit renderer acknowledgement. */
export class PredictionTransfers {
	readonly #captures = new Map<string, CaptureRecord>();
	readonly #blocked = new Map<string, string>();

	constructor(
		readonly hostFor: (hostId: string) => PredictionHost,
		readonly bridgeFor: (hostId: string) => EditorBridge,
		readonly changed: (captures: PredictionCapture[]) => void,
	) {}

	list(): PredictionCapture[] {
		return [...this.#captures.values()].filter(record => record.exposed).map(record => ({ ...record.view }));
	}

	async take(request: PredictionTakeRequest): Promise<PredictionCapture | null> {
		const host = this.hostFor(request.hostId);
		if (this.#blocked.has(request.hostId)) throw new Error("Resolve the saved suggestion before sending more text to omp.");
		let record: CaptureRecord | null = null;
		try {
			return await host.withEditorInput(async input => {
				if (host.state.generation !== request.generation || !host.state.sessionId) return null;
				const sessionId = host.state.sessionId;
				const before = await this.bridgeFor(request.hostId).editorDraft({ operation: "peek", sessionId });
				if (before.error) throw new Error(before.error);
				if (before.text !== "" || host.state.generation !== request.generation) return null;
				if (currentGhost(host) !== request.expectedGhost) return null;
				// Check fresh semantic state at the point of risk, under the same lock as submit.
				const facts = host.composerFacts();
				if (!facts.sendable || facts.blockedBy || facts.text || host.state.generation !== request.generation) return null;
				input.assertOpen();
				record = {
					view: {
						id: randomUUID(),
						hostId: request.hostId,
						generation: request.generation,
						tabId: request.tabId,
						folder: host.state.cwd,
						text: null,
						blocked: true,
						error: null,
					},
					sessionId,
					nativeDraft: request.nativeDraft,
					exposed: false,
				};
				this.#captures.set(record.view.id, record);
				await input.keys("tab", request.expectedGhost);
				await this.#complete(record, host, input);
				if (record.view.text === "" && !record.view.blocked) {
					this.#captures.delete(record.view.id);
					return null;
				}
				return this.#expose(record);
			});
		} catch (error) {
			if (!record) throw error;
			this.#fail(record, host, error);
			return this.#expose(record);
		}
	}

	async retry(id: string): Promise<PredictionCapture | null> {
		const record = this.#captures.get(id);
		if (!record) return null;
		if (!record.view.blocked) return { ...record.view };
		let host: PredictionHost;
		try {
			host = this.hostFor(record.view.hostId);
		} catch {
			record.view.blocked = false;
			record.view.error = record.view.text === null
				? "omp stopped before its accepted suggestion could be read."
				: "omp stopped. The exact captured text is saved below.";
			this.#blocked.delete(record.view.hostId);
			return this.#expose(record);
		}
		try {
			await host.withEditorInput(async input => {
				if (record.view.blocked) await this.#complete(record, host, input);
			});
		} catch (error) {
			this.#fail(record, host, error);
		}
		return this.#expose(record);
	}

	acknowledge(id: string): void {
		const record = this.#captures.get(id);
		if (!record) return;
		if (record.view.blocked) throw new Error("Clear or recover omp's editor before dismissing this suggestion.");
		this.#captures.delete(id);
		this.changed(this.list());
	}

	async #complete(record: CaptureRecord, host: PredictionHost, input: EditorInput): Promise<void> {
		if (host.state.generation !== record.view.generation || host.state.sessionId !== record.sessionId) {
			await this.#roomChanged(record, host, input);
			return;
		}
		input.assertOpen();
		const bridge = this.bridgeFor(record.view.hostId);
		const read = await bridge.editorDraft({ operation: "peek", sessionId: record.sessionId });
		if (read.error || read.text === null) throw new Error(read.error ?? "omp did not return its exact editor text.");
		if (record.view.text === null) record.view.text = read.text;
		// Retain the exact text in main BEFORE any clear request is sent, including a request whose reply may be lost.
		if (host.state.generation !== record.view.generation || host.state.sessionId !== record.sessionId) {
			await this.#roomChanged(record, host, input);
			return;
		}
		if (read.text === "") {
			this.#ready(record, host);
			return;
		}
		if (read.text !== record.view.text) {
			throw new Error("omp's editor has newer text. Clear it in the omp screen before retrying; the original suggestion is saved below.");
		}
		input.assertOpen();
		const taken = await bridge.editorDraft({ operation: "take", sessionId: record.sessionId, expected: record.view.text });
		if (!taken.cleared || taken.error) throw new Error(taken.error ?? "omp's editor did not clear.");
		if (host.state.generation !== record.view.generation || host.state.sessionId !== record.sessionId) {
			await this.#roomChanged(record, host, input);
			return;
		}
		const diverged = !record.view.text.startsWith(record.nativeDraft);
		this.#ready(record, host, diverged ? "The offered suggestion changed. Its exact text was saved for review." : null);
	}

	async #roomChanged(record: CaptureRecord, host: PredictionHost, input: EditorInput): Promise<void> {
		if (host.state.phase === "exited" || !host.state.sessionId) {
			this.#ready(record, host, "The chat stopped. The captured suggestion was saved for recovery.");
			return;
		}
		input.assertOpen();
		const current = await this.bridgeFor(record.view.hostId).editorDraft({ operation: "peek", sessionId: host.state.sessionId });
		if (current.error || current.text !== "") {
			throw new Error("The chat changed and its editor could not be confirmed empty. Its newer text was left unchanged; retry after clearing it in the omp screen.");
		}
		this.#ready(record, host, "The chat changed. The captured suggestion was saved for recovery.");
	}

	#ready(record: CaptureRecord, host: PredictionHost, error: string | null = null): void {
		record.view.blocked = false;
		record.view.error = error;
		if (this.#blocked.get(record.view.hostId) === record.view.id) {
			host.setEditorTransferBlocked(null);
			this.#blocked.delete(record.view.hostId);
		}
	}

	#fail(record: CaptureRecord, host: PredictionHost, error: unknown): void {
		if (host.state.phase === "exited") {
			this.#ready(record, host, String(error));
			return;
		}
		record.view.blocked = true;
		record.view.error = error instanceof Error ? error.message : String(error);
		this.#blocked.set(record.view.hostId, record.view.id);
		host.setEditorTransferBlocked("Recover the accepted suggestion or clear omp's editor in the omp screen before sending another message.");
	}

	#expose(record: CaptureRecord): PredictionCapture {
		record.exposed = true;
		this.changed(this.list());
		return { ...record.view };
	}
}
