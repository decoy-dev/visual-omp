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
	PencilSimple,
	Plus,
	ShieldCheck,
	SidebarSimple,
	Trash,
} from "@phosphor-icons/react";
import { editorName, type EditorId } from "@shared/editors";
import { AnimatePresence, motion } from "motion/react";
import { type KeyboardEvent, memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { shallow } from "zustand/shallow";
import type { GitDiff, GitDiffHunk, GitDiffLine, GitFileDiff, GitFileStatus, GitLogCommit } from "@shared/contracts/git";
import { useBranchEntries } from "../../chat/branch";
import type { PaneProps } from "../../registry/slots";
import { controllerFor, currentDock, useApp } from "../../state/app";
import { liveEntries, type SessionController, type SessionView } from "../../state/session";
import { useNow, useSessionSelection } from "../../shell/hooks";
import {
	Button,
	cn,
	Dialog,
	DialogClose,
	DialogContent,
	duration,
	ease,
	EmptyState,
	Expand,
	IconButton,
	Kbd,
	PresenceSwap,
	Rise,
	Segmented,
	Spinner,
	spring,
	Textarea,
	toast,
	useMotionReduced,
} from "../../ui";
import { openInPreferredEditor } from "../../ui/openEditor";
import { focusRingInset } from "../../ui/styles";
import { TargetContextMenu } from "../../ui/TargetContextMenu";
import { useCanonicalProjectLookup } from "../projects/folders/canonical";
import { useHomeDir } from "../projects/folders/homeDir";
import { chatEditedRepoPaths, EMPTY_CHAT_PATHS, filterDiffFilesForChat, firstDiffLine, matchDiffFileForRequest } from "./chatDiffFiles";
import { composeReviewMessage, type LineComment } from "./comments";
import { type CommitHistoryState, useCommitHistory } from "./commit-history";
import { listRowMotion, PaneToolbar, usePaneVisible } from "./common";
import { refreshGit, useFileChangesRequest, useGit } from "./git-store";
import { languageFor, SYN_CLASS, type SynToken, tokenizeLines } from "./highlight";
import { hunkEmphasis, type Range } from "./inline-diff";

/** Lines rendered per file before a "Show all" button (keeps huge generated diffs responsive). */
const LINE_BUDGET = 1500;
const MOD_KEY = window.vomp?.platform === "darwin" ? "⌘" : "Ctrl+";

// ── comments store (per project, survives pane switches) ────────────────────────────────────────

interface CommentsState {
	byProject: Record<string, LineComment[]>;
	add(project: string, comment: Omit<LineComment, "id">): void;
	update(project: string, id: string, text: string): void;
	remove(project: string, id: string): void;
	clear(project: string): void;
}

let commentSeq = 0;
const useComments = create<CommentsState>(set => ({
	byProject: {},
	add: (project, comment) =>
		set(state => ({
			byProject: { ...state.byProject, [project]: [...(state.byProject[project] ?? []), { ...comment, id: `c${++commentSeq}` }] },
		})),
	update: (project, id, text) =>
		set(state => ({
			byProject: { ...state.byProject, [project]: (state.byProject[project] ?? []).map(c => (c.id === id ? { ...c, text } : c)) },
		})),
	remove: (project, id) =>
		set(state => ({ byProject: { ...state.byProject, [project]: (state.byProject[project] ?? []).filter(c => c.id !== id) } })),
	clear: project => set(state => ({ byProject: { ...state.byProject, [project]: [] } })),
}));

const NO_COMMENTS: LineComment[] = [];
const EMPTY_EDITS: Readonly<Record<string, true>> = Object.freeze({});
const EMPTY_COMMENTS_BY_PATH: ReadonlyMap<string, readonly LineComment[]> = new Map();
const EMPTY_EDITS_BY_PATH: ReadonlyMap<string, Readonly<Record<string, true>>> = new Map();

/** The focused chat, or a new one in this project. */
async function chatFor(session: SessionController | null, projectPath: string): Promise<SessionController | null> {
	if (session) return session;
	return controllerFor(await useApp.getState().newChat(projectPath));
}

// ── line rendering ──────────────────────────────────────────────────────────────────────────────

interface Segment {
	role: SynToken["role"];
	text: string;
	emphasis: boolean;
}

/** Split syntax tokens at emphasis range boundaries. */
function segments(tokens: readonly SynToken[], ranges: readonly Range[] | undefined): Segment[] {
	if (!ranges?.length) return tokens.map(token => ({ ...token, emphasis: false }));
	const out: Segment[] = [];
	let offset = 0;
	for (const token of tokens) {
		let start = 0;
		while (start < token.text.length) {
			const at = offset + start;
			const inside = ranges.find(([a, b]) => at >= a && at < b);
			const nextEdge = inside
				? inside[1]
				: Math.min(...ranges.map(([a]) => a).filter(a => a > at), offset + token.text.length);
			const end = Math.min(token.text.length, nextEdge - offset);
			out.push({ role: token.role, text: token.text.slice(start, end), emphasis: inside !== undefined });
			start = end;
		}
		offset += token.text.length;
	}
	return out;
}

const ROW_BG: Record<GitDiffLine["kind"], string> = {
	context: "",
	add: "bg-diff-add-bg",
	del: "bg-diff-del-bg",
};
const EMPHASIS_BG: Record<GitDiffLine["kind"], string> = {
	context: "",
	add: "bg-diff-add-line",
	del: "bg-diff-del-line",
};
const MARKER: Record<GitDiffLine["kind"], string> = { context: " ", add: "+", del: "−" };

const KIND_LETTER: Record<GitFileStatus["kind"], string> = {
	modified: "M",
	added: "A",
	deleted: "D",
	renamed: "R",
	copied: "C",
	typechange: "T",
	untracked: "U",
	conflicted: "!",
};
const KIND_TONE: Record<GitFileStatus["kind"], string> = {
	modified: "text-warn",
	added: "text-diff-add-text",
	untracked: "text-diff-add-text",
	deleted: "text-diff-del-text",
	renamed: "text-fg",
	copied: "text-fg",
	typechange: "text-fg-muted",
	conflicted: "text-err",
};

function baseName(path: string): string {
	return path.slice(path.lastIndexOf("/") + 1);
}

// ── comment editor ──────────────────────────────────────────────────────────────────────────────

function CommentEditor({
	initialValue,
	onDraftChange,
	onSave,
	onCancel,
}: {
	initialValue: string;
	onDraftChange?(text: string): void;
	onSave(text: string): void;
	onCancel(): void;
}) {
	const { t } = useTranslation("panes");
	const [value, setValue] = useState(initialValue);
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key === "Escape") {
			event.stopPropagation();
			onCancel();
		} else if (event.key === "Enter" && !event.metaKey && !event.ctrlKey && !event.shiftKey && value.trim()) {
			// Enter saves; Shift+Enter is a new line; ⌘↵ bubbles up to "send all".
			event.preventDefault();
			onSave(value);
		} else if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && value.trim()) {
			onSave(value);
		}
	};
	return (
		<div className="border-y border-border bg-panel px-3 py-2 font-ui">
			<Textarea
				autoFocus
				value={value}
				minRows={2}
				maxRows={8}
				aria-label={t("diff.commentLabel")}
				placeholder={t("diff.commentPlaceholder")}
				onChange={event => {
					const next = event.target.value;
					setValue(next);
					onDraftChange?.(next);
				}}
				onKeyDown={onKeyDown}
			/>
			<div className="mt-2 flex items-center justify-end gap-2">
				<span className="mr-auto text-xs text-fg-faint">{t("diff.commentHint")}</span>
				<Button size="sm" variant="ghost" onClick={onCancel}>
					{t("diff.cancelComment")}
				</Button>
				<Button size="sm" variant="primary" disabled={!value.trim()} onClick={() => onSave(value)}>
					{t("diff.addComment")}
				</Button>
			</div>
		</div>
	);
}

