/**
 * Files pane (DESIGN §3.7): a lazy project tree (24px rows, 12px indent steps) and viewer tabs with
 * syntax colors, inline images, PDFs and folder listings. A tab can show any path, inside the project
 * or not. ⌘click or right-click → "Mention in chat" puts `@path` in the composer of the focused chat.
 */
import { ArrowSquareOut, ArrowsClockwise, CaretRight, CodeSimple, Copy, FileCode, FileIcon, FileImage, Folder, FolderOpen, FolderPlus, FolderSimpleDashed, PencilSimple, Plus, SidebarSimple, Trash, X } from "@phosphor-icons/react";
import { editorName } from "@shared/editors";
import { AnimatePresence, motion } from "motion/react";
import { Fragment, type KeyboardEvent, type MouseEvent, memo, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PaneFilePreview } from "@shared/contracts/panes";
import type { DirEntry } from "@shared/ipc";
import type { PaneProps } from "../../registry/slots";
import { lazyView, LoadFailed } from "../../registry/lazy";
import type { LiveSubject } from "../live-preview/types";
import { useLivePreview } from "../live-preview/store";
import {
	Button,
	cn,
	duration,
	EmptyState,
	ease,
	Expand,
	IconButton,
	SearchInput,
	Segmented,
	Spinner,
	spring,
	Textarea,
	toast,
	useMotionReduced,
} from "../../ui";
import { focusRingInset } from "../../ui/styles";
import { copyText, mentionInChat, openWithDefaultApp, revealLabel } from "../../ui/contextActions";
import { openInPreferredEditor } from "../../ui/openEditor";
import { ResizeHandle } from "../../shell/ResizeHandle";
import { composerText, useComposerDrafts } from "../../chat/composer/drafts";
import { useApp } from "../../state/app";
import type { SessionController } from "../../state/session";
import { TargetContextMenu } from "../../ui/TargetContextMenu";
import { errorText } from "../extensions/format";
import { useHomeDir } from "../projects/folders/homeDir";
import { tildePath } from "../projects/folders/paths";
import { PaneToolbar, Section, SectionCount, TabStrip, usePaneVisible } from "./common";
import { relativePath } from "@shared/outputPaths";
import { useCanonicalProjectPath } from "../projects/folders/canonical";
import { IMAGE_EXT, OPENABLE_EXT, PDF_EXT } from "./derive";
import { type FileAnnotation, formatFileAnnotationPrompt, removeFileAnnotationFromDraft, replaceFileAnnotationInDraft, useFileAnnotations } from "./fileAnnotations";
import { EMPTY_VIEW, filesView, TREE_MAX_WIDTH, TREE_MIN_WIDTH, useFiles } from "./files-store";
import { useGit } from "./git-store";
import { languageFor, SYN_CLASS, tokenizeLines } from "./highlight";
import { ExpandPreview, loadFileImage, MediaPlayer, PdfFrame, PreviewImage, ThumbnailFrame, Unavailable, useNearView, ZoomImage } from "./media";
import { useFileSource } from "./file-source";
import { useVirtualLines } from "./virtualLines";

const EMPTY_FILE_NOTES: readonly FileAnnotation[] = [];

/** Lines rendered before "Show all" in the viewer. */
const VIEW_LINE_BUDGET = 4000;
const CODE_VIRTUAL_THRESHOLD = 200;
const LONG_LINE_PREVIEW_CHARS = 4_000;
/** Folder entries a folder tab lists before "Show all". */
const FOLDER_LIMIT = 200;

const HtmlPreview = lazyView(() => import("../live-preview/formats/html").then(module => module.Frame), null, LoadFailed);
const HTML_EXT = /\.html?$/i;

/** The viewer's path label: project-relative inside the project, else `~/…` under the home folder, else absolute. */
function viewerPath(projectPath: string, path: string, home: string | null, canonicalProjectPath: string | null): string {
	const rel = relativePath(projectPath, path, canonicalProjectPath, window.vomp?.platform);
	return rel === path ? tildePath(path, home) : rel;
}

/** The modifier that mentions a file on click (`metaKey || ctrlKey`), named as each platform's keyboard labels it. */
const CLICK_MOD = window.vomp.platform === "darwin" ? "⌘" : "Ctrl";

/** The last path segment, for `/` and `\` paths alike. */
function fileName(path: string): string {
	return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1) || path;
}

interface PrefetchedInspect {
	version: number;
	promise: Promise<PaneFilePreview>;
	settled: { ok: true; value: PaneFilePreview } | { ok: false; error: unknown } | null;
	at: number;
}

const PREFETCH_MAX = 8;
const PREFETCH_TTL_MS = 2_000;
const prefetchedInspect = new Map<string, PrefetchedInspect>();

function prefetchInspect(path: string, version: number): { entry: PrefetchedInspect; done: Promise<void> } | null {
	if (typeof window === "undefined" || !window.vomp?.invoke) return null;
	const promise = window.vomp.invoke("panes:inspect", path);
	const entry: PrefetchedInspect = { version, promise, settled: null, at: Date.now() };
	prefetchedInspect.delete(path);
	prefetchedInspect.set(path, entry);
	if (prefetchedInspect.size > PREFETCH_MAX) {
		const oldest = prefetchedInspect.keys().next().value;
		if (oldest !== undefined) prefetchedInspect.delete(oldest);
	}
	const done = promise.then(
		value => { entry.settled = { ok: true, value }; },
		error => { entry.settled = { ok: false, error }; },
	);
	return { entry, done };
}

function freshPrefetch(path: string, version: number): PrefetchedInspect | null {
	const entry = prefetchedInspect.get(path);
	if (!entry) return null;
	if (entry.version !== version || Date.now() - entry.at > PREFETCH_TTL_MS) {
		prefetchedInspect.delete(path);
		return null;
	}
	return entry;
}

// ── tree ────────────────────────────────────────────────────────────────────────────────────────

interface RowProps {
	entry: DirEntry;
	depth: number;
	projectPath: string;
	tabId: string | null;
	onOpenFile(path: string): void;
}

const TreeRow = memo(function TreeRow({ entry, depth, projectPath, tabId, onOpenFile }: RowProps) {
	const { t } = useTranslation("panes");
	const viewKey = filesView(tabId, projectPath);
	const expanded = useFiles(state => (state.byView[viewKey] ?? EMPTY_VIEW).expanded.includes(entry.path));
	const active = useFiles(state => state.byView[viewKey]?.active === entry.path);
	const children = useFiles(state => state.children[entry.path]);
	const isDir = entry.kind === "dir";
	const onClick = (event: MouseEvent) => {
		if (event.metaKey || event.ctrlKey) {
			void mentionInChat(projectPath, entry.path, tabId);
			return;
		}
		if (isDir) useFiles.getState().toggle(viewKey, entry.path);
		else onOpenFile(entry.path);
	};
	const Icon = isDir ? (expanded ? FolderOpen : Folder) : IMAGE_EXT.test(entry.name) ? FileImage : languageFor(entry.name) ? FileCode : FileIcon;
	return (
		<li role="none">
			<button
				type="button"
				role="treeitem"
				aria-expanded={isDir ? expanded : undefined}
				aria-selected={active}
				aria-level={depth + 1}
				data-path={entry.path}
				data-kind={entry.kind}
				data-context-path={entry.path}
				data-context-kind={entry.kind}
				tabIndex={-1}
				onClick={onClick}
				title={t("files.rowHint", { name: entry.name, key: CLICK_MOD })}
				style={{ paddingLeft: 6 + depth * 12 }}
				className={cn(
					"flex h-6 w-full items-center gap-1 pr-2 text-left text-sm",
					active ? "bg-selected text-fg" : "text-fg-muted hover:bg-hover hover:text-fg",
					focusRingInset,
				)}
			>
				<span aria-hidden className="inline-flex size-3.5 shrink-0 items-center justify-center text-fg-faint">
					{isDir && (
						<CaretRight className={cn("size-3.5 transition-transform duration-(--dur) ease-(--ease-out-quart)", expanded && "rotate-90")} />
					)}
				</span>
				<Icon aria-hidden className={cn("size-3.5 shrink-0", isDir ? "text-accent" : "text-fg-faint")} />
				<span className="truncate">{entry.name}</span>
			</button>
			{isDir && (
				<Expand open={expanded}>
					<ul role="group">
						{children === undefined ? (
							<li role="none" className="h-6 text-xs leading-6 text-fg-faint" style={{ paddingLeft: 30 + depth * 12 }}>
								{t("files.loading")}
							</li>
						) : children === "error" ? (
							<li role="none" className="h-6 text-xs leading-6 text-err" style={{ paddingLeft: 30 + depth * 12 }}>
								{t("files.cantOpen")}
							</li>
						) : children.length === 0 ? (
							<li role="none" className="h-6 text-xs leading-6 text-fg-faint" style={{ paddingLeft: 30 + depth * 12 }}>
								{t("files.emptyFolder")}
							</li>
						) : (
							children.map(child => <TreeRow key={child.path} entry={child} depth={depth + 1} projectPath={projectPath} tabId={tabId} onOpenFile={onOpenFile} />)
						)}
					</ul>
				</Expand>
			)}
		</li>
	);
});

