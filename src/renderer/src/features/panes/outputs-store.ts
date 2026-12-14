/**
 * The focused chat's outputs, shared by the Outputs pane and its tab badge (which loads with the app
 * while the pane loads from its own chunk): files tools named, plus the files main found that each
 * command made.
 */
import type { PaneMadeFile } from "@shared/contracts/panes";
import { useEffect, useMemo } from "react";
import { create } from "zustand";
import type { SessionEntry } from "@oh-my-pi/pi-wire";
import { useApp } from "../../state/app";
import { activeBranch, type SavedParents, savedParents } from "../../state/history";
import { liveEntries, type SessionController, type SessionView } from "../../state/session";
import { useHomeDir } from "../projects/folders/homeDir";
import { type ChatOutput, chatOutputs, type MadeCandidate, type MadeFiles, madeCandidates } from "./derive";

// ── files made by commands ──────────────────────────────────────────────────────────────────────

type ScopedMade = Readonly<Record<string, readonly PaneMadeFile[]>>;
const EMPTY_SCOPE_MADE: ScopedMade = Object.freeze({});

/** Files main found, partitioned by session scope then candidate key so other chats ignore unrelated scans. */
const useMade = create<Record<string, ScopedMade>>(() => ({}));
/**
 * Outputs pane mounts so far. It also numbers the scans: reopening the pane checks every call again (files that are
 * gone drop out), and its image cache starts over.
 */
let paneMounts = 0;

/** Counts an Outputs pane mount; returns its number (see `paneMounts`). */
export function countOutputsMount(): number {
	return ++paneMounts;
}

/** Last pane-mount generation checked for each exact session/candidate identity. */
const scanned = new Map<string, number>();
const SCAN_BATCH = 64;
const MAX_SCANNED_ENTRIES = 2000;
const MAX_MADE_ENTRIES = 2000;
/** The scan queue: one batch in flight at a time across every chat, so main's per-request limits bound the total work. */
let scanQueue: Promise<void> = Promise.resolve();
const candidateKey = (candidate: MadeCandidate) => JSON.stringify([candidate.id, candidate.paths, candidate.start, candidate.end]);
const scannedKey = (scope: string, candidate: MadeCandidate) => JSON.stringify([scope, candidate.id, candidate.paths, candidate.start, candidate.end]);

function parseTabFromScope(scope: string): string | null {
	try {
		const inner = JSON.parse(scope) as unknown[];
		return Array.isArray(inner) && typeof inner[0] === "string" ? inner[0] : null;
	} catch {
		return null;
	}
}

function scannedTabId(key: string): string | null {
	try {
		const outer = JSON.parse(key) as unknown[];
		if (!Array.isArray(outer) || typeof outer[0] !== "string") return null;
		return parseTabFromScope(outer[0]);
	} catch {
		return null;
	}
}

export function forgetOutputsTab(tabId: string): void {
	for (const key of scanned.keys()) {
		if (scannedTabId(key) === tabId) scanned.delete(key);
	}
	const prev = useMade.getState();
	let next: Record<string, ScopedMade> | null = null;
	for (const scope of Object.keys(prev)) {
		if (parseTabFromScope(scope) === tabId) {
			next ??= { ...prev };
			delete next[scope];
		}
	}
	if (next) useMade.setState(next, true);
}

useApp.subscribe((state, previous) => {
	if (state.tabs === previous.tabs) return;
	const open = new Set(state.tabs.map(tab => tab.id));
	for (const tab of previous.tabs) {
		if (!open.has(tab.id)) forgetOutputsTab(tab.id);
	}
});

