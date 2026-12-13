import { randomUUID } from "node:crypto";
import { type IPty, spawn } from "node-pty";
import type { TerminalStartOptions } from "@shared/ipc";
import { ptyEnv, userEnv } from "./env";
import { assertWorktreeNotRemoving, hasActiveWorktreeRemovals, resolveWorktreeKeys } from "./git/worktree-guard";
import { broadcast } from "./ipc";
import { releaseWindowsConpty } from "./omp/windows-pty-cleanup";
import { requireExecutable } from "./services/executable";
import { onSenderReset, senderResetGeneration, type ResettableSender } from "./services/sender-reset";

const KILL_GRACE_MS = 1_500;
const KILL_TIMEOUT_MS = 4_000;
const TERM_DATA_COALESCE_MS = 12;
const TERM_DATA_MAX_BYTES = 64 * 1024;

interface TerminalEntry {
	readonly cwd: string;
	readonly ownerSenderId: number | null;
	pty: IPty | null;
	aborted: boolean;
	exited: boolean;
	readonly exitPromise: Promise<void>;
	readonly resolveExit: () => void;
	killPromise: Promise<void> | null;
	pendingData: string[];
	pendingBytes: number;
	flushTimer: ReturnType<typeof setTimeout> | null;
}

const terminals = new Map<string, TerminalEntry>();
const senderCleanups = new Map<number, () => void>();

function detachSenderCleanupIfIdle(senderId: number | null): void {
	if (senderId === null) return;
	for (const entry of terminals.values()) {
		if (!entry.exited && entry.ownerSenderId === senderId) return;
	}
	const off = senderCleanups.get(senderId);
	if (!off) return;
	senderCleanups.delete(senderId);
	off();
}

function flushTerminalOutput(termId: string, entry: TerminalEntry): void {
	if (entry.flushTimer) {
		clearTimeout(entry.flushTimer);
		entry.flushTimer = null;
	}
	if (entry.pendingData.length === 0) return;
	const data = entry.pendingData.length === 1 ? entry.pendingData[0]! : entry.pendingData.join("");
	entry.pendingData = [];
	entry.pendingBytes = 0;
	broadcast("term:data", { termId, data });
}

function queueTerminalOutput(termId: string, entry: TerminalEntry, chunk: string): void {
	if (!chunk || entry.exited) return;
	entry.pendingData.push(chunk);
	entry.pendingBytes += chunk.length;
	if (entry.pendingBytes >= TERM_DATA_MAX_BYTES) {
		flushTerminalOutput(termId, entry);
		return;
	}
	if (!entry.flushTimer) {
		entry.flushTimer = setTimeout(() => flushTerminalOutput(termId, entry), TERM_DATA_COALESCE_MS);
		entry.flushTimer.unref?.();
	}
}

async function shellCommand(env: NodeJS.ProcessEnv, command: string | undefined): Promise<{ file: string; args: string[] }> {
	if (process.platform === "win32") {
		return { file: await requireExecutable("powershell.exe", env), args: command ? ["-NoLogo", "-Command", command] : ["-NoLogo"] };
	}
	const file = await requireExecutable(env.SHELL || "/bin/zsh", env);
	return { file, args: command ? ["-lc", command] : ["-l"] };
}

/** Working folders of all starting or running terminals (never already-exited ones). */
export function listActiveTerminalCwds(): string[] {
	const cwds: string[] = [];
	for (const entry of terminals.values()) {
		if (!entry.exited) cwds.push(entry.cwd);
	}
	return cwds;
}

