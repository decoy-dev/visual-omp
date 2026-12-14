/**
 * Diff pane (DESIGN §3.7): working changes followed by paginated HEAD history. Both use the
 * hideable file list and unified viewer with syntax colors and word-level emphasis. Working
 * changes support line comments, Discard and `/review`; selected commits are read-only.
 */
import {
	ArrowLeft,
	ArrowSquareOut,
	ArrowUUpLeft,
	CaretRight,
	ChatCenteredDots,
	GitDiff as GitDiffIcon,
	PaperPlaneRight,
	ShieldCheck,
	SidebarSimple,
} from "@phosphor-icons/react";
import { editorName, type EditorId } from "@shared/editors";
import { type KeyboardEvent, memo, type RefObject, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { shallow } from "zustand/shallow";
import type { GitDiff, GitFileDiff, GitLogCommit } from "@shared/contracts/git";
import { useBranchEntries } from "../../chat/branch";
import type { PaneProps } from "../../registry/slots";
import { currentDock, useApp } from "../../state/app";
import { liveEntries, type SessionController, type SessionView } from "../../state/session";
import { useSessionSelection } from "../../shell/hooks";
import {
	Button,
	cn,
	Dialog,
	DialogClose,
	DialogContent,
	EmptyState,
	Expand,
	IconButton,
	Kbd,
	PresenceSwap,
	Segmented,
	Spinner,
	toast,
	useMotionReduced,
} from "../../ui";
import { openInPreferredEditor } from "../../ui/openEditor";
import { TargetContextMenu } from "../../ui/TargetContextMenu";
import { useCanonicalProjectLookup } from "../projects/folders/canonical";
import { useHomeDir } from "../projects/folders/homeDir";
import { chatEditedRepoPaths, EMPTY_CHAT_PATHS, filterDiffFilesForChat, firstDiffLine, matchDiffFileForRequest } from "./chatDiffFiles";
import { composeReviewMessage, type LineComment } from "./comments";
import { useCommitHistory } from "./commit-history";
import { PaneToolbar, usePaneVisible } from "./common";
import { CommitHistory, DiffBreadcrumb, DiffFileListSidebar } from "./DiffCommitHistory";
import { baseName, Hunk, hunkHasLine, LINE_BUDGET, MOD_KEY } from "./DiffHunk";
import { chatFor, type Draft, EMPTY_EDITS, NO_COMMENTS, useComments, useDiffCommentsState } from "./diffComments";
import { refreshGit, useFileChangesRequest, useGit } from "./git-store";
import { languageFor } from "./highlight";

const FileSection = memo(function FileSection({
	file,
	displayPath,
	projectPath,
	absolutePath,
	comments,
	draft,
	openDraft,
	closeDraft,
	readDraftText,
	onDraftTextChange,
	editingComments,
	readEditText,
	onEditStart,
	onEditChange,
	onEditCancel,
	onEditSave,
	onDeleteComment,
	onDiscard,
	register,
	preferredEditor,
	readOnly = false,
	scrollContainerRef,
}: {
	file: GitFileDiff;
	displayPath: string;
	projectPath: string;
	absolutePath: string;
	comments: readonly LineComment[];
	draft: Draft | null;
	openDraft(draft: Draft): void;
	closeDraft(): void;
	readDraftText(): string;
	onDraftTextChange(text: string): void;
	editingComments: Readonly<Record<string, true>>;
	readEditText(id: string, fallback: string): string;
	onEditStart(id: string, text: string): void;
	onEditChange(id: string, text: string): void;
	onEditCancel(id: string): void;
	onEditSave(id: string): void;
	onDeleteComment(id: string): void;
	onDiscard(file: GitFileDiff): void;
	register(path: string, element: HTMLElement | null): void;
	preferredEditor: EditorId | null;
	readOnly?: boolean;
	scrollContainerRef?: RefObject<HTMLDivElement | null>;
}) {
	const { t } = useTranslation("panes");
	const [open, setOpen] = useState(true);
	const [showAll, setShowAll] = useState(false);
	const lang = useMemo(() => languageFor(file.path), [file.path]);
	const fileComments = useMemo(() => comments.filter(c => c.path === displayPath), [comments, displayPath]);
	const setSectionRef = useCallback((element: HTMLElement | null) => register(file.path, element), [register, file.path]);
	const total = file.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0);
	let budget = showAll ? Number.POSITIVE_INFINITY : LINE_BUDGET;
	return (
		<section ref={setSectionRef} aria-label={displayPath} className="border-b border-border">
			<header className="sticky top-0 z-(--z-sticky) flex h-9 items-center gap-1.5 border-b border-border bg-panel pl-1.5 pr-2">
				<IconButton
					size="sm"
					label={open ? t("diff.collapseFile") : t("diff.expandFile")}
					icon={<CaretRight className={cn("transition-transform duration-(--dur) ease-(--ease-out-quart)", open && "rotate-90")} />}
					aria-expanded={open}
					onClick={() => setOpen(!open)}
				/>
				<span data-context-path={readOnly ? undefined : absolutePath} data-context-changes={readOnly ? undefined : ""} tabIndex={0} className="min-w-0 flex-1 truncate font-mono text-xs text-fg" title={displayPath}>
					{file.origPath && <span className="text-fg-faint">{file.origPath} → </span>}
					{displayPath}
				</span>
				{fileComments.length > 0 && (
					<span className="inline-flex shrink-0 items-center gap-0.5 text-xs text-accent tabular-nums" title={t("diff.commentCount", { count: fileComments.length })}>
						<ChatCenteredDots aria-hidden className="size-3.5" />
						<span aria-hidden>{fileComments.length}</span>
						<span className="sr-only">{t("diff.commentCount", { count: fileComments.length })}</span>
					</span>
				)}
				<span className="shrink-0 font-mono text-xs tabular-nums">
					<span className="text-diff-add-text">+{file.additions}</span>{" "}
					<span className="text-diff-del-text">−{file.deletions}</span>
				</span>
				{!readOnly && file.kind !== "deleted" && (
					<IconButton
						size="sm"
						label={preferredEditor ? t("context.openInEditor", { editor: editorName(preferredEditor) }) : t("outputs.openDefault")}
						icon={<ArrowSquareOut />}
						onClick={() => openInPreferredEditor(absolutePath, firstDiffLine(file), t)}
					/>
				)}
				{!readOnly && (
					<IconButton
						size="sm"
						variant="danger-ghost"
						label={t("diff.discardFile")}
						icon={<ArrowUUpLeft />}
						onClick={() => onDiscard(file)}
					/>
				)}
			</header>
			<Expand open={open} className="bg-inset">
				{file.binary ? (
					<p className="px-4 py-3 text-sm text-fg-muted">{t("diff.binary")}</p>
				) : file.truncated ? (
					<p className="px-4 py-3 text-sm text-fg-muted">{t("diff.truncated")}</p>
				) : file.hunks.length === 0 ? (
					<p className="px-4 py-3 text-sm text-fg-muted">{t("diff.modeOnly")}</p>
				) : (
					file.hunks.map(hunk => {
						if (budget <= 0) return null;
						const limit = budget;
						budget -= hunk.lines.length;
						return (
							<Hunk
								key={hunk.header}
								hunk={hunk}
								lang={lang}
								path={displayPath}
								projectPath={projectPath}
								comments={fileComments}
								draft={draft && hunkHasLine(hunk, draft) ? draft : null}
								openDraft={openDraft}
								closeDraft={closeDraft}
								readDraftText={readDraftText}
								onDraftTextChange={onDraftTextChange}
								editingComments={editingComments}
								readEditText={readEditText}
								onEditStart={onEditStart}
								onEditChange={onEditChange}
								onEditCancel={onEditCancel}
								onEditSave={onEditSave}
								onDeleteComment={onDeleteComment}
								limit={limit}
								readOnly={readOnly}
								scrollContainerRef={scrollContainerRef}
							/>
						);
					})
				)}
				{!showAll && total > LINE_BUDGET && (
					<div className="flex justify-center py-2">
						<Button size="sm" variant="secondary" onClick={() => setShowAll(true)}>
							{t("diff.showAll", { count: total })}
						</Button>
					</div>
				)}
			</Expand>
		</section>
	);
});

