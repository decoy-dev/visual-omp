import type { AppPreferences, OmpStatus, ProjectSummary, SessionSummary } from "@shared/ipc";
import type { UnseenChats } from "../features/onboarding/attention";
import type { DockLayouts } from "./dockLayout";

/** An open chat: it has a SessionController and may have omp running, whether or not it is showing. */
export interface ChatTab {
	id: string;
	projectPath: string;
	/** Saved session file; null for a brand-new chat until omp creates it. */
	sessionFile: string | null;
	/** Title known when the chat was opened (sidebar title); live titles come from the controller. */
	title: string | null;
}

/**
 * `home`: the app's Home screen (where the app opens). `project`: a project's overview. `chat`: the open chats.
 * `page`: a full page (`page`), with Back returning to `pageReturn`.
 */
export type MainView = "home" | "project" | "chat" | "page";

export interface OpenSheet {
	id: string;
	props: unknown;
}

export interface OpenPage {
	id: string;
	props: unknown;
	/** Increments on every `openPage`, so a page can apply a new deep link while it is already open. */
	seq: number;
}

export interface AppState {
	prefs: AppPreferences | null;
	omp: OmpStatus | null;
	/** Main's platform-specific working folder for chats started without a project. */
	defaultChatFolder: string | null;
	/** User's home directory from startup `app:info`; null until `init()` finishes. */
	homeDir: string | null;
	projects: ProjectSummary[];
	sessionsByProject: Record<string, SessionSummary[]>;
	/** The latest saved chats across every project, newest first, archived ones left out (Home lists them). */
	recentSessions: SessionSummary[] | null;
	activeProject: string | null;
	view: MainView;
	/** Open chats, in manually adjustable order, also used by numbered shortcuts and cycling. */
	tabs: ChatTab[];
	/** Unopened results, saved with their open chats and cleared when those chats are shown with focus. */
	unseenChats: UnseenChats;
	activeTabId: string | null;
	/** Chat shown in the right half of a split, or null when not split. */
	splitTabId: string | null;
	focusedSplit: "primary" | "secondary";
	sidebarOpen: boolean;
	sidebarWidth: number;
	/**
	 * Persisted: the side panel's layout per open chat, plus the one Home and project overviews share (`dockLayout.ts`).
	 * Read the layout on show with `currentDock`. At narrow widths an open panel may stand aside for the chat (`chatOverDock`).
	 */
	docks: DockLayouts;
	/** Chat-local side-question drawers, including the first frame before omp replies. Not persisted. */
	btwDrawers: Record<string, boolean>;
	sheet: OpenSheet | null;
	/** Full page shown while `view` is `page`. */
	page: OpenPage | null;
	/** Where Back on a page returns. */
	pageReturn: Exclude<MainView, "page">;
	paletteOpen: boolean;
	/** Chat whose omp terminal sheet is open. */
	terminalTabId: string | null;
	/** Sidebar search (filters the sidebar only). */
	search: string;
	expandedProjects: string[];
	/** Projects whose whole chat list shows in the sidebar ("Show N more chats"). */
	expandedChatLists: string[];
	/**
	 * When the window is too narrow for the chat and the side panel together (`dockTooNarrow`), show the chat
	 * and keep the panel open for wider windows. Set by explicit chat navigation and "Back to chat"; cleared when
	 * the panel is opened or a pane is chosen. Not persisted.
	 */
	chatOverDock: boolean;

	init(): Promise<void>;
	refreshProjects(selectFirst?: boolean): Promise<void>;
	loadSessions(projectPath: string): Promise<void>;
	setPrefs(patch: Partial<AppPreferences>): Promise<void>;
	refreshOmp(): Promise<void>;
	openProject(path: string): void;
	/** Show the Home screen (leaving a page asks first when it has unsaved edits). */
	goHome(): void;
	toggleProjectExpanded(path: string): void;
	/**
	 * Start a chat in `projectPath`, or the platform's default chat folder when omitted. `extraArgs`
	 * are omp launch flags for its first start; `split` opens it beside the chat that is showing.
	 * Resolves to the new chat id, or null when the user kept editing a page with unsaved changes.
	 */
	newChat(projectPath?: string, options?: { extraArgs?: string[]; split?: boolean }): Promise<string | null>;
	/**
	 * Move a chat that has not sent anything yet to another folder: its omp stops and a fresh one
	 * starts in `projectPath` in the same place, keeping the composer draft. Returns the new chat id,
	 * or null when the chat can no longer move (see `canRetarget`).
	 */
	retargetChat(tabId: string, projectPath: string): string | null;
	openSession(session: SessionSummary, options?: { split?: boolean }): void;
	/**
	 * Show an open chat (or focus its half of a split). The chat that was showing keeps running. `split`
	 * shows it beside the chat on the left instead.
	 */
	activateTab(tabId: string, options?: { split?: boolean }): void;
	/** Move an open chat to a zero-based index in the persisted tab order. */
	moveTab(tabId: string, toIndex: number): void;
	/**
	 * Close an open chat and stop its omp. `closeChat` asks first while it is working. A saved chat goes on the
	 * "Reopen closed chat" stack with its unsent text.
	 */
	closeTab(tabId: string): Promise<void>;
	/**
	 * Show the most recently closed chat that is not open again and whose file still exists, with its unsent text,
	 * without starting omp. Resolves false when there is none or the user kept editing a page.
	 */
	reopenClosedChat(): Promise<boolean>;
	/**
	 * Split view on or off. Turning it off keeps the focused chat. Turning it on shows the most recently
	 * viewed other open chat beside the focused one, or starts a new chat there when no other chat is open.
	 */
	toggleSplit(): void;
	/** Leave split view with this half's chat full width; both chats remain open with their own layouts and drafts. */
	closeSplit(keep: "primary" | "secondary"): void;
	focusSplit(which: "primary" | "secondary"): void;
	toggleSidebar(): void;
	setSidebarWidth(width: number): void;
	/**
	 * Open, close or toggle a side panel. `scope` is where the request came from: a chat's open-chat id (a header
	 * button, a file link) or `OVERVIEW_DOCK` for Home and project overviews; without it, the panel on show. A toggle
	 * closes only the panel on screen; any other (another chat's, or one standing aside for the chat at a narrow width)
	 * comes into view. A panel that opens for the other half of a split focuses that half so it shows; a chat that is
	 * not showing keeps the change for when it is.
	 */
	toggleDock(open?: boolean, scope?: string | null): void;
	/**
	 * Open a side panel on `paneId`; `scope` as for `toggleDock`. `keepFocus` is for a request that finishes later (a
	 * terminal that took a while to start): the panel opens in its chat without taking focus from where the user is now.
	 */
	showPane(paneId: string, scope?: string | null, options?: { keepFocus?: boolean }): void;
	/** Narrow window: show the chat in place of the expanded side panel, which stays open for wider windows. */
	returnToChat(): void;
	setDockWidth(width: number): void;
	openSheet(id: string, props?: unknown): void;
	closeSheet(): void;
	/** Show a full page in the main area; Back (`closePage`) returns to the chat or project it replaced. */
	openPage(id: string, props?: unknown): void;
	closePage(): void;
	setPaletteOpen(open: boolean): void;
	openTerminal(tabId?: string | null): void;
	closeTerminal(): void;
	setSearch(search: string): void;
	/** Show every chat of a project in the sidebar. */
	showMoreChats(projectPath: string): void;
}

export interface AppStoreHandle {
	getState(): AppState;
	setState(partial: Partial<AppState> | ((state: AppState) => Partial<AppState>)): void;
}
