import { CaretRight, Folder, NotePencil, Plus } from "@phosphor-icons/react";
import { DEFAULT_SIDEBAR_SORT } from "@shared/ipc";
import { motion } from "motion/react";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { controllerFor, SIDEBAR_ID, useApp } from "../state/app";
import {
	Button,
	cn,
	duration,
	ease,
	EmptyState,
	Expand,
	ScrollArea,
	SearchInput,
	SectionLabel,
	useMotionReduced,
	usePageNavSlot,
} from "../ui";
import { ChatHoverProvider } from "./ChatHoverCard";
import { CurrentChats } from "./CurrentChatsSection";
import { ProjectGroup } from "./ProjectGroup";
import { RowList } from "./SidebarChatRow";
import { AddProjectMenu, BottomNav, HeaderCard, SidebarSortMenu } from "./SidebarChrome";
import { IndicatorScope, runSidebarCommand, sidebarInput } from "./sidebarShared";
import { archivedChats, currentChats, flatChats, sidebarGroups } from "./sidebarRows";
import { sidebarTitles } from "./sidebarTitles";

/** Show the sidebar if it is hidden and put the caret in its chat search (a typed `/resume`). */
export function focusChatSearch(): void {
	if (!useApp.getState().sidebarOpen) useApp.getState().toggleSidebar();
	// The search field mounts with the sidebar, so look for it for up to a second.
	const until = performance.now() + 1000;
	const attempt = () => {
		const input = document.querySelector<HTMLInputElement>(`#${SIDEBAR_ID} input[data-chat-search]`);
		if (input) {
			input.focus();
			input.select();
		} else if (performance.now() < until) requestAnimationFrame(attempt);
	};
	requestAnimationFrame(attempt);
}

/**
 * The header card, then New chat, Search chats, Current chats and Projects with their chats, then Usage & limits,
 * Settings and Help. An open page puts its Back link in the header card, which fills with teal (`HeaderCard`); a page
 * with a section nav (Settings, mode "nav") also fills the space under it with its sections through the nav slot
 * (`usePageNavSlot`), in place of the chat lists, which crossfade with it.
 */
