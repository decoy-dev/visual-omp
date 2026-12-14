import { type FSWatcher, watch } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { ProjectSummary, SessionsSnapshot, SessionSummary } from "@shared/ipc";
import { userEnv } from "../env";
import { readBoundedContainedFile } from "../files";
import { broadcast } from "../ipc";
import { getPrefs } from "../prefs";
import { getMainDataRuntime, type PhysicalScanOutput } from "../workers/main-data-runtime";
import { agentDir, sessionsDir } from "./paths";
import { mapLimit, SESSION_FS_CONCURRENCY, SessionScanner } from "./session-scanner";
import { invalidatePinnedSessionIdsCache, loadPinnedSessionIds, migrateSessionPins } from "./session-pins";

const FS_CONCURRENCY = SESSION_FS_CONCURRENCY;
const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Maximum session transcript size served over IPC (64 MiB). */
export const MAX_SESSION_READ_BYTES = 64 * 1024 * 1024;
/** Maximum session plan Markdown size served over IPC (2 MiB). */
export const MAX_PLAN_READ_BYTES = 2 * 1024 * 1024;

const localScanner = new SessionScanner();

let sessionsDirtyGen = 0;
let sessionsWatcherActive = false;
let watchingRoot: string | null = null;
let watchingAgent: string | null = null;
let activePhysical: { root: string; gen: number; promise: Promise<PhysicalScanOutput> } | null = null;
let cleanPhysical: { root: string; gen: number; output: PhysicalScanOutput } | null = null;
let inFlightAll: { key: string; gen: number; promise: Promise<SessionSummary[]> } | null = null;
let cleanAll: { key: string; gen: number; sessions: SessionSummary[] } | null = null;

function canCacheAll(root: string, env: Record<string, string | undefined>): boolean {
	return sessionsWatcherActive && watchingRoot === root && pinsWatcher !== null && watchingAgent === agentDir(env);
}

/** Mark cached session snapshots dirty after an explicit mutation or filesystem change. */
export function markSessionsDirty(): void {
	sessionsDirtyGen++;
	cleanPhysical = null;
	cleanAll = null;
}

async function scanPhysicalOutput(root: string, expectedGen: number): Promise<PhysicalScanOutput> {
	const runtime = getMainDataRuntime();
	const output = runtime ? await runtime.scanPhysicalSessions(root) : await localScanner.scanPhysical(root);
	if (sessionsWatcherActive && watchingRoot === root && sessionsDirtyGen === expectedGen) {
		cleanPhysical = { root, gen: expectedGen, output };
	}
	return output;
}

async function scanPhysicalState(env?: Record<string, string | undefined>): Promise<PhysicalScanOutput> {
	const resolvedEnv = env ?? (await userEnv());
	const root = sessionsDir(resolvedEnv);
	if (watchDesired && !sessionsWatcherActive) {
		await tryPromoteWatcher(root, agentDir(resolvedEnv), watchGen, true);
	}
	for (;;) {
		if (sessionsWatcherActive && watchingRoot === root && cleanPhysical && cleanPhysical.root === root && cleanPhysical.gen === sessionsDirtyGen) {
			await new Promise<void>(resolveImmediate => setImmediate(resolveImmediate));
			if (sessionsWatcherActive && watchingRoot === root && cleanPhysical && cleanPhysical.root === root && cleanPhysical.gen === sessionsDirtyGen) {
				return cleanPhysical.output;
			}
		}
		const gen = sessionsDirtyGen;
		if (activePhysical) {
			if (activePhysical.root === root && activePhysical.gen === gen) {
				return activePhysical.promise;
			}
			// Serialize physical scans so at most one walk mutates cache and holds open FDs at a time.
			await activePhysical.promise.catch(() => {});
			continue;
		}
		const current = {
			root,
			gen,
			promise: scanPhysicalOutput(root, gen).finally(() => {
				if (activePhysical === current) activePhysical = null;
			}),
		};
		activePhysical = current;
		return current.promise;
	}
}

/** Every physical session, including copies superseded by a continuation. */
async function physicalSessions(): Promise<SessionSummary[]> {
	return (await scanPhysicalState()).physical;
}

