/**
 * What a typed slash command printed, as an ephemeral row in its chat (DESIGN §3.5 "Command results").
 *
 * Results live per chat in memory only: omp never saves them in the session file.
 */
import { useMemo, useSyncExternalStore } from "react";
import type { SessionView } from "../../state/session";
import type { CommandOutcome } from "@shared/tsp/command-result";
import { outputLocations, type MainOutput, type OutputLocation } from "@shared/tsp/main-output";
import type { TspHostSnapshot } from "@shared/tsp-host";

export type ResultTone = "info" | "warn" | "err";

/** omp's tone for one printed line: `Error…`/`Failed…` and `Warning…` (the rule `reportOutput` toasts with). */
export function outputTone(line: string): ResultTone {
	return /^(error|failed)/i.test(line) ? "err" : /^warning/i.test(line) ? "warn" : "info";
}

/** The strongest tone among the lines. */
export function linesTone(lines: readonly string[]): ResultTone {
	let tone: ResultTone = "info";
	for (const line of lines) {
		const next = outputTone(line.trim());
		if (next === "err") return "err";
		if (next === "warn") tone = "warn";
	}
	return tone;
}

// ── Shaping command output ──────────────────────────────────────────────────

// omp 18.16's execution frame uses exactly three leading rule cells, single spaces
// around its label and at least one trailing cell (tui/src/chat/execution-shared.ts).
const EXECUTION_LOADER_RULE = /^─── [⣾⣽⣻⢿⡿⣟⣯⣷] Running… \([^()\r\n]+ to cancel\) ─+$/u;
const EXECUTION_STATUS_RULE = /^─── (?:exit -?\d+|cancelled) ─+$/u;

/** omp's braille loader, either leading a line or inside its 18.16 execution rule. */
export function isLoaderLine(line: string): boolean {
	const trimmed = line.trim();
	return /^[\u2801-\u28FF]\s/u.test(trimmed) || EXECUTION_LOADER_RULE.test(trimmed);
}

/**
 * Printed lines as the result row shows them: an inline report panel loses its box frame (its title
 * stays as the first line) and its "⎋ to close" hint, the shared indent goes, and blank runs shrink
 * to one blank line. The grid inside stays aligned for a monospace well.
 */
export function presentLines(lines: readonly string[]): string[] {
	const shaped: string[] = [];
	for (const line of lines) {
		const trimmed = line.trimEnd();
		if (isLoaderLine(trimmed) || EXECUTION_STATUS_RULE.test(trimmed.trim())) continue;
		const title = /^\s*╭─+\s*(.*?)\s*─*╮$/.exec(trimmed);
		if (title) {
			if (title[1]) shaped.push(title[1]);
			continue;
		}
		if (/^\s*╰─*╯$/.test(trimmed)) continue;
		const framed = /^\s*│ ?(.*?)\s*│$/.exec(trimmed);
		const text = framed ? (framed[1] ?? "") : trimmed;
		if (/^⎋ to close$/.test(text.trim())) continue;
		shaped.push(text);
	}
	const indent = Math.min(...shaped.filter(line => line.trim()).map(line => /^ */.exec(line)![0].length));
	const out: string[] = [];
	for (const line of shaped) {
		const text = Number.isFinite(indent) ? line.slice(indent) : line;
		if (!text.trim() && (out.length === 0 || !out.at(-1)!.trim())) continue;
		out.push(text);
	}
	while (out.length > 0 && !out.at(-1)!.trim()) out.pop();
	return out;
}

/** The omp session a chat shows; results recorded under another session are not shown. */
export function roomKey(view: SessionView | null | undefined): string | null {
	return view?.host?.sessionId ?? view?.guest?.header?.id ?? null;
}

// ── The per-chat store ──────────────────────────────────────────────────────

export interface CommandResultRecord {
	id: string;
	/** The line as typed, e.g. `/fast status`. */
	command: string;
	/** What omp printed, shaped by `presentLines`. */
	lines: string[];
	tone: ResultTone;
	title?: string;
	/** Only reports whose body consists of omp markdown opt in; earlier rows stay plain text. */
	markdown?: boolean;
	locations?: OutputLocation[];
	/** Exact visible semantic fingerprint accepted into this row. */
	provenance?: { hostId: string; epoch: number; generation: number; surfaceId: string; nodeId: string; text: string }[];
	panel?: { hostId: string; epoch: number; generation: number; surfaceId: string; nodeId: string; text: string; close?: { id: string; act: "close" } };
	/** Last displayed entry when the command was sent; null when the chat showed none. */
	anchor: string | null;
	/** `roomKey` when the command was sent. */
	room: string | null;
	createdAt: number;
}

interface ChatResults {
	items: readonly CommandResultRecord[];
	listeners: Set<() => void>;
}

const EMPTY: readonly CommandResultRecord[] = [];
const chats = new WeakMap<object, ChatResults>();
let nextResultId = 0;
const feedbackListeners = new Set<() => void>();
const feedback = new Map<string, NonNullable<CommandResultRecord["provenance"]>>();
let feedbackRevision = 0;
const subscribeFeedback = (listener: () => void) => { feedbackListeners.add(listener); return () => feedbackListeners.delete(listener); };
/** Only exact output versions retained in Result rows are omitted from the omp screen. */
export function useCommandFeedbackClaims(hostId: string, epoch: number | undefined, generation: number): ReadonlyMap<string, ReadonlyMap<string, string>> {
	const revision = useSyncExternalStore(subscribeFeedback, () => feedbackRevision);
	return useMemo(() => {
		const claims = new Map<string, Map<string, string>>();
		for (const nodes of feedback.values()) for (const node of nodes) {
			if (node.hostId !== hostId || node.epoch !== epoch || node.generation !== generation) continue;
			let surface = claims.get(node.surfaceId);
			if (!surface) claims.set(node.surfaceId, surface = new Map());
			surface.set(node.nodeId, node.text);
		}
		return claims;
	}, [hostId, epoch, generation, revision]);
}