function SavedComment({
	comment,
	projectPath,
	editing,
	readEditText,
	onEditStart,
	onEditChange,
	onEditCancel,
	onEditSave,
	onDelete,
}: {
	comment: LineComment;
	projectPath: string;
	editing: boolean;
	readEditText(id: string, fallback: string): string;
	onEditStart(id: string, text: string): void;
	onEditChange(id: string, text: string): void;
	onEditCancel(id: string): void;
	onEditSave(id: string): void;
	onDelete(id: string): void;
}) {
	const { t } = useTranslation("panes");
	const { update, remove } = useComments.getState();
	if (editing) {
		return (
			<CommentEditor
				key={comment.id}
				initialValue={readEditText(comment.id, comment.text)}
				onDraftChange={text => onEditChange(comment.id, text)}
				onCancel={() => onEditCancel(comment.id)}
				onSave={text => {
					update(projectPath, comment.id, text.trim());
					onEditSave(comment.id);
				}}
			/>
		);
	}
	return (
		<Rise distance={4} className="flex items-start gap-2 border-y border-border bg-accent-muted/60 px-3 py-2 font-ui text-md text-fg">
			<ChatCenteredDots className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
			<p className="min-w-0 flex-1 whitespace-pre-wrap break-words">{comment.text}</p>
			<IconButton size="sm" label={t("diff.editComment")} icon={<PencilSimple />} onClick={() => onEditStart(comment.id, comment.text)} />
			<IconButton
				size="sm"
				label={t("diff.deleteComment")}
				icon={<Trash />}
				onClick={() => {
					remove(projectPath, comment.id);
					onDelete(comment.id);
				}}
			/>
		</Rise>
	);
}

