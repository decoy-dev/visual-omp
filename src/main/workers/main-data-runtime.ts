import type { MemoryEntry, MemoryListOptions, MemoryListResult, MemoryScope } from "@shared/contracts/memory";
import type { SpendSummary } from "@shared/contracts/extensions";
import type { HostNotice, PromptHistoryItem, SessionSummary } from "@shared/ipc";
import type { EntryRef } from "../features/memory/paths";
import type { MnemopiScopeOptions } from "../features/memory/mnemopi";

export interface PhysicalScanOutput {
	physical: SessionSummary[];
	targets: Array<[string, string]>;
	promptAtByFile: Array<[string, number | null]>;
}

export interface WorkerSpendOptions {
	root: string;
	dayCount: number;
	now: number;
	cachePath?: string;
}

export interface MainDataRuntime {
	readSessionRecaps(file: string, sessionId: string): Promise<HostNotice[] | null>;
	readPromptHistory(file: string, sessionId: string): Promise<PromptHistoryItem[]>;
	mnemopiScopes(options: MnemopiScopeOptions): Promise<MemoryScope[]>;
	listMnemopiEntries(path: string, key: string, options: MemoryListOptions): Promise<MemoryListResult>;
	readMnemopiEntry(path: string, ref: EntryRef): Promise<MemoryEntry>;
	deleteMnemopiEntry(path: string, ref: EntryRef): Promise<void>;
	scanPhysicalSessions(root: string): Promise<PhysicalScanOutput>;
	readSessionSummary(file: string): Promise<SessionSummary | null>;
	resolveSessionFile(file: string): Promise<string>;
	computeSpend(options: WorkerSpendOptions): Promise<SpendSummary>;
}

let activeRuntime: MainDataRuntime | null = null;

/** Register the worker runtime in Electron main; unit tests leave this null to stay in-process. */
export function registerMainDataRuntime(runtime: MainDataRuntime | null): void {
	activeRuntime = runtime;
}

export function getMainDataRuntime(): MainDataRuntime | null {
	return activeRuntime;
}
