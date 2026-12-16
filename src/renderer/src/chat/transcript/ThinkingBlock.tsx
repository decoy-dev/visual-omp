import { CaretRight } from "@phosphor-icons/react";
import { type ReactNode, useState, useSyncExternalStore } from "react";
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
	const shown = useRevealed(shownOpen ? playout : null, index, text.length);
	const timed = !redacted && typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0;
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
				<ColorText text={revealedPrefix(text, shown)} />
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
