/** Hooks and small building blocks shared by the dock panes. */
import { X } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import { type KeyboardEvent, type ReactNode, useId } from "react";
import { cn, duration, ease, spring, useMotionReduced } from "../../ui";
import { focusRingInset } from "../../ui/styles";
import { currentDock, useApp, useDockVisible } from "../../state/app";

/** The pane is on screen (polling and heavy work only run while visible): not while a page or the chat covers the dock. */
export function usePaneVisible(id: string): boolean {
	const visible = useDockVisible();
	return useApp(state => currentDock(state).pane === id) && visible;
}

/**
 * Props for a `motion.li`/`motion.div` row inside `<AnimatePresence initial={false}>` with `layout="position"`:
 * rows present when the list mounts stay at rest, inserted rows rise in, removed rows fade out, and the rest slide
 * into their new places. Reduced motion keeps only the fades.
 */
export const listRowMotion = {
	initial: { opacity: 0, y: 4 },
	animate: { opacity: 1, y: 0 },
	exit: { opacity: 0, transition: { duration: duration.fast, ease: "easeIn" } },
	transition: { layout: spring.snappy, y: spring.gentle, opacity: { duration: duration.base, ease: ease.outQuart } },
} as const;

/** 36px toolbar at the top of a pane. */
export function PaneToolbar({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<div className={cn("flex h-9 shrink-0 items-center gap-1 border-b border-border bg-panel px-2", className)}>{children}</div>
	);
}

/** Titled pane section with a bottom hairline (Tasks, Outputs); `count` follows the title, `description` sits under it. */
export function Section({ title, count, description, children }: { title: string; count?: ReactNode; description?: string; children: ReactNode }) {
	return (
		<section className="border-b border-border px-3 py-3" aria-label={title}>
			<h3 className={cn("flex items-center gap-2 text-sm font-semibold text-fg", description ? "mb-0.5" : "mb-2")}>
				{title}
				{count}
			</h3>
			{description && <p className="mb-2 text-xs text-fg-muted">{description}</p>}
			{children}
		</section>
	);
}

/** Characters kept before the extension when a file name is cut in the middle. */
const NAME_TAIL = 8;

/**
 * A file name cut in the middle when it doesn't fit: the start ellipsizes while the last characters and the extension
 * stay, so names that share a long prefix stay apart. Assistive technology reads the whole name.
 */
export function FileName({ name, className }: { name: string; className?: string }) {
	const dot = name.lastIndexOf(".");
	const cut = Math.max(0, (dot > 0 ? dot : name.length) - NAME_TAIL);
	return (
		<span className={cn("flex min-w-0", className)}>
			<span aria-hidden className="truncate whitespace-pre">
				{name.slice(0, cut)}
			</span>
			<span aria-hidden className="shrink-0 whitespace-pre">
				{name.slice(cut)}
			</span>
			<span className="sr-only">{name}</span>
		</span>
	);
}

/** A section's count after its title. */
export function SectionCount({ count }: { count: number }) {
	return <span className="text-xs font-normal text-fg-faint tabular-nums">{count}</span>;
}

export interface StripTab {
	id: string;
	label: string;
	title?: string;
	icon?: ReactNode;
	/** File viewer tabs expose their absolute path to the pane's delegated context menu. */
	path?: string;
	kind?: "file" | "folder";
}

/**
 * Closable tab strip (viewer / terminal tabs). Tabs and their close buttons are siblings, so there
 * is no button-in-button; arrow keys move between tabs (roving focus, WAI-ARIA tabs pattern).
 */
export function TabStrip({
	tabs,
	active,
	onSelect,
	onClose,
	closeLabel,
	label,
	leading,
	trailing,
}: {
	tabs: readonly StripTab[];
	active: string | null;
	onSelect(id: string): void;
	onClose(id: string): void;
	closeLabel(tab: StripTab): string;
	label: string;
	/** Before the tabs, for example a toggle for the pane's side list. */
	leading?: ReactNode;
	trailing?: ReactNode;
}) {
	const indicatorId = useId();
	const reduced = useMotionReduced();
	let layoutKey = "";
	for (const tab of tabs) layoutKey += `${tab.id}\0`;
	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
		const index = tabs.findIndex(tab => tab.id === active);
		const next = tabs[(index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length];
		if (!next) return;
		event.preventDefault();
		onSelect(next.id);
		event.currentTarget.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(next.id)}"]`)?.focus();
	};
	const tabClass = (selected: boolean) =>
		cn(
			"group relative flex min-w-[5.5rem] max-w-44 shrink items-center border-r border-border",
			selected ? "bg-panel text-fg" : "text-fg-muted hover:bg-hover hover:text-fg",
		);
	const tabContent = (tab: StripTab, selected: boolean) => (
		<>
			<button
				type="button"
				role="tab"
				data-tab-id={tab.id}
				data-context-path={tab.path}
				data-context-kind={tab.kind}
				aria-selected={selected}
				tabIndex={selected ? 0 : -1}
				title={tab.title ?? tab.label}
				onClick={() => onSelect(tab.id)}
				onAuxClick={event => {
					if (event.button === 1) onClose(tab.id);
				}}
				className={cn(
					"flex h-full min-w-0 items-center gap-1.5 pl-2.5 pr-1 text-sm [&_svg]:size-3.5 [&_svg]:shrink-0",
					focusRingInset,
				)}
			>
				{tab.icon}
				<span className="truncate">{tab.label}</span>
			</button>
			<button
				type="button"
				aria-label={closeLabel(tab)}
				title={closeLabel(tab)}
				onClick={() => onClose(tab.id)}
				className={cn(
					"mr-1 inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-fg-faint hover:bg-hover hover:text-fg",
					selected ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
					focusRingInset,
				)}
			>
				<X className="size-3" aria-hidden />
			</button>
		</>
	);
	return (
		<div className="flex h-8 shrink-0 items-stretch border-b border-border bg-inset">
			{leading}
			<div role="tablist" aria-label={label} className="flex min-w-0 flex-1 items-stretch overflow-x-auto" onKeyDown={onKeyDown}>
				{reduced ? (
					tabs.map(tab => {
						const selected = tab.id === active;
						return (
							<div key={tab.id} className={tabClass(selected)}>
								{tabContent(tab, selected)}
								{selected && <span aria-hidden className="absolute inset-x-0 top-0 h-0.5 bg-accent" />}
							</div>
						);
					})
				) : (
					<AnimatePresence initial={false}>
						{tabs.map(tab => {
							const selected = tab.id === active;
							return (
								<motion.div
									key={tab.id}
									layout={tabs.length <= 1 ? false : "position"}
									layoutDependency={layoutKey}
									{...listRowMotion}
									className={tabClass(selected)}
								>
									{tabContent(tab, selected)}
									{selected && (
										<motion.span
											aria-hidden
											layoutId={tabs.length > 1 ? `${indicatorId}-tab` : undefined}
											transition={spring.snappy}
											className="absolute inset-x-0 top-0 h-0.5 bg-accent"
										/>
									)}
								</motion.div>
							);
						})}
					</AnimatePresence>
				)}
			</div>
			{trailing}
		</div>
	);
}
