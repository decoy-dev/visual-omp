/**
 * Session branches. omp sessions are append-only trees (id/parentId); a chat shows the parentId
 * path from the root to the replayed leaf. Off-branch entries preserve that leaf in activeLeafId.
 */
import type {
	AssistantContent,
	AssistantMessage,
	BashExecutionMessage,
	BranchSummaryEntry,
	CompactionEntry,
	CustomEntry,
	CustomMessageEntry,
	DeveloperMessage,
	ImageContent,
	MessageEntry,
	ModelChangeEntry,
	PythonExecutionMessage,
	SessionEntry,
	SessionHeader,
	StopReason,
	TextContent,
	ThinkingLevelChangeEntry,
	ToolResultMessage,
	UserMessage,
	WireMessage,
	WireUsage,
} from "@oh-my-pi/pi-wire";
import type { RichText, RichTextPart, RichTextPixelSize } from "@shared/rich-text";
import { parseJsonl } from "../collab/lib/jsonl";

export interface SessionHistory {
	header: SessionHeader | null;
	/** Entries on the active branch, root → leaf. */
	entries: SessionEntry[];
	/** Title from the physical title slot (newest), falling back to the header title. */
	title: string | null;
	/** Every tree entry in file order (all branches); the base for {@link extendSessionHistory}. */
	all: readonly TreeEntry[];
}

interface TreeNode {
	id: string;
	parentId?: string | null;
	activeLeafId?: string | null;
}

/** Parent ids from a saved session file (id → parent id), for crossing entries the live stream leaves out. */
export type SavedParents = ReadonlyMap<string, string | null>;

const savedParentsCache = new WeakMap<readonly TreeEntry[], SavedParents>();
const validatedSessionEntries = new WeakMap<TreeEntry, SessionEntry>();

/** Every saved entry's parent id, cached per loaded history. */
export function savedParents(history: SessionHistory | null | undefined): SavedParents | undefined {
	if (!history) return undefined;
	let parents = savedParentsCache.get(history.all);
	if (!parents) {
		parents = new Map(history.all.map(entry => [entry.id, entry.parentId ?? null]));
		savedParentsCache.set(history.all, parents);
	}
	return parents;
}

/** omp's replay rule, sharing the caller's id index for captured-leaf validation. */
export function resolveSessionLeafId(entries: readonly TreeNode[], byId: ReadonlyMap<string, unknown>, saved?: SavedParents): string | null {
	const last = entries.at(-1);
	if (!last) return null;
	const selected = last.activeLeafId !== undefined ? last.activeLeafId : last.id;
	if (selected === null || byId.has(selected)) return selected;
	// Collab omits custom entries. A saved captured leaf can still be valid:
	// follow its known ancestry to the nearest entry carried by the mirror.
	if (saved?.has(selected)) {
		let cursor: string | null = selected;
		const seen = new Set<string>();
		while (cursor && saved.has(cursor) && !seen.has(cursor)) {
			seen.add(cursor);
			cursor = saved.get(cursor) ?? null;
			if (cursor === null || byId.has(cursor)) return cursor;
		}
	}
	// A rollback or rewrite removed the captured leaf. Skip off-branch entries
	// and restore the newest entry that selected itself.
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry && (entry.activeLeafId === undefined || entry.activeLeafId === entry.id)) return entry.id;
	}
	return null;
}

/**
 * Entries on the branch ending at `leafId` (default: omp's replayed leaf), root → leaf. An explicit leaf the stream left
 * out (a rewind to before a user message lands on omp's bookkeeping entry) is bridged like a missing parent; a leaf with
 * no known ancestry keeps all entries.
 *
 * omp's live stream replicates only some entry types, so a parent can be missing: omp's `custom`
 * bookkeeping (`tool_execution_start` between a tool call and its result, title changes) never
 * reaches the app. A missing parent is bridged to its nearest ancestor the stream does carry:
 * - through `saved` (the session file's parent ids) when the missing entry was already saved;
 * - otherwise by inference. omp appends every entry as a child of the current leaf, so the entry
 *   that arrived just before the missing entry's first child is that nearest ancestor. This holds
 *   for a linear chat and for a branch resumed at a missing entry that already had a child. It can
 *   still pick the wrong branch, for example when omp moved the leaf to a missing entry that was not
 *   saved yet and had no carried child.
 */
