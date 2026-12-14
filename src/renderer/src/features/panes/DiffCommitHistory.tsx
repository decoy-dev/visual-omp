import type { GitFileDiff, GitFileStatus, GitLogCommit } from "@shared/contracts/git";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useNow } from "../../shell/hooks";
import { Button, cn, duration, ease, Spinner, spring } from "../../ui";
import { focusRingInset } from "../../ui/styles";
import type { CommitHistoryState } from "./commit-history";
import { listRowMotion } from "./common";
import { baseName, KIND_LETTER, KIND_TONE } from "./DiffHunk";

/** History remains below working changes, with independent loading and recovery. */
export function CommitHistory({
	state,
	focusOnMount,
	onFocusRestored,
	onSelect,
}: {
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
			<h3 ref={heading} tabIndex={-1} className="mb-2 px-3 text-sm font-semibold text-fg">
				{t("diff.history")}
			</h3>
			<ul
				aria-label={t("diff.history")}
				onKeyDown={event => {
					if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
					const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
					const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
					const next =
						event.key === "Home"
							? 0
							: event.key === "End"
								? buttons.length - 1
								: Math.max(0, Math.min(buttons.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
					if (buttons[next]) {
						event.preventDefault();
						buttons[next].focus();
					}
				}}
			>
				{commits.map(commit => (
					<li key={commit.sha}>
						<button
							type="button"
							onClick={() => onSelect(commit)}
							title={commit.subject}
							className={cn("block w-full px-3 py-2 text-left hover:bg-hover", focusRingInset)}
						>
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
								<time dateTime={commit.authorDate} title={new Date(commit.authorDate).toLocaleString(i18n.language)} className="shrink-0">
									{relative(commit.authorDate)}
								</time>
							</span>
						</button>
					</li>
				))}
			</ul>
			{!loading && !error && commits.length === 0 && <p className="px-3 text-sm text-fg-muted">{t("diff.noCommits")}</p>}
			{error && (
				<div className="px-3 py-2" role="alert">
					<p className="mb-2 text-sm text-err">{t("diff.historyFailed")}</p>
					<p className="mb-2 break-words text-xs text-fg-muted">{error}</p>
					<Button size="sm" variant="secondary" onClick={retry}>
						{t("diff.reloadHistory")}
					</Button>
				</div>
			)}
			{loading ? (
				<div role="status" className="flex items-center gap-2 px-3 py-2 text-sm text-fg-muted">
					<Spinner />
					{t("diff.loadingHistory")}
				</div>
			) : (
				hasMore &&
				!error && (
					<div className="px-3 pt-2">
						<Button size="sm" variant="secondary" onClick={() => void more()}>
							{t("diff.showMore")}
						</Button>
					</div>
				)
			)}
		</section>
	);
}

export function DiffBreadcrumb({ path }: { path: string | null }) {
	const { t } = useTranslation("panes");
	return (
		<nav aria-label={t("diff.breadcrumb")} className="min-w-0 flex-1 truncate font-mono text-xs text-fg-muted">
			{path &&
				path.split("/").map((part, index, parts) => (
					<span key={parts.slice(0, index + 1).join("/")} className={index === parts.length - 1 ? "text-fg" : undefined}>
						{part}
						{index < parts.length - 1 && <span className="px-0.5 text-fg-faint">/</span>}
					</span>
				))}
		</nav>
	);
}

export function DiffFileListSidebar({
	open,
	files,
	commit,
	statusByPath,
	selectedPath,
	rootPath,
	listId,
	reduced,
	display,
	onJumpTo,
}: {
	open: boolean;
	files: readonly GitFileDiff[];
	commit: GitLogCommit | null;
	statusByPath: ReadonlyMap<string, GitFileStatus>;
	selectedPath: string | null;
	rootPath: string;
	listId: string;
	reduced: boolean;
	display(path: string): string;
	onJumpTo(path: string): void;
}) {
	const { t } = useTranslation("panes");
	let fileListLayoutKey = "";
	for (const file of files) fileListLayoutKey += `${file.path}\0`;

	return (
		<AnimatePresence initial={false}>
			{open && (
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
						{files.map(file => {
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
										data-context-path={commit ? undefined : `${rootPath}/${file.path}`}
										data-context-changes={commit ? undefined : ""}
										title={display(file.path)}
										aria-current={active ? "true" : undefined}
										onClick={() => onJumpTo(file.path)}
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
						})}
					</AnimatePresence>
				</motion.ul>
			)}
		</AnimatePresence>
	);
}
