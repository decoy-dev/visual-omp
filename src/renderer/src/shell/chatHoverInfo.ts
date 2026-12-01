/**
 * Pure metadata extraction, timestamp formatting and viewport placement for the sidebar chat hover preview.
 * Reads only in-memory session summaries, live SessionViews and composer drafts, with zero disk or IPC I/O.
 */
import type { SessionEntry, WireModel } from "@oh-my-pi/pi-wire";
import type { SessionSummary } from "@shared/ipc";
import { sessionTitleText, splitCardTitle, stripPrivateUseGlyphs } from "@shared/titleCard";
import { contentText, hostNotices, latestMessageAt } from "../chat/transcript/notices";
import { liveEntries, liveGuest, type SessionView } from "../state/session";
import type { ChatStatus } from "./hooks";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_SNIPPET_CHARS = 240;

/** Collapse newlines and repeated whitespace into one clean scannable preview string. */
export function compactPreviewText(raw: string | null | undefined, maxChars = MAX_SNIPPET_CHARS): string | null {
	if (!raw) return null;
	const collapsed = stripPrivateUseGlyphs(raw).replace(/\s+/g, " ").trim();
	if (!collapsed) return null;
	if (collapsed.length <= maxChars) return collapsed;
	return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

function normalizeForCompare(value: string): string {
	return stripPrivateUseGlyphs(value).replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * True when `preview` gives useful context beyond `title`. Suppresses duplication on untitled chats whose
 * displayed title is already the opening prompt (or a truncated prefix of it).
 */
export function isDistinctPreview(title: string, preview: string | null | undefined): boolean {
	const cleanedPreview = compactPreviewText(preview);
	if (!cleanedPreview) return false;
	const normPreview = normalizeForCompare(cleanedPreview);
	if (!normPreview) return false;
	const card = splitCardTitle(title);
	const candidates = [sessionTitleText(title), ...(card ? [card.title] : [])]
		.map(normalizeForCompare)
		.filter(Boolean);
	for (const candidate of candidates) {
		if (candidate === normPreview) return false;
		const stripped = candidate.replace(/(?:\.\.\.|…)+$/, "").trim();
		if (stripped && normPreview.startsWith(stripped) && stripped.length >= Math.min(normPreview.length, 24)) {
			if (candidate.length >= normPreview.length - 3 || candidate !== stripped) return false;
		}
		if (normPreview.length >= 16 && candidate.startsWith(normPreview)) return false;
	}
	return true;
}

function validTime(value: number | string | null | undefined): number | null {
	if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
	if (typeof value === "string" && value.trim()) {
		const parsed = Date.parse(value);
		return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
	}
	return null;
}

/** Opening user message text from an open chat's transcript when `SessionSummary.preview` is not yet populated. */
export function firstPromptText(entries: readonly SessionEntry[] | null | undefined): string | null {
	if (!entries) return null;
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const text = compactPreviewText(contentText(entry.message.content));
		if (text) return text;
	}
	return null;
}

/**
 * Latest recorded activity timestamp for a chat: the newest of file mtime, latest user prompt, live stream/transcript
 * message, or creation time. Returns null when no recorded timestamp exists (such as a brand-new unsent chat).
 */
export function chatUpdatedAt(session: SessionSummary | null, view: SessionView | null): number | null {
	const streamingAt = liveGuest(view)?.stream?.timestamp ?? null;
	const liveLatest = view ? latestMessageAt(liveEntries(view) ?? view.history?.all, streamingAt) : null;
	const candidates = [
		validTime(session?.updatedAt),
		validTime(session?.lastPromptAt),
		validTime(liveLatest),
		chatCreatedAt(session, view),
	].filter((time): time is number => time !== null);
	return candidates.length > 0 ? Math.max(...candidates) : null;
}

/** Recorded creation timestamp from the saved summary or loaded session header, else null. */
export function chatCreatedAt(session: SessionSummary | null, view: SessionView | null): number | null {
	return (
		validTime(session?.createdAt)
		?? validTime(view?.guest?.header?.timestamp)
		?? validTime(view?.history?.header?.timestamp)
	);
}

function sameLocalDay(a: Date, b: Date): boolean {
	return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function isYesterday(date: Date, now: Date): boolean {
	const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
	return sameLocalDay(date, yesterday);
}

/** Show the Created line only when it adds real separation from Updated (another day or at least an hour earlier). */
export function shouldShowCreated(createdAt: number | null, updatedAt: number | null): boolean {
	if (createdAt === null || updatedAt === null || createdAt >= updatedAt) return false;
	const created = new Date(createdAt);
	const updated = new Date(updatedAt);
	return !sameLocalDay(created, updated) || updatedAt - createdAt >= HOUR_MS;
}

export interface HoverTimeLabels {
	updatedJustNow(time: string): string;
	updatedAgo(ago: string, time: string): string;
	updatedExact(date: string): string;
	yesterday(time: string): string;
	created(date: string): string;
}

/**
 * Format the Updated line: relative + local clock time within a week ("Updated 12m ago · 9:20 AM" or
 * "Updated 14h ago · Yesterday, 7:35 PM"), and an exact local date/time older than a week.
 */
export function formatHoverUpdated(timestamp: number, now: number, labels: HoverTimeLabels, locale?: string): string {
	const date = new Date(timestamp);
	const current = new Date(now);
	const clock = date.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
	const diffMs = Math.max(0, now - timestamp);
	const seconds = Math.round(diffMs / 1000);
	const sameYear = date.getFullYear() === current.getFullYear();

	if (seconds < 60 && sameLocalDay(date, current)) {
		return labels.updatedJustNow(clock);
	}
	if (diffMs < 7 * DAY_MS) {
		const minutes = Math.max(1, Math.round(seconds / 60));
		const ago =
			minutes < 60
				? `${minutes}m`
				: Math.round(minutes / 60) < 24
					? `${Math.round(minutes / 60)}h`
					: `${Math.max(1, Math.round(diffMs / DAY_MS))}d`;
		let timePart: string;
		if (sameLocalDay(date, current)) {
			timePart = clock;
		} else if (isYesterday(date, current)) {
			timePart = labels.yesterday(clock);
		} else {
			const day = date.toLocaleDateString(locale, { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
			timePart = `${day}, ${clock}`;
		}
		return labels.updatedAgo(ago, timePart);
	}
	const exact = date.toLocaleString(locale, {
		month: "short",
		day: "numeric",
		...(sameYear ? {} : { year: "numeric" }),
		hour: "numeric",
		minute: "2-digit",
	});
	return labels.updatedExact(exact);
}

/** Format the Created line with local date and clock time, adding the year when it differs from `now`. */
export function formatHoverCreated(timestamp: number, now: number, labels: Pick<HoverTimeLabels, "created">, locale?: string): string {
	const date = new Date(timestamp);
	const sameYear = date.getFullYear() === new Date(now).getFullYear();
	const formatted = date.toLocaleString(locale, {
		month: "short",
		day: "numeric",
		...(sameYear ? {} : { year: "numeric" }),
		hour: "numeric",
		minute: "2-digit",
	});
	return labels.created(formatted);
}

/** Clean display label for a live or recorded model reference, stripping a redundant `provider/` prefix when raw. */
export function formatHoverModelName(model: Pick<WireModel, "provider" | "id" | "name"> | null): string | null {
	if (!model) return null;
	const raw = model.name.trim();
	if (!raw) return null;
	if (model.provider && raw.startsWith(`${model.provider}/`)) {
		const stripped = raw.slice(model.provider.length + 1).trim();
		return stripped || raw;
	}
	return raw;
}

export type HoverSnippet = {
	kind: "question" | "error" | "recap" | "draft" | "preview";
	text: string;
};

export interface HoverSnippetInput {
	title: string;
	status: ChatStatus;
	unseen?: "finished" | "needsInput";
	view: SessionView | null;
	session: SessionSummary | null;
	draftText?: string | null;
}

/**
 * Pick at most one high-signal snippet for the hover card: a waiting question, an error, an unread idle recap,
 * an unsent draft, or the opening prompt when it adds context beyond the title.
 */
export function resolveHoverSnippet({ title, status, unseen, view, session, draftText }: HoverSnippetInput): HoverSnippet | null {
	if (status === "needsInput") {
		const prompt = compactPreviewText(view?.guest?.uiRequest?.title || view?.host?.programStatus?.msg);
		if (prompt) return { kind: "question", text: prompt };
	}
	if (status === "error") {
		const reason = compactPreviewText(view?.error || view?.host?.programStatus?.msg);
		if (reason) return { kind: "error", text: reason };
	}
	if (unseen === "finished" && view) {
		const streamingAt = liveGuest(view)?.stream?.timestamp ?? null;
		const lastMessage = latestMessageAt(liveEntries(view) ?? view.history?.all, streamingAt);
		const recap = compactPreviewText(hostNotices(view.host?.notices, lastMessage).find(notice => notice.kind === "recap")?.text);
		if (recap) return { kind: "recap", text: recap };
	}
	const draft = compactPreviewText(draftText);
	if (draft) return { kind: "draft", text: draft };

	const rawPreview = session?.preview ?? firstPromptText(liveEntries(view) ?? view?.history?.entries);
	if (isDistinctPreview(title, rawPreview)) {
		const preview = compactPreviewText(rawPreview);
		if (preview) return { kind: "preview", text: preview };
	}
	return null;
}

export interface RectLike {
	left: number;
	right: number;
	top: number;
	bottom: number;
	width: number;
	height: number;
}

export interface HoverPosition {
	left: number;
	top: number;
	side: "right" | "left";
}

const EDGE_MARGIN = 8;
/** Reserve space above the 28px bottom status bar so the card never overlaps status items. */
const BOTTOM_CLEARANCE = 36;
const SIDE_OFFSET = 8;
const VERTICAL_ALIGN_NUDGE = 4;

/**
 * Anchor the hover card 8px past the sidebar's right edge on one consistent vertical axis, aligned to the hovered
 * row's top and clamped within the viewport above the bottom status bar.
 */
export function resolveHoverPosition(
	rowRect: RectLike,
	sidebarRect: RectLike | null,
	cardSize: { width: number; height: number },
	viewport: { width: number; height: number },
): HoverPosition {
	const anchorRight = sidebarRect ? Math.max(rowRect.right, sidebarRect.right) : rowRect.right;
	const anchorLeft = sidebarRect ? Math.min(rowRect.left, sidebarRect.left) : rowRect.left;
	let side: "right" | "left" = "right";
	let left = anchorRight + SIDE_OFFSET;
	if (left + cardSize.width > viewport.width - EDGE_MARGIN) {
		const flipped = anchorLeft - cardSize.width - SIDE_OFFSET;
		if (flipped >= EDGE_MARGIN) {
			side = "left";
			left = flipped;
		} else {
			left = Math.max(EDGE_MARGIN, viewport.width - cardSize.width - EDGE_MARGIN);
		}
	}
	const maxTop = Math.max(EDGE_MARGIN, viewport.height - BOTTOM_CLEARANCE - cardSize.height);
	const top = Math.max(EDGE_MARGIN, Math.min(rowRect.top - VERTICAL_ALIGN_NUDGE, maxTop));
	return { left: Math.round(left), top: Math.round(top), side };
}
