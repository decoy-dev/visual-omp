/**
 * Files pane (DESIGN §3.7): a lazy project tree (24px rows, 12px indent steps) and viewer tabs with
 * syntax colors, inline images, PDFs and folder listings. A tab can show any path, inside the project
 * or not. ⌘click or right-click → "Mention in chat" puts `@path` in the composer of the focused chat.
 */
import { ArrowSquareOut, ArrowsClockwise, CaretRight, CodeSimple, Copy, FileCode, FileIcon, FileImage, Folder, FolderOpen, FolderSimpleDashed, SidebarSimple } from "@phosphor-icons/react";
import { editorName } from "@shared/editors";
import { AnimatePresence, motion } from "motion/react";
import { type KeyboardEvent, type MouseEvent, memo, type PointerEvent as ReactPointerEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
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
} from "../../ui";
import { focusRingInset } from "../../ui/styles";
import { copyText, mentionInChat, openWithDefaultApp, revealLabel } from "../../ui/contextActions";
import { openInPreferredEditor } from "../../ui/openEditor";
import { useApp } from "../../state/app";
import { TargetContextMenu } from "../../ui/TargetContextMenu";
import { errorText } from "../extensions/format";
import { useHomeDir } from "../projects/folders/homeDir";
import { tildePath } from "../projects/folders/paths";
import { PaneToolbar, Section, SectionCount, TabStrip, usePaneVisible } from "./common";
import { relativePath } from "@shared/outputPaths";
import { useCanonicalProjectPath } from "../projects/folders/canonical";
import { IMAGE_EXT, OPENABLE_EXT, PDF_EXT } from "./derive";
import { EMPTY_VIEW, filesView, useFiles } from "./files-store";
import { useGit } from "./git-store";
import { languageFor, SYN_CLASS, tokenizeLines } from "./highlight";
import { ExpandPreview, loadFileImage, MediaPlayer, PdfFrame, PreviewImage, ThumbnailFrame, Unavailable, useNearView, ZoomImage } from "./media";
import { useFileSource } from "./file-source";

/** Lines rendered before "Show all" in the viewer. */
const VIEW_LINE_BUDGET = 4000;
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

