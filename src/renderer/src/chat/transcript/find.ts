/**
 * Full-transcript search over all in-memory session entries (including entries outside the rendered tail window,
 * collapsed tool groups, tool arguments/output and thinking blocks). Pure, so matching and reveal resolution are
 * tested directly.
 */
import type { SessionEntry, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-wire";
import { modelSetupVisible } from "../../collab/lib/modelFallback";
import { isRecord } from "../../tool-render/util";
import { isReplyWrite } from "../friendly";
import { contentText, noticeVisible, parseLiveTranscript, parseNotice } from "./notices";
import { isExecutionMessage } from "./RunRow";
import { thoughtKey } from "./thoughtChoices";
import { replyText, stoppedVisibly, type TranscriptLayout } from "./turns";

export type FindFilter = "all" | "prompts" | "tools";
export type FindMatchKind = "prompt" | "reply" | "thinking" | "tool" | "run" | "notice" | "compaction" | "meta";

export interface TranscriptFindMatch {
	/** Stable identifier within the transcript so live updates preserve the selected match. */
	id: string;
	entryId: string;
	entryIndex: number;
	kind: FindMatchKind;
	/** Set for tool-call matches so the transcript can open and highlight that exact ToolCard. */
	toolCallId?: string;
	/** Set for thinking-block matches so the transcript can open and highlight that exact ThinkingBlock. */
	thoughtKey?: string;
}

export interface FindRevealTarget {
	/** Highlight the outer entry row (prompt, reply, run, notice, compaction, meta). */
	row: boolean;
	groupKey?: string;
	toolCallId?: string;
	thoughtKey?: string;
	/** Monotonic jump counter so repeated jumps re-reveal a manually collapsed block. */
	revealNonce?: number;
}

const MAX_ARG_CHARS = 65_536;
const MAX_RICH_TEXT_LIST_DEPTH = 32;
/** Maximum nested paste expansion depth for structured user prompt richText (omp 19.4.2+). */
export const MAX_PASTE_DEPTH = 8;

export type NormalizedRichTextPart =
	| { kind: "text"; text: string }
	| { kind: "secret"; label: string }
	| { kind: "image"; label: string; title?: string }
	| { kind: "video"; label: string; title?: string }
	| { kind: "audio"; label: string; title?: string }
	| { kind: "paste"; fallbackLabel: string; content: unknown }
	| { kind: "model"; label: string; title?: string }
	| { kind: "skill"; label: string }
	| { kind: "mention"; label: string; title?: string };

function nonEmptyString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function finiteNonNegative(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function formatRichTextDims(dims: unknown): string | undefined {
	if (!isRecord(dims)) return undefined;
	const { w, h } = dims;
	if (typeof w !== "number" || !Number.isFinite(w) || w <= 0) return undefined;
	if (typeof h !== "number" || !Number.isFinite(h) || h <= 0) return undefined;
	return `${w}x${h}`;
}

/**
 * Flatten nested `RichText` lists without expanding `paste` atoms, guarding against malformed JSONL
 * inputs, deep list nesting and cyclic array references.
 */
export function safeFlattenRichText(input: unknown): unknown[] {
	const parts: unknown[] = [];
	const seen = new WeakSet<object>();
	function append(value: unknown, listDepth: number): void {
		if (value === null || value === undefined) return;
		if (typeof value === "string") {
			if (!value) return;
			const last = parts[parts.length - 1];
			if (typeof last === "string") parts[parts.length - 1] = last + value;
			else parts.push(value);
			return;
		}
		if (Array.isArray(value)) {
			if (listDepth >= MAX_RICH_TEXT_LIST_DEPTH || seen.has(value)) return;
			seen.add(value);
			for (const item of value) append(item, listDepth + 1);
			seen.delete(value);
			return;
		}
		if (typeof value === "object") parts.push(value);
	}
	append(input, 0);
	return parts;
}

/** Normalize one `RichTextPart` into a safe display descriptor; returns null for unknown or malformed parts. */
export function normalizeRichTextPart(part: unknown): NormalizedRichTextPart | null {
	if (typeof part === "string") return part.length > 0 ? { kind: "text", text: part } : null;
	if (!isRecord(part)) return null;
	switch (part.type) {
		case "md":
			return typeof part.data === "string" && part.data.length > 0 ? { kind: "text", text: part.data } : null;
		case "secret": {
			const id = nonEmptyString(part.id);
			const n = finiteNonNegative(part.n) ?? 1;
			return { kind: "secret", label: part.ephemeral === true || !id ? `Secret #${n}` : `@s:${id}` };
		}
		case "image": {
			const n = finiteNonNegative(part.ref) ?? finiteNonNegative(part.n);
			return { kind: "image", label: n !== null ? `Image #${n}` : "Image", title: formatRichTextDims(part.dims) };
		}
		case "video": {
			const n = finiteNonNegative(part.ref) ?? finiteNonNegative(part.n);
			return { kind: "video", label: n !== null ? `Video #${n}` : "Video", title: formatRichTextDims(part.dims) };
		}
		case "audio": {
			const n = finiteNonNegative(part.ref) ?? finiteNonNegative(part.n);
			const duration = finiteNonNegative(part.duration);
			return { kind: "audio", label: n !== null ? `Audio #${n}` : "Audio", title: duration !== null ? `${Math.round(duration)}s` : undefined };
		}
		case "paste": {
			const n = finiteNonNegative(part.ref) ?? finiteNonNegative(part.n);
			return { kind: "paste", fallbackLabel: n !== null ? `Paste #${n}` : "Paste", content: part.content };
		}
		case "model": {
			const name = nonEmptyString(part.name);
			const selector = nonEmptyString(part.selector);
			const display = name ?? selector;
			if (!display) return null;
			return { kind: "model", label: `^${display}`, title: selector && selector !== display ? selector : undefined };
		}
		case "skill": {
			const name = nonEmptyString(part.name);
			return name ? { kind: "skill", label: `/skill:${name}` } : null;
		}
		case "mention": {
			const label = nonEmptyString(part.label);
			const fallbackLabel = nonEmptyString(part.fallbackLabel);
			const url = nonEmptyString(part.url);
			const display = label ?? fallbackLabel ?? url;
			if (!display) return null;
			return { kind: "mention", label: display, title: url && url !== display ? url : undefined };
		}
		default:
			return null;
	}
}

/** True when `richText` is an array carrying at least one recognized structured atom. */
export function hasRichTextAtom(richText: unknown): richText is readonly unknown[] {
	if (!Array.isArray(richText) || richText.length === 0) return false;
	for (const raw of safeFlattenRichText(richText)) {
		const part = normalizeRichTextPart(raw);
		if (part !== null && part.kind !== "text") return true;
	}
	return false;
}

function collectRichTextVisible(input: unknown, depth: number): { text: string; hasVisible: boolean } {
	let text = "";
	let hasVisible = false;
	for (const raw of safeFlattenRichText(input)) {
		const part = normalizeRichTextPart(raw);
		if (!part) continue;
		switch (part.kind) {
			case "text":
				text += part.text;
				if (part.text.trim().length > 0) hasVisible = true;
				break;
			case "paste": {
				if (depth < MAX_PASTE_DEPTH) {
					const inner = collectRichTextVisible(part.content, depth + 1);
					if (inner.hasVisible) {
						text += inner.text;
						hasVisible = true;
						break;
					}
				}
				text += part.fallbackLabel;
				hasVisible = true;
				break;
			}
			default:
				text += part.label;
				hasVisible = true;
				break;
		}
	}
	return { text, hasVisible };
}

/** Rendered prompt text shared by Find in chat and message Copy so secret/chip masking stays aligned. */
export function userPromptVisibleText(content: UserMessage["content"], richText: unknown): string {
	const plain = contentText(content);
	if (!hasRichTextAtom(richText)) return plain;
	const visible = collectRichTextVisible(richText, 0).text;
	return visible || plain;
}

/** Searchable prompt text matching the rendered bubble without falling back to raw masked content. */
export function userPromptSearchText(content: UserMessage["content"], richText: unknown): string {
	return userPromptVisibleText(content, richText);
}

/** Collect printable strings from tool arguments while skipping structured binary/blob fields. */
function collectArgText(value: unknown, parts: string[], budget: { left: number }, depth = 0): void {
	if (budget.left <= 0 || depth > 6 || value === null || value === undefined) return;
	if (typeof value === "string") {
		if (/^data:[^;,\s]+;base64,/i.test(value) || value.startsWith("blob:sha256:")) return;
		const chunk = value.length > budget.left ? value.slice(0, budget.left) : value;
		parts.push(chunk);
		budget.left -= chunk.length;
		return;
	}
	if (typeof value === "number" || typeof value === "boolean") {
		const chunk = String(value);
		parts.push(chunk);
		budget.left -= chunk.length;
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) {
			collectArgText(item, parts, budget, depth + 1);
			if (budget.left <= 0) break;
		}
		return;
	}
	if (typeof value === "object") {
		const record = value as Record<string, unknown>;
		const isBinaryObject = record.type === "image" || typeof record.mimeType === "string";
		for (const [key, nested] of Object.entries(record)) {
			if ((isBinaryObject && key === "data") || key === "base64") continue;
			collectArgText(nested, parts, budget, depth + 1);
			if (budget.left <= 0) break;
		}
	}
}

function toolSearchText(name: string, intent: string | undefined, args: unknown, result: ToolResultMessage | undefined): string {
	const parts: string[] = [name];
	if (intent) parts.push(intent);
	collectArgText(args, parts, { left: MAX_ARG_CHARS });
	if (result) {
		const output = contentText(result.content);
		if (output) parts.push(output);
	}
	return parts.join("\n");
}

function containsQuery(haystack: string, needle: string): boolean {
	return haystack.length > 0 && haystack.toLowerCase().includes(needle);
}

/**
 * Search every entry in `entries` under `filter`.
 * - `"all"` requires a non-empty query and searches prompts, replies, thinking, tools, runs, notices and summaries.
 * - `"prompts"` with an empty query returns every prompt so Find doubles as a quick turn jumper.
 * - `"tools"` with an empty query returns every tool call and shell/Python run in order.
 */
export function findTranscriptMatches(
	entries: readonly SessionEntry[],
	query: string,
	filter: FindFilter,
	verbose = false,
): TranscriptFindMatch[] {
	const needle = query.trim().toLowerCase();
	if (filter === "all" && !needle) return [];

	const resultsByCallId = new Map<string, ToolResultMessage>();
	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "toolResult") {
			resultsByCallId.set(entry.message.toolCallId, entry.message);
		}
	}

	const matches: TranscriptFindMatch[] = [];
	let seenUser = false;

	for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
		const entry = entries[entryIndex]!;
		switch (entry.type) {
			case "message": {
				const message = entry.message;
				if (message.role === "user") {
					seenUser = true;
					if (filter === "tools") break;
					const text = userPromptSearchText(message.content, message.richText);
					if (!needle || containsQuery(text, needle)) {
						matches.push({ id: `${entry.id}:prompt`, entryId: entry.id, entryIndex, kind: "prompt" });
					}
					break;
				}
				if (isExecutionMessage(message)) {
					if (filter === "prompts") break;
					const source = message.role === "bashExecution" ? message.command : message.code;
					const haystack = `${source}\n${message.output ?? ""}`;
					if (!needle || containsQuery(haystack, needle)) {
						matches.push({ id: `${entry.id}:run`, entryId: entry.id, entryIndex, kind: "run" });
					}
					break;
				}
				if (message.role !== "assistant" || filter === "prompts") break;

				let matchedReplyText = false;
				for (let blockIndex = 0; blockIndex < message.content.length; blockIndex++) {
					const block = message.content[blockIndex]!;
					const visibleText = replyText(block);
					if (visibleText !== null) {
						if (filter === "all" && needle && !matchedReplyText && containsQuery(visibleText, needle)) {
							matchedReplyText = true;
							matches.push({ id: `${entry.id}:reply`, entryId: entry.id, entryIndex, kind: "reply" });
						}
						continue;
					}
					if (block.type === "thinking" && block.narration !== true) {
						if (filter === "all" && needle && containsQuery(block.thinking, needle)) {
							matches.push({
								id: `${entry.id}:thought:${blockIndex}`,
								entryId: entry.id,
								entryIndex,
								kind: "thinking",
								thoughtKey: thoughtKey(message.timestamp, blockIndex),
							});
						}
						continue;
					}
					if (block.type === "toolCall" && !isReplyWrite(block.name, block.arguments)) {
						if (!needle) {
							if (filter === "tools") {
								matches.push({
									id: `${entry.id}:tool:${block.id}`,
									entryId: entry.id,
									entryIndex,
									kind: "tool",
									toolCallId: block.id,
								});
							}
							continue;
						}
						const haystack = toolSearchText(block.name, block.intent, block.arguments, resultsByCallId.get(block.id));
						if (containsQuery(haystack, needle)) {
							matches.push({
								id: `${entry.id}:tool:${block.id}`,
								entryId: entry.id,
								entryIndex,
								kind: "tool",
								toolCallId: block.id,
							});
						}
					}
				}
				if (filter === "all" && needle && !matchedReplyText && stoppedVisibly(message) && message.errorMessage && containsQuery(message.errorMessage, needle)) {
					matches.push({ id: `${entry.id}:error`, entryId: entry.id, entryIndex, kind: "reply" });
				}
				break;
			}
			case "custom_message": {
				if (entry.customType === "collab-prompt") {
					seenUser = true;
					if (filter === "tools") break;
					const text = contentText(entry.content);
					if (!needle || containsQuery(text, needle)) {
						matches.push({ id: `${entry.id}:prompt`, entryId: entry.id, entryIndex, kind: "prompt" });
					}
					break;
				}
				if (entry.customType === "btw-inject") {
					seenUser = true;
					if (entry.display && filter !== "tools") {
						const text = contentText(entry.content).trim();
						if (text && (!needle ? filter === "prompts" : containsQuery(text, needle))) {
							matches.push({ id: `${entry.id}:prompt`, entryId: entry.id, entryIndex, kind: "prompt" });
						}
					}
					break;
				}
				const live = parseLiveTranscript(entry);
				if (live) {
					if (live.role === "user") {
						seenUser = true;
						if (filter === "tools") break;
						if (!needle ? filter === "prompts" : containsQuery(live.text, needle)) {
							matches.push({ id: `${entry.id}:prompt`, entryId: entry.id, entryIndex, kind: "prompt" });
						}
					} else if (filter === "all" && needle && containsQuery(live.text, needle)) {
						matches.push({ id: `${entry.id}:reply`, entryId: entry.id, entryIndex, kind: "reply" });
					}
					break;
				}
				if (filter !== "all" || !needle || !entry.display || !noticeVisible(parseNotice(entry))) break;
				if (containsQuery(contentText(entry.content), needle)) {
					matches.push({ id: `${entry.id}:notice`, entryId: entry.id, entryIndex, kind: "notice" });
				}
				break;
			}
			case "custom": {
				const live = parseLiveTranscript(entry);
				if (!live) break;
				if (live.role === "user") {
					seenUser = true;
					if (filter === "tools") break;
					if (!needle ? filter === "prompts" : containsQuery(live.text, needle)) {
						matches.push({ id: `${entry.id}:prompt`, entryId: entry.id, entryIndex, kind: "prompt" });
					}
				} else if (filter === "all" && needle && containsQuery(live.text, needle)) {
					matches.push({ id: `${entry.id}:reply`, entryId: entry.id, entryIndex, kind: "reply" });
				}
				break;
			}
			case "compaction": {
				if (filter !== "all" || !needle) break;
				if (containsQuery(entry.summary, needle)) {
					matches.push({ id: `${entry.id}:compaction`, entryId: entry.id, entryIndex, kind: "compaction" });
				}
				break;
			}
			case "model_change": {
				if (filter !== "all" || !needle || !modelSetupVisible(entry, verbose, seenUser)) break;
				if (containsQuery(entry.model ?? "", needle)) {
					matches.push({ id: `${entry.id}:meta`, entryId: entry.id, entryIndex, kind: "meta" });
				}
				break;
			}
			case "thinking_level_change": {
				if (filter !== "all" || !needle || !modelSetupVisible(entry, verbose, seenUser)) break;
				if (containsQuery(entry.thinkingLevel ?? entry.configured ?? "", needle)) {
					matches.push({ id: `${entry.id}:meta`, entryId: entry.id, entryIndex, kind: "meta" });
				}
				break;
			}
		}
	}

	return matches;
}

