/**
 * Full-transcript search over all in-memory session entries (including entries outside the rendered tail window,
 * collapsed tool groups, tool arguments/output and thinking blocks). Pure, so matching and reveal resolution are
 * tested directly.
 */
import type { SessionEntry, ToolResultMessage } from "@oh-my-pi/pi-wire";
import { modelSetupVisible } from "../../collab/lib/modelFallback";
import { isReplyWrite } from "../friendly";
import { contentText, noticeVisible, parseNotice } from "./notices";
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
					const text = contentText(message.content);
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
				if (filter !== "all" || !needle || !entry.display || !noticeVisible(parseNotice(entry))) break;
				if (containsQuery(contentText(entry.content), needle)) {
					matches.push({ id: `${entry.id}:notice`, entryId: entry.id, entryIndex, kind: "notice" });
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
		if ((entry.type === "message" && entry.message.role === "user") || (entry.type === "custom_message" && entry.customType === "collab-prompt")) {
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