export function Sidebar({ width }: { width: number }): ReactNode {
	const { t } = useTranslation("shell");
	const scope = useId();
	const projects = useApp(state => state.projects);
	const sessionsByProject = useApp(state => state.sessionsByProject);
	const tabs = useApp(state => state.tabs);
	const labels = useMemo(() => ({ untitledTitle: t("sidebar.untitled"), newChatTitle: t("chat.newTitle") }), [t]);
	const titleSource = useMemo(() => sidebarTitles(tabs, sessionsByProject, controllerFor, labels), [tabs, sessionsByProject, labels]);
	const titles = useSyncExternalStore(titleSource.subscribe, titleSource.getSnapshot);
	const prefs = useApp(state => state.prefs);
	const sort = prefs?.sidebarSort ?? DEFAULT_SIDEBAR_SORT;
	const expandedProjects = useApp(state => state.expandedProjects);
	const expandedChatLists = useApp(state => state.expandedChatLists);
	const search = useApp(state => state.search);
	const setNavSlot = usePageNavSlot(state => state.setNavSlot);
	const slotMode = usePageNavSlot(state => state.mode);
	const takeover = slotMode === "nav";
	// The header card stays open while its fill sweeps out after a page closes; the lists below then slide up.
	const [cardOpen, setCardOpen] = useState(slotMode !== null);
	if (slotMode !== null && !cardOpen) setCardOpen(true);
	const reduced = useMotionReduced();
	const fade = reduced ? { duration: 0 } : { duration: duration.base, ease: ease.outQuart };
	const [showArchived, setShowArchived] = useState(false);
	const sidebarRef = useRef<HTMLElement>(null);
	const scrollViewportRef = useRef<HTMLDivElement>(null);
	const query = search.trim().toLowerCase();
	const filtering = query.length > 0;

	// Toggle Cmd+1-Cmd+9 shortcut badges via DOM attribute on #vo-sidebar to avoid React commits across rows.
	useEffect(() => {
		const nav = sidebarRef.current;
		if (!nav) return;
		const key = window.vomp.platform === "darwin" ? "Meta" : "Control";
		const onKey = (event: globalThis.KeyboardEvent) => {
			nav.toggleAttribute("data-mod-held", event.key === key && event.type === "keydown" && !event.shiftKey && !event.altKey);
		};
		const release = () => nav.removeAttribute("data-mod-held");
		window.addEventListener("keydown", onKey);
		window.addEventListener("keyup", release);
		window.addEventListener("blur", release);
		document.addEventListener("visibilitychange", release);
		return () => {
			release();
			window.removeEventListener("keydown", onKey);
			window.removeEventListener("keyup", release);
			window.removeEventListener("blur", release);
			document.removeEventListener("visibilitychange", release);
		};
	}, []);

	// Flat lists, created ordering and search need every saved list, including collapsed projects (debounced during search typing).
	useEffect(() => {
		const state = useApp.getState();
		for (const path of new Set(tabs.map(tab => tab.projectPath))) {
			if (!state.sessionsByProject[path]) void state.loadSessions(path);
		}
		if (!sort.groupByProject || sort.by === "created") {
			for (const project of projects) {
				if (!state.sessionsByProject[project.path]) void state.loadSessions(project.path);
			}
			return;
		}
		if (!filtering) return;
		const timer = setTimeout(() => {
			const currentState = useApp.getState();
			for (const project of currentState.projects) {
				if (!currentState.sessionsByProject[project.path]) void currentState.loadSessions(project.path);
			}
		}, 200);
		return () => clearTimeout(timer);
	}, [search, filtering, tabs, projects, sort.groupByProject, sort.by]);

	const { groups, flat, archived, current } = useMemo(() => {
		const input = sidebarInput({ projects, sessionsByProject, tabs, prefs, expandedProjects, expandedChatLists, search }, titles, labels);
		return { groups: sidebarGroups(input), flat: sort.groupByProject ? [] : flatChats(input), archived: archivedChats(input), current: currentChats(input) };
	}, [projects, sessionsByProject, tabs, prefs, expandedProjects, expandedChatLists, search, sort.groupByProject, titles, labels]);
	const projectLayoutKey = useMemo(() => {
		let key = `${filtering}\0`;
		for (const group of groups) {
			key += `${group.project.path}\0${group.open}\0${group.more > 0}\0${group.total === 0}\0`;
			for (const chat of group.chats) key += `${chat.key}\0`;
		}
		return key;
	}, [groups, filtering]);

	const unseenChats = useApp(state => state.unseenChats);
	const hoverLayoutKey = useMemo(() => {
		const unseenCurrent = current.filter(chat => Boolean(unseenChats[chat.tabId])).map(chat => chat.key).join("\0");
		const seenCurrent = current.filter(chat => !unseenChats[chat.tabId]).map(chat => chat.key).join("\0");
		const flatKeys = flat.map(chat => chat.key).join("\0");
		const archivedKeys = showArchived ? archived.map(chat => chat.key).join("\0") : "";
		return `${sort.by}\0${sort.groupByProject}\0${showArchived}\0${unseenCurrent}\x01${seenCurrent}\x01${projectLayoutKey}\x01${flatKeys}\x01${archivedKeys}`;
	}, [current, unseenChats, projectLayoutKey, flat, archived, showArchived, sort.by, sort.groupByProject]);

	return (
		<IndicatorScope.Provider value={scope}>
			<ChatHoverProvider sidebarRef={sidebarRef} scrollViewportRef={scrollViewportRef} sidebarWidth={width} suppressed={takeover} layoutKey={hoverLayoutKey}>
				<nav ref={sidebarRef} id={SIDEBAR_ID} aria-label={t("sidebar.label")} data-tour="sidebar" style={{ width }} className="flex h-full shrink-0 flex-col">
					<HeaderCard filled={slotMode !== null} open={cardOpen} onEmptied={() => setCardOpen(false)} />
					<div className="relative flex min-h-0 flex-1 flex-col">
						{/* Always mounted so a page with sections (Settings) can portal its rail into it. */}
						<motion.div
							ref={setNavSlot}
							data-page-nav
							initial={false}
							animate={{ opacity: takeover ? 1 : 0 }}
							transition={fade}
							className={cn("flex-col", takeover ? "flex min-h-0 flex-1" : "hidden")}
						/>
						{/*
						 * Under a takeover the lists lie under the sections and fade out, then leave the accessibility tree; they stay
						 * mounted so Back finds them where they were scrolled. Under a page's Back row they slide down as the card grows.
						 */}
						<motion.div
							layout={reduced ? false : "position"}
							layoutDependency={`${cardOpen}\0${takeover}`}
							initial={false}
							animate={takeover ? { opacity: 0, transitionEnd: { visibility: "hidden" } } : { opacity: 1, visibility: "visible" }}
							transition={{ ...fade, layout: fade }}
							inert={takeover}
							className={cn("flex min-h-0 flex-col", takeover ? "pointer-events-none absolute inset-0" : "flex-1")}
						>
							<div className="flex flex-col gap-1 px-3 pb-2">
								<button
									type="button"
									data-new-chat
									className="flex h-9 items-center gap-2 rounded-md px-row text-md font-semibold text-accent outline-none hover:bg-accent-muted focus-visible:outline-2 focus-visible:outline-ring"
									onClick={() => void useApp.getState().newChat()}
								>
									<NotePencil className="size-4" />
									<span className="flex-1 text-left">{t("sidebar.newChat")}</span>
								</button>
								<SearchInput
									value={search}
									onValueChange={value => useApp.getState().setSearch(value)}
									placeholder={t("sidebar.search")}
									aria-label={t("sidebar.search")}
									data-chat-search
								/>
							</div>
							<div className="mx-3 h-px bg-border" />
							<ScrollArea viewportRef={scrollViewportRef} className="min-h-0 flex-1" viewportClassName="px-2 py-2">
								<CurrentChats chats={current} />
								<div className="flex h-7 items-center gap-1 pl-row">
									<SectionLabel as="h2" className="flex-1">
										{t("sidebar.projects")}
									</SectionLabel>
									<SidebarSortMenu sort={sort} />
									<AddProjectMenu />
								</div>
								{projects.length === 0 && groups.length === 0 ? (
									<EmptyState
										icon={<Folder />}
										title={t("sidebar.noProjects")}
										actions={
											<Button variant="primary" size="sm" icon={<Plus />} onClick={() => runSidebarCommand("project.new")}>
												{t("sidebar.newProject")}
											</Button>
										}
									/>
								) : (sort.groupByProject ? groups.length === 0 : flat.length === 0) ? (
									<p className="px-row text-sm text-fg-faint">{filtering ? t("sidebar.noResults", { q: search.trim() }) : t("sidebar.noFlatChats")}</p>
								) : !sort.groupByProject ? (
									<RowList chats={flat} />
								) : (
									groups.map(group => <ProjectGroup key={group.project.path} group={group} filtering={filtering} layoutKey={projectLayoutKey} />)
								)}
								{archived.length > 0 && (
									<div className="mt-2">
										<button
											type="button"
											aria-expanded={showArchived}
											className="flex h-8 w-full items-center gap-1 rounded-md px-row text-sm text-fg-muted outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
											onClick={() => setShowArchived(open => !open)}
										>
											<CaretRight className={cn("size-3.5 transition-transform duration-(--dur) ease-(--ease-out-quart)", showArchived && "rotate-90")} />
											{t("sidebar.archived")} · {archived.length}
										</button>
										<Expand open={showArchived} className="relative flex flex-col gap-px">
											<RowList chats={archived} />
										</Expand>
									</div>
								)}
							</ScrollArea>
						</motion.div>
					</div>
					<BottomNav />
				</nav>
			</ChatHoverProvider>
		</IndicatorScope.Provider>
	);
}