/** Arrow-key navigation over the visible treeitems (WAI-ARIA tree pattern, roving focus). */
function onTreeKeyDown(event: KeyboardEvent<HTMLUListElement>, viewKey: string): void {
	const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="treeitem"]')];
	const current = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>('[role="treeitem"]') : null;
	const index = current ? items.indexOf(current) : -1;
	const focus = (item: HTMLElement | undefined) => {
		if (!item) return;
		event.preventDefault();
		for (const other of items) other.tabIndex = -1;
		item.tabIndex = 0;
		item.focus();
	};
	const path = current?.dataset.path;
	const isDir = current?.dataset.kind === "dir";
	const open = current?.getAttribute("aria-expanded") === "true";
	switch (event.key) {
		case "ArrowDown":
			focus(items[index + 1]);
			break;
		case "ArrowUp":
			focus(items[Math.max(0, index - 1)]);
			break;
		case "Home":
			focus(items[0]);
			break;
		case "End":
			focus(items[items.length - 1]);
			break;
		case "ArrowRight":
			if (path && isDir && !open) {
				event.preventDefault();
				useFiles.getState().toggle(viewKey, path, true);
			} else if (isDir) focus(items[index + 1]);
			break;
		case "ArrowLeft":
			if (path && isDir && open) {
				event.preventDefault();
				useFiles.getState().toggle(viewKey, path, false);
			} else {
				const parent = current?.parentElement?.parentElement?.closest("li")?.querySelector<HTMLElement>('[role="treeitem"]');
				focus(parent ?? undefined);
			}
			break;
	}
}

// ── viewer ──────────────────────────────────────────────────────────────────────────────────────

