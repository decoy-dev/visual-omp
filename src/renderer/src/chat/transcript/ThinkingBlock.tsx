import { CaretRight } from "@phosphor-icons/react";
import { Fragment, type ReactNode, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { fmtDuration } from "../../collab/lib/format";
import { ColorText } from "../../transcript/ColorText";
import { cn, Expand } from "../../ui";
import type { FindRevealTarget } from "./find";
import { type Playout, revealedPrefix, useRevealed } from "./pace";
import { thoughtKey, ThoughtChoices, thoughtOpen } from "./thoughtChoices";
import { TranscriptTime, type TranscriptTimestamp } from "./TranscriptTime";
import type { BlockRef } from "./turns";

const NO_THOUGHT_CHOICES = new ThoughtChoices();

/** The headlines of a thought that holds nothing else. */
export interface ThinkingHeadlines {
	/** Each headline's words, in order; empty while the first one has only typed its opening `**`. */
	readonly titles: readonly string[];
	/** The last title's closing `**` has not arrived. */
	readonly open: boolean;
}

/** One source thinking block inside a merged run of consecutive headline thoughts. */
export interface ThinkingHeadlinePart {
	readonly index: number;
	readonly text: string;
	readonly headlines: ThinkingHeadlines;
}

/**
 * The headlines of display text made only of bold one-line paragraphs (OpenAI reasoning summaries:
 * `**Checking the cache**`), or undefined once any line says something else. The last line may be
 * cut anywhere, so every streamed prefix of a headline-only thought is headline-only too.
 */
export function thinkingHeadlines(text: string): ThinkingHeadlines | undefined {
	const titles: string[] = [];
	let open = false;
	let cut = false;
	for (let at = 0; at < text.length;) {
		const end = text.indexOf("\n", at);
		const line = text.slice(at, end === -1 ? text.length : end).trim();
		at = end === -1 ? text.length : end + 1;
		if (!line) continue;
		if (cut) return undefined;
		if (line === "*" || line === "**") {
			cut = true;
			continue;
		}
		if (!/^\*\*[^\s*]/.test(line)) return undefined;
		const closed = line.length > 4 && line.endsWith("**");
		const words = closed ? line.slice(2, -2).replace(/[\s.…]+$/u, "") : line.slice(2).replace(/\*$/, "").trimEnd();
		if (words.includes("**")) return undefined;
		cut = open = !closed;
		if (words) titles.push(words);
	}
	return cut || titles.length > 0 ? { titles, open } : undefined;
}

function renderHeadlineParagraph(titles: readonly string[], open: boolean, streaming: boolean): ReactNode {
	if (titles.length === 0) return null;
	const last = titles.length - 1;
	return (
		<p data-thinking-headlines="" className="m-0 whitespace-normal leading-relaxed">
			{titles.map((title, i) => {
				const active = streaming && i === last;
				return (
					<Fragment key={i}>
						{i > 0 && " "}
						{active ? (
							<strong data-thinking-headline-active="" className="font-medium text-fg">
								{title}
								{open ? "" : "..."}
							</strong>
						) : (
							<span>{title}...</span>
						)}
					</Fragment>
				);
			})}
		</p>
	);
}

function MergedHeadlineParagraph({
	parts,
	playout,
	streaming,
}: {
	parts: readonly ThinkingHeadlinePart[];
	playout: Playout;
	streaming: boolean;
}): ReactNode {
	useSyncExternalStore(
		playout.subscribe,
		() => playout.revision,
		() => "done",
	);
	const titles: string[] = [];
	let open = false;
	for (const part of parts) {
		const visible = Math.min(part.text.length, Math.floor(playout.visible(part.index)));
		if (visible < 0) break;
		if (visible >= part.text.length) {
			titles.push(...part.headlines.titles);
			open = part.headlines.open;
		} else {
			const partial = thinkingHeadlines(revealedPrefix(part.text, visible));
			if (partial) {
				titles.push(...partial.titles);
				open = partial.open;
			}
			break;
		}
	}
	return renderHeadlineParagraph(titles, open, streaming);
}

/** The reader's thought choices (`thoughtChoices.ts`); the component re-renders when one changes. */
export function useThoughtChoices(store: ThoughtChoices | undefined): ReadonlyMap<string, boolean> {
	const source = store ?? NO_THOUGHT_CHOICES;
	return useSyncExternalStore(source.subscribe, source.snapshot);
}

export function ThinkingBlock({
	text,
	playout = null,
	index = 0,
	redacted,
	duration: durationMs,
	open,
	localToggle = false,
	forceOpen = false,
	forceOpenNonce = 0,
	findActive = false,
	thoughtId,
	onToggle,
	timestamp,
	inlineActions,
	headlines,
	headlineParts,
	streaming = false,
}: {
	text: string;
	/** The reply's reveal; the thought's shown prefix follows it without re-rendering the rest of the reply. */
	playout?: Playout | null;
	index?: number;
	redacted?: boolean;
	duration?: number;
	open: boolean;
	localToggle?: boolean;
	forceOpen?: boolean;
	forceOpenNonce?: number;
	findActive?: boolean;
	thoughtId?: string;
	onToggle?: () => void;
	timestamp?: TranscriptTimestamp;
	inlineActions?: ReactNode;
	/** Pre-parsed headlines when consecutive headline blocks are merged by the caller. */
	headlines?: ThinkingHeadlines;
	/** Source blocks inside a merged headline run for synchronized streaming playout. */
	headlineParts?: readonly ThinkingHeadlinePart[];
	/** Highlights the tail headline while the model is still streaming this thought. */
	streaming?: boolean;
}): ReactNode {
	const { t } = useTranslation("chat");
	const [localState, setLocalState] = useState<{ active: boolean; nonce: number; closed: boolean }>({
		active: localToggle,
		nonce: forceOpenNonce,
		closed: false,
	});
	if (localState.active !== localToggle || (forceOpen && localState.nonce !== forceOpenNonce)) {
		setLocalState({
			active: localToggle,
			nonce: forceOpenNonce,
			closed: forceOpen ? false : localToggle && localState.closed,
		});
	}
	const effectiveOpen = localToggle ? open && !localState.closed : open;
	const [forcedState, setForcedState] = useState<{ active: boolean; nonce: number; collapsed: boolean; wasForced: boolean }>({
		active: forceOpen,
		nonce: forceOpenNonce,
		collapsed: false,
		wasForced: false,
	});
	if (forcedState.active !== forceOpen || (forceOpen && forcedState.nonce !== forceOpenNonce)) {
		const previouslyForced = forcedState.active && !forcedState.collapsed && !effectiveOpen;
		setForcedState({ active: forceOpen, nonce: forceOpenNonce, collapsed: false, wasForced: !forceOpen && previouslyForced });
	}
	const shownOpen = effectiveOpen || (forceOpen && !forcedState.collapsed);
	const instant = !effectiveOpen && ((forceOpen && !forcedState.collapsed) || (!forceOpen && forcedState.wasForced));
	const handleToggle = () => {
		if (shownOpen) {
			setForcedState({ active: forceOpen, nonce: forceOpenNonce, collapsed: forceOpen, wasForced: false });
			if (localToggle) {
				if (effectiveOpen) setLocalState({ active: true, nonce: forceOpenNonce, closed: true });
			} else if (effectiveOpen) {
				onToggle?.();
			}
			return;
		}
		setForcedState({ active: forceOpen, nonce: forceOpenNonce, collapsed: false, wasForced: false });
		if (localToggle) setLocalState({ active: true, nonce: forceOpenNonce, closed: false });
		else onToggle?.();
	};
	const useMergedPlayout = Boolean(headlineParts && headlineParts.length > 1 && playout && shownOpen && !redacted);
	const shown = useRevealed(shownOpen && !useMergedPlayout ? playout : null, index, text.length);
	const timed = !redacted && typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0;
	const resolvedHeadlines = redacted ? undefined : (headlines ?? thinkingHeadlines(text));
	let body: ReactNode;
	if (resolvedHeadlines) {
		if (useMergedPlayout && headlineParts && playout) {
			body = <MergedHeadlineParagraph parts={headlineParts} playout={playout} streaming={streaming} />;
		} else if (shownOpen && playout !== null && shown < text.length) {
			const partial = thinkingHeadlines(revealedPrefix(text, shown));
			body = partial ? renderHeadlineParagraph(partial.titles, partial.open, streaming) : null;
		} else {
			body = renderHeadlineParagraph(resolvedHeadlines.titles, resolvedHeadlines.open, streaming);
		}
	} else {
		body = <ColorText text={revealedPrefix(text, shown)} />;
	}
	return (
		<div
			data-find-thought={thoughtId}
			data-find-match={findActive ? "active" : undefined}
			className={cn(findActive && "rounded-md bg-accent-muted/45 px-2 -mx-2 ring-1 ring-accent")}
		>
			<div className="group/action-row flex items-center gap-3">
				<button
					type="button"
					aria-expanded={shownOpen}
					onClick={handleToggle}
					className="-mx-2 flex h-7 items-center gap-1.5 rounded-md px-2 text-sm text-fg-faint outline-none transition-colors duration-(--dur-fast) hover:bg-hover hover:text-fg-muted group-hover/action-row:bg-hover group-hover/action-row:text-fg-muted group-has-[[data-actions-open]]/action-row:bg-hover group-has-[[data-actions-open]]/action-row:text-fg-muted focus-visible:outline-2 focus-visible:outline-ring"
				>
					<CaretRight className={cn("size-3.5 transition-[rotate] duration-(--dur) ease-(--ease-out)", shownOpen && "rotate-90")} aria-hidden />
					<span className={timed ? "tabular-nums" : undefined}>
						{redacted ? t("redactedThinking") : timed ? t("thoughtsFor", { elapsed: fmtDuration(durationMs) }) : t("thoughts")}
					</span>
					<TranscriptTime timestamp={timestamp} className="ml-1" inControl />
				</button>
				{inlineActions}
			</div>
			<Expand open={shownOpen && !redacted} instant={instant} className="selectable pt-1 pb-2 pl-5 text-sm whitespace-pre-wrap text-fg-muted">
				{body}
			</Expand>
		</div>
	);
}

/** A thought folded into a step group (Normal view): closed unless the reader opened it, here or before it moved in. */
export function GroupThought({ item, thoughts, findTarget }: { item: BlockRef; thoughts: ThoughtChoices | undefined; findTarget?: FindRevealTarget }): ReactNode {
	const choices = useThoughtChoices(thoughts);
	const block = item.block;
	if (block.type === "redactedThinking") return <ThinkingBlock text="" redacted open={false} timestamp={item.messageTime} />;
	if (block.type !== "thinking" || block.narration === true) return null;
	const key = thoughtKey(item.messageTime, item.index);
	const open = thoughtOpen("normal", choices.get(key), false);
	const targeted = findTarget?.thoughtKey === key;
	return (
		<ThinkingBlock
			text={block.thinking}
			duration={block.duration}
			thoughtId={key}
			open={open}
			forceOpen={targeted}
			forceOpenNonce={findTarget?.revealNonce}
			findActive={targeted}
			timestamp={item.messageTime}
			onToggle={() => thoughts?.toggle("normal", key, open)}
		/>
	);
}
