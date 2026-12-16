/**
 * The single IPC contract between Electron main and the renderer.
 *
 * `IpcInvokeMap` lists request/response channels (`ipcRenderer.invoke` → `ipcMain.handle`).
 * `IpcEventMap` lists push channels (main → renderer). Channel names are `<area>:<action>`.
 *
 * Feature areas extend the maps by declaration merging from `src/shared/contracts/<area>.ts`
 * (`declare module "../ipc" { interface IpcInvokeMap { "git:status": {...} } }`) and register the
 * handlers in `src/main/features/<area>.ts`, which exports `register(): void` and is discovered
 * automatically by `src/main/handlers.ts`. Core app/omp/session/host channels live here.
 */

import type { CompactCompletionDiagnostic } from "./completion-diagnostics";
import type { HostStartOptions, HostState, HostStopMode } from "./contracts/host";
import type { AppPreferences } from "./contracts/preferences";
import type { DetectedEditor, EditorId } from "./editors";
import type { SavedToolOutput } from "./session-output";
import type { TspHostSnapshot, TspRendererEvent } from "./tsp-host";
import type { TspAdvisorAction } from "./tsp/advisor";
import type { TspHookAnswer } from "./tsp/dialogs";
import type { TspHostPatch } from "./tsp/patch";
import type { CollabQuestionState } from "./tsp/question-match";

export { ACCOUNT_COLORS, DEFAULT_SIDEBAR_SORT, PROJECT_COLORS } from "./contracts/preferences";
export type {
	HostNotice,
	HostPhase,
	HostStartOptions,
	HostState,
	HostStopMode,
	ProgramStatus,
	PromptSubmissionFailure,
} from "./contracts/host";
export type { AccountColor, AppPreferences, ProjectColor, SidebarSort, ThemePreference } from "./contracts/preferences";

export type Platform = "darwin" | "win32" | "linux";

export interface OmpStatus {
	found: boolean;
	/** Absolute path of the omp executable that will be used. */
	path: string | null;
	version: string | null;
	supported: boolean;
	minVersion: string;
	/** Human-readable reason when `found` or `supported` is false. */
	problem: string | null;
	/** Windows would not start the omp executable (a security policy is one possible cause); `problem` quotes what Windows reported. */
	refused: boolean;
	/** Official install command for this platform. */
	installCommand: string;
}

export interface ProjectSummary {
	/** Absolute project directory (the session `cwd`). */
	path: string;
	name: string;
	sessionCount: number;
	/** Epoch ms of the newest message you sent in any of its chats (`SessionSummary.lastPromptAt`). */
	lastActivity: number;
	exists: boolean;
}

export interface SessionSummary {
	id: string;
	/** Absolute path of the session `.jsonl` file. */
	file: string;
	cwd: string;
	title: string | null;
	/** Epoch ms. */
	createdAt: number;
	/** Epoch ms (file mtime): any write, including omp's replies. */
	updatedAt: number;
	/**
	 * Epoch ms of the newest message you sent the chat, from the app or omp in a terminal, else its creation. Recent
	 * activity sorts by it, so omp's own writes never move a chat.
	 */
	lastPromptAt: number;
	parentSession: string | null;
	/** omp's predecessor id, present only for a continuation rather than a deliberate fork. */
	continuationOf?: string | null;
	/** Superseded copies folded into this conversation. */
	previousSessionFiles?: string[];
	previousSessionIds?: string[];
	/** Stored by omp in session-pins.json. */
	pinned?: boolean;
	/** First user message text, trimmed, for previews. */
	preview: string | null;
	/** Hidden from the main list; shown under "Archived". */
	archived: boolean;
}

/** Coalesced sidebar and project-list data returned from a single session walk. */
export interface SessionsSnapshot {
	projects: ProjectSummary[];
	recent: SessionSummary[];
	byProject: Record<string, SessionSummary[]>;
}

/** Submitted text from omp's per-session prompt history, in chronological order. */
export interface PromptHistoryItem {
	text: string;
	timestamp: number;
}

/**
 * Whether an omp process outside this app has a saved session open (src/main/omp/elsewhere.ts).
 * `unknown`: an observation failed or cannot be made for this file. `unsupported`: no detection
 * on this platform (Windows). Neither ever means the file is free to write.
 */
export type SessionOwnership = "elsewhere" | "free" | "unknown" | "unsupported";

/** Health and ownership of a session file the app follows for a read-only tab. */
export interface FollowState {
	file: string;
	/** The last read succeeded. False keeps the last good transcript but stops live updates. */
	readable: boolean;
	/** Why the last read failed (an errno code or message). */
	error: string | null;
	/** `free` only after two checks in a row found no other writer. */
	ownership: SessionOwnership;
}

