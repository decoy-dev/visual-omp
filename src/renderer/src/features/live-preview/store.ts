import { useCallback } from "react";
import { shallow } from "zustand/shallow";
import { useVisualSelection, useVisualSnapshot } from "../../state/visualSnapshot";
import { create } from "zustand";
import type { LiveSubject, OfficeFrameSnapshot } from "./types";

interface OfficeFrameHead { path: string; format: OfficeFrameSnapshot["format"]; revision: number }

export interface PreviewChat {
	subjects: readonly LiveSubject[];
	related: readonly string[];
	/** Null follows the newest accepted subject, checking new Office candidates first. */
	selected: string | null;
	dismissed: readonly string[];
	officeFrames: Record<string, OfficeFrameSnapshot>;
	/** Latest successful revision, including a presentation too large to retain. */
	officeHeads: Record<string, OfficeFrameHead>;
	officeChecks: Record<string, { path: string | null; format: string; revision: number; safe: boolean | null }>;
}
export const EMPTY_CHAT: PreviewChat = { subjects: [], related: [], selected: null, dismissed: [], officeFrames: {}, officeHeads: {}, officeChecks: {} };
interface PreviewState {
	chats: Record<string, PreviewChat>;
	update(tabId: string, subjects: readonly LiveSubject[], related: readonly string[]): void;
	select(tabId: string, id: string): void;
	close(tabId: string): void;
	forget(tabId: string): void;
	retainOffice(tabId: string, subjectId: string, snapshot: OfficeFrameSnapshot): void;
	readOffice(tabId: string, subjectId: string, path: string | null, format: string, revision: number): OfficeFrameSnapshot | null;
	discardOffice(tabId: string, subjectId: string, path: string | null, format: string): void;
	checkOffice(tabId: string, subject: LiveSubject, safe: boolean | null): void;
}

/** Conservative UTF-16 and container accounting; retained state contains presentation data only. */
export function officeSnapshotBytes(snapshot: OfficeFrameSnapshot): number {
	if (snapshot.format === "docx") return 256 + (snapshot.path.length + snapshot.body.length) * 2 + snapshot.styles.reduce((total, css) => total + 32 + css.length * 2, 0);
	return 256 + snapshot.path.length * 2 + snapshot.sheets.reduce((total, sheet) => total + 128 + sheet.name.length * 2, 0)
		+ snapshot.window.cells.reduce((total, row) => total + 32 + row.reduce((sum, text) => sum + 32 + text.length * 2, 0), 0);
}
function sameStrings(a: readonly string[], b: readonly string[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

function sameRequest(a: LiveSubject["request"] | undefined, b: LiveSubject["request"] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.prompt === b.prompt
		&& a.model === b.model
		&& a.size === b.size
		&& a.aspectRatio === b.aspectRatio
		&& Object.is(a.count, b.count);
}

function sameImages(a: LiveSubject["images"] | undefined, b: LiveSubject["images"] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i]?.mimeType !== b[i]?.mimeType || a[i]?.data !== b[i]?.data) return false;
	}
	return true;
}

function sameProgress(a: LiveSubject["progress"] | undefined, b: LiveSubject["progress"] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.tool === b.tool
		&& Object.is(a.done, b.done)
		&& Object.is(a.total, b.total)
		&& a.unit === b.unit
		&& Object.is(a.percent, b.percent);
}

function sameSequence(a: LiveSubject["sequence"] | undefined, b: LiveSubject["sequence"] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return Object.is(a.count, b.count)
		&& a.pattern.folder === b.pattern.folder
		&& a.pattern.prefix === b.pattern.prefix
		&& Object.is(a.pattern.digits, b.pattern.digits)
		&& a.pattern.suffix === b.pattern.suffix;
}

function sameVideoFrame(a: LiveSubject["videoFrame"], b: LiveSubject["videoFrame"]): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.path === b.path && Object.is(a.mtimeMs, b.mtimeMs);
}

function sameSubject(a: LiveSubject, b: LiveSubject): boolean {
	if (a === b) return true;
	return a.id === b.id
		&& a.kind === b.kind
		&& a.format === b.format
		&& a.toolCallId === b.toolCallId
		&& a.toolName === b.toolName
		&& a.path === b.path
		&& a.text === b.text
		&& Object.is(a.revision, b.revision)
		&& a.state === b.state
		&& a.elided === b.elided
		&& a.intent === b.intent
		&& Object.is(a.size, b.size)
		&& Object.is(a.startedAt, b.startedAt)
		&& Object.is(a.updatedAt, b.updatedAt)
		&& sameRequest(a.request, b.request)
		&& sameImages(a.images, b.images)
		&& sameProgress(a.progress, b.progress)
		&& sameSequence(a.sequence, b.sequence)
		&& sameVideoFrame(a.videoFrame, b.videoFrame);
}