async function scanBatch(batch: readonly MadeCandidate[], scope: string): Promise<void> {
	const keys = batch.map(candidate => candidateKey(candidate));
	const results = await window.vomp.invoke("panes:scanMade", batch.map(({ paths, start, end }) => ({ paths, start, end })));
	const prevAll = useMade.getState();
	const nextScope: Record<string, readonly PaneMadeFile[]> = { ...(prevAll[scope] ?? EMPTY_SCOPE_MADE) };
	batch.forEach((_, n) => {
		const found = results[n] ?? [];
		const key = keys[n]!;
		if (found.length > 0) {
			delete nextScope[key];
			nextScope[key] = found;
		} else {
			delete nextScope[key];
		}
	});
	const nextAll: Record<string, ScopedMade> = { ...prevAll };
	if (Object.keys(nextScope).length > 0) {
		delete nextAll[scope];
		nextAll[scope] = nextScope;
	} else {
		delete nextAll[scope];
	}
	let total = 0;
	for (const bucket of Object.values(nextAll)) total += Object.keys(bucket).length;
	if (total > MAX_MADE_ENTRIES) {
		let excess = total - MAX_MADE_ENTRIES;
		for (const scopeKey of Object.keys(nextAll)) {
			if (excess <= 0) break;
			const bucket = nextAll[scopeKey]!;
			const bucketKeys = Object.keys(bucket);
			if (bucketKeys.length <= excess) {
				excess -= bucketKeys.length;
				delete nextAll[scopeKey];
			} else {
				const trimmed = { ...bucket };
				for (let i = 0; i < excess; i++) delete trimmed[bucketKeys[i]!];
				nextAll[scopeKey] = trimmed;
				excess = 0;
			}
		}
	}
	// Replace only modified scopes so unrelated chat views keep exact object identity.
	useMade.setState(nextAll, true);
}

function requestScan(candidates: readonly MadeCandidate[], generation: number, scope: string): void {
	const due = candidates.filter(candidate => scanned.get(scannedKey(scope, candidate)) !== generation);
	for (const candidate of due) {
		const key = scannedKey(scope, candidate);
		scanned.delete(key);
		scanned.set(key, generation);
		while (scanned.size > MAX_SCANNED_ENTRIES) {
			const oldest = scanned.keys().next().value;
			if (oldest === undefined) break;
			scanned.delete(oldest);
		}
	}
	for (let i = 0; i < due.length; i += SCAN_BATCH) {
		const batch = due.slice(i, i + SCAN_BATCH);
		// A failed scan leaves the call without made files; the next reopen tries again.
		scanQueue = scanQueue.then(() => scanBatch(batch, scope)).catch(() => {});
	}
}

// ── outputs of the focused chat ─────────────────────────────────────────────────────────────────

interface Branch {
	scope: string;
	leaf: string | null;
	saved: SavedParents | undefined;
	cwd: string | null;
	home: string | null;
	entries: readonly SessionEntry[];
	candidates: MadeCandidate[];
}

export interface Derived {
	made: MadeFiles;
	outputs: ChatOutput[];
	/** Newest result time the outputs could come from, including calls whose made files are still being checked. */
	latest: number;
}

/** Keyed by the session's entry list (then the branch), so the pane and its tab badge share one derivation per update. */
const branches = new WeakMap<readonly SessionEntry[], Branch>();
const derived = new WeakMap<Branch, { source: ScopedMade; value: Derived }>();

export interface ChatOutputsInput {
	readonly kind: "chat-outputs-input";
	live: readonly SessionEntry[] | null;
	history: SessionView["history"];
	displayLeaf: string | null;
	hostId: string | null;
	generation: number | null;
	sessionId: string | null;
}

export function selectChatOutputs(view: SessionView | null): ChatOutputsInput | null {
	if (!view) return null;
	return {
		kind: "chat-outputs-input",
		live: liveEntries(view),
		history: view.history,
		displayLeaf: view.displayLeaf,
		hostId: view.host?.hostId ?? null,
		generation: view.host?.generation ?? null,
		sessionId: view.host?.sessionId ?? view.guest?.header?.id ?? view.history?.header?.id ?? null,
	};
}

interface ProjectedBranch {
	leaf: string | null;
	saved: SavedParents | undefined;
	entries: readonly SessionEntry[];
}

const projectedBranches = new WeakMap<readonly SessionEntry[], ProjectedBranch>();
const relevantOutputCache = new WeakMap<readonly SessionEntry[], readonly SessionEntry[]>();

function projectedEntries(input: ChatOutputsInput): readonly SessionEntry[] | null {
	if (!input.live) return input.history?.entries ?? null;
	const leaf = input.displayLeaf;
	const saved = savedParents(input.history);
	const cached = projectedBranches.get(input.live);
	if (cached && cached.leaf === leaf && cached.saved === saved) return cached.entries;
	const entries = activeBranch(input.live, leaf, saved);
	projectedBranches.set(input.live, { leaf, saved, entries });
	return entries;
}

function isOutputRelevantEntry(entry: SessionEntry): boolean {
	if (entry.type === "custom") return entry.customType === "session_exit" || entry.customType === "tool_execution_start";
	if (entry.type === "custom_message") return entry.customType === "async-result";
	if (entry.type !== "message") return false;
	const { message } = entry;
	if (message.role === "toolResult") return true;
	if (message.role === "assistant") return message.content.some(block => block.type === "toolCall");
	return false;
}