export interface TerminalStartOptions {
	cwd: string;
	/** Run this command line instead of an interactive login shell. */
	command?: string;
	cols?: number;
	rows?: number;
}

export interface CliResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface DirEntry {
	name: string;
	path: string;
	kind: "file" | "dir";
}

/** Unopened chat results, including other chats in a focused window (DESIGN §4.22). */
export interface AttentionState {
	/** Unseen chats. 0 clears the Dock badge, the taskbar overlay and the taskbar flashing. */
	count: number;
	/** A chat became unseen in the background: request a bounce or flash, subject to the alerts preference. */
	alert: boolean;
	/** Windows taskbar overlay: a PNG data URL and its accessible description. Null removes it. */
	overlay: { image: string; description: string } | null;
}

/** Longest strings `app:notify` accepts (main rejects longer ones; the renderer shortens titles and bodies to fit). */
export const NOTIFY_LIMITS = { title: 256, body: 1024, chatId: 128 } as const;

export type RendererErrorKind = "error" | "unhandledrejection" | "boundary";
export type RendererErrorType =
	| "Error"
	| "TypeError"
	| "RangeError"
	| "ReferenceError"
	| "SyntaxError"
	| "URIError"
	| "EvalError"
	| "AggregateError"
	| "NonError";

export interface RendererErrorReport {
	kind: RendererErrorKind;
	errorType: RendererErrorType;
	message: string;
	stack?: string;
	filename?: string;
	scope?: "app" | "chat" | "pane";
}

export interface CustomGreeting {
	id?: string;
	headline?: string;
	subtitle?: string;
}

export interface IpcInvokeMap {
	"app:info": { args: []; result: { version: string; platform: Platform; arch: string; homeDir: string; defaultChatFolder: string; tourLayout?: unknown } };
	/** Optional empty-chat greetings configured locally in the user profile. */
	"app:greeting": { args: []; result: CustomGreeting[] };
	"app:prefs:get": { args: []; result: AppPreferences };
	"app:prefs:set": { args: [patch: Partial<AppPreferences>]; result: AppPreferences };
	"app:openExternal": { args: [url: string]; result: void };
	"app:openLogs": { args: []; result: void };
	"app:visibility": { args: [state: "hidden" | "visible"]; result: void };
	/** Privacy-projected, bounded diagnostics for a chat's working-close decision. */
	"app:completionDiagnostic": { args: [diagnostic: CompactCompletionDiagnostic]; result: void };
	/** Explicit developer testing only; rejects in packaged builds and without opt-in environment flags. */
	"app:diagnosticsTest": { args: [kind: "event" | "renderer-crash"]; result: void };
	/** Redacted renderer JS exceptions and React error boundary failures logged under sendCrashReports. */
	"app:rendererError": { args: [report: RendererErrorReport]; result: void };
	"app:showItem": { args: [path: string]; result: void };
	/** Open a local regular file, confirming non-previewable files; browser targets accept HTML only. */
	"app:openFile": { args: [path: string, target?: "browser"]; result: void };
	/** Installed allowlisted code editors available on this machine. */
	"app:editors": { args: []; result: DetectedEditor[] };
	/** Open a local regular file in the preferred (or explicit allowlisted) code editor, optionally at a 1-based line. */
	"app:openInEditor": { args: [path: string, line?: number, editorId?: EditorId | null]; result: void };
	/** Fetch a user-approved remote Markdown image over HTTP(S) without renderer session state. */
	"app:fetchRemoteImage": { args: [url: string]; result: { bytes: Uint8Array; mimeType: string } };
	/** Renderer-rasterized PNG data only; no network requests are made by main. */
	"app:copyImage": { args: [dataUrl: string]; result: void };
	"app:saveImage": { args: [options: { dataUrl: string; name: string; title: string }]; result: string | null };
	"app:pickFolder": { args: [title?: string]; result: string | null };
	"app:emojiPanelSupported": { args: []; result: boolean };
	"app:showEmojiPanel": { args: []; result: void };
	/** Native notification for the chat `chatId` (a tab id); clicking it focuses the window and sends `app:openChat`. */
	"app:notify": { args: [title: string, body: string, chatId?: string]; result: void };
	"app:attention": { args: [state: AttentionState]; result: void };
	"app:confirmQuit": { args: [allow: boolean]; result: void };

	"omp:status": { args: [refresh?: boolean]; result: OmpStatus };