// ── one hunk ────────────────────────────────────────────────────────────────────────────────────

interface Draft {
	path: string;
	line: number;
	side: "new" | "old";
}

const Hunk = memo(function Hunk({
	hunk,
	lang,
	path,
	projectPath,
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
	limit,
	readOnly = false,
}: {
	hunk: GitDiffHunk;
	lang: string | null;
	path: string;
	projectPath: string;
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
	limit: number;
	readOnly?: boolean;
}) {
	const { t } = useTranslation("panes");
	const lines = useMemo(() => hunk.lines.slice(0, limit), [hunk, limit]);
	const tokens = useMemo(() => tokenizeLines(lines.map(line => line.text), lang), [lines, lang]);
	const emphasis = useMemo(() => hunkEmphasis(lines), [lines]);
	return (
		<>
			<div className="flex h-6 items-center bg-diff-hunk-bg px-3 font-mono text-xs text-diff-hunk-text">
				<span className="truncate">
					@@ −{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
					{hunk.section && <span className="ml-2 text-fg-faint">{hunk.section}</span>}
				</span>
			</div>
			{lines.map((line, index) => {
				const side = line.kind === "del" ? "old" : "new";
				const number = side === "old" ? line.oldLine : line.newLine;
				const lineComments = number === null ? [] : comments.filter(c => c.line === number && c.side === side);
				const drafting = draft !== null && draft.path === path && draft.line === number && draft.side === side;
				const commentLabel = t("diff.commentOnLine", { line: number });
				return (
					<div key={`${hunk.header}:${index}`}>
						<div className={cn("group/line flex min-h-5 font-mono text-code leading-5", ROW_BG[line.kind])}>
							<span className="relative w-10 shrink-0 select-none pr-1.5 text-right text-fg-faint tabular-nums">
								{line.oldLine ?? ""}
								{number !== null && !readOnly && (
									<button
										type="button"
										aria-label={commentLabel}
										title={commentLabel}
										onClick={() => openDraft({ path, line: number, side })}
										className={cn(
											"absolute inset-y-0 left-0.5 my-auto inline-flex size-4 items-center justify-center rounded-sm bg-accent text-accent-fg",
											"opacity-0 group-hover/line:opacity-100 focus-visible:opacity-100",
											focusRingInset,
										)}
									>
										<Plus className="size-3" weight="bold" aria-hidden />
									</button>
								)}
							</span>
							<span className="w-10 shrink-0 select-none pr-1.5 text-right text-fg-faint tabular-nums">{line.newLine ?? ""}</span>
							<span
								aria-hidden
								className={cn(
									"w-4 shrink-0 select-none text-center",
									line.kind === "add" ? "text-diff-add-text" : line.kind === "del" ? "text-diff-del-text" : "text-fg-faint",
								)}
							>
								{MARKER[line.kind]}
							</span>
							<span className="sr-only">{t(`diff.lineKind.${line.kind}`)}</span>
							<code className="min-w-0 flex-1 whitespace-pre-wrap break-all pr-3">
								{segments(tokens[index] ?? [], emphasis.get(index)).map((segment, i) => (
									<span
										// biome-ignore lint/suspicious/noArrayIndexKey: static render of one line
										key={i}
										className={cn(SYN_CLASS[segment.role], segment.emphasis && cn(EMPHASIS_BG[line.kind], "rounded-sm"))}
									>
										{segment.text}
									</span>
								))}
								{line.noNewline && <span className="ml-2 font-ui text-xs text-fg-faint">{t("diff.noNewline")}</span>}
							</code>
						</div>
						{lineComments.map(comment => (
							<SavedComment
								key={comment.id}
								comment={comment}
								projectPath={projectPath}
								editing={Boolean(editingComments[comment.id])}
								readEditText={readEditText}
								onEditStart={onEditStart}
								onEditChange={onEditChange}
								onEditCancel={onEditCancel}
								onEditSave={onEditSave}
								onDelete={onDeleteComment}
							/>
						))}
						{drafting && number !== null && (
							<Rise distance={4}>
								<CommentEditor
									key={`${path}:${number}:${side}`}
									initialValue={readDraftText()}
									onDraftChange={onDraftTextChange}
									onCancel={closeDraft}
									onSave={text => {
										useComments.getState().add(projectPath, { path, line: number, side, excerpt: line.text, text: text.trim() });
										closeDraft();
									}}
								/>
							</Rise>
						)}
					</div>
				);
			})}
		</>
	);
});

// ── one file ────────────────────────────────────────────────────────────────────────────────────

function hunkHasLine(hunk: GitDiffHunk, target: Draft): boolean {
	for (const line of hunk.lines) {
		const side = line.kind === "del" ? "old" : "new";
		const number = side === "old" ? line.oldLine : line.newLine;
		if (number === target.line && side === target.side) return true;
	}
	return false;
}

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
				{!readOnly && file.kind !== "deleted" && <IconButton
					size="sm"
					label={preferredEditor ? t("context.openInEditor", { editor: editorName(preferredEditor) }) : t("outputs.openDefault")}
					icon={<ArrowSquareOut />}
					onClick={() => openInPreferredEditor(absolutePath, firstDiffLine(file), t)}
				/>}
				{!readOnly && <IconButton
					size="sm"
					variant="danger-ghost"
					label={t("diff.discardFile")}
					icon={<ArrowUUpLeft />}
					onClick={() => onDiscard(file)}
				/>}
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

/** History remains below working changes, with independent loading and recovery. */
function CommitHistory({ state, focusOnMount, onFocusRestored, onSelect }: {
	state: CommitHistoryState;
	focusOnMount: boolean;
	onFocusRestored(): void;
	onSelect(commit: GitLogCommit): void;
}) {
	const { t, i18n } = useTranslation("panes");
	const now = useNow(60_000);
	const { commits, loading, error, hasMore, more, retry } = state;
	const time = useMemo(() => new Intl.RelativeTimeFormat(i18n.language, { numeric: "auto", style: "short" }), [i18n.language]);
	const heading = useRef<HTMLHeadingElement>(null);
	useEffect(() => {
		if (focusOnMount) {
			heading.current?.focus();
			onFocusRestored();
		}
	}, []);
	const relative = (date: string) => {
		const seconds = Math.round((Date.parse(date) - now) / 1000);
		if (Math.abs(seconds) < 60) return time.format(0, "second");
		const minutes = Math.round(seconds / 60);
		if (Math.abs(minutes) < 60) return time.format(minutes, "minute");
		const hours = Math.round(minutes / 60);
		if (Math.abs(hours) < 24) return time.format(hours, "hour");
		return time.format(Math.round(hours / 24), "day");
	};
	return (
		<section aria-label={t("diff.history")} aria-busy={loading} className="border-t border-border bg-panel py-3">
			<h3 ref={heading} tabIndex={-1} className="mb-2 px-3 text-sm font-semibold text-fg">{t("diff.history")}</h3>
			<ul aria-label={t("diff.history")} onKeyDown={event => {
				if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
				const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
				const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
				const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : Math.max(0, Math.min(buttons.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
				if (buttons[next]) { event.preventDefault(); buttons[next].focus(); }
			}}>
				{commits.map(commit => (
					<li key={commit.sha}>
						<button type="button" onClick={() => onSelect(commit)} title={commit.subject} className={cn("block w-full px-3 py-2 text-left hover:bg-hover", focusRingInset)}>
							<span className="flex min-w-0 items-baseline gap-2">
								<span className="min-w-0 flex-1 truncate text-sm font-medium text-fg">{commit.subject || t("diff.untitledCommit")}</span>
								<span className="shrink-0 font-mono text-xs tabular-nums">
									<span className="text-diff-add-text">+{commit.additions}</span>{" "}
									<span className="text-diff-del-text">−{commit.deletions}</span>
								</span>
							</span>
							<span className="mt-0.5 flex min-w-0 items-center gap-2 text-xs text-fg-muted">
								<span className="shrink-0 font-mono">{commit.shortSha}</span>
								<span className="min-w-0 flex-1 truncate">{commit.author}</span>
								<time dateTime={commit.authorDate} title={new Date(commit.authorDate).toLocaleString(i18n.language)} className="shrink-0">{relative(commit.authorDate)}</time>
							</span>
						</button>
					</li>
				))}
			</ul>
			{!loading && !error && commits.length === 0 && <p className="px-3 text-sm text-fg-muted">{t("diff.noCommits")}</p>}
			{error && <div className="px-3 py-2" role="alert">
				<p className="mb-2 text-sm text-err">{t("diff.historyFailed")}</p>
				<p className="mb-2 break-words text-xs text-fg-muted">{error}</p>
				<Button size="sm" variant="secondary" onClick={retry}>{t("diff.reloadHistory")}</Button>
			</div>}
			{loading ? <div role="status" className="flex items-center gap-2 px-3 py-2 text-sm text-fg-muted"><Spinner />{t("diff.loadingHistory")}</div>
				: hasMore && !error && <div className="px-3 pt-2"><Button size="sm" variant="secondary" onClick={() => void more()}>{t("diff.showMore")}</Button></div>}
		</section>
	);
}

/** A stable wrapper keeps project-specific selection and requests out of the next project. */
// ── pane ────────────────────────────────────────────────────────────────────────────────────────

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
	const [draft, setDraft] = useState<Draft | null>(null);
	const draftTextRef = useRef("");
	const openDraft = useCallback((target: Draft) => {
		setDraft(prev => {
			if (prev && prev.path === target.path && prev.line === target.line && prev.side === target.side) return prev;
			draftTextRef.current = "";
			return target;
		});
	}, []);
	const closeDraft = useCallback(() => {
		draftTextRef.current = "";
		setDraft(null);
	}, []);
	const readDraftText = useCallback(() => draftTextRef.current, []);
	const onDraftTextChange = useCallback((text: string) => {
		draftTextRef.current = text;
	}, []);
	const [editingCommentIds, setEditingCommentIds] = useState<Readonly<Record<string, true>>>({});
	const commentEditTextRef = useRef<Record<string, string>>({});
	const [discarding, setDiscarding] = useState<GitFileDiff | null>(null);
	const [busy, setBusy] = useState(false);
	const comments = useComments(state => state.byProject[projectPath] ?? NO_COMMENTS);
	const onEditStart = useCallback((id: string, text: string) => {
		if (!(id in commentEditTextRef.current)) commentEditTextRef.current[id] = text;
		setEditingCommentIds(prev => (id in prev ? prev : { ...prev, [id]: true }));
	}, []);
	const onEditChange = useCallback((id: string, text: string) => {
		commentEditTextRef.current[id] = text;
	}, []);
	const readEditText = useCallback((id: string, fallback: string) => commentEditTextRef.current[id] ?? fallback, []);
	const onEditDone = useCallback((id: string) => {
		delete commentEditTextRef.current[id];
		setEditingCommentIds(prev => {
			if (!(id in prev)) return prev;
			const next = { ...prev };
			delete next[id];
			return next;
		});
	}, []);
	const sections = useRef(new Map<string, HTMLElement>());
	const registerSection = useCallback((path: string, element: HTMLElement | null) => {
		if (element) sections.current.set(path, element);
		else sections.current.delete(path);
	}, []);
	const commentsByPath = useMemo(() => {
		if (commit || comments.length === 0) return EMPTY_COMMENTS_BY_PATH;
		const map = new Map<string, LineComment[]>();
		for (const comment of comments) {
			let list = map.get(comment.path);
			if (!list) {
				list = [];
				map.set(comment.path, list);
			}
			list.push(comment);
		}
		return map;
	}, [commit, comments]);
	const editsByPath = useMemo(() => {
		if (commit) return EMPTY_EDITS_BY_PATH;
		const ids = Object.keys(editingCommentIds);
		if (ids.length === 0) return EMPTY_EDITS_BY_PATH;
		const pathById = new Map<string, string>();
		for (const comment of comments) pathById.set(comment.id, comment.path);
		const map = new Map<string, Record<string, true>>();
		for (const id of ids) {
			const path = pathById.get(id);
			if (!path) continue;
			let rec = map.get(path);
			if (!rec) {
				rec = {};
				map.set(path, rec);
			}
			rec[id] = true;
		}
		return map;
	}, [commit, comments, editingCommentIds]);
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
		closeDraft();
		commentEditTextRef.current = {};
		setEditingCommentIds({});
		setCommit(next);
	};
	useEffect(() => {
		if (diff && commit) backButton.current?.focus();
	}, [diff, commit]);
	const history = <CommitHistory state={historyState} focusOnMount={focusHistory} onFocusRestored={() => setFocusHistory(false)} onSelect={chooseCommit} />;

	const sendComments = async () => {
		// Read the store, not the render closure: ⌘↵ in a comment box saves that comment first.
		const pending = useComments.getState().byProject[projectPath] ?? NO_COMMENTS;
		if (pending.length === 0 || busy) return;
		const target = await chatFor(session, projectPath);
		if (!target) return;
		setBusy(true);
		try {
			await target.send(composeReviewMessage(pending));
			useComments.getState().clear(projectPath);
			closeDraft();
			commentEditTextRef.current = {};
			setEditingCommentIds({});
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
				actions={<>
					{commit && <Button size="sm" variant="ghost" icon={<ArrowLeft />} onClick={() => chooseCommit(null)}>{t("diff.backToChanges")}</Button>}
					<Button size="sm" variant="secondary" onClick={() => { loaded.current = -1; refreshGit(projectPath); }}>
						{t("diff.reload")}
					</Button>
				</>}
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
			{commit && <div className="shrink-0 border-b border-border px-3 py-3">
				<Button ref={backButton} size="sm" variant="ghost" icon={<ArrowLeft />} onClick={() => chooseCommit(null)}>{t("diff.backToChanges")}</Button>
				<div tabIndex={0} role="region" aria-label={t("diff.commitDetails")} className="mt-2 max-h-40 overflow-y-auto [overflow-wrap:anywhere]">
					<h3 className="text-sm font-semibold text-fg">{commit.subject || t("diff.untitledCommit")}</h3>
					<p className="mt-1 text-xs text-fg-muted"><span className="font-mono">{commit.shortSha}</span> · {commit.author} · {t("diff.readOnly")}</p>
					{commit.body && <p className="mt-2 whitespace-pre-wrap text-sm text-fg-muted">{commit.body}</p>}
				</div>
			</div>}
			<PaneToolbar>
				<IconButton
					size="sm"
					label={listOpen ? t("diff.hideList") : t("diff.showList")}
					icon={<SidebarSimple />}
					onClick={() => setListOpen(!listOpen)}
				/>
				<nav aria-label={t("diff.breadcrumb")} className="min-w-0 flex-1 truncate font-mono text-xs text-fg-muted">
					{selectedPath &&
						display(selectedPath)
							.split("/")
							.map((part, index, parts) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: path segments
								<span key={index} className={index === parts.length - 1 ? "text-fg" : undefined}>
									{part}
									{index < parts.length - 1 && <span className="px-0.5 text-fg-faint">/</span>}
								</span>
							))}
				</nav>
				{!commit && reviewButton}
			</PaneToolbar>
			<div className="flex min-h-0 flex-1">
				<AnimatePresence initial={false}>
					{listOpen && (
						<motion.ul
							key="file-list"
							aria-label={t("diff.fileList")}
							initial={{ opacity: 0, x: -12 }}
							animate={{ opacity: 1, x: 0 }}
							exit={{ opacity: 0, x: -12, transition: { duration: duration.fast, ease: "easeIn" } }}
							transition={{ x: spring.snappy, opacity: { duration: duration.base, ease: ease.outQuart } }}
							className="w-[min(40%,11rem)] shrink-0 overflow-y-auto border-r border-border bg-panel py-1"
						>
							<AnimatePresence initial={false}>
								{(() => {
									let fileListLayoutKey = "";
									for (const file of files) fileListLayoutKey += `${file.path}\0`;
									return files.map(file => {
										const kind = (!commit && statusByPath.get(file.path)?.kind) || (file.untracked ? "untracked" : file.kind);
										const active = file.path === selectedPath;
										return (
											<motion.li
												key={file.path}
												layout={reduced ? false : "position"}
												layoutDependency={fileListLayoutKey}
												{...listRowMotion}
											>
											<button
												type="button"
												data-context-path={commit ? undefined : `${diff?.root ?? projectPath}/${file.path}`}
												data-context-changes={commit ? undefined : ""}
												title={display(file.path)}
												aria-current={active ? "true" : undefined}
												onClick={() => jumpTo(file.path)}
												className={cn(
													"relative flex h-7 w-full items-center gap-1.5 px-2 text-left text-sm",
													active ? "text-fg" : "text-fg-muted hover:bg-hover hover:text-fg",
													focusRingInset,
												)}
											>
												{active && (
													<motion.span aria-hidden layoutId={`${listId}-selected`} transition={spring.snappy} className="absolute inset-0 bg-selected" />
												)}
												<span className={cn("relative w-3 shrink-0 font-mono text-xs font-semibold", KIND_TONE[kind])} title={t(`diff.kind.${kind}`)}>
													{KIND_LETTER[kind]}
												</span>
												<span className="sr-only">{t(`diff.kind.${kind}`)}</span>
												<span className="relative min-w-0 flex-1 truncate">{baseName(file.path)}</span>
											</button>
										</motion.li>
									);
									});
								})()}
							</AnimatePresence>
						</motion.ul>
					)}
				</AnimatePresence>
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
						commentEditTextRef.current = {};
						setEditingCommentIds({});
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
		return <div className="min-h-0 flex-1 overflow-y-auto">
			<EmptyState icon={<GitDiffIcon />} title={t("diff.emptyTitle")} body={t("diff.empty")} />
			{history}
		</div>;
	}
	return (
		<PresenceSwap swapKey={commit?.sha ?? "working"} className="flex min-h-0 flex-1 flex-col">
			{view}
		</PresenceSwap>
	);
}
