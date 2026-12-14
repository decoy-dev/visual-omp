import { type BulkCloseScope, confirmBulkClose, confirmTabClose } from "../registry/guards";
import type { AppStoreHandle } from "./appTypes";
import { workInFlight } from "./chatWork";
import { controllerFor } from "./controllerRegistry";

let closingMany: { key: string; promise: Promise<number | null> } | null = null;

/** Close an open chat, asking first while omp is replying or helpers are working in it (`registry/guards.ts`). */
export async function closeChatWith(store: AppStoreHandle, tabId: string): Promise<void> {
	if (workInFlight(controllerFor(tabId)?.getSnapshot() ?? null) && !(await confirmTabClose(tabId))) return;
	await store.getState().closeTab(tabId);
}

/**
 * Close `tabIds` in that order once the bulk close dialog approves, awaiting each omp worktree decision before the
 * next close. An idle approval checks each chat again just before closing it, so one that started working stays open.
 * The same request made again while it runs shares its result; a different one waits for it to finish and then asks
 * about its own chats. Resolves with how many chats closed, or null when the dialog was cancelled or nothing was open.
 */
export function closeChatsWith(store: AppStoreHandle, tabIds: readonly string[], scope: BulkCloseScope): Promise<number | null> {
	const key = `${scope}\0${tabIds.join("\0")}`;
	if (closingMany?.key === key) return closingMany.promise;
	const run = async (): Promise<number | null> => {
		const open = new Set(store.getState().tabs.map(tab => tab.id));
		const targets = tabIds.filter(id => open.has(id));
		if (targets.length === 0) return null;
		const approval = await confirmBulkClose(targets, scope);
		if (!approval) return null;
		const isOpen = (tabId: string) => store.getState().tabs.some(tab => tab.id === tabId);
		let closed = 0;
		for (const tabId of approval.tabIds) {
			if (!isOpen(tabId) || (approval.stillIdle && !approval.stillIdle(tabId))) continue;
			await store.getState().closeTab(tabId);
			if (!isOpen(tabId)) closed++;
		}
		approval.done?.(closed, targets.filter(isOpen).length);
		return closed;
	};
	const promise = (closingMany ? closingMany.promise.then(run, run) : run()).finally(() => {
		if (closingMany?.promise === promise) closingMany = null;
	});
	closingMany = { key, promise };
	return promise;
}
