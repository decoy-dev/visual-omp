import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

vi.mock("./main-data.worker?nodeWorker", () => ({
	default: vi.fn(),
}));

import { createWorkerMainDataRuntime, type WorkerLike } from "./main-data-client";
import type { WorkerRequest, WorkerResponse } from "./main-data.worker";

class FakeWorker implements WorkerLike {
	#events = new EventEmitter();
	unref = vi.fn();
	terminate = vi.fn(async () => 0);
	sent: WorkerRequest[] = [];
	handler?: (req: WorkerRequest) => void;

	on(event: "message", listener: (value: unknown) => void): this;
	on(event: "error", listener: (error: Error) => void): this;
	on(event: "exit", listener: (code: number) => void): this;
	on(event: string, listener: ((value: unknown) => void) | ((error: Error) => void) | ((code: number) => void)): this {
		this.#events.on(event, listener as () => void);
		return this;
	}

	emit(event: "message", value: unknown): boolean;
	emit(event: "error", error: Error): boolean;
	emit(event: "exit", code: number): boolean;
	emit(event: string, value?: unknown): boolean {
		return this.#events.emit(event, value);
	}

	postMessage(value: unknown): void {
		const req = value as WorkerRequest;
		this.sent.push(req);
		this.handler?.(req);
	}

	reply(response: WorkerResponse): void {
		this.emit("message", response);
	}
}

describe("createWorkerMainDataRuntime (A-46)", () => {
	it("spawns lazily, unrefs worker, multiplexes concurrent RPCs, and preserves errors", async () => {
		const workers: FakeWorker[] = [];
		const controller = createWorkerMainDataRuntime(() => {
			const w = new FakeWorker();
			workers.push(w);
			return w;
		});

		expect(workers).toHaveLength(0);
		expect(controller.isRunning()).toBe(false);

		const p1 = controller.runtime.readSessionRecaps("/h.db", "s1");
		const p2 = controller.runtime.readPromptHistory("/h.db", "s2");
		const p3 = controller.runtime.readMnemopiEntry("/m.db", { backend: "mnemopi", key: "default", kind: "working", item: "missing" });

		expect(workers).toHaveLength(1);
		const w = workers[0]!;
		expect(w.unref).toHaveBeenCalledOnce();
		expect(controller.isRunning()).toBe(true);
		expect(w.sent).toHaveLength(3);

		// Respond out of order and preserve Error fields on failure.
		w.reply({ id: w.sent[1]!.id, ok: true, result: [{ text: "hello", timestamp: 123 }] });
		w.reply({ id: w.sent[2]!.id, ok: false, error: { name: "NotFoundError", message: "Memory not found", code: "ENOENT" } });
		w.reply({ id: w.sent[0]!.id, ok: true, result: [] });

		expect(await p1).toEqual([]);
		expect(await p2).toEqual([{ text: "hello", timestamp: 123 }]);
		await expect(p3).rejects.toMatchObject({
			name: "NotFoundError",
			message: "Memory not found",
			code: "ENOENT",
		});
	});

	it("recovers cleanly after worker exit and shuts down idempotently", async () => {
		const workers: FakeWorker[] = [];
		const controller = createWorkerMainDataRuntime(() => {
			const w = new FakeWorker();
			workers.push(w);
			return w;
		});

		const pendingBeforeCrash = controller.runtime.scanPhysicalSessions("/sessions");
		expect(workers).toHaveLength(1);
		workers[0]!.emit("exit", 1);

		await expect(pendingBeforeCrash).rejects.toThrow("exited with code 1");
		expect(controller.isRunning()).toBe(false);

		// Subsequent request spawns a fresh worker.
		const nextReq = controller.runtime.resolveSessionFile("/sessions/a.jsonl");
		expect(workers).toHaveLength(2);
		workers[1]!.reply({ id: workers[1]!.sent[0]!.id, ok: true, result: "/sessions/b.jsonl" });
		expect(await nextReq).toBe("/sessions/b.jsonl");

		const inFlightAtStop = controller.runtime.mnemopiScopes({ dbPath: "/m.db", bank: null, knownCwds: [], active: true });
		await Promise.all([controller.stop(), controller.stop()]);
		await expect(inFlightAtStop).rejects.toThrow("stopped");
		expect(workers[1]!.terminate).toHaveBeenCalledOnce();
		expect(controller.isRunning()).toBe(false);
		await expect(controller.runtime.readSessionSummary("/sessions/a.jsonl")).rejects.toThrow("stopped");
	});

	it("scopes error and exit cleanup to the emitting worker so delayed exits cannot fail replacement worker RPCs", async () => {
		const workers: FakeWorker[] = [];
		const controller = createWorkerMainDataRuntime(() => {
			const w = new FakeWorker();
			workers.push(w);
			return w;
		});

		const firstReq = controller.runtime.readPromptHistory("/h.db", "s1");
		expect(workers).toHaveLength(1);

		workers[0]!.emit("error", new Error("boom"));
		await expect(firstReq).rejects.toThrow("boom");

		const replacementReq = controller.runtime.readPromptHistory("/h.db", "s2");
		expect(workers).toHaveLength(2);

		// Delayed exit from worker[0] must not reject worker[1]'s pending call.
		workers[0]!.emit("exit", 1);
		workers[1]!.reply({ id: workers[1]!.sent[0]!.id, ok: true, result: [{ text: "survived", timestamp: 456 }] });
		expect(await replacementReq).toEqual([{ text: "survived", timestamp: 456 }]);
	});
});
