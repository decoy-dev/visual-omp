/**
 * Shared wire types for the omp collab live-session protocol.
 *
 * Dependency-free JSON shapes produced by `@oh-my-pi/pi-coding-agent`
 * (`src/collab/protocol.ts` and friends). Browser and test clients import this
 * package instead of depending on the coding-agent runtime; conformance is
 * asserted type-only in `packages/coding-agent/test/collab/web-wire.types.ts`.
 *
 * Unknown entry/event variants arrive over the wire as plain JSON. The unions
 * below cover only the variants this client renders; consumers cast at the
 * JSON boundary and every `switch` keeps a tolerant `default:` branch.
 */

import type { RichTextPart } from "../rich-text";
import type { TspTapeCommand } from "../tsp";

// ═══════════════════════════════════════════════════════════════════════════
// Content blocks
// ═══════════════════════════════════════════════════════════════════════════

export interface TextContent {
	type: "text";
	text: string;
}

export interface ImageContent {
	type: "image";
	/** Base64-encoded image data. */
	data: string;
	/** e.g. "image/png". */
	mimeType: string;
}

export interface ThinkingContent {
	type: "thinking";
	thinking: string;
	/** Provider-marked commentary between tool calls, presented as reply text. */
	narration?: boolean;
	/** Time the model spent on this thinking block, in milliseconds (omp 19.4.1+). */
	duration?: number;
}

export interface RedactedThinkingContent {
	type: "redactedThinking";
	data: string;
}

export interface ToolCallContent {
	type: "toolCall";
	id: string;
	name: string;
	arguments: Record<string, unknown>;
	intent?: string;
}

/** Provider-reported fallback within an assistant response (omp's Anthropic adapter). */
export interface FallbackContent {
	type: "fallback";
	from: { model: string };
	to: { model: string };
}

export type AssistantContent = TextContent | ThinkingContent | RedactedThinkingContent | ToolCallContent | FallbackContent;

export type StopReason = "stop" | "length" | "toolUse" | "error" | "aborted";

export interface WireUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: { total: number };
}

// ═══════════════════════════════════════════════════════════════════════════
// Messages
// ═══════════════════════════════════════════════════════════════════════════

export interface UserMessage {
	role: "user";
	content: string | (TextContent | ImageContent)[];
	/** Structured prompt parts for display and replay (omp 19.4.2+). */
	richText?: readonly RichTextPart[];
	/** True if the message was injected by the system (e.g. auto-continue). */
	synthetic?: boolean;
	/** Unix timestamp in milliseconds. */
	timestamp: number;
}

export interface DeveloperMessage {
	role: "developer";
	content: string | (TextContent | ImageContent)[];
	timestamp: number;
}

export interface AssistantMessage {
	role: "assistant";
	content: AssistantContent[];
	model: string;
	provider?: string;
	usage: WireUsage;
	stopReason: StopReason;
	errorMessage?: string;
	errorFromAgentLoop?: boolean;
	/** omp's persisted attribution of an error recovered by retrying. */
	retryRecovery?: {
		kind: "auto-retry";
		recovery: "credential" | "model" | "wait" | "plain";
		supersededBy?: { provider: string; model: string };
	};
	timestamp: number;
}

export interface ToolResultMessage {
	role: "toolResult";
	toolCallId: string;
	toolName: string;
	content: (TextContent | ImageContent)[];
	details?: unknown;
	isError: boolean;
	timestamp: number;
}

/** User `!` / `!!` shell runs, recorded separately from model tool calls by omp. */
export interface BashExecutionMessage {
	role: "bashExecution";
	command: string;
	output: string;
	cancelled: boolean;
	truncated: boolean;
	timestamp: number;
	exitCode?: number;
	images?: ImageContent[];
	meta?: Record<string, unknown>;
	excludeFromContext?: boolean;
}

/** User `$` / `$$` Python runs share the shell execution result fields. */
export interface PythonExecutionMessage {
	role: "pythonExecution";
	code: string;
	output: string;
	cancelled: boolean;
	truncated: boolean;
	timestamp: number;
	exitCode?: number;
	meta?: Record<string, unknown>;
	excludeFromContext?: boolean;
}

