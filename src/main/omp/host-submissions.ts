/**
 * PromptSubmissionTracker: watches submitted prompts via native bridge diagnostics and clears
 * rejected or ambiguous drafts from omp's editor when a turn fails at intake.
 */
import type { HostState, PromptSubmissionFailure } from "@shared/ipc";
import type { TspComposerFacts } from "@shared/tsp-host";
import { expandedPromptTextMatches } from "../../shared/prompt-input";
import type { SessionScope } from "./host-scope";
import type { NativeBridge } from "./native-bridge";
import { type PromptRejection, semanticPromptRejections } from "./prompt-rejection";
import type { TspEditorTarget, TspSession } from "./tsp/session";

export interface PromptSubmission {
	id: string;
	text: string;
	generation: number;
	sessionId: string;
	epoch: number;
	target: TspEditorTarget;
	diagnostics: ReadonlySet<string>;
	revision: number;
	expected: readonly string[];
	images: number;
	written: boolean;
	inputObserved: boolean;
	inputBeforeWrite: boolean;
	emptyResume: boolean;
	failure?: PromptSubmissionFailure;
}

export interface PromptSubmissionContext {
	scope: SessionScope;
	isClosing: () => boolean;
	state: () => Pick<HostState, "generation" | "sessionId">;
	getTsp: () => TspSession | null;
	getNativeBridge: () => NativeBridge | null;
	composerFacts: () => TspComposerFacts;
	onStopWithoutEditor: () => void;
	onPromptFailures: (promptFailures: PromptSubmissionFailure[]) => void;
}

export class PromptSubmissionTracker {
	readonly #ctx: PromptSubmissionContext;
	#promptSubmissions = new Map<string, PromptSubmission>();
	#promptRevision = 0;
	#promptCheckQueued = false;
	#promptRecheck = false;

	constructor(ctx: PromptSubmissionContext) {
		this.#ctx = ctx;
	}

	onPromptInput(id: string): void {
		const submission = this.#promptSubmissions.get(id);
		if (!submission) return;
		if (submission.written) submission.inputObserved = true;
		else submission.inputBeforeWrite = true;
		this.queueCheck();
	}

	bumpRevision(): void {
		this.#promptRevision++;
		this.queueCheck();
	}

	/** Positive collab evidence and retained rejection rows acknowledge only their own submission. */
	acknowledge(id: string): void {
		if (!this.#promptSubmissions.delete(id)) return;
		this.#ctx.getNativeBridge()?.forgetPrompt(id);
		this.#publishFailures();
		this.queueCheck();
	}

	clearAll(): PromptSubmissionFailure[] {
		const bridge = this.#ctx.getNativeBridge();
		for (const id of this.#promptSubmissions.keys()) bridge?.forgetPrompt(id);
		this.#promptSubmissions.clear();
		return [];
	}

	#publishFailures(): void {
		this.#ctx.onPromptFailures(
			[...this.#promptSubmissions.values()].flatMap(submission => (submission.failure ? [submission.failure] : [])),
		);
	}

	#diagnostics(): PromptRejection[] {
		const tsp = this.#ctx.getTsp();
		if (!tsp) return [];
		const generation = this.#ctx.state().generation;
		return semanticPromptRejections(
			tsp.snapshot().surfaces.filter(surface => this.#ctx.scope.isSurfaceAllowed(surface.open.id, generation)),
		);
	}

	#assertScope(submission: PromptSubmission): void {
		this.#ctx.scope.assertApplicationInput();
		const state = this.#ctx.state();
		if (
			this.#promptSubmissions.get(submission.id) !== submission ||
			state.generation !== submission.generation ||
			state.sessionId !== submission.sessionId
		) {
			throw new Error("The chat changed before its submitted message could be recovered.");
		}
		const tsp = this.#ctx.getTsp();
		if (!tsp || tsp.snapshot().epoch !== submission.epoch) {
			throw new Error("omp restarted before its submitted message could be recovered.");
		}
		submission.target.assertCurrent();
	}

