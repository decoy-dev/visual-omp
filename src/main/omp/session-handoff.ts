import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, mkdir, open, readFile, realpath, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { assertWorktreeNotRemoving, hasActiveWorktreeRemovals, resolveWorktreeKeys, sameCanonicalPath, worktreePathKey } from "../git/worktree-guard";
import { listHosts } from "./host";
import { sessionOwnership } from "./elsewhere";
import { rpcRequests, RpcTerminationError } from "./rpc";
import { resolveSessionFile, sessionSummary } from "./sessions";

const HANDOFF_TIMEOUT_MS = 10 * 60 * 1000;
const Identity = z.object({ sessionFile: z.string().min(1), sessionId: z.string().min(1) });
const Header = z.object({ type: z.literal("session"), id: z.string().min(1), cwd: z.string().min(1) });
const Compaction = z.object({
	type: z.literal("compaction"), id: z.string().min(1), timestamp: z.string(),
	method: z.string().optional(), summary: z.string().min(1),
});
type Journal = {
	header: z.infer<typeof Header> | null;
	ids: Set<string>;
	byId: Map<string, z.infer<typeof Compaction>>;
	newest: z.infer<typeof Compaction> | null;
};

/** Keep only compaction identities and entries while streaming a potentially large chat. */
async function readJournal(file: string, signal?: AbortSignal): Promise<Journal> {
	const result: Journal = { header: null, ids: new Set(), byId: new Map(), newest: null };
	const stream = createReadStream(file, { encoding: "utf8", signal });
	let pending = "";
	for await (const chunk of stream) {
		pending += chunk;
		let start = 0, end: number;
		while ((end = pending.indexOf("\n", start)) !== -1) {
			const line = pending.slice(start, end);
			start = end + 1;
			if (!line.trim()) continue;
			const entry: unknown = JSON.parse(line);
			if (!entry || typeof entry !== "object" || !("type" in entry)) continue;
			if (entry.type === "session") result.header = Header.parse(entry);
			if (entry.type === "compaction") {
				const parsed = Compaction.parse(entry);
				result.newest = parsed;
				result.ids.add(parsed.id);
				result.byId.set(parsed.id, parsed);
			}
		}
		pending = pending.slice(start);
	}
	if (pending.trim()) throw new Error("This saved chat has an unfinished journal entry. Wait before creating its handoff.");
	return result;
}

const artifactWriteLocks = new Map<string, Promise<void>>();

/** Serialize artifact publication per canonical source file so concurrent exports never race on the same path. */
async function withArtifactWriteLock<T>(source: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
	const canonical = await realpath(source).catch(() => source);
	const key = worktreePathKey(canonical);
	const previous = artifactWriteLocks.get(key) ?? Promise.resolve();
	let release!: () => void;
	const current = new Promise<void>(done => { release = done; });
	const tail = previous.catch(() => {}).then(() => current);
	artifactWriteLocks.set(key, tail);
	void tail.finally(() => {
		if (artifactWriteLocks.get(key) === tail) artifactWriteLocks.delete(key);
	});
	try {
		await waitForTurn(previous, signal);
		signal?.throwIfAborted();
		return await fn();
	} finally {
		release();
	}
}

async function waitForTurn(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
	if (!signal) {
		await previous.catch(() => {});
		return;
	}
	signal.throwIfAborted();
	await new Promise<void>((resolveTurn, rejectTurn) => {
		const onAbort = () => rejectTurn(signal.reason ?? new DOMException("Aborted", "AbortError"));
		signal.addEventListener("abort", onAbort, { once: true });
		previous.catch(() => {}).then(() => {
			signal.removeEventListener("abort", onAbort);
			resolveTurn();
		});
	});
}

const LINK_FALLBACK_CODES = new Set(["EPERM", "ENOTSUP", "ENOSYS", "EXDEV"]);