export type WireMessage = UserMessage | DeveloperMessage | AssistantMessage | ToolResultMessage | BashExecutionMessage | PythonExecutionMessage;

// ═══════════════════════════════════════════════════════════════════════════
// Session entries (rendered subset; cast `as SessionEntry` at the JSON
// boundary and skip unknown `type`s in a tolerant `default:`)
// ═══════════════════════════════════════════════════════════════════════════

export interface SessionHeader {
	type: "session";
	id: string;
	title?: string;
	timestamp: string;
	cwd: string;
}

export interface EntryBase {
	id: string;
	parentId: string | null;
	timestamp: string;
}

export interface MessageEntry extends EntryBase {
	type: "message";
	message: WireMessage;
}

export interface CustomEntry extends EntryBase {
	type: "custom";
	customType: string;
	data?: unknown;
}

export interface CustomMessageEntry extends EntryBase {
	type: "custom_message";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	details?: unknown;
	display: boolean;
}

export interface CompactionEntry extends EntryBase {
	type: "compaction";
	summary: string;
	shortSummary?: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	/** Context size after compaction; absent before omp 19.5.0. */
	tokensAfter?: number;
	/**
	 * Method that produced the entry, such as "handoff" for /handoff, or "spotlight" and "shake" for omp 19.5's
	 * idle compaction; absent on older sessions and extension compactions.
	 */
	method?: string;
	/** Warning omp recorded with the compaction; absent before omp 19.5.0. */
	warning?: string;
}

export interface BranchSummaryEntry extends EntryBase {
	type: "branch_summary";
	fromId: string;
	summary: string;
}

export interface ModelChangeEntry extends EntryBase {
	type: "model_change";
	/** Model in "provider/modelId" format. */
	model: string;
	role?: string;
	/** omp sets this for retry-chain and usage-preflight fallbacks; role alone is insufficient. */
	resolvedModelIsFallback?: boolean;
	fallback?: {
		from?: string;
		trigger?: "request-error" | "agent-loop" | "usage-preflight" | "missing-credential";
		reason?: string;
	};
}

export interface ThinkingLevelChangeEntry extends EntryBase {
	type: "thinking_level_change";
	thinkingLevel?: string | null;
	/** The selector the user configured (`"auto"` in Auto mode, else the level); absent before omp recorded it. */
	configured?: string | null;
}

export type SessionEntry =
	| MessageEntry
	| CustomEntry
	| CustomMessageEntry
	| CompactionEntry
	| BranchSummaryEntry
	| ModelChangeEntry
	| ThinkingLevelChangeEntry;

/** customType of collab guest prompts injected on the host. */
export const COLLAB_PROMPT_MESSAGE_TYPE = "collab-prompt";

/** `details` shape of `custom_message` entries with `customType === "collab-prompt"`. */
export interface CollabPromptDetails {
	from?: string;
}

// ═══════════════════════════════════════════════════════════════════════════
// Events (handled subset)
// ═══════════════════════════════════════════════════════════════════════════

export type AgentEvent =
	| { type: "agent_start"; resumedToolCallIds?: string[] }
	| { type: "agent_end"; isTerminal?: boolean; willContinue?: boolean; yielded?: boolean; awaitingAsyncWork?: boolean }
	| { type: "turn_start" }
	| { type: "turn_end" }
	| { type: "message_start"; message: WireMessage }
	/** Carries the FULL accumulating partial message — no delta tracking needed. */
	| { type: "message_update"; message: WireMessage }
	| { type: "message_end"; message: WireMessage }
	| { type: "tool_execution_start"; toolCallId: string; toolName: string; args: unknown; intent?: string }
	| { type: "tool_execution_update"; toolCallId: string; toolName: string; args: unknown; partialResult: unknown }
	| { type: "tool_execution_end"; toolCallId: string; toolName: string; result: unknown; isError?: boolean }
	| { type: "notice"; level: "info" | "warning" | "error"; message: string; source?: string }
	| { type: "auto_compaction_start"; reason: string; action: string }
	| {
			type: "auto_compaction_end";
			/** omp 19.5.0+: the compaction action, such as "context-full", "spotlight" or "handoff". */
			action?: string;
			/** omp 19.5.0+: the committed compaction, when one was made. */
			result?: Pick<CompactionEntry, "summary" | "firstKeptEntryId" | "tokensBefore"> & { details?: unknown };
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
			skipped?: boolean;
	  }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| { type: "thinking_level_changed"; thinkingLevel?: string; configured?: string; resolved?: string };


