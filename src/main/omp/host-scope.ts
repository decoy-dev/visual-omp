/**
 * SessionScope: owns the serialized application-input queue, TSP surface generation ownership map,
 * editor transfer block flag, and scope validation guards shared across SessionHost collaborators.
 */
import type { HostState } from "@shared/ipc";
import type { TspHostSnapshot, TspSurfaceSnapshot } from "@shared/tsp-host";
import hostLabels from "../../shared/i18n/en/host.json";
import type { TspSession } from "./tsp/session";

export interface ScopeContext {
	isClosing: () => boolean;
	hasPty: () => boolean;
	hasWorktreeDecision: () => boolean;
	state: () => Pick<HostState, "generation" | "sessionId" | "phase">;
	getTsp: () => TspSession | null;
	lifecycle: () => TspHostSnapshot["lifecycle"] | undefined;
}

export class SessionScope {
	readonly #ctx: ScopeContext;
	#inputTail: Promise<void> = Promise.resolve();
	#tspSurfaceGenerations = new Map<string, number>();
	#editorTransferBlocked: string | null = null;

	constructor(ctx: ScopeContext) {
		this.#ctx = ctx;
	}

	get inputTail(): Promise<void> {
		return this.#inputTail;
	}

	get editorTransferBlocked(): string | null {
		return this.#editorTransferBlocked;
	}

	set editorTransferBlocked(reason: string | null) {
		this.#editorTransferBlocked = reason;
	}

	surfaceGeneration(surfaceId: string): number | undefined {
		return this.#tspSurfaceGenerations.get(surfaceId);
	}

	setSurfaceGeneration(surfaceId: string, generation: number): void {
		this.#tspSurfaceGenerations.set(surfaceId, generation);
	}

	clearSurfaces(): void {
		this.#tspSurfaceGenerations.clear();
	}

	isSurfaceAllowed(surfaceId: string, generation: number): boolean {
		return this.#tspSurfaceGenerations.get(surfaceId) === generation;
	}

	applyGenerationSurfaces(surfaces: readonly TspSurfaceSnapshot[], previousGeneration: number, nextGeneration: number): void {
		if (previousGeneration === 0) {
			for (const surface of surfaces) {
				if (surface.sequence > 0) this.#tspSurfaceGenerations.set(surface.open.id, nextGeneration);
			}
		} else {
			this.#tspSurfaceGenerations.clear();
		}
	}

	assertApplicationInput(afterPreflight = false): void {
		if (this.#ctx.isClosing()) throw new Error(hostLabels.closingInput);
		if (!this.#ctx.hasPty()) throw new Error("omp is not running");
		if (afterPreflight && this.#ctx.hasWorktreeDecision()) throw new Error(hostLabels.worktreeQuestionUnresolved);
	}

	enqueueInput<T>(work: () => Promise<T>): Promise<T> {
		try {
			this.assertApplicationInput();
		} catch (error) {
			return Promise.reject(error);
		}
		const pending = this.#inputTail.then(async () => {
			this.assertApplicationInput();
			return work();
		});
		this.#inputTail = pending.then(() => undefined, () => undefined);
		return pending;
	}

	assertTspInput(generation: number): void {
		this.assertApplicationInput(true);
		const tsp = this.#ctx.getTsp();
		if (!tsp || generation !== this.#ctx.state().generation || this.#ctx.lifecycle() !== "live") {
			throw new Error("omp screen: The session changed or its semantic UI is not ready.");
		}
	}

	assertEpoch(epoch: number | undefined, message = "omp screen: The semantic screen restarted."): void {
		if (epoch !== this.#ctx.getTsp()?.snapshot().epoch) {
			throw new Error(message);
		}
	}

	assertSurface(surfaceId: string, generation: number): void {
		if (!this.isSurfaceAllowed(surfaceId, generation)) {
			throw new Error("omp screen: The target surface belongs to an earlier session.");
		}
	}

	scopeKey(): string {
		const state = this.#ctx.state();
		return `${state.generation}\0${state.sessionId}\0${this.#ctx.getTsp()?.snapshot().epoch}`;
	}
}
