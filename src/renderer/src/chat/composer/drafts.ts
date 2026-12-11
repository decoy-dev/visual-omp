/**
 * Per-chat composer drafts. Every chat tab keeps its unsent text (and attached files) across tab
 * switches and app restarts. Other features put text into a chat's composer through this store:
 *
 *   useComposerDrafts.getState().insert(tabId, "@src/app.ts ")   // at the caret, focuses the box
 *   useComposerDrafts.getState().setDraft(tabId, "Explain …")     // replace the whole draft
 *   useComposerDrafts.getState().focus(tabId)                     // focus that chat's composer
 */
import { create } from "zustand";
import { persist, type PersistStorage, type StorageValue } from "zustand/middleware";

/** An image waiting to go out with the next message (other files become `@path` mentions). */
export interface Attachment {
	/** Absolute path on disk. */
	path: string;
	/** Display name (file name). */
	name: string;
}

/** Shell (`!`) / Python (`$`) quick modes; null = normal message. */
export type ComposerMode = "shell" | "python";

/** Home keeps its destination with its unsent text and attachments. */
export const HOME_DRAFT = "home";

export const DRAFT_PERSIST_DEBOUNCE_MS = 300;

export interface HomeDraft {
	projectPath: string;
	text: string;
	images: Attachment[];
}

/** A mounted composer's textarea hooks, so inserts land at the caret. */
export interface ComposerEditor {
	insertAtCaret(text: string): void;
	focus(): void;
}

interface PersistedDraftState {
	drafts: Record<string, string>;
	attachments: Record<string, Attachment[]>;
	homeFolder: string | null;
	editorRestores: Record<string, Record<string, true>>;
}

interface DraftState extends PersistedDraftState {
	/** Unedited history recalls are transient; the saved draft remains unchanged. */
	previews: Record<string, string>;
	setPreview(tabId: string, text: string | null): void;
	/** Monotonic non-persisted counter bumped on every text-mutating action so menu dismissals reset cleanly. */
	draftRevisions: Record<string, number>;
	/** A pending handoff owns submission until its row resolves or the person chooses a recovery action. */
	sendBlocks: Record<string, true>;
	setSendBlocked(tabId: string, blocked: boolean): void;
	setHomeFolder(path: string): void;
	/** Returning to an empty Home draft resets its folder, including during an exit animation. */
	visitHome(): void;
	/** Keep the draft intact while navigation waits; only a started chat consumes it. */
	sendHome(defaultFolder: string, start: (draft: HomeDraft) => Promise<string | null>): Promise<string | null>;
	/** Queue-less focus requests for tabs whose composer is not mounted yet. */
	pendingFocus: Record<string, true>;
	/** Per-tab quick mode (not persisted). */
	modes: Record<string, ComposerMode | null>;
	setMode(tabId: string, mode: ComposerMode | null): void;
	/** Insert text at the caret of the tab's composer (appended when it isn't mounted) and focus it. */
	insert(tabId: string, text: string): void;
	/** Replace the tab's whole draft. */
	setDraft(tabId: string, text: string): void;
	/** Insertion receipts persist with the draft so a lost acknowledgement cannot duplicate text. */
	restoreEditor(tabId: string, id: string, text: string): void;
	/** Focus the tab's composer (on mount when it isn't visible yet). */
	focus(tabId: string): void;
	addAttachments(tabId: string, items: Attachment[]): void;
	removeAttachment(tabId: string, path: string): void;
	clearAttachments(tabId: string): void;
	/** Forget everything for a closed tab. */
	forget(tabId: string): void;
}

const editors = new Map<string, ComposerEditor>();

const composerActions = new Map<string, Set<() => void>>();
/** A correction hold ends only on this composer's send or Escape action. */
export function onComposerAction(tabId: string, listener: () => void): () => void {
	const listeners = composerActions.get(tabId) ?? new Set();
	composerActions.set(tabId, listeners);
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
		if (!listeners.size) composerActions.delete(tabId);
	};
}
export function notifyComposerAction(tabId: string): void {
	for (const listener of [...(composerActions.get(tabId) ?? [])]) listener();
}

/** Called by the mounted Composer; returns the unregister function. */
export function registerComposerEditor(tabId: string, editor: ComposerEditor): () => void {
	editors.set(tabId, editor);
	return () => {
		if (editors.get(tabId) === editor) editors.delete(tabId);
	};
}

