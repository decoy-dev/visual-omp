/**
 * Compact keyboard-first Find bar anchored at the top of the transcript column.
 * Searches all in-memory entries (past the rendered tail window) with All / Prompts / Tools filtering.
 */
import { ArrowDown, ArrowUp, MagnifyingGlass, X } from "@phosphor-icons/react";
import { type KeyboardEvent, type ReactNode, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { IconButton, Segmented } from "../../ui";
import type { FindFilter } from "./find";

export interface TranscriptFindBarProps {
	query: string;
	onQueryChange: (value: string) => void;
	filter: FindFilter;
	onFilterChange: (filter: FindFilter) => void;
	matchCount: number;
	/** Zero-based index of the active match, or -1 when there are no matches. */
	activeIndex: number;
	onPrevious: () => void;
	onNext: () => void;
	onClose: () => void;
	/** Monotonic counter incremented when Cmd/Ctrl+F is triggered again while already open. */
	focusNonce: number;
}

export function TranscriptFindBar({
	query,
	onQueryChange,
	filter,
	onFilterChange,
	matchCount,
	activeIndex,
	onPrevious,
	onNext,
	onClose,
	focusNonce,
}: TranscriptFindBarProps): ReactNode {
	const { t } = useTranslation("chat");
	const inputRef = useRef<HTMLInputElement | null>(null);

	useEffect(() => {
		const input = inputRef.current;
		if (!input) return;
		input.focus();
		input.select();
	}, [focusNonce]);

	const hasQuery = query.trim().length > 0;
	const showStatus = hasQuery || filter !== "all";
	const statusText = !showStatus
		? ""
		: matchCount === 0
			? filter === "prompts" && !hasQuery
				? t("find.noPrompts")
				: filter === "tools" && !hasQuery
					? t("find.noTools")
					: t("find.noMatches")
			: t("find.count", { current: activeIndex + 1, total: matchCount });

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.nativeEvent.isComposing) return;
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			onClose();
			return;
		}
		if (event.key === "Enter" && event.target === inputRef.current) {
			event.preventDefault();
			if (event.shiftKey) onPrevious();
			else onNext();
			return;
		}
		const mod = window.vomp.platform === "darwin" ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
		if (mod && !event.altKey && event.code === "KeyG") {
			event.preventDefault();
			if (event.shiftKey) onPrevious();
			else onNext();
		}
	};

	return (
		<div
			role="search"
			aria-label={t("find.barLabel")}
			data-transcript-find
			onKeyDown={onKeyDown}
			className="relative z-10 border-b border-border bg-panel"
		>
			<div className="mx-auto flex w-full max-w-(--chat-max) flex-wrap items-center gap-2 px-6 py-2">
				<div className="flex min-w-44 flex-1 items-center gap-1.5 rounded-md border border-border bg-bg px-2.5 focus-within:border-ring">
					<MagnifyingGlass className="size-3.5 shrink-0 text-fg-faint" aria-hidden />
					<input
						ref={inputRef}
						type="search"
						value={query}
						onChange={event => onQueryChange(event.currentTarget.value)}
						placeholder={t(filter === "prompts" ? "find.placeholderPrompts" : filter === "tools" ? "find.placeholderTools" : "find.placeholder")}
						aria-label={t("find.inputLabel")}
						spellCheck={false}
						className="h-7 min-w-0 flex-1 bg-transparent text-sm text-fg placeholder:text-fg-faint focus:outline-none [&::-webkit-search-cancel-button]:hidden"
					/>
					{hasQuery && (
						<button
							type="button"
							aria-label={t("find.clear")}
							onClick={() => {
								onQueryChange("");
								inputRef.current?.focus();
							}}
							className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-fg-faint outline-none hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-ring"
						>
							<X className="size-3" aria-hidden />
						</button>
					)}
				</div>
				<Segmented<FindFilter>
					size="sm"
					indicatorMotion={false}
					aria-label={t("find.filterLabel")}
					value={filter}
					onValueChange={onFilterChange}
					options={[
						{ value: "all", label: t("find.filters.all") },
						{ value: "prompts", label: t("find.filters.prompts") },
						{ value: "tools", label: t("find.filters.tools") },
					]}
				/>
				<span
					role="status"
					aria-live="polite"
					className="min-w-16 text-right text-xs text-fg-faint tabular-nums"
				>
					{statusText}
				</span>
				<div className="flex items-center gap-0.5">
					<IconButton
						label={t("find.previous")}
						icon={<ArrowUp />}
						size="sm"
						disabled={matchCount === 0}
						onClick={onPrevious}
					/>
					<IconButton
						label={t("find.next")}
						icon={<ArrowDown />}
						size="sm"
						disabled={matchCount === 0}
						onClick={onNext}
					/>
					<IconButton
						label={t("find.close")}
						icon={<X />}
						size="sm"
						onClick={onClose}
					/>
				</div>
			</div>
		</div>
	);
}
