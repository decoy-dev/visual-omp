import { ArrowBendDownRight, CaretRight, ChatCircleText, Minus } from "@phosphor-icons/react";
import { TSP_ACTIONS } from "@shared/tsp/constants";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApp } from "../../state/app";
import { usePresentationClaim } from "../../state/tsp/presentation-claims";
import { Markdown } from "../../transcript/Markdown";
import { cn, Spinner, toast } from "../../ui";
import { focusRing } from "../../ui/styles";
import { cardClass } from "./NoticeRow";
import type { PlacedBtwAside } from "./btwAsides";

function BtwAsideCardView({ item, active, readOnly }: { item: PlacedBtwAside; active: boolean; readOnly: boolean }): ReactNode {
	const { t } = useTranslation("chat");
	usePresentationClaim(item.target, active, true);
	const { card } = item;
	const [toggling, setToggling] = useState(false);
	const togglingRef = useRef(false);
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);
	const canToggle = !readOnly && card.toggleNodeId !== null;
	const handleToggle = () => {
		if (!canToggle || !card.toggleNodeId || togglingRef.current) return;
		togglingRef.current = true;
		setToggling(true);
		void window.vomp
			.invoke(
				"host:tsp-event",
				item.target.hostId,
				item.generation,
				{ ev: "action", sf: card.surfaceId, id: card.toggleNodeId, act: TSP_ACTIONS.asideToggle },
				item.target.epoch,
			)
			.catch((error: unknown) => {
				if (mountedRef.current) {
					toast({
						tone: "err",
						message: t("btwAside.toggleFailed"),
						description: error instanceof Error ? error.message : String(error),
					});
				}
			})
			.finally(() => {
				togglingRef.current = false;
				if (mountedRef.current) setToggling(false);
			});
	};
	const noteToneClass =
		card.note?.tone === "error"
			? "text-err"
			: card.note?.tone === "success"
				? "text-ok"
				: card.note?.tone === "warning"
					? "text-warn"
					: "text-fg-faint";
	const borderClass = card.passed ? "border-ok/35" : "border-accent/35";
	if (card.folded) {
		const headerContent = (
			<>
				<CaretRight className="size-3.5 shrink-0 text-fg-faint" aria-hidden />
				<ChatCircleText
					className={cn("size-4 shrink-0", card.passed ? "text-ok" : "text-accent")}
					aria-hidden
				/>
				<span className="shrink-0 text-md font-medium text-fg">{t("btwAside.title")}</span>
				{card.question && (
					<span className="min-w-0 flex-1 truncate text-sm text-fg-muted">{card.question}</span>
				)}
				{card.running && (
					<Spinner size={12} className={cn("shrink-0", !card.question && "ml-auto")} label={t("btwAside.answering")} />
				)}
				{card.note && (
					<span className={cn("shrink-0 text-xs", !card.question && !card.running && "ml-auto", noteToneClass)}>{card.note.text}</span>
				)}
			</>
		);
		return (
			<div data-row data-btw-aside="folded">
				<div className={cn(cardClass, borderClass)}>
					{canToggle ? (
						<button
							type="button"
							aria-expanded={false}
							title={t("btwAside.expand")}
							disabled={toggling}
							onClick={handleToggle}
							className={cn(
								"-mx-1 flex w-[calc(100%+0.5rem)] min-w-0 items-center gap-2 rounded-md px-1 py-0.5 text-left transition-colors duration-(--dur-fast) hover:bg-hover disabled:opacity-60",
								focusRing,
							)}
						>
							{headerContent}
						</button>
					) : (
						<div className="flex min-w-0 items-center gap-2">{headerContent}</div>
					)}
					{card.request && (
						<div
							className="selectable mt-1.5 flex items-start gap-1.5 pl-6 text-sm text-fg-muted"
							aria-label={t("btwAside.requestLabel")}
						>
							<ArrowBendDownRight className="mt-0.5 size-3.5 shrink-0 text-accent" aria-hidden />
							<span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{card.request}</span>
						</div>
					)}
				</div>
			</div>
		);
	}
	return (
		<div data-row data-btw-aside="open">
			<div className={cn(cardClass, borderClass)}>
				<div className="flex min-w-0 items-center gap-2">
					<ChatCircleText
						className={cn("size-4 shrink-0", card.passed ? "text-ok" : "text-accent")}
						aria-hidden
					/>
					<span className="shrink-0 text-md font-medium text-fg">{t("btwAside.title")}</span>
					{card.question && (
						<span className="min-w-0 flex-1 truncate text-sm text-fg-muted">{card.question}</span>
					)}
					{card.running && (
						<Spinner size={12} className={cn("shrink-0", !card.question && "ml-auto")} label={t("btwAside.answering")} />
					)}
					{canToggle && (
						<button
							type="button"
							aria-expanded={true}
							aria-label={t("btwAside.minimize")}
							title={t("btwAside.minimize")}
							disabled={toggling}
							onClick={handleToggle}
							className={cn(
								!card.question && !card.running && "ml-auto",
								"inline-flex size-6 shrink-0 items-center justify-center rounded-md text-fg-faint transition-colors duration-(--dur-fast) hover:bg-hover hover:text-fg disabled:opacity-60",
								focusRing,
							)}
						>
							<Minus className="size-3.5" aria-hidden />
						</button>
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
	readOnly = false,
}: {
	item: PlacedBtwAside;
	tabId: string;
	hidden: boolean;
	readOnly?: boolean;
}): ReactNode {
	const covered = useApp(state => state.terminalTabId === tabId);
	return <BtwAsideCardView item={item} active={!hidden && !covered} readOnly={readOnly} />;
}

export function BtwAsideRows({
	items,
	tabId,
	hidden,
	readOnly = false,
}: {
	items: readonly PlacedBtwAside[];
	tabId: string;
	hidden: boolean;
	readOnly?: boolean;
}): ReactNode {
	const covered = useApp(state => state.terminalTabId === tabId);
	return items.map(item => (
		<BtwAsideCardView key={JSON.stringify(item.target)} item={item} active={!hidden && !covered} readOnly={readOnly} />
	));
}