function prefetchInspect(path: string, version: number): void {
	if (typeof window === "undefined" || !window.vomp?.invoke) return;
	const promise = window.vomp.invoke("panes:inspect", path);
	const entry: PrefetchedInspect = { version, promise, settled: null, at: Date.now() };
	prefetchedInspect.delete(path);
	prefetchedInspect.set(path, entry);
	if (prefetchedInspect.size > PREFETCH_MAX) {
		const oldest = prefetchedInspect.keys().next().value;
		if (oldest !== undefined) prefetchedInspect.delete(oldest);
	}
	void promise.then(
		value => { entry.settled = { ok: true, value }; },
		error => { entry.settled = { ok: false, error }; },
	);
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

const CodeView = memo(function CodeView({ path, text }: { path: string; text: string }) {
	const { t } = useTranslation("panes");
	const [showAll, setShowAll] = useState(false);
	const lines = useMemo(
		() => (text.includes("\r") ? text.replace(/\r\n/g, "\n").split("\n") : text.includes("\n") ? text.split("\n") : [text]),
		[text],
	);
	const tokens = useMemo(
		() => tokenizeLines(showAll ? lines : lines.slice(0, VIEW_LINE_BUDGET), languageFor(path)),
		[lines, showAll, path],
	);
	const gutter = String(lines.length).length;
	return (
		<div className="selectable min-h-full bg-inset py-2 font-mono text-code leading-5">
			<pre className="m-0">
				<code>
					{tokens.map((line, index) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: line numbers are the identity
						<div key={index} className="flex">
							<span aria-hidden className="shrink-0 select-none px-3 text-right text-fg-faint tabular-nums" style={{ width: `${gutter + 3}ch` }}>
								{index + 1}
							</span>
							<span className={cn("min-w-0 flex-1 whitespace-pre-wrap break-all pr-3", SYN_CLASS.text)}>
								{line.length === 1 && line[0]!.role === "text"
									? line[0]!.text
									: line.map((token, i) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: static tokens
										<span key={i} className={SYN_CLASS[token.role]}>
											{token.text}
										</span>
									))}
								{"\n"}
							</span>
						</div>
					))}
				</code>
			</pre>
			{!showAll && lines.length > VIEW_LINE_BUDGET && (
				<div className="flex justify-center py-2 font-ui">
					<Button size="sm" variant="secondary" onClick={() => setShowAll(true)}>
						{t("files.showAll", { count: lines.length })}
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
	viewKey,
	home,
	version,
	onOpenFile,
}: {
	path: string;
	projectPath: string;
	canonicalProjectPath: string | null;
	viewKey: string;
	home: string | null;
	version: number;
	onOpenFile(path: string): void;
}) {
	const { t } = useTranslation("panes");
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
	useEffect(() => {
		const prefetched = freshPrefetch(path, version);
		if (loaded !== null && loaded.path === path && loaded.version === version && loaded.reload === reload) {
			if (prefetched && prefetchedInspect.get(path) === prefetched) prefetchedInspect.delete(path);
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
				<div className="min-h-0 flex-1 overflow-auto">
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
							<CodeView path={path} text={content.text} />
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
	if (!projectPath) return <EmptyState icon={<Folder />} title={t("files.noProjectTitle")} body={t("files.noProject")} />;
	return <FilesView projectPath={projectPath} tabId={session?.tabId ?? null} />;
});

const MAX_FILTER_RESULTS = 200;
const projectFilesCache = new Map<string, { version: number; files: readonly string[] }>();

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

function FilesView({ projectPath, tabId }: { projectPath: string; tabId: string | null }) {
	const { t } = useTranslation("panes");
	const canonicalProjectPath = useCanonicalProjectPath(projectPath);
	const viewKey = filesView(tabId, projectPath);
	const state = useFiles(s => s.byView[viewKey] ?? EMPTY_VIEW);
	const children = useFiles(s => s.children);
	const roots = children[projectPath];
	const visible = usePaneVisible("files");
	const home = useHomeDir();
	const git = useGit(visible ? projectPath : null);
	const gitVersionRef = useRef(git.version);
	gitVersionRef.current = git.version;
	const treeRef = useRef<HTMLUListElement>(null);
	const treeWidth = state.treeWidth;
	const [filter, setFilter] = useState("");
	const [focusedFilteredPath, setFocusedFilteredPath] = useState<string | null>(null);
	const [fileIndex, setFileIndex] = useState<{ projectPath: string; version: number; files: readonly string[] } | null>(null);
	const [indexReload, setIndexReload] = useState(0);

	useEffect(() => () => { prefetchedInspect.clear(); }, []);

	useEffect(() => {
		setFilter("");
		setFocusedFilteredPath(null);
		setFileIndex(null);
	}, [projectPath]);

	const openFile = useCallback(
		(path: string) => {
			if (useFiles.getState().byView[viewKey]?.active !== path) {
				prefetchInspect(path, gitVersionRef.current);
			}
			useFiles.getState().open(viewKey, path);
		},
		[viewKey],
	);

	useEffect(() => {
		if (visible && !useFiles.getState().children[projectPath]) void useFiles.getState().load(projectPath);
	}, [visible, projectPath]);

	// Refresh the loaded folders when files change on disk (git:changed covers edits by omp).
	useEffect(() => {
		if (git.version === 0) return;
		prefetchedInspect.clear();
		projectFilesCache.delete(projectPath);
		setFileIndex(null);
		const { children, byView, load } = useFiles.getState();
		const open = [projectPath, ...(byView[viewKey]?.expanded ?? [])];
		for (const dir of open) if (children[dir]) void load(dir);
	}, [git.version, projectPath, viewKey]);

	const filterQuery = filter.trim().toLowerCase();

	useEffect(() => {
		if (!visible || !filterQuery) return;
		const cached = projectFilesCache.get(projectPath);
		if (cached && cached.version === git.version) {
			setFileIndex(current =>
				current && current.projectPath === projectPath && current.version === git.version
					? current
					: { projectPath, version: git.version, files: cached.files },
			);
			return;
		}
		let active = true;
		void window.vomp
			.invoke("fs:files", projectPath)
			.then(list => {
				if (!active || !Array.isArray(list)) return;
				projectFilesCache.set(projectPath, { version: git.version, files: list });
				setFileIndex({ projectPath, version: git.version, files: list });
			})
			.catch(() => undefined);
		return () => {
			active = false;
		};
	}, [visible, filterQuery, projectPath, git.version, indexReload]);

	const filteredFiles = useMemo(() => {
		if (!filterQuery) return null;
		const cached = projectFilesCache.get(projectPath);
		const indexed =
			fileIndex && fileIndex.projectPath === projectPath && fileIndex.version === git.version
				? fileIndex.files
				: cached && cached.version === git.version
					? cached.files
					: null;
		const source = indexed ?? collectLoadedFiles(projectPath, children, projectPath);
		const normalizedQuery = filterQuery.replaceAll("\\", "/");
		const matches: Array<{ rel: string; dir: string; name: string; fullPath: string }> = [];
		for (const rel of source) {
			if (!rel.replaceAll("\\", "/").toLowerCase().includes(normalizedQuery)) continue;
			const slash = Math.max(rel.lastIndexOf("/"), rel.lastIndexOf("\\"));
			const name = slash >= 0 ? rel.slice(slash + 1) : rel;
			const dir = slash > 0 ? rel.slice(0, slash) : "";
			matches.push({ rel, dir, name, fullPath: joinProjectFile(projectPath, rel) });
			if (matches.length >= MAX_FILTER_RESULTS) break;
		}
		return matches;
	}, [filterQuery, projectPath, fileIndex, git.version, children]);

	const rovingFilteredPath =
		filteredFiles && filteredFiles.length > 0
			? focusedFilteredPath && filteredFiles.some(item => item.fullPath === focusedFilteredPath)
				? focusedFilteredPath
				: state.active && filteredFiles.some(item => item.fullPath === state.active)
					? state.active
					: (filteredFiles[0]?.fullPath ?? null)
			: null;

	const treeShown = !state.treeHidden || state.tabs.length === 0;

	// Keep exactly one tree row in the tab order.
	useEffect(() => {
		if (filteredFiles !== null) return;
		const tree = treeRef.current;
		if (!tree || tree.querySelector('[role="treeitem"][tabindex="0"]')) return;
		const items = [...tree.querySelectorAll<HTMLElement>('[role="treeitem"]')];
		const activeItem = state.active ? items.find(item => item.dataset.path === state.active) : undefined;
		const target = activeItem ?? items[0];
		if (target) target.tabIndex = 0;
	}, [roots, state.expanded, state.active, treeShown, filteredFiles]);

	const startResize = useCallback(
		(event: ReactPointerEvent) => {
			const startX = event.clientX;
			const start = treeWidth;
			const move = (e: PointerEvent) => useFiles.getState().setTreeWidth(viewKey, start + e.clientX - startX);
			const up = () => {
				window.removeEventListener("pointermove", move);
				window.removeEventListener("pointerup", up);
			};
			window.addEventListener("pointermove", move);
			window.addEventListener("pointerup", up);
		},
		[treeWidth, viewKey],
	);

	const tabs = useMemo(
		() => state.tabs.map(path => ({ id: path, path, kind: Array.isArray(children[path]) ? "folder" as const : "file" as const, label: fileName(path), title: viewerPath(projectPath, path, home, canonicalProjectPath) })),
		[state.tabs, children, projectPath, home, canonicalProjectPath],
	);
	return (
		<TargetContextMenu projectPath={projectPath} tabId={tabId}>
		<div className="relative flex min-h-0 flex-1">
			<AnimatePresence initial={false}>
				{treeShown && (
					<motion.div
						key="tree"
						initial={{ opacity: 0, x: -12 }}
						animate={{ opacity: 1, x: 0 }}
						exit={{ opacity: 0, x: -12, transition: { duration: duration.fast, ease: "easeIn" } }}
						transition={{ x: spring.snappy, opacity: { duration: duration.base, ease: ease.outQuart } }}
						className="flex shrink-0 flex-col border-r border-border bg-panel"
						// Next to an open file the tree keeps at most 45% of the pane, so the viewer's toolbar fits a narrow dock.
						style={{ width: state.tabs.length ? `min(${treeWidth}px, 45%)` : "100%" }}
					>
						<PaneToolbar>
							<span className="min-w-0 flex-1 truncate text-sm font-medium text-fg" title={projectPath}>
								{fileName(projectPath)}
							</span>
							<IconButton
								size="sm"
								label={t("files.refresh")}
								icon={<ArrowsClockwise />}
								onClick={() => {
									projectFilesCache.delete(projectPath);
									setFileIndex(null);
									setIndexReload(n => n + 1);
									void useFiles.getState().load(projectPath);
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
									filteredFiles.map(item => {
										const Icon = languageFor(item.name) ? FileCode : FileIcon;
										const active = state.active === item.fullPath;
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
													onFocus={() => setFocusedFilteredPath(item.fullPath)}
													onClick={event => {
														if (event.metaKey || event.ctrlKey) {
															void mentionInChat(projectPath, item.fullPath, tabId);
															return;
														}
														openFile(item.fullPath);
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
									})
								)
							) : roots === undefined ? (
								<li role="none" className="px-3 py-2 text-sm text-fg-muted">{t("files.loading")}</li>
							) : roots === "error" ? (
								<li role="none" className="px-3 py-2 text-sm text-err">{t("files.cantOpen")}</li>
							) : (
								roots.map(entry => <TreeRow key={entry.path} entry={entry} depth={0} projectPath={projectPath} tabId={tabId} onOpenFile={openFile} />)
							)}
						</ul>
						<p className="border-t border-border px-3 py-1.5 text-xs text-fg-faint">{t("files.mentionHint", { key: CLICK_MOD })}</p>
					</motion.div>
				)}
			</AnimatePresence>
			{/* Fade out the viewer cleanly when the last tab closes without popLayout scroll measurements on open. */}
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
						{treeShown && (
							<div aria-hidden className="w-1 shrink-0 cursor-col-resize hover:bg-accent/40" onPointerDown={startResize} />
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
								<Viewer key={viewKey} path={state.active} projectPath={projectPath} canonicalProjectPath={canonicalProjectPath} viewKey={viewKey} home={home} version={git.version} onOpenFile={openFile} />
							)}
						</div>
					</motion.div>
				)}
			</AnimatePresence>
		</div>
		</TargetContextMenu>
	);
}
