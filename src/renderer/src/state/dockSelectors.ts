import { useSyncExternalStore } from "react";
import { preparePaneLeave } from "../registry/guards";
import type { AppState, AppStoreHandle, MainView } from "./appTypes";
import { type DockLayout, dockScope, layoutFor, OVERVIEW_DOCK, withLayout } from "./dockLayout";

/** Id of the main area; focus lands here when Back cannot return it to the control that opened a page. */
export const MAIN_ID = "vo-main";
/** Id of the sidebar. */
export const SIDEBAR_ID = "vo-sidebar";

/** Narrowest the chat may get beside the side panel before the panel takes the main area instead. */
export const MIN_CHAT_WIDTH = 480;

/**
 * Window layout widths (DESIGN §3), the one definition Shell draws and the fit math reads. The floating side panel
 * sits on a strip of canvas with `DOCK_INSET` on each side; the sheet has a 1px seam against the sidebar. The resize
 * handles overlap their neighbours (-mx-0.5 on a 4px handle), so they take no width.
 */
export const DOCK_INSET = 8;
const SHEET_SEAM = 1;

/** Home and full pages are not about one chat, so the side panel stands aside while they show. */
export function viewHidesDock(view: MainView): boolean {
	return view === "home" || view === "page";
}

type DockSelection = Pick<AppState, "docks" | "view" | "pageReturn" | "activeTabId" | "splitTabId" | "focusedSplit">;

/** Key of the side panel layout on show: the focused chat's, or the overview's (`dockScope`). */
export function dockKey(state: Omit<DockSelection, "docks">): string {
	return dockScope(state.view, state.pageReturn, state.focusedSplit === "secondary" && state.splitTabId ? state.splitTabId : state.activeTabId);
}

/** The side panel layout on show. The same object until it changes, so it works as a selector. */
export function currentDock(state: DockSelection): DockLayout {
	return layoutFor(state.docks, dockKey(state));
}

/**
 * The side panel is open but the window is too narrow for it beside the chat, so it takes the main area
 * (with "Back to chat") unless the user went back to the chat (`chatOverDock`). Home and full pages hide the panel.
 * Everything beside the chat counts: sidebar and seam, panel and its gutters.
 */
export function dockTooNarrow(state: DockSelection & Pick<AppState, "sidebarOpen" | "sidebarWidth">, windowWidth: number): boolean {
	const dock = currentDock(state);
	const occupied = (state.sidebarOpen ? state.sidebarWidth + SHEET_SEAM : 0) + dock.width + 2 * DOCK_INSET;
	return dock.open && !viewHidesDock(state.view) && windowWidth - occupied < MIN_CHAT_WIDTH;
}

function subscribeResize(listener: () => void): () => void {
	window.addEventListener("resize", listener);
	return () => window.removeEventListener("resize", listener);
}

/** The window's width in CSS px, re-rendering on resize. */
export function useWindowWidth(): number {
	return useSyncExternalStore(subscribeResize, () => window.innerWidth);
}

/**
 * Whether the side panel is on screen: open, not hidden by a full page, and, when the window is too narrow for it
 * beside the chat, not standing aside for the chat.
 */
export function dockVisible(state: DockSelection & Pick<AppState, "sidebarOpen" | "sidebarWidth" | "chatOverDock">, windowWidth: number): boolean {
	return currentDock(state).open && !viewHidesDock(state.view) && (!state.chatOverDock || !dockTooNarrow(state, windowWidth));
}

/** The chat that keyboard commands act on: the focused half of a split, else the active chat. */
export function focusedTabId(state: Pick<AppState, "activeTabId" | "splitTabId" | "focusedSplit" | "view">): string | null {
	if (state.view !== "chat") return null;
	return state.focusedSplit === "secondary" && state.splitTabId ? state.splitTabId : state.activeTabId;
}

/**
 * A chat in the chat area of a visible window publishes visual updates once per display frame. Every other open
 * chat publishes them about once a second; questions, turn ends and errors still arrive at once.
 */
