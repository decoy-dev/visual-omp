import { parentPort } from "node:worker_threads";
import type { MemoryEntry, MemoryListOptions, MemoryListResult, MemoryScope } from "@shared/contracts/memory";
import type { SpendSummary } from "@shared/contracts/extensions";
import type { HostNotice, PromptHistoryItem, SessionSummary } from "@shared/ipc";
import { SpendScanCache } from "../features/extensions/spend-scan";
import {
	deleteMnemopiEntry,
	listMnemopiEntries,
	type MnemopiScopeOptions,
	mnemopiScopes,
	readMnemopiEntry,
} from "../features/memory/mnemopi";
import type { EntryRef } from "../features/memory/paths";
import { readSessionRecaps } from "../omp/host-observations";
import { SessionScanner } from "../omp/session-scanner";
import { readPromptHistory } from "../services/prompt-history";
import type { PhysicalScanOutput, WorkerSpendOptions } from "./main-data-runtime";

export type WorkerRequest =
	| { id: number; op: "readSessionRecaps"; payload: { file: string; sessionId: string } }
	| { id: number; op: "readPromptHistory"; payload: { file: string; sessionId: string } }
	| { id: number; op: "mnemopiScopes"; payload: MnemopiScopeOptions }
	| { id: number; op: "listMnemopiEntries"; payload: { path: string; key: string; options: MemoryListOptions } }
	| { id: number; op: "readMnemopiEntry"; payload: { path: string; ref: EntryRef } }
	| { id: number; op: "deleteMnemopiEntry"; payload: { path: string; ref: EntryRef } }
	| { id: number; op: "scanPhysicalSessions"; payload: { root: string } }
	| { id: number; op: "readSessionSummary"; payload: { file: string } }
	| { id: number; op: "resolveSessionFile"; payload: { file: string } }
	| { id: number; op: "computeSpend"; payload: WorkerSpendOptions };

export interface SerializedWorkerError {
	name: string;
	message: string;
	code?: string;
}

export type WorkerResponse =
	| { id: number; ok: true; result: unknown }
	| { id: number; ok: false; error: SerializedWorkerError };

const scanner = new SessionScanner();
const spendCache = new SpendScanCache();

function serializeError(error: unknown): SerializedWorkerError {
	if (error instanceof Error) {
		const code = (error as NodeJS.ErrnoException).code;
		return {
			name: error.name || "Error",
			message: error.message || "Worker operation failed.",
			...(typeof code === "string" ? { code } : {}),
		};
	}
	return { name: "Error", message: String(error) };
}

async function handleRequest(
	req: WorkerRequest,
): Promise<HostNotice[] | PromptHistoryItem[] | MemoryScope[] | MemoryListResult | MemoryEntry | SessionSummary | PhysicalScanOutput | SpendSummary | string | null | undefined> {
	switch (req.op) {
		case "readSessionRecaps":
			return readSessionRecaps(req.payload.file, req.payload.sessionId);
		case "readPromptHistory":
			return readPromptHistory(req.payload.file, req.payload.sessionId);
		case "mnemopiScopes":
			return mnemopiScopes(req.payload);
		case "listMnemopiEntries":
			return listMnemopiEntries(req.payload.path, req.payload.key, req.payload.options);
		case "readMnemopiEntry":
			return readMnemopiEntry(req.payload.path, req.payload.ref);
		case "deleteMnemopiEntry":
			await deleteMnemopiEntry(req.payload.path, req.payload.ref);
			return undefined;
		case "scanPhysicalSessions":
			return scanner.scanPhysical(req.payload.root);
		case "readSessionSummary":
			return scanner.readSessionSummary(req.payload.file);
		case "resolveSessionFile":
			return scanner.resolveSessionFile(req.payload.file);
		case "computeSpend":
			return spendCache.computeSpend(req.payload);
	}
}

parentPort?.on("message", (message: WorkerRequest) => {
	const id = typeof message?.id === "number" ? message.id : -1;
	void handleRequest(message).then(
		result => {
			parentPort?.postMessage({ id, ok: true, result } satisfies WorkerResponse);
		},
		error => {
			parentPort?.postMessage({ id, ok: false, error: serializeError(error) } satisfies WorkerResponse);
		},
	);
});