	"sessions:projects": { args: []; result: ProjectSummary[] };
	"sessions:list": { args: [cwd: string]; result: SessionSummary[] };
	/** The newest `limit` saved chats across every project, archived ones left out (one walk of the sessions folder). */
	"sessions:recent": { args: [limit: number]; result: SessionSummary[] };
	/** Coalesced projects, recent chats and expanded-project session lists from a single walk. */
	"sessions:snapshot": { args: [expandedProjects?: readonly string[], recentLimit?: number]; result: SessionsSnapshot };
	"sessions:read": { args: [file: string]; result: string };
	/** The saved file's size in bytes, or null when it can't be read (missing, not a file). */
	"sessions:size": { args: [file: string]; result: number | null };
	/** Bounded display content from one exact saved bash result, without details or traces. */
	"sessions:toolOutput": { args: [file: string, toolCallId: string, manual?: boolean]; result: SavedToolOutput };
	/** Newest linked copy that contains this file's newest conversation turn. */
	"sessions:resolve": { args: [file: string]; result: string };
	"sessions:summary": { args: [file: string]; result: SessionSummary | null };
	/** A helper's local transcript under this chat's companion folder, including nested helpers. */
	"sessions:helperFile": { args: [parent: string, helperId: string]; result: string | null };
	"sessions:pin": { args: [file: string]; result: boolean };
	"sessions:rename": { args: [file: string, title: string]; result: { title: string; file: string; id: string; movedFrom: string | null } };
	/** Copy a session through an isolated RPC process without switching its live host. */
	"sessions:fork": { args: [file: string, folder: string, entryId?: string]; result: { file: string; id: string } };
	/** Let omp commit a handoff to the stopped source, then export its summary as an artifact. */
	"sessions:handoff": { args: [operationId: string, file: string, folder: string, focus: string]; result: { file: string } };
	/** Export a handoff compaction entry already committed to a chat file as an artifact. */
	"sessions:exportHandoff": { args: [file: string, folder: string, entryId: string]; result: { file: string } };
	"sessions:cancelHandoff": { args: [operationId: string]; result: void };
	/** Up to 100 prompts from omp's history database, strictly scoped by session UUID. */
	"sessions:promptHistory": { args: [sessionId: string]; result: PromptHistoryItem[] };
	/** Session file for a session id (new sessions get their file after the first message). */
	"sessions:find": { args: [sessionId: string]; result: string | null };
	/** Move all retained continuation files and artifacts individually to the recoverable system Trash. */
	"sessions:trash": { args: [file: string]; result: void };
	/** Whether another omp process has this session file open (it then opens read-only). Checked fresh each call. */
	"sessions:ownership": { args: [file: string]; result: SessionOwnership };
	/**
	 * Watch these session files (the read-only tabs): push what omp appends as `sessions:tail` and
	 * health/ownership changes as `sessions:followState`. Replaces the whole followed set.
	 */
	"sessions:follow": { args: [files: string[]]; result: void };

	"host:start": { args: [options: HostStartOptions]; result: HostState };
	"host:stop": { args: [hostId: string, mode?: HostStopMode]; result: void };
	/** Saves the chat's compaction point (null for omp's settings) for the session and generation it was chosen in. */
	"host:setCompactAt": { args: [hostId: string, generation: number, sessionId: string, tokens: number | null]; result: void };
	/** Type `text` into omp and submit it. `followUp` queues it until omp yields instead of steering. */
	"host:submit": { args: [hostId: string, text: string, mode?: "steer" | "followUp", imagePaths?: string, submissionId?: string]; result: void };
	/** Retire only the correlated submission whose success or retained rejection the renderer observed. */
	"host:ack-submission": { args: [hostId: string, submissionId: string]; result: void };
	/** Close declared TSP menu controls before /restart; false requests an explicit saved-session relaunch. */
	"host:prepare-restart": { args: [hostId: string, generation: number, epoch?: number]; result: boolean };
	/** Semantic raw keys guarded by collab generation and protocol epoch. */
	"host:keys": { args: [hostId: string, keys: string, generation?: number, epoch?: number]; result: void };
	"host:retry-editor-restore": { args: [hostId: string, id: string]; result: void };
	"host:ack-editor-restore": { args: [hostId: string, id: string]; result: void };
	/** Retain the exact observed TSP draft before clearing it through recoverable editor transfer. */
	"host:take-editor-restore": { args: [hostId: string, generation: number, epoch: number, surfaceId: string, editorId: string, text: string]; result: void };
	/** The published semantic documents that later `host:tsp-patch` events build on. */
	"host:tsp-snapshot": { args: [hostId: string]; result: TspHostSnapshot | null };
	/** Renderer input shares the application input lock and rejects a stale collab generation. */
	"host:tsp-event": { args: [hostId: string, generation: number, event: TspRendererEvent, epoch: number]; result: void };
	/** Activate one current session-tree entry, revalidating the selector and entry at the writer. */
	"host:tsp-tree-activate": { args: [hostId: string, generation: number, epoch: number, surfaceId: string, selectorId: string, entryId: string]; result: void };
	/** Complete local hook answer. Main derives events from the live document and rechecks arbitration. */
	"host:tsp-answer": { args: [hostId: string, generation: number, answer: TspHookAnswer, epoch: number]; result: void };
	/** Scope-bound advisor actions. Main derives the current declared save and close routes. */
	"host:tsp-advisor": { args: [hostId: string, generation: number, action: TspAdvisorAction, epoch: number]; result: void };
	/** Renderer-owned pending collab requests, scoped to this protocol epoch and room. */
	"host:tsp-questions": { args: [hostId: string, state: CollabQuestionState]; result: void };
	/** Semantic sheet width in mono columns. This does not depend on terminal-sheet rows. */
	"host:tsp-resize": { args: [hostId: string, cols: number]; result: void };
	"host:list": { args: []; result: HostState[] };

