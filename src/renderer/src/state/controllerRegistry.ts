import { useComposerDrafts } from "../chat/composer/drafts";
import { reconcileUnseen } from "../features/onboarding/attention";
import { chatTitle } from "../shell/hooks";
import type { AppState, AppStoreHandle, ChatTab } from "./appTypes";
import { releaseKeepsNumbers } from "./chatSelection";
import { type ClosedChat, pushClosed, takeReopenable } from "./closedChats";
import { type DockLayout, keepLayouts, keepsChatOpen, layoutFor } from "./dockLayout";
import { onScreen } from "./dockSelectors";
import { SessionController } from "./session";

export interface RunningHostSummary {
	hostId: string;
	phase: string;
	sessionFile: string | null;
}

const controllers = new Map<string, SessionController>();

let tabSeq = 0;
export function newTabId(): string {
	return `t${Date.now().toString(36)}${(tabSeq++).toString(36)}`;
}

/** Open chats, most recently shown first (picks the chat that "Open side by side" puts beside the focused one). */
let recentTabs: string[] = [];
/** Chats closed in this window, newest first, for "Reopen closed chat". */
let closedChats: ClosedChat[] = [];
/** Set once init() has adopted running omp hosts; before that a restored chat may still have one. */
let hostsAdopted = false;
const adoption = Promise.withResolvers<void>();

/** Resolves once init() has adopted running omp hosts, so a quit asked as the window opens sees every running chat. */
export function whenHostsAdopted(): Promise<void> {
	return adoption.promise;
}

export function isHostsAdopted(): boolean {
	return hostsAdopted;
}

/** The SessionController behind an open chat. */
export function controllerFor(tabId: string | null | undefined): SessionController | null {
	return tabId ? (controllers.get(tabId) ?? null) : null;
}

/** Every live controller (quit warnings, notifications). */
export function allControllers(): SessionController[] {
	return [...controllers.values()];
}

export function retargetTabControllerAndDrafts(fromTabId: string, toTab: ChatTab, store: AppStoreHandle): SessionController {
	const controller = ensureController(store, toTab);
	controllers.delete(fromTabId);
	const drafts = useComposerDrafts.getState();
	drafts.setDraft(toTab.id, drafts.drafts[fromTabId] ?? "");
	drafts.addAttachments(toTab.id, drafts.attachments[fromTabId] ?? []);
	drafts.setMode(toTab.id, drafts.modes[fromTabId] ?? null);
	drafts.forget(fromTabId);
	return controller;
}

export function ensureController(store: AppStoreHandle, tab: ChatTab, extraArgs?: string[]): SessionController {
	let controller = controllers.get(tab.id);
	if (!controller) {
		controller = new SessionController({ tabId: tab.id, projectPath: tab.projectPath, sessionFile: tab.sessionFile, extraArgs });
		controllers.set(tab.id, controller);
		controller.setForeground(onScreen(store.getState(), tab.id));
		if (tab.sessionFile) {
			void controller.loadHistory();
			void controller.checkOwnership();
		}
		const synced = controller;
		synced.subscribe(() => {
			const file = synced.sessionFile;
			const current = store.getState().tabs.find(entry => entry.id === tab.id);
			if (current && (current.sessionFile !== file || current.projectPath !== synced.projectPath)) {
				store.setState(state => ({ tabs: state.tabs.map(entry => (entry.id === tab.id ? { ...entry, sessionFile: file, projectPath: synced.projectPath } : entry)) }));
			}
		});
	}
	return controller;
}

/** Show an open chat, or focus its half of a split. */
export function showTab(store: AppStoreHandle, tabId: string): void {
	const tab = store.getState().tabs.find(entry => entry.id === tabId);
	if (!tab) return;
	ensureController(store, tab);
	store.setState(state => ({
		...(state.splitTabId === tabId ? { focusedSplit: "secondary" as const } : { activeTabId: tabId, focusedSplit: "primary" as const }),
		activeProject: tab.projectPath,
		view: "chat",
		chatOverDock: true,
	}));
}

/** The most recently shown open chat other than `exclude`. */
export function recentOtherTab(tabs: readonly ChatTab[], exclude: (string | null)[]): string | null {
	const open = tabs.filter(tab => !exclude.includes(tab.id));
	return recentTabs.find(id => open.some(tab => tab.id === id)) ?? open.at(-1)?.id ?? null;
}

export function trackFocusedTab(tabId: string | null): void {
	if (tabId && recentTabs[0] !== tabId) recentTabs = [tabId, ...recentTabs.filter(id => id !== tabId)];
}