async function computeAllSessions(root: string, env: Record<string, string | undefined>, key: string, expectedGen: number): Promise<SessionSummary[]> {
	const scan = await scanPhysicalState(env);
	const physical = scan.physical;
	const byFile = new Map(physical.map(session => [session.file, session]));
	const targets = new Map(scan.targets.map(([copyFile, targetFile]) => [copyFile, byFile.get(targetFile)]));
	const promptAtByFile = new Map(scan.promptAtByFile);
	const archived = new Set(getPrefs().archivedSessions);
	const previousByFile = new Map<string, SessionSummary[]>();
	for (const copy of physical) {
		const target = targets.get(copy.file);
		if (!target || target.file === copy.file) continue;
		const previous = previousByFile.get(target.file) ?? [];
		previous.push(copy);
		previousByFile.set(target.file, previous);
	}
	const conversations = physical.filter(session => targets.get(session.file)?.file === session.file).map(session => {
		const previous = previousByFile.get(session.file) ?? [];
		const copies = [session, ...previous];
		// A continuation copies earlier messages with their own times, and its file is created later: the newest message
		// you sent decides, and the conversation's first creation stands in only when no copy has one.
		const prompts = copies.flatMap(copy => {
			const at = promptAtByFile.get(copy.file);
			return at === null || at === undefined ? [] : [at];
		});
		return {
			...session,
			lastPromptAt: prompts.length > 0 ? Math.max(...prompts) : Math.min(...copies.map(copy => copy.createdAt)),
			previousSessionFiles: previous.map(copy => copy.file),
			previousSessionIds: previous.map(copy => copy.id),
			archived: archived.has(session.id) || previous.some(copy => archived.has(copy.id)),
		};
	}).sort((a, b) => b.lastPromptAt - a.lastPromptAt);
	await migrateSessionPins(conversations).catch(error => console.warn("Could not migrate saved chat pins", error));
	const pinned = await loadPinnedSessionIds();
	const result = conversations.map(session => ({
		...session,
		pinned: pinned.has(session.id) || session.previousSessionIds.some(id => pinned.has(id)),
	}));
	if (canCacheAll(root, env) && sessionsDirtyGen === expectedGen) {
		cleanAll = { key, gen: expectedGen, sessions: result };
	}
	return result;
}

/** Saved conversations, most recently messaged first, with superseded copies folded into their latest file. */
export async function allSessions(): Promise<SessionSummary[]> {
	const env = await userEnv();
	const root = sessionsDir(env);
	const prefs = getPrefs();
	const key = `${root}\0${prefs.archivedSessions.join("\x1f")}\0${prefs.pinnedSessions?.join("\x1f") ?? ""}`;
	if (canCacheAll(root, env) && cleanAll && cleanAll.key === key && cleanAll.gen === sessionsDirtyGen) {
		await new Promise<void>(resolveImmediate => setImmediate(resolveImmediate));
		if (canCacheAll(root, env) && cleanAll && cleanAll.key === key && cleanAll.gen === sessionsDirtyGen) {
			return cleanAll.sessions;
		}
	}
	const gen = sessionsDirtyGen;
	if (inFlightAll && inFlightAll.key === key && inFlightAll.gen === gen) {
		return inFlightAll.promise;
	}
	const current = {
		key,
		gen,
		promise: computeAllSessions(root, env, key, gen).finally(() => {
			if (inFlightAll === current) inFlightAll = null;
		}),
	};
	inFlightAll = current;
	return current.promise;
}

/** Read or refresh metadata for a single session file without scanning other project buckets. */
export async function readSessionSummary(file: string): Promise<SessionSummary | null> {
	const runtime = getMainDataRuntime();
	return runtime ? runtime.readSessionSummary(file) : localScanner.readSessionSummary(file);
}

/** Resolve an old saved copy before history, navigation or export reads it. */
export async function resolveSessionFile(file: string): Promise<string> {
	const runtime = getMainDataRuntime();
	return runtime ? runtime.resolveSessionFile(file) : localScanner.resolveSessionFile(file);
}

export async function sessionSummary(file: string): Promise<SessionSummary | null> {
	return (await allSessions()).find(session => session.file === file || session.previousSessionFiles?.includes(file)) ?? null;
}

export async function listSessions(cwd: string): Promise<SessionSummary[]> {
	return (await allSessions()).filter(session => session.cwd === cwd);
}

export async function recentSessions(limit: number): Promise<SessionSummary[]> {
	return (await allSessions()).filter(session => !session.archived).slice(0, Math.max(0, limit));
}