export function activeBranch<T extends TreeNode>(entries: readonly T[], leafId?: string | null, saved?: SavedParents): T[] {
	if (entries.length === 0) return [];
	const indexById = new Map<string, number>();
	entries.forEach((entry, index) => { indexById.set(entry.id, index); });
	const selected = leafId ?? resolveSessionLeafId(entries, indexById, saved);
	if (selected === null) return [];
	const firstChild = new Map<string, number>();
	entries.forEach((entry, index) => {
		const parent = entry.parentId;
		if (parent && !indexById.has(parent) && !firstChild.has(parent)) firstChild.set(parent, index);
	});
	const toolResultCallId = (entry: T | undefined): string | null => {
		if (!entry || typeof entry !== "object") return null;
		const record = entry as { type?: unknown; message?: { role?: unknown; toolCallId?: unknown } };
		return record.type === "message" && record.message?.role === "toolResult" && typeof record.message.toolCallId === "string"
			? record.message.toolCallId
			: null;
	};
	const isRetryBoundary = (entry: T | undefined, callId: string): boolean => {
		if (!entry || typeof entry !== "object") return false;
		const record = entry as {
			type?: unknown;
			customType?: unknown;
			message?: { role?: unknown; content?: unknown };
		};
		if (record.type === "custom_message" && (record.customType === "collab-prompt" || record.customType === "btw-inject")) return true;
		if (record.type !== "message" || !record.message) return false;
		if (record.message.role === "user") return true;
		if (record.message.role === "assistant" && Array.isArray(record.message.content)) {
			return record.message.content.some(
				block => !!block && typeof block === "object" && (block as { type?: unknown; id?: unknown }).type === "toolCall" && (block as { id?: unknown }).id === callId,
			);
		}
		return false;
	};
	/** Index of the nearest carried ancestor of the missing entry `id`, reached from `from`; -1 at the root. */
	const bridge = (id: string, from: number): number => {
		let cursor: string | null = id;
		const visited = new Set<string>();
		while (cursor && saved?.has(cursor) && !visited.has(cursor)) {
			visited.add(cursor);
			cursor = saved.get(cursor) ?? null;
			const carried = cursor ? indexById.get(cursor) : undefined;
			if (carried !== undefined) return carried;
		}
		if (!cursor) return -1;
		// A retried toolResult arrives with a missing custom `tool_execution_start` parentId.
		// Only match an earlier toolResult for the same toolCallId after the latest turn/call boundary,
		// so sequential call IDs reused across later turns (e.g. `call_0`) stay on their own turn.
		const retriedCallId = toolResultCallId(entries[from]);
		if (retriedCallId) {
			let searchStart = 0;
			for (let boundary = from - 1; boundary >= 0; boundary--) {
				if (isRetryBoundary(entries[boundary], retriedCallId)) {
					searchStart = boundary + 1;
					break;
				}
			}
			for (let earlier = searchStart; earlier < from; earlier++) {
				if (toolResultCallId(entries[earlier]) !== retriedCallId) continue;
				const prior = entries[earlier]!;
				return prior.parentId ? (indexById.get(prior.parentId) ?? bridge(prior.parentId, earlier)) : -1;
			}
		}
		return (firstChild.get(cursor) ?? from) - 1;
	};
	let index = indexById.get(selected);
	if (index === undefined) {
		// Only a leaf with a carried child or saved ancestry can be placed; otherwise nothing is known about it.
		if (!firstChild.has(selected) && !saved?.has(selected)) return [...entries];
		index = bridge(selected, entries.length);
		if (index < 0) return [];
	}
	const path: T[] = [];
	const seen = new Set<number>();
	for (let entry = entries[index]; entry && !seen.has(index); entry = entries[index]) {
		seen.add(index);
		path.push(entry);
		if (!entry.parentId) break;
		index = indexById.get(entry.parentId) ?? bridge(entry.parentId, index);
	}
	return path.reverse();
}

