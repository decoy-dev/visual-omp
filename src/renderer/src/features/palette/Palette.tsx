/**
 * Command palette (DESIGN §4.10): one search box over every action, chat, project file and setting.
 * Empty query suggests the five most-used actions; no match offers to send the text to omp instead.
 */
import * as RD from "@radix-ui/react-dialog";
import type { SessionSummary } from "@shared/ipc";
import { Command, useCommandState } from "cmdk";
import { CaretRight, ChatCenteredText, FileText, GearSix, type Icon, MagnifyingGlass, PaperPlaneRight } from "@phosphor-icons/react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { HOME_DRAFT, useComposerDrafts } from "../../chat/composer/drafts";
import { formatFileMention } from "../../chat/fileMentions";
import { type CommandSpec, useCommands } from "../../registry/commands";
import { routeSlash } from "../session-tools/slash";
import { sendSlashCommand } from "../session-tools/typed";
import { addProject } from "../projects/actions";
import { openInFiles } from "../panes/files-store";
import { chatTitle as liveChatTitle, shortAgo } from "../../shell/hooks";
import { controllerFor, focusedController, focusedTabId, useApp, viewHidesDock } from "../../state/app";
import { whenLeaving } from "../../state/leaveGuard";
import { cn, formatShortcut, shortcutKeyLabel, StatusBadge, toast } from "../../ui";
import { SessionTitle } from "../../ui/SessionTitle";
import { menuShortcut } from "../../ui/styles";
import { commandContext, runCommand } from "./run";
import { keywordList, mergePaletteChats, type PaletteOpenTabInfo, type PaletteChatItem, type PaletteChatStatus, rank, rankFiles } from "./search";
import { mostUsed } from "./usage";

export { mergePaletteChats, type PaletteOpenTabInfo, type PaletteChatItem, type PaletteChatStatus };

/** Suggestions for someone who has not used the palette yet. */
const STARTER_COMMANDS = ["chat.new", "chat.compact", "chat.model", "view.terminal", "app.settings"];
const ENTER = shortcutKeyLabel("enter", window.vomp.platform);
const MOD_ENTER = formatShortcut("enter");

const PALETTE_FILE_CACHE_MS = 30_000;
const MAX_PALETTE_FILE_CACHE = 64;
const PALETTE_DEBOUNCE_MS = 40;
let chatCache: SessionSummary[] = [];
const fileCache = new Map<string, { at: number; files: string[] }>();

async function loadAllChats(): Promise<SessionSummary[]> {
	const projects = await window.vomp.invoke("sessions:projects");
	const lists = await Promise.all(
		projects.filter(project => project.exists).map(project => window.vomp.invoke("sessions:list", project.path).catch(() => [])),
	);
	return lists.flat().sort((a, b) => b.lastPromptAt - a.lastPromptAt);
}

function useAllChats(): SessionSummary[] {
	const [chats, setChats] = useState(chatCache);
	useEffect(() => {
		let live = true;
		void loadAllChats().then(list => {
			chatCache = list;
			if (live) setChats(list);
		});
		return () => {
			live = false;
		};
	}, []);
	return chats;
}