function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const CodeView = memo(function CodeView({ path, displayPath, tabId, text, scrollContainerRef }: { path: string; displayPath: string; tabId: string | null; text: string; scrollContainerRef: RefObject<HTMLDivElement | null> }) {
	const { t } = useTranslation("panes");
	const [showAll, setShowAll] = useState(false);
	const [trackedPath, setTrackedPath] = useState(path);
	const [annotatingLine, setAnnotatingLine] = useState<number | null>(null);
	const [noteDraft, setNoteDraft] = useState("");
	const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
	const [editingNoteText, setEditingNoteText] = useState("");
	if (trackedPath !== path) {
		setTrackedPath(path);
		setAnnotatingLine(null);
		setNoteDraft("");
		setEditingNoteId(null);
		setEditingNoteText("");
	}
	const fileNotes = useFileAnnotations(state => state.byPath[path] ?? EMPTY_FILE_NOTES);
	const contentRef = useRef<HTMLPreElement>(null);
	const lines = useMemo(
		() => (text.includes("\r") ? text.replace(/\r\n/g, "\n").split("\n") : text.includes("\n") ? text.split("\n") : [text]),
		[text],
	);
	const { shownLines, hasTruncatedLongLine } = useMemo(() => {
		const base = showAll ? lines : lines.slice(0, VIEW_LINE_BUDGET);
		if (showAll || !base.some(line => line.length > LONG_LINE_PREVIEW_CHARS)) {
			return { shownLines: base, hasTruncatedLongLine: false };
		}
		return {
			shownLines: base.map(line => (line.length > LONG_LINE_PREVIEW_CHARS ? `${line.slice(0, LONG_LINE_PREVIEW_CHARS)}\u2026` : line)),
			hasTruncatedLongLine: true,
		};
	}, [lines, showAll]);
	const tokens = useMemo(
		() => tokenizeLines(shownLines, languageFor(path)),
		[shownLines, path],
	);
	const virtual = useVirtualLines(scrollContainerRef, contentRef, tokens.length, {
		threshold: CODE_VIRTUAL_THRESHOLD,
		disabled: annotatingLine !== null || editingNoteId !== null,
	});
	const visibleTokens = virtual.virtualized ? tokens.slice(virtual.start, virtual.end) : tokens;
	const gutter = String(lines.length).length;

	const submitNote = (lineNumber: number) => {
		const trimmed = noteDraft.trim();
		if (!trimmed) return;
		const formatted = formatFileAnnotationPrompt(displayPath, lineNumber, trimmed);
		useFileAnnotations.getState().add(path, lineNumber, trimmed);
		const targetTab = tabId ?? useApp.getState().activeTabId;
		if (targetTab) {
			useComposerDrafts.getState().insert(targetTab, formatted);
		}
		setAnnotatingLine(null);
		setNoteDraft("");
	};

	const saveEditedNote = (note: FileAnnotation) => {
		const trimmed = editingNoteText.trim();
		if (!trimmed) return;
		const prevFormatted = formatFileAnnotationPrompt(displayPath, note.line, note.text);
		const nextFormatted = formatFileAnnotationPrompt(displayPath, note.line, trimmed);
		useFileAnnotations.getState().update(path, note.id, trimmed);
		const targetTab = tabId ?? useApp.getState().activeTabId;
		if (targetTab) {
			const draft = composerText(useComposerDrafts.getState(), targetTab);
			const nextDraft = replaceFileAnnotationInDraft(draft, prevFormatted, nextFormatted);
			if (nextDraft !== draft) useComposerDrafts.getState().setDraft(targetTab, nextDraft);
		}
		setEditingNoteId(null);
		setEditingNoteText("");
	};

	const deleteNote = (note: FileAnnotation) => {
		const formatted = formatFileAnnotationPrompt(displayPath, note.line, note.text);
		useFileAnnotations.getState().remove(path, note.id);
		const targetTab = tabId ?? useApp.getState().activeTabId;
		if (targetTab) {
			const draft = composerText(useComposerDrafts.getState(), targetTab);
			const nextDraft = removeFileAnnotationFromDraft(draft, formatted);
			if (nextDraft !== draft) useComposerDrafts.getState().setDraft(targetTab, nextDraft);
		}
		if (editingNoteId === note.id) {
			setEditingNoteId(null);
			setEditingNoteText("");
		}
	};

	return (
		<div className="selectable min-h-full bg-inset py-2 font-mono text-code leading-5">
			<pre ref={contentRef} className="m-0">
				<code>
					{virtual.topPx > 0 && <div aria-hidden style={{ height: virtual.topPx }} />}
					{visibleTokens.map((line, offset) => {
						const index = virtual.start + offset;
						const lineNumber = index + 1;
						const only = line[0];
						const lineNotes = fileNotes.filter(note => note.line === lineNumber);
						const editingHere = annotatingLine === lineNumber;
						return (
							<div key={index} data-vline={index} className="flex flex-col">
								<div className="flex items-start">
									<button
										type="button"
										aria-label={t("files.annotateLine", { line: lineNumber })}
										title={t("files.annotateLine", { line: lineNumber })}
										onClick={() => {
											setEditingNoteId(null);
											setAnnotatingLine(current => current === lineNumber ? null : lineNumber);
											setNoteDraft("");
										}}
										className="ml-1 inline-flex size-5 shrink-0 items-center justify-center rounded-sm font-ui text-fg-faint opacity-45 transition-opacity hover:bg-hover hover:text-fg hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring"
									>
										<Plus className="size-3" aria-hidden />
									</button>
									<span aria-hidden className="shrink-0 select-none pr-3 pl-1 text-right text-fg-faint tabular-nums" style={{ width: `${gutter + 2}ch` }}>
										{lineNumber}
									</span>
									<span className={cn("min-w-0 flex-1 whitespace-pre-wrap break-all pr-3", SYN_CLASS.text)}>
										{line.length === 1 && only && only.role === "text"
											? only.text
											: line.map((token, i) => (
												// biome-ignore lint/suspicious/noArrayIndexKey: static tokens
												<span key={i} className={SYN_CLASS[token.role]}>
													{token.text}
												</span>
											))}
										{"\n"}
									</span>
								</div>
								{lineNotes.map(note => (
									<div key={note.id} className="mx-3 my-1 rounded-sm border border-border bg-panel p-2 font-ui text-sm leading-normal">
										{editingNoteId === note.id ? (
											<div className="space-y-2">
												<Textarea
													rows={2}
													autoFocus
													value={editingNoteText}
													aria-label={t("files.noteLabel", { file: displayPath, line: note.line })}
													placeholder={t("files.notePlaceholder")}
													onChange={event => setEditingNoteText(event.target.value)}
													onKeyDown={event => {
														if (event.key === "Escape") {
															event.preventDefault();
															event.stopPropagation();
															setEditingNoteId(null);
															setEditingNoteText("");
														} else if (event.key === "Enter" && !event.shiftKey) {
															event.preventDefault();
															saveEditedNote(note);
														}
													}}
												/>
												<div className="flex items-center justify-between gap-2">
													<span className="text-xs text-fg-muted">{t("files.noteHint")}</span>
													<div className="flex items-center gap-1.5">
														<Button size="sm" variant="ghost" onClick={() => { setEditingNoteId(null); setEditingNoteText(""); }}>
															{t("files.cancelNote")}
														</Button>
														<Button size="sm" variant="primary" disabled={!editingNoteText.trim()} onClick={() => saveEditedNote(note)}>
															{t("files.saveNote")}
														</Button>
													</div>
												</div>
											</div>
										) : (
											<div className="flex items-start justify-between gap-2">
												<p className="min-w-0 flex-1 whitespace-pre-wrap text-fg">{note.text}</p>
												<div className="flex shrink-0 items-center gap-1">
													<IconButton
														size="sm"
														label={t("files.editNote")}
														icon={<PencilSimple />}
														onClick={() => {
															setAnnotatingLine(null);
															setEditingNoteId(note.id);
															setEditingNoteText(note.text);
														}}
													/>
													<IconButton
														size="sm"
														label={t("files.deleteNote")}
														icon={<Trash />}
														onClick={() => deleteNote(note)}
													/>
												</div>
											</div>
										)}
									</div>
								))}
								{editingHere && (
									<div className="mx-3 my-1 space-y-2 rounded-sm border border-border bg-panel p-2 font-ui text-sm leading-normal">
										<Textarea
											rows={2}
											autoFocus
											value={noteDraft}
											aria-label={t("files.noteLabel", { file: displayPath, line: lineNumber })}
											placeholder={t("files.notePlaceholder")}
											onChange={event => setNoteDraft(event.target.value)}
											onKeyDown={event => {
												if (event.key === "Escape") {
													event.preventDefault();
													event.stopPropagation();
													setAnnotatingLine(null);
													setNoteDraft("");
												} else if (event.key === "Enter" && !event.shiftKey) {
													event.preventDefault();
													submitNote(lineNumber);
												}
											}}
										/>
										<div className="flex items-center justify-between gap-2">
											<span className="text-xs text-fg-muted">{t("files.noteHint")}</span>
											<div className="flex items-center gap-1.5">
												<Button size="sm" variant="ghost" onClick={() => { setAnnotatingLine(null); setNoteDraft(""); }}>
													{t("files.cancelNote")}
												</Button>
												<Button size="sm" variant="primary" disabled={!noteDraft.trim()} onClick={() => submitNote(lineNumber)}>
													{t("files.addNote")}
												</Button>
											</div>
										</div>
									</div>
								)}
							</div>
						);
					})}
					{virtual.bottomPx > 0 && <div aria-hidden style={{ height: virtual.bottomPx }} />}
				</code>
			</pre>
			{!showAll && (lines.length > VIEW_LINE_BUDGET || hasTruncatedLongLine) && (
				<div className="flex justify-center py-2 font-ui">
					<Button size="sm" variant="secondary" onClick={() => setShowAll(true)}>
						{lines.length > VIEW_LINE_BUDGET ? t("files.showAll", { count: lines.length }) : t("files.showFullFile")}
					</Button>
				</div>
			)}
		</div>
	);
});

/** Folder tab mounts so far; part of each thumbnail's cache key. */
let folderViews = 0;

/** A folder tab: images and PDFs as a thumbnail grid, then the other entries as rows; each opens as another tab. */
function FolderView({ dir, viewKey, revision, onOpenFile }: { dir: string; viewKey: string; revision: number; onOpenFile(path: string): void }) {
	const { t } = useTranslation("panes");
	const entries = useFiles(state => state.children[dir]);
	const [showAll, setShowAll] = useState(false);
	// Each view of the folder reads its thumbnails again (and so does each reload), so they show the current files.
	const [view] = useState(() => ++folderViews);
	if (!Array.isArray(entries)) return null;
	if (entries.length === 0) return <EmptyState icon={<FolderOpen />} title={t("files.emptyFolder")} />;
	const shown = showAll ? entries : entries.slice(0, FOLDER_LIMIT);
	const isPreview = (entry: DirEntry) => entry.kind === "file" && (IMAGE_EXT.test(entry.name) || PDF_EXT.test(entry.name));
	const previews = shown.filter(isPreview);
	const others = shown.filter(entry => !isPreview(entry));
	const open = (entry: DirEntry) => {
		if (entry.kind === "dir") useFiles.getState().open(viewKey, entry.path);
		else onOpenFile(entry.path);
	};
	return (
		<div className="min-h-full bg-panel">
			{previews.length > 0 && (
				<Section title={t("files.folderMedia")} count={<SectionCount count={previews.length} />}>
					<ul className="-mx-1 grid grid-cols-[repeat(auto-fill,minmax(7.5rem,1fr))] gap-1">
						{previews.map(entry => (
							<FolderTile key={entry.path} entry={entry} sourceKey={`files:${view}:${revision}|${entry.path}`} onOpen={() => open(entry)} />
						))}
					</ul>
				</Section>
			)}
			{others.length > 0 && (
				<Section title={t("files.folderItems")} count={<SectionCount count={others.length} />}>
					<ul className="-mx-2 space-y-px">
						{others.map(entry => {
							const Icon = entry.kind === "dir" ? Folder : languageFor(entry.name) ? FileCode : FileIcon;
							return (
								<li key={entry.path}>
									<button
										type="button"
										data-context-path={entry.path}
										data-context-kind={entry.kind}
										onClick={() => open(entry)}
										title={entry.name}
										className={cn("flex h-7.5 w-full items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-hover", focusRingInset)}
									>
										<Icon aria-hidden className={cn("size-4 shrink-0", entry.kind === "dir" ? "text-accent" : "text-fg-faint")} />
										<span className="min-w-0 truncate text-fg">{entry.name}</span>
									</button>
								</li>
							);
						})}
					</ul>
				</Section>
			)}
			{shown.length < entries.length && (
				<div className="flex justify-center py-3">
					<Button size="sm" variant="secondary" onClick={() => setShowAll(true)}>
						{t("files.showAllItems", { count: entries.length })}
					</Button>
				</div>
			)}
		</div>
	);
}