interface BookkeepingTreeEntry {
	readonly type: string;
	readonly id: string;
	readonly parentId: string | null;
	readonly activeLeafId?: string | null;
	readonly timestamp: string;
	readonly [key: string]: unknown;
}

type TreeEntry = (SessionEntry | BookkeepingTreeEntry) & { activeLeafId?: string | null };

const MAX_PASTE_DEPTH = 8;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function isOptionalString(value: unknown): value is string | undefined {
	return value === undefined || typeof value === "string";
}

function isOptionalNullableString(value: unknown): value is string | null | undefined {
	return value === undefined || value === null || typeof value === "string";
}

function isOptionalBoolean(value: unknown): value is boolean | undefined {
	return value === undefined || typeof value === "boolean";
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isOptionalFiniteNumber(value: unknown): value is number | undefined {
	return value === undefined || isFiniteNumber(value);
}

function parseSessionHeader(raw: Record<string, unknown>): SessionHeader | null {
	if (raw.type !== "session") return null;
	if (!isNonEmptyString(raw.id)) return null;
	if (typeof raw.cwd !== "string") return null;
	if (!isOptionalString(raw.timestamp)) return null;
	if (!isOptionalString(raw.title)) return null;
	return {
		type: "session",
		id: raw.id,
		cwd: raw.cwd,
		timestamp: raw.timestamp ?? "",
		...(raw.title !== undefined ? { title: raw.title } : {}),
	};
}

function parseTextContent(raw: Record<string, unknown>): TextContent | null {
	if (raw.type !== "text" || typeof raw.text !== "string") return null;
	return { type: "text", text: raw.text };
}

function parseImageContent(raw: Record<string, unknown>): ImageContent | null {
	if (raw.type !== "image" || typeof raw.data !== "string" || typeof raw.mimeType !== "string") return null;
	return { type: "image", data: raw.data, mimeType: raw.mimeType };
}

function parseTextOrImageBlocks(value: unknown): (TextContent | ImageContent)[] | null {
	if (!Array.isArray(value)) return null;
	const blocks: (TextContent | ImageContent)[] = [];
	for (const item of value) {
		if (!isRecord(item)) return null;
		if (item.type === "text") {
			const parsed = parseTextContent(item);
			if (!parsed) return null;
			blocks.push(parsed);
		} else if (item.type === "image") {
			const parsed = parseImageContent(item);
			if (!parsed) return null;
			blocks.push(parsed);
		} else {
			return null;
		}
	}
	return blocks;
}

function parseStringOrBlocks(value: unknown): string | (TextContent | ImageContent)[] | null {
	if (typeof value === "string") return value;
	return parseTextOrImageBlocks(value);
}

function parseAssistantContent(value: unknown): AssistantContent[] | null {
	if (!Array.isArray(value)) return null;
	const blocks: AssistantContent[] = [];
	for (const item of value) {
		if (!isRecord(item) || !isNonEmptyString(item.type)) return null;
		switch (item.type) {
			case "text": {
				const parsed = parseTextContent(item);
				if (!parsed) return null;
				blocks.push(parsed);
				break;
			}
			case "thinking": {
				if (typeof item.thinking !== "string" || !isOptionalBoolean(item.narration) || !isOptionalFiniteNumber(item.duration)) {
					return null;
				}
				blocks.push({
					type: "thinking",
					thinking: item.thinking,
					...(item.narration !== undefined ? { narration: item.narration } : {}),
					...(item.duration !== undefined ? { duration: item.duration } : {}),
				});
				break;
			}
			case "redactedThinking": {
				if (typeof item.data !== "string") return null;
				blocks.push({ type: "redactedThinking", data: item.data });
				break;
			}
			case "toolCall": {
				if (typeof item.id !== "string" || typeof item.name !== "string" || !isRecord(item.arguments) || !isOptionalString(item.intent)) {
					return null;
				}
				blocks.push({
					type: "toolCall",
					id: item.id,
					name: item.name,
					arguments: item.arguments,
					...(item.intent !== undefined ? { intent: item.intent } : {}),
				});
				break;
			}
			case "fallback": {
				if (!isRecord(item.from) || typeof item.from.model !== "string" || !isRecord(item.to) || typeof item.to.model !== "string") {
					return null;
				}
				blocks.push({
					type: "fallback",
					from: { model: item.from.model },
					to: { model: item.to.model },
				});
				break;
			}
			default:
				// Tolerate unknown well-formed upstream assistant blocks (e.g. anthropicServerTool, image) without dropping the reply.
				break;
		}
	}
	return blocks;
}

function parseUsage(value: unknown): WireUsage | null {
	if (value === undefined) {
		return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } };
	}
	if (!isRecord(value)) return null;
	if (
		!isOptionalFiniteNumber(value.input)
		|| !isOptionalFiniteNumber(value.output)
		|| !isOptionalFiniteNumber(value.cacheRead)
		|| !isOptionalFiniteNumber(value.cacheWrite)
		|| !isOptionalFiniteNumber(value.totalTokens)
	) {
		return null;
	}
	let costTotal = 0;
	if (value.cost !== undefined) {
		if (!isRecord(value.cost) || !isOptionalFiniteNumber(value.cost.total)) return null;
		costTotal = value.cost.total ?? 0;
	}
	return {
		input: value.input ?? 0,
		output: value.output ?? 0,
		cacheRead: value.cacheRead ?? 0,
		cacheWrite: value.cacheWrite ?? 0,
		totalTokens: value.totalTokens ?? 0,
		cost: { total: costTotal },
	};
}