/** Join an insert onto existing text with a single separating space. */
export function appendWithSpace(current: string, text: string): string {
	if (!current) return text;
	return /\s$/.test(current) || /^\s/.test(text) ? current + text : `${current} ${text}`;
}

/** The textarea shows a transient history recall until the person edits or sends it. */
export function composerText(state: Pick<DraftState, "drafts" | "previews">, tabId: string): string {
	return state.previews[tabId] ?? state.drafts[tabId] ?? "";
}

let nextDraftRevision = 1;

function bumpRevision(revisions: Record<string, number>, tabId: string): Record<string, number> {
	return { ...revisions, [tabId]: nextDraftRevision++ };
}

let pendingPersist: { name: string; value: StorageValue<PersistedDraftState> } | null = null;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let lastPersisted: StorageValue<PersistedDraftState> | null = null;

function persistedSnapshot(state: PersistedDraftState): StorageValue<PersistedDraftState> {
	return {
		state: {
			drafts: state.drafts,
			attachments: state.attachments,
			homeFolder: state.homeFolder,
			editorRestores: state.editorRestores,
		},
		version: 0,
	};
}

function samePersistedValue(
	a: StorageValue<PersistedDraftState> | null,
	b: StorageValue<PersistedDraftState>,
): boolean {
	if (!a) return false;
	return a.version === b.version
		&& a.state.drafts === b.state.drafts
		&& a.state.attachments === b.state.attachments
		&& a.state.homeFolder === b.state.homeFolder
		&& a.state.editorRestores === b.state.editorRestores;
}

function getLocalStorage(): Storage | null {
	try {
		return typeof localStorage === "undefined" ? null : localStorage;
	} catch {
		return null;
	}
}

/** Write any pending debounced draft state to localStorage synchronously. */
export function flushComposerDrafts(): void {
	if (persistTimer !== null) {
		clearTimeout(persistTimer);
		persistTimer = null;
	}
	if (!pendingPersist) return;
	const entry = pendingPersist;
	pendingPersist = null;
	const storage = getLocalStorage();
	if (!storage) return;
	try {
		storage.setItem(entry.name, JSON.stringify(entry.value));
		lastPersisted = entry.value;
	} catch {
		// Ignore storage quota or security errors so typing continues uninterrupted.
	}
}

function isStorageValue(value: unknown): value is StorageValue<PersistedDraftState> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const record = value as { state?: unknown };
	return record.state !== null && typeof record.state === "object" && !Array.isArray(record.state);
}

const debouncedDraftStorage: PersistStorage<PersistedDraftState> = {
	getItem(name) {
		if (pendingPersist?.name === name) return pendingPersist.value;
		const storage = getLocalStorage();
		if (!storage) return null;
		try {
			const raw = storage.getItem(name);
			if (raw === null) return null;
			const parsed: unknown = JSON.parse(raw);
			return isStorageValue(parsed) ? parsed : null;
		} catch {
			return null;
		}
	},
	setItem(name, value) {
		const baseline = pendingPersist?.name === name ? pendingPersist.value : lastPersisted;
		if (samePersistedValue(baseline, value)) return;
		pendingPersist = { name, value };
		if (persistTimer !== null) clearTimeout(persistTimer);
		persistTimer = setTimeout(flushComposerDrafts, DRAFT_PERSIST_DEBOUNCE_MS);
	},
	removeItem(name) {
		if (persistTimer !== null) {
			clearTimeout(persistTimer);
			persistTimer = null;
		}
		if (pendingPersist?.name === name) pendingPersist = null;
		lastPersisted = null;
		const storage = getLocalStorage();
		if (!storage) return;
		try {
			storage.removeItem(name);
		} catch {
			// Ignore storage errors when clearing persisted drafts.
		}
	},
};

if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "hidden") flushComposerDrafts();
	});
}
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
	window.addEventListener("beforeunload", flushComposerDrafts);
	window.addEventListener("pagehide", flushComposerDrafts);
}