/** A stable wrapper keeps project-specific selection and requests out of the next project. */
export const DiffPane = memo(function DiffPane({ session, projectPath }: PaneProps) {
	const { t } = useTranslation("panes");
	if (!projectPath) return <EmptyState icon={<GitDiffIcon />} title={t("diff.noProjectTitle")} body={t("diff.noProject")} />;
	return <DiffView key={projectPath} session={session} projectPath={projectPath} />;
});

const selectChatHistory = (view: SessionView | null) => ({
	entries: liveEntries(view),
	displayLeaf: view?.displayLeaf ?? null,
	history: view?.history ?? null,
});

function DiffView({ session, projectPath }: { session: SessionController | null; projectPath: string }) {
	const { t } = useTranslation("panes");
	const git = useGit(projectPath);
	const visible = usePaneVisible("diff");
	const preferredEditor = useApp(state => state.prefs?.preferredEditor ?? null);
	const home = useHomeDir();
	const { path: canonicalProjectPath, ready: canonicalReady } = useCanonicalProjectLookup(projectPath);
	const chatHistory = useSessionSelection(session, selectChatHistory, shallow);
	const branchEntries = useBranchEntries(chatHistory.entries, chatHistory.displayLeaf, chatHistory.history);
	const [diffScope, setDiffScope] = useState<"all" | "chat">("all");
	const historyState = useCommitHistory(projectPath, git.status?.head ?? null, git.version > 0, visible && !git.notRepo);
	const [diff, setDiff] = useState<GitDiff | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [commit, setCommit] = useState<GitLogCommit | null>(null);
	const backButton = useRef<HTMLButtonElement>(null);
	const [focusHistory, setFocusHistory] = useState(false);
	// The file list starts hidden in a narrow dock, so the diff keeps the width; the path above names the file.
	const [listOpen, setListOpen] = useState(() => currentDock(useApp.getState()).width >= 400);
	const listId = useId();
	const [selected, setSelected] = useState<string | null>(null);
	const {
		comments,
		draft,
		openDraft,
		closeDraft,
		readDraftText,
		onDraftTextChange,
		onEditStart,
		onEditChange,
		readEditText,
		onEditDone,
		clearCommentUi,
		clearCommentEdits,
		commentsByPath,
		editsByPath,
	} = useDiffCommentsState(projectPath, commit);
	const [discarding, setDiscarding] = useState<GitFileDiff | null>(null);
	const [busy, setBusy] = useState(false);
	const sections = useRef(new Map<string, HTMLElement>());
	const registerSection = useCallback((path: string, element: HTMLElement | null) => {
		if (element) sections.current.set(path, element);
		else sections.current.delete(path);
	}, []);
	const scroller = useRef<HTMLDivElement>(null);
	const reduced = useMotionReduced();
	const chatEditedKeys = useMemo(
		() => (session && !commit ? chatEditedRepoPaths(branchEntries, projectPath, diff?.root ?? projectPath, home, window.vomp?.platform, canonicalProjectPath) : EMPTY_CHAT_PATHS),
		[session, commit, branchEntries, projectPath, diff?.root, home, canonicalProjectPath],
	);
	const allFiles = diff?.files ?? [];
	const chatFiles = useMemo(
		() => (chatEditedKeys.size > 0 ? filterDiffFilesForChat(allFiles, chatEditedKeys, window.vomp?.platform) : []),
		[allFiles, chatEditedKeys],
	);
	const canFilterChat = !commit && session !== null && chatEditedKeys.size > 0 && allFiles.length > 0;
	const filteringChat = canFilterChat && diffScope === "chat";
	const files = filteringChat ? chatFiles : allFiles;
	useEffect(() => {
		setDiffScope("all");
	}, [projectPath, session?.tabId]);
	const fileRequest = useFileChangesRequest(state => state.request);
	useEffect(() => {
		if (commit && fileRequest?.projectPath === projectPath && fileRequest.tabId === (session?.tabId ?? null)) {
			setCommit(null);
			setDiff(null);
			loaded.current = -1;
			return;
		}
		if (!diff || fileRequest?.projectPath !== projectPath || fileRequest.tabId !== (session?.tabId ?? null)) return;
		if (!canonicalReady) return;
		const matched = matchDiffFileForRequest(
			fileRequest.path,
			allFiles,
			projectPath,
			diff.root,
			window.vomp?.platform,
			canonicalProjectPath,
		);
		if (!matched) {
			useFileChangesRequest.setState({ request: null });
			return;
		}
		if (filteringChat && !files.some(file => file.path === matched.path)) {
			setDiffScope("all");
			return;
		}
		setSelected(matched.path);
		const section = sections.current.get(matched.path);
		const column = scroller.current;
		if (section && column) column.scrollTop += section.getBoundingClientRect().top - column.getBoundingClientRect().top;
		useFileChangesRequest.setState({ request: null });
	}, [allFiles, canonicalProjectPath, canonicalReady, commit, diff, fileRequest, filteringChat, files, projectPath, session?.tabId]);
	const loaded = useRef<number | string>(-1);
	useEffect(() => {
		loaded.current = -1;
		setDiff(null);
		setSelected(null);
		setLoadError(null);
	}, [projectPath]);

	// Working changes follow the watcher; an already loaded commit is immutable.
	useEffect(() => {
		if (!visible || git.notRepo || git.version === 0 || loaded.current === (commit?.sha ?? git.version)) return;
		let cancelled = false;
		const revision = commit?.sha ?? git.version;
		window.vomp
			.invoke("git:diff", projectPath, commit ? { commit: commit.sha } : undefined)
			.then(next => {
				if (cancelled) return;
				loaded.current = revision;
				setDiff(next);
				setLoadError(null);
			})
			.catch((error: unknown) => {
				if (!cancelled) setLoadError(error instanceof Error ? error.message : String(error));
			});
		return () => {
			cancelled = true;
		};
	}, [visible, git.version, git.notRepo, projectPath, commit]);

	// Paths relative to the project folder when it is a subfolder of the repository.
	const prefix = useMemo(() => {
		const root = diff?.root;
		if (!root || root === projectPath || !projectPath.startsWith(`${root}/`)) return "";
		return `${projectPath.slice(root.length + 1)}/`;
	}, [diff?.root, projectPath]);
	const display = (path: string) => (prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path);

	const statusByPath = useMemo(() => new Map(git.status?.files.map(file => [file.path, file]) ?? []), [git.status]);
	const chooseCommit = (next: GitLogCommit | null) => {
		setFocusHistory(next === null);
		loaded.current = -1;
		setLoadError(null);
		setDiff(null);
		setSelected(null);
		clearCommentUi();
		setCommit(next);
	};
	useEffect(() => {
		if (diff && commit) backButton.current?.focus();
	}, [diff, commit]);
	const history = <CommitHistory state={historyState} focusOnMount={focusHistory} onFocusRestored={() => setFocusHistory(false)} onSelect={chooseCommit} />;

	const sendComments = async () => {
		// Read the store, not the render closure: Cmd/Ctrl+Enter in a comment box saves that comment first.
		const pending = useComments.getState().byProject[projectPath] ?? NO_COMMENTS;
		if (pending.length === 0 || busy) return;
		const target = await chatFor(session, projectPath);
		if (!target) return;
		setBusy(true);
		try {
			await target.send(composeReviewMessage(pending));
			useComments.getState().clear(projectPath);
			clearCommentUi();
			toast({ tone: "ok", message: t("diff.sent", { count: pending.length }) });
		} catch (error) {
			toast({ tone: "err", message: t("diff.sendFailed"), description: error instanceof Error ? error.message : String(error) });
		} finally {
			setBusy(false);
		}
	};

	const review = async () => {
		const target = await chatFor(session, projectPath);
		target?.command("/review").catch((error: unknown) =>
			toast({ tone: "err", message: t("diff.reviewFailed"), description: error instanceof Error ? error.message : String(error) }),
		);
	};

	const confirmDiscard = async () => {
		const file = discarding;
		if (!file) return;
		setDiscarding(null);
		try {
			await window.vomp.invoke("git:discard", diff?.root ?? projectPath, [file.path]);
			toast({ tone: "ok", message: t("diff.discarded", { file: baseName(file.path) }) });
		} catch (error) {
			toast({ tone: "err", message: t("diff.discardFailed"), description: error instanceof Error ? error.message : String(error) });
		}
		refreshGit(projectPath);
	};

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (!commit && event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			void sendComments();
		}
	};

	const jumpTo = (path: string) => {
		if (filteringChat && !files.some(file => file.path === path)) setDiffScope("all");
		setSelected(path);
		// Scroll the diff column only; scrollIntoView would also scroll the dock and push the toolbar out of view.
		const section = sections.current.get(path);
		const column = scroller.current;
		if (section && column) {
			const top = column.scrollTop + section.getBoundingClientRect().top - column.getBoundingClientRect().top;
			column.scrollTo({ top, behavior: reduced ? "auto" : "smooth" });
		}
	};

	const filteredSubset = filteringChat && files.length < allFiles.length;
	const reviewButton = (
		<Button size="sm" variant="primary" icon={<ShieldCheck />} onClick={review} title={t(filteredSubset ? "diff.reviewAllHint" : "diff.reviewHint")}>
			{t(filteredSubset ? "diff.reviewAll" : "diff.review")}
		</Button>
	);

	if (git.notRepo) {
		return <EmptyState icon={<GitDiffIcon />} title={t("diff.notRepoTitle")} body={t("diff.notRepo")} />;
	}
	if (git.error || loadError) {
		return (
			<EmptyState
				icon={<GitDiffIcon />}
				title={t("diff.errorTitle")}
				body={git.error ?? loadError}
				actions={
					<>
						{commit && (
							<Button size="sm" variant="ghost" icon={<ArrowLeft />} onClick={() => chooseCommit(null)}>
								{t("diff.backToChanges")}
							</Button>
						)}
						<Button size="sm" variant="secondary" onClick={() => { loaded.current = -1; refreshGit(projectPath); }}>
							{t("diff.reload")}
						</Button>
					</>
				}
			/>
		);
	}
	if (!diff) {
		return (
			<div className="flex flex-1 items-center justify-center gap-2 text-sm text-fg-muted" role="status">
				<Spinner /> {t("diff.loading")}
			</div>
		);
	}
	const selectedPath = selected && files.some(file => file.path === selected) ? selected : (files[0]?.path ?? null);
	const visibleDisplayPaths = new Set(files.map(file => display(file.path)));
	const hiddenComments = filteringChat ? comments.filter(comment => !visibleDisplayPaths.has(comment.path)).length : 0;
	const view = (
		<TargetContextMenu
			projectPath={projectPath}
			tabId={session?.tabId ?? null}
			onShowChanges={path => {
				const matched = matchDiffFileForRequest(path, allFiles, projectPath, diff.root, window.vomp?.platform, canonicalProjectPath);
				if (!matched) return;
				if (filteringChat && !files.some(file => file.path === matched.path)) {
					useFileChangesRequest.setState({ request: { projectPath, tabId: session?.tabId ?? null, path } });
					return;
				}
				jumpTo(matched.path);
			}}
		>
			<div className="flex min-h-0 flex-1 flex-col" onKeyDown={onKeyDown}>
				{commit && (
					<div className="shrink-0 border-b border-border px-3 py-3">
						<Button ref={backButton} size="sm" variant="ghost" icon={<ArrowLeft />} onClick={() => chooseCommit(null)}>
							{t("diff.backToChanges")}
						</Button>
						<div tabIndex={0} role="region" aria-label={t("diff.commitDetails")} className="mt-2 max-h-40 overflow-y-auto [overflow-wrap:anywhere]">
							<h3 className="text-sm font-semibold text-fg">{commit.subject || t("diff.untitledCommit")}</h3>
							<p className="mt-1 text-xs text-fg-muted">
								<span className="font-mono">{commit.shortSha}</span> · {commit.author} · {t("diff.readOnly")}
							</p>
							{commit.body && <p className="mt-2 whitespace-pre-wrap text-sm text-fg-muted">{commit.body}</p>}
						</div>
					</div>
				)}
				<PaneToolbar>
					<IconButton
						size="sm"
						label={listOpen ? t("diff.hideList") : t("diff.showList")}
						icon={<SidebarSimple />}
						onClick={() => setListOpen(!listOpen)}
					/>
					<DiffBreadcrumb path={selectedPath ? display(selectedPath) : null} />
					{!commit && reviewButton}
				</PaneToolbar>
				<div className="flex min-h-0 flex-1">
					<DiffFileListSidebar
						open={listOpen}
						files={files}
						commit={commit}
						statusByPath={statusByPath}
						selectedPath={selectedPath}
						rootPath={diff.root ?? projectPath}
						listId={listId}
						reduced={reduced}
						display={display}
						onJumpTo={jumpTo}
					/>
					<div ref={scroller} className="min-w-0 flex-1 overflow-y-auto">
						{!commit && (
							<div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
								<h3 className="text-sm font-semibold text-fg">{t("diff.uncommitted")}</h3>
								{canFilterChat && (
									<Segmented<"all" | "chat">
										size="sm"
										indicatorMotion={false}
										aria-label={t("diff.scopeLabel")}
										value={diffScope}
										onValueChange={setDiffScope}
										options={[
											{ value: "all", label: t("diff.scopeAll", { count: allFiles.length }) },
											{ value: "chat", label: t("diff.scopeChat", { count: chatFiles.length }) },
										]}
									/>
								)}
							</div>
						)}
						{filteringChat && files.length === 0 ? (
							<div data-diff-chat-empty className="flex flex-col items-start gap-2 px-4 py-6 text-sm text-fg-muted">
								<p>{t("diff.emptyChat")}</p>
								<Button size="sm" variant="secondary" onClick={() => setDiffScope("all")}>
									{t("diff.showAllChanges")}
								</Button>
							</div>
						) : (
							files.map(file => {
								const displayPath = display(file.path);
								return (
									<FileSection
										key={`${commit?.sha ?? "working"}:${file.path}`}
										file={file}
										displayPath={displayPath}
										projectPath={projectPath}
										comments={commit ? NO_COMMENTS : (commentsByPath.get(displayPath) ?? NO_COMMENTS)}
										absolutePath={`${diff?.root ?? projectPath}/${file.path}`}
										draft={draft?.path === displayPath ? draft : null}
										openDraft={openDraft}
										closeDraft={closeDraft}
										readDraftText={readDraftText}
										onDraftTextChange={onDraftTextChange}
										editingComments={editsByPath.get(displayPath) ?? EMPTY_EDITS}
										readEditText={readEditText}
										onEditStart={onEditStart}
										onEditChange={onEditChange}
										onEditCancel={onEditDone}
										onEditSave={onEditDone}
										onDeleteComment={onEditDone}
										onDiscard={setDiscarding}
										preferredEditor={preferredEditor}
										readOnly={commit !== null}
										register={registerSection}
										scrollContainerRef={scroller}
									/>
								);
							})
						)}
						{!commit && history}
						{commit && files.length === 0 && <EmptyState icon={<GitDiffIcon />} title={t("diff.emptyCommit")} />}
					</div>
				</div>
				<Expand open={!commit && comments.length > 0} className="flex flex-wrap items-center justify-end gap-2 border-t border-border bg-panel px-3 py-2">
					<span className="min-w-0 flex-[1_1_10rem] text-sm text-fg-muted">
						{hiddenComments > 0
							? t("diff.pendingWithHidden", { count: comments.length, hidden: hiddenComments })
							: t("diff.pending", { count: comments.length })}
					</span>
					{hiddenComments > 0 && (
						<Button size="sm" variant="ghost" onClick={() => setDiffScope("all")}>
							{t("diff.showAllChanges")}
						</Button>
					)}
					<Button
						size="sm"
						variant="ghost"
						onClick={() => {
							useComments.getState().clear(projectPath);
							clearCommentEdits();
						}}
					>
						{t("diff.clearComments")}
					</Button>
					<Button size="sm" variant="primary" icon={<PaperPlaneRight />} loading={busy} onClick={() => void sendComments()}>
						{t("diff.send", { count: comments.length })}
						<Kbd className="ml-1">{MOD_KEY}↵</Kbd>
					</Button>
				</Expand>
				<Dialog open={discarding !== null} onOpenChange={open => !open && setDiscarding(null)}>
					{discarding && (
						<DialogContent
							destructive
							size="sm"
							title={t("diff.discardTitle", { file: baseName(discarding.path) })}
							description={t(discarding.untracked || discarding.kind === "added" ? "diff.discardNewBody" : "diff.discardBody")}
							footer={
								<>
									<DialogClose asChild>
										<Button variant="ghost">{t("diff.keepChanges")}</Button>
									</DialogClose>
									<Button variant="danger" onClick={() => void confirmDiscard()}>
										{t("diff.discardConfirm")}
									</Button>
								</>
							}
						/>
					)}
				</Dialog>
			</div>
		</TargetContextMenu>
	);
	if (!commit && allFiles.length === 0) {
		return (
			<div className="min-h-0 flex-1 overflow-y-auto">
				<EmptyState icon={<GitDiffIcon />} title={t("diff.emptyTitle")} body={t("diff.empty")} />
				{history}
			</div>
		);
	}
	return (
		<PresenceSwap swapKey={commit?.sha ?? "working"} className="flex min-h-0 flex-1 flex-col">
			{view}
		</PresenceSwap>
	);
}