/**
 * Index of the first entry in the turn containing `entryIndex`, so expanding the transcript window mounts the
 * whole turn (including any earlier assistant entry leading a folded ToolGroup).
 */
export function turnWindowStart(entries: readonly SessionEntry[], entryIndex: number): number {
	const clamped = Math.max(0, Math.min(entryIndex, entries.length - 1));
	for (let index = clamped; index >= 0; index--) {
		const entry = entries[index];
		if (!entry) continue;
		if ((entry.type === "message" && entry.message.role === "user") || (entry.type === "custom_message" && (entry.customType === "collab-prompt" || entry.customType === "btw-inject"))) {
			return index;
		}
	}
	return 0;
}

/**
 * If `match` lives inside a folded ToolGroup in `layout`, return that group's key and the entry id that renders
 * the ToolGroup row. Otherwise return null (the match renders inside its own entry row).
 */
export function findMatchGroup(
	layout: TranscriptLayout,
	match: TranscriptFindMatch,
): { leaderEntryId: string; groupKey: string } | null {
	if (!match.toolCallId && !match.thoughtKey) return null;
	for (const [leaderEntryId, entryLayout] of layout.entries) {
		for (const plan of entryLayout.groups.values()) {
			for (const item of plan.items) {
				if (match.toolCallId && item.block.type === "toolCall" && item.block.id === match.toolCallId) {
					return { leaderEntryId, groupKey: plan.key };
				}
				if (match.thoughtKey && item.block.type === "thinking" && thoughtKey(item.messageTime, item.index) === match.thoughtKey) {
					return { leaderEntryId, groupKey: plan.key };
				}
			}
		}
	}
	return null;
}

/** Build the per-row reveal target for `entryId`, or undefined for every non-matching row. */
export function rowFindTarget(
	entryId: string,
	match: TranscriptFindMatch | null,
	group: { leaderEntryId: string; groupKey: string } | null,
	revealNonce?: number,
): FindRevealTarget | undefined {
	if (!match) return undefined;
	if (group) {
		if (entryId !== group.leaderEntryId) return undefined;
		return {
			row: false,
			groupKey: group.groupKey,
			toolCallId: match.toolCallId,
			thoughtKey: match.thoughtKey,
			...(revealNonce !== undefined ? { revealNonce } : {}),
		};
	}
	if (entryId !== match.entryId) return undefined;
	return {
		row: !match.toolCallId && !match.thoughtKey,
		toolCallId: match.toolCallId,
		thoughtKey: match.thoughtKey,
		...(revealNonce !== undefined ? { revealNonce } : {}),
	};
}