function parseStopReason(value: unknown): StopReason | null {
	if (value === undefined) return "stop";
	if (value === "stop" || value === "length" || value === "toolUse" || value === "error" || value === "aborted") {
		return value;
	}
	return null;
}

function parseRetryRecovery(value: unknown): { ok: true; value: AssistantMessage["retryRecovery"] | undefined } | { ok: false } {
	if (value === undefined) return { ok: true, value: undefined };
	if (!isRecord(value) || value.kind !== "auto-retry") return { ok: false };
	const recovery = value.recovery;
	if (recovery !== "credential" && recovery !== "model" && recovery !== "wait" && recovery !== "plain") {
		return { ok: false };
	}
	let supersededBy: { provider: string; model: string } | undefined;
	if (value.supersededBy !== undefined) {
		if (!isRecord(value.supersededBy) || typeof value.supersededBy.provider !== "string" || typeof value.supersededBy.model !== "string") {
			return { ok: false };
		}
		supersededBy = { provider: value.supersededBy.provider, model: value.supersededBy.model };
	}
	return {
		ok: true,
		value: {
			kind: "auto-retry",
			recovery,
			...(supersededBy ? { supersededBy } : {}),
		},
	};
}

function parsePixelSize(value: unknown): RichTextPixelSize | undefined {
	if (!isRecord(value) || !isFiniteNumber(value.w) || !isFiniteNumber(value.h)) return undefined;
	return { w: value.w, h: value.h };
}

function parseRichTextContent(value: unknown, depth: number): RichText | null {
	if (depth > MAX_PASTE_DEPTH) return null;
	if (Array.isArray(value)) {
		const nested: RichText[] = [];
		for (const item of value) {
			const parsed = parseRichTextContent(item, depth + 1);
			if (parsed !== null) nested.push(parsed);
		}
		return nested;
	}
	return parseRichTextPart(value, depth);
}

