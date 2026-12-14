import {
	CaretRight,
	DotsThree,
	Folder,
	FolderMinus,
	FolderOpen,
	Gear,
	House,
	Palette,
	Plus,
	PushPin,
	PushPinSlash,
	X,
} from "@phosphor-icons/react";
import { motion } from "motion/react";
import type { CSSProperties, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { PROJECT_COLOR_CHOICES, ProjectColorDot } from "../features/projects/ProjectColor";
import { useApp } from "../state/app";
import { openProjectSettings } from "../state/navigation";
import { type ProjectColor, projectColorValue, setProjectColor, useProjectColor } from "../state/projectColors";
import { cn, ContextMenu, ContextMenuContent, ContextMenuTrigger, Expand, IconButton, Menu, MenuContent, MenuTrigger, spring, useMotionReduced } from "../ui";
import { RowList } from "./SidebarChatRow";
import type { SidebarGroup } from "./sidebarRows";
import { contextKit, dropdownKit, type MenuKit, rowMenuOpen, showWhileMenuOpen } from "./sidebarShared";

/*
 * A colored project's row: a wash of its folder color (`--row-tint`, set on the row) in place of the neutral fills,
 * 16% at rest, 24% on hover or with a menu open, 30% when its overview is showing. Text stays 7:1 or more on ink.
 */
const tintedRow = [
	"bg-[color-mix(in_oklch,var(--row-tint)_16%,transparent)]",
	"hover:bg-[color-mix(in_oklch,var(--row-tint)_24%,transparent)]",
	"data-[state=open]:bg-[color-mix(in_oklch,var(--row-tint)_24%,transparent)]",
	"has-[[data-state=open]]:bg-[color-mix(in_oklch,var(--row-tint)_24%,transparent)]",
].join(" ");
const tintedRowActive = "bg-[color-mix(in_oklch,var(--row-tint)_30%,transparent)]";

export interface ProjectGroupProps {
	group: SidebarGroup;
	/** Search is on: every matching row shows and empty text stays hidden. */
	filtering: boolean;
	layoutKey: string;
}

export function ProjectGroup({ group, filtering, layoutKey }: ProjectGroupProps): ReactNode {
	const { t } = useTranslation("shell");
	const { project } = group;
	const active = useApp(state => state.activeProject === project.path && state.view === "project");
	const pinned = useApp(state => state.prefs?.pinnedProjects.includes(project.path) ?? false);
	const color = useProjectColor(project.path);
	const reduced = useMotionReduced();

	const togglePin = () => {
		const prefs = useApp.getState().prefs;
		if (!prefs) return;
		const list = pinned ? prefs.pinnedProjects.filter(path => path !== project.path) : [project.path, ...prefs.pinnedProjects];
		void useApp.getState().setPrefs({ pinnedProjects: list });
	};

	const items = (kit: MenuKit) => (
		<>
			<kit.Item icon={<Plus />} onSelect={() => void useApp.getState().newChat(project.path)}>
				{t("sidebar.newChatHere")}
			</kit.Item>
			<kit.Item icon={<House />} onSelect={() => useApp.getState().openProject(project.path)}>
				{t("sidebar.projectOverview")}
			</kit.Item>
			<kit.Item icon={<Gear />} onSelect={() => openProjectSettings(project.path)}>
				{t("sidebar.projectSettings")}
			</kit.Item>
			<kit.Item icon={<FolderOpen />} onSelect={() => void window.vomp.invoke("app:showItem", project.path)}>
				{t("sidebar.reveal")}
			</kit.Item>
			{!group.removed && (
				<>
					<kit.Sub icon={<Palette />} label={t("projects:color.label")}>
						<kit.RadioGroup
							value={color ?? "none"}
							onValueChange={value => void setProjectColor(project.path, value === "none" ? null : (value as ProjectColor))}
						>
							{PROJECT_COLOR_CHOICES.map(choice => (
								<kit.RadioItem key={choice ?? "none"} value={choice ?? "none"}>
									<span className="flex items-center gap-2">
										<ProjectColorDot color={choice} />
										{t(choice ? `projects:color.${choice}` : "projects:color.none")}
									</span>
								</kit.RadioItem>
							))}
						</kit.RadioGroup>
					</kit.Sub>
					<kit.Item icon={pinned ? <PushPinSlash /> : <PushPin />} onSelect={togglePin}>
						{pinned ? t("sidebar.unpinProject") : t("sidebar.pinProject")}
					</kit.Item>
					<kit.Separator />
					<kit.Item icon={<X />} onSelect={() => void window.vomp.invoke("project:remove", project.path).then(() => useApp.getState().refreshProjects())}>
						{t("sidebar.removeProject")}
					</kit.Item>
				</>
			)}
		</>
	);

	return (
		<motion.div role="group" aria-label={project.name} layout={reduced ? false : "position"} layoutDependency={layoutKey} transition={spring.gentle}>
			<ContextMenu>
				<ContextMenuTrigger asChild>
					<div
						style={color ? ({ "--row-tint": projectColorValue(color) } as CSSProperties) : undefined}
						className={cn(
							"group flex h-9 items-center gap-1 rounded-md pr-1 pl-1 text-md",
							color ? (active ? tintedRowActive : tintedRow) : active ? "bg-selected" : cn("hover:bg-hover", rowMenuOpen),
						)}
					>
						<IconButton
							label={group.open ? t("sidebar.collapse", { name: project.name }) : t("sidebar.expand", { name: project.name })}
							icon={<CaretRight className={cn("transition-transform duration-(--dur) ease-(--ease-out-quart)", group.open && "rotate-90")} />}
							size="sm"
							aria-expanded={group.open}
							disabled={filtering || group.removed}
							onClick={() => useApp.getState().toggleProjectExpanded(project.path)}
						/>
						<button
							type="button"
							className="flex min-w-0 flex-1 items-center gap-2 rounded-sm text-left font-semibold text-fg outline-none focus-visible:outline-2 focus-visible:outline-ring"
							aria-current={active ? "page" : undefined}
							onClick={() => useApp.getState().openProject(project.path)}
							title={group.removed ? t("sidebar.removedProject", { path: project.path }) : project.exists ? project.path : t("sidebar.missingFolder")}
						>
							{project.exists ? (
								<Folder
									weight={color ? "fill" : "regular"}
									className="size-4 shrink-0 text-fg-muted"
									style={color ? { color: projectColorValue(color) } : undefined}
								/>
							) : (
								<FolderMinus className="size-4 shrink-0 text-warn" />
							)}
							<span className="truncate">{project.name}</span>
						</button>
						{pinned && <PushPin className="size-3 shrink-0 text-fg-faint" aria-hidden />}
						<Menu>
							<MenuTrigger asChild>
								<IconButton
									className={cn("hidden! group-hover:inline-flex! group-focus-within:inline-flex! data-[state=open]:inline-flex!", showWhileMenuOpen)}
									label={t("sidebar.projectMenu")}
									icon={<DotsThree />}
									size="sm"
								/>
							</MenuTrigger>
							<MenuContent align="end">{items(dropdownKit)}</MenuContent>
						</Menu>
					</div>
				</ContextMenuTrigger>
				<ContextMenuContent>{items(contextKit)}</ContextMenuContent>
			</ContextMenu>
			<Expand open={group.open} className="relative flex flex-col gap-px pb-1">
				<RowList chats={group.chats} projectName={project.name} />
				{!filtering && group.total === 0 && <p className="py-1 pr-2 pl-7 text-sm text-fg-faint">{t("sidebar.noChats")}</p>}
				{group.more > 0 && (
					<button
						type="button"
						className="h-7 rounded-md pl-7 text-left text-sm text-fg-muted outline-none hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-ring"
						onClick={() => useApp.getState().showMoreChats(project.path)}
					>
						{t("sidebar.moreChats", { count: group.more })}
					</button>
				)}
			</Expand>
		</motion.div>
	);
}
