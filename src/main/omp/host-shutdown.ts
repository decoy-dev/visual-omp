/**
 * ShutdownCoordinator: owns SessionHost closing stages, application-input draining,
 * worktree exit confirmation dialogs, and explicit user force-stop prompts.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { BrowserWindow, dialog, type MessageBoxOptions, type MessageBoxReturnValue } from "electron";
import type { IPty } from "node-pty";
import type { HostState, HostStopMode } from "@shared/ipc";
import { hookQuestions } from "@shared/tsp/hook-questions";
import { nodeHasLeft } from "@shared/tsp/dialogs";
import type { QuestionArbitrator } from "@shared/tsp/question-arbitrator";
import { composer, openOverlay, screenSurface } from "@shared/tsp/view-state";
import hostLabels from "../../shared/i18n/en/host.json";
import type { NativeBridge } from "./native-bridge";
import { TspInputStateError, type TspSession } from "./tsp/session";
import { worktreeExitConfirmation, type WorktreeExitConfirmation } from "./tsp/worktree";

const STOP_GRACE_MS = 4000;
const STOP_PROGRESS_MS = 15_000;
type ShutdownStage = "requested" | "acknowledged" | "teardown" | "cleanup";

export interface ShutdownContext {
	hostId: string;
	getPty: () => IPty | null;
	exitedPromise: () => Promise<void>;
	isEnded: () => boolean;
	state: () => Pick<HostState, "cwd" | "generation" | "phase">;
	getTsp: () => TspSession | null;
	questions: QuestionArbitrator;
	getNativeBridge: () => NativeBridge | null;
	inputTail: () => Promise<void>;
	writeInput: (data: string) => void;
	publishTsp: () => void;
	isVisible: () => boolean;
	stopFocusTimer: () => void;
	pollFocusNow: () => Promise<void>;
	onError: (message: string) => void;
}

export class ShutdownCoordinator {
	readonly #ctx: ShutdownContext;
	#closing = false;
	#stopping: Promise<void> | null = null;
	#stopWithoutEditor = false;
	#shutdownStage: ShutdownStage = "requested";
	#shutdownProgressAt = 0;
	#confirmingWorktree = false;
	#worktreeDecision: Promise<void> | null = null;
	#tspExitSurface: string | null = null;
	#tspShutdownScope: { generation: number; epoch: number } | null = null;

	constructor(ctx: ShutdownContext) {
		this.#ctx = ctx;
	}

	get closing(): boolean {
		return this.#closing;
	}

	get hasWorktreeDecision(): boolean {
		return this.#worktreeDecision !== null;
	}

	markStopWithoutEditor(): void {
		this.#stopWithoutEditor = true;
	}

	onOscProgramStatusNull(): void {
		if (this.#closing && this.#shutdownStage === "teardown") {
			this.#shutdownProgress("cleanup");
		}
	}

	onTspUpdate(reason: string, surface: string | undefined, closingNotice: boolean): void {
		if (this.#closing && ((reason === "close" && surface === this.#tspExitSurface) || closingNotice)) {
			this.#shutdownProgress("acknowledged");
		}
	}

	/** Closing cancels application input immediately. Only an explicit native decision can force-stop omp. */
	stop(mode: HostStopMode = "normal"): Promise<void> {
		const wasHidden = !this.#ctx.isVisible() && !this.#closing;
		this.#closing = true;
		this.#ctx.stopFocusTimer();
		if (wasHidden && !this.#ctx.isEnded() && this.#ctx.getPty() && this.#ctx.state().phase !== "exited") {
			void this.#ctx.pollFocusNow();
		}
		this.#stopWithoutEditor ||= mode === "editor-recovery";
		const tsp = this.#ctx.getTsp();
		if (tsp) {
			this.#tspShutdownScope ??= { generation: this.#ctx.state().generation, epoch: tsp.snapshot().epoch };
			this.#ctx.publishTsp();
		}
		this.#stopping ??= this.#stop().finally(() => {
			this.#stopping = null;
		});
		return this.#stopping;
	}

	async resolveWorktreeQuestion(): Promise<void> {
		const tsp = this.#ctx.getTsp();
		const generation = this.#ctx.state().generation;
		if (!tsp || !this.#closing || this.#tspShutdownScope?.generation !== generation || this.#tspShutdownScope.epoch !== tsp.snapshot().epoch) {
			return;
		}
		if (this.#worktreeDecision) return this.#worktreeDecision;
		const surfaces = tsp.snapshot().surfaces;
		const confirmation = worktreeExitConfirmation(surfaces);
		if (!confirmation) return;
		if (
			!this.#ctx.questions.canAnswerShutdown(
				{ hostId: this.#ctx.hostId, generation, epoch: tsp.snapshot().epoch },
				hookQuestions(surfaces, generation),
				confirmation.sf,
				confirmation.id,
			)
		) {
			return;
		}
		this.#worktreeDecision = this.#confirmTspWorktree(confirmation).finally(() => {
			this.#worktreeDecision = null;
		});
		return this.#worktreeDecision;
	}

	/** Closing owns only this exact exit confirm; ordinary hook input remains rejected. */
	async #confirmTspWorktree(confirmation: WorktreeExitConfirmation): Promise<void> {
		const session = this.#ctx.getTsp();
		if (!session) return;
		const epoch = session.snapshot().epoch;
		const generation = this.#ctx.state().generation;
		const pty = this.#ctx.getPty();
		const scope = { hostId: this.#ctx.hostId, generation, epoch };
		const current = () => {
			if (
				!this.#closing ||
				this.#ctx.getPty() !== pty ||
				this.#ctx.state().phase === "exited" ||
				session.snapshot().epoch !== epoch ||
				this.#ctx.state().generation !== generation
			) {
				return null;
			}
			const next = worktreeExitConfirmation(session.snapshot().surfaces);
			return next &&
				JSON.stringify(next) === JSON.stringify(confirmation) &&
				this.#ctx.questions.canAnswerShutdown(scope, hookQuestions(session.snapshot().surfaces, generation), confirmation.sf, confirmation.id)
				? next
				: null;
		};
		this.#confirmingWorktree = true;
		try {
			const result = await this.#messageBox({
				type: "warning",
				message: confirmation.title,
				detail: confirmation.detail,
				buttons: [hostLabels.keepWorktree, hostLabels.removeWorktree],
				defaultId: 0,
				cancelId: 0,
				noLink: true,
			});
			if (!current()) return;
			const event = result.response === 1 ? confirmation.remove : confirmation.keep;
			const answer =
				event.ev === "activate"
					? ({ kind: "choose", sf: confirmation.sf, id: confirmation.id, target: event.id, item: event.item } as const)
					: event.ev === "action"
						? ({ kind: "action", sf: confirmation.sf, id: confirmation.id, target: event.id, act: event.act } as const)
						: null;
			if (!answer) return;
			await session.answerHook(answer, () => {
				if (!current()) throw new TspInputStateError(hostLabels.worktreeQuestionUnresolved);
				this.#ctx.questions.answer(scope, hookQuestions(session.snapshot().surfaces, generation), confirmation.sf, confirmation.id, "shutdown");
			});
			this.#ctx.publishTsp();
			await Promise.race([
				this.#ctx.exitedPromise(),
				session.waitFor(
					() => nodeHasLeft(session.snapshot().surfaces, confirmation.sf, confirmation.id),
					() => {
						if (session.snapshot().epoch !== epoch || this.#ctx.state().generation !== generation) {
							throw new TspInputStateError(hostLabels.worktreeQuestionUnresolved);
						}
					},
					8000,
					hostLabels.worktreeQuestionUnresolved,
				),
			]);
		} finally {
			this.#shutdownProgressAt = Date.now();
			this.#confirmingWorktree = false;
		}
	}

	async #stop(): Promise<void> {
		const pty = this.#ctx.getPty();
		if (!pty || this.#ctx.state().phase === "exited") return;
		// A submission may be awaiting a native startup decision. It rejects when that decision
		// finishes because closing was set synchronously, before this drain.
		if (!(await this.#drainApplicationInput(pty))) return;
		const bridge = this.#ctx.getNativeBridge();
		const tsp = this.#ctx.getTsp();
		if (bridge?.snapshot.shutdown === "teardown" && !tsp?.availability().available) {
			this.#shutdownProgress("teardown");
		}
		let prepared = true;
		if (this.#shutdownStage === "requested" || this.#shutdownStage === "acknowledged") {
			try {
				await this.resolveWorktreeQuestion();
			} catch (error) {
				prepared = false;
				this.#ctx.onError(error instanceof Error ? error.message : String(error));
			}
		}
		if (this.#ctx.getPty() !== pty) return;
		let exitSent = false;
		let escapedOverlay: string | null = null;
		if (this.#stopWithoutEditor && prepared && this.#shutdownStage === "requested") {
			// SDK shutdown preserves upstream settled-boundary and worktree exit decisions. A kernel
			// signal also avoids Enter, but skips shutdown()'s owned-worktree planning.
			try {
				this.#ctx.getNativeBridge()?.requestShutdown();
			} catch (error) {
				this.#ctx.onError(error instanceof Error ? error.message : String(error));
			}
			// A missing/unresponsive bridge goes through the existing explicit native stop decision.
		}
		this.#shutdownProgressAt = Date.now();
		while (this.#ctx.getPty() === pty) {
			try {
				await this.resolveWorktreeQuestion();
			} catch (error) {
				this.#ctx.onError(error instanceof Error ? error.message : String(error));
			}
			if (this.#ctx.getPty() !== pty) return;
			const activeTsp = this.#ctx.getTsp();
			if (activeTsp && !this.#stopWithoutEditor && !exitSent && this.#shutdownStage === "requested") {
				const surfaces = activeTsp.snapshot().surfaces;
				const overlay = openOverlay(surfaces, true);
				const screen = screenSurface(surfaces);
				// Shutdown must never answer a hook through a second, raw-key route.
				if ((overlay || screen) && !activeTsp.hasHookDialog()) {
					const identity = overlay ? `${overlay.surface.open.id}:${overlay.node.id}` : (screen?.open.id ?? "");
					if (escapedOverlay !== identity) {
						escapedOverlay = identity;
						this.#ctx.writeInput("\x1b");
					}
				} else if (!activeTsp.hasHookDialog() && activeTsp.availability().available) {
					this.#tspExitSurface = composer(surfaces)?.surface.open.id ?? null;
					try {
						await activeTsp.submit("/exit");
						exitSent = true;
					} catch (error) {
						if (!(error instanceof TspInputStateError)) throw error;
						this.#tspExitSurface = null;
						// A new overlay or epoch invalidated the queued send. Continue through the
						// existing shutdown deadline and native force-stop decision.
					}
				}
			}
			const activeBridge = this.#ctx.getNativeBridge();
			if (activeBridge?.snapshot.shutdown === "teardown" && (exitSent || !activeTsp?.availability().available)) {
				this.#shutdownProgress("teardown");
			}
			if (this.#confirmingWorktree) this.#shutdownProgressAt = Date.now();
			const deadline = this.#shutdownStage === "requested" ? STOP_GRACE_MS : STOP_PROGRESS_MS;
			if (!this.#confirmingWorktree && Date.now() - this.#shutdownProgressAt >= deadline) {
				// Neither room closure nor a timeout proves worktree removal is finished. There
				// is deliberately no automatic kill, including after the semantic UI stops.
				if (await this.#offerShutdownEscape(pty)) return;
				this.#shutdownProgressAt = Date.now();
			}
			await Promise.race([this.#ctx.exitedPromise(), sleep(100)]);
		}
	}

	async #drainApplicationInput(pty: IPty): Promise<boolean> {
		const tail = this.#ctx.inputTail();
		let drained = false;
		void tail.then(() => {
			drained = true;
		});
		await Promise.resolve();
		let progressAt = Date.now();
		while (!drained && this.#ctx.getPty() === pty) {
			if (this.#confirmingWorktree) progressAt = Date.now();
			if (!this.#confirmingWorktree && Date.now() - progressAt >= STOP_GRACE_MS) {
				if (await this.#offerShutdownEscape(pty)) return false;
				progressAt = Date.now();
			}
			await Promise.race([tail, this.#ctx.exitedPromise(), sleep(100)]);
		}
		return drained && this.#ctx.getPty() === pty;
	}

	/** Returns true only after natural exit or the user's explicit, confirmed force-stop. */
	async #offerShutdownEscape(pty: IPty): Promise<boolean> {
		const { response } = await this.#messageBox({
			type: "warning",
			message: hostLabels.shutdownTitle,
			detail: `${this.#ctx.state().cwd}\n\n${hostLabels.shutdownStages[this.#shutdownStage]}`,
			buttons: [hostLabels.keepWaiting, hostLabels.stopNow],
			defaultId: 0,
			cancelId: 0,
			noLink: true,
		});
		if (this.#ctx.getPty() !== pty) return true;
		if (response !== 1) return false;
		pty.kill();
		const exited = await Promise.race([this.#ctx.exitedPromise().then(() => true), sleep(STOP_GRACE_MS, false)]);
		if (!exited) throw new Error(hostLabels.stopUnconfirmed);
		return true;
	}

	async #messageBox(options: MessageBoxOptions): Promise<MessageBoxReturnValue> {
		const abort = new AbortController();
		let settled = false;
		const exited = this.#ctx.exitedPromise().then(() => {
			if (!settled) abort.abort();
			return { response: options.cancelId ?? 0, checkboxChecked: false };
		});
		// A parent keeps macOS message boxes asynchronous and allows exit to dismiss them.
		const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find(window => !window.isDestroyed());
		try {
			const pending = parent
				? dialog.showMessageBox(parent, { ...options, signal: abort.signal })
				: dialog.showMessageBox({ ...options, signal: abort.signal });
			return await Promise.race([pending, exited]);
		} finally {
			settled = true;
			abort.abort();
		}
	}

	#shutdownProgress(stage: ShutdownStage): void {
		const order: ShutdownStage[] = ["requested", "acknowledged", "teardown", "cleanup"];
		if (order.indexOf(stage) <= order.indexOf(this.#shutdownStage)) return;
		this.#shutdownStage = stage;
		this.#shutdownProgressAt = Date.now();
	}
}
