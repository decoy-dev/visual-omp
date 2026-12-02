import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { normalizeWorktreePath } from "./parse";

export interface WorktreeRemovalReservation {
	readonly token: symbol;
	readonly keys: ReadonlySet<string>;
	release(): void;
}

export interface WorktreePathOptions {
	realpathFn?: (target: string) => Promise<string>;
	platform?: NodeJS.Platform;
}

const activeRemovals = new Map<symbol, Set<string>>();

/** Normalize a path for worktree containment checks (resolving relative segments on the current OS). */
export function worktreePathKey(target: string, platform: NodeJS.Platform = process.platform): string {
	const resolved = platform === process.platform ? resolve(target) : target;
	return normalizeWorktreePath(resolved, platform);
}

/** Whether `candidateKey` is the worktree itself or inside it (never a sibling sharing a prefix). */
export function isPathKeyInsideWorktree(candidateKey: string, worktreeKey: string): boolean {
	if (!candidateKey || !worktreeKey) return false;
	return candidateKey === worktreeKey || candidateKey.startsWith(`${worktreeKey}/`);
}

/** Resolve both the raw normalized key and canonical realpath key for `target`. */
export async function resolveWorktreeKeys(target: string, options?: WorktreePathOptions): Promise<Set<string>> {
	const platform = options?.platform ?? process.platform;
	const rp = options?.realpathFn ?? realpath;
	const keys = new Set<string>([worktreePathKey(target, platform)]);
	const real = await rp(target).catch(() => null);
	if (real) keys.add(worktreePathKey(real, platform));
	return keys;
}

/** Whether any key in `candidateKeys` lies inside any key in `worktreeKeys` (directional, for startup checks). */
export function keysOverlapWorktree(candidateKeys: Iterable<string>, worktreeKeys: Iterable<string>): boolean {
	for (const candidate of candidateKeys) {
		for (const worktree of worktreeKeys) {
			if (isPathKeyInsideWorktree(candidate, worktree)) return true;
		}
	}
	return false;
}

/** Whether two worktree key sets overlap in either containment direction (symmetric, for removal reservations). */
export function reservationsOverlap(a: Iterable<string>, b: Iterable<string>): boolean {
	return keysOverlapWorktree(a, b) || keysOverlapWorktree(b, a);
}

/** Whether any worktree removal is currently active. */
export function hasActiveWorktreeRemovals(): boolean {
	return activeRemovals.size > 0;
}

/** Whether any active worktree removal reservation (other than an optional owning `exemptToken`) covers `candidateKeys`. */
export function isWorktreeRemovalReserved(candidateKeys: Iterable<string>, exemptToken?: symbol): boolean {
	for (const [token, reserved] of activeRemovals.entries()) {
		if (exemptToken !== undefined && token === exemptToken) continue;
		if (keysOverlapWorktree(candidateKeys, reserved)) return true;
	}
	return false;
}

/** Reject synchronously when `candidateKeys` lies inside a worktree currently reserved for removal. */
export function assertWorktreeNotRemoving(candidateKeys: Iterable<string>, exemptToken?: symbol): void {
	if (isWorktreeRemovalReserved(candidateKeys, exemptToken)) {
		throw new Error("This separate copy is being removed. Wait for removal to finish before starting work in it.");
	}
}

/**
 * Reserve a canonical worktree for removal until `release()` runs.
 * Installs the normalized key synchronously, then adds the canonical realpath key so concurrent
 * host, terminal and handoff startups cannot slip in during identity checks, watcher suspension or git deletion.
 */
export async function reserveWorktreeRemoval(
	worktreePath: string,
	options?: WorktreePathOptions,
): Promise<WorktreeRemovalReservation> {
	const platform = options?.platform ?? process.platform;
	const rawKey = worktreePathKey(worktreePath, platform);
	for (const otherKeys of activeRemovals.values()) {
		if (reservationsOverlap([rawKey], otherKeys)) {
			throw new Error("This separate copy is already being removed.");
		}
	}
	const token = Symbol("worktree-removal");
	const keys = new Set<string>([rawKey]);
	activeRemovals.set(token, keys);
	try {
		const rp = options?.realpathFn ?? realpath;
		const real = await rp(worktreePath).catch(() => null);
		if (real) {
			const realKey = worktreePathKey(real, platform);
			if (!keys.has(realKey)) {
				for (const [otherToken, otherKeys] of activeRemovals.entries()) {
					if (otherToken !== token && reservationsOverlap([realKey], otherKeys)) {
						throw new Error("This separate copy is already being removed.");
					}
				}
				keys.add(realKey);
			}
		}
	} catch (error) {
		activeRemovals.delete(token);
		throw error;
	}
	return {
		token,
		keys,
		release() {
			activeRemovals.delete(token);
		},
	};
}

/** Whether `candidate` lies inside any key in `worktreeKeys` (resolving `candidate`'s realpath). */
export async function pathInsideWorktreeKeys(
	candidate: string,
	worktreeKeys: Iterable<string>,
	options?: WorktreePathOptions,
): Promise<boolean> {
	const candidateKeys = await resolveWorktreeKeys(candidate, options);
	return keysOverlapWorktree(candidateKeys, worktreeKeys);
}

/**
 * Whether `a` and `b` refer to the exact same path.
 * When both paths resolve via `realpath`, compares only their resolved canonical identities;
 * otherwise falls back to platform-aware path normalization (macOS `/private` aliases and Windows casing).
 */
export async function sameCanonicalPath(
	a: string,
	b: string,
	options?: WorktreePathOptions,
): Promise<boolean> {
	const platform = options?.platform ?? process.platform;
	const rp = options?.realpathFn ?? realpath;
	const [aReal, bReal] = await Promise.all([rp(a).catch(() => null), rp(b).catch(() => null)]);
	if (aReal !== null && bReal !== null) {
		return worktreePathKey(aReal, platform) === worktreePathKey(bReal, platform);
	}
	return worktreePathKey(aReal ?? a, platform) === worktreePathKey(bReal ?? b, platform);
}