export const useComposerDrafts = create<DraftState>()(
	persist(
		(set, get) => ({
			drafts: {},
			draftRevisions: {},
			attachments: {},
			sendBlocks: {},
			setSendBlocked(tabId, blocked) {
				set(state => {
					const wasBlocked = Object.hasOwn(state.sendBlocks, tabId);
					if (wasBlocked === blocked) return state;
					const { [tabId]: _old, ...sendBlocks } = state.sendBlocks;
					return { sendBlocks: blocked ? { ...sendBlocks, [tabId]: true } : sendBlocks };
				});
			},
			editorRestores: {},
			restoreEditor(tabId, id, text) {
				set(state => {
					if (state.editorRestores[tabId]?.[id]) return state;
					const draft = state.drafts[tabId] ?? "";
					const nextText = draft ? `${draft}\n${text}` : text;
					const hadPreview = Object.hasOwn(state.previews, tabId);
					const prevShown = composerText(state, tabId);
					let previews = state.previews;
					if (hadPreview) {
						const { [tabId]: _preview, ...rest } = state.previews;
						previews = rest;
					}
					return {
						drafts: { ...state.drafts, [tabId]: nextText },
						previews,
						editorRestores: { ...state.editorRestores, [tabId]: { ...state.editorRestores[tabId], [id]: true } },
						draftRevisions: nextText !== prevShown || hadPreview ? bumpRevision(state.draftRevisions, tabId) : state.draftRevisions,
					};
				});
			},
			homeFolder: null,
			setHomeFolder(homeFolder) {
				set(state => (state.homeFolder === homeFolder ? state : { homeFolder }));
			},
			visitHome() {
				const state = get();
				if (!(state.drafts[HOME_DRAFT] ?? "").trim() && !state.attachments[HOME_DRAFT]?.length && state.homeFolder !== null) {
					set({ homeFolder: null });
				}
			},
			async sendHome(defaultFolder, start) {
				const state = get();
				const started = await start({
					projectPath: state.homeFolder ?? defaultFolder,
					text: state.drafts[HOME_DRAFT] ?? "",
					images: [...(state.attachments[HOME_DRAFT] ?? [])],
				});
				if (started) {
					set(current => ({
						homeFolder: null,
						drafts: { ...current.drafts, [HOME_DRAFT]: "" },
						attachments: { ...current.attachments, [HOME_DRAFT]: [] },
						draftRevisions: bumpRevision(current.draftRevisions, HOME_DRAFT),
					}));
				}
				return started;
			},
			pendingFocus: {},
			previews: {},
			setPreview(tabId, text) {
				set(state => {
					const hadPreview = Object.hasOwn(state.previews, tabId);
					if (text === null) {
						if (!hadPreview) return state;
						const prevText = composerText(state, tabId);
						const { [tabId]: _old, ...previews } = state.previews;
						const nextText = state.drafts[tabId] ?? "";
						return nextText === prevText
							? { previews }
							: { previews, draftRevisions: bumpRevision(state.draftRevisions, tabId) };
					}
					if (hadPreview && state.previews[tabId] === text) return state;
					const prevText = composerText(state, tabId);
					const previews = { ...state.previews, [tabId]: text };
					return text === prevText
						? { previews }
						: { previews, draftRevisions: bumpRevision(state.draftRevisions, tabId) };
				});
			},
			modes: {},
			setMode(tabId, mode) {
				set(state => {
					const hadPreview = Object.hasOwn(state.previews, tabId);
					const currentMode = state.modes[tabId] ?? null;
					if (currentMode === mode && !hadPreview) return state;
					let previews = state.previews;
					let draftRevisions = state.draftRevisions;
					if (hadPreview) {
						const prevText = composerText(state, tabId);
						const { [tabId]: _preview, ...rest } = state.previews;
						previews = rest;
						if ((state.drafts[tabId] ?? "") !== prevText) {
							draftRevisions = bumpRevision(state.draftRevisions, tabId);
						}
					}
					return { modes: { ...state.modes, [tabId]: mode }, previews, draftRevisions };
				});
			},
			insert(tabId, text) {
				const editor = editors.get(tabId);
				if (editor) {
					editor.insertAtCaret(text);
					editor.focus();
					return;
				}
				set(state => {
					const hadPreview = Object.hasOwn(state.previews, tabId);
					let previews = state.previews;
					if (hadPreview) {
						const { [tabId]: _preview, ...rest } = state.previews;
						previews = rest;
					}
					return {
						drafts: { ...state.drafts, [tabId]: appendWithSpace(composerText(state, tabId), text) },
						pendingFocus: { ...state.pendingFocus, [tabId]: true },
						previews,
						draftRevisions: bumpRevision(state.draftRevisions, tabId),
					};
				});
			},
			setDraft(tabId, text) {
				set(state => {
					const hadPreview = Object.hasOwn(state.previews, tabId);
					const current = state.drafts[tabId] ?? "";
					if (current === text && !hadPreview) return state;
					const drafts = current === text ? state.drafts : { ...state.drafts, [tabId]: text };
					let previews = state.previews;
					if (hadPreview) {
						const { [tabId]: _preview, ...rest } = state.previews;
						previews = rest;
					}
					return { drafts, previews, draftRevisions: bumpRevision(state.draftRevisions, tabId) };
				});
			},
			focus(tabId) {
				const editor = editors.get(tabId);
				if (editor) editor.focus();
				else set(state => (state.pendingFocus[tabId] ? state : { pendingFocus: { ...state.pendingFocus, [tabId]: true } }));
			},
			addAttachments(tabId, items) {
				const existing = get().attachments[tabId] ?? [];
				const fresh = items.filter(item => !existing.some(have => have.path === item.path));
				if (fresh.length === 0) return;
				set(state => ({ attachments: { ...state.attachments, [tabId]: [...existing, ...fresh] } }));
			},
			removeAttachment(tabId, path) {
				set(state => {
					const existing = state.attachments[tabId] ?? [];
					const next = existing.filter(item => item.path !== path);
					if (next.length === existing.length) return state;
					return { attachments: { ...state.attachments, [tabId]: next } };
				});
			},
			clearAttachments(tabId) {
				set(state => {
					const existing = state.attachments[tabId];
					if (!existing || existing.length === 0) return state;
					return { attachments: { ...state.attachments, [tabId]: [] } };
				});
			},
			forget(tabId) {
				set(state => {
					const hasDraft = Object.hasOwn(state.drafts, tabId);
					const hasRevision = Object.hasOwn(state.draftRevisions, tabId);
					const hasAttachments = Object.hasOwn(state.attachments, tabId);
					const hasFocus = Object.hasOwn(state.pendingFocus, tabId);
					const hasMode = Object.hasOwn(state.modes, tabId);
					const hasPreview = Object.hasOwn(state.previews, tabId);
					const hasRestores = Object.hasOwn(state.editorRestores, tabId);
					const hasBlock = Object.hasOwn(state.sendBlocks, tabId);
					if (!hasDraft && !hasRevision && !hasAttachments && !hasFocus && !hasMode && !hasPreview && !hasRestores && !hasBlock) {
						return state;
					}
					const omit = <T,>(record: Record<string, T>, present: boolean): Record<string, T> => {
						if (!present) return record;
						const { [tabId]: _removed, ...rest } = record;
						return rest;
					};
					return {
						drafts: omit(state.drafts, hasDraft),
						draftRevisions: omit(state.draftRevisions, hasRevision),
						attachments: omit(state.attachments, hasAttachments),
						pendingFocus: omit(state.pendingFocus, hasFocus),
						modes: omit(state.modes, hasMode),
						previews: omit(state.previews, hasPreview),
						editorRestores: omit(state.editorRestores, hasRestores),
						sendBlocks: omit(state.sendBlocks, hasBlock),
					};
				});
			},
		}),
		{
			name: "vomp.composer.drafts",
			storage: debouncedDraftStorage,
			partialize: state => ({ drafts: state.drafts, attachments: state.attachments, homeFolder: state.homeFolder, editorRestores: state.editorRestores }),
			onRehydrateStorage: () => state => {
				if (state && !pendingPersist) lastPersisted = persistedSnapshot(state);
			},
		},
	),
);

if (!pendingPersist) lastPersisted = persistedSnapshot(useComposerDrafts.getState());

/** Consume a pending focus request for `tabId`; true when one was waiting. */
export function takePendingFocus(tabId: string): boolean {
	if (!useComposerDrafts.getState().pendingFocus[tabId]) return false;
	useComposerDrafts.setState(state => {
		const { [tabId]: _done, ...pendingFocus } = state.pendingFocus;
		return { pendingFocus };
	});
	return true;
}