// ═══════════════════════════════════════════════════════════════════════════
// State & agents
// ═══════════════════════════════════════════════════════════════════════════

export interface WireModel {
	id: string;
	name: string;
	provider: string;
	contextWindow: number | null;
}

export interface ContextUsage {
	tokens: number | null;
	contextWindow: number | null;
	percent: number | null;
}

export interface Participant {
	name: string;
	role: "host" | "guest";
	/** True when the guest joined through a read-only (view) link. */
	readOnly?: boolean;
}

/** Saved model presets and the one the session is on. */
export interface ModelPresetsState {
	/** Saved preset names, sorted (project-layer presets included). */
	names: string[];
	/** The saved preset the session is on; `null` when on none or holding session edits. */
	active: string | null;
}

/** Debounced footer snapshot broadcast by the host. */
export interface SessionState {
	isStreaming: boolean;
	queuedMessageCount: number;
	sessionName?: string;
	/** Host cwd — display only; the guest never chdirs. */
	cwd: string;
	model?: WireModel;
	thinkingLevel?: string;
	contextUsage?: ContextUsage;
	/** Saved model presets and the active one; absent from hosts before omp 19.9.0. */
	modelPresets?: ModelPresetsState;
	participants: Participant[];
	isAborting?: boolean;
	/** Texts that, submitted alone, resume the agent instead of prompting; absent from hosts before omp 19.4.8 (where they are `.` and `c`). */
	continueShortcuts?: string[];
	/** Whether the host is currently running compaction; absent from hosts before omp 19.4.10. */
	isCompacting?: boolean;
	/** Whether the host currently has an auto-retry in progress (backoff or retried request); absent from hosts before omp 19.4.10. */
	isRetrying?: boolean;
}

export interface AgentSnapshot {
	id: string;
	displayName: string;
	kind: "main" | "sub";
	parentId?: string;
	status: "running" | "idle" | "parked" | "aborted";
	/** Whether the host has a transcript file for this agent (gates remote transcript fetch). */
	hasSessionFile: boolean;
	createdAt: number;
	lastActivity: number;
}

// ═══════════════════════════════════════════════════════════════════════════
// Bus payloads (task subagent lifecycle/progress channels)
// ═══════════════════════════════════════════════════════════════════════════

export interface AgentProgress {
	index: number;
	id: string;
	agent: string;
	status: "pending" | "running" | "completed" | "failed" | "aborted";
	task: string;
	description?: string;
	/** The helper's current step, in its own words. */
	stage?: string;
	/** The helper's self-estimated completion, from 0 to 100. */
	completionPercent?: number;
	lastIntent?: string;
	currentTool?: string;
	currentToolArgs?: string;
	/** Argument key selected for the display preview, when known. */
	currentToolArgsKey?: string;
	/** Intent the model attached to the current call; undefined when that call carried none. */
	currentToolIntent?: string;
	currentToolStartMs?: number;
	/** Slowest finished and oldest running bash invocations, for the Work Tape's highlight (omp 19.4.9+). */
	currentToolCommands?: TspTapeCommand[];
	recentTools: { tool: string; args: string; argsKey?: string; intent?: string; isError?: boolean; added?: number; removed?: number; commands?: TspTapeCommand[]; endMs: number }[];
	recentOutput: string[];
	toolCount: number;
	requests: number;
	tokens: number;
	contextTokens?: number;
	contextWindow?: number;
	cost: number;
	durationMs: number;
	resolvedModel?: string;
}

