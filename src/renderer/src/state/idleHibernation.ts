import { useComposerDrafts } from "../chat/composer/drafts";
import type { AppStoreHandle } from "./appTypes";
import { controllerFor } from "./controllerRegistry";
import { onScreen } from "./dockSelectors";
import type { HibernationEligibilityContext } from "./session";

export const IDLE_HIBERNATE_MS = 15 * 60_000;
export const SOFT_HOST_CAP = 8;
export const SOFT_CAP_MIN_IDLE_MS = 60_000;
export const HIBERNATION_SWEEP_MS = 60_000;

export interface HibernationCandidate {
	tabId: string;
	isLive: boolean;
	eligible: boolean;
	lastActiveAt: number;
}

export interface SelectHibernationOptions {
	idleMs?: number;
	softCap?: number;
	softCapMinIdleMs?: number;
}

/**
 * Pick live chats to return to saved history mode: first any eligible chat idle for at least
 * `idleMs`, then oldest eligible chats idle at least `softCapMinIdleMs` until live hosts fit
 * under `softCap`.
 */
export function selectHibernationCandidates(
	items: readonly HibernationCandidate[],
	now: number,
	options: SelectHibernationOptions = {},
): string[] {
	const idleMs = options.idleMs ?? IDLE_HIBERNATE_MS;
	const softCap = options.softCap ?? SOFT_HOST_CAP;
	const softCapMinIdleMs = options.softCapMinIdleMs ?? SOFT_CAP_MIN_IDLE_MS;

	const selected = new Set<string>();
	let liveCount = 0;
	for (const item of items) {
		if (item.isLive) liveCount++;
		if (item.isLive && item.eligible && now - item.lastActiveAt >= idleMs) {
			selected.add(item.tabId);
		}
	}

	let remainingLive = liveCount - selected.size;
	if (remainingLive > softCap) {
		const overflow = items
			.filter(item => item.isLive && item.eligible && !selected.has(item.tabId) && now - item.lastActiveAt >= softCapMinIdleMs)
			.sort((a, b) => a.lastActiveAt - b.lastActiveAt);
		for (const item of overflow) {
			if (remainingLive <= softCap) break;
			selected.add(item.tabId);
			remainingLive--;
		}
	}
	return [...selected];
}

function buildEligibilityContext(store: AppStoreHandle, tabId: string): HibernationEligibilityContext {
	const state = store.getState();
	const drafts = useComposerDrafts.getState();
	return {
		isForeground: onScreen(state, tabId) || state.terminalTabId === tabId,
		hasUnsentDraft: Boolean(drafts.drafts[tabId]?.trim()),
		hasAttachments: (drafts.attachments[tabId]?.length ?? 0) > 0,
		hasUnseen: Boolean(state.unseenChats[tabId]),
		hasBtwOpen: Boolean(state.btwDrawers[tabId]),
	};
}

let sweeping = false;

/** Hibernate inactive saved chats when enabled in preferences; re-checks eligibility per chat. */
export async function sweepIdleHosts(store: AppStoreHandle, now = Date.now()): Promise<string[]> {
	if (sweeping || store.getState().prefs?.hibernateIdleChats !== true) return [];
	sweeping = true;
	const hibernated: string[] = [];
	try {
		const state = store.getState();
		const contexts = new Map<string, HibernationEligibilityContext>();
		const candidates: HibernationCandidate[] = [];
		for (const tab of state.tabs) {
			const controller = controllerFor(tab.id);
			if (!controller) continue;
			const view = controller.getSnapshot();
			const ctx = buildEligibilityContext(store, tab.id);
			contexts.set(tab.id, ctx);
			candidates.push({
				tabId: tab.id,
				isLive: view.mode === "live" && view.host?.phase === "live",
				eligible: controller.canHibernate(ctx),
				lastActiveAt: controller.lastActiveAt,
			});
		}
		const targetIds = selectHibernationCandidates(candidates, now);
		for (const tabId of targetIds) {
			if (store.getState().prefs?.hibernateIdleChats !== true) break;
			const controller = controllerFor(tabId);
			if (!controller) continue;
			const latestCtx = buildEligibilityContext(store, tabId);
			if (await controller.hibernate(latestCtx)) {
				hibernated.push(tabId);
			}
		}
		return hibernated;
	} finally {
		sweeping = false;
	}
}