function parseRichTextPart(value: unknown, depth: number): RichTextPart | null {
	if (typeof value === "string") return value;
	if (!isRecord(value) || !isNonEmptyString(value.type)) return null;
	switch (value.type) {
		case "md":
			return typeof value.data === "string" ? { type: "md", data: value.data } : null;
		case "secret":
			if (typeof value.id !== "string") return null;
			return {
				type: "secret",
				id: value.id,
				...(isFiniteNumber(value.n) ? { n: value.n } : {}),
				...(typeof value.ephemeral === "boolean" ? { ephemeral: value.ephemeral } : {}),
				...(typeof value.ref === "string" ? { ref: value.ref } : {}),
			};
		case "image": {
			if (!isFiniteNumber(value.n)) return null;
			const dims = parsePixelSize(value.dims);
			return {
				type: "image",
				n: value.n,
				...(isFiniteNumber(value.ref) ? { ref: value.ref } : {}),
				...(dims ? { dims } : {}),
				...(typeof value.blob === "string" ? { blob: value.blob } : {}),
				...(typeof value.link === "string" ? { link: value.link } : {}),
			};
		}
		case "video": {
			if (!isFiniteNumber(value.n)) return null;
			const dims = parsePixelSize(value.dims);
			return {
				type: "video",
				n: value.n,
				...(isFiniteNumber(value.ref) ? { ref: value.ref } : {}),
				...(dims ? { dims } : {}),
				...(typeof value.blob === "string" ? { blob: value.blob } : {}),
				...(typeof value.link === "string" ? { link: value.link } : {}),
			};
		}
		case "paste": {
			if (!isFiniteNumber(value.n)) return null;
			const content = depth >= MAX_PASTE_DEPTH ? "" : (parseRichTextContent(value.content, depth + 1) ?? "");
			return {
				type: "paste",
				n: value.n,
				...(isFiniteNumber(value.ref) ? { ref: value.ref } : {}),
				content,
				...(typeof value.wrapped === "boolean" ? { wrapped: value.wrapped } : {}),
			};
		}
		case "model":
			if (typeof value.selector !== "string" || typeof value.name !== "string") return null;
			return {
				type: "model",
				selector: value.selector,
				name: value.name,
				...(typeof value.agent === "string" ? { agent: value.agent } : {}),
			};
		case "skill":
			if (typeof value.name !== "string") return null;
			return {
				type: "skill",
				name: value.name,
				...(typeof value.path === "string" ? { path: value.path } : {}),
			};
		case "mention":
			if (typeof value.url !== "string" || typeof value.category !== "string" || typeof value.label !== "string") return null;
			return {
				type: "mention",
				url: value.url,
				category: value.category,
				label: value.label,
				...(typeof value.fallbackLabel === "string" ? { fallbackLabel: value.fallbackLabel } : {}),
				...(typeof value.agent === "string" ? { agent: value.agent } : {}),
			};
		default:
			return null;
	}
}

function parseRichTextArray(value: unknown): readonly RichTextPart[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const parts: RichTextPart[] = [];
	for (const item of value) {
		const parsed = parseRichTextPart(item, 0);
		if (parsed !== null) parts.push(parsed);
	}
	return parts;
}

type ParsedMessage = { kind: "wire"; message: WireMessage } | { kind: "bookkeeping" } | { kind: "invalid" };