/** Write a validated handoff summary under the chat's artifact folder without overwriting differing content. */
async function writeHandoffFile(source: string, entry: z.infer<typeof Compaction>, signal?: AbortSignal): Promise<{ file: string }> {
	const timestamp = new Date(entry.timestamp);
	if (!Number.isFinite(timestamp.getTime())) throw new Error("omp's committed handoff has no valid timestamp.");
	const artifacts = source.slice(0, -".jsonl".length);
	const stamp = timestamp.toISOString().replace(/[:.]/g, "-");
	const baseFile = join(artifacts, `handoff-${stamp}.md`);
	return withArtifactWriteLock(source, signal, async () => {
		signal?.throwIfAborted();
		await mkdir(artifacts, { recursive: true });
		signal?.throwIfAborted();
		const staging = join(artifacts, `.handoff-${process.pid}-${randomUUID()}.tmp`);
		const handle = await open(staging, "wx");
		try {
			await handle.writeFile(entry.summary, { encoding: "utf8", signal });
			signal?.throwIfAborted();
		} catch (error) {
			await handle.close().catch(() => {});
			await unlink(staging).catch(() => {});
			throw error;
		}
		await handle.close();

		const publish = async (target: string): Promise<boolean> => {
			signal?.throwIfAborted();
			try {
				await link(staging, target);
				return true;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === "EEXIST") return false;
				if (!code || !LINK_FALLBACK_CODES.has(code)) throw error;
			}
			let output: Awaited<ReturnType<typeof open>>;
			try {
				output = await open(target, "wx");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
				throw error;
			}
			try {
				await output.writeFile(entry.summary, { encoding: "utf8", signal });
				signal?.throwIfAborted();
			} catch (error) {
				await output.close().catch(() => {});
				await unlink(target).catch(() => {});
				throw error;
			}
			await output.close();
			return true;
		};

		try {
			if (await publish(baseFile)) return { file: baseFile };
			const existing = await readFile(baseFile, "utf8").catch(() => null);
			if (existing === entry.summary) return { file: baseFile };
			const safeId = entry.id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40) || "entry";
			const altFile = join(artifacts, `handoff-${stamp}-${safeId}.md`);
			if (await publish(altFile)) return { file: altFile };
			const existingAlt = await readFile(altFile, "utf8").catch(() => null);
			if (existingAlt === entry.summary) return { file: altFile };
			throw new Error("A different handoff file already exists for this entry.");
		} finally {
			await unlink(staging).catch(() => {});
		}
	});
}

/** Resume the exact saved source, let omp commit its handoff, then export that committed summary. */
async function createHandoffArtifact(input: string, folder: string, focus: string, signal: AbortSignal): Promise<{ file: string }> {
	signal.throwIfAborted();
	const source = resolve(input);
	if (!source.endsWith(".jsonl")) throw new Error("Choose a saved chat file to create its handoff.");
	if (resolve(await resolveSessionFile(source)) !== source) {
		throw new Error("This saved chat has continued in another file. Reopen its latest saved chat before creating a handoff.");
	}
	const summary = await sessionSummary(source);
	if (!summary || resolve(summary.file) !== source || resolve(summary.cwd) !== resolve(folder)) {
		throw new Error("This saved chat or its working folder has changed. Reopen it before creating a handoff.");
	}
	if (listHosts().some(host => host.sessionFile !== null && resolve(host.sessionFile) === source && host.phase !== "exited") ||
		(await sessionOwnership([source])).get(source) !== "free") {
		throw new Error("This chat may be running in omp. Stop it before creating a handoff from its saved file.");
	}
	const before = await readJournal(source, signal);
	if (before.header?.id !== summary.id || resolve(before.header.cwd) !== resolve(folder)) {
		throw new Error("The saved chat identity changed before its handoff could start.");
	}
	const validateIdentity = (data: unknown) => {
		const state = Identity.parse(data);
		if (resolve(state.sessionFile) !== source || state.sessionId !== summary.id) {
			throw new Error("omp opened a different chat. A handoff from another saved file cannot be used.");
		}
	};
	signal.throwIfAborted();
	await rpcRequests(folder, [
		{ type: "get_state", validate: validateIdentity },
		{ type: "handoff", params: { customInstructions: focus }, validate: data => {
			if (!data || typeof data !== "object") throw new Error("omp cancelled the handoff before committing its summary.");
		} },
		{ type: "get_state", validate: validateIdentity },
	], {
		flags: ["--resume", source, "--no-tools", "--no-lsp", "--no-extensions", "--no-skills", "--no-rules", "--no-context-files", "--no-title"],
		timeoutMs: HANDOFF_TIMEOUT_MS, waitForExit: true, signal,
		messages: {
			timeout: "omp did not finish the handoff within ten minutes.",
			exited: "omp stopped before it confirmed the handoff.",
			failed: "omp could not create the handoff.",
		},
	});
	signal.throwIfAborted();
	const after = await readJournal(source, signal);
	if (after.header?.id !== summary.id || resolve(after.header.cwd) !== resolve(folder)) {
		throw new Error("The saved source changed while omp created its handoff. No handoff file was exported.");
	}
	const entry = after.newest;
	const newIds = [...after.ids].filter(id => !before.ids.has(id));
	if (!entry || entry.method !== "handoff" || before.ids.has(entry.id) || newIds.length !== 1) {
		throw new Error("omp did not commit a new handoff summary to this saved chat. No handoff file was exported.");
	}
	return writeHandoffFile(source, entry, signal);
}