export async function findSessionFile(sessionId: string): Promise<string | null> {
	// A live room reports an exact session id. Never substitute a different process's continuation.
	return (await physicalSessions()).find(session => session.id === sessionId)?.file ?? null;
}

async function buildProjects(sessions: readonly SessionSummary[]): Promise<ProjectSummary[]> {
	const byCwd = new Map<string, ProjectSummary>();
	for (const session of sessions) {
		const project = byCwd.get(session.cwd);
		if (project) {
			project.sessionCount++;
			project.lastActivity = Math.max(project.lastActivity, session.lastPromptAt);
		} else {
			byCwd.set(session.cwd, {
				path: session.cwd,
				name: basename(session.cwd) || session.cwd,
				sessionCount: 1,
				lastActivity: session.lastPromptAt,
				exists: true,
			});
		}
	}
	for (const path of getPrefs().extraProjects) {
		if (!byCwd.has(path)) {
			byCwd.set(path, { path, name: basename(path) || path, sessionCount: 0, lastActivity: 0, exists: true });
		}
	}
	const projects = [...byCwd.values()];
	await mapLimit(projects, FS_CONCURRENCY, async project => {
		project.exists = await stat(project.path).then(
			s => s.isDirectory(),
			() => false,
		);
	});
	return projects.sort((a, b) => b.lastActivity - a.lastActivity);
}

export async function listProjects(): Promise<ProjectSummary[]> {
	return buildProjects(await allSessions());
}

/** Coalesced projects, recent chats and expanded-project lists from a single session walk. */
export async function sessionsSnapshot(
	expandedProjects: readonly string[] = [],
	recentLimit = 36,
): Promise<SessionsSnapshot> {
	const sessions = await allSessions();
	const projects = await buildProjects(sessions);
	const limit = typeof recentLimit === "number" && Number.isFinite(recentLimit) ? Math.max(0, Math.trunc(recentLimit)) : 36;
	const recent = sessions.filter(session => !session.archived).slice(0, limit);
	const requested = Array.isArray(expandedProjects)
		? [...new Set(expandedProjects.filter((cwd): cwd is string => typeof cwd === "string" && !FORBIDDEN_RECORD_KEYS.has(cwd)))]
		: [];
	const grouped = new Map<string, SessionSummary[]>();
	for (const cwd of requested) grouped.set(cwd, []);
	if (grouped.size > 0) {
		for (const session of sessions) {
			grouped.get(session.cwd)?.push(session);
		}
	}
	const byProject: Record<string, SessionSummary[]> = Object.fromEntries(grouped);
	return { projects, recent, byProject };
}

export async function readSessionFile(file: string): Promise<string> {
	const root = sessionsDir(await userEnv());
	return readBoundedContainedFile({
		root,
		file,
		maxBytes: MAX_SESSION_READ_BYTES,
		validateRelative: parts => {
			const leaf = parts[parts.length - 1];
			return parts.length >= 1 && leaf !== undefined && leaf.endsWith(".jsonl");
		},
		label: "session file",
	});
}

export async function readPlanFile(file: string): Promise<string> {
	const root = sessionsDir(await userEnv());
	return readBoundedContainedFile({
		root,
		file,
		maxBytes: MAX_PLAN_READ_BYTES,
		validateRelative: parts => {
			const folder = parts[2];
			const leaf = parts[3];
			return (
				parts.length === 4 &&
				folder !== undefined &&
				leaf !== undefined &&
				(process.platform === "win32" ? folder.toLowerCase() === "local" : folder === "local") &&
				/plan\.md$/i.test(leaf)
			);
		},
		label: "plan file",
	});
}

export async function sessionFileSize(file: string): Promise<number | null> {
	try {
		const info = await stat(file);
		return info.isFile() ? info.size : null;
	} catch {
		return null;
	}
}

export interface SessionsChangedInfo {
	hasRename: boolean;
}

let watcher: FSWatcher | null = null;
let ancestorWatcher: FSWatcher | null = null;
let watchedAncestor: string | null = null;
let pinsWatcher: FSWatcher | null = null;
let pending: NodeJS.Timeout | undefined;
let pendingHasRename = false;
let watchDesired = false;
let watchGen = 0;
let promotingWatcher: Promise<void> | null = null;
let promoteAgain = false;
let promoteEmitOnAttach = false;
const changeListeners = new Set<(info: SessionsChangedInfo) => void>();