function chatResults(chat: object): ChatResults {
	let results = chats.get(chat);
	if (!results) {
		results = { items: EMPTY, listeners: new Set() };
		chats.set(chat, results);
	}
	return results;
}

function update(chat: object, items: readonly CommandResultRecord[]): void {
	const results = chatResults(chat);
	for (const item of results.items) feedback.delete(item.id);
	for (const item of items) if (item.provenance?.length) feedback.set(item.id, item.provenance);
	results.items = items;
	feedbackRevision++;
	for (const listener of feedbackListeners) listener();
	for (const listener of results.listeners) listener();
}

/** Record a result for `chat` (its SessionController). */
export function addCommandResult(chat: object, result: Omit<CommandResultRecord, "id" | "createdAt">): string {
	const id = `r${nextResultId++}`;
	update(chat, [...chatResults(chat).items, { ...result, id, createdAt: Date.now() }]);
	return id;
}
export function clearCommandResults(chat: object): void {
	if (chats.has(chat)) update(chat, EMPTY);
}
export function updateCommandResult(chat: object, id: string, patch: Partial<Pick<CommandResultRecord, "lines" | "tone" | "title" | "locations" | "provenance">>): boolean {
	const items = chatResults(chat).items;
	if (!items.some(item => item.id === id)) return false;
	update(chat, items.map(item => item.id === id ? { ...item, ...patch } : item));
	return true;
}
/** One result per semantic subtree; changed progress replaces that subtree's previous text. */
export function mainCommandFeedback(chat: object, command: string, anchor: () => string | null, room: string | null): (output: MainOutput, snapshot: TspHostSnapshot) => boolean {
	const rows = new Map<string, string>();
	return (output, snapshot) => {
		const key = JSON.stringify([output.surfaceId, output.nodeId]);
		const value = {
			lines: (output.resultText ?? output.text).split("\n"), tone: output.tone, title: output.title, locations: output.locations,
			provenance: [{ hostId: snapshot.hostId, epoch: snapshot.epoch, generation: snapshot.generation, surfaceId: output.surfaceId, nodeId: output.nodeId, text: output.fingerprint }],
		};
		const previousKey = output.previousNodeId === undefined ? key : JSON.stringify([output.surfaceId, output.previousNodeId]);
		const id = rows.get(previousKey);
		if (id) {
			rows.delete(previousKey); rows.set(key, id);
			return updateCommandResult(chat, id, value);
		}
		rows.set(key, addCommandResult(chat, { command, ...value, anchor: anchor(), room }));
		return true;
	};
}
/** Semantic feedback uses the same row shaping as classic output and preserves omp's export path. */
export function addTspCommandResult(chat: object, command: string, outcome: CommandOutcome, anchor: string | null, room: string | null): void {
	const lines = presentLines(outcome.lines);
	if (lines.length) addCommandResult(chat, { command, lines, tone: outcome.status === "error" ? "err" : linesTone(lines), anchor, room, locations: outputLocations(lines.join("\n")) });
}

export function dismissCommandResult(chat: object, id: string): void {
	update(
		chat,
		chatResults(chat).items.filter(item => item.id !== id),
	);
}

export function commandResults(chat: object): readonly CommandResultRecord[] {
	return chats.get(chat)?.items ?? EMPTY;
}

export function useCommandResults(chat: object): readonly CommandResultRecord[] {
	return useSyncExternalStore(
		listener => {
			const results = chatResults(chat);
			results.listeners.add(listener);
			return () => results.listeners.delete(listener);
		},
		() => commandResults(chat),
	);
}

export interface PlacedResults<T> {
	/** Before the first row (the chat showed nothing when they were sent). */
	top: T[];
	/** After the row of the entry with this id. */
	after: Map<string, T[]>;
	/** After the last row: their entry is no longer on the displayed branch. */
	end: T[];
}

/**
 * Where results sit among the displayed entries (`ids`, of which rows from `start` are rendered).
 * Results of another omp session are left out, and so are results anchored above the rendered window.
 */
export function placeResults<T extends Pick<CommandResultRecord, "anchor" | "room">>(
	ids: readonly string[],
	start: number,
	results: readonly T[],
	room: string | null,
): PlacedResults<T> {
	const placed: PlacedResults<T> = { top: [], after: new Map(), end: [] };
	if (results.length === 0) return placed;
	const index = new Map(ids.map((id, position) => [id, position]));
	for (const result of results) {
		if (result.room !== null && room !== null && result.room !== room) continue;
		if (result.anchor === null) {
			if (start === 0) placed.top.push(result);
			continue;
		}
		const position = index.get(result.anchor);
		if (position === undefined) placed.end.push(result);
		else if (position >= start) {
			const list = placed.after.get(result.anchor);
			if (list) list.push(result);
			else placed.after.set(result.anchor, [result]);
		}
	}
	return placed;
}
