/**
 * HostInputController: handles serialized TSP UI actions, hook question answers, prompt submits,
 * pastes, raw keys, editor transactions, and retained editor-restore transfers.
 */
import { randomUUID } from "node:crypto";
import type { HostState } from "@shared/ipc";
import { TSP_CLASSIC_ACTION_UNAVAILABLE, type TspEditorRestore } from "@shared/tsp-host";
import { TspRendererEvent } from "@shared/tsp-host.schema";
import { TspAdvisorAction } from "@shared/tsp/advisor.schema";
import { TspHookAnswer } from "@shared/tsp/dialogs.schema";
import { hookQuestions } from "@shared/tsp/hook-questions";
import { treeSelector, assertTreeEntry } from "@shared/tsp/tree-navigation";
import hostLabels from "../../shared/i18n/en/host.json";
import { afterOverlayReady, type ChatCompactionOverlay } from "./chat-compaction-overlay";
import type { SessionScope } from "./host-scope";
import type { ShutdownCoordinator } from "./host-shutdown";
import type { PromptSubmissionTracker } from "./host-submissions";
import type { HostTspController } from "./host-tsp";
import type { TspEditorTarget } from "./tsp/session";

export interface EditorInputTransaction {
	assertOpen(): void;
	/** Uses the held input lock; calling SessionHost.keys() inside a transaction would re-enter it. */
	keys(keys: string, expectedGhost?: string): Promise<void>;
	edit(from: number, to: number, text: string, cursor: number): Promise<void>;
}

interface EditorRestoreCapture {
	view: TspEditorRestore;
	generation: number;
	target: TspEditorTarget;
}

export interface HostInputContext {
	hostId: string;
	scope: SessionScope;
	tsp: HostTspController;
	submissions: PromptSubmissionTracker;
	shutdown: ShutdownCoordinator;
	compaction: ChatCompactionOverlay;
	state: () => HostState;
	writeInput: (data: string) => void;
	cancelQuestion: (generation: number, input: unknown, epoch: number) => Promise<void>;
	finishStartup: () => void;
}

export class HostInputController {
	readonly #ctx: HostInputContext;
	#editorRestore: EditorRestoreCapture | null = null;
	#tspPastesPending = 0;

	constructor(ctx: HostInputContext) {
		this.#ctx = ctx;
	}

	get editorRestoreView(): TspEditorRestore | null {
		return this.#editorRestore?.view ?? null;
	}

