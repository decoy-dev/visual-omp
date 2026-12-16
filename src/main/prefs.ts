import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { app } from "electron";
import {
	ACCOUNT_COLORS,
	DEFAULT_SIDEBAR_SORT,
	PROJECT_COLORS,
	type AccountColor,
	type AppPreferences,
	type ProjectColor,
	type SidebarSort,
	type ThemePreference,
} from "@shared/ipc";
import { isEditorId } from "@shared/editors";
import { DEFAULT_STATUS_BAR } from "@shared/statusBar";
import { normalizeStatusBar } from "@shared/statusBarPreference";
import { DEFAULT_COLOR_THEME, normalizeCustomThemes } from "@shared/themes";
import type { OmpUpdateNotice } from "@shared/contracts/updates";
import type { NewUserApproval } from "./services/approval-default";
import { broadcast } from "./ipc";
import { projectPath } from "./omp/project-path";

/** Main-only state stored with the preferences. */
export interface StoredPreferences extends AppPreferences {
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

/** Preference keys that the renderer is permitted to update through `app:prefs:set`. */
export const RENDERER_PREF_KEYS = [
	"theme",
	"colorTheme",
	"customThemes",
	"textScale",
	"reducedMotion",
	"transcriptMode",
	"liveThinking",
	"livePreview",
	"livePreviewOpenOutputs",
	"setupCompleted",
	"tourCompleted",
	"pinnedProjects",
	"sidebarSort",
	"statusBar",
	"archivedSessions",
	"extraProjects",
	"projectColors",
	"accountColors",
	"notifications",
	"voiceInput",
	"sendCrashReports",
	"expiredSignInsShown",
	"newChatFolder",
	"preferredEditor",
	"hibernateIdleChats",
] as const satisfies readonly (keyof AppPreferences)[];

export type RendererPrefKey = (typeof RENDERER_PREF_KEYS)[number];
export type RendererPreferencesPatch = Partial<Pick<AppPreferences, RendererPrefKey>>;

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
	accountColors: {},
	notifications: true,
	voiceInput: false,
	sendCrashReports: true,
	expiredSignInsShown: [],
	newChatFolder: null,
	preferredEditor: null,
	hibernateIdleChats: false,
};

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const PROJECT_COLOR_SET: ReadonlySet<string> = new Set(PROJECT_COLORS);
const ACCOUNT_COLOR_SET: ReadonlySet<string> = new Set(ACCOUNT_COLORS);
const INTERNAL_PREF_KEYS: readonly (keyof Omit<StoredPreferences, keyof AppPreferences>)[] = [
	"newUserApproval",
	"pinnedSessions",
	"appUpdateSkipThrough",
	"lastAppVersion",
	"ompUpdateNotice",
];
const KNOWN_PREF_KEYS: ReadonlySet<string> = new Set<string>([
	...Object.keys(DEFAULTS),
	...INTERNAL_PREF_KEYS,
]);
/** Retired preference keys dropped on load instead of preserved as unknown future keys. */
const RETIRED_PREF_KEYS: ReadonlySet<string> = new Set(["classicPresentation"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampTextScale(value: unknown, fallback = DEFAULTS.textScale): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.min(130, Math.max(90, value)) : fallback;
}

function themePreference(value: unknown, fallback: ThemePreference): ThemePreference {
	return value === "light" || value === "dark" || value === "system" ? value : fallback;
}

function reducedMotionPreference(value: unknown, fallback: AppPreferences["reducedMotion"]): AppPreferences["reducedMotion"] {
	return value === "system" || value === "on" || value === "off" ? value : fallback;
}

function transcriptModePreference(value: unknown, fallback: AppPreferences["transcriptMode"]): AppPreferences["transcriptMode"] {
	return value === "normal" || value === "thinking" || value === "verbose" ? value : fallback;
}

function boolPref(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

function isProjectColor(value: unknown): value is ProjectColor {
	return typeof value === "string" && PROJECT_COLOR_SET.has(value);
}

function isAccountColor(value: unknown): value is AccountColor {
	return typeof value === "string" && ACCOUNT_COLOR_SET.has(value);
}

function nonEmptyStrings(value: unknown, fallback: string[]): string[] {
	return Array.isArray(value)
		? [...new Set(value.filter((item): item is string => typeof item === "string" && item.length > 0))]
		: fallback;
}

function pathMemo(): (input: string) => string {
	const seen = new Map<string, string>();
	return input => {
		const hit = seen.get(input);
		if (hit !== undefined) return hit;
		const resolved = projectPath(input);
		seen.set(input, resolved);
		return resolved;
	};
}

function projectList(value: unknown, fallback: string[], normalizePath: (path: string) => string = projectPath): string[] {
	return Array.isArray(value)
		? [...new Set(value.filter((item): item is string => typeof item === "string" && item.length > 0).map(normalizePath))]
		: fallback;
}

function normalizeNewChatFolder(value: unknown, normalizePath: (path: string) => string = projectPath): string | null {
	return typeof value === "string" && value.length > 0 ? normalizePath(value) : null;
}

/** Preserve list order; canonical color entries win conflicts, then the first saved alias. */
function normalizeProjectColors(
	value: unknown,
	fallback: AppPreferences["projectColors"],
	normalizePath: (path: string) => string = projectPath,
): AppPreferences["projectColors"] {
	if (!isPlainObject(value)) return fallback;
	const colors: AppPreferences["projectColors"] = {};
	for (const [path, color] of Object.entries(value)) {
		if (!path || FORBIDDEN_KEYS.has(path) || !isProjectColor(color)) continue;
		const canonical = normalizePath(path);
		if (!canonical || FORBIDDEN_KEYS.has(canonical)) continue;
		if (!Object.hasOwn(colors, canonical) || path === canonical) colors[canonical] = color;
	}
	return colors;
}

function normalizeAccountColors(
	value: unknown,
	fallback: AppPreferences["accountColors"],
): AppPreferences["accountColors"] {
	if (!isPlainObject(value)) return fallback;
	const colors: AppPreferences["accountColors"] = {};
	for (const [key, color] of Object.entries(value)) {
		if (!key || FORBIDDEN_KEYS.has(key) || !isAccountColor(color)) continue;
		colors[key] = color;
	}
	return colors;
}

function normalizeOmpPath(value: unknown, fallback: string | null): string | null {
	if (value === null) return null;
	return typeof value === "string" && value.length > 0 ? value : fallback;
}

function normalizeNewUserApproval(value: unknown): NewUserApproval | undefined {
	return value === "pending" || value === "done" ? value : undefined;
}

function normalizePinnedSessions(value: unknown): string[] | undefined {
	return Array.isArray(value)
		? [...new Set(value.filter((item): item is string => typeof item === "string" && item.length > 0))]
		: undefined;
}

function normalizeSkipThrough(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

function normalizeLastAppVersion(value: unknown): string | null | undefined {
	return value === null || typeof value === "string" ? value : undefined;
}

function isNullableString(value: unknown): value is string | null {
	return value === null || typeof value === "string";
}

function normalizeOmpUpdateNotice(value: unknown): OmpUpdateNotice | undefined {
	if (!isPlainObject(value)) return undefined;
	const { observedVersion, pendingVersion, acknowledgedVersion } = value;
	if (!isNullableString(observedVersion) || !isNullableString(pendingVersion) || !isNullableString(acknowledgedVersion)) {
		return undefined;
	}
	return { observedVersion, pendingVersion, acknowledgedVersion };
}

function extractFutureKeys(source: Record<string, unknown>): Record<string, unknown> {
	const unknownKeys: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(source)) {
		if (FORBIDDEN_KEYS.has(key) || KNOWN_PREF_KEYS.has(key) || RETIRED_PREF_KEYS.has(key)) continue;
		unknownKeys[key] = value;
	}
	return unknownKeys;
}

function defaultStoredPreferences(): StoredPreferences {
	return {
		appUpdateSkipThrough: null,
		...DEFAULTS,
		customThemes: [],
		pinnedProjects: [],
		sidebarSort: { ...DEFAULT_SIDEBAR_SORT },
		statusBar: normalizeStatusBar(undefined),
		archivedSessions: [],
		extraProjects: [],
		projectColors: {},
		accountColors: {},
		expiredSignInsShown: [],
	};
}

function sidebarSort(value: unknown): SidebarSort {
	const stored = isPlainObject(value) ? value : {};
	return {
		by: stored.by === "name" || stored.by === "created" || stored.by === "recent" ? stored.by : DEFAULT_SIDEBAR_SORT.by,
		groupByProject: typeof stored.groupByProject === "boolean" ? stored.groupByProject : DEFAULT_SIDEBAR_SORT.groupByProject,
	};
}

/** Unique strings in first-seen order. Every key stays: an evicted key would announce a listed sign-in again. */
function signInKeys(value: unknown): string[] {
	return Array.isArray(value) ? [...new Set(value.filter((key): key is string => typeof key === "string"))] : [];
}

/** A color theme id and the custom themes, validated; a missing or non-string id falls back to the default preset. */
function colorThemes(prefs: { colorTheme?: unknown; customThemes?: unknown }): Pick<AppPreferences, "colorTheme" | "customThemes"> {
	return {
		colorTheme: typeof prefs.colorTheme === "string" && prefs.colorTheme ? prefs.colorTheme : DEFAULT_COLOR_THEME,
		customThemes: normalizeCustomThemes(prefs.customThemes),
	};
}

const file = join(app.getPath("userData"), "preferences.json");
let current: StoredPreferences = load();
let pendingWrite: Promise<void> = Promise.resolve();

function load(): StoredPreferences {
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch (error) {
		// No preferences file yet: a fresh profile, so the new-user approval default is still to run.
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { ...defaultStoredPreferences(), setupCompleted: false, newUserApproval: "pending" };
		}
		return defaultStoredPreferences();
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return defaultStoredPreferences();
	}
	if (!isPlainObject(parsed)) {
		return defaultStoredPreferences();
	}

	// Preserve exact projectPath() call order: extraProjects, newChatFolder, pinnedProjects, projectColors.
	const normalize = pathMemo();
	const extraProjects = projectList(parsed.extraProjects, [], normalize);
	const newChatFolder = normalizeNewChatFolder(parsed.newChatFolder, normalize);
	const pinnedProjects = projectList(parsed.pinnedProjects, [], normalize);
	const projectColors = normalizeProjectColors(parsed.projectColors, {}, normalize);

	const loaded: StoredPreferences = {
		...extractFutureKeys(parsed),
		appUpdateSkipThrough: normalizeSkipThrough(parsed.appUpdateSkipThrough),
		theme: themePreference(parsed.theme, DEFAULTS.theme),
		...colorThemes(parsed),
		textScale: clampTextScale(parsed.textScale, DEFAULTS.textScale),
		reducedMotion: reducedMotionPreference(parsed.reducedMotion, DEFAULTS.reducedMotion),
		transcriptMode: transcriptModePreference(parsed.transcriptMode, DEFAULTS.transcriptMode),
		liveThinking: boolPref(parsed.liveThinking, DEFAULTS.liveThinking),
		livePreview: boolPref(parsed.livePreview, DEFAULTS.livePreview),
		livePreviewOpenOutputs: boolPref(parsed.livePreviewOpenOutputs, DEFAULTS.livePreviewOpenOutputs),
		visualProofs: boolPref(parsed.visualProofs, DEFAULTS.visualProofs),
		ompPath: normalizeOmpPath(parsed.ompPath, DEFAULTS.ompPath),
		setupCompleted: boolPref(parsed.setupCompleted, DEFAULTS.setupCompleted),
		tourCompleted: boolPref(parsed.tourCompleted, DEFAULTS.tourCompleted),
		pinnedProjects,
		sidebarSort: sidebarSort(parsed.sidebarSort),
		statusBar: normalizeStatusBar(parsed.statusBar),
		archivedSessions: nonEmptyStrings(parsed.archivedSessions, []),
		extraProjects,
		projectColors,
		accountColors: normalizeAccountColors(parsed.accountColors, {}),
		notifications: boolPref(parsed.notifications, DEFAULTS.notifications),
		voiceInput: boolPref(parsed.voiceInput, DEFAULTS.voiceInput),
		sendCrashReports: parsed.sendCrashReports !== false,
		expiredSignInsShown: signInKeys(parsed.expiredSignInsShown),
		newChatFolder,
		preferredEditor: isEditorId(parsed.preferredEditor) ? parsed.preferredEditor : null,
		hibernateIdleChats: boolPref(parsed.hibernateIdleChats, DEFAULTS.hibernateIdleChats),
	};

	const newUserApproval = normalizeNewUserApproval(parsed.newUserApproval);
	if (newUserApproval !== undefined) loaded.newUserApproval = newUserApproval;
	const pinnedSessions = normalizePinnedSessions(parsed.pinnedSessions);
	if (pinnedSessions !== undefined) loaded.pinnedSessions = pinnedSessions;
	const lastAppVersion = normalizeLastAppVersion(parsed.lastAppVersion);
	if (lastAppVersion !== undefined) loaded.lastAppVersion = lastAppVersion;
	const ompUpdateNotice = normalizeOmpUpdateNotice(parsed.ompUpdateNotice);
	if (ompUpdateNotice !== undefined) loaded.ompUpdateNotice = ompUpdateNotice;

	return loaded;
}

export function getPrefs(): StoredPreferences {
	return current;
}

/** Merge `patch`, persist atomically, and notify renderers. */
export function setPrefs(patch: Partial<StoredPreferences>): StoredPreferences {
	const raw: Record<string, unknown> = isPlainObject(patch) ? patch : {};
	const next: StoredPreferences = {
		...current,
		theme: Object.hasOwn(raw, "theme") ? themePreference(raw.theme, current.theme) : current.theme,
		colorTheme: Object.hasOwn(raw, "colorTheme")
			? (typeof raw.colorTheme === "string" && raw.colorTheme ? raw.colorTheme : current.colorTheme)
			: current.colorTheme,
		customThemes: Object.hasOwn(raw, "customThemes") && raw.customThemes !== undefined
			? normalizeCustomThemes(raw.customThemes)
			: current.customThemes,
		textScale: Object.hasOwn(raw, "textScale") ? clampTextScale(raw.textScale, current.textScale) : current.textScale,
		reducedMotion: Object.hasOwn(raw, "reducedMotion") ? reducedMotionPreference(raw.reducedMotion, current.reducedMotion) : current.reducedMotion,
		transcriptMode: Object.hasOwn(raw, "transcriptMode") ? transcriptModePreference(raw.transcriptMode, current.transcriptMode) : current.transcriptMode,
		liveThinking: Object.hasOwn(raw, "liveThinking") ? boolPref(raw.liveThinking, current.liveThinking) : current.liveThinking,
		livePreview: Object.hasOwn(raw, "livePreview") ? boolPref(raw.livePreview, current.livePreview) : current.livePreview,
		livePreviewOpenOutputs: Object.hasOwn(raw, "livePreviewOpenOutputs")
			? boolPref(raw.livePreviewOpenOutputs, current.livePreviewOpenOutputs)
			: current.livePreviewOpenOutputs,
		visualProofs: Object.hasOwn(raw, "visualProofs") ? boolPref(raw.visualProofs, current.visualProofs) : current.visualProofs,
		ompPath: Object.hasOwn(raw, "ompPath") ? normalizeOmpPath(raw.ompPath, current.ompPath) : current.ompPath,
		setupCompleted: Object.hasOwn(raw, "setupCompleted") ? boolPref(raw.setupCompleted, current.setupCompleted) : current.setupCompleted,
		tourCompleted: Object.hasOwn(raw, "tourCompleted") ? boolPref(raw.tourCompleted, current.tourCompleted) : current.tourCompleted,
		sidebarSort: raw.sidebarSort === undefined ? current.sidebarSort : sidebarSort(raw.sidebarSort),
		statusBar: raw.statusBar === undefined ? current.statusBar : normalizeStatusBar(raw.statusBar),
		archivedSessions: raw.archivedSessions === undefined ? current.archivedSessions : nonEmptyStrings(raw.archivedSessions, current.archivedSessions),
		accountColors: Object.hasOwn(raw, "accountColors") ? normalizeAccountColors(raw.accountColors, current.accountColors) : current.accountColors,
		notifications: Object.hasOwn(raw, "notifications") ? boolPref(raw.notifications, current.notifications) : current.notifications,
		voiceInput: Object.hasOwn(raw, "voiceInput") ? boolPref(raw.voiceInput, current.voiceInput) : current.voiceInput,
		sendCrashReports: typeof raw.sendCrashReports === "boolean" ? raw.sendCrashReports : current.sendCrashReports,
		expiredSignInsShown: raw.expiredSignInsShown === undefined ? current.expiredSignInsShown : signInKeys(raw.expiredSignInsShown),
		preferredEditor: raw.preferredEditor === undefined ? current.preferredEditor : (isEditorId(raw.preferredEditor) ? raw.preferredEditor : null),
		hibernateIdleChats: Object.hasOwn(raw, "hibernateIdleChats") ? boolPref(raw.hibernateIdleChats, current.hibernateIdleChats) : current.hibernateIdleChats,
	};

	// Lazily normalize project fields only when present and defined, keeping existing references and avoiding path lookups.
	if (raw.extraProjects !== undefined || raw.newChatFolder !== undefined || raw.pinnedProjects !== undefined || raw.projectColors !== undefined) {
		const normalize = pathMemo();
		if (raw.extraProjects !== undefined) next.extraProjects = projectList(raw.extraProjects, current.extraProjects, normalize);
		if (raw.newChatFolder !== undefined) next.newChatFolder = normalizeNewChatFolder(raw.newChatFolder, normalize);
		if (raw.pinnedProjects !== undefined) next.pinnedProjects = projectList(raw.pinnedProjects, current.pinnedProjects, normalize);
		if (raw.projectColors !== undefined) next.projectColors = normalizeProjectColors(raw.projectColors, current.projectColors, normalize);
	}

	// Main-only internal fields (check Object.hasOwn so explicit undefined clears optional keys like pinnedSessions).
	if (Object.hasOwn(raw, "appUpdateSkipThrough")) {
		next.appUpdateSkipThrough = raw.appUpdateSkipThrough === null
			? null
			: (typeof raw.appUpdateSkipThrough === "string" && raw.appUpdateSkipThrough.length > 0
				? raw.appUpdateSkipThrough
				: current.appUpdateSkipThrough);
	}
	if (Object.hasOwn(raw, "newUserApproval")) {
		if (raw.newUserApproval === undefined) delete next.newUserApproval;
		else {
			const value = normalizeNewUserApproval(raw.newUserApproval);
			if (value !== undefined) next.newUserApproval = value;
		}
	}
	if (Object.hasOwn(raw, "pinnedSessions")) {
		if (raw.pinnedSessions === undefined) delete next.pinnedSessions;
		else {
			const value = normalizePinnedSessions(raw.pinnedSessions);
			if (value !== undefined) next.pinnedSessions = value;
		}
	}
	if (Object.hasOwn(raw, "lastAppVersion")) {
		if (raw.lastAppVersion === undefined) delete next.lastAppVersion;
		else {
			const value = normalizeLastAppVersion(raw.lastAppVersion);
			if (value !== undefined) next.lastAppVersion = value;
		}
	}
	if (Object.hasOwn(raw, "ompUpdateNotice")) {
		if (raw.ompUpdateNotice === undefined) delete next.ompUpdateNotice;
		else {
			const value = normalizeOmpUpdateNotice(raw.ompUpdateNotice);
			if (value !== undefined) next.ompUpdateNotice = value;
		}
	}

	current = next;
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

/**
 * Extract only allowlisted, type-valid renderer preference updates from an untrusted IPC payload.
 * Throws on non-plain-object inputs; drops main-only keys, unknown keys, prototype-pollution keys,
 * and malformed field values so valid sibling fields still apply and disk state is never corrupted.
 */
export function sanitizeRendererPrefsPatch(raw: unknown): RendererPreferencesPatch {
	if (!isPlainObject(raw)) throw new Error("Preferences update must be an object.");
	const patch: RendererPreferencesPatch = {};
	if (Object.hasOwn(raw, "theme")) {
		const value = raw.theme;
		if (value === "light" || value === "dark" || value === "system") patch.theme = value;
	}
	if (Object.hasOwn(raw, "colorTheme")) {
		if (typeof raw.colorTheme === "string" && raw.colorTheme.length > 0) patch.colorTheme = raw.colorTheme;
	}
	if (Object.hasOwn(raw, "customThemes") && Array.isArray(raw.customThemes)) {
		patch.customThemes = normalizeCustomThemes(raw.customThemes);
	}
	if (Object.hasOwn(raw, "textScale")) {
		if (typeof raw.textScale === "number" && Number.isFinite(raw.textScale)) {
			patch.textScale = clampTextScale(raw.textScale);
		}
	}
	if (Object.hasOwn(raw, "reducedMotion")) {
		const value = raw.reducedMotion;
		if (value === "system" || value === "on" || value === "off") patch.reducedMotion = value;
	}
	if (Object.hasOwn(raw, "transcriptMode")) {
		const value = raw.transcriptMode;
		if (value === "normal" || value === "thinking" || value === "verbose") patch.transcriptMode = value;
	}
	if (Object.hasOwn(raw, "liveThinking") && typeof raw.liveThinking === "boolean") patch.liveThinking = raw.liveThinking;
	if (Object.hasOwn(raw, "livePreview") && typeof raw.livePreview === "boolean") patch.livePreview = raw.livePreview;
	if (Object.hasOwn(raw, "livePreviewOpenOutputs") && typeof raw.livePreviewOpenOutputs === "boolean") {
		patch.livePreviewOpenOutputs = raw.livePreviewOpenOutputs;
	}
	if (Object.hasOwn(raw, "setupCompleted") && typeof raw.setupCompleted === "boolean") patch.setupCompleted = raw.setupCompleted;
	if (Object.hasOwn(raw, "tourCompleted") && typeof raw.tourCompleted === "boolean") patch.tourCompleted = raw.tourCompleted;
	if (Object.hasOwn(raw, "pinnedProjects") && Array.isArray(raw.pinnedProjects)) {
		patch.pinnedProjects = raw.pinnedProjects.filter((item): item is string => typeof item === "string" && item.length > 0);
	}
	if (Object.hasOwn(raw, "sidebarSort") && isPlainObject(raw.sidebarSort)) {
		patch.sidebarSort = sidebarSort(raw.sidebarSort);
	}
	if (Object.hasOwn(raw, "statusBar") && isPlainObject(raw.statusBar)) {
		patch.statusBar = normalizeStatusBar(raw.statusBar);
	}
	if (Object.hasOwn(raw, "archivedSessions") && Array.isArray(raw.archivedSessions)) {
		patch.archivedSessions = nonEmptyStrings(raw.archivedSessions, []);
	}
	if (Object.hasOwn(raw, "extraProjects") && Array.isArray(raw.extraProjects)) {
		patch.extraProjects = raw.extraProjects.filter((item): item is string => typeof item === "string" && item.length > 0);
	}
	if (Object.hasOwn(raw, "projectColors") && isPlainObject(raw.projectColors)) {
		const colors: AppPreferences["projectColors"] = {};
		for (const [path, color] of Object.entries(raw.projectColors)) {
			if (path && !FORBIDDEN_KEYS.has(path) && isProjectColor(color)) colors[path] = color;
		}
		patch.projectColors = colors;
	}
	if (Object.hasOwn(raw, "accountColors") && isPlainObject(raw.accountColors)) {
		const colors: AppPreferences["accountColors"] = {};
		for (const [key, color] of Object.entries(raw.accountColors)) {
			if (key && !FORBIDDEN_KEYS.has(key) && isAccountColor(color)) colors[key] = color;
		}
		patch.accountColors = colors;
	}
	if (Object.hasOwn(raw, "notifications") && typeof raw.notifications === "boolean") patch.notifications = raw.notifications;
	if (Object.hasOwn(raw, "voiceInput") && typeof raw.voiceInput === "boolean") patch.voiceInput = raw.voiceInput;
	if (Object.hasOwn(raw, "hibernateIdleChats") && typeof raw.hibernateIdleChats === "boolean") {
		patch.hibernateIdleChats = raw.hibernateIdleChats;
	}
	if (Object.hasOwn(raw, "sendCrashReports") && typeof raw.sendCrashReports === "boolean") {
		patch.sendCrashReports = raw.sendCrashReports;
	}
	if (Object.hasOwn(raw, "expiredSignInsShown") && Array.isArray(raw.expiredSignInsShown)) {
		patch.expiredSignInsShown = signInKeys(raw.expiredSignInsShown);
	}
	if (Object.hasOwn(raw, "newChatFolder") && (raw.newChatFolder === null || typeof raw.newChatFolder === "string")) {
		patch.newChatFolder = raw.newChatFolder;
	}
	if (Object.hasOwn(raw, "preferredEditor") && (raw.preferredEditor === null || typeof raw.preferredEditor === "string")) {
		patch.preferredEditor = isEditorId(raw.preferredEditor) ? raw.preferredEditor : null;
	}
	return patch;
}

/** Validate and apply a preference patch received from the renderer IPC boundary. */
export function setRendererPrefs(raw: unknown): StoredPreferences {
	return setPrefs(sanitizeRendererPrefsPatch(raw));
}

/** Wait until the current preferences have been persisted before an installer can close the app. */
export function flushPrefs(): Promise<void> {
	return pendingWrite;
}

/** Clear only after omp has confirmed every legacy pin, so a failed migration remains retryable. */
export function finishSessionPinMigration(): void {
	setPrefs({ pinnedSessions: undefined });
}
