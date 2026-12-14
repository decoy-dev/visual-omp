/** Palette ranking: plain-language titles first, then aliases, hints and the omp slash command. */
import type { SessionSummary } from "@shared/ipc";
import { defaultFilter } from "cmdk";

export interface SearchText {
	/** Primary label (plain-language title). */
	text: string;
	/** Aliases, hint, slash command, project name… */
	keywords: readonly string[];
}

/**
 * cmdk scores word-prefix hits ≥ ~0.15 and letters scattered through a long title or alias list
 * below ~0.03; those scattered hits are noise, not matches.
 */
const MIN_SCORE = 0.05;

/**
 * Items matching `query`, best first (stable for ties). An empty query keeps every item in order.
 * A title match always beats an alias-only match of the same quality.
 */
export function rank<T>(items: readonly T[], query: string, describe: (item: T) => SearchText, limit = Number.POSITIVE_INFINITY): T[] {
	const search = query.trim();
	if (!search) return items.slice(0, limit);
	const scored: Array<{ item: T; score: number; index: number }> = [];
	items.forEach((item, index) => {
		const { text, keywords } = describe(item);
		const title = defaultFilter(text, search);
		const alias = title >= MIN_SCORE ? 0 : defaultFilter(text, search, [...keywords]);
		const score = title >= MIN_SCORE ? 1 + title : alias >= MIN_SCORE ? alias : 0;
		if (score > 0) scored.push({ item, score, index });
	});
	scored.sort((a, b) => b.score - a.score || a.index - b.index);
	return scored.slice(0, limit).map(entry => entry.item);
}

export { rankPaletteFiles as rankFiles } from "@shared/fuzzyFiles";

/** Split an i18n comma-list ("summarize, free space") into trimmed words. */
export function keywordList(value: string): string[] {
	return value
		.split(",")
		.map(word => word.trim())
		.filter(Boolean);
}

export type PaletteChatStatus = "working" | "unseen" | "open";

export interface PaletteTabInput {
	id: string;
	projectPath: string;
	sessionFile: string | null;
	title: string | null;
}

export interface PaletteOpenTabInfo {
	tab: PaletteTabInput;
	title?: string | null;
	working?: boolean;
	unseen?: boolean;
	lastActivity?: number;
}

export interface PaletteChatItem {
	key: string;
	tabId: string | null;
	projectPath: string;
	title: string;
	preview: string;
	lastPromptAt: number;
	status: PaletteChatStatus | null;
	session: SessionSummary | null;
}

/** Merge live open tabs (including unsaved ones) ahead of saved sessions, deduplicating open files. */
export function mergePaletteChats(
	openTabs: readonly PaletteOpenTabInfo[],
	savedSessions: readonly SessionSummary[],
): PaletteChatItem[] {
	const savedByFile = new Map<string, SessionSummary>();
	for (const session of savedSessions) savedByFile.set(session.file, session);

	const openedFiles = new Set<string>();
	const liveItems: PaletteChatItem[] = [];
	for (const entry of openTabs) {
		const { tab } = entry;
		const disk = tab.sessionFile ? savedByFile.get(tab.sessionFile) ?? null : null;
		if (tab.sessionFile) openedFiles.add(tab.sessionFile);
		const title = entry.title || tab.title || disk?.title || disk?.preview || "";
		const status: PaletteChatStatus = entry.working ? "working" : entry.unseen ? "unseen" : "open";
		liveItems.push({
			key: `tab:${tab.id}`,
			tabId: tab.id,
			projectPath: tab.projectPath,
			title,
			preview: disk?.preview ?? "",
			lastPromptAt: entry.lastActivity ?? disk?.lastPromptAt ?? 0,
			status,
			session: disk,
		});
	}

	const savedItems: PaletteChatItem[] = [];
	for (const session of savedSessions) {
		if (openedFiles.has(session.file)) continue;
		savedItems.push({
			key: `file:${session.file}`,
			tabId: null,
			projectPath: session.cwd,
			title: session.title || session.preview || "",
			preview: session.preview ?? "",
			lastPromptAt: session.lastPromptAt,
			status: null,
			session,
		});
	}
	return [...liveItems, ...savedItems];
}