/** Start an interactive shell (or a one-off command) in a PTY for the Terminal pane. */
export async function startTerminal(options: TerminalStartOptions, sender?: ResettableSender): Promise<string> {
	if (sender?.isDestroyed?.()) throw new Error("Terminal window was closed before starting.");
	const ownerSenderId = typeof sender?.id === "number" ? sender.id : null;
	const startGen = sender ? senderResetGeneration(sender) : 0;

	if (hasActiveWorktreeRemovals()) {
		const cwdKeys = await resolveWorktreeKeys(options.cwd);
		assertWorktreeNotRemoving(cwdKeys);
	}
	if (sender && senderResetGeneration(sender) !== startGen) {
		throw new Error("Terminal was stopped before starting.");
	}

	const termId = randomUUID();
	const { promise: exitPromise, resolve: resolveExit } = Promise.withResolvers<void>();
	const entry: TerminalEntry = {
		cwd: options.cwd,
		ownerSenderId,
		pty: null,
		aborted: false,
		exited: false,
		exitPromise,
		resolveExit,
		killPromise: null,
		pendingData: [],
		pendingBytes: 0,
		flushTimer: null,
	};
	// Register synchronously right after the reservation check so concurrent worktree removal sees starting shells.
	terminals.set(termId, entry);
	if (sender && ownerSenderId !== null && !senderCleanups.has(ownerSenderId)) {
		const off = onSenderReset(sender, () => {
			senderCleanups.delete(ownerSenderId);
			void killTerminalsForSender(ownerSenderId);
		});
		senderCleanups.set(ownerSenderId, off);
	}

	try {
		const env = await userEnv();
		const { file, args } = await shellCommand(env, options.command);
		if (entry.aborted || (sender && senderResetGeneration(sender) !== startGen)) {
			throw new Error("Terminal was stopped before starting.");
		}
		const pty = spawn(file, args, {
			name: "xterm-256color",
			cols: options.cols ?? 100,
			rows: options.rows ?? 30,
			cwd: options.cwd,
			env: ptyEnv(env),
			...(process.platform === "win32" ? { useConptyDll: true } : {}),
		});
		entry.pty = pty;
		pty.onData(data => queueTerminalOutput(termId, entry, data));
		pty.onExit(({ exitCode }) => {
			if (entry.exited) return;
			flushTerminalOutput(termId, entry);
			entry.exited = true;
			terminals.delete(termId);
			detachSenderCleanupIfIdle(entry.ownerSenderId);
			broadcast("term:exit", { termId, code: exitCode });
			if (process.platform === "win32") {
				void releaseWindowsConpty(pty).catch(() => {}).finally(() => entry.resolveExit());
			} else {
				entry.resolveExit();
			}
		});
		return termId;
	} catch (error) {
		if (entry.flushTimer) {
			clearTimeout(entry.flushTimer);
			entry.flushTimer = null;
		}
		if (!entry.exited) {
			entry.exited = true;
			terminals.delete(termId);
			detachSenderCleanupIfIdle(entry.ownerSenderId);
			entry.resolveExit();
		}
		throw error;
	}
}

export function writeTerminal(termId: string, data: string): void {
	terminals.get(termId)?.pty?.write(data);
}

export function resizeTerminal(termId: string, cols: number, rows: number): void {
	if (cols > 0 && rows > 0) terminals.get(termId)?.pty?.resize(cols, rows);
}

/**
 * Request terminal termination and wait for confirmed `onExit`.
 * Retains tracking in `terminals` until exit is confirmed; rejects if signalling fails or exit times out.
 */
export async function killTerminal(
	termId: string,
	options?: { graceMs?: number; timeoutMs?: number },
): Promise<void> {
	const entry = terminals.get(termId);
	if (!entry || entry.exited) return;
	if (!entry.pty) {
		entry.aborted = true;
		entry.exited = true;
		terminals.delete(termId);
		detachSenderCleanupIfIdle(entry.ownerSenderId);
		entry.resolveExit();
		return;
	}
	if (entry.killPromise) return entry.killPromise;

	const graceMs = options?.graceMs ?? KILL_GRACE_MS;
	const timeoutMs = options?.timeoutMs ?? KILL_TIMEOUT_MS;

	const pending = (async () => {
		const pty = entry.pty;
		if (!pty || entry.exited) return;
		pty.kill();
		if (entry.exited) return;

		let graceTimer: ReturnType<typeof setTimeout> | null = null;
		let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
		try {
			await new Promise<void>((resolveWait, rejectWait) => {
				if (entry.exited) {
					resolveWait();
					return;
				}
				if (process.platform !== "win32" && graceMs < timeoutMs) {
					graceTimer = setTimeout(() => {
						if (entry.exited) return;
						try {
							pty.kill("SIGKILL");
						} catch {
							// Timeout below will reject if the process still does not exit.
						}
					}, graceMs);
					graceTimer.unref?.();
				}
				timeoutTimer = setTimeout(() => {
					if (entry.exited) {
						resolveWait();
						return;
					}
					rejectWait(new Error("Terminal process did not exit after termination request."));
				}, timeoutMs);
				timeoutTimer.unref?.();
				void entry.exitPromise.then(() => resolveWait());
			});
		} finally {
			if (graceTimer) clearTimeout(graceTimer);
			if (timeoutTimer) clearTimeout(timeoutTimer);
		}
	})();

	entry.killPromise = pending;
	try {
		await pending;
	} catch (error) {
		if (!entry.exited && entry.killPromise === pending) entry.killPromise = null;
		throw error;
	}
}

export async function killTerminalsForSender(senderId: number): Promise<void> {
	const ids = [...terminals.entries()]
		.filter(([, entry]) => entry.ownerSenderId === senderId)
		.map(([id]) => id);
	if (ids.length === 0) return;
	await Promise.allSettled(ids.map(id => killTerminal(id)));
}

export async function killAllTerminals(): Promise<void> {
	for (const off of senderCleanups.values()) off();
	senderCleanups.clear();
	for (const entry of terminals.values()) {
		if (entry.flushTimer) {
			clearTimeout(entry.flushTimer);
			entry.flushTimer = null;
		}
		entry.pendingData = [];
		entry.pendingBytes = 0;
		entry.aborted = true;
	}
	await Promise.allSettled(
		[...terminals.keys()].map(id => killTerminal(id, { graceMs: 1_000, timeoutMs: 2_500 })),
	);
	terminals.clear();
}
