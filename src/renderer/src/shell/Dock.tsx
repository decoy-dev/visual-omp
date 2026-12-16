import { CaretDown, CaretLeft, X } from "@phosphor-icons/react";
import { motion } from "motion/react";
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { LoadBoundary, LoadFailed } from "../registry/lazy";
import { type PaneSpec, panes } from "../registry/slots";
import { controllerFor, useApp } from "../state/app";
import { layoutFor } from "../state/dockLayout";
import { useSessionSelection } from "./hooks";
import { cn, formatShortcut, IconButton, Menu, MenuContent, MenuRadioGroup, MenuRadioItem, MenuTrigger, PresenceSwap, spring, Tooltip, useMotionReduced } from "../ui";
import { ErrorBoundary } from "../ui/ErrorBoundary";
import { focusRingInset } from "../ui/styles";

const CORE_PANE_IDS = ["diff", "files", "tasks", "terminal"] as const;
const CORE_PANE_SET: ReadonlySet<string> = new Set(CORE_PANE_IDS);

function paneTitle(t: (key: string, options?: { ns?: string }) => string, entry: PaneSpec): string {
	return t(entry.title, { ns: entry.title.includes(":") ? undefined : "panes" });
}

function samePanes(a: readonly PaneSpec[], b: readonly PaneSpec[]): boolean {
	return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

/**
 * Right dock with registered panes: Changes · Files · Tasks · Terminal as 1-click core tabs plus
 * an overflow menu for secondary panes (Preview, Outputs, Plan, Side questions).
 */
export function Dock({ chatKey, width, expanded = false, onEnter }: { chatKey: string; width: number; expanded?: boolean; onEnter?: (back: HTMLElement) => void }): ReactNode {
	const { t } = useTranslation("panes");
	const reduced = useMotionReduced();
	const registered = panes.use();
	const paneId = useApp(state => layoutFor(state.docks, chatKey).pane);
	const projectPath = useApp(state => state.tabs.find(tab => tab.id === chatKey)?.projectPath ?? state.activeProject);
	// The overview's key names no chat, so it has no controller.
	const session = controllerFor(chatKey);
	const selectVisiblePanes = useCallback(
		() => registered.filter(entry => !entry.when || entry.when(session)),
		[registered, session],
	);
	const list = useSessionSelection(session, selectVisiblePanes, samePanes);
	const corePanes = CORE_PANE_IDS.flatMap(id => {
		const found = list.find(entry => entry.id === id);
		return found ? [found] : [];
	});
	const overflowPanes = list.filter(entry => !CORE_PANE_SET.has(entry.id));
	const pane = list.find(entry => entry.id === paneId) ?? corePanes[0] ?? list[0];
	const scope = useId();
	// Pane switches slide toward the pane that was picked: one lower in the list slides in from the right.
	const index = pane ? list.indexOf(pane) : -1;
	const [nav, setNav] = useState<{ index: number; direction: 1 | -1 }>({ index, direction: 1 });
	if (nav.index !== index) setNav({ index, direction: index > nav.index ? 1 : -1 });
	const [hoveredTab, setHoveredTab] = useState<string | null>(null);
	const overflowActive = Boolean(pane && overflowPanes.includes(pane));
	const hiddenBadgePanes = overflowPanes.filter(entry => entry !== pane && entry.badge);
	const title = pane ? paneTitle(t, pane) : null;
	const back = useRef<HTMLButtonElement>(null);
	// Once, when the expanded panel appears (see Shell's useExpandedDockFocus).
	const entered = useRef(onEnter);
	useEffect(() => {
		if (back.current) entered.current?.(back.current);
	}, []);

	const onTabListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
		if (tabs.length === 0) return;
		const currentIndex = tabs.findIndex(el => el === document.activeElement);
		let nextIndex = -1;
		if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % tabs.length;
		else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
		else if (event.key === "Home") nextIndex = 0;
		else if (event.key === "End") nextIndex = tabs.length - 1;
		if (nextIndex < 0) return;
		event.preventDefault();
		const target = tabs[nextIndex];
		target?.focus();
		target?.click();
	};

	return (
		<aside
			aria-label={t("dock.label")}
			data-tour="dock"
			data-dock-expanded={expanded ? "" : undefined}
			style={expanded ? undefined : { width }}
			className={cn(
				"flex flex-col bg-panel",
				expanded ? "min-w-0 flex-1" : "shrink-0 overflow-hidden border-l border-border",
			)}
		>
			<div role="toolbar" aria-label={t("dock.label")} className="relative z-20 flex h-9 shrink-0 items-center gap-1 overflow-visible border-b border-border px-2">
				{expanded && (
					<button
						ref={back}
						type="button"
						onClick={() => useApp.getState().returnToChat()}
						className={cn("inline-flex h-7 shrink-0 items-center gap-1 rounded-md pl-1 pr-2 text-md font-medium text-accent hover:bg-hover", focusRingInset)}
					>
						<CaretLeft className="size-4" aria-hidden />
						{t("shell:page.backToChat")}
					</button>
				)}
				{corePanes.length > 0 && (
					<div
						role="tablist"
						aria-label={t("dock.choose")}
						onKeyDown={onTabListKeyDown}
						className="flex min-w-0 flex-1 items-center gap-0.5 overflow-visible"
					>
						{corePanes.map(entry => {
							const selected = entry === pane;
							return (
								<Tooltip
									key={entry.id}
									side="bottom"
									content={paneTitle(t, entry)}
									open={!selected && hoveredTab === entry.id}
									onOpenChange={open => setHoveredTab(current => (open ? entry.id : current === entry.id ? null : current))}
								>
									<button
										type="button"
										role="tab"
										aria-selected={selected}
										tabIndex={selected || (!corePanes.includes(pane!) && entry === corePanes[0]) ? 0 : -1}
										onClick={() => useApp.getState().showPane(entry.id, chatKey)}
										className={cn(
											"relative inline-flex h-7 shrink-0 items-center rounded-md px-2 text-sm font-medium transition-colors duration-(--dur-fast)",
											selected ? "text-fg" : "text-fg-muted hover:bg-hover hover:text-fg",
											focusRingInset,
										)}
									>
										{selected && (
											<motion.span
												aria-hidden
												layoutId={reduced ? undefined : `${scope}-dock-pill`}
												transition={spring.snappy}
												className="pointer-events-none absolute inset-0 rounded-md bg-selected"
											/>
										)}
										<span className="relative z-1 inline-flex items-center">
											<entry.icon aria-hidden className="size-3.5 shrink-0" />
											<span
												className={cn(
													"overflow-hidden whitespace-nowrap transition-[max-width,opacity,margin] duration-(--dur-slow) ease-(--ease-out-expo)",
													selected ? "ml-1 max-w-28 opacity-100" : "ml-0 max-w-0 opacity-0",
												)}
											>
												{paneTitle(t, entry)}
											</span>
											{entry.badge && (
												<span className="ml-1 inline-flex shrink-0 items-center">
													<entry.badge session={session} projectPath={projectPath} />
												</span>
											)}
										</span>
									</button>
								</Tooltip>
							);
						})}
					</div>
				)}
				{overflowPanes.length > 0 && pane && (
					<Menu>
						<MenuTrigger asChild>
							<button
								type="button"
								id={`${scope}-trigger`}
								aria-label={overflowActive ? title ?? t("dock.more") : t("dock.more")}
								className={cn(
									"inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-sm font-medium hover:bg-hover data-[state=open]:bg-selected",
									overflowActive ? "bg-selected text-fg" : "text-fg-muted hover:text-fg",
									focusRingInset,
								)}
							>
								{overflowActive && (
									<>
										<pane.icon aria-hidden className="size-3.5 shrink-0" />
										<span className="max-w-28 truncate">{title}</span>
										{pane.badge && (
											<span className="inline-flex shrink-0 items-center">
												<pane.badge session={session} projectPath={projectPath} />
											</span>
										)}
									</>
								)}
								<span hidden data-other-badges>
									{hiddenBadgePanes.map(entry => entry.badge && <entry.badge key={entry.id} session={session} projectPath={projectPath} />)}
								</span>
								<span className="hidden shrink-0 items-center [[data-other-badges]:has(>*)+&]:inline-flex">
									<span aria-hidden className="size-1.5 rounded-full bg-accent" />
									<span className="sr-only">{t("dock.otherUpdates")}</span>
								</span>
								<CaretDown aria-hidden className="size-3.5 shrink-0 text-fg-faint" />
							</button>
						</MenuTrigger>
						<MenuContent aria-label={t("dock.choose")} className="min-w-60">
							<MenuRadioGroup value={pane.id} onValueChange={id => useApp.getState().showPane(id, chatKey)}>
								{overflowPanes.map(entry => (
									<MenuRadioItem key={entry.id} value={entry.id}>
										<span className="flex min-w-0 items-center gap-2">
											<entry.icon aria-hidden className="size-4 shrink-0 text-fg-muted" />
											<span className="min-w-0 truncate">{paneTitle(t, entry)}</span>
											{entry.badge && (
												<span className="ml-auto inline-flex shrink-0 items-center pl-2">
													<entry.badge session={session} projectPath={projectPath} />
												</span>
											)}
										</span>
									</MenuRadioItem>
								))}
							</MenuRadioGroup>
						</MenuContent>
					</Menu>
				)}
				{corePanes.length === 0 && <span className="flex-1" />}
				<IconButton label={t("dock.close")} shortcut={formatShortcut("B", { alt: true })} icon={<X />} size="sm" onClick={() => useApp.getState().toggleDock(false, chatKey)} />
			</div>
			{pane && (
				<span id={`${scope}-title`} className="sr-only">
					{title}
				</span>
			)}
			<div role="region" aria-labelledby={pane ? `${scope}-title` : undefined} className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
				{/* A chat switch fades the previous pane out, then the next pane in; within a chat, choosing a pane slides. */}
				{(() => {
					const content = pane ? (
						// A pane whose code or text does not load shows its failure state here; the header still switches and closes panes.
						<ErrorBoundary scope="pane" resetKey={`${chatKey}|${pane.id}`}>
							<LoadBoundary key={`${chatKey}|${pane.id}`} fallback={retry => <LoadFailed retry={retry} />}>
								<pane.component session={session} projectPath={projectPath} />
							</LoadBoundary>
						</ErrorBoundary>
					) : (
						<p className="p-6 text-md text-fg-faint">{t("dock.empty")}</p>
					);
					const inner = (
						<PresenceSwap swapKey={pane?.id ?? "none"} mode="replace" variant="slide" direction={nav.direction} className="flex min-h-0 flex-1 flex-col">
							{content}
						</PresenceSwap>
					);
					if (reduced) {
						return (
							<div key={chatKey} className="relative flex min-h-0 flex-1 flex-col">
								{inner}
							</div>
						);
					}
					return (
						<PresenceSwap swapKey={chatKey} mode="replace" className="relative flex min-h-0 flex-1 flex-col">
							{inner}
						</PresenceSwap>
					);
				})()}
			</div>
		</aside>
	);
}
