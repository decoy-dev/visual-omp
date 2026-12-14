import { describe, expect, it } from "vitest";
import { SessionScope } from "./host-scope";
import type { TspHostSnapshot, TspSurfaceSnapshot } from "@shared/tsp-host";
import type { TspSession } from "./tsp/session";

function createScope(overrides?: {
	closing?: boolean;
	hasPty?: boolean;
	hasWorktreeDecision?: boolean;
	generation?: number;
	sessionId?: string | null;
	phase?: "starting" | "connecting" | "live" | "restarting" | "exited";
	epoch?: number;
	lifecycle?: TspHostSnapshot["lifecycle"];
}) {
	const state = {
		closing: overrides?.closing ?? false,
		hasPty: overrides?.hasPty ?? true,
		hasWorktreeDecision: overrides?.hasWorktreeDecision ?? false,
		generation: overrides?.generation ?? 1,
		sessionId: overrides?.sessionId ?? "s1",
		phase: overrides?.phase ?? ("live" as const),
		epoch: overrides?.epoch ?? 1,
		lifecycle: overrides?.lifecycle ?? ("live" as const),
	};
	const fakeTsp = { snapshot: () => ({ epoch: state.epoch }) } as unknown as TspSession;
	const scope = new SessionScope({
		isClosing: () => state.closing,
		hasPty: () => state.hasPty,
		hasWorktreeDecision: () => state.hasWorktreeDecision,
		state: () => ({ generation: state.generation, sessionId: state.sessionId, phase: state.phase }),
		getTsp: () => fakeTsp,
		lifecycle: () => state.lifecycle,
	});
	return { scope, state };
}

describe("SessionScope", () => {
	it("tracks surface generation ownership and clears across non-initial generation transitions", () => {
		const { scope } = createScope();
		const s1 = { open: { id: "sf-1" }, sequence: 2 } as unknown as TspSurfaceSnapshot;
		const s0 = { open: { id: "sf-0" }, sequence: 0 } as unknown as TspSurfaceSnapshot;
		scope.applyGenerationSurfaces([s1, s0], 0, 1);
		expect(scope.surfaceGeneration("sf-1")).toBe(1);
		expect(scope.surfaceGeneration("sf-0")).toBeUndefined();
		expect(scope.isSurfaceAllowed("sf-1", 1)).toBe(true);
		expect(scope.isSurfaceAllowed("sf-1", 2)).toBe(false);

		scope.applyGenerationSurfaces([s1], 1, 2);
		expect(scope.surfaceGeneration("sf-1")).toBeUndefined();
		expect(() => scope.assertSurface("sf-1", 2)).toThrow("earlier session");
	});

	it("serializes queued work and isolates failures across input turns", async () => {
		const { scope } = createScope();
		const order: string[] = [];
		const gate = Promise.withResolvers<void>();

		const first = scope.enqueueInput(async () => {
			order.push("first-start");
			await gate.promise;
			order.push("first-fail");
			throw new Error("boom");
		});
		const second = scope.enqueueInput(async () => {
			order.push("second");
			return 42;
		});

		await Promise.resolve();
		expect(order).toEqual(["first-start"]);
		gate.resolve();
		await expect(first).rejects.toThrow("boom");
		await expect(second).resolves.toBe(42);
		expect(order).toEqual(["first-start", "first-fail", "second"]);
	});

	it("enforces closing, pty, epoch, generation, and worktree guards", async () => {
		const { scope, state } = createScope();
		scope.assertApplicationInput(true);
		scope.assertTspInput(1);
		scope.assertEpoch(1);
		expect(scope.scopeKey()).toBe("1\x00s1\x001");

		state.hasWorktreeDecision = true;
		expect(() => scope.assertApplicationInput(true)).toThrow("worktree");
		state.hasWorktreeDecision = false;

		state.epoch = 2;
		expect(() => scope.assertEpoch(1)).toThrow("restarted");
		state.epoch = 1;

		state.generation = 2;
		expect(() => scope.assertTspInput(1)).toThrow("not ready");
		state.generation = 1;

		state.closing = true;
		await expect(scope.enqueueInput(async () => "ok")).rejects.toThrow("closing");
	});
});
