import { ArrowBendDownRight, ChatCircleText } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useApp } from "../../state/app";
import { usePresentationClaim } from "../../state/tsp/presentation-claims";
import { Markdown } from "../../transcript/Markdown";
import { cn, Spinner } from "../../ui";
import { cardClass } from "./NoticeRow";
import type { PlacedBtwAside } from "./btwAsides";

function BtwAsideCardView({ item, active }: { item: PlacedBtwAside; active: boolean }): ReactNode {
	const { t } = useTranslation("chat");
	usePresentationClaim(item.target, active, true);
	const { card } = item;
	const noteToneClass =
		card.note?.tone === "success"
			? "text-ok"
			: card.note?.tone === "warning"
				? "text-warn"
				: "text-fg-faint";
	return (
		<div data-row data-btw-aside="">
			<div className={cn(cardClass, card.passed ? "border-ok/35" : "border-accent/35")}>
				<div className="flex min-w-0 items-center gap-2">
					<ChatCircleText
						className={cn("size-4 shrink-0", card.passed ? "text-ok" : "text-accent")}
						aria-hidden
					/>
					<span className="shrink-0 text-md font-medium text-fg">{t("btwAside.title")}</span>
					{card.question && (
						<span className="min-w-0 truncate text-sm text-fg-muted">{card.question}</span>
					)}
					{card.running && (
						<Spinner size={12} className="ml-auto" label={t("btwAside.answering")} />
					)}
				</div>
				{card.answer && (
					<div className="selectable mt-1.5 pl-6">
						<Markdown text={card.answer} />
					</div>
				)}
				{card.request && (
					<div
						className="selectable mt-2 flex items-start gap-1.5 pl-6 text-sm text-fg-muted"
						aria-label={t("btwAside.requestLabel")}
					>
						<ArrowBendDownRight className="mt-0.5 size-3.5 shrink-0 text-accent" aria-hidden />
						<span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{card.request}</span>
					</div>
				)}
				{card.error && (
					<p className="selectable mt-1.5 pl-6 text-sm whitespace-pre-wrap [overflow-wrap:anywhere] text-err">
						{card.error}
					</p>
				)}
				{card.note && (
					<p className={cn("mt-1.5 pl-6 text-xs", noteToneClass)}>{card.note.text}</p>
				)}
			</div>
		</div>
	);
}

export function BtwAsideRow({
	item,
	tabId,
	hidden,
}: {
	item: PlacedBtwAside;
	tabId: string;
	hidden: boolean;
}): ReactNode {
	const covered = useApp(state => state.terminalTabId === tabId);
	return <BtwAsideCardView item={item} active={!hidden && !covered} />;
}

export function BtwAsideRows({
	items,
	tabId,
	hidden,
}: {
	items: readonly PlacedBtwAside[];
	tabId: string;
	hidden: boolean;
}): ReactNode {
	const covered = useApp(state => state.terminalTabId === tabId);
	return items.map(item => (
		<BtwAsideCardView key={JSON.stringify(item.target)} item={item} active={!hidden && !covered} />
	));
}
