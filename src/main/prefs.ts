import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { app } from "electron";
import { DEFAULT_SIDEBAR_SORT, type AppPreferences, type SidebarSort } from "@shared/ipc";
import { isEditorId } from "@shared/editors";
import { DEFAULT_STATUS_BAR } from "@shared/statusBar";
import { normalizeStatusBar } from "@shared/statusBarPreference";
import { DEFAULT_COLOR_THEME, normalizeCustomThemes } from "@shared/themes";
import type { NewUserApproval } from "./services/approval-default";
import { broadcast } from "./ipc";
import type { OmpUpdateNotice } from "@shared/contracts/updates";
import { projectPath } from "./omp/project-path";

/** Main-only state stored with the preferences. */
interface StoredPreferences extends AppPreferences {
	/** The first-run "Ask me first" default (services/approval-default.ts); absent on profiles that predate it. */
	newUserApproval?: NewUserApproval;
	/** Legacy app pins, removed after their one-time migration into omp's pin file. */
	pinnedSessions?: string[];
	/** Highest version left by a rollback; older releases safely retain this unknown preference. */
	appUpdateSkipThrough: string | null;
	/** Last app version observed by this profile, used to detect external forward upgrades. */
	lastAppVersion?: string | null;
	ompUpdateNotice?: OmpUpdateNotice;
}

const DEFAULTS: AppPreferences = {
	theme: "light",
	colorTheme: DEFAULT_COLOR_THEME,
	customThemes: [],
	textScale: 100,
	reducedMotion: "system",
	transcriptMode: "normal",
	liveThinking: true,
	livePreview: true,
	livePreviewOpenOutputs: false,
	visualProofs: false,
	ompPath: null,
	// Existing or unreadable profiles keep setup complete; only a missing file starts setup.
	setupCompleted: true,
	tourCompleted: false,
	pinnedProjects: [],
	sidebarSort: DEFAULT_SIDEBAR_SORT,
	statusBar: DEFAULT_STATUS_BAR,
	archivedSessions: [],
	extraProjects: [],
	projectColors: {},
	notifications: true,
	voiceInput: false,
	classicPresentation: false,
	sendCrashReports: true,
	expiredSignInsShown: [],
	newChatFolder: null,
	preferredEditor: null,
};

const file = join(app.getPath("userData"), "preferences.json");
let current: StoredPreferences = load();
let pendingWrite: Promise<void> = Promise.resolve();

function sidebarSort(value: unknown): SidebarSort {
	const stored = value && typeof value === "object" ? value as Partial<SidebarSort> : {};
	return {
		by: stored.by === "name" || stored.by === "created" || stored.by === "recent" ? stored.by : DEFAULT_SIDEBAR_SORT.by,
		groupByProject: typeof stored.groupByProject === "boolean" ? stored.groupByProject : DEFAULT_SIDEBAR_SORT.groupByProject,
	};
}

/** Unique strings in first-seen order. Every key stays: an evicted key would announce a listed sign-in again. */
function signInKeys(value: unknown): string[] {
	return Array.isArray(value) ? [...new Set(value.filter((key): key is string => typeof key === "string"))] : [];
}

/** Preserve list order; canonical color entries win conflicts, then the first saved alias. */
function projectPreferences<T extends Partial<AppPreferences>>(prefs: T): T {
	const normalized = { ...prefs };
	if (prefs.extraProjects !== undefined) normalized.extraProjects = [...new Set(prefs.extraProjects.map(projectPath))];
	if (prefs.newChatFolder !== undefined) normalized.newChatFolder = typeof prefs.newChatFolder === "string" && prefs.newChatFolder ? projectPath(prefs.newChatFolder) : null;
	if (prefs.pinnedProjects !== undefined) normalized.pinnedProjects = [...new Set(prefs.pinnedProjects.map(projectPath))];
	if (prefs.projectColors !== undefined) {
		const colors: AppPreferences["projectColors"] = {};
		for (const [path, color] of Object.entries(prefs.projectColors)) {
			const canonical = projectPath(path);
			if (!Object.hasOwn(colors, canonical) || path === canonical) colors[canonical] = color;
		}
		normalized.projectColors = colors;
	}
	return normalized;
}

function load(): StoredPreferences {
	try {
		const stored = JSON.parse(readFileSync(file, "utf8")) as Partial<StoredPreferences>;
		return projectPreferences({ appUpdateSkipThrough: null, ...DEFAULTS, ...stored, preferredEditor: isEditorId(stored.preferredEditor) ? stored.preferredEditor : null, sidebarSort: sidebarSort(stored.sidebarSort), statusBar: normalizeStatusBar(stored.statusBar), sendCrashReports: stored.sendCrashReports !== false, expiredSignInsShown: signInKeys(stored.expiredSignInsShown), ...colorThemes(stored) });
	} catch (error) {
		// No preferences file yet: a fresh profile, so the new-user approval default is still to run.
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { appUpdateSkipThrough: null, ...DEFAULTS, setupCompleted: false, newUserApproval: "pending" };
		return { appUpdateSkipThrough: null, ...DEFAULTS };
	}
}

/** A color theme id and the custom themes, validated; a missing or non-string id falls back to the default preset. */
function colorThemes(prefs: Partial<AppPreferences>): Pick<AppPreferences, "colorTheme" | "customThemes"> {
	return {
		colorTheme: typeof prefs.colorTheme === "string" && prefs.colorTheme ? prefs.colorTheme : DEFAULT_COLOR_THEME,
		customThemes: normalizeCustomThemes(prefs.customThemes),
	};
}

export function getPrefs(): StoredPreferences {
	return current;
}

/** Merge `patch`, persist atomically, and notify renderers. */
export function setPrefs(patch: Partial<StoredPreferences>): StoredPreferences {
	current = {
		...current,
		...projectPreferences(patch),
		sidebarSort: sidebarSort(patch.sidebarSort === undefined ? current.sidebarSort : patch.sidebarSort),
		preferredEditor: patch.preferredEditor === undefined ? current.preferredEditor : (isEditorId(patch.preferredEditor) ? patch.preferredEditor : null),
		statusBar: normalizeStatusBar(patch.statusBar === undefined ? current.statusBar : patch.statusBar),
		textScale: Math.min(130, Math.max(90, patch.textScale ?? current.textScale)),
		sendCrashReports: typeof patch.sendCrashReports === "boolean" ? patch.sendCrashReports : current.sendCrashReports,
		expiredSignInsShown: patch.expiredSignInsShown === undefined ? current.expiredSignInsShown : signInKeys(patch.expiredSignInsShown),
		...colorThemes({ colorTheme: patch.colorTheme ?? current.colorTheme, customThemes: patch.customThemes ?? current.customThemes }),
	};
	const snapshot = JSON.stringify(current, null, 2);
	// A failed flush must still allow a subsequent write to restore the previous rollback boundary.
	pendingWrite = pendingWrite.catch(() => {}).then(async () => {
		await mkdir(dirname(file), { recursive: true });
		await writeFile(`${file}.tmp`, snapshot);
		await rename(`${file}.tmp`, file);
	});
	broadcast("app:prefs", current);
	return current;
}

/** Wait until the current preferences have been persisted before an installer can close the app. */
export function flushPrefs(): Promise<void> {
	return pendingWrite;
}

/** Clear only after omp has confirmed every legacy pin, so a failed migration remains retryable. */
export function finishSessionPinMigration(): void {
	setPrefs({ pinnedSessions: undefined });
}