export interface SubagentProgressPayload {
	index: number;
	agent: string;
	task: string;
	parentToolCallId?: string;
	assignment?: string;
	progress: AgentProgress;
	sessionFile?: string;
}

export interface SubagentLifecyclePayload {
	id: string;
	agent: string;
	description?: string;
	status: "started" | "completed" | "failed" | "aborted";
	sessionFile?: string;
	parentToolCallId?: string;
	index: number;
}

// ═══════════════════════════════════════════════════════════════════════════
// Frames (JSON inside the AES-GCM seal)
// ═══════════════════════════════════════════════════════════════════════════

export type CollabUiSelectItem = string | { label: string; description?: string };

export type CollabUiResponseValue = string | undefined;

export type CollabUiRequestDraft =
	| {
			kind: "select";
			title: string;
			options: CollabUiSelectItem[];
			initialIndex?: number;
			selectionMarker?: "radio" | "checkbox";
			checkedIndices?: number[];
			markableCount?: number;
			helpText?: string;
			/** The select asks for a permission (a tool approval, a settings change), not an answer. */
			approval?: boolean;
	  }
	| {
			kind: "editor";
			title: string;
			prefill?: string;
	  };

export type CollabUiRequest = CollabUiRequestDraft & { reqId: number };

/** Identifies the host transcript file a cursor belongs to, so rewrites or rotations restart from byte 0 (omp 19.4.7+). */
export interface TranscriptFileIdentity {
	dev?: string;
	ino?: string;
	birthtimeNs?: string;
}

export type GuestFrame =
	| {
			t: "hello";
			proto: number;
			name: string;
			/**
			 * base64url write token proving full-link possession; absent for
			 * read-only (view) links. The host marks peers without a valid token
			 * read-only and rejects their mutating frames.
			 */
			writeToken?: string;
	  }
	/** `followUp`: wait for the running turn to finish instead of steering it (the TUI's Ctrl+Enter). */
	| { t: "prompt"; text: string; images?: ImageContent[]; followUp?: true }
	| { t: "ui-response"; reqId: number; value?: CollabUiResponseValue }
	| { t: "abort" }
	/** The `.`/`c` continue shortcut: resume the agent, interrupting a running turn first. */
	| { t: "resume" }
	/** Empty Enter: interrupt a run that has queued input and continue it with that input. */
	| { t: "deliver-queue" }
	| { t: "agent-cmd"; cmd: "chat" | "kill" | "revive"; agentId: string; text?: string }
	| { t: "fetch-transcript"; reqId: number; agentId: string; fromByte: number; atRecordStart?: true; file?: TranscriptFileIdentity };

/** EventBus channels mirrored to guests (task subagent traffic only). */
export type BusChannel = "task:subagent:progress" | "task:subagent:lifecycle";

export type HostFrame =
	| {
			t: "welcome";
			proto: number;
			header: SessionHeader;
			state: SessionState;
			agents: AgentSnapshot[];
			/**
			 * Total number of `SessionEntry` items the host will deliver in the
			 * `snapshot-chunk` frames that follow. Guests stay in the loading
			 * phase until they have accumulated all of them (or a chunk arrives
			 * with `final: true`).
			 */
			entryCount: number;
			/** True when this peer joined through a read-only (view) link. */
			readOnly?: boolean;
	  }
	/**
	 * Targeted snapshot fragment delivered after `welcome`. Hosts split the
	 * transcript into chunks bounded by byte size so a multi-MB session is not
	 * forced through one giant frame the relay may stall on. The last chunk
	 * carries `final: true`; guests finalize the replica on that frame.
	 */
	| { t: "snapshot-chunk"; entries: SessionEntry[]; final: boolean }
	| { t: "entry"; entry: SessionEntry }
	| { t: "event"; event: AgentEvent }
	| { t: "state"; state: SessionState }
	/** Mirrored EventBus traffic (task subagent lifecycle/progress channels only). */
	| { t: "bus"; channel: BusChannel; data: unknown }
	| { t: "agents"; agents: AgentSnapshot[] }
	| { t: "ui-request"; request: CollabUiRequest }
	| { t: "ui-request-end"; reqId: number }
	/** Targeted reply to fetch-transcript; `text` is decoded JSONL from `fromByte`, `newSize` the next offset base. */
	| { t: "transcript"; reqId: number; text: string; newSize: number; file?: TranscriptFileIdentity; error?: string }
	| { t: "bye"; reason: string }
	/** `resync`: the host no longer counts this guest as joined; send `hello` again. */
	| { t: "error"; message: string; resync?: true };

