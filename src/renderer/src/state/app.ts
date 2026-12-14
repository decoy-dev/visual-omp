/**
 * App-wide UI state: projects and their sessions, open chats (`tabs`, with an optional split), layout,
 * and overlays. Chat behaviour lives in `SessionController`s keyed by open-chat id (see `controllerRegistry.ts`).
 * Open chats keep running while another one shows; the sidebar lists them and switches between them.
 * Layout, open chats and each chat's side panel (`docks`, see `dockLayout.ts`) persist to localStorage so the
 * window comes back the way it was left.
 */
import type { AppPreferences, SessionsSnapshot } from "@shared/ipc";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { useComposerDrafts } from "../chat/composer/drafts";
import { reconcileUnseen } from "../features/onboarding/attention";
import { usableNewChatFolderWith } from "../features/projects/newChatFolderCheck";
import type { BulkCloseScope } from "../registry/guards";
import { closeChatWith, closeChatsWith } from "./appClosing";
import type { AppState, ChatTab, MainView, OpenPage, OpenSheet } from "./appTypes";
import { normalizeRestoredChatSelection } from "./chatSelection";
import {
	allControllers, archiveClosedTab, canReopenChat, canRetarget, controllerFor, ensureController,
	isHostsAdopted, newTabId, recentOtherTab, reconcileRemovedTabState, releaseIfUnused,
	resolvePathsAndAdoptHosts, restoreClosedChat, retargetTabControllerAndDrafts, showTab,
	syncForegroundControllers, takeNextReopenableChat, trackFocusedTab, whenHostsAdopted,
} from "./controllerRegistry";
import { keepLayouts, layoutFor, moveLayout, withLayout } from "./dockLayout";
import {
	currentDock, DOCK_INSET, dockKey, dockTooNarrow, dockVisible, focusedTabId,
	followSidebarNavFocus, MAIN_ID, MIN_CHAT_WIDTH, requestDock, SIDEBAR_ID, useWindowWidth, viewHidesDock,
} from "./dockSelectors";
import { whenLeaving } from "./leaveGuard";
import { migrateSavedLayout, readSavedLayout } from "./savedLayout";
import { HIBERNATION_SWEEP_MS, sweepIdleHosts } from "./idleHibernation";
import type { SessionController } from "./session";

export {
	allControllers, type AppState, canReopenChat, canRetarget, type ChatTab, controllerFor, currentDock,
	DOCK_INSET, dockKey, dockTooNarrow, dockVisible, focusedTabId, MAIN_ID, type MainView, MIN_CHAT_WIDTH,
	type OpenPage, type OpenSheet, SIDEBAR_ID, useWindowWidth, viewHidesDock, whenHostsAdopted,
};

/** Where New chat and Home start a chat: the folder chosen in Settings, else omp's unscoped folder. */
export function newChatFolder(state: Pick<AppState, "prefs" | "defaultChatFolder">): string | null {
	return state.prefs?.newChatFolder ?? state.defaultChatFolder;
}

let pageSeq = 0;
/** Focused element when the current page opened. */
let pageOpener: HTMLElement | null = null;
let startupListenersAttached = false;
let ompStatusSeq = 0;
let ompRecoveryDeferrals = 0;
/** Hold passive unusable-to-usable omp:status broadcasts while SetupScreen owns the check countdown. */
export function deferOmpRecovery(active: boolean): void {
	ompRecoveryDeferrals = Math.max(0, ompRecoveryDeferrals + (active ? 1 : -1));
}
let hibernationTimer: ReturnType<typeof setInterval> | undefined;

function syncHibernationSweepTimer(enabled: boolean): void {
	if (!enabled) {
		if (hibernationTimer !== undefined) {
			clearInterval(hibernationTimer);
			hibernationTimer = undefined;
		}
		return;
	}
	if (hibernationTimer !== undefined) return;
	hibernationTimer = setInterval(() => {
		void sweepIdleHosts(useApp);
	}, HIBERNATION_SWEEP_MS);
}

/** How many recent chats `refreshProjects` keeps for Home: enough to fill its list after chats of missing folders drop out. */
const RECENT_SESSIONS = 24;