function relevantOutputEntries(entries: readonly SessionEntry[] | null): readonly SessionEntry[] | null {
	if (!entries) return null;
	const cached = relevantOutputCache.get(entries);
	if (cached) return cached;
	const list = entries.filter(isOutputRelevantEntry);
	relevantOutputCache.set(entries, list);
	return list;
}

/** Equality comparator for selectChatOutputs: ignores appended plain-text turns with no tool calls or results. */
export function sameChatOutputsInput(a: ChatOutputsInput | null, b: ChatOutputsInput | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	if (
		a.displayLeaf !== b.displayLeaf
		|| a.hostId !== b.hostId
		|| a.generation !== b.generation
		|| a.sessionId !== b.sessionId
		|| (a.history?.header?.cwd ?? null) !== (b.history?.header?.cwd ?? null)
		|| (a.live !== null) !== (b.live !== null)
		|| (a.live !== null && a.history !== b.history)
	) return false;
	const prevSource = a.live ?? a.history?.entries ?? null;
	const nextSource = b.live ?? b.history?.entries ?? null;
	if (prevSource === nextSource) return true;
	const prevRel = relevantOutputEntries(projectedEntries(a));
	const nextRel = relevantOutputEntries(projectedEntries(b));
	if (!prevRel || !nextRel || prevRel.length !== nextRel.length) return false;
	for (let i = 0; i < prevRel.length; i++) if (prevRel[i] !== nextRel[i]) return false;
	return true;
}

function isChatOutputsInput(value: SessionView | ChatOutputsInput): value is ChatOutputsInput {
	return "kind" in value && value.kind === "chat-outputs-input";
}

/**
 * The chat's outputs from the entries the transcript shows: the live stream's active branch, else the saved
 * history, plus the files main found that its commands made. Null until either has loaded.
 */
export function useChatOutputs(session: SessionController | null, viewOrInput: SessionView | ChatOutputsInput | null): Derived | null {
	const home = useHomeDir();
	const input = viewOrInput ? (isChatOutputsInput(viewOrInput) ? viewOrInput : selectChatOutputs(viewOrInput)) : null;
	const liveSource = input?.live ?? null;
	const live = liveSource !== null;
	const source = liveSource ?? input?.history?.entries ?? null;
	const leaf = live ? (input?.displayLeaf ?? null) : null;
	const saved = live ? savedParents(input?.history) : undefined;
	const cwd = input?.history?.header?.cwd ?? session?.projectPath ?? null;
	const scope = JSON.stringify([session?.tabId ?? null, input?.hostId ?? null, input?.generation ?? null, input?.sessionId ?? session?.sessionFile ?? null]);
	const branch = useMemo(() => {
		if (!source || !input) return null;
		const cached = branches.get(source);
		if (cached && cached.scope === scope && cached.leaf === leaf && cached.saved === saved && cached.cwd === cwd && cached.home === home) return cached;
		const entries = projectedEntries(input) ?? [];
		const next: Branch = { scope, leaf, saved, cwd, home, entries, candidates: madeCandidates(entries, { cwd, home, platform: window.vomp.platform }) };
		branches.set(source, next);
		return next;
	}, [input, source, leaf, saved, cwd, home, scope]);
	const scopeMade = useMade(state => state[scope] ?? EMPTY_SCOPE_MADE);
	// Read during render: the pane counts its mount before this hook runs, so its first scan already uses it.
	const generation = paneMounts;
	useEffect(() => {
		if (branch) requestScan(branch.candidates, generation, branch.scope);
	}, [branch, generation]);
	return useMemo(() => {
		if (!branch) return null;
		const cached = derived.get(branch);
		if (cached && cached.source === scopeMade) return cached.value;
		const scoped: Record<string, readonly PaneMadeFile[]> = Object.create(null);
		for (const candidate of branch.candidates) {
			const found = scopeMade[candidateKey(candidate)];
			if (found) scoped[candidate.id] = found;
		}
		const outputs = chatOutputs(branch.entries, { cwd: branch.cwd, home: branch.home, platform: window.vomp.platform }, scoped);
		let latest = 0;
		for (const candidate of branch.candidates) latest = Math.max(latest, candidate.end);
		for (const output of outputs) latest = Math.max(latest, output.time);
		const next = { made: scoped, outputs, latest };
		derived.set(branch, { source: scopeMade, value: next });
		return next;
	}, [branch, scopeMade]);
}