export type WireFrame = GuestFrame | HostFrame;

/**
 * Wire protocol version carried in `hello`; the host rejects mismatches.
 *
 * - `1` (legacy): `welcome` carried the full `entries` array inline.
 * - `2`: `welcome` carries only metadata (header/state/agents/entryCount);
 *   transcript entries follow in `snapshot-chunk` frames, so multi-MB
 *   sessions are not gated on a single welcome frame fitting under the
 *   guest's first-welcome timeout.
 * - `3`: host asks guests through `ui-request`/`ui-request-end` host frames
 *   answered by the `ui-response` guest frame. Guests that predate the
 *   grammar would silently drop `ui-request` (asks hang forever on the
 *   host), so they must be rejected at hello.
 */
export const COLLAB_PROTO = 3;

/** Parameter key used for intent tracing (e.g. prompt explanation/reasoning) */
export const INTENT_FIELD = "i";

/** Activity label before the first colon-space in a tool intent; preserves bare labels and embedded URL or file:line references. */
export function toolIntentLabel(intent: string): string {
	const separator = intent.search(/:(?=\s|$)/);
	return separator > 0 ? intent.slice(0, separator).trim() || intent : intent;
}

// ═══════════════════════════════════════════════════════════════════════════
// Envelope & link constants
// ═══════════════════════════════════════════════════════════════════════════

/** Plaintext envelope prefix: `[4B uint32 BE peerId][sealed payload]`. */
export const ENVELOPE_HEADER_LENGTH = 4;

export const ROOM_ID_BYTES = 16;

/** AES-256-GCM room key; the seal key for every collab frame. */
export const ROOM_KEY_BYTES = 32;

/**
 * Random write token appended to the room key in full links
 * (`base64url(key ∥ token)`); view links carry the bare key. Possession
 * proves prompt/abort/agent-cmd capability to the host.
 */
export const WRITE_TOKEN_BYTES = 16;

/** Bound repeated full-snapshot downloads, matching omp's guest policy from 18.18.7. */
export const MAX_AUTO_REJOINS = 3;
export const AUTO_REJOIN_WINDOW_MS = 5 * 60_000;

export function takeAutoRejoin(history: number[], now = Date.now()): boolean {
	while (history.length > 0 && now - history[0]! >= AUTO_REJOIN_WINDOW_MS) history.shift();
	if (history.length >= MAX_AUTO_REJOINS) return false;
	history.push(now);
	return true;
}

/** Default public relay; bare `<roomId>.<key>` links resolve against it. */
export const DEFAULT_RELAY_URL = "wss://my.omp.sh";

/** Default share viewer/upload base; `/share` links resolve against `<base>/<id>#<key>`. */
export const DEFAULT_SHARE_URL = "https://my.omp.sh/s";

export interface ParsedCollabLink {
	/** wss://host[:port]/r/<roomId> — no query, no fragment. */
	wsUrl: string;
	roomId: string;
	key: Uint8Array;
	/** Write token from a full link; absent for read-only (view) links. */
	writeToken?: Uint8Array;
}

// ═══════════════════════════════════════════════════════════════════════════
// Relay control messages (TEXT JSON, unencrypted, no session data)
// ═══════════════════════════════════════════════════════════════════════════

/** Relay → host control message. */
export type RelayControlToHost = { t: "peer-joined" | "peer-left"; peer: number };
/** Relay → guest control message. */
export type RelayControlToGuest = { t: "room-closed" };
export type RelayControlMessage = RelayControlToHost | RelayControlToGuest;

export * from "./stream";
export * from "../tsp";