function isSessionsSnapshot(value: unknown): value is SessionsSnapshot {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Partial<SessionsSnapshot>;
	return (
		Array.isArray(candidate.projects) &&
		Array.isArray(candidate.recent) &&
		candidate.byProject !== null &&
		typeof candidate.byProject === "object" &&
		!Array.isArray(candidate.byProject)
	);
}

/** `dockVisible` for controls that show or toggle the panel (header toggle, work chip), following window resizes. */
export function useDockVisible(): boolean {
	const width = useWindowWidth();
	return useApp(state => dockVisible(state, width));
}

/**
 * Show the panel on show for a while (the tour's step about it). The returned function closes it again in the same
 * chat or overview, and only when it was closed before, so a chat switch in between leaves the other chat alone.
 */
export function peekDock(): () => void {
	const state = useApp.getState();
	const key = dockKey(state);
	if (layoutFor(state.docks, key).open) return () => undefined;
	state.toggleDock(true, key);
	return () => useApp.getState().toggleDock(false, key);
}

export const useApp = create<AppState>()(
	persist(
		(set, get) => ({
			prefs: null,
			omp: null,
			projects: [],
			sessionsByProject: {},
			recentSessions: null,
			defaultChatFolder: null,
			homeDir: null,
			activeProject: null,
			view: "home",
			tabs: [],
			unseenChats: {},
			activeTabId: null,
			splitTabId: null,
			focusedSplit: "primary",
			sidebarOpen: true,
			sidebarWidth: 264,
			docks: {},
			btwDrawers: {},
			sheet: null,
			page: null,
			pageReturn: "home",
			paletteOpen: false,
			terminalTabId: null,
			search: "",
			expandedProjects: [],
			expandedChatLists: [],
			chatOverDock: false,

			async init() {
				const initial = get();
				const initialPaths = [...new Set([
					...initial.tabs.map(tab => tab.projectPath), ...initial.expandedProjects,
					...(initial.activeProject ? [initial.activeProject] : []),
				])];
				if (!startupListenersAttached) {
					startupListenersAttached = true;
					window.vomp.on("omp:status", next => {
						ompStatusSeq++;
						const current = get().omp;
						if (ompRecoveryDeferrals > 0 && current && (!current.found || !current.supported || current.refused) && next.found && next.supported && !next.refused) return;
						set({ omp: next });
					});
					window.vomp.on("app:prefs", next => {
						set({ prefs: next });
						syncHibernationSweepTimer(next?.hibernateIdleChats === true);
					});
					window.vomp.on("sessions:changed", () => {
						void get().refreshProjects();
					});
				}
				const initialOmpSeq = ompStatusSeq;
				void window.vomp.invoke("omp:status").then(omp => {
					if (initialOmpSeq === ompStatusSeq) set({ omp });
				}).catch(() => {});

				const [prefs, info, running, initialCanonical] = await Promise.all([
					window.vomp.invoke("app:prefs:get"),
					window.vomp.invoke("app:info"),
					window.vomp.invoke("host:list"),
					initialPaths.length ? window.vomp.invoke("project:paths", initialPaths) : Promise.resolve([] as string[]),
				]);
				set({ prefs, defaultChatFolder: info.defaultChatFolder, homeDir: info.homeDir ?? null });
				syncHibernationSweepTimer(prefs?.hibernateIdleChats === true);
				if (info.tourLayout) {
					const layout = readSavedLayout(info.tourLayout, { allowUnsaved: true });
					for (const tab of layout.tabs ?? []) ensureController(useApp, tab);
					set({ ...layout, view: "chat", pageReturn: "chat" });
				}
				// localStorage restores synchronously, but only main can match omp's filesystem spelling.
				// Resolve saved references before discovery or host adoption can group their chats.
				await resolvePathsAndAdoptHosts(useApp, initialPaths, initialCanonical, running);
				await get().refreshProjects();
			},

			async refreshProjects(selectFirst = true) {
				const { expandedProjects, activeProject } = get();
				const requested = [...new Set([...expandedProjects, ...(activeProject ? [activeProject] : [])])];
				const snapshot = await window.vomp.invoke("sessions:snapshot", requested, RECENT_SESSIONS).catch(() => null);
				if (isSessionsSnapshot(snapshot)) {
					set(state => ({
						projects: snapshot.projects,
						recentSessions: snapshot.recent,
						activeProject: state.activeProject ?? (selectFirst ? snapshot.projects[0]?.path ?? null : null),
						sessionsByProject: { ...state.sessionsByProject, ...snapshot.byProject },
					}));
					return;
				}
				const [projects, recentSessions] = await Promise.all([
					window.vomp.invoke("sessions:projects"),
					window.vomp.invoke("sessions:recent", RECENT_SESSIONS),
				]);
				set(state => ({ projects, recentSessions, activeProject: state.activeProject ?? (selectFirst ? projects[0]?.path ?? null : null) }));
				const expanded = get().expandedProjects;
				await Promise.all(expanded.map(path => get().loadSessions(path)));
			},

			async loadSessions(projectPath) {
				const sessions = await window.vomp.invoke("sessions:list", projectPath);
				set(state => ({ sessionsByProject: { ...state.sessionsByProject, [projectPath]: sessions } }));
			},

			async setPrefs(patch: Partial<AppPreferences>) {
				const prefs = await window.vomp.invoke("app:prefs:set", patch);
				set({ prefs });
				syncHibernationSweepTimer(prefs?.hibernateIdleChats === true);
			},

			async refreshOmp() {
				const seq = ++ompStatusSeq;
				const omp = await window.vomp.invoke("omp:status", true);
				if (seq === ompStatusSeq) set({ omp });
			},

			openProject(path) {
				void whenLeaving(() => {
					set(state => ({
						activeProject: path,
						view: "project",
						expandedProjects: state.expandedProjects.includes(path) ? state.expandedProjects : [...state.expandedProjects, path],
					}));
					void get().loadSessions(path);
				});
			},

			goHome() {
				void whenLeaving(() => set({ view: "home" }));
			},

			toggleProjectExpanded(path) {
				const expanded = get().expandedProjects;
				const open = expanded.includes(path);
				set({ expandedProjects: open ? expanded.filter(entry => entry !== path) : [...expanded, path] });
				if (!open) void get().loadSessions(path);
			},

			async newChat(projectPath, options) {
				const store = get();
				const path = projectPath ?? await usableNewChatFolderWith({
					newChatFolder: store.prefs?.newChatFolder,
					defaultChatFolder: store.defaultChatFolder,
					setNewChatFolder: next => get().setPrefs({ newChatFolder: next }),
				});
				if (!path) return null;
				const result = await whenLeaving(() => {
					const tab: ChatTab = { id: newTabId(), projectPath: path, sessionFile: null, title: null };
					const controller = ensureController(useApp, tab, options?.extraArgs);
					set(state => ({
						tabs: [...state.tabs, tab],
						activeProject: path,
						view: "chat",
						chatOverDock: true,
						...(options?.split && state.activeTabId
							? { splitTabId: tab.id, focusedSplit: "secondary" as const }
							: { activeTabId: tab.id, focusedSplit: "primary" as const }),
					}));
					// A new chat starts omp right away so the first message is quick.
					void controller.ensureLive();
					return tab.id;
				});
				return result.left ? result.value : null;
			},

			retargetChat(tabId, projectPath) {
				const old = get().tabs.find(entry => entry.id === tabId);
				const previous = controllerFor(tabId);
				if (!old || !previous || !canRetarget(previous)) return null;
				if (old.projectPath === projectPath) return tabId;
				const tab: ChatTab = { id: newTabId(), projectPath, sessionFile: null, title: null };
				const controller = retargetTabControllerAndDrafts(tabId, tab, useApp);
				const swap = (id: string | null) => (id === tabId ? tab.id : id);
				set(state => ({
					tabs: state.tabs.map(entry => (entry.id === tabId ? tab : entry)),
					// The same chat in another folder: its side panel stays as it was.
					docks: moveLayout(state.docks, tabId, tab.id),
					activeTabId: swap(state.activeTabId),
					splitTabId: swap(state.splitTabId),
					terminalTabId: swap(state.terminalTabId),
					activeProject: projectPath,
					view: "chat",
				}));
				void previous.dispose();
				void controller.ensureLive();
				useComposerDrafts.getState().focus(tab.id);
				return tab.id;
			},

			openSession(session, options) {
				void whenLeaving(() => {
					const state = get();
					// A split needs a chat on the left that is not the one being opened.
					const existing = state.tabs.find(tab => tab.sessionFile === session.file || session.previousSessionFiles?.includes(tab.sessionFile ?? ""));
					const split = options?.split === true && state.activeTabId !== null && state.activeTabId !== existing?.id;
					if (existing) {
						if (split) set({ splitTabId: existing.id, focusedSplit: "secondary", view: "chat", activeProject: session.cwd, chatOverDock: true });
						else showTab(useApp, existing.id);
						return;
					}
					const tab: ChatTab = { id: newTabId(), projectPath: session.cwd, sessionFile: session.file, title: session.title };
					ensureController(useApp, tab);
					set(current => ({
						tabs: [...current.tabs, tab],
						view: "chat",
						chatOverDock: true,
						activeProject: session.cwd,
						...(split ? { splitTabId: tab.id, focusedSplit: "secondary" as const } : { activeTabId: tab.id, focusedSplit: "primary" as const }),
					}));
				});
			},

			activateTab(tabId, options) {
				void whenLeaving(() => {
					const { activeTabId, tabs } = get();
					const tab = tabs.find(entry => entry.id === tabId);
					if (options?.split && tab && activeTabId && activeTabId !== tabId) {
						set({ splitTabId: tabId, focusedSplit: "secondary", view: "chat", activeProject: tab.projectPath, chatOverDock: true });
					} else showTab(useApp, tabId);
				});
			},

			moveTab(tabId, toIndex) {
				const tabs = get().tabs;
				const from = tabs.findIndex(tab => tab.id === tabId);
				if (from < 0 || !Number.isFinite(toIndex)) return;
				const to = Math.max(0, Math.min(tabs.length - 1, Math.trunc(toIndex)));
				if (from === to) return;
				const moved = [...tabs];
				moved.splice(to, 0, moved.splice(from, 1)[0]!);
				set({ tabs: moved });
			},

			async closeTab(tabId) {
				const closing = get().tabs.find(tab => tab.id === tabId);
				const controller = archiveClosedTab(tabId, closing, get().docks[tabId]);
				set(state => {
					const tabs = state.tabs.filter(tab => tab.id !== tabId);
					let activeTabId = state.activeTabId;
					let splitTabId = state.splitTabId === tabId ? null : state.splitTabId;
					if (activeTabId === tabId) {
						// The other half of a split takes over; otherwise the chat shown before this one.
						activeTabId = splitTabId ?? recentOtherTab(tabs, []);
						splitTabId = null;
					}
					return {
						tabs,
						activeTabId,
						splitTabId,
						focusedSplit: "primary",
						activeProject: tabs.find(tab => tab.id === activeTabId)?.projectPath ?? state.activeProject,
						// With no chat left to show, the chat view gives way to Home; a page or overview stays, and Back
						// from a page that replaced a chat then returns Home.
						view: state.view === "chat" && !activeTabId ? "home" : state.view,
						pageReturn: state.pageReturn === "chat" && !activeTabId ? "home" : state.pageReturn,
						terminalTabId: state.terminalTabId === tabId ? null : state.terminalTabId,
					};
				});
				await controller?.dispose();
			},

			async reopenClosedChat() {
				const chat = await takeNextReopenableChat(file => get().tabs.some(tab => tab.sessionFile === file));
				if (!chat) return false;
				const result = await whenLeaving(() => {
					const existing = get().tabs.find(tab => tab.sessionFile === chat.sessionFile);
					if (existing) {
						showTab(useApp, existing.id);
						return;
					}
					const tab: ChatTab = { id: newTabId(), projectPath: chat.projectPath, sessionFile: chat.sessionFile, title: chat.title };
					ensureController(useApp, tab);
					if (chat.draft) useComposerDrafts.getState().setDraft(tab.id, chat.draft);
					set(state => ({
						tabs: [...state.tabs, tab],
						docks: chat.dock ? { ...state.docks, [tab.id]: chat.dock } : state.docks,
						activeTabId: tab.id,
						focusedSplit: "primary",
						activeProject: chat.projectPath,
						view: "chat",
						chatOverDock: true,
					}));
				});
				if (!result.left) restoreClosedChat(chat);
				return result.left;
			},

			toggleSplit() {
				const { splitTabId, tabs, activeTabId, focusedSplit } = get();
				if (splitTabId) {
					get().closeSplit(focusedSplit);
					return;
				}
				const primary = tabs.find(tab => tab.id === activeTabId);
				if (!primary) return;
				const other = recentOtherTab(tabs, [primary.id]);
				if (other) void whenLeaving(() => set({ splitTabId: other, focusedSplit: "secondary", view: "chat", chatOverDock: true }));
				else void get().newChat(primary.projectPath, { split: true });
			},

			closeSplit(keep) {
				const state = get();
				if (!state.splitTabId) return;
				const tab = state.tabs.find(tab => tab.id === (keep === "secondary" ? state.splitTabId : state.activeTabId));
				if (!tab) return;
				set({ activeTabId: tab.id, splitTabId: null, focusedSplit: "primary", activeProject: tab.projectPath, chatOverDock: true });
				// Keeping the right chat mounts it in the full-width slot before its composer takes focus.
				requestAnimationFrame(() => useComposerDrafts.getState().focus(tab.id));
			},

			focusSplit(which) {
				set({ focusedSplit: which });
			},

			toggleSidebar() {
				const showing = !get().sidebarOpen;
				const focused = document.activeElement;
				const inSidebar = focused?.closest(`#${SIDEBAR_ID}`) != null;
				const onPage = get().view === "page";
				const onMoving = onPage && focused?.closest(`#${MAIN_ID} :is([data-nav-rail], [data-page-back])`) != null;
				set({ sidebarOpen: showing });
				followSidebarNavFocus(showing, onPage, inSidebar, onMoving);
			},

			setSidebarWidth(width) {
				set({ sidebarWidth: Math.min(320, Math.max(200, width)) });
			},

			toggleDock(open, scope) {
				const state = get();
				const key = scope ?? dockKey(state);
				const next = open ?? !(key === dockKey(state) && dockVisible(state, window.innerWidth));
				requestDock(useApp, key, { open: next });
			},

			showPane(paneId, scope, options) {
				requestDock(useApp, scope ?? dockKey(get()), { open: true, pane: paneId }, options?.keepFocus);
			},

			returnToChat() {
				set({ chatOverDock: true });
			},

			setDockWidth(width) {
				set(state => ({ docks: withLayout(state.docks, dockKey(state), { width }) }));
			},

			openSheet(id, props) {
				set({ sheet: { id, props }, paletteOpen: false });
			},

			closeSheet() {
				set({ sheet: null });
			},

			openPage(id, props) {
				void whenLeaving(() => {
					// Back returns focus here; an opener inside the chat stays mounted while the page shows.
					if (get().view !== "page" && document.activeElement instanceof HTMLElement) pageOpener = document.activeElement;
					set(state => ({
						page: { id, props, seq: ++pageSeq },
						pageReturn: state.view === "page" ? state.pageReturn : state.view,
						view: "page",
						paletteOpen: false,
						sheet: null,
					}));
				});
			},

			closePage() {
				void whenLeaving(() => {
					set(state => ({ page: null, view: state.pageReturn === "chat" && state.tabs.length === 0 ? "home" : state.pageReturn, chatOverDock: true }));
					const opener = pageOpener;
					pageOpener = null;
					// After the chat is visible and interactive again.
					requestAnimationFrame(() => {
						if (opener?.isConnected && !opener.closest("[inert]")) opener.focus();
						else document.getElementById(MAIN_ID)?.focus();
					});
				});
			},

			setPaletteOpen(open) {
				set({ paletteOpen: open });
			},

			openTerminal(tabId) {
				const target = tabId ?? focusedTabId(get());
				if (!target) return;
				// Anything typed in the raw terminal bypasses the composer; treat the chat as used.
				controllerFor(target)?.markInput();
				set({ terminalTabId: target });
			},

			closeTerminal() {
				set({ terminalTabId: null });
			},

			setSearch(search) {
				set({ search });
			},

			showMoreChats(projectPath) {
				set(state => ({ expandedChatLists: state.expandedChatLists.includes(projectPath) ? state.expandedChatLists : [...state.expandedChatLists, projectPath] }));
			},
		}),
		{
			name: "visual-omp:layout",
			version: 2,
			// Saved data is checked field by field (`savedLayout.ts`); version 1 had one panel layout for every chat.
			migrate: (persistedState, version) => (version < 2 ? migrateSavedLayout(persistedState) : persistedState) as never,
			partialize: state => {
				const persistedTabs = state.tabs.filter(tab => tab.sessionFile !== null);
				const normalized = normalizeRestoredChatSelection({ ...state, tabs: persistedTabs });
				return {
					// Chats that never produced a session file have nothing to restore.
					tabs: persistedTabs,
					unseenChats: reconcileUnseen(state.unseenChats, { openChatIds: persistedTabs.map(tab => tab.id), shownChatIds: [], focused: false }),
					activeTabId: normalized.activeTabId,
					splitTabId: normalized.splitTabId,
					focusedSplit: normalized.focusedSplit,
					activeProject: normalized.activeProject,
					// The app opens on Home (see `merge`); pages and other views are not restored.
					sidebarOpen: state.sidebarOpen,
					sidebarWidth: state.sidebarWidth,
					// Only the restored chats' panels (and the overview's) are kept.
					docks: keepLayouts(state.docks, persistedTabs.map(tab => tab.id)),
					expandedProjects: state.expandedProjects,
				};
			},
			merge: (persistedState, currentState) => {
				const merged = { ...currentState, ...readSavedLayout(persistedState) };
				// Open chats come back in the sidebar, but the app always opens on Home.
				return { ...merged, ...normalizeRestoredChatSelection(merged), view: "home", pageReturn: "home" };
			},
		},
	),
);

