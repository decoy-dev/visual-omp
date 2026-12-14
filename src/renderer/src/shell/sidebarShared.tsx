import {
	createContext,
	memo,
	type ReactNode,
	useSyncExternalStore,
} from "react";
import { DEFAULT_SIDEBAR_SORT } from "@shared/ipc";
import type { SessionView } from "../state/session";
import { getCommand } from "../registry/commands";
import { DialogLoadFailed, lazyView } from "../registry/lazy";
import { type AppState, SIDEBAR_ID, useApp } from "../state/app";
import {
	ContextMenuItem,
	ContextMenuRadioGroup,
	ContextMenuRadioItem,
	ContextMenuSeparator,
	ContextMenuSub,
	MenuItem,
	MenuRadioGroup,
	MenuRadioItem,
	MenuSeparator,
	MenuSub,
} from "../ui";
import { chatStatus, chatTitle, shortAgo } from "./hooks";
import type { SidebarChat, SidebarInput } from "./sidebarRows";

// Title-editing dialogs and their helpers load on demand or during idle preloading, keeping them out of the entry chunk.
// If one does not load, the failure dialog shows instead, and Close dismisses it.
export const ChangeChatIconDialog = lazyView(
	() => import("./ChangeChatIconDialog").then(module => module.ChangeChatIconDialog),
	null,
	DialogLoadFailed,
);
export const RenameChatDialog = lazyView(
	() => import("./RenameChatDialog").then(module => module.RenameChatDialog),
	null,
	DialogLoadFailed,
);

export const MAC = window.vomp.platform === "darwin";
/** Display prefix for Cmd/Ctrl shortcuts. */
export const MOD = MAC ? "⌘" : "Ctrl+";

let sharedSidebarNow = Date.now();
let sharedSidebarNowTimer: ReturnType<typeof setInterval> | null = null;
const sharedSidebarNowListeners = new Set<() => void>();

function subscribeSharedSidebarNow(listener: () => void): () => void {
	sharedSidebarNowListeners.add(listener);
	if (sharedSidebarNowTimer === null) {
		sharedSidebarNow = Date.now();
		sharedSidebarNowTimer = setInterval(() => {
			sharedSidebarNow = Date.now();
			for (const notify of sharedSidebarNowListeners) notify();
		}, 30_000);
	}
	return () => {
		sharedSidebarNowListeners.delete(listener);
		if (sharedSidebarNowListeners.size === 0 && sharedSidebarNowTimer !== null) {
			clearInterval(sharedSidebarNowTimer);
			sharedSidebarNowTimer = null;
		}
	};
}

export const RelativeTime = memo(function RelativeTime({ at }: { at: number }): ReactNode {
	const now = useSyncExternalStore(subscribeSharedSidebarNow, () => sharedSidebarNow);
	return <>{shortAgo(at, now)}</>;
});

export type SidebarState = Pick<AppState, "projects" | "sessionsByProject" | "tabs" | "prefs" | "expandedProjects" | "expandedChatLists" | "search">;

export function sidebarInput(
	state: SidebarState,
	titles: ReadonlyMap<string, string | null>,
	labels: Pick<SidebarInput, "untitledTitle" | "newChatTitle">,
): SidebarInput {
	return {
		projects: state.projects,
		sessionsByProject: state.sessionsByProject,
		tabs: state.tabs,
		pinnedProjects: state.prefs?.pinnedProjects ?? [],
		sortBy: state.prefs?.sidebarSort?.by ?? DEFAULT_SIDEBAR_SORT.by,
		expanded: state.expandedProjects,
		showAll: state.expandedChatLists,
		query: state.search,
		...labels,
		openTitle: tabId => titles.get(tabId) ?? null,
	};
}

/** Show a sidebar row's chat: the open chat, or the saved chat opened fresh. `split` puts it beside the chat on the left. */
export function openSidebarChat(chat: SidebarChat, split = false): void {
	const app = useApp.getState();
	if (chat.tabId) app.activateTab(chat.tabId, { split });
	else if (chat.kind === "session") app.openSession(chat.session, { split });
}

/** Per-sidebar prefix for the active-row indicator's layoutId, so the highlight slides between rows. */
export const IndicatorScope = createContext("sidebar");

/** A row's menus come in two kinds with the same items: its dropdown and its right-click menu. */
export const dropdownKit = { Item: MenuItem, Separator: MenuSeparator, Sub: MenuSub, RadioGroup: MenuRadioGroup, RadioItem: MenuRadioItem };
export const contextKit = {
	Item: ContextMenuItem,
	Separator: ContextMenuSeparator,
	Sub: ContextMenuSub,
	RadioGroup: ContextMenuRadioGroup,
	RadioItem: ContextMenuRadioItem,
};
export type MenuKit = typeof dropdownKit | typeof contextKit;

/*
 * A row keeps its hover look while its right-click menu (`data-state` on the row) or its menu button (`data-state` on the
 * button inside) is open, though the pointer has moved into the menu: the highlight, the menu button in place of the
 * time or project name.
 */
export const rowMenuOpen = "data-[state=open]:bg-hover data-[state=open]:text-fg has-[[data-state=open]]:bg-hover has-[[data-state=open]]:text-fg data-[state=open]:[--mark-overlay:var(--hover)] has-[[data-state=open]]:[--mark-overlay:var(--hover)]";
export const hideWhileMenuOpen = "group-data-[state=open]:hidden group-has-[[data-state=open]]:hidden";
export const showWhileMenuOpen = "group-data-[state=open]:inline-flex!";

export function runSidebarCommand(id: string): void {
	const command = getCommand(id);
	const state = useApp.getState();
	void command?.run({ session: null, projectPath: state.activeProject });
}

/** `updates` counts omp's transcript entries while the chat is live, for the row's update wash. */
export function sidebarSelection(view: SessionView | null) {
	return {
		status: chatStatus(view),
		title: chatTitle(view, null),
		host: view?.host ?? null,
		updates: view?.guest?.phase === "live" ? view.guest.entries.length : null,
	};
}

export { SIDEBAR_ID };
