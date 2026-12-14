import { ChatCenteredDots, PencilSimple, Trash } from "@phosphor-icons/react";
import type { GitLogCommit } from "@shared/contracts/git";
import { type KeyboardEvent, useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { controllerFor, useApp } from "../../state/app";
import type { SessionController } from "../../state/session";
import { Button, IconButton, Rise, Textarea } from "../../ui";
import type { LineComment } from "./comments";

interface CommentsState {
	byProject: Record<string, LineComment[]>;
	add(project: string, comment: Omit<LineComment, "id">): void;
	update(project: string, id: string, text: string): void;
	remove(project: string, id: string): void;
	clear(project: string): void;
}

let commentSeq = 0;
export const useComments = create<CommentsState>(set => ({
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

export const NO_COMMENTS: LineComment[] = [];
export const EMPTY_EDITS: Readonly<Record<string, true>> = Object.freeze({});
export const EMPTY_COMMENTS_BY_PATH: ReadonlyMap<string, readonly LineComment[]> = new Map();
export const EMPTY_EDITS_BY_PATH: ReadonlyMap<string, Readonly<Record<string, true>>> = new Map();

export interface Draft {
	path: string;
	line: number;
	side: "new" | "old";
}

/** The focused chat, or a new one in this project. */
export async function chatFor(session: SessionController | null, projectPath: string): Promise<SessionController | null> {
	if (session) return session;
	return controllerFor(await useApp.getState().newChat(projectPath));
}

export function useDiffCommentsState(projectPath: string, commit: GitLogCommit | null) {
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
	const clearCommentUi = useCallback(() => {
		draftTextRef.current = "";
		setDraft(null);
		commentEditTextRef.current = {};
		setEditingCommentIds({});
	}, []);
	const clearCommentEdits = useCallback(() => {
		commentEditTextRef.current = {};
		setEditingCommentIds({});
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

	return {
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
	};
}

export function CommentEditor({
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
			// Enter saves; Shift+Enter is a new line; Cmd/Ctrl+Enter bubbles up to "send all".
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

export function SavedComment({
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