/** Export a handoff compaction entry that omp already committed to an active or saved session file. */
export async function exportCommittedHandoff(input: string, folder: string, entryId: string): Promise<{ file: string }> {
	if (typeof entryId !== "string" || !entryId.trim() || entryId.length > 200) {
		throw new Error("Choose a valid handoff entry to export.");
	}
	const source = resolve(input);
	if (!source.endsWith(".jsonl")) throw new Error("Choose a saved chat file to export its handoff.");
	const summary = await sessionSummary(source);
	if (!summary || !(await sameCanonicalPath(summary.file, source)) || !(await sameCanonicalPath(summary.cwd, folder))) {
		throw new Error("This chat or its working folder has changed. Reopen it before exporting a handoff.");
	}
	const canonicalSource = resolve(summary.file);
	if (!canonicalSource.endsWith(".jsonl")) throw new Error("Choose a saved chat file to export its handoff.");
	let entry: z.infer<typeof Compaction> | undefined;
	for (let attempt = 0; attempt < 4; attempt++) {
		try {
			const journal = await readJournal(canonicalSource);
			if (journal.header?.id !== summary.id || !(await sameCanonicalPath(journal.header.cwd, folder))) {
				throw new Error("The chat identity changed before its handoff could be exported.");
			}
			entry = journal.byId.get(entryId);
			if (entry) break;
		} catch (error) {
			if (attempt === 3 || !(error instanceof Error) || !error.message.includes("unfinished journal entry")) throw error;
		}
		if (attempt < 3) await new Promise(done => setTimeout(done, 150));
	}
	if (!entry || entry.method !== "handoff") {
		throw new Error("omp did not commit that handoff summary to this chat.");
	}
	return writeHandoffFile(canonicalSource, entry);
}

type Operation = { controller: AbortController; stopped: Promise<void>; failure: RpcTerminationError | null; source: string; folder: string };

/** Operation ids reserve cancellation before asynchronous source checks or process startup. */
export class SavedSessionHandoffService {
	#operations = new Map<string, Operation>();
	#used = new Map<string, NodeJS.Timeout>();
	#sources = new Set<string>();
	#closed = false;

	constructor(private readonly run = createHandoffArtifact) {}

	#remember(id: string): void {
		if (this.#used.has(id)) return;
		this.#used.set(id, setTimeout(() => this.#used.delete(id), HANDOFF_TIMEOUT_MS).unref());
	}

