import { ArrowBendDownRight, CaretRight, ChatCircleText, Minus } from "@phosphor-icons/react";
import type { TspBtwAsideNote } from "@shared/tsp/btw-aside";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApp } from "../../state/app";
import { usePresentationClaim } from "../../state/tsp/presentation-claims";
import { Markdown } from "../../transcript/Markdown";
import { cn, Spinner, toast } from "../../ui";
import { focusRing } from "../../ui/styles";
import { cardClass } from "./NoticeRow";
import type { PlacedBtwAside } from "./btwAsides";

function asideNoteToneClass(note: TspBtwAsideNote | null): string {
	return note?.tone === "error"
		? "text-err"
		: note?.tone === "success"
			? "text-ok"
			: note?.tone === "warning"
				? "text-warn"
				: "text-fg-faint";
}

function BtwAsideTurnContent({
	question,
	answer,
	request,
	error,
	note,
	requestLabel,
	followUp,
}: {
	question: string | null;
	answer: string;
	request: string | null;
	error: string | null;
	note: TspBtwAsideNote | null;
	requestLabel: string;
	followUp: boolean;
}): ReactNode {
	return (
		<div className={cn(followUp && "mt-2.5 border-t border-border pt-2")}>
			{question && (
				<div className="selectable flex flex-wrap items-baseline gap-x-2 gap-y-0.5 pl-6 text-sm text-fg-muted">
					<span className="min-w-0 font-medium [overflow-wrap:anywhere]">{question}</span>
					{note && <span className={cn("shrink-0 text-xs", asideNoteToneClass(note))}>{note.text}</span>}
				</div>
			)}
			{answer && (
				<div className="selectable mt-1.5 pl-6">
					<Markdown text={answer} />
				</div>
			)}
			{request && (
				<div
					className="selectable mt-2 flex items-start gap-1.5 pl-6 text-sm text-fg-muted"
					aria-label={requestLabel}
				>
					<ArrowBendDownRight className="mt-0.5 size-3.5 shrink-0 text-accent" aria-hidden />
					<span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{request}</span>
				</div>
			)}
			{error && (
				<p className="selectable mt-1.5 pl-6 text-sm whitespace-pre-wrap [overflow-wrap:anywhere] text-err">
					{error}
				</p>
			)}
			{!question && note && (
				<p className={cn("mt-1.5 pl-6 text-xs", asideNoteToneClass(note))}>{note.text}</p>
			)}
		</div>
	);
}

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
	const toggleAction = card.toggleAction;
	const canToggle = !readOnly && card.toggleNodeId !== null && toggleAction !== null;
	const handleToggle = () => {
		if (!canToggle || !card.toggleNodeId || !toggleAction || togglingRef.current) return;
		togglingRef.current = true;
		setToggling(true);
		void window.vomp
			.invoke(
				"host:tsp-event",
				item.target.hostId,
				item.generation,
				{ ev: "action", sf: card.surfaceId, id: card.toggleNodeId, act: toggleAction },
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
	const noteToneClass = asideNoteToneClass(card.note);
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
				{card.turns && card.turns.length > 0 ? (
					<>
						{card.turns.map((turn, index) => (
							<BtwAsideTurnContent
								key={index}
								question={turn.question}
								answer={turn.answer}
								request={turn.request}
								error={turn.error}
								note={turn.note}
								requestLabel={t("btwAside.requestLabel")}
								followUp={index > 0}
							/>
						))}
						{card.note && (
							<p className={cn("mt-1.5 pl-6 text-xs", noteToneClass)}>{card.note.text}</p>
						)}
					</>
				) : (
					<BtwAsideTurnContent
						question={null}
						answer={card.answer}
						request={card.request}
						error={card.error}
						note={card.note}
						requestLabel={t("btwAside.requestLabel")}
						followUp={false}
					/>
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