function parseWireMessage(value: unknown): ParsedMessage {
	if (!isRecord(value) || !isNonEmptyString(value.role)) return { kind: "invalid" };
	switch (value.role) {
		case "user": {
			const content = parseStringOrBlocks(value.content);
			if (content === null || !isOptionalBoolean(value.synthetic) || !isOptionalFiniteNumber(value.timestamp)) {
				return { kind: "invalid" };
			}
			const richText = value.richText !== undefined ? parseRichTextArray(value.richText) : undefined;
			const message: UserMessage = {
				role: "user",
				content,
				...(richText !== undefined ? { richText } : {}),
				...(value.synthetic !== undefined ? { synthetic: value.synthetic } : {}),
				timestamp: value.timestamp ?? 0,
			};
			return { kind: "wire", message };
		}
		case "developer": {
			const content = parseStringOrBlocks(value.content);
			if (content === null || !isOptionalFiniteNumber(value.timestamp)) return { kind: "invalid" };
			const message: DeveloperMessage = {
				role: "developer",
				content,
				timestamp: value.timestamp ?? 0,
			};
			return { kind: "wire", message };
		}
		case "assistant": {
			const content = parseAssistantContent(value.content);
			const usage = parseUsage(value.usage);
			const stopReason = parseStopReason(value.stopReason);
			const retryRecovery = parseRetryRecovery(value.retryRecovery);
			if (
				content === null
				|| usage === null
				|| stopReason === null
				|| !retryRecovery.ok
				|| !isOptionalString(value.model)
				|| !isOptionalString(value.provider)
				|| !isOptionalString(value.errorMessage)
				|| !isOptionalBoolean(value.errorFromAgentLoop)
				|| !isOptionalFiniteNumber(value.timestamp)
			) {
				return { kind: "invalid" };
			}
			const message: AssistantMessage = {
				role: "assistant",
				content,
				model: value.model ?? "",
				...(value.provider !== undefined ? { provider: value.provider } : {}),
				usage,
				stopReason,
				...(value.errorMessage !== undefined ? { errorMessage: value.errorMessage } : {}),
				...(value.errorFromAgentLoop !== undefined ? { errorFromAgentLoop: value.errorFromAgentLoop } : {}),
				...(retryRecovery.value !== undefined ? { retryRecovery: retryRecovery.value } : {}),
				timestamp: value.timestamp ?? 0,
			};
			return { kind: "wire", message };
		}
		case "toolResult": {
			const content = parseTextOrImageBlocks(value.content);
			if (
				content === null
				|| !isOptionalString(value.toolCallId)
				|| !isOptionalString(value.toolName)
				|| !isOptionalBoolean(value.isError)
				|| !isOptionalFiniteNumber(value.timestamp)
			) {
				return { kind: "invalid" };
			}
			const message: ToolResultMessage = {
				role: "toolResult",
				toolCallId: value.toolCallId ?? "",
				toolName: value.toolName ?? "",
				content,
				...("details" in value ? { details: value.details } : {}),
				isError: value.isError ?? false,
				timestamp: value.timestamp ?? 0,
			};
			return { kind: "wire", message };
		}
		case "bashExecution": {
			if (
				typeof value.command !== "string"
				|| typeof value.output !== "string"
				|| !isOptionalBoolean(value.cancelled)
				|| !isOptionalBoolean(value.truncated)
				|| !isOptionalFiniteNumber(value.timestamp)
				|| !isOptionalFiniteNumber(value.exitCode)
				|| !isOptionalBoolean(value.excludeFromContext)
			) {
				return { kind: "invalid" };
			}
			let images: ImageContent[] | undefined;
			if (value.images !== undefined) {
				if (!Array.isArray(value.images)) return { kind: "invalid" };
				images = [];
				for (const item of value.images) {
					if (!isRecord(item)) return { kind: "invalid" };
					const parsed = parseImageContent(item);
					if (!parsed) return { kind: "invalid" };
					images.push(parsed);
				}
			}
			if (value.meta !== undefined && !isRecord(value.meta)) return { kind: "invalid" };
			const message: BashExecutionMessage = {
				role: "bashExecution",
				command: value.command,
				output: value.output,
				cancelled: value.cancelled ?? false,
				truncated: value.truncated ?? false,
				timestamp: value.timestamp ?? 0,
				...(value.exitCode !== undefined ? { exitCode: value.exitCode } : {}),
				...(images !== undefined ? { images } : {}),
				...(value.meta !== undefined ? { meta: value.meta } : {}),
				...(value.excludeFromContext !== undefined ? { excludeFromContext: value.excludeFromContext } : {}),
			};
			return { kind: "wire", message };
		}
		case "pythonExecution": {
			if (
				typeof value.code !== "string"
				|| typeof value.output !== "string"
				|| !isOptionalBoolean(value.cancelled)
				|| !isOptionalBoolean(value.truncated)
				|| !isOptionalFiniteNumber(value.timestamp)
				|| !isOptionalFiniteNumber(value.exitCode)
				|| !isOptionalBoolean(value.excludeFromContext)
			) {
				return { kind: "invalid" };
			}
			if (value.meta !== undefined && !isRecord(value.meta)) return { kind: "invalid" };
			const message: PythonExecutionMessage = {
				role: "pythonExecution",
				code: value.code,
				output: value.output,
				cancelled: value.cancelled ?? false,
				truncated: value.truncated ?? false,
				timestamp: value.timestamp ?? 0,
				...(value.exitCode !== undefined ? { exitCode: value.exitCode } : {}),
				...(value.meta !== undefined ? { meta: value.meta } : {}),
				...(value.excludeFromContext !== undefined ? { excludeFromContext: value.excludeFromContext } : {}),
			};
			return { kind: "wire", message };
		}
		default:
			// Internal omp message roles (e.g. custom, hookMessage, fileMention, branchSummary, compactionSummary) stay in `all` for ancestry.
			return { kind: "bookkeeping" };
	}
}