/** Main-process subscribers to session-folder changes (e.g. hosts learning their new session file). */
export function onSessionsChanged(listener: (info: SessionsChangedInfo) => void): () => void {
	changeListeners.add(listener);
	return () => {
		changeListeners.delete(listener);
	};
}

function scheduleSessionsChanged(hasRename: boolean): void {
	if (hasRename) pendingHasRename = true;
	if (pending) return;
	pending = setTimeout(() => {
		pending = undefined;
		const info: SessionsChangedInfo = { hasRename: pendingHasRename };
		pendingHasRename = false;
		broadcast("sessions:changed", { cwd: null });
		for (const listener of changeListeners) listener(info);
	}, 400);
	pending.unref();
}

async function isDirectory(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isDirectory();
	} catch {
		return false;
	}
}

async function findNearestExistingDir(target: string): Promise<string | null> {
	let current = resolve(target);
	for (;;) {
		if (await isDirectory(current)) return current;
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

function segmentMatches(actual: string, expected: string): boolean {
	return process.platform === "win32" ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
}

function isFatalWatchLimitError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code === "ENOSPC" || code === "EMFILE" || code === "ENFILE";
}

function closeWatcher(target: FSWatcher | null): void {
	if (!target) return;
	try {
		target.close();
	} catch {
		// Ignore close errors on already-failed watchers.
	}
}

const MAX_ATTACH_ATTEMPTS = 8;

async function attachPinsWatcher(agent: string, expectedGen: number): Promise<void> {
	if (!watchDesired || watchGen !== expectedGen || pinsWatcher) return;
	if (!(await isDirectory(agent))) return;
	if (!watchDesired || watchGen !== expectedGen || pinsWatcher) return;
	try {
		const next = watch(agent, (_event, name) => {
			if (name && !segmentMatches(name.toString(), "session-pins.json")) return;
			invalidatePinnedSessionIdsCache();
			markSessionsDirty();
			broadcast("sessions:changed", { cwd: null });
			for (const listener of changeListeners) listener({ hasRename: false });
		});
		next.on("error", error => {
			console.warn("[visual-omp] Session pins watcher error:", error instanceof Error ? error.message : String(error));
			if (pinsWatcher === next) {
				pinsWatcher = null;
				watchingAgent = null;
				invalidatePinnedSessionIdsCache();
				markSessionsDirty();
			}
			closeWatcher(next);
		});
		pinsWatcher = next;
		watchingAgent = agent;
	} catch {
		pinsWatcher = null;
		watchingAgent = null;
	}
}

async function attachSessionsOrAncestor(root: string, agent: string, expectedGen: number, emitOnAttach: boolean): Promise<void> {
	const resolvedRoot = resolve(root);
	let shouldEmit = emitOnAttach;

	for (let attempt = 0; attempt < MAX_ATTACH_ATTEMPTS; attempt++) {
		if (!watchDesired || watchGen !== expectedGen) return;
		await attachPinsWatcher(agent, expectedGen);
		if (!watchDesired || watchGen !== expectedGen) return;

		if (await isDirectory(root)) {
			if (!watchDesired || watchGen !== expectedGen) return;
			closeWatcher(ancestorWatcher);
			ancestorWatcher = null;
			watchedAncestor = null;
			closeWatcher(watcher);
			watcher = null;
			sessionsWatcherActive = false;
			watchingRoot = null;
			try {
				const next = watch(root, { recursive: true }, eventType => {
					markSessionsDirty();
					scheduleSessionsChanged(eventType === "rename");
				});
				next.on("error", error => {
					console.warn("[visual-omp] Session folder watcher error:", error instanceof Error ? error.message : String(error));
					if (watcher === next) {
						watcher = null;
						sessionsWatcherActive = false;
						watchingRoot = null;
						markSessionsDirty();
					}
					closeWatcher(next);
					if (watchDesired && watchGen === expectedGen && !isFatalWatchLimitError(error)) {
						void tryPromoteWatcher(root, agent, expectedGen);
					}
				});
				watcher = next;
				watchingRoot = root;
				sessionsWatcherActive = true;
				if (shouldEmit) {
					markSessionsDirty();
					scheduleSessionsChanged(true);
				}
				return;
			} catch (error) {
				sessionsWatcherActive = false;
				watchingRoot = null;
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
					console.warn("[visual-omp] Could not watch sessions folder:", error instanceof Error ? error.message : String(error));
					return;
				}
			}
		}

		// Fresh-install recovery: watch the nearest existing ancestor until ~/.omp/agent/sessions appears.
		const ancestor = await findNearestExistingDir(root);
		if (!ancestor || !watchDesired || watchGen !== expectedGen) return;
		// Never attach a non-recursive ancestor watcher to `root` itself; retry direct promotion instead.
		if (ancestor === resolvedRoot) {
			shouldEmit = true;
			continue;
		}
		if (ancestorWatcher && watchedAncestor === ancestor) return;

		const rel = relative(ancestor, resolvedRoot);
		const nextSegment = rel.split(sep).filter(Boolean)[0] ?? null;
		closeWatcher(ancestorWatcher);
		ancestorWatcher = null;
		watchedAncestor = null;
		try {
			const next = watch(ancestor, (_event, name) => {
				if (name && nextSegment && !segmentMatches(name.toString(), nextSegment)) return;
				void tryPromoteWatcher(root, agent, expectedGen, true);
			});
			next.on("error", error => {
				console.warn("[visual-omp] Session ancestor watcher error:", error instanceof Error ? error.message : String(error));
				if (ancestorWatcher === next) {
					ancestorWatcher = null;
					watchedAncestor = null;
				}
				closeWatcher(next);
				if (watchDesired && watchGen === expectedGen && !isFatalWatchLimitError(error)) {
					void tryPromoteWatcher(root, agent, expectedGen, true);
				}
			});
			ancestorWatcher = next;
			watchedAncestor = ancestor;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				continue;
			}
			console.warn("[visual-omp] Could not watch session ancestor folder:", error instanceof Error ? error.message : String(error));
			return;
		}

		// Close the race where `root` or an intermediate folder appeared before the ancestor watcher attached.
		const latestAncestor = await findNearestExistingDir(root);
		if (!latestAncestor || !watchDesired || watchGen !== expectedGen) return;
		if (latestAncestor !== ancestor) {
			shouldEmit = true;
			continue;
		}
		return;
	}
}