function sameFileList(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function getCachedPaletteFiles(key: string): string[] | null {
	const entry = fileCache.get(key);
	if (!entry) return null;
	if (Date.now() - entry.at > PALETTE_FILE_CACHE_MS) {
		fileCache.delete(key);
		return null;
	}
	fileCache.delete(key);
	fileCache.set(key, entry);
	return entry.files;
}

function setCachedPaletteFiles(key: string, files: string[]): void {
	fileCache.delete(key);
	while (fileCache.size >= MAX_PALETTE_FILE_CACHE) {
		const oldest = fileCache.keys().next().value;
		if (oldest === undefined) break;
		fileCache.delete(oldest);
	}
	fileCache.set(key, { at: Date.now(), files });
}

/** Bounded project files for the palette, queried and ranked in main instead of caching full repos. */
function useProjectFiles(projectPath: string | null, query: string): readonly string[] {
	const [files, setFiles] = useState<readonly string[]>([]);
	const loadedProject = useRef<string | null>(null);
	const fetchedOnce = useRef(false);
	useEffect(() => {
		if (!projectPath) {
			loadedProject.current = null;
			fetchedOnce.current = false;
			setFiles(prev => (prev.length === 0 ? prev : []));
			return;
		}
		if (loadedProject.current !== projectPath) {
			loadedProject.current = projectPath;
			fetchedOnce.current = false;
			setFiles([]);
		}
		const trimmed = query.trim();
		if (!trimmed) {
			fetchedOnce.current = false;
			setFiles(prev => (prev.length === 0 ? prev : []));
			return;
		}
		const cacheKey = `${projectPath}\0${trimmed.toLowerCase()}`;
		const cached = getCachedPaletteFiles(cacheKey);
		if (cached) {
			fetchedOnce.current = true;
			setFiles(prev => (sameFileList(prev, cached) ? prev : cached));
			return;
		}
		let live = true;
		const run = () => {
			fetchedOnce.current = true;
			void window.vomp
				.invoke("fs:files", projectPath, { query: trimmed, limit: 8, mode: "palette" })
				.then(list => {
					setCachedPaletteFiles(cacheKey, list);
					if (live) setFiles(prev => (sameFileList(prev, list) ? prev : list));
				})
				.catch(() => undefined);
		};
		if (!fetchedOnce.current) {
			run();
			return () => {
				live = false;
			};
		}
		const timer = setTimeout(run, PALETTE_DEBOUNCE_MS);
		return () => {
			live = false;
			clearTimeout(timer);
		};
	}, [projectPath, query]);
	return files;
}

/**
 * Send the palette text to the focused chat, or start a chat in the current project for it. A slash
 * command goes the composer's way: the app's own UI when there is one, else omp runs it.
 */
async function askOmp(text: string): Promise<void> {
	let controller = focusedController();
	let savedHomeDraft = false;
	if (!controller) {
		let project = useApp.getState().activeProject;
		if (!project) {
			useComposerDrafts.getState().setDraft(HOME_DRAFT, text);
			savedHomeDraft = true;
			const picked = await window.vomp.invoke("app:pickFolder");
			if (!picked) {
				runCommand("project.new");
				return;
			}
			project = await addProject(picked);
		}
		controller = controllerFor(await useApp.getState().newChat(project));
	}
	if (!controller) return;
	if (savedHomeDraft) useComposerDrafts.getState().setDraft(HOME_DRAFT, "");
	if (!text.startsWith("/")) await controller.send(text);
	else if (!(await routeSlash(controller, text))) await sendSlashCommand(controller, text);
}

function projectAbsolutePath(projectPath: string, relativePath: string): string {
	const sep = projectPath.includes("\\") ? "\\" : "/";
	const base = projectPath.replace(/[\\/]+$/, "");
	const rel = relativePath.replace(/^[\\/]+/, "").replace(/[\\/]+/g, sep);
	return `${base}${sep}${rel}`;
}

export async function openPaletteFile(path: string, projectPath: string): Promise<void> {
	const state = useApp.getState();
	const tabId = focusedTabId(state);
	if (!tabId && viewHidesDock(state.view)) {
		const left = await whenLeaving(() => {
			useApp.setState(current => ({
				activeProject: projectPath,
				view: "project",
				expandedProjects: current.expandedProjects.includes(projectPath)
					? current.expandedProjects
					: [...current.expandedProjects, projectPath],
			}));
			void useApp.getState().loadSessions(projectPath);
		});
		if (!left.left) return;
	}
	openInFiles(projectPath, projectAbsolutePath(projectPath, path), { focus: true, tabId });
}

async function mentionFile(path: string, projectPath: string): Promise<void> {
	const tabId = focusedTabId(useApp.getState()) ?? (await useApp.getState().newChat(projectPath));
	if (tabId) useComposerDrafts.getState().insert(tabId, `${formatFileMention(path)} `);
}

interface RowProps {
	value: string;
	icon: Icon;
	title: ReactNode;
	hint?: string | null;
	status?: ReactNode;
	action?: ReactNode;
	slash?: string;
	shortcut?: string;
	danger?: boolean;
	/** Replaces the right-hand hints (the ⌘⏎ confirmation prompt). */
	notice?: string | null;
	onSelect(): void;
}

/** Command rows deliberately stay 36px tall for faster scanning; surrounding anatomy follows ui/styles.ts. */
function Row({ value, icon: Icon, title, hint, status, action, slash, shortcut, danger, notice, onSelect }: RowProps) {
	return (
		<Command.Item
			value={value}
			onSelect={onSelect}
			className={cn(
				"group flex h-9 cursor-default select-none items-center gap-2 rounded-sm px-row text-md text-fg",
				"data-[selected=true]:bg-accent-muted",
				danger && "text-err",
			)}
		>
			<Icon aria-hidden className={cn("size-4 shrink-0", danger ? "text-err" : "text-fg-muted group-data-[selected=true]:text-fg")} />
			<span className="flex min-w-0 flex-1 items-center gap-2">
				<span className="min-w-0 truncate font-medium">{title}</span>
				{hint && <span className="min-w-0 max-w-[45%] truncate text-fg-muted">{hint}</span>}
				{status}
			</span>
			{notice ? (
				<span role="status" className="shrink-0 font-mono text-xs text-err">
					{notice}
				</span>
			) : (
				<span className={cn(menuShortcut, "flex items-center gap-2")}>
					{action}
					{slash && <span className="rounded-sm bg-inset px-1.5 py-0.5 text-fg-muted group-data-[selected=true]:text-accent">{slash}</span>}
					{shortcut && <span>{shortcut}</span>}
				</span>
			)}
		</Command.Item>
	);
}

interface FooterProps {
	dangerValues: ReadonlySet<string>;
}

function Footer({ dangerValues }: FooterProps) {
	const { t } = useTranslation("palette");
	const selected = useCommandState(state => state.value);
	const chat = selected.startsWith("chat:");
	const file = selected.startsWith("file:");
	const danger = dangerValues.has(selected);
	return (
		<footer className="flex h-7 shrink-0 items-center gap-3 border-t border-border bg-canvas px-3 font-mono text-xs text-fg-faint">
			<span>↑↓ {t("footer.move")}</span>
			<span aria-hidden>·</span>
			<span>
				{danger ? MOD_ENTER : ENTER} {t(file ? "footer.openInFiles" : "footer.run")}
			</span>
			{chat && (
				<>
					<span aria-hidden>·</span>
					<span>
						{MOD_ENTER} {t("footer.split")}
					</span>
				</>
			)}
			{file && (
				<>
					<span aria-hidden>·</span>
					<span>
						{MOD_ENTER} {t("footer.mention")}
					</span>
				</>
			)}
			<span aria-hidden>·</span>
			<span>esc {t("footer.close")}</span>
		</footer>
	);
}

function PaletteBody() {
	const { t } = useTranslation("palette");
	const [query, setQuery] = useState("");
	const [armed, setArmed] = useState<string | null>(null);
	/** ⌘/Ctrl was held for the selection that is about to fire. */
	const modHeld = useRef(false);
	const ctx = commandContext();
	const commands = useCommands();
	const projects = useApp(state => state.projects);
	const tabs = useApp(state => state.tabs);
	const unseenChats = useApp(state => state.unseenChats);
	const currentChatId = useApp(state => (state.view === "chat" ? focusedTabId(state) : null));
	const chats = useAllChats();
	const typing = query.trim().length > 0;
	const files = useProjectFiles(ctx.projectPath, query);

	const close = () => useApp.getState().setPaletteOpen(false);

	const available = commands.filter(spec => spec.id !== "app.palette" && (spec.when?.(ctx) ?? true));
	const describe = (spec: CommandSpec) => ({
		text: t(spec.title),
		keywords: [...(spec.keywords ? keywordList(t(spec.keywords)) : []), ...(spec.hint ? [t(spec.hint)] : []), ...(spec.slash ? [spec.slash] : [])],
	});
	const actions = rank(
		available.filter(spec => spec.group !== "settings"),
		query,
		describe,
		typing ? 10 : Number.POSITIVE_INFINITY,
	);
	const settings = rank(
		available.filter(spec => spec.group === "settings"),
		query,
		describe,
		typing ? 6 : Number.POSITIVE_INFINITY,
	);
	const suggested = typing
		? []
		: mostUsed(
				available.map(spec => spec.id),
				STARTER_COMMANDS,
			).flatMap(id => available.find(spec => spec.id === id) ?? []);
	const projectName = (path: string) => projects.find(project => project.path === path)?.name ?? path.split(/[\\/]/).pop() ?? path;
	const chatTitle = (chat: PaletteChatItem) => chat.title || chat.preview || t("untitledChat");
	const allChats = useMemo(() => {
		const currentSessionFile = currentChatId ? (tabs.find(tab => tab.id === currentChatId)?.sessionFile ?? null) : null;
		const openTabs: PaletteOpenTabInfo[] = tabs
			.filter(tab => tab.id !== currentChatId)
			.map(tab => {
				const view = controllerFor(tab.id)?.getSnapshot() ?? null;
				const lastEntry = view?.guest?.entries.at(-1) ?? view?.history?.entries.at(-1);
				const lastTime = lastEntry ? Date.parse(lastEntry.timestamp) : Number.NaN;
				return {
					tab,
					title: liveChatTitle(view, tab.title),
					working: view?.working ?? false,
					unseen: tab.id in unseenChats,
					lastActivity: Number.isFinite(lastTime) ? lastTime : undefined,
				};
			});
		const savedChats = currentSessionFile ? chats.filter(chat => chat.file !== currentSessionFile) : chats;
		return mergePaletteChats(openTabs, savedChats);
	}, [tabs, unseenChats, chats, currentChatId]);
	const needle = query.trim().toLowerCase();
	// First messages are long; only a literal phrase match there counts, never scattered letters.
	const matchedChats = rank(
		allChats,
		query,
		chat => ({
			text: chatTitle(chat),
			keywords: [projectName(chat.projectPath), ...(chat.preview.toLowerCase().includes(needle) ? [chat.preview] : [])],
		}),
		typing ? 6 : 5,
	);
	const matchedFiles = useMemo(
		() => (typing && ctx.projectPath ? rankFiles(files, query, 8) : []),
		[typing, ctx.projectPath, files, query],
	);
	const nothing = typing && actions.length + settings.length + matchedChats.length + matchedFiles.length === 0;
	const dangerValues = new Set(available.filter(spec => spec.danger).flatMap(spec => [`cmd:${spec.id}`, `suggested:${spec.id}`]));
	const now = Date.now();

	const selectCommand = (spec: CommandSpec, value: string) => {
		if (spec.danger && !modHeld.current) {
			setArmed(value);
			return;
		}
		close();
		runCommand(spec, ctx);
	};

	const commandRow = (spec: CommandSpec, prefix: string) => {
		const value = `${prefix}:${spec.id}`;
		return (
			<Row
				key={value}
				value={value}
				icon={spec.icon ?? (spec.group === "settings" ? GearSix : CaretRight)}
				title={t(spec.title)}
				hint={spec.hint ? t(spec.hint) : null}
				slash={spec.slash}
				shortcut={spec.shortcut}
				danger={spec.danger}
				notice={armed === value ? t("confirmDanger", { keys: MOD_ENTER }) : null}
				onSelect={() => selectCommand(spec, value)}
			/>
		);
	};

	const groupClass = cn(
		"px-menu pb-menu",
		"**:[[cmdk-group-heading]]:px-row **:[[cmdk-group-heading]]:pb-1 **:[[cmdk-group-heading]]:pt-1.5",
		"**:[[cmdk-group-heading]]:text-xs **:[[cmdk-group-heading]]:font-semibold **:[[cmdk-group-heading]]:text-fg-faint",
		"**:[[cmdk-group]:not(:first-child)]:border-t **:[[cmdk-group]:not(:first-child)]:border-border",
	);

	return (
		<Command
			label={t("label")}
			shouldFilter={false}
			loop
			vimBindings={false}
			className="flex max-h-[min(560px,70vh)] flex-col"
			onKeyDownCapture={event => {
				if (event.key === "Enter") modHeld.current = event.metaKey || event.ctrlKey;
				else if (event.key !== "Meta" && event.key !== "Control") setArmed(null);
			}}
			onPointerDownCapture={event => {
				modHeld.current = event.metaKey || event.ctrlKey;
			}}
		>
			<div className="flex h-12 shrink-0 items-center gap-2.5 border-b border-border px-4">
				<MagnifyingGlass aria-hidden className="size-4 shrink-0 text-fg-faint" />
				<Command.Input
					value={query}
					onValueChange={next => {
						setQuery(next);
						setArmed(null);
					}}
					aria-label={t("inputLabel")}
					placeholder={t("placeholder")}
					className="h-full min-w-0 flex-1 bg-transparent text-base text-fg outline-none placeholder:text-fg-faint"
				/>
			</div>
			{/* cmdk measures its results into --cmdk-list-height; easing to it lets the panel grow and shrink with the results. */}
			<Command.List className="h-(--cmdk-list-height) max-h-[min(484px,calc(70vh-76px))] min-h-0 overflow-y-auto overscroll-contain transition-[height] duration-(--dur) ease-(--ease-out-quart) scroll-py-2 *:[[cmdk-list-sizer]]:py-1">
				{suggested.length > 0 && (
					<Command.Group heading={t("groups.suggested")} className={groupClass}>
						{suggested.map(spec => commandRow(spec, "suggested"))}
					</Command.Group>
				)}
				{actions.length > 0 && (
					<Command.Group heading={t("groups.actions")} className={groupClass}>
						{actions.map(spec => commandRow(spec, "cmd"))}
					</Command.Group>
				)}
				{matchedChats.length > 0 && (
					<Command.Group heading={t(typing ? "groups.chats" : "groups.recentChats")} className={groupClass}>
						{matchedChats.map(chat => (
							<Row
								key={chat.key}
								value={`chat:${chat.key}`}
								icon={ChatCenteredText}
								title={<SessionTitle title={chatTitle(chat)} />}
								hint={
									chat.lastPromptAt > 0
										? `${projectName(chat.projectPath)} · ${shortAgo(chat.lastPromptAt, now)}`
										: projectName(chat.projectPath)
								}
								status={
									chat.status ? (
										<StatusBadge
											tone={chat.status === "working" ? "info" : chat.status === "unseen" ? "warn" : "neutral"}
										>
											{t(`chatStatus.${chat.status}`)}
										</StatusBadge>
									) : undefined
								}
								onSelect={() => {
									close();
									if (chat.tabId) useApp.getState().activateTab(chat.tabId, { split: modHeld.current });
									else if (chat.session) useApp.getState().openSession(chat.session, { split: modHeld.current });
								}}
							/>
						))}
					</Command.Group>
				)}
				{matchedFiles.length > 0 && ctx.projectPath && (
					<Command.Group heading={t("groups.files")} className={groupClass}>
						{matchedFiles.map(path => (
							<Row
								key={path}
								value={`file:${path}`}
								icon={FileText}
								title={path}
								hint={`${projectName(ctx.projectPath ?? "")} · ${t("fileActions.openInFiles")}`}
								action={
									<button
										type="button"
										tabIndex={-1}
										className="shrink-0 rounded-sm border border-border bg-panel px-1.5 py-0.5 font-mono text-xs text-fg-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-ring"
										onPointerDown={event => {
											event.stopPropagation();
										}}
										onClick={event => {
											event.stopPropagation();
											close();
											void mentionFile(path, ctx.projectPath ?? "");
										}}
									>
										{t("fileActions.mention")}
									</button>
								}
								shortcut={ENTER}
								onSelect={() => {
									close();
									if (modHeld.current) {
										void mentionFile(path, ctx.projectPath ?? "");
									} else {
										void openPaletteFile(path, ctx.projectPath ?? "");
									}
								}}
							/>
						))}
					</Command.Group>
				)}
				{settings.length > 0 && (
					<Command.Group heading={t("groups.settings")} className={groupClass}>
						{settings.map(spec => commandRow(spec, "cmd"))}
					</Command.Group>
				)}
				{nothing && (
					<Command.Group heading={t("groups.noMatches")} className={groupClass}>
						<Row
							value="ask"
							icon={PaperPlaneRight}
							title={t("ask")}
							hint={`“${query.trim()}”`}
							shortcut={ENTER}
							onSelect={() => {
								close();
								void askOmp(query.trim()).catch((error: unknown) =>
									toast({ tone: "err", message: error instanceof Error ? error.message : String(error) }),
								);
							}}
						/>
					</Command.Group>
				)}
			</Command.List>
			<Footer dangerValues={dangerValues} />
		</Command>
	);
}

/** Mounted once at the app root; follows `useApp().paletteOpen`. */
export function PaletteHost() {
	const { t } = useTranslation("palette");
	const open = useApp(state => state.paletteOpen);
	return (
		<RD.Root open={open} onOpenChange={next => useApp.getState().setPaletteOpen(next)}>
			<RD.Portal>
				<RD.Overlay className="vo-scrim fixed inset-0 z-(--z-palette) bg-backdrop-soft vo-frost-soft" />
				<RD.Content
					aria-describedby={undefined}
					className={cn(
						"vo-dialog fixed left-1/2 top-[18vh] z-(--z-palette) w-160 max-w-[calc(100vw-32px)] -translate-x-1/2",
						"overflow-hidden rounded-lg border border-border-strong bg-panel text-fg shadow-(--shadow-overlay) outline-none",
					)}
				>
					<RD.Title className="sr-only">{t("label")}</RD.Title>
					<PaletteBody />
				</RD.Content>
			</RD.Portal>
		</RD.Root>
	);
}