function parseModelFallback(value: unknown): { ok: true; value: ModelChangeEntry["fallback"] | undefined } | { ok: false } {
	if (value === undefined) return { ok: true, value: undefined };
	if (!isRecord(value) || !isOptionalString(value.from) || !isOptionalString(value.reason)) return { ok: false };
	const trigger = value.trigger;
	if (
		trigger !== undefined
		&& trigger !== "request-error"
		&& trigger !== "agent-loop"
		&& trigger !== "usage-preflight"
		&& trigger !== "missing-credential"
	) {
		return { ok: false };
	}
	return {
		ok: true,
		value: {
			...(value.from !== undefined ? { from: value.from } : {}),
			...(trigger !== undefined ? { trigger } : {}),
			...(value.reason !== undefined ? { reason: value.reason } : {}),
		},
	};
}

type ParsedTreeLine =
	| { kind: "session"; node: TreeEntry; entry: SessionEntry }
	| { kind: "bookkeeping"; node: BookkeepingTreeEntry }
	| { kind: "invalid" };

function parseTreeLine(raw: Record<string, unknown>): ParsedTreeLine {
	if (
		!isNonEmptyString(raw.type)
		|| !isNonEmptyString(raw.id)
		|| !isOptionalNullableString(raw.parentId)
		|| !isOptionalNullableString(raw.activeLeafId)
		|| !isOptionalString(raw.timestamp)
	) {
		return { kind: "invalid" };
	}
	const type = raw.type;
	const id = raw.id;
	const parentId = raw.parentId ?? null;
	const timestamp = raw.timestamp ?? "";
	const activeLeafId = raw.activeLeafId;

	const wrapSession = (entry: SessionEntry): ParsedTreeLine => {
		const node: TreeEntry = activeLeafId !== undefined ? { ...entry, activeLeafId } : entry;
		return { kind: "session", node, entry };
	};

	const toBookkeeping = (): ParsedTreeLine => ({
		kind: "bookkeeping",
		node: {
			...raw,
			type,
			id,
			parentId,
			timestamp,
			...(activeLeafId !== undefined ? { activeLeafId } : {}),
		},
	});

	switch (raw.type) {
		case "message": {
			const parsed = parseWireMessage(raw.message);
			if (parsed.kind === "invalid") return { kind: "invalid" };
			if (parsed.kind === "bookkeeping") return toBookkeeping();
			const entry: MessageEntry = { type: "message", id, parentId, timestamp, message: parsed.message };
			return wrapSession(entry);
		}
		case "custom": {
			if (!Object.hasOwn(raw, "customType") || raw.customType === undefined) return toBookkeeping();
			if (!isNonEmptyString(raw.customType)) return { kind: "invalid" };
			const entry: CustomEntry = {
				type: "custom",
				id,
				parentId,
				timestamp,
				customType: raw.customType,
				...(Object.hasOwn(raw, "data") && raw.data !== undefined ? { data: raw.data } : {}),
			};
			return wrapSession(entry);
		}
		case "custom_message": {
			const content = parseStringOrBlocks(raw.content);
			if (typeof raw.customType !== "string" || content === null || typeof raw.display !== "boolean") {
				return { kind: "invalid" };
			}
			const entry: CustomMessageEntry = {
				type: "custom_message",
				id,
				parentId,
				timestamp,
				customType: raw.customType,
				content,
				...("details" in raw ? { details: raw.details } : {}),
				display: raw.display,
			};
			return wrapSession(entry);
		}
		case "compaction": {
			if (
				typeof raw.summary !== "string"
				|| !isOptionalString(raw.shortSummary)
				|| !isOptionalString(raw.firstKeptEntryId)
				|| !isOptionalFiniteNumber(raw.tokensBefore)
				|| !isOptionalString(raw.method)
			) {
				return { kind: "invalid" };
			}
			const entry: CompactionEntry = {
				type: "compaction",
				id,
				parentId,
				timestamp,
				summary: raw.summary,
				...(raw.shortSummary !== undefined ? { shortSummary: raw.shortSummary } : {}),
				firstKeptEntryId: raw.firstKeptEntryId ?? "",
				tokensBefore: raw.tokensBefore ?? 0,
				...(raw.method !== undefined ? { method: raw.method } : {}),
			};
			return wrapSession(entry);
		}
		case "branch_summary": {
			if (typeof raw.summary !== "string" || !isOptionalString(raw.fromId)) {
				return { kind: "invalid" };
			}
			const entry: BranchSummaryEntry = {
				type: "branch_summary",
				id,
				parentId,
				timestamp,
				fromId: raw.fromId ?? "",
				summary: raw.summary,
			};
			return wrapSession(entry);
		}
		case "model_change": {
			const fallback = parseModelFallback(raw.fallback);
			if (
				typeof raw.model !== "string"
				|| !isOptionalString(raw.role)
				|| !isOptionalBoolean(raw.resolvedModelIsFallback)
				|| !fallback.ok
			) {
				return { kind: "invalid" };
			}
			const entry: ModelChangeEntry = {
				type: "model_change",
				id,
				parentId,
				timestamp,
				model: raw.model,
				...(raw.role !== undefined ? { role: raw.role } : {}),
				...(raw.resolvedModelIsFallback !== undefined ? { resolvedModelIsFallback: raw.resolvedModelIsFallback } : {}),
				...(fallback.value !== undefined ? { fallback: fallback.value } : {}),
			};
			return wrapSession(entry);
		}
		case "thinking_level_change": {
			if (!isOptionalNullableString(raw.thinkingLevel) || !isOptionalNullableString(raw.configured)) {
				return { kind: "invalid" };
			}
			const entry: ThinkingLevelChangeEntry = {
				type: "thinking_level_change",
				id,
				parentId,
				timestamp,
				...(raw.thinkingLevel !== undefined ? { thinkingLevel: raw.thinkingLevel } : {}),
				...(raw.configured !== undefined ? { configured: raw.configured } : {}),
			};
			return wrapSession(entry);
		}
		default:
			return toBookkeeping();
	}
}

