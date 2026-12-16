import { Gauge, Gear, Plus, Question, SortAscending } from "@phosphor-icons/react";
import { DEFAULT_SIDEBAR_SORT, type SidebarSort } from "@shared/ipc";
import { motion } from "motion/react";
import { type ReactNode, useCallback, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { getCommand } from "../registry/commands";
import { useApp } from "../state/app";
import { openHelp, openSettings, openUsage } from "../state/navigation";
import {
	cn,
	duration,
	ease,
	IconButton,
	Mark,
	Menu,
	MenuCheckboxItem,
	MenuContent,
	MenuGroup,
	MenuItem,
	MenuLabel,
	MenuRadioGroup,
	MenuRadioItem,
	MenuSeparator,
	MenuTrigger,
	useMotionReduced,
	usePageNavSlot,
	Wordmark,
} from "../ui";
import { MAC, runSidebarCommand } from "./sidebarShared";

/** "+" on the Projects header: open a folder, make a new one, or clone from GitHub. */
export function AddProjectMenu(): ReactNode {
	const { t } = useTranslation("shell");
	const items = ["project.open", "project.newFolder", "project.clone"].flatMap(id => getCommand(id) ?? []);
	if (items.length === 0) return null;
	return (
		<Menu>
			<MenuTrigger asChild>
				<IconButton label={t("projects:sidebar.add")} icon={<Plus />} size="sm" />
			</MenuTrigger>
			<MenuContent align="end">
				{items.map(command => {
					const Icon = command.icon;
					return (
						<MenuItem key={command.id} icon={Icon ? <Icon /> : undefined} shortcut={command.shortcut} onSelect={() => runSidebarCommand(command.id)}>
							{t(command.title)}
						</MenuItem>
					);
				})}
			</MenuContent>
		</Menu>
	);
}

/** Sorting applies only to Projects; Current chats keeps its manually adjustable tab order. */
export function SidebarSortMenu({ sort }: { sort: SidebarSort }): ReactNode {
	const { t } = useTranslation("shell");
	const labelId = useId();
	const viewLabelId = useId();
	const update = (patch: Partial<SidebarSort>) => {
		const current = useApp.getState().prefs?.sidebarSort ?? DEFAULT_SIDEBAR_SORT;
		void useApp.getState().setPrefs({ sidebarSort: { ...current, ...patch } });
	};
	return (
		<Menu>
			<MenuTrigger asChild>
				<IconButton label={t("sidebar.sort.label")} icon={<SortAscending />} size="sm" />
			</MenuTrigger>
			<MenuContent align="end">
				<MenuLabel id={labelId}>{t("sidebar.sort.by")}</MenuLabel>
				<MenuRadioGroup aria-labelledby={labelId} value={sort.by} onValueChange={by => update({ by: by as SidebarSort["by"] })}>
					<MenuRadioItem value="recent">{t("sidebar.sort.recent")}</MenuRadioItem>
					<MenuRadioItem value="name">{t("sidebar.sort.name")}</MenuRadioItem>
					<MenuRadioItem value="created">{t("sidebar.sort.created")}</MenuRadioItem>
				</MenuRadioGroup>
				<MenuSeparator />
				<MenuLabel id={viewLabelId}>{t("sidebar.sort.view")}</MenuLabel>
				<MenuGroup aria-labelledby={viewLabelId}>
					<MenuCheckboxItem
						indicator="switch"
						checked={sort.groupByProject}
						onCheckedChange={checked => update({ groupByProject: checked === true })}
						onSelect={event => event.preventDefault()}
					>
						{t("sidebar.sort.groupByProject")}
					</MenuCheckboxItem>
				</MenuGroup>
			</MenuContent>
		</Menu>
	);
}

/** Usage & limits, Settings and Help. The one whose page is showing is highlighted. */
export function BottomNav(): ReactNode {
	const { t } = useTranslation("shell");
	const pageId = useApp(state => (state.view === "page" ? (state.page?.id ?? null) : null));
	const items = [
		{ id: "usage", icon: Gauge, label: t("sidebar.usage"), open: () => openUsage() },
		{ id: "settings", icon: Gear, label: t("sidebar.settings"), open: () => openSettings() },
		{ id: "help", icon: Question, label: t("sidebar.help"), open: openHelp },
	];
	return (
		<div className="flex flex-col gap-px border-t border-border p-2">
			{items.map(({ id, icon: Icon, label, open }) => {
				const current = pageId === id;
				return (
					<button
						key={id}
						type="button"
						aria-current={current ? "page" : undefined}
						className={cn(
							"flex h-9 items-center gap-2 rounded-md px-row text-md font-medium outline-none focus-visible:outline-2 focus-visible:outline-ring",
							current ? "bg-pill text-fg shadow-(--shadow-pill)" : "text-fg-muted hover:bg-hover hover:text-fg",
						)}
						onClick={() => {
							if (!current) open();
						}}
					>
						<Icon className="size-4" />
						{label}
					</button>
				);
			})}
		</div>
	);
}

/** The sidebar's 40px top: the lockup and version in the window drag region, clear of the macOS traffic lights. */
function SidebarHeader(): ReactNode {
	const { t } = useTranslation("shell");
	const [version, setVersion] = useState<string | null>(null);
	useEffect(() => {
		let live = true;
		void window.vomp.invoke("app:info").then(info => {
			if (live) setVersion(info.version);
		});
		return () => {
			live = false;
		};
	}, []);
	return (
		<div className={cn("drag-region flex h-10 shrink-0 items-center pr-3", MAC ? "pl-traffic" : "pl-4")}>
			{/* Narrower than the lockup and version together (a sidebar under its default width, or large text), the word gives way so the version stays beside the mark. */}
			<div className="@container flex min-w-0 flex-1 items-center gap-2">
				<Wordmark withMark size="sm" className="shrink-0 @max-[9.75rem]:hidden" />
				<span className="hidden @max-[9.75rem]:inline-flex">
					<Mark size={18} />
					<span className="sr-only">visual-omp</span>
				</span>
				{version && (
					<span className="shrink-0 font-mono text-xs text-fg-faint transition-colors duration-(--dur-slow) ease-(--ease-out-quart)">
						{t("sidebar.version", { version })}
					</span>
				)}
			</div>
		</div>
	);
}

/** The header card's fill clip: all of it, or none of it (a zero-width strip at its left edge). */
const CARD_FULL = "inset(0% 0% 0% 0%)";
const CARD_EMPTY = "inset(0% 100% 0% 0%)";

interface HeaderCardProps {
	/** A page holds the Back slot. */
	filled: boolean;
	/** The card keeps its height and white text: while filled, and while the fill sweeps out after the page closes. */
	open: boolean;
	/** The fill finished leaving, so the card can close up. */
	onEmptied(): void;
}

/**
 * The header, then the Back slot a page portals its Back row into. While a page is open the two share one light teal
 * card that runs to the window's top and the sidebar's sides, with 12px bottom corners like the main sheet's. The
 * fill reaches 12px under the sheet at the top, so the notch beside the sheet's rounded top-left corner is teal too
 * (the sheet paints over the rest; see Shell). `data-page-card` makes the text and mark white, darkens the hover
 * background and uses an ink focus ring (tokens.css). The fill sweeps in from the left when a page opens. When the
 * page closes, the card keeps its height and white text while the fill sweeps back out, then closes up. Under reduced
 * motion the fill crossfades.
 */
export function HeaderCard({ filled, open, onEmptied }: HeaderCardProps): ReactNode {
	const setBackSlot = usePageNavSlot(state => state.setBackSlot);
	const reduced = useMotionReduced();
	const [slot, setSlot] = useState<HTMLDivElement | null>(null);
	const slotRef = useCallback(
		(element: HTMLDivElement | null) => {
			setSlot(element);
			setBackSlot(element);
		},
		[setBackSlot],
	);
	// The Back slot's height while a page fills it, which the card keeps after the page takes its Back row away.
	const [height, setHeight] = useState(0);
	useEffect(() => {
		if (!slot || !filled) return;
		const observer = new ResizeObserver(() => setHeight(slot.offsetHeight));
		observer.observe(slot);
		return () => observer.disconnect();
	}, [slot, filled]);
	const fill = filled
		? { opacity: 1, clipPath: CARD_FULL }
		: reduced
			? { opacity: 0, clipPath: CARD_FULL }
			: { opacity: 1, clipPath: CARD_EMPTY };
	const fillTransition = reduced
		? { opacity: { duration: duration.base, ease: ease.outQuart }, clipPath: { duration: 0 } }
		: filled
			? { duration: duration.xl, ease: ease.outExpo }
			: { duration: duration.slow, ease: ease.outQuart };
	return (
		<div data-page-card={open ? "filled" : undefined} className="relative isolate shrink-0">
			<motion.div
				aria-hidden
				initial={false}
				animate={fill}
				transition={fillTransition}
				onAnimationComplete={() => {
					if (usePageNavSlot.getState().mode === null) onEmptied();
				}}
				className="pointer-events-none absolute bottom-2 left-0 right-[calc(-1*var(--radius-frame))] top-0 -z-1"
			>
				<div className="absolute inset-y-0 left-0 right-(--radius-frame) rounded-b-xl bg-page-card" />
				<div className="absolute right-0 top-0 size-(--radius-frame) bg-page-card" />
			</motion.div>
			<SidebarHeader />
			{/* Always mounted so a page can portal its Back row into it; no height while the card is closed. */}
			<motion.div
				ref={slotRef}
				initial={false}
				animate={{ opacity: filled ? 1 : 0 }}
				transition={reduced ? { duration: 0 } : { duration: duration.base, ease: ease.outQuart }}
				style={open && !filled ? { minHeight: height } : undefined}
				className={open ? "pb-2" : "hidden"}
			/>
		</div>
	);
}