function sameSubjects(a: readonly LiveSubject[], b: readonly LiveSubject[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (!sameSubject(a[i]!, b[i]!)) return false;
	return true;
}

function retainRecord<T>(record: Record<string, T>, keep: (id: string, value: T) => boolean): Record<string, T> {
	const entries = Object.entries(record);
	if (entries.length === 0) return record;
	const kept = entries.filter(([id, value]) => keep(id, value));
	return kept.length === entries.length ? record : Object.fromEntries(kept);
}

export const useLivePreview = create<PreviewState>((set, get) => ({
	chats: {},
	update(tabId, subjects, related) {
		set(state => {
			const existing = state.chats[tabId];
			if (!existing && subjects.length === 0 && related.length === 0) return state;
			const before = existing ?? EMPTY_CHAT;
			const selected = before.selected && before.subjects.find(subject => subject.id === before.selected);
			const retained = selected && !subjects.some(subject => subject.id === selected.id) ? [...subjects, selected] : subjects;
			// A quiet snapshot after a turn keeps the final frame until another output starts.
			const next = retained.length ? retained : before.subjects;
			const stableSubjects = sameSubjects(before.subjects, next) ? before.subjects : next;
			const stableRelated = sameStrings(before.related, related) ? before.related : related;
			const officeFrames = retainRecord(before.officeFrames, (id, snapshot) => stableSubjects.some(subject => subject.id === id
				&& subject.path === snapshot.path && subject.format === snapshot.format && snapshot.revision <= subject.revision));
			const officeHeads = retainRecord(before.officeHeads, (id, head) => stableSubjects.some(subject => subject.id === id
				&& subject.path === head.path && subject.format === head.format && head.revision <= subject.revision));
			const officeChecks = retainRecord(before.officeChecks, (id, check) => stableSubjects.some(subject => subject.id === id
				&& subject.path === check.path && subject.format === check.format && subject.revision === check.revision));
			if (
				existing
				&& stableSubjects === before.subjects
				&& stableRelated === before.related
				&& officeFrames === before.officeFrames
				&& officeHeads === before.officeHeads
				&& officeChecks === before.officeChecks
			) {
				return state;
			}
			return { chats: { ...state.chats, [tabId]: { ...before, subjects: stableSubjects, related: stableRelated, officeFrames, officeHeads, officeChecks } } };
		});
	},
	select(tabId, id) {
		set(state => {
			const existing = state.chats[tabId];
			const chat = existing ?? EMPTY_CHAT;
			const newest = chat.subjects[0];
			const following = newest?.id === id && (!isOfficeSubject(newest) || chat.officeChecks[id]?.safe === true);
			const nextSelected = following ? null : id;
			const nextDismissed = chat.dismissed.includes(id) ? chat.dismissed.filter(value => value !== id) : chat.dismissed;
			if (existing && nextSelected === chat.selected && nextDismissed === chat.dismissed) return state;
			return { chats: { ...state.chats, [tabId]: { ...chat, selected: nextSelected, dismissed: nextDismissed } } };
		});
	},
	close(tabId) {
		set(state => {
			const chat = state.chats[tabId] ?? EMPTY_CHAT;
			return { chats: { ...state.chats, [tabId]: { ...chat, selected: null, dismissed: chat.subjects.map(subject => subject.id), officeFrames: {}, officeHeads: {} } } };
		});
	},
	forget(tabId) {
		set(state => {
			if (!Object.hasOwn(state.chats, tabId)) return state;
			const { [tabId]: _chat, ...chats } = state.chats;
			return { chats };
		});
	},
	retainOffice(tabId, subjectId, snapshot) {
		set(state => {
			const chat = state.chats[tabId];
			const limit = 32 * 1024 * 1024;
			const subject = chat?.subjects.find(subject => subject.id === subjectId);
			const head = chat?.officeHeads[subjectId];
			const latest = head?.path === snapshot.path && head.format === snapshot.format ? head.revision : -1;
			if (!chat || !subject || chat.dismissed.includes(subjectId) || subject.path !== snapshot.path || subject.format !== snapshot.format
				|| snapshot.revision > subject.revision || snapshot.revision < latest) return state;
			const retainable = officeSnapshotBytes(snapshot) <= limit && (snapshot.format !== "xlsx"
				|| (snapshot.window.rowEnd - snapshot.window.rowStart <= 48 && snapshot.window.colEnd - snapshot.window.colStart <= 30
					&& snapshot.window.cells.length <= 48 && snapshot.window.cells.every(row => row.length <= 30 && row.every(text => text.length <= 1000))));
			// An invalid same-revision window must not replace a valid one; a newer success always supersedes older data.
			if (!retainable && snapshot.revision === latest) return state;
			const officeHeads = { ...chat.officeHeads, [subjectId]: { path: snapshot.path, format: snapshot.format, revision: snapshot.revision } };
			const frames = { ...chat.officeFrames };
			delete frames[subjectId];
			if (retainable) frames[subjectId] = snapshot;
			let size = Object.values(frames).reduce((total, frame) => total + officeSnapshotBytes(frame), 0);
			for (const id of Object.keys(frames)) {
				if (size <= limit) break;
				size -= officeSnapshotBytes(frames[id]!); delete frames[id];
			}
			return { chats: { ...state.chats, [tabId]: { ...chat, officeFrames: frames, officeHeads } } };
		});
	},
	readOffice(tabId, subjectId, path, format, revision) {
		const chat = get().chats[tabId], subject = chat?.subjects.find(subject => subject.id === subjectId), snapshot = chat?.officeFrames[subjectId], head = chat?.officeHeads[subjectId];
		return subject && snapshot && head && !chat!.dismissed.includes(subjectId) && subject.path === path && subject.format === format
			&& snapshot.path === path && snapshot.format === format && head.path === path && head.format === format && snapshot.revision === head.revision
			&& snapshot.revision <= revision && snapshot.revision <= subject.revision ? snapshot : null;
	},
	discardOffice(tabId, subjectId, path, format) {
		set(state => {
			const chat = state.chats[tabId], snapshot = chat?.officeFrames[subjectId];
			if (!chat || !snapshot || snapshot.path !== path || snapshot.format !== format) return state;
			const { [subjectId]: _removed, ...officeFrames } = chat.officeFrames;
			return { chats: { ...state.chats, [tabId]: { ...chat, officeFrames } } };
		});
	},
	checkOffice(tabId, subject, safe) {
		set(state => {
			const chat = state.chats[tabId];
			const current = chat?.subjects.find(item => item.id === subject.id);
			if (!chat || !current || current.path !== subject.path || current.format !== subject.format || current.revision !== subject.revision
				|| chat.officeChecks[subject.id]?.safe === safe) return state;
			return { chats: { ...state.chats, [tabId]: { ...chat, officeChecks: { ...chat.officeChecks,
				[subject.id]: { path: subject.path, format: subject.format, revision: subject.revision, safe } } } } };
		});
	},
}));

/** Keep tracking outputs while hidden without repainting their streaming preview. */
export function usePreviewChat(tabId: string | null): PreviewChat {
	const snapshot = useCallback(() => tabId ? useLivePreview.getState().chats[tabId] ?? EMPTY_CHAT : EMPTY_CHAT, [tabId]);
	return useVisualSnapshot(useLivePreview.subscribe, snapshot);
}

export interface PreviewStageState {
	hasVisible: boolean;
	hasFollowed: boolean;
}

const EMPTY_STAGE: PreviewStageState = { hasVisible: false, hasFollowed: false };

/** Narrow two-boolean subscription for OutputsPane layout, immune to unrelated live-preview updates. */
export function usePreviewStage(tabId: string | null): PreviewStageState {
	const select = useCallback((state: PreviewState): PreviewStageState => {
		if (!tabId) return EMPTY_STAGE;
		const chat = state.chats[tabId];
		if (!chat) return EMPTY_STAGE;
		const hasVisible = visibleSubjects(chat).length > 0;
		return { hasVisible, hasFollowed: hasVisible && followedSubject(chat) !== undefined };
	}, [tabId]);
	return useVisualSelection(useLivePreview.subscribe, useLivePreview.getState, select, shallow);
}
export function visibleSubjects(chat: PreviewChat): readonly LiveSubject[] {
	return chat.subjects.filter(subject => !chat.dismissed.includes(subject.id));
}

export const isOfficeSubject = (subject: LiveSubject): boolean => ["docx", "xlsx", "pptx"].includes(subject.format);

/** Unknown Office candidates are checked without displacing an already previewable output. */
export function followedSubject(chat: PreviewChat): LiveSubject | undefined {
	const subjects = visibleSubjects(chat);
	const selected = subjects.find(subject => subject.id === chat.selected);
	if (selected) return selected;
	const candidate = subjects.find(subject => chat.officeChecks[subject.id]?.safe !== false && chat.officeChecks[subject.id]?.safe !== null);
	if (!candidate || !isOfficeSubject(candidate) || chat.officeChecks[candidate.id]?.safe === true) return candidate ?? subjects[0];
	return subjects.find(subject => !isOfficeSubject(subject) || chat.officeChecks[subject.id]?.safe === true) ?? candidate;
}