const EMPTY: SessionHistory = { header: null, entries: [], title: null, all: [] };

export function parseSessionHistory(text: string): SessionHistory {
	return extendSessionHistory(EMPTY, text);
}

/**
 * `history` plus the JSONL lines in `text` (what omp appended since). Earlier entries keep their
 * object identity so rendered rows stay memoized. Returns `history` itself when nothing changed.
 */
export function extendSessionHistory(history: SessionHistory, text: string): SessionHistory {
	// A trailing newline flushes the last line out of the parser's carry.
	const { items } = parseJsonl(`${text}\n`, "");
	let header = history.header;
	let slotTitle: string | null = null;
	const added: TreeEntry[] = [];
	for (const item of items) {
		if (!isRecord(item) || !isNonEmptyString(item.type)) continue;
		if (item.type === "title") {
			if (typeof item.title === "string") slotTitle = item.title;
			continue;
		}
		if (item.type === "session") {
			const parsedHeader = parseSessionHeader(item);
			if (parsedHeader) header = parsedHeader;
			continue;
		}
		const parsedLine = parseTreeLine(item);
		if (parsedLine.kind === "session") {
			validatedSessionEntries.set(parsedLine.node, parsedLine.entry);
			added.push(parsedLine.node);
		} else if (parsedLine.kind === "bookkeeping") {
			added.push(parsedLine.node);
		}
	}
	const title = slotTitle ?? history.title ?? header?.title ?? null;
	if (added.length === 0 && header === history.header && title === history.title) return history;
	const all = added.length > 0 ? [...history.all, ...added] : history.all;
	const entries: SessionEntry[] = added.length > 0
		? activeBranch(all).flatMap(node => {
			const entry = validatedSessionEntries.get(node);
			return entry ? [entry] : [];
		})
		: history.entries;
	return { header, entries, title, all };
}
