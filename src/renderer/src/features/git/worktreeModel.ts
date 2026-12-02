/**
 * Pure helpers for matching open chats, dock terminals, in-flight handoffs and sidebar projects
 * to linked git worktrees, batching canonical-path resolution within fileRefs limits, and
 * classifying removal safety.
 */
import type { FileRef } from "@shared/contracts/fileRefs";
import type { GitWorktree } from "@shared/contracts/git";
import { outputPathKey } from "@shared/outputPaths";
import type { TerminalTab } from "../panes/terminal";
import type { InFlightHandoff } from "../session-tools/largeHandoff";
import { type ChatWork, workInFlight } from "@/state/chatWork";
import type { SessionView } from "@/state/session";

/** Matches FILE_REF_LIMITS in src/main/services/fileRefs.ts. */
export const FILE_REF_BATCH_SIZE = 100;
export const FILE_REF_MAX_LENGTH = 1024;

export interface WorktreeTabRef {
	id: string;
	projectPath: string;
	title?: string | null;
}

export interface WorktreeUsage {
	openTabs: WorktreeTabRef[];
	activeTabs: { tab: WorktreeTabRef; work: ChatWork }[];
	/** Open chats whose host/room state is not settled yet; never treated as idle. */
	unknownTabs: WorktreeTabRef[];
	/** Saved-session handoff RPCs still running inside this worktree. */
	activeHandoffs: InFlightHandoff[];
	idleTabs: WorktreeTabRef[];
	runningTerminals: TerminalTab[];
	exitedTerminals: TerminalTab[];
}

export interface CanonicalResolution {
	canonical: Map<string, string>;
	unresolved: Set<string>;
}

/** Whether `path` satisfies `fs:resolveRefs` request validation (non-empty, <= 1024 chars, no NUL, non-UNC). */
export function isResolvableRefPath(path: string): boolean {
	return path.length > 0 && path.length <= FILE_REF_MAX_LENGTH && !path.includes("\0") && !/^[\\/]{2}/.test(path);
}

/**
 * Resolve canonical folder paths in batches of <= 100, isolating unsupported inputs (such as UNC
 * or oversized paths), non-folder/null lookups and failed batches into `unresolved`.
 */
export async function resolveCanonicalPaths(
	paths: readonly string[],
	invokeResolve: (refs: string[]) => Promise<Array<FileRef | null> | undefined>,
): Promise<CanonicalResolution> {
	const canonical = new Map<string, string>();
	const unresolved = new Set<string>();
	const supported: string[] = [];
	const seen = new Set<string>();

	for (const raw of paths) {
		if (!raw || seen.has(raw)) continue;
		seen.add(raw);
		if (!isResolvableRefPath(raw)) {
			unresolved.add(raw);
			continue;
		}
		supported.push(raw);
	}

	for (let offset = 0; offset < supported.length; offset += FILE_REF_BATCH_SIZE) {
		const chunk = supported.slice(offset, offset + FILE_REF_BATCH_SIZE);
		try {
			const resolved = await invokeResolve(chunk);
			if (!Array.isArray(resolved) || resolved.length !== chunk.length) {
				for (const item of chunk) unresolved.add(item);
				continue;
			}
			for (let i = 0; i < chunk.length; i++) {
				const entry = resolved[i];
				if (entry?.kind === "folder" && entry.path) canonical.set(chunk[i]!, entry.path);
				else unresolved.add(chunk[i]!);
			}
		} catch {
			for (const item of chunk) unresolved.add(item);
		}
	}

	return { canonical, unresolved };
}

/**
 * Fail closed for destructive worktree removal when canonical identity could not be verified
 * for the worktree or any open chat, running terminal, or in-flight handoff that might alias it.
 */
export function hasUncertainWorktreeIdentity(
	worktree: GitWorktree,
	tabs: readonly WorktreeTabRef[],
	terminals: readonly TerminalTab[],
	unresolved: ReadonlySet<string>,
	handoffs: readonly InFlightHandoff[] = [],
): boolean {
	if (worktree.prunable || unresolved.size === 0) return false;
	const runningTerminals = terminals.filter(terminal => terminal.exitCode === null);
	if (unresolved.has(worktree.path) && (tabs.length > 0 || runningTerminals.length > 0 || handoffs.length > 0)) return true;
	if (tabs.some(tab => unresolved.has(tab.projectPath))) return true;
	if (runningTerminals.some(terminal => unresolved.has(terminal.cwd))) return true;
	if (handoffs.some(handoff => unresolved.has(handoff.projectPath))) return true;
	return false;
}