export function onScreen(state: Pick<AppState, "view" | "activeTabId" | "splitTabId">, tabId: string): boolean {
	if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
	return state.view === "chat" && (tabId === state.activeTabId || tabId === state.splitTabId);
}

/**
 * The state change for `patch` on the side panel of `scope` (see `toggleDock`). A panel left open shows: a chat in the
 * other half of a split takes focus (unless `keepFocus`), and a panel on show takes its place again at a narrow width
 * (`chatOverDock` cleared). Closing a panel moves no focus.
 */
function changeDock(state: AppState, scope: string | null | undefined, patch: Partial<DockLayout>, keepFocus = false): Partial<AppState> {
	// A chat that has closed since it asked (a terminal that took a while to start) gets nothing.
	if (scope && scope !== OVERVIEW_DOCK && !state.tabs.some(tab => tab.id === scope)) return {};
	const key = scope ?? dockKey(state);
	const docks = withLayout(state.docks, key, patch);
	if (!layoutFor(docks, key).open) return { docks };
	const moveFocus = state.view === "chat" && !keepFocus;
	const focusedSplit = moveFocus && key === state.splitTabId ? "secondary" : moveFocus && key === state.activeTabId ? "primary" : state.focusedSplit;
	return key === dockKey({ ...state, focusedSplit }) ? { docks, focusedSplit, chatOverDock: false } : { docks };
}

const dockRequests = new Map<string, symbol>();

/** Apply a panel request only after its current pane has finished its omp-owned interaction. */
export function requestDock(store: AppStoreHandle, key: string, patch: Partial<DockLayout>, keepFocus = false): void {
	const state = store.getState();
	const owner = Symbol();
	dockRequests.set(key, owner);
	const apply = () => store.setState(current => {
		if (dockRequests.get(key) !== owner) return {};
		const navigated = current.view !== state.view || current.activeTabId !== state.activeTabId
			|| current.splitTabId !== state.splitTabId || current.focusedSplit !== state.focusedSplit;
		return changeDock(current, key, patch, keepFocus || navigated);
	});
	const finish = () => { if (dockRequests.get(key) === owner) dockRequests.delete(key); };
	const ready = patch.open === false || patch.pane !== undefined && patch.pane !== layoutFor(state.docks, key).pane ? preparePaneLeave(key) : undefined;
	if (ready) void ready.then(allowed => { if (allowed) apply(); }).finally(finish);
	else { apply(); finish(); }
}

/**
 * The page's back link or selected section where it shows now inside `scope`: the selected rail item, the narrow
 * rail's select (NavRail marks both `data-nav-target`), else the back link. Only a visible, non-inert control counts.
 */
function pageNavFocusTarget(scope: HTMLElement | null): HTMLElement | null {
	if (!scope) return null;
	const usable = (element: HTMLElement | null): element is HTMLElement =>
		element !== null && element.getClientRects().length > 0 && !element.closest("[inert]");
	for (const marked of scope.querySelectorAll<HTMLElement>("[data-nav-target]")) {
		const control = marked.matches("button") ? marked : marked.querySelector<HTMLElement>("button");
		if (usable(control)) return control;
	}
	for (const back of scope.querySelectorAll<HTMLElement>("[data-page-back] button")) if (usable(back)) return back;
	return null;
}

/** Move focus when a page's navigation moves between the sidebar and the main area. */
export function followSidebarNavFocus(showing: boolean, onPage: boolean, inSidebar: boolean, onMoving: boolean): void {
	if (showing ? !onMoving : !inSidebar) return;
	// They move once the sidebar has mounted or played its exit, so look for them for up to a second.
	const scopeId = showing ? SIDEBAR_ID : MAIN_ID;
	const until = performance.now() + 1000;
	const follow = () => {
		const target = onPage ? pageNavFocusTarget(document.getElementById(scopeId)) : null;
		if (target) target.focus();
		else if (onPage && performance.now() < until) requestAnimationFrame(follow);
		else if (!showing) document.getElementById(MAIN_ID)?.focus();
	};
	requestAnimationFrame(follow);
}