async function tryPromoteWatcher(root: string, agent: string, expectedGen: number, emitOnAttach = false): Promise<void> {
	if (!watchDesired || watchGen !== expectedGen) return;
	if (emitOnAttach) promoteEmitOnAttach = true;
	if (promotingWatcher) {
		promoteAgain = true;
		return promotingWatcher;
	}
	const run = async (): Promise<void> => {
		do {
			promoteAgain = false;
			const shouldEmit = promoteEmitOnAttach;
			promoteEmitOnAttach = false;
			await attachSessionsOrAncestor(root, agent, expectedGen, shouldEmit);
		} while (promoteAgain && watchDesired && watchGen === expectedGen && !sessionsWatcherActive);
	};
	const work = run().finally(() => {
		if (promotingWatcher === work) promotingWatcher = null;
	});
	promotingWatcher = work;
	return work;
}

/**
 * Watch the sessions tree and tell renderers when anything changes. Throttled, so a session omp
 * keeps appending to still refreshes the lists every 400ms instead of never.
 */
export async function watchSessions(): Promise<void> {
	stopWatchingSessions();
	watchDesired = true;
	const expectedGen = ++watchGen;
	const env = await userEnv();
	if (!watchDesired || watchGen !== expectedGen) return;
	const root = sessionsDir(env);
	const agent = agentDir(env);
	await attachSessionsOrAncestor(root, agent, expectedGen, false);
}

export function stopWatchingSessions(): void {
	watchDesired = false;
	watchGen++;
	sessionsWatcherActive = false;
	watchingRoot = null;
	watchingAgent = null;
	pendingHasRename = false;
	promotingWatcher = null;
	promoteAgain = false;
	promoteEmitOnAttach = false;
	if (pending) {
		clearTimeout(pending);
		pending = undefined;
	}
	closeWatcher(watcher);
	watcher = null;
	closeWatcher(ancestorWatcher);
	ancestorWatcher = null;
	watchedAncestor = null;
	closeWatcher(pinsWatcher);
	pinsWatcher = null;
	markSessionsDirty();
}