export async function resolvePathsAndAdoptHosts(
	store: AppStoreHandle,
	initialPaths: readonly string[],
	initialCanonical: readonly string[],
	running: readonly RunningHostSummary[],
): Promise<void> {
	const restored = store.getState();
	const afterTourPaths = [...new Set([
		...restored.tabs.map(tab => tab.projectPath), ...restored.expandedProjects,
		...(restored.activeProject ? [restored.activeProject] : []),
	])];
	const resolvedPaths = new Map(initialPaths.map((path, index) => [path, initialCanonical[index] ?? path]));
	const extraPaths = afterTourPaths.filter(path => !resolvedPaths.has(path));
	if (extraPaths.length) {
		const extraCanonical = await window.vomp.invoke("project:paths", extraPaths);
		for (let i = 0; i < extraPaths.length; i++) {
			resolvedPaths.set(extraPaths[i]!, extraCanonical[i] ?? extraPaths[i]!);
		}
	}
	if (afterTourPaths.length) {
		const tabs = store.getState().tabs.map(tab => {
			const path = resolvedPaths.get(tab.projectPath) ?? tab.projectPath;
			if (path === tab.projectPath) return tab;
			controllers.get(tab.id)?.restoreProjectPath(path);
			return { ...tab, projectPath: path };
		});
		store.setState(state => ({
			tabs: tabs.every((tab, index) => tab === state.tabs[index]) ? state.tabs : tabs,
			activeProject: state.activeProject ? resolvedPaths.get(state.activeProject) ?? state.activeProject : null,
			expandedProjects: [...new Set(state.expandedProjects.map(path => resolvedPaths.get(path) ?? path))],
		}));
	}
	const adopted = new Set<string>();
	for (const tab of store.getState().tabs) {
		const controller = ensureController(store, tab);
		const host = running.find(entry => entry.phase !== "exited" && entry.sessionFile === tab.sessionFile && !adopted.has(entry.hostId));
		if (host) {
			adopted.add(host.hostId);
			controller.attach(host as Parameters<SessionController["attach"]>[0]);
		}
	}
	for (const host of running) if (host.phase !== "exited" && !adopted.has(host.hostId)) void window.vomp.invoke("host:stop", host.hostId);
	hostsAdopted = true;
	adoption.resolve();
}

export function reconcileRemovedTabState(state: AppState): Partial<AppState> | null {
	recentTabs = recentTabs.filter(id => state.tabs.some(tab => tab.id === id));
	const openChatIds = state.tabs.map(tab => tab.id);
	const openSet = new Set(openChatIds);
	const docks = keepLayouts(state.docks, openChatIds);
	const unseenChats = reconcileUnseen(state.unseenChats, { openChatIds, shownChatIds: [], focused: false });
	let btwDrawers = state.btwDrawers;
	for (const id of Object.keys(state.btwDrawers)) {
		if (!openSet.has(id)) {
			if (btwDrawers === state.btwDrawers) btwDrawers = { ...state.btwDrawers };
			delete btwDrawers[id];
		}
	}
	return docks !== state.docks || unseenChats !== state.unseenChats || btwDrawers !== state.btwDrawers
		? { docks, unseenChats, btwDrawers }
		: null;
}

export function archiveClosedTab(tabId: string, closing: ChatTab | undefined, dock: DockLayout | undefined): SessionController | undefined {
	const controller = controllers.get(tabId);
	controllers.delete(tabId);
	const drafts = useComposerDrafts.getState();
	if (closing?.sessionFile) {
		const title = chatTitle(controller?.getSnapshot() ?? null, closing.title);
		closedChats = pushClosed(closedChats, {
			projectPath: closing.projectPath,
			sessionFile: closing.sessionFile,
			title,
			draft: drafts.drafts[tabId] ?? "",
			dock,
		});
	}
	drafts.forget(tabId);
	return controller;
}

export async function takeNextReopenableChat(isOpenFile: (file: string) => boolean): Promise<ClosedChat | null> {
	const { chat, skipped } = await takeReopenable(
		closedChats,
		isOpenFile,
		file => window.vomp.invoke("fs:exists", file),
	);
	const taken = chat ? [chat, ...skipped] : skipped;
	closedChats = closedChats.filter(entry => !taken.includes(entry));
	return chat;
}

export function restoreClosedChat(chat: ClosedChat): void {
	closedChats = pushClosed(closedChats, chat);
}

/** A closed chat is waiting on the "Reopen closed chat" stack (its file may since have gone). */
export function canReopenChat(): boolean {
	return closedChats.length > 0;
}

/**
 * Release rule: an open chat the user moved away from goes back to being a saved row when omp never started for
 * it (it only showed the saved transcript), nothing was sent, its composer holds no text or files, its side panel is
 * closed at the default width (`keepsChatOpen`), and removing it renumbers no chat that was already open
 * (`releaseKeepsNumbers`; `before` is the list before this change).
 */
export function releaseIfUnused(store: AppStoreHandle, tabId: string, before: readonly ChatTab[]): void {
	const state = store.getState();
	const controller = controllers.get(tabId);
	if (!controller || tabId === state.activeTabId || tabId === state.splitTabId || tabId === state.terminalTabId) return;
	if (state.unseenChats[tabId]) return;
	if (!releaseKeepsNumbers(tabId, state.tabs, before)) return;
	if (controller.getSnapshot().mode !== "history" || controller.hostId || controller.inputSent) return;
	if (keepsChatOpen(layoutFor(state.docks, tabId))) return;
	const drafts = useComposerDrafts.getState();
	if (drafts.drafts[tabId]?.trim() || (drafts.attachments[tabId]?.length ?? 0) > 0) return;
	controllers.delete(tabId);
	recentTabs = recentTabs.filter(id => id !== tabId);
	store.setState(current => ({ tabs: current.tabs.filter(tab => tab.id !== tabId) }));
	drafts.forget(tabId);
	void controller.dispose();
}

export function syncForegroundControllers(state: Pick<AppState, "view" | "activeTabId" | "splitTabId">): void {
	for (const [tabId, controller] of controllers) controller.setForeground(onScreen(state, tabId));
}

/**
 * A chat can still move to another folder while nothing has been sent: no input sent or on its
 * way (recorded synchronously by the controller, so delayed collab frames cannot hide it), no saved
 * session file, no conversation entries, nothing queued, not working, and not read-only.
 */
export function canRetarget(controller: SessionController): boolean {
	const view = controller.getSnapshot();
	if (controller.inputSent || controller.sessionFile || view.readOnly || view.working || view.queue.length > 0) return false;
	return !view.guest?.entries.some(entry => entry.type === "message" || entry.type === "custom_message");
}
