import type { EditorId } from "../editors";
import type { StatusBarPreference } from "../statusBar";
import type { CustomTheme } from "../themes";

export type ThemePreference = "light" | "dark" | "system";

/** Colors a project's folder can take in the sidebar, the macOS Finder tag set (DESIGN §3.2, `--folder-*` tokens). */
export const PROJECT_COLORS = ["red", "orange", "yellow", "green", "blue", "purple", "gray"] as const;
export type ProjectColor = (typeof PROJECT_COLORS)[number];

/** Profile badge colors for OAuth accounts stored in preferences (`${provider}:${credentialId}`). */
export const ACCOUNT_COLORS = ["indigo", "cyan", "emerald", "orange", "pink", "violet", "blue", "slate"] as const;
export type AccountColor = (typeof ACCOUNT_COLORS)[number];

export interface SidebarSort {
	by: "recent" | "name" | "created";
	groupByProject: boolean;
}

export const DEFAULT_SIDEBAR_SORT: SidebarSort = { by: "recent", groupByProject: true };

export interface AppPreferences {
	theme: ThemePreference;
	/** Active color theme (`@shared/themes`): a preset id or a custom theme's id; unknown ids show the default. */
	colorTheme: string;
	/** The user's own color themes, newest last. */
	customThemes: CustomTheme[];
	/** Percent, 90-130. */
	textScale: number;
	reducedMotion: "system" | "on" | "off";
	transcriptMode: "normal" | "thinking" | "verbose";
	/** Normal view shows the thought omp is writing open while it streams, then folds it once omp moves on. */
	liveThinking: boolean;
	/** Show the current turn's visual outputs in Outputs. */
	livePreview: boolean;
	/** Open the originating chat's Outputs when its first visual output starts. */
	livePreviewOpenOutputs: boolean;
	/** Install the managed visual-proofs omp skill, which requests approval before long renders. */
	visualProofs: boolean;
	/** Explicit omp executable path; null = auto-detect. */
	ompPath: string | null;
	/** Native first-run setup is complete; profiles created before setup count as complete. */
	setupCompleted: boolean;
	tourCompleted: boolean;
	pinnedProjects: string[];
	/** Projects section ordering; Current chats retains its own open order. */
	sidebarSort: SidebarSort;
	/** Shared status-bar visibility and item order. omp status and update notices remain available. */
	statusBar: StatusBarPreference;
	archivedSessions: string[];
	/** Extra project folders the user opened that have no sessions yet. */
	extraProjects: string[];
	/** Folder color per project path; a project without an entry keeps the plain folder. */
	projectColors: Record<string, ProjectColor>;
	/** Profile swatch color keyed by `${provider}:${credentialId}`. */
	accountColors: Record<string, AccountColor>;
	notifications: boolean;
	/** Enable omp's speech-to-text in each chat's hidden omp (per-process overlay, never the global config). */
	voiceInput: boolean;
	/** Automatically send crash reports and app events. Native crash reports may contain process memory. */
	sendCrashReports: boolean;
	/**
	 * Disabled omp sign-ins the app already announced, as `provider:credentialId:disabledAtMs`, oldest first. Each key
	 * is announced once; the list keeps every key so a sign-in omp still lists is never announced again.
	 */
	expiredSignInsShown: string[];
	/** Folder that New chat and Home start chats in; null uses omp's unscoped folder (`defaultChatFolder`). */
	newChatFolder: string | null;
	/** Allowlisted code editor for "Open in editor" actions; null uses the system default app. */
	preferredEditor: EditorId | null;
	/** Stop background omp processes for inactive saved chats and resume them from disk when revisited. */
	hibernateIdleChats: boolean;
}