	#release(id: string, operation: Operation): void {
		this.#operations.delete(id);
		this.#sources.delete(operation.source);
		this.#remember(id);
	}

	#stop(id: string, operation: Operation): Promise<void> {
		if (operation.failure) {
			const failure = operation.failure;
			operation.failure = null;
			operation.stopped = failure.retryTermination().then(() => this.#release(id, operation), error => {
				operation.failure = error instanceof RpcTerminationError ? error : failure;
				throw error;
			});
		}
		return operation.stopped;
	}

	handoff(operationId: string, file: string, folder: string, focus: string): Promise<{ file: string }> {
		if (!operationId || operationId.length > 200) return Promise.reject(new Error("The handoff operation id is invalid."));
		if (this.#closed) return Promise.reject(new Error("visual-omp is closing. The handoff was not started."));
		if (this.#operations.has(operationId) || this.#used.has(operationId)) {
			return Promise.reject(new DOMException("This handoff was cancelled or already started.", "AbortError"));
		}
		const source = resolve(file);
		if (this.#sources.has(source)) return Promise.reject(new Error("A handoff is already being created for this saved chat."));
		try {
			assertWorktreeNotRemoving([worktreePathKey(folder)]);
		} catch (error) {
			return Promise.reject(error);
		}
		const controller = new AbortController();
		const operation: Operation = { controller, stopped: Promise.resolve(), failure: null, source, folder: resolve(folder) };
		this.#sources.add(source);
		// The microtask makes the operation visible before any work can observe cancellation.
		// If a symlink alias starts during an active removal, registering before realpath fails closed on both sides.
		const result = Promise.resolve().then(() => {
			controller.signal.throwIfAborted();
			if (!hasActiveWorktreeRemovals()) return this.run(source, folder, focus, controller.signal);
			return resolveWorktreeKeys(folder).then(folderKeys => {
				assertWorktreeNotRemoving(folderKeys);
				controller.signal.throwIfAborted();
				return this.run(source, folder, focus, controller.signal);
			});
		}).then(result => {
			this.#release(operationId, operation);
			return result;
		}, error => {
			if (error instanceof RpcTerminationError) operation.failure = error;
			else this.#release(operationId, operation);
			throw error;
		});
		operation.stopped = result.then(() => {}, error => { if (error instanceof RpcTerminationError) throw error; });
		// Cancellation and shutdown await this separately; keep an early teardown failure handled.
		void operation.stopped.catch(() => {});
		this.#operations.set(operationId, operation);
		return result;
	}

	async cancel(operationId: string): Promise<void> {
		const operation = this.#operations.get(operationId);
		if (!operation) { this.#remember(operationId); return; }
		operation.controller.abort(new DOMException("Handoff cancelled.", "AbortError"));
		await this.#stop(operationId, operation);
	}

	activeFolders(): string[] {
		return [...this.#operations.values()].map(operation => operation.folder);
	}

	async close(): Promise<void> {
		this.#closed = true;
		const operations = [...this.#operations.entries()];
		for (const [, operation] of operations) operation.controller.abort(new DOMException("Handoff cancelled because visual-omp is closing.", "AbortError"));
		const results = await Promise.allSettled(operations.map(([id, operation]) => this.#stop(id, operation)));
		const failed = results.find(result => result.status === "rejected");
		if (failed?.status === "rejected") {
			this.#closed = false;
			throw failed.reason;
		}
		for (const timer of this.#used.values()) clearTimeout(timer);
		this.#used.clear();
	}
}

const handoffs = new SavedSessionHandoffService();

/** Headless callers exercise the same production service as sessions:handoff. */
export function handoffSavedSession(operationId: string, file: string, folder: string, focus: string): Promise<{ file: string }> {
	return handoffs.handoff(operationId, file, folder, focus);
}
export function cancelSavedSessionHandoff(operationId: string): Promise<void> {
	return handoffs.cancel(operationId);
}
export function stopSavedSessionHandoffs(): Promise<void> {
	return handoffs.close();
}

export function activeHandoffFolders(): string[] {
	return handoffs.activeFolders();
}