	"term:start": { args: [options: TerminalStartOptions]; result: string };
	"term:write": { args: [termId: string, data: string]; result: void };
	"term:resize": { args: [termId: string, cols: number, rows: number]; result: void };
	"term:kill": { args: [termId: string]; result: void };

	"fs:list": { args: [dir: string]; result: DirEntry[] };
	/** Bounded read of a session plan Markdown file under `<sessionsDir>/<bucket>/<session>/local/*plan.md`. */
	"plan:read": { args: [file: string]; result: string };
	"fs:exists": { args: [path: string]; result: boolean };
	/** A directory the app can list and enter, such as a folder a chat can start in. */
	"fs:usableDirectory": { args: [path: string]; result: boolean };
	"fs:files": { args: [cwd: string, search?: FileSearchOptions | string]; result: string[] };
}

export interface FileSearchOptions {
	query?: string;
	limit?: number;
	mode?: "mention" | "palette";
}

export interface IpcEventMap {
	"host:state": HostState;
	/** Changes since the previously published TSP revision; see `@shared/tsp/patch`. */
	"host:tsp-patch": TspHostPatch;
	"term:data": { termId: string; data: string };
	"term:exit": { termId: string; code: number };
	"sessions:changed": { cwd: string | null };
	/**
	 * New complete JSONL lines of a followed session file. `reset` means `text` is the whole file
	 * (first read, truncation or replacement); otherwise it continues the previous text.
	 */
	"sessions:tail": { file: string; text: string; reset: boolean };
	/** A followed file's health or ownership changed (first sent after main's first ownership check). */
	"sessions:followState": FollowState;
	"app:prefs": AppPreferences;
	/** The installed omp path or version changed during an existing status check. */
	"omp:status": OmpStatus;
	/** Main asks the renderer whether quitting is OK (work in progress?). */
	"app:quitRequested": { reason: "quit" | "close" };
	/** Menu/accelerator actions routed to the renderer command system. */
	"app:command": { id: string };
	/** A notification for this chat (a tab id) was clicked; main already focused the window. */
	"app:openChat": { chatId: string };
}

export type InvokeChannel = keyof IpcInvokeMap;
export type EventChannel = keyof IpcEventMap;

// The preload bridge admits only channels in the explicit allowlists (`src/shared/ipc-channels.ts`, whose
// Record<InvokeChannel | EventChannel, true> maps verify complete coverage at compile time) and rejects
// undeclared channels at runtime. Keep PreloadAdmitsEveryChannel intact as well.
type LowerLetter = "a" | "b" | "c" | "d" | "e" | "f" | "g" | "h" | "i" | "j" | "k" | "l" | "m" | "n" | "o" | "p" | "q" | "r" | "s" | "t" | "u" | "v" | "w" | "x" | "y" | "z";
type ActionChar = LowerLetter | Uppercase<LowerLetter> | ":" | "." | "-";
type Spelled<S extends string, Char extends string> = S extends `${Char}${infer Rest}` ? Rest extends "" ? true : Spelled<Rest, Char> : false;
type RefusedChannel<C extends string> = C extends `${infer Area}:${infer Action}` ? Spelled<Area, LowerLetter> extends true ? Spelled<Action, ActionChar> extends true ? never : C : C : C;
type Admitted<Refused extends never> = Refused;
/** Fails to compile, naming the channel, while a declared channel would be refused by the preload bridge. */
export type PreloadAdmitsEveryChannel = Admitted<RefusedChannel<InvokeChannel | EventChannel>>;

export interface VompBridge {
	invoke<C extends InvokeChannel>(channel: C, ...args: IpcInvokeMap[C]["args"]): Promise<IpcInvokeMap[C]["result"]>;
	on<C extends EventChannel>(channel: C, listener: (payload: IpcEventMap[C]) => void): () => void;
	/** Absolute path of a dropped/pasted File object (Electron webUtils). */
	pathForFile(file: File): string;
	platform: Platform;
}
