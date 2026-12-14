import type { Worker, WorkerOptions } from "node:worker_threads";
import createMainDataWorker from "./main-data.worker?nodeWorker";
import { getMainDataRuntime, type MainDataRuntime, registerMainDataRuntime } from "./main-data-runtime";
import type { WorkerRequest, WorkerResponse } from "./main-data.worker";

const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const SPEND_RPC_TIMEOUT_MS = 120_000;

export interface WorkerLike {
	on(event: "message", listener: (value: unknown) => void): this;
	on(event: "error", listener: (error: Error) => void): this;
	on(event: "exit", listener: (code: number) => void): this;
	postMessage(value: unknown): void;
	terminate(): Promise<number>;
	unref(): void;
}

interface PendingCall {
	worker: WorkerLike;
	resolve(value: unknown): void;
	reject(error: Error): void;
	timer: ReturnType<typeof setTimeout>;
}

export interface MainDataWorkerController {
	readonly runtime: MainDataRuntime;
	stop(): Promise<void>;
	isRunning(): boolean;
}

/**
 * Persistent main-data worker client. Only this module imports `?nodeWorker`; callers access it
 * via `main-data-runtime.ts` so isolated bundles like `windows-tsp-ci.mjs` never pull in workers.
 */
export function createWorkerMainDataRuntime(
	spawnWorker: (options?: WorkerOptions) => WorkerLike = options => createMainDataWorker(options) as Worker,
): MainDataWorkerController {
	let worker: WorkerLike | null = null;
	let stopped = false;
	let nextId = 1;
	let stopPromise: Promise<void> | null = null;
	const pending = new Map<number, PendingCall>();

	const failAll = (reason: Error, targetWorker?: WorkerLike) => {
		for (const [id, entry] of pending) {
			if (targetWorker && entry.worker !== targetWorker) continue;
			clearTimeout(entry.timer);
			pending.delete(id);
			entry.reject(reason);
		}
	};

	const ensureWorker = (): WorkerLike => {
		if (stopped) throw new Error("Main data worker is stopped.");
		if (worker) return worker;
		const spawned = spawnWorker({ resourceLimits: { maxOldGenerationSizeMb: 512 } });
		spawned.unref();
		spawned.on("message", (raw: unknown) => {
			if (!raw || typeof raw !== "object") return;
			const message = raw as WorkerResponse;
			const entry = pending.get(message.id);
			if (!entry) return;
			clearTimeout(entry.timer);
			pending.delete(message.id);
			if (message.ok) {
				entry.resolve(message.result);
			} else {
				const err = new Error(message.error.message || "Main data worker failed.");
				if (message.error.name) err.name = message.error.name;
				if (message.error.code) (err as NodeJS.ErrnoException).code = message.error.code;
				entry.reject(err);
			}
		});
		spawned.on("error", error => {
			if (worker === spawned) worker = null;
			failAll(error instanceof Error ? error : new Error(String(error)), spawned);
		});
		spawned.on("exit", code => {
			if (worker === spawned) worker = null;
			failAll(new Error(`Main data worker exited with code ${code}.`), spawned);
		});
		worker = spawned;
		return spawned;
	};

	const call = <T>(op: WorkerRequest["op"], buildRequest: (id: number) => WorkerRequest, timeoutMs = DEFAULT_RPC_TIMEOUT_MS): Promise<T> => {
		if (stopped) return Promise.reject(new Error("Main data worker is stopped."));
		const id = nextId++;
		let target: WorkerLike;
		try {
			target = ensureWorker();
		} catch (error) {
			return Promise.reject(error instanceof Error ? error : new Error(String(error)));
		}
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				if (!pending.delete(id)) return;
				reject(new Error(`Main data worker timed out running ${op}.`));
			}, timeoutMs);
			timer.unref?.();
			pending.set(id, { worker: target, resolve: value => resolve(value as T), reject, timer });
			try {
				target.postMessage(buildRequest(id));
			} catch (error) {
				clearTimeout(timer);
				pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	};

	const runtime: MainDataRuntime = {
		readSessionRecaps: (file, sessionId) => call("readSessionRecaps", id => ({ id, op: "readSessionRecaps", payload: { file, sessionId } })),
		readPromptHistory: (file, sessionId) => call("readPromptHistory", id => ({ id, op: "readPromptHistory", payload: { file, sessionId } })),
		mnemopiScopes: options => call("mnemopiScopes", id => ({ id, op: "mnemopiScopes", payload: options })),
		listMnemopiEntries: (path, key, options) =>
			call("listMnemopiEntries", id => ({ id, op: "listMnemopiEntries", payload: { path, key, options } })),
		readMnemopiEntry: (path, ref) => call("readMnemopiEntry", id => ({ id, op: "readMnemopiEntry", payload: { path, ref } })),
		deleteMnemopiEntry: (path, ref) => call("deleteMnemopiEntry", id => ({ id, op: "deleteMnemopiEntry", payload: { path, ref } })),
		scanPhysicalSessions: root => call("scanPhysicalSessions", id => ({ id, op: "scanPhysicalSessions", payload: { root } })),
		readSessionSummary: file => call("readSessionSummary", id => ({ id, op: "readSessionSummary", payload: { file } })),
		resolveSessionFile: file => call("resolveSessionFile", id => ({ id, op: "resolveSessionFile", payload: { file } })),
		computeSpend: options => call("computeSpend", id => ({ id, op: "computeSpend", payload: options }), SPEND_RPC_TIMEOUT_MS),
	};

	const stop = (): Promise<void> => {
		if (stopPromise) return stopPromise;
		stopPromise = (async () => {
			stopped = true;
			failAll(new Error("Main data worker stopped."));
			const current = worker;
			worker = null;
			if (current) {
				try {
					await current.terminate();
				} catch {
					// Ignore termination failures if the worker already exited.
				}
			}
		})();
		return stopPromise;
	};

	return {
		runtime,
		stop,
		isRunning: () => worker !== null && !stopped,
	};
}

let activeController: MainDataWorkerController | null = null;

/** Register the persistent main-data worker runtime at Electron main startup. */
export function initMainDataWorker(): void {
	if (activeController) return;
	activeController = createWorkerMainDataRuntime();
	registerMainDataRuntime(activeController.runtime);
}

/** Terminate the persistent main-data worker cleanly before app quit. */
export async function stopMainDataWorker(): Promise<void> {
	const current = activeController;
	activeController = null;
	if (!current) return;
	if (getMainDataRuntime() === current.runtime) {
		registerMainDataRuntime(null);
	}
	await current.stop();
}