function FolderTile({ entry, sourceKey, onOpen }: { entry: DirEntry; sourceKey: string; onOpen(): void }) {
	const { t } = useTranslation("panes");
	const [ref, near] = useNearView<HTMLButtonElement>();
	const pdf = PDF_EXT.test(entry.name);
	return (
		<li>
			<button
				ref={ref}
				type="button"
				data-context-path={entry.path}
				data-context-no-image={pdf ? "" : undefined}
				onClick={onOpen}
				aria-label={t("files.openEntry", { name: entry.name })}
				title={entry.name}
				className={cn("flex w-full flex-col gap-1.5 rounded-md p-1 text-left hover:bg-hover", focusRingInset)}
			>
				<ThumbnailFrame pdf={pdf}>
					<PreviewImage sourceKey={sourceKey} load={() => loadFileImage(entry.path)} pdf={pdf} enabled={near} alt="" className="size-full object-contain" />
				</ThumbnailFrame>
				<span className="truncate px-0.5 text-xs text-fg-muted">{entry.name}</span>
			</button>
		</li>
	);
}

/** What a viewer tab shows: a file's content, or a folder whose listing is in the store. */
type Shown = PaneFilePreview | { kind: "folder" };

function Viewer({
	path,
	projectPath,
	canonicalProjectPath,
	tabId,
	viewKey,
	home,
	version,
	onOpenFile,
}: {
	path: string;
	projectPath: string;
	canonicalProjectPath: string | null;
	tabId: string | null;
	viewKey: string;
	home: string | null;
	version: number;
	onOpenFile(path: string): void;
}) {
	const { t } = useTranslation("panes");
	const scrollContainerRef = useRef<HTMLDivElement>(null);
	// The viewer is keyed by its view, not its file, so what loaded is kept with the path it belongs to: while another
	// path loads, the previous file's text is never shown, copied or acted on under the new path.
	const [loaded, setLoaded] = useState<{ path: string; version: number; reload: number; content: Shown | null; error: string | null } | null>(() => {
		const hit = freshPrefetch(path, version);
		return hit?.settled?.ok ? { path, version, reload: 0, content: hit.settled.value, error: null } : null;
	});
	const [reload, setReload] = useState(0);
	const samePath = loaded !== null && loaded.path === path;
	const prefetchedHit = samePath ? null : freshPrefetch(path, version);
	const content = samePath ? loaded.content : prefetchedHit?.settled?.ok ? prefetchedHit.settled.value : null;
	const error = samePath ? loaded.error : null;
	/** The image source that failed to render (an SVG that isn't well-formed, say); a reload with new bytes tries again. */
	const [broken, setBroken] = useState<string | null>(null);
	const listing = useFiles(state => state.children[path]);
	const source = useFiles(state => state.byView[viewKey]?.sourceTabs.includes(path) ?? false);
	const liveHtmlSubject = useLivePreview(state => state.chats[viewKey]?.subjects.find(subject => subject.path === path && subject.format === "html"));
	const htmlSubject = useMemo<LiveSubject>(() => ({
		id: `file:${path}`, kind: "file", format: "html", path, revision: version + reload + 1, state: "saved",
		text: null, toolCallId: null, toolName: null, elided: false, intent: null, request: null, images: null,
		progress: null, sequence: null, size: null, startedAt: 0, updatedAt: 0,
	}), [path, version, reload]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `version`/`reload` are refetch triggers
	useLayoutEffect(() => {
		const prefetched = freshPrefetch(path, version);
		if (loaded !== null && loaded.path === path && loaded.version === version && loaded.reload === reload) {
			if (prefetched && prefetchedInspect.get(path) === prefetched) prefetchedInspect.delete(path);
			return;
		}
		if (prefetched?.settled?.ok) {
			if (prefetchedInspect.get(path) === prefetched) prefetchedInspect.delete(path);
			setLoaded({ path, version, reload, content: prefetched.settled.value, error: null });
			return;
		}
		let cancelled = false;
		const req = prefetched ? prefetched.promise : window.vomp.invoke("panes:inspect", path);
		req
			.then(next => {
				if (prefetched && prefetchedInspect.get(path) === prefetched) prefetchedInspect.delete(path);
				if (cancelled) return;
				setLoaded({ path, version, reload, content: next, error: null });
			})
			.catch(async (reason: unknown) => {
				if (prefetched && prefetchedInspect.get(path) === prefetched) prefetchedInspect.delete(path);
				// Not a readable file: list it as a folder, through the tree's loader so the same entries are skipped.
				await useFiles.getState().load(path);
				if (cancelled) return;
				if (Array.isArray(useFiles.getState().children[path])) {
					setLoaded({ path, version, reload, content: { kind: "folder" }, error: null });
				} else setLoaded({ path, version, reload, content: null, error: errorText(reason) });
			});
		return () => {
			cancelled = true;
		};
	}, [path, version, reload]);

	const name = fileName(path);
	const folder = content?.kind === "folder";
	const file = content !== null && content.kind !== "folder";
	const pdf = file && !error && content.kind === "media" && content.media === "pdf";
	const image = file && !error && content.kind === "media" && content.media === "image";
	const playable = file && !error && content.kind === "media" && (content.media === "video" || content.media === "audio") ? content.media : null;
	const imageSource = useFileSource(image ? path : null, version + reload);
	const imageUrl = imageSource.src;
	const html = file && !error && HTML_EXT.test(path);
	// A file too large to show whole is not copied, since the copy would silently miss its end.
	const wholeText = file && !error && content.kind === "text" && !content.truncated ? content.text : null;
	const preferredEditor = useApp(state => state.prefs?.preferredEditor ?? null);
	const showEditorButton = file && !error && content.kind === "text" && preferredEditor !== null;
	// Inside the project the tree's menu has Show in folder; outside it, the viewer offers it.
	const outside = relativePath(projectPath, path, canonicalProjectPath, window.vomp?.platform) === path;
	const reveal = () => void window.vomp.invoke("app:showItem", path);
	return (
		<div className="@container/viewer flex min-h-0 flex-1 flex-col" data-context-path={path} data-context-kind={folder ? "folder" : "file"} data-context-surface="" tabIndex={0}>
			<PaneToolbar>
				<span className="min-w-0 flex-1 truncate font-mono text-xs text-fg-muted" title={path}>
					{viewerPath(projectPath, path, home, canonicalProjectPath)}
				</span>
				{/* Size and item count give way first when the viewer column is narrow. */}
				{content && content.kind !== "folder" && <span className="hidden shrink-0 text-xs text-fg-faint @min-[16rem]/viewer:inline">{formatSize(content.size)}</span>}
				{folder && Array.isArray(listing) && (
					<span className="hidden shrink-0 text-xs text-fg-faint tabular-nums @min-[16rem]/viewer:inline">{t("files.itemCount", { count: listing.length })}</span>
				)}
				{pdf && <ExpandPreview name={name} path={path} image={false} render={() => <PdfFrame path={path} revision={version + reload} name={name} />} />}
				{image && imageUrl && (
					<ExpandPreview
						name={name}
						path={path}
						image
						render={zoom =>
							broken === imageUrl ? (
								<Unavailable message={t("outputs.unavailable")} explain />
							) : (
								<ZoomImage src={imageUrl} alt={name} control={zoom} onError={() => setBroken(imageUrl)} />
							)
						}
					/>
				)}
				{wholeText !== null && <IconButton size="sm" label={t("files.copyText")} icon={<Copy />} onClick={() => void copyText(wholeText, t("files.textCopied"))} />}
				{showEditorButton && (
					<IconButton size="sm" label={t("context.openInEditor", { editor: editorName(preferredEditor) })} icon={<CodeSimple />} onClick={() => openInPreferredEditor(path, undefined, t)} />
				)}
				{file && !showEditorButton && (OPENABLE_EXT.test(path) || playable) && (
					<IconButton size="sm" label={t("outputs.openDefault")} icon={<ArrowSquareOut />} onClick={() => openWithDefaultApp(path, t)} />
				)}
				{file && outside && <IconButton size="sm" label={revealLabel(t)} icon={<FolderSimpleDashed />} onClick={reveal} />}
				{folder && (
					<IconButton
						size="sm"
						label={t(window.vomp.platform === "darwin" ? "files.revealFolderMac" : "files.revealFolder")}
						icon={<FolderSimpleDashed />}
						onClick={reveal}
					/>
				)}
				<IconButton
					size="sm"
					label={t(folder ? "files.reloadFolder" : "files.reload")}
					icon={<ArrowsClockwise />}
					onClick={() => {
						prefetchedInspect.delete(path);
						setReload(reload + 1);
					}}
				/>
			</PaneToolbar>
			{html && <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-2 py-1.5">
				<Segmented size="sm" aria-label={t("files.htmlView")} value={source ? "source" : "preview"} onValueChange={value => useFiles.getState().setSource(viewKey, path, value === "source")}
					options={[{ value: "preview", label: t("files.htmlPreview") }, { value: "source", label: t("files.htmlSource") }]} />
				<Button size="sm" variant="ghost" icon={<ArrowSquareOut />} onClick={() => openWithDefaultApp(path, t, "browser")}>{t("live.openBrowser")}</Button>
			</div>}
			{html && !source ? (
				<HtmlPreview key={`${liveHtmlSubject?.id ?? htmlSubject.id}:${reload}`} subject={liveHtmlSubject ?? htmlSubject} projectPath={projectPath} related={[]} fileViewer />
			) : pdf ? (
				<div className="flex min-h-0 flex-1 flex-col bg-inset">
					{/* Both triggers only grow, so their sum changes whenever either does. */}
					<PdfFrame path={path} revision={version + reload} name={name} />
				</div>
			) : playable ? (
				<MediaPlayer key={path} path={path} revision={reload} name={name} kind={playable} />
			) : image ? (
				<div className="flex min-h-0 flex-1 items-center justify-center bg-inset">
					{imageSource.error || (imageUrl && broken === imageUrl) ? (
						<Unavailable message={t("outputs.unavailable")} explain />
					) : imageUrl ? (
						<ZoomImage src={imageUrl} alt={name} className="rounded-md border border-border" onError={() => setBroken(imageUrl)} />
					) : <Spinner />}
				</div>
			) : (
				<div ref={scrollContainerRef} className="min-h-0 flex-1 overflow-auto">
					{error ? (
						<EmptyState icon={<FileIcon />} title={t("files.cantOpenTitle")} body={error} />
					) : !content ? (
						<div className="flex items-center justify-center gap-2 py-10 text-sm text-fg-muted" role="status">
							<Spinner /> {t("files.loading")}
						</div>
					) : content.kind === "folder" ? (
						<FolderView dir={path} viewKey={viewKey} revision={version + reload} onOpenFile={onOpenFile} />
					) : content.kind === "text" ? (
						<>
							{content.truncated && <div role="status" className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-sm text-fg-muted">
								<p className="flex-1">{t("files.tooLarge", { size: formatSize(content.size) })}</p>
								<Button size="sm" variant="secondary" onClick={() => openWithDefaultApp(path, t)}>{t("outputs.openDefault")}</Button>
							</div>}
							<CodeView
								path={path}
								displayPath={viewerPath(projectPath, path, home, canonicalProjectPath)}
								tabId={tabId}
								text={content.text}
								scrollContainerRef={scrollContainerRef}
							/>
						</>
					) : (
						<EmptyState
							icon={<FileIcon />}
							title={t("files.binaryTitle")}
							body={t("files.binary")}
							actions={
								<Button size="sm" variant="secondary" onClick={() => openWithDefaultApp(path, t)}>
									{t("outputs.openDefault")}
								</Button>
							}
						/>
					)}
				</div>
			)}
		</div>
	);
}

// ── pane ────────────────────────────────────────────────────────────────────────────────────────

export const FilesPane = memo(function FilesPane({ session, projectPath }: PaneProps) {
	const { t } = useTranslation("panes");
	const tabId = session?.tabId ?? null;
	if (!projectPath) return <EmptyState icon={<Folder />} title={t("files.noProjectTitle")} body={t("files.noProject")} />;
	return (
		<TargetContextMenu projectPath={projectPath} tabId={tabId}>
			<FilesView projectPath={projectPath} tabId={tabId} session={session ?? undefined} />
		</TargetContextMenu>
	);
});

const MAX_FILTER_RESULTS = 200;
const projectFilesCache = new Map<string, { version: number; files: readonly string[] }>();

interface FilteredFileItem {
	rel: string;
	dir: string;
	name: string;
	fullPath: string;
}

function sameDirList(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((item, idx) => item === b[idx]);
}

function normalizeWorkspaceRoots(
	primary: string,
	hostDirs: readonly string[],
	nativeDirs: readonly string[],
	added: readonly string[],
	removed: readonly string[],
): string[] {
	const removedSet = new Set(removed);
	const out = [primary];
	const seen = new Set([primary]);
	for (const candidate of [...(hostDirs.length > 0 ? hostDirs : nativeDirs), ...added]) {
		const trimmed = candidate.trim();
		if (!trimmed || seen.has(trimmed) || removedSet.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out;
}

async function sendWorkspaceDirCommand(session: SessionController, command: "/add-dir" | "/remove-dir", dirPath: string): Promise<void> {
	const arg = /\s/.test(dirPath) ? JSON.stringify(dirPath) : dirPath;
	const view = session.getSnapshot();
	if (view.mode !== "live" || view.guest?.phase !== "live") {
		await session.whenLive();
	}
	await session.command(`${command} ${arg}`);
}

function joinProjectFile(projectPath: string, relative: string): string {
	const sep = projectPath.includes("\\") ? "\\" : "/";
	const base = projectPath.replace(/[\\/]+$/, "");
	return `${base}${sep}${relative.replace(/^[\\/]+/, "").replace(/[\\/]+/g, sep)}`;
}

function collectLoadedFiles(dir: string, children: Record<string, DirEntry[] | "error">, root: string): string[] {
	const found: string[] = [];
	const base = root.replace(/[\\/]+$/, "");
	const visit = (current: string) => {
		const list = children[current];
		if (!Array.isArray(list)) return;
		for (const entry of list) {
			if (entry.kind === "dir") visit(entry.path);
			else {
				const rel = entry.path.startsWith(base) ? entry.path.slice(base.length).replace(/^[\\/]+/, "") : entry.name;
				found.push(rel.replace(/\\/g, "/"));
			}
		}
	};
	visit(dir);
	return found;
}

const FilteredFileList = memo(function FilteredFileList({
	items,
	viewKey,
	projectPath,
	tabId,
	focusedPath,
	onFocusPath,
	onOpenFile,
}: {
	items: readonly FilteredFileItem[];
	viewKey: string;
	projectPath: string;
	tabId: string | null;
	focusedPath: string | null;
	onFocusPath(path: string): void;
	onOpenFile(path: string): void;
}) {
	const activePath = useFiles(s => s.byView[viewKey]?.active ?? null);
	const rovingFilteredPath =
		items.length > 0
			? focusedPath && items.some(item => item.fullPath === focusedPath)
				? focusedPath
				: activePath && items.some(item => item.fullPath === activePath)
					? activePath
					: (items[0]?.fullPath ?? null)
			: null;
	return (
		<>
			{items.map(item => {
				const Icon = languageFor(item.name) ? FileCode : FileIcon;
				const active = activePath === item.fullPath;
				return (
					<li key={item.fullPath} role="none">
						<button
							type="button"
							role="treeitem"
							tabIndex={item.fullPath === rovingFilteredPath ? 0 : -1}
							aria-selected={active}
							data-path={item.fullPath}
							data-context-path={item.fullPath}
							data-context-kind="file"
							title={item.rel}
							onFocus={() => onFocusPath(item.fullPath)}
							onClick={event => {
								if (event.metaKey || event.ctrlKey) {
									void mentionInChat(projectPath, item.fullPath, tabId);
									return;
								}
								onOpenFile(item.fullPath);
							}}
							className={cn(
								"flex h-7 w-full items-center gap-1.5 px-2 text-left text-sm transition-colors duration-(--dur-fast)",
								active ? "bg-selected text-fg" : "text-fg hover:bg-hover",
								focusRingInset,
							)}
						>
							<Icon aria-hidden className="size-3.5 shrink-0 text-fg-faint" />
							<span className="min-w-0 truncate">{item.name}</span>
							{item.dir && <span className="min-w-0 truncate text-xs text-fg-faint">{item.dir}</span>}
						</button>
					</li>
				);
			})}
		</>
	);
});

const FilesTreePanel = memo(function FilesTreePanel({
	projectPath,
	workspaceRoots,
	tabId,
	viewKey,
	gitVersion,
	visible,
	refreshGeneration,
	canEditRoots,
	onAddFolder,
	onRemoveFolder,
	onOpenFile,
}: {
	projectPath: string;
	workspaceRoots: readonly string[];
	tabId: string | null;
	viewKey: string;
	gitVersion: number;
	visible: boolean;
	refreshGeneration: number;
	canEditRoots: boolean;
	onAddFolder(): void;
	onRemoveFolder(root: string): void;
	onOpenFile(path: string): void;
}) {
	const { t } = useTranslation("panes");
	const allChildren = useFiles(s => s.children);
	const roots = allChildren[projectPath];
	const expanded = useFiles(s => (s.byView[viewKey] ?? EMPTY_VIEW).expanded);
	const treeRef = useRef<HTMLUListElement>(null);
	const [trackedProject, setTrackedProject] = useState(projectPath);
	const [filter, setFilter] = useState("");
	const [focusedFilteredPath, setFocusedFilteredPath] = useState<string | null>(null);
	const [fileIndex, setFileIndex] = useState<{ projectPath: string; key: string; files: ReadonlyArray<{ root: string; rel: string }> } | null>(null);
	const [indexReload, setIndexReload] = useState(0);
	if (trackedProject !== projectPath) {
		setTrackedProject(projectPath);
		setFilter("");
		setFocusedFilteredPath(null);
		setFileIndex(null);
	}

	const filterQuery = filter.trim().toLowerCase();
	const hasFilter = filterQuery.length > 0;
	const rootsKey = workspaceRoots.join("\0");
	const indexKey = `${rootsKey}:${gitVersion}:${refreshGeneration}:${indexReload}`;

	useEffect(() => {
		if (!visible || !hasFilter) return;
		const cachedAll = workspaceRoots.every(root => projectFilesCache.get(root)?.version === gitVersion);
		if (cachedAll) {
			const files = workspaceRoots.flatMap(root => (projectFilesCache.get(root)?.files ?? []).map(rel => ({ root, rel })));
			setFileIndex(current =>
				current && current.projectPath === projectPath && current.key === indexKey
					? current
					: { projectPath, key: indexKey, files },
			);
			return;
		}
		let active = true;
		void Promise.all(
			workspaceRoots.map(async root => {
				const list = await window.vomp.invoke("fs:files", root).catch(() => null);
				if (Array.isArray(list)) {
					projectFilesCache.set(root, { version: gitVersion, files: list });
					return list.map(rel => ({ root, rel }));
				}
				return (projectFilesCache.get(root)?.files ?? []).map(rel => ({ root, rel }));
			}),
		)
			.then(chunks => {
				if (!active) return;
				setFileIndex({ projectPath, key: indexKey, files: chunks.flat() });
			})
			.catch(() => undefined);
		return () => {
			active = false;
		};
	}, [visible, hasFilter, projectPath, workspaceRoots, gitVersion, indexKey]);

	const filteredFiles = useMemo(() => {
		if (!filterQuery) return null;
		const multi = workspaceRoots.length > 1;
		const indexed =
			fileIndex && fileIndex.projectPath === projectPath
				? fileIndex.files.filter(item => workspaceRoots.includes(item.root))
				: workspaceRoots.every(root => projectFilesCache.get(root)?.version === gitVersion)
					? workspaceRoots.flatMap(root => (projectFilesCache.get(root)?.files ?? []).map(rel => ({ root, rel })))
					: null;
		const source =
			indexed ??
			workspaceRoots.flatMap(root => (allChildren[root] ? collectLoadedFiles(root, allChildren, root).map(rel => ({ root, rel })) : []));
		const normalizedQuery = filterQuery.replaceAll("\\", "/");
		const matches: FilteredFileItem[] = [];
		for (const item of source) {
			const normalizedRel = item.rel.replaceAll("\\", "/");
			const rootLabel = fileName(item.root);
			const searchTarget = multi ? `${rootLabel}/${normalizedRel}` : normalizedRel;
			if (!searchTarget.toLowerCase().includes(normalizedQuery)) continue;
			const slash = Math.max(item.rel.lastIndexOf("/"), item.rel.lastIndexOf("\\"));
			const name = slash >= 0 ? item.rel.slice(slash + 1) : item.rel;
			const baseDir = slash > 0 ? item.rel.slice(0, slash) : "";
			const dir = multi ? (baseDir ? `${rootLabel}/${baseDir}` : rootLabel) : baseDir;
			matches.push({ rel: searchTarget, dir, name, fullPath: joinProjectFile(item.root, item.rel) });
			if (matches.length >= MAX_FILTER_RESULTS) break;
		}
		return matches;
	}, [filterQuery, projectPath, workspaceRoots, fileIndex, gitVersion, allChildren]);

	// Keep exactly one tree row in the tab order.
	useEffect(() => {
		if (filteredFiles !== null || workspaceRoots.length + Object.keys(allChildren).length + expanded.length === 0) return;
		const tree = treeRef.current;
		if (!tree || tree.querySelector('[role="treeitem"][tabindex="0"]')) return;
		const items = [...tree.querySelectorAll<HTMLElement>('[role="treeitem"]')];
		const active = useFiles.getState().byView[viewKey]?.active;
		const activeItem = active ? items.find(item => item.dataset.path === active) : undefined;
		const target = activeItem ?? items[0];
		if (target) target.tabIndex = 0;
	}, [allChildren, workspaceRoots, expanded, viewKey, filteredFiles]);

	const multiRoot = workspaceRoots.length > 1;

	return (
		<>
			<PaneToolbar>
				<span className="min-w-0 flex-1 truncate text-sm font-medium text-fg" title={projectPath}>
					{fileName(projectPath)}
				</span>
				<IconButton
					size="sm"
					label={t("files.addFolder")}
					icon={<FolderPlus />}
					disabled={!canEditRoots}
					onClick={onAddFolder}
				/>
				<IconButton
					size="sm"
					label={t("files.refresh")}
					icon={<ArrowsClockwise />}
					onClick={() => {
						for (const root of workspaceRoots) {
							projectFilesCache.delete(root);
							void useFiles.getState().load(root);
						}
						setIndexReload(n => n + 1);
					}}
				/>
			</PaneToolbar>
			<div className="border-b border-border px-2 py-1.5">
				<SearchInput
					size="sm"
					value={filter}
					onValueChange={setFilter}
					placeholder={t("files.filterPlaceholder")}
					aria-label={t("files.filterLabel")}
				/>
			</div>
			<ul
				ref={treeRef}
				role="tree"
				aria-label={t("files.tree")}
				className="min-h-0 flex-1 overflow-y-auto py-1"
				onKeyDown={event => onTreeKeyDown(event, viewKey)}
			>
				{filteredFiles !== null ? (
					filteredFiles.length === 0 ? (
						<li role="none" className="px-3 py-2 text-sm text-fg-muted">{t("files.filterEmpty")}</li>
					) : (
						<FilteredFileList
							items={filteredFiles}
							viewKey={viewKey}
							projectPath={projectPath}
							tabId={tabId}
							focusedPath={focusedFilteredPath}
							onFocusPath={setFocusedFilteredPath}
							onOpenFile={onOpenFile}
						/>
					)
				) : multiRoot ? (
					workspaceRoots.map((root, index) => {
						const entries = allChildren[root];
						const rootName = fileName(root);
						return (
							<Fragment key={root}>
								<li role="none">
									<div className="flex items-center gap-1.5 border-b border-border/50 bg-inset/40 px-2 py-1 text-xs font-medium text-fg-muted">
										<Folder aria-hidden className="size-3.5 shrink-0 text-fg-faint" />
										<span className="min-w-0 flex-1 truncate" title={root}>{rootName}</span>
										{index > 0 && (
											<IconButton
												size="sm"
												label={t("files.removeFolder", { name: rootName })}
												icon={<X />}
												disabled={!canEditRoots}
												onClick={() => onRemoveFolder(root)}
											/>
										)}
									</div>
								</li>
								{entries === undefined ? (
									<li role="none" className="px-4 py-1.5 text-xs text-fg-muted">{t("files.loading")}</li>
								) : entries === "error" ? (
									<li role="none" className="px-4 py-1.5 text-xs text-err">{t("files.cantOpen")}</li>
								) : (
									entries.map(entry => <TreeRow key={entry.path} entry={entry} depth={1} projectPath={projectPath} tabId={tabId} onOpenFile={onOpenFile} />)
								)}
							</Fragment>
						);
					})
				) : roots === undefined ? (
					<li role="none" className="px-3 py-2 text-sm text-fg-muted">{t("files.loading")}</li>
				) : roots === "error" ? (
					<li role="none" className="px-3 py-2 text-sm text-err">{t("files.cantOpen")}</li>
				) : (
					roots.map(entry => <TreeRow key={entry.path} entry={entry} depth={0} projectPath={projectPath} tabId={tabId} onOpenFile={onOpenFile} />)
				)}
			</ul>
			<p className="border-t border-border px-3 py-1.5 text-xs text-fg-faint">{t("files.mentionHint", { key: CLICK_MOD })}</p>
		</>
	);
});

function FilesView({ projectPath, tabId, session }: { projectPath: string; tabId: string | null; session?: SessionController }) {
	const { t } = useTranslation("panes");
	const reduced = useMotionReduced();
	const canonicalProjectPath = useCanonicalProjectPath(projectPath);
	const viewKey = filesView(tabId, projectPath);
	const state = useFiles(s => s.byView[viewKey] ?? EMPTY_VIEW);
	const folderTabSignature = useFiles(s => state.tabs.map(path => (Array.isArray(s.children[path]) ? "1" : "0")).join(""));
	const visible = usePaneVisible("files");
	const home = useHomeDir();
	const git = useGit(visible ? projectPath : null);
	const gitVersionRef = useRef(git.version);
	gitVersionRef.current = git.version;
	const lastRefreshedGitRef = useRef({ projectPath, version: 0 });
	const treeWidth = state.treeWidth;
	const [refreshGeneration, setRefreshGeneration] = useState(0);

	const safeSession = session && typeof session.subscribe === "function" && typeof session.getSnapshot === "function" ? session : undefined;
	const [sessionMeta, setSessionMeta] = useState<{ hostId: string | null; readOnly: boolean; hostDirs: readonly string[] }>(() => {
		const view = safeSession ? safeSession.getSnapshot() : null;
		return {
			hostId: view?.host?.hostId ?? null,
			readOnly: view?.readOnly ?? false,
			hostDirs: view?.host?.workspaceDirs ?? [],
		};
	});
	useEffect(() => {
		if (!safeSession) {
			setSessionMeta({ hostId: null, readOnly: false, hostDirs: [] });
			return;
		}
		const sync = () => {
			const view = safeSession.getSnapshot();
			const nextHostId = view.host?.hostId ?? null;
			const nextReadOnly = view.readOnly;
			const nextDirs = view.host?.workspaceDirs ?? [];
			setSessionMeta(prev =>
				prev.hostId === nextHostId && prev.readOnly === nextReadOnly && sameDirList(prev.hostDirs, nextDirs)
					? prev
					: { hostId: nextHostId, readOnly: nextReadOnly, hostDirs: nextDirs },
			);
		};
		sync();
		return safeSession.subscribe(sync);
	}, [safeSession]);

	const [trackedScope, setTrackedScope] = useState(`${projectPath}\0${sessionMeta.hostId ?? ""}`);
	const [nativeDirs, setNativeDirs] = useState<readonly string[]>([]);
	const [extraAdded, setExtraAdded] = useState<readonly string[]>([]);
	const [extraRemoved, setExtraRemoved] = useState<readonly string[]>([]);
	const scopeKey = `${projectPath}\0${sessionMeta.hostId ?? ""}`;
	if (trackedScope !== scopeKey) {
		setTrackedScope(scopeKey);
		setNativeDirs([]);
		setExtraAdded([]);
		setExtraRemoved([]);
	}

	useEffect(() => {
		const hostId = sessionMeta.hostId;
		if (!hostId || typeof window === "undefined" || !window.vomp?.invoke) return;
		let live = true;
		const applySnapshot = (raw: unknown) => {
			if (!live || !raw || typeof raw !== "object") return;
			const dirs = (raw as { workspaceDirs?: unknown }).workspaceDirs;
			if (!Array.isArray(dirs)) return;
			const clean = dirs.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
			setNativeDirs(prev => (sameDirList(prev, clean) ? prev : clean));
		};
		void window.vomp.invoke("native:snapshot", hostId).then(applySnapshot).catch(() => undefined);
		const unsubscribe = typeof window.vomp.on === "function"
			? window.vomp.on("native:changed", event => {
				if (event.hostId === hostId) applySnapshot(event.snapshot);
			})
			: undefined;
		return () => {
			live = false;
			unsubscribe?.();
		};
	}, [sessionMeta.hostId]);

	const workspaceRoots = useMemo(
		() => normalizeWorkspaceRoots(projectPath, sessionMeta.hostDirs, nativeDirs, extraAdded, extraRemoved),
		[projectPath, sessionMeta.hostDirs, nativeDirs, extraAdded, extraRemoved],
	);

	const openSeqRef = useRef(0);
	const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => () => {
		openSeqRef.current++;
		if (openTimerRef.current !== null) {
			clearTimeout(openTimerRef.current);
			openTimerRef.current = null;
		}
		prefetchedInspect.clear();
	}, []);

	const openFile = useCallback(
		(path: string) => {
			const seq = ++openSeqRef.current;
			if (openTimerRef.current !== null) {
				clearTimeout(openTimerRef.current);
				openTimerRef.current = null;
			}
			if (useFiles.getState().byView[viewKey]?.active === path) {
				useFiles.getState().open(viewKey, path);
				return;
			}
			const prefetched = prefetchInspect(path, gitVersionRef.current);
			if (!prefetched || prefetched.entry.settled) {
				useFiles.getState().open(viewKey, path);
				return;
			}
			let opened = false;
			const openNow = () => {
				if (opened || openSeqRef.current !== seq) return;
				opened = true;
				if (openTimerRef.current !== null) {
					clearTimeout(openTimerRef.current);
					openTimerRef.current = null;
				}
				useFiles.getState().open(viewKey, path);
			};
			openTimerRef.current = setTimeout(openNow, 16);
			void prefetched.done.finally(openNow);
		},
		[viewKey],
	);

	useEffect(() => {
		if (!visible) return;
		const children = useFiles.getState().children;
		for (const root of workspaceRoots) {
			if (!children[root]) void useFiles.getState().load(root);
		}
	}, [visible, workspaceRoots]);

	// Refresh the loaded folders when files change on disk (git:changed covers edits by omp), debounced while visible.
	useEffect(() => {
		if (lastRefreshedGitRef.current.projectPath !== projectPath || !visible) {
			lastRefreshedGitRef.current = { projectPath, version: 0 };
			return;
		}
		if (git.version === 0 || git.version === lastRefreshedGitRef.current.version) return;
		const timer = setTimeout(() => {
			lastRefreshedGitRef.current = { projectPath, version: git.version };
			prefetchedInspect.clear();
			for (const root of workspaceRoots) projectFilesCache.delete(root);
			setRefreshGeneration(n => n + 1);
			const { children, byView, load } = useFiles.getState();
			const open = [...new Set([...workspaceRoots, ...(byView[viewKey]?.expanded ?? [])])];
			for (const dir of open) if (children[dir]) void load(dir);
		}, 200);
		return () => clearTimeout(timer);
	}, [git.version, visible, projectPath, viewKey, workspaceRoots]);

	const handleAddFolder = useCallback(() => {
		if (!safeSession || sessionMeta.readOnly) return;
		void (async () => {
			try {
				const picked = await window.vomp.invoke("app:pickFolder");
				const trimmed = picked?.trim();
				if (!trimmed || workspaceRoots.includes(trimmed)) return;
				await sendWorkspaceDirCommand(safeSession, "/add-dir", trimmed);
				setExtraRemoved(prev => prev.filter(item => item !== trimmed));
				setExtraAdded(prev => (prev.includes(trimmed) ? prev : [...prev, trimmed]));
				void useFiles.getState().load(trimmed);
				toast({ tone: "ok", message: t("files.folderAdded", { name: fileName(trimmed) }) });
			} catch (error) {
				toast({ tone: "err", message: t("files.folderFailed"), description: errorText(error) });
			}
		})();
	}, [safeSession, sessionMeta.readOnly, workspaceRoots, t]);

	const handleRemoveFolder = useCallback((root: string) => {
		if (!safeSession || sessionMeta.readOnly || root === projectPath) return;
		void (async () => {
			try {
				await sendWorkspaceDirCommand(safeSession, "/remove-dir", root);
				setExtraAdded(prev => prev.filter(item => item !== root));
				setExtraRemoved(prev => (prev.includes(root) ? prev : [...prev, root]));
				toast({ tone: "info", message: t("files.folderRemoved", { name: fileName(root) }) });
			} catch (error) {
				toast({ tone: "err", message: t("files.folderFailed"), description: errorText(error) });
			}
		})();
	}, [safeSession, sessionMeta.readOnly, projectPath, t]);

	const treeShown = !state.treeHidden || state.tabs.length === 0;

	const tabs = useMemo(
		() => state.tabs.map((path, index) => ({
			id: path,
			path,
			kind: folderTabSignature[index] === "1" ? "folder" as const : "file" as const,
			label: fileName(path),
			title: viewerPath(projectPath, path, home, canonicalProjectPath),
		})),
		[state.tabs, folderTabSignature, projectPath, home, canonicalProjectPath],
	);
	// Next to an open file the tree keeps at most 45% of the pane, so the viewer's toolbar fits a narrow dock.
	const treeStyle = { width: state.tabs.length ? `min(${treeWidth}px, 45%)` : "100%" };
	const treeContent = (
		<FilesTreePanel
			projectPath={projectPath}
			workspaceRoots={workspaceRoots}
			tabId={tabId}
			viewKey={viewKey}
			gitVersion={git.version}
			visible={visible}
			refreshGeneration={refreshGeneration}
			canEditRoots={Boolean(safeSession && !sessionMeta.readOnly)}
			onAddFolder={handleAddFolder}
			onRemoveFolder={handleRemoveFolder}
			onOpenFile={openFile}
		/>
	);
	const viewerContent = (
		<>
			{treeShown && (
				<ResizeHandle
					label={t("files.resizeTree")}
					value={treeWidth}
					min={TREE_MIN_WIDTH}
					max={TREE_MAX_WIDTH}
					direction={1}
					onChange={width => useFiles.getState().setTreeWidth(viewKey, width)}
				/>
			)}
			<div className="flex min-w-0 flex-1 flex-col">
				<TabStrip
					label={t("files.openFiles")}
					tabs={tabs}
					active={state.active}
					onSelect={path => useFiles.getState().activate(viewKey, path)}
					onClose={path => useFiles.getState().close(viewKey, path)}
					closeLabel={tab => t("files.closeTab", { name: tab.label })}
					leading={
						<IconButton
							className="m-0.5"
							size="sm"
							label={treeShown ? t("files.hideTree") : t("files.showTree")}
							icon={<SidebarSimple />}
							onClick={() => useFiles.getState().setTreeHidden(viewKey, treeShown)}
						/>
					}
				/>
				{state.active && (
					<Viewer key={viewKey} path={state.active} projectPath={projectPath} canonicalProjectPath={canonicalProjectPath} tabId={tabId} viewKey={viewKey} home={home} version={git.version} onOpenFile={openFile} />
				)}
			</div>
		</>
	);
	return (
		<div className="relative flex min-h-0 flex-1">
			{reduced ? (
				treeShown && (
					<div className="flex shrink-0 flex-col border-r border-border bg-panel" style={treeStyle}>
						{treeContent}
					</div>
				)
			) : (
				<AnimatePresence initial={false}>
					{treeShown && (
						<motion.div
							key="tree"
							initial={{ opacity: 0, x: -12 }}
							animate={{ opacity: 1, x: 0 }}
							exit={{ opacity: 0, x: -12, transition: { duration: duration.fast, ease: "easeIn" } }}
							transition={{ x: spring.snappy, opacity: { duration: duration.base, ease: ease.outQuart } }}
							className="flex shrink-0 flex-col border-r border-border bg-panel"
							style={treeStyle}
						>
							{treeContent}
						</motion.div>
					)}
				</AnimatePresence>
			)}
			{/* Fade out the viewer cleanly when the last tab closes without popLayout scroll measurements on open. */}
			{reduced ? (
				state.tabs.length > 0 && <div className="flex min-w-0 flex-1">{viewerContent}</div>
			) : (
				<AnimatePresence initial={false}>
					{state.tabs.length > 0 && (
						<motion.div
							key="viewer"
							initial={{ opacity: 0 }}
							animate={{ opacity: 1 }}
							exit={{ opacity: 0, transition: { duration: duration.fast, ease: "easeIn" } }}
							transition={{ duration: duration.base, ease: ease.outQuart }}
							className="flex min-w-0 flex-1"
						>
							{viewerContent}
						</motion.div>
					)}
				</AnimatePresence>
			)}
		</div>
	);
}