/** Normalize an absolute path across slashes, trailing separators, macOS /private aliases and Windows casing. */
export function normalizePath(raw: string, platform?: string): string {
	const slashed = raw.replace(/\\/g, "/");
	const rootOnly = /^([a-zA-Z]:\/|\/)$/.test(slashed);
	const trimmed = rootOnly ? slashed : slashed.replace(/\/+$/, "");
	const macNormalized = outputPathKey(trimmed, platform);
	return platform === "win32" ? macNormalized.toLowerCase() : macNormalized;
}

/** True when `candidate` equals `worktreePath` or lies inside it (e.g. a monorepo subfolder). */
export function isPathInsideWorktree(
	candidate: string,
	worktreePath: string,
	platform?: string,
	canonicalCandidate?: string | null,
	canonicalWorktree?: string | null,
): boolean {
	const wtKeys = new Set<string>([normalizePath(worktreePath, platform)]);
	if (canonicalWorktree) wtKeys.add(normalizePath(canonicalWorktree, platform));
	const candKeys = [normalizePath(candidate, platform)];
	if (canonicalCandidate) candKeys.push(normalizePath(canonicalCandidate, platform));

	for (const cand of candKeys) {
		for (const wt of wtKeys) {
			if (!wt) continue;
			if (cand === wt) return true;
			const prefix = wt.endsWith("/") ? wt : `${wt}/`;
			if (cand.startsWith(prefix)) return true;
		}
	}
	return false;
}

/** Classify open chat tabs, in-flight handoffs, and dock terminals pointing inside `worktreePath`. */
export function classifyWorktreeUsage(
	worktreePath: string,
	tabs: readonly WorktreeTabRef[],
	terminals: readonly TerminalTab[],
	snapshotFor: (tabId: string) => SessionView | null,
	platform?: string,
	canonicalByPath?: ReadonlyMap<string, string>,
	isKnown: (view: SessionView) => boolean = () => true,
	handoffs: readonly InFlightHandoff[] = [],
): WorktreeUsage {
	const canonicalWorktree = canonicalByPath?.get(worktreePath) ?? null;
	const openTabs: WorktreeTabRef[] = [];
	const activeTabs: { tab: WorktreeTabRef; work: ChatWork }[] = [];
	const unknownTabs: WorktreeTabRef[] = [];
	const idleTabs: WorktreeTabRef[] = [];

	for (const tab of tabs) {
		if (!isPathInsideWorktree(tab.projectPath, worktreePath, platform, canonicalByPath?.get(tab.projectPath), canonicalWorktree)) {
			continue;
		}
		openTabs.push(tab);
		const view = snapshotFor(tab.id);
		if (!view || !isKnown(view)) {
			unknownTabs.push(tab);
			continue;
		}
		const work = workInFlight(view);
		if (work) activeTabs.push({ tab, work });
		else idleTabs.push(tab);
	}

	const activeHandoffs: InFlightHandoff[] = [];
	for (const handoff of handoffs) {
		if (isPathInsideWorktree(handoff.projectPath, worktreePath, platform, canonicalByPath?.get(handoff.projectPath), canonicalWorktree)) {
			activeHandoffs.push(handoff);
		}
	}

	const runningTerminals: TerminalTab[] = [];
	const exitedTerminals: TerminalTab[] = [];
	for (const terminal of terminals) {
		if (!isPathInsideWorktree(terminal.cwd, worktreePath, platform, canonicalByPath?.get(terminal.cwd), canonicalWorktree)) {
			continue;
		}
		if (terminal.exitCode === null) runningTerminals.push(terminal);
		else exitedTerminals.push(terminal);
	}

	return { openTabs, activeTabs, unknownTabs, activeHandoffs, idleTabs, runningTerminals, exitedTerminals };
}

/** True when any open chat, unsynced host or in-flight handoff blocks worktree removal. */
export function hasWorktreeBlockers(usage: WorktreeUsage): boolean {
	return usage.activeTabs.length > 0 || usage.unknownTabs.length > 0 || usage.activeHandoffs.length > 0;
}

/** Last folder segment for display on both POSIX and Windows paths. */
export function worktreeFolderName(path: string): string {
	const cleaned = path.replace(/[\\/]+$/, "");
	const index = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
	return index >= 0 ? cleaned.slice(index + 1) || cleaned : cleaned;
}

/** Whether removing `worktree` requires `git worktree remove --force` (only after explicit dirty confirmation). */
export function worktreeNeedsForce(worktree: GitWorktree): boolean {
	return !worktree.prunable && typeof worktree.dirtyFiles === "number" && worktree.dirtyFiles > 0;
}