// Restored chats need their controllers before the first render. ChatArea, the sidebar and the
// session header look controllers up while rendering and get no signal when one appears later, so a
// chat restored into view would otherwise stay blank until the user switched away and back. Hydration
// from localStorage is synchronous, so the chats are already here; init() adopts running hosts.
for (const tab of useApp.getState().tabs) ensureController(useApp, tab);

const syncForeground = () => syncForegroundControllers(useApp.getState());
syncForeground();
if (typeof document !== "undefined") document.addEventListener("visibilitychange", syncForeground);

// Track which chat was shown most recently, keep the project in step with the focused chat (the side panel,
// status bar and project commands follow `activeProject`, so focusing the other half of a split moves them to
// that chat's project), drop the side panel layout of a chat that closed, and release a chat the user left (see
// `releaseIfUnused`).
useApp.subscribe((state, previous) => {
	if (state.view !== previous.view || state.activeTabId !== previous.activeTabId || state.splitTabId !== previous.splitTabId || state.tabs !== previous.tabs) syncForeground();
	const focused = state.focusedSplit === "secondary" && state.splitTabId ? state.splitTabId : state.activeTabId;
	trackFocusedTab(focused);
	if (state.tabs !== previous.tabs) {
		const patch = reconcileRemovedTabState(state);
		if (patch) useApp.setState(patch);
	}
	if (state.view === "chat" && focused) {
		const project = state.tabs.find(tab => tab.id === focused)?.projectPath;
		if (project && project !== state.activeProject) useApp.setState({ activeProject: project });
	}
	if (!isHostsAdopted()) return;
	// Leaving split view returns its partner to Current chats, including a saved chat that was only viewed.
	if (previous.splitTabId && !state.splitTabId && state.tabs === previous.tabs) return;
	for (const left of [previous.activeTabId, previous.splitTabId]) {
		if (left && left !== state.activeTabId && left !== state.splitTabId) releaseIfUnused(useApp, left, previous.tabs);
	}
});

/** Controller for the chat keyboard commands act on. */
export function focusedController(): SessionController | null {
	return controllerFor(focusedTabId(useApp.getState()));
}

/** Close an open chat, asking first while omp is replying or helpers are working in it (`registry/guards.ts`). */
export function closeChat(tabId: string): Promise<void> {
	return closeChatWith(useApp, tabId);
}

/** Close `tabIds` in that order once the bulk close dialog approves. */
export function closeChats(tabIds: readonly string[], scope: BulkCloseScope): Promise<number | null> {
	return closeChatsWith(useApp, tabIds, scope);
}

/** Close every open chat, in tab order, once approved. */
export function closeAllChats(): Promise<number | null> {
	return closeChats(useApp.getState().tabs.map(tab => tab.id), "all");
}

/** Close the open chats with no reply or helper work running, once approved; working chats stay open. */
export function closeIdleChats(): Promise<number | null> {
	return closeChats(useApp.getState().tabs.map(tab => tab.id), "idle");
}