	async begin(id: string, text: string, images = 0): Promise<PromptSubmission> {
		if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || this.#promptSubmissions.has(id)) throw new Error("This submission is already pending.");
		if (this.#promptSubmissions.size >= 128) throw new Error("Wait for omp to acknowledge its pending messages.");
		const bridge = this.#ctx.getNativeBridge();
		const state = this.#ctx.state();
		const sessionId = state.sessionId;
		const tsp = this.#ctx.getTsp();
		if (!bridge || !sessionId || !tsp) throw new Error("Wait for omp to connect before sending a message.");
		const generation = state.generation;
		const submission: PromptSubmission = {
			id,
			text,
			generation,
			sessionId,
			epoch: tsp.snapshot().epoch,
			target: tsp.pinEditor(surface => this.#ctx.scope.isSurfaceAllowed(surface, generation)),
			diagnostics: new Set(this.#diagnostics().map(diagnostic => diagnostic.key)),
			revision: this.#promptRevision,
			expected: [text],
			images,
			written: false,
			inputObserved: false,
			inputBeforeWrite: false,
			emptyResume: false,
		};
		this.#promptSubmissions.set(id, submission);
		try {
			const observed = await bridge.watchPrompt({ id, sessionId, text, ...(images > 0 ? { images } : {}) });
			this.#assertScope(submission);
			if (submission.inputBeforeWrite) throw new Error("omp received another input before this message could be written. Send it again.");
			submission.emptyResume = observed.emptyResume;
			return submission;
		} catch (error) {
			this.acknowledge(id);
			throw error;
		}
	}

	queueCheck(): void {
		if (this.#ctx.isClosing() || this.#promptSubmissions.size === 0) return;
		let pending = false;
		for (const submission of this.#promptSubmissions.values()) {
			if (submission.written && !submission.failure) {
				pending = true;
				break;
			}
		}
		if (!pending) return;
		this.#promptRecheck = true;
		if (this.#promptCheckQueued) return;
		this.#promptCheckQueued = true;
		void this.#ctx.scope.enqueueInput(async () => {
			while (this.#promptRecheck && !this.#ctx.isClosing()) {
				this.#promptRecheck = false;
				await this.#checkRejections();
			}
		}).catch(() => {
			// A room change or close invalidates recovery; neither proves that a prompt was rejected.
		}).finally(() => {
			this.#promptCheckQueued = false;
			if (this.#promptRecheck && !this.#ctx.isClosing()) this.queueCheck();
		});
	}

	async #checkRejections(): Promise<void> {
		const diagnostics = this.#diagnostics();
		if (!diagnostics.length) return;
		for (const submission of this.#promptSubmissions.values()) {
			const state = this.#ctx.state();
			const tsp = this.#ctx.getTsp();
			if (
				submission.generation !== state.generation ||
				submission.sessionId !== state.sessionId ||
				!tsp ||
				submission.epoch !== tsp.snapshot().epoch ||
				submission.target.ended()
			) {
				this.acknowledge(submission.id);
				continue;
			}
			if (!submission.written || submission.failure || this.#promptRevision <= submission.revision) continue;
			const diagnostic = diagnostics.find(candidate =>
				candidate.kind === "resume"
					? submission.emptyResume && (submission.text === "." || submission.text === "c")
					: submission.inputObserved && !submission.diagnostics.has(candidate.key),
			);
			if (!diagnostic) continue;
			this.#assertScope(submission);
			let cleared = false;
			let owned = false;
			try {
				const bridge = this.#ctx.getNativeBridge();
				if (!bridge) throw new Error("omp's editor could not be read.");
				const read = await bridge.editorDraft({ operation: "peek", sessionId: submission.sessionId });
				this.#assertScope(submission);
				if (read.error || read.text === null) throw new Error(read.error ?? "omp's editor could not be read.");
				const draftText = read.text;
				if (diagnostic.kind === "resume" && draftText !== "") continue;
				const matchesDraft = (candidate: PromptSubmission): boolean =>
					candidate.expected.includes(draftText) || expandedPromptTextMatches(draftText, candidate.text, candidate.images);
				let matching: PromptSubmission | undefined;
				let ambiguous = false;
				for (const candidate of this.#promptSubmissions.values()) {
					if (
						!candidate.written ||
						candidate.failure ||
						!candidate.inputObserved ||
						draftText === "" ||
						candidate.generation !== submission.generation ||
						candidate.sessionId !== submission.sessionId ||
						!matchesDraft(candidate)
					) {
						continue;
					}
					if (matching) {
						ambiguous = true;
						break;
					}
					matching = candidate;
				}
				if (matching && (ambiguous || matching !== submission)) continue;
				// An old diagnostic beside an empty editor does not prove ordinary input was rejected.
				if (diagnostic.kind === "preflight" && draftText === "") continue;
				if (draftText === "" && !read.imageChips) {
					owned = true;
					cleared = true;
				} else {
					if (!matchesDraft(submission)) throw new Error("omp's editor has newer text. It was left unchanged.");
					owned = true;
					const facts = this.#ctx.composerFacts();
					if (facts.text !== draftText) throw new Error("omp's semantic editor changed before recovery.");
					await tsp.editAndKeys(
						0,
						facts.text.length,
						"",
						0,
						"",
						() => this.#assertScope(submission),
						surface => this.#ctx.scope.isSurfaceAllowed(surface, submission.generation),
					);
					await tsp.waitFor(
						() => this.#ctx.composerFacts().text === "" && (facts.surfaceId ? tsp.imageCount(facts.surfaceId) : 0) === 0,
						() => this.#assertScope(submission),
						8000,
						"omp did not confirm that its rejected message cleared.",
					);
					cleared = true;
				}
			} catch {
				// A diagnostic without its exact restored draft cannot establish submission ownership.
				this.#assertScope(submission);
				this.#ctx.scope.editorTransferBlocked = "Restart omp to recover its uncertain editor before sending more text.";
				this.#ctx.onStopWithoutEditor();
			}
			if (!owned) continue;
			submission.failure = { id: submission.id, generation: submission.generation, diagnostic: diagnostic.text, cleared };
			this.#ctx.getNativeBridge()?.forgetPrompt(submission.id);
			if (!cleared) {
				this.#ctx.scope.editorTransferBlocked = "Restart omp to recover its rejected message before sending more text.";
				this.#ctx.onStopWithoutEditor();
			}
			this.#publishFailures();
			return;
		}
	}
}