	/** Exact-transfer recovery gates composed input, while manual keys, recovery and Stop remain available. */
	setEditorTransferBlocked(reason: string | null): void {
		this.#ctx.scope.editorTransferBlocked = reason;
		if (this.#ctx.tsp.session) this.#ctx.tsp.publish();
	}

	/**
	 * Restart may dismiss menus, but never confirms their selected item or invents an action. Without a live semantic
	 * screen for the current generation (omp is between rooms, or its room closed and none replaced it), there is
	 * nothing to dismiss or type into: `false` tells the renderer to relaunch the saved chat instead.
	 */
	prepareRestart(generation: number, epoch?: number): Promise<boolean> {
		return this.#ctx.scope.enqueueInput(async () => {
			this.#ctx.scope.assertApplicationInput(true);
			const tsp = this.#ctx.tsp.session;
			if (!tsp || generation !== this.#ctx.state().generation) {
				throw new Error("omp screen: The session changed or its semantic UI is not ready.");
			}
			if (epoch === undefined || this.#ctx.tsp.tspSnapshot()?.lifecycle !== "live") return false;
			const assertCurrent = (): void => {
				this.#ctx.scope.assertTspInput(generation);
				this.#ctx.scope.assertEpoch(epoch);
			};
			assertCurrent();
			return tsp.prepareRestart(assertCurrent, surface => this.#ctx.scope.isSurfaceAllowed(surface, generation));
		});
	}

	tspEvent(generation: number, input: unknown, epoch = this.#ctx.tsp.session?.snapshot().epoch): Promise<void> {
		const parsed = TspRendererEvent.safeParse(input);
		if (!parsed.success) return Promise.reject(new Error("omp screen: Invalid or main-owned renderer event."));
		const event = parsed.data;
		const assertCurrent = (): void => {
			this.#ctx.scope.assertTspInput(generation);
			this.#ctx.scope.assertEpoch(epoch);
			if (["send", "edit", "undo"].includes(event.ev) && this.#ctx.scope.editorTransferBlocked) {
				throw new Error(`omp screen: ${this.#ctx.scope.editorTransferBlocked}`);
			}
			this.#ctx.scope.assertSurface(event.sf, generation);
			if (event.ev === "action" && this.#ctx.tsp.composerFacts().blockedBy === "approval") {
				throw new Error("omp screen: Answer the approval before changing omp settings.");
			}
		};
		return this.#ctx.scope.enqueueInput(async () => {
			assertCurrent();
			const tsp = this.#ctx.tsp.session;
			if (!tsp) throw new Error("omp screen: The session changed or its semantic UI is not ready.");
			await tsp.send(event, assertCurrent);
		});
	}

	/** Bind advisor file actions to the prepared scope at both serialized input boundaries. */
	tspAdvisor(generation: number, input: unknown, epoch: number): Promise<void> {
		const parsed = TspAdvisorAction.safeParse(input);
		if (!parsed.success) return Promise.reject(new Error("omp screen: Invalid advisor action."));
		const action = parsed.data;
		const assertCurrent = (): void => {
			this.#ctx.scope.assertTspInput(generation);
			this.#ctx.scope.assertEpoch(epoch);
			this.#ctx.scope.assertSurface(action.sf, generation);
			if (this.#ctx.scope.editorTransferBlocked) throw new Error(`omp screen: ${this.#ctx.scope.editorTransferBlocked}`);
			if (this.#ctx.tsp.composerFacts().blockedBy === "approval") {
				throw new Error("Answer the approval before applying advisor configuration.");
			}
		};
		return this.#ctx.scope.enqueueInput(async () => {
			assertCurrent();
			const tsp = this.#ctx.tsp.session;
			if (!tsp) throw new Error("omp screen: The session changed or its semantic UI is not ready.");
			await tsp.advisorAction(action, assertCurrent);
		});
	}

	/** Navigation never predicts row positions, and the protocol writer repeats every target check. */
	tspTreeActivate(generation: number, epoch: number, surfaceId: string, selectorId: string, entryId: string): Promise<void> {
		const assertCurrent = (): void => {
			this.#ctx.scope.assertTspInput(generation);
			const snapshot = this.#ctx.tsp.tspSnapshot();
			if (!snapshot) throw new Error("omp screen: The session changed or its semantic UI is not ready.");
			if (epoch !== snapshot.epoch) throw new Error("omp screen: The semantic screen restarted.");
			if (this.#ctx.scope.editorTransferBlocked) throw new Error(`omp screen: ${this.#ctx.scope.editorTransferBlocked}`);
			this.#ctx.scope.assertSurface(surfaceId, generation);
			const target = treeSelector(snapshot.surfaces);
			if (!target || target.surface.open.id !== surfaceId || target.node.id !== selectorId) {
				throw new Error("omp screen: The session tree selector changed. Open the tree again.");
			}
			assertTreeEntry(target.node, entryId);
		};
		return this.#ctx.scope.enqueueInput(async () => {
			assertCurrent();
			const tsp = this.#ctx.tsp.session;
			if (!tsp) throw new Error("omp screen: The session changed or its semantic UI is not ready.");
			await tsp.send({ ev: "activate", sf: surfaceId, id: selectorId, item: entryId }, assertCurrent);
		});
	}

	/** Local hook answers are arbitrated again inside both serialized input boundaries. */
	tspAnswer(generation: number, input: unknown, epoch: number): Promise<void> {
		const parsed = TspHookAnswer.safeParse(input);
		if (!parsed.success) return Promise.reject(new Error("omp screen: Invalid question answer."));
		const answer = parsed.data;
		return this.#ctx.scope.enqueueInput(async () => {
			this.#ctx.scope.assertTspInput(generation);
			const tsp = this.#ctx.tsp.session;
			if (!tsp) throw new Error("omp screen: The session changed or its semantic UI is not ready.");
			await tsp.answerHook(answer, (surfaceId, nodeId) => {
				this.#ctx.scope.assertTspInput(generation);
				const snapshot = this.#ctx.tsp.tspSnapshot();
				if (!snapshot) throw new Error("omp screen: The session changed or its semantic UI is not ready.");
				if (epoch !== snapshot.epoch) throw new Error("omp screen: The semantic screen restarted.");
				this.#ctx.scope.assertSurface(surfaceId, generation);
				if (this.#ctx.scope.editorTransferBlocked) throw new Error(`omp screen: ${this.#ctx.scope.editorTransferBlocked}`);
				this.#ctx.tsp.questions.answer({ hostId: this.#ctx.hostId, generation, epoch }, hookQuestions(snapshot.surfaces, generation), surfaceId, nodeId);
			});
			this.#ctx.tsp.publish();
		});
	}

	/**
	 * Submit `text` (and optional escaped image paths) through TSP.
	 * `steer` interrupts a running turn at the next safe point; `followUp` waits for the yield.
	 * A prompt waits until the overlay carries the compaction point for the session it goes to, and is refused
	 * if the chat moves to another session, generation or semantic screen meanwhile.
	 */
	submit(text: string, mode: "steer" | "followUp" = "steer", imagePaths?: string, submissionId?: string): Promise<void> {
		// A follow-up belongs to the editor text it was sent from, so the editor is pinned before any wait.
		let followUpSource: { target: TspEditorTarget; text: string } | null = null;
		const tsp = this.#ctx.tsp.session;
		if (tsp && mode === "followUp" && this.#tspPastesPending === 0) {
			const generation = this.#ctx.state().generation;
			try {
				followUpSource = {
					target: tsp.pinEditor(surface => this.#ctx.scope.isSurfaceAllowed(surface, generation)),
					text: this.#ctx.tsp.composerFacts().text,
				};
			} catch (error) {
				return Promise.reject(error);
			}
		}
		return afterOverlayReady(this.#ctx.compaction, () => this.#ctx.scope.scopeKey(), () => this.#submitNow(text, mode, followUpSource, imagePaths, submissionId));
	}

	#submitNow(
		text: string,
		mode: "steer" | "followUp",
		followUpSource: { target: TspEditorTarget; text: string } | null,
		imagePaths?: string,
		submissionId?: string,
	): Promise<void> {
		const generation = this.#ctx.state().generation;
		const epoch = this.#ctx.tsp.session?.snapshot().epoch;
		return this.#ctx.scope.enqueueInput(async () => {
			const assertCurrent = (): void => {
				this.#ctx.scope.assertTspInput(generation);
				this.#ctx.scope.assertEpoch(epoch);
				if (this.#ctx.scope.editorTransferBlocked) throw new Error(`omp screen: ${this.#ctx.scope.editorTransferBlocked}`);
				if (followUpSource) {
					followUpSource.target.assertCurrent();
					if (this.#ctx.tsp.composerFacts().text !== followUpSource.text) {
						throw new Error("omp screen: The editor changed before the follow-up could be written.");
					}
				}
			};
			assertCurrent();
			if (text.startsWith("/") && this.#ctx.tsp.composerFacts().blockedBy === "approval") {
				throw new Error("omp screen: Answer the approval before sending a command.");
			}
			const allowed = (surface: string) => this.#ctx.scope.isSurfaceAllowed(surface, generation);
			const submission = submissionId
				? await this.#ctx.submissions.begin(submissionId, text, imagePaths?.match(/(?:\\.|[^\s])+/g)?.length ?? 0)
				: null;
			try {
				assertCurrent();
				const tsp = this.#ctx.tsp.session;
				if (!tsp) throw new Error("omp screen: The session changed or its semantic UI is not ready.");
				if (submission) submission.written = true;
				if (imagePaths) {
					await tsp.submitImages(text, imagePaths, assertCurrent, allowed, prepared => {
						if (submission) submission.expected = [text, prepared];
					});
				} else if (mode === "followUp") {
					await tsp.followUp(text, assertCurrent, allowed);
				} else {
					await tsp.submit(text, assertCurrent, allowed);
				}
			} catch (error) {
				if (submission) this.#ctx.submissions.acknowledge(submission.id);
				throw error;
			}
			this.#ctx.finishStartup();
		});
	}

	/** Serialize a bracketed paste into the TSP editor while guarding follow-up ordering. */
	paste(text: string): Promise<void> {
		const tsp = this.#ctx.tsp.session;
		if (!tsp) return Promise.reject(new Error("omp is not running"));
		const generation = this.#ctx.state().generation;
		const epoch = tsp.snapshot().epoch;
		this.#tspPastesPending++;
		return this.#ctx.scope
			.enqueueInput(async () => {
				this.#ctx.scope.assertTspInput(generation);
				const activeTsp = this.#ctx.tsp.session;
				if (!activeTsp || epoch !== activeTsp.snapshot().epoch || !this.#ctx.tsp.tspSnapshot()?.availability.available) {
					throw new Error("omp screen: Close the open omp menu before pasting.");
				}
				if (this.#ctx.scope.editorTransferBlocked) throw new Error(`omp screen: ${this.#ctx.scope.editorTransferBlocked}`);
				await activeTsp.paste(
					text,
					() => {
						this.#ctx.scope.assertTspInput(generation);
						this.#ctx.scope.assertEpoch(epoch);
					},
					surface => this.#ctx.scope.isSurfaceAllowed(surface, generation),
				);
			})
			.catch(error => {
				this.#ctx.scope.editorTransferBlocked = "The paste did not finish. Restart omp before sending another message.";
				this.#ctx.tsp.publish();
				throw error;
			})
			.finally(() => {
				this.#tspPastesPending--;
			});
	}

	/** Hold the application input lock across one exact editor transfer and its verification. */
	withEditorInput<T>(operation: (input: EditorInputTransaction) => Promise<T>): Promise<T> {
		return this.#ctx.scope.enqueueInput(async () => {
			await this.#ctx.shutdown.resolveWorktreeQuestion();
			this.#ctx.scope.assertApplicationInput(true);
			if (this.#editorRestore) throw new Error("omp screen: Recover and acknowledge the restored message before another editor transfer.");
			const generation = this.#ctx.state().generation;
			const epoch = this.#ctx.tsp.session?.snapshot().epoch;
			let active = true;
			const assertOpen = (): void => {
				if (!active) throw new Error(hostLabels.editorTransactionClosed);
				this.#ctx.scope.assertTspInput(generation);
				this.#ctx.scope.assertEpoch(epoch);
			};
			const input: EditorInputTransaction = {
				assertOpen,
				edit: async (from, to, text, cursor) => {
					assertOpen();
					const tsp = this.#ctx.tsp.session;
					if (!tsp) throw new Error("omp screen: The session changed or its semantic UI is not ready.");
					await tsp.editAndKeys(from, to, text, cursor, "", assertOpen, surface => this.#ctx.scope.isSurfaceAllowed(surface, generation));
				},
				keys: async (keys, expectedGhost) => {
					assertOpen();
					const tsp = this.#ctx.tsp.session;
					if (!tsp) throw new Error("omp screen: The session changed or its semantic UI is not ready.");
					const before = this.#ctx.tsp.composerFacts();
					if (keys === "tab" && expectedGhost !== undefined && before.ghost !== expectedGhost) {
						throw new Error("omp screen: The offered suggestion changed before Tab.");
					}
					const target = tsp.pinEditor(surface => this.#ctx.scope.isSurfaceAllowed(surface, generation));
					if (tsp.hasHookDialog() || !before.sendable || before.blockedBy) {
						throw new Error("omp screen: Close the open omp menu before editing.");
					}
					this.#ctx.writeInput(keys === "tab" ? "\t" : keys === "escape" ? "\x1b" : keys);
					if (keys === "tab" && before.ghost) {
						await tsp.waitFor(
							() => this.#ctx.tsp.composerFacts().text !== before.text,
							() => {
								assertOpen();
								target.assertCurrent();
							},
							8000,
							"omp screen: omp did not accept the offered suggestion.",
						);
					}
				},
			};
			try {
				const result = await operation(input);
				assertOpen();
				return result;
			} finally {
				active = false;
			}
		});
	}

	/** The same retained transfer used by Escape also owns a tree-restored editor draft. */
	takeEditorRestore(generation: number, epoch: number, surfaceId: string, editorId: string, text: string): Promise<void> {
		return this.#ctx.scope.enqueueInput(async () => {
			this.#ctx.scope.assertTspInput(generation);
			this.#ctx.scope.assertEpoch(epoch);
			if (this.#editorRestore || this.#ctx.scope.editorTransferBlocked) {
				throw new Error("omp screen: Recover the previous editor transfer before restoring another message.");
			}
			const facts = this.#ctx.tsp.composerFacts();
			if (!facts.sendable || facts.blockedBy || facts.surfaceId !== surfaceId || facts.editorId !== editorId || facts.text !== text) {
				throw new Error("omp screen: The restored editor changed before its draft could be saved. It was left unchanged.");
			}
			if (!text) return;
			const tsp = this.#ctx.tsp.session;
			if (!tsp) throw new Error("omp screen: The session changed or its semantic UI is not ready.");
			const target = tsp.pinEditor(surface => surface === surfaceId && this.#ctx.scope.isSurfaceAllowed(surface, generation));
			await this.#captureEditorRestore(generation, target, text);
		});
	}

	async #captureEditorRestore(generation: number, target: TspEditorTarget, text: string): Promise<void> {
		const capture: EditorRestoreCapture = { view: { id: randomUUID(), hostId: this.#ctx.hostId, text, cleared: false, error: null }, generation, target };
		this.#editorRestore = capture;
		this.#ctx.scope.editorTransferBlocked = "Recover the restored message before sending more text to omp.";
		this.#ctx.tsp.publish();
		await this.#finishEditorRestore(capture);
	}

	ackEditorRestore(id: string): void {
		if (!this.#editorRestore || this.#editorRestore.view.id !== id) return;
		if (!this.#editorRestore.view.cleared) throw new Error("omp screen: Recover omp's editor before acknowledging the restored message.");
		this.#editorRestore = null;
		this.#ctx.scope.editorTransferBlocked = null;
		this.#ctx.tsp.publish();
	}

	retryEditorRestore(id: string): Promise<void> {
		const capture = this.#editorRestore;
		if (!capture || capture.view.id !== id) return Promise.resolve();
		if (this.#ctx.state().phase === "exited") {
			capture.view = { ...capture.view, cleared: true, error: "omp stopped. The restored message is saved in the app composer." };
			this.#ctx.tsp.publish();
			return Promise.resolve();
		}
		return this.#ctx.scope.enqueueInput(() => this.#finishEditorRestore(capture));
	}

	async #finishEditorRestore(capture: EditorRestoreCapture): Promise<void> {
		try {
			if (capture.view.cleared) return;
			if (capture.target.ended()) {
				capture.view = { ...capture.view, cleared: true, error: "The original editor closed. The restored message is saved in the app composer." };
				return;
			}
			capture.target.assertCurrent();
			const assertCurrent = () => {
				this.#ctx.scope.assertTspInput(capture.generation);
				capture.target.assertCurrent();
			};
			const facts = this.#ctx.tsp.composerFacts();
			if (facts.surfaceId !== capture.target.surfaceId || facts.editorId !== capture.target.editorId) throw new Error("The original editor changed.");
			const tsp = this.#ctx.tsp.session;
			if (!tsp) throw new Error("omp screen: The session changed or its semantic UI is not ready.");
			if (facts.text) {
				if (facts.text !== capture.view.text) throw new Error("omp's editor contains newer text. It was left unchanged.");
				await tsp.editAndKeys(0, facts.text.length, "", 0, "", assertCurrent, surface => surface === capture.target.surfaceId);
			}
			await tsp.waitFor(() => this.#ctx.tsp.composerFacts().text === "", assertCurrent, 8000, "omp did not confirm that its restored editor cleared.");
			capture.view = { ...capture.view, cleared: true, error: null };
		} catch (error) {
			capture.view = { ...capture.view, error: error instanceof Error ? error.message : String(error) };
			throw new Error(`omp screen: The restored message is saved. Retry editor recovery. ${capture.view.error}`);
		} finally {
			this.#ctx.tsp.publish();
		}
	}

	keys(keys: string, generation?: number, epoch?: number): Promise<void> {
		if (keys === "escape" || keys === "\x1b") {
			const snapshot = this.#ctx.tsp.tspSnapshot();
			const dialogs = snapshot ? hookQuestions(snapshot.surfaces, this.#ctx.state().generation) : [];
			const [target] = dialogs;
			if (dialogs.length) {
				if (generation === undefined || epoch === undefined || dialogs.length !== 1 || !target) {
					return Promise.reject(new Error("omp screen: The current question is ambiguous."));
				}
				return this.#ctx.cancelQuestion(generation, { kind: "cancel", sf: target.surfaceId, id: target.nodeId }, epoch);
			}
		}
		return this.#ctx.scope.enqueueInput(async () => {
			if (generation === undefined || epoch === undefined) throw new Error(TSP_CLASSIC_ACTION_UNAVAILABLE);
			this.#ctx.scope.assertTspInput(generation);
			const tsp = this.#ctx.tsp.session;
			if (!tsp) throw new Error("omp screen: The session changed or its semantic UI is not ready.");
			this.#ctx.scope.assertEpoch(epoch);
			if (tsp.hasHookDialog()) {
				throw new Error("omp screen: Answer or cancel this question using its controls. Raw keys are unavailable while a question is open.");
			}
			if (this.#editorRestore) {
				await this.#finishEditorRestore(this.#editorRestore);
				return;
			}
			const before = this.#ctx.tsp.composerFacts();
			const target = before.queued.length ? tsp.pinEditor(surface => this.#ctx.scope.isSurfaceAllowed(surface, generation)) : null;
			if (keys === "undo" || keys === "\x1a") {
				if (!before.sendable || !before.surfaceId || !before.editorId || before.blockedBy) {
					throw new Error("omp screen: Close the open omp menu before undoing an edit.");
				}
				await tsp.send({ ev: "undo", sf: before.surfaceId, id: before.editorId }, () => {
					this.#ctx.scope.assertTspInput(generation);
					this.#ctx.scope.assertEpoch(epoch);
				});
				return;
			}
			this.#ctx.writeInput(keys === "escape" ? "\x1b" : keys === "tab" ? "\t" : keys);
			if ((keys === "escape" || keys === "\x1b") && before.queued.length > 0 && target) {
				const assertCurrent = () => {
					target.assertCurrent();
					this.#ctx.scope.assertTspInput(generation);
					this.#ctx.scope.assertEpoch(epoch);
					const current = this.#ctx.tsp.composerFacts();
					if (current.surfaceId !== target.surfaceId || current.editorId !== target.editorId) throw new Error("omp screen: The original editor changed.");
				};
				await tsp.waitFor(
					() => {
						const facts = this.#ctx.tsp.composerFacts();
						return facts.queued.length === 0 && !!facts.text && facts.sendable;
					},
					assertCurrent,
					8000,
					"omp screen: omp did not return the queued text to its editor.",
				);
				const facts = this.#ctx.tsp.composerFacts();
				if (this.#ctx.scope.editorTransferBlocked) throw new Error(`omp screen: ${this.#ctx.scope.editorTransferBlocked}`);
				await this.#captureEditorRestore(generation, target, facts.text);
			}
		});
	}
}
