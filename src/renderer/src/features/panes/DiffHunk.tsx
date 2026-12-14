import { Plus } from "@phosphor-icons/react";
import type { GitDiffHunk, GitDiffLine, GitFileStatus } from "@shared/contracts/git";
import { memo, type RefObject, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { cn, Rise } from "../../ui";
import { focusRingInset } from "../../ui/styles";
import type { LineComment } from "./comments";
import { CommentEditor, type Draft, SavedComment, useComments } from "./diffComments";
import { SYN_CLASS, type SynToken, tokenizeLines } from "./highlight";
import { hunkEmphasis, type Range } from "./inline-diff";
import { useVirtualLines } from "./virtualLines";

/** Lines rendered per file before a "Show all" button (keeps huge generated diffs responsive). */
export const LINE_BUDGET = 1500;
const HUNK_VIRTUAL_THRESHOLD = 150;
export const MOD_KEY = window.vomp?.platform === "darwin" ? "⌘" : "Ctrl+";

export interface Segment {
	role: SynToken["role"];
	text: string;
	emphasis: boolean;
	offset: number;
}

/** Split syntax tokens at emphasis range boundaries. */
function segments(tokens: readonly SynToken[], ranges: readonly Range[] | undefined): Segment[] {
	const out: Segment[] = [];
	let offset = 0;
	if (!ranges?.length) {
		for (const token of tokens) {
			if (token.text.length === 0) continue;
			out.push({ ...token, emphasis: false, offset });
			offset += token.text.length;
		}
		return out;
	}
	for (const token of tokens) {
		let start = 0;
		while (start < token.text.length) {
			const at = offset + start;
			const inside = ranges.find(([a, b]) => at >= a && at < b);
			const nextEdge = inside
				? inside[1]
				: Math.min(...ranges.map(([a]) => a).filter(a => a > at), offset + token.text.length);
			const end = Math.min(token.text.length, nextEdge - offset);
			out.push({ role: token.role, text: token.text.slice(start, end), emphasis: inside !== undefined, offset: at });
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

export const KIND_LETTER: Record<GitFileStatus["kind"], string> = {
	modified: "M",
	added: "A",
	deleted: "D",
	renamed: "R",
	copied: "C",
	typechange: "T",
	untracked: "U",
	conflicted: "!",
};
export const KIND_TONE: Record<GitFileStatus["kind"], string> = {
	modified: "text-warn",
	added: "text-diff-add-text",
	untracked: "text-diff-add-text",
	deleted: "text-diff-del-text",
	renamed: "text-fg",
	copied: "text-fg",
	typechange: "text-fg-muted",
	conflicted: "text-err",
};

export function baseName(path: string): string {
	return path.slice(path.lastIndexOf("/") + 1);
}

export function hunkHasLine(hunk: GitDiffHunk, target: Draft): boolean {
	for (const line of hunk.lines) {
		const side = line.kind === "del" ? "old" : "new";
		const number = side === "old" ? line.oldLine : line.newLine;
		if (number === target.line && side === target.side) return true;
	}
	return false;
}

export const Hunk = memo(function Hunk({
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
	scrollContainerRef,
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
	scrollContainerRef?: RefObject<HTMLDivElement | null>;
}) {
	const { t } = useTranslation("panes");
	const lines = useMemo(() => hunk.lines.slice(0, limit), [hunk, limit]);
	const tokens = useMemo(() => tokenizeLines(lines.map(line => line.text), lang), [lines, lang]);
	const emphasis = useMemo(() => hunkEmphasis(lines), [lines]);
	const bodyRef = useRef<HTMLDivElement>(null);
	const hasActiveEditor =
		(draft !== null &&
			draft.path === path &&
			lines.some(line => {
				const side = line.kind === "del" ? "old" : "new";
				const number = side === "old" ? line.oldLine : line.newLine;
				return number === draft.line && side === draft.side;
			})) ||
		Object.keys(editingComments).some(id => comments.some(comment => comment.id === id));
	const virtual = useVirtualLines(scrollContainerRef, bodyRef, lines.length, {
		threshold: HUNK_VIRTUAL_THRESHOLD,
		disabled: hasActiveEditor,
	});
	const visibleLines = virtual.virtualized ? lines.slice(virtual.start, virtual.end) : lines;
	return (
		<>
			<div className="flex h-6 items-center bg-diff-hunk-bg px-3 font-mono text-xs text-diff-hunk-text">
				<span className="truncate">
					@@ −{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
					{hunk.section && <span className="ml-2 text-fg-faint">{hunk.section}</span>}
				</span>
			</div>
			<div ref={bodyRef}>
				{virtual.topPx > 0 && <div aria-hidden style={{ height: virtual.topPx }} />}
				{visibleLines.map((line, offset) => {
					const index = virtual.start + offset;
					const side = line.kind === "del" ? "old" : "new";
					const number = side === "old" ? line.oldLine : line.newLine;
					const lineComments = number === null ? [] : comments.filter(c => c.line === number && c.side === side);
					const drafting = draft !== null && draft.path === path && draft.line === number && draft.side === side;
					const commentLabel = t("diff.commentOnLine", { line: number });
					return (
						<div key={`${hunk.header}:${index}`} data-vline={index}>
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
									{segments(tokens[index] ?? [], emphasis.get(index)).map(segment => (
										<span
											key={segment.offset}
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
				{virtual.bottomPx > 0 && <div aria-hidden style={{ height: virtual.bottomPx }} />}
			</div>
		</>
	);
});
