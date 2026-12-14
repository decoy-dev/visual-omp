import {
	Archive,
	ArrowDown,
	ArrowUp,
	BoxArrowUp,
	ChatCenteredDots,
	Columns,
	DotsThree,
	FolderOpen,
	PencilSimple,
	PushPin,
	PushPinSlash,
	Smiley,
	Trash,
	X,
} from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import { memo, type MouseEvent, type ReactNode, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { shallow } from "zustand/shallow";
import { folderName } from "../features/projects/format";
import { getCommand } from "../registry/commands";
import { closeChat, controllerFor, useApp } from "../state/app";
import { projectColorValue, useProjectColor } from "../state/projectColors";
import {
	Checkbox,
	cn,
	ContextMenu,
	ContextMenuContent,
	ContextMenuTrigger,
	IconButton,
	Kbd,
	Menu,
	MenuContent,
	MenuTrigger,
	SessionTitle,
	spring,
	toast,
	useMotionReduced,
	useRowCue,
} from "../ui";
import { type ChatHoverTarget, useChatHover, useHoverSuppression } from "./ChatHoverCard";
import { ChatStatusMark } from "./ChatStatusMark";
import { useSessionSelection } from "./hooks";
import type { CurrentChat, ProjectChat, SidebarChat } from "./sidebarRows";
import {
	ChangeChatIconDialog,
	contextKit,
	dropdownKit,
	hideWhileMenuOpen,
	IndicatorScope,
	MAC,
	type MenuKit,
	MOD,
	openSidebarChat,
	RelativeTime,
	RenameChatDialog,
	rowMenuOpen,
	showWhileMenuOpen,
	sidebarSelection,
} from "./sidebarShared";
import { TrashChatDialog } from "./trash";

/** Chat rows slide into their new place on reorder; new rows fade and rise, removed rows fade out. */
export function RowList({ chats, projectName }: { chats: (SidebarChat | ProjectChat)[]; projectName?: string }): ReactNode {
	const reduced = useMotionReduced();
	let layoutKey = "";
	for (const chat of chats) layoutKey += `${chat.key}\0`;
	return (
		<AnimatePresence initial={false} mode="popLayout">
			{chats.map(chat => (
				<motion.div
					key={chat.key}
					layout={reduced ? false : "position"}
					layoutDependency={layoutKey}
					initial={{ opacity: 0, y: reduced ? 0 : -4 }}
					animate={{ opacity: 1, y: 0 }}
					exit={{ opacity: 0 }}
					transition={spring.snappy}
				>
					{"projectName" in chat ? <ChatRow variant="flat" chat={chat} /> : <ChatRow chat={chat} projectName={projectName} />}
				</motion.div>
			))}
		</AnimatePresence>
	);
}

export type ChatRowProps =
	| { variant?: "tree"; chat: SidebarChat; projectName?: string }
	| { variant: "flat"; chat: ProjectChat }
	/** A Current chats row: project name as meta, Cmd+1-Cmd+9 `number` shown via #vo-sidebar[data-mod-held] CSS. */
	| { variant: "current"; chat: CurrentChat; number: number | null; onMove(tabId: string, delta: number): void; canMoveUp: boolean; canMoveDown: boolean };

/**
 * One chat. A Current chats row carries the raised selection pill and the Cmd+number; a Projects tree row of an open
 * chat shows only a quiet open marker, so the selection reads in one place.
 */
export const ChatRow = memo(function ChatRow(props: ChatRowProps): ReactNode {
	const { chat } = props;
	const current = props.variant === "current";
	const flat = props.variant === "flat";
	const { t } = useTranslation("shell");
	const session = chat.kind === "session" ? chat.session : null;
	const tabId = chat.tabId;
	const tab = useApp(state => (tabId ? (state.tabs.find(entry => entry.id === tabId) ?? null) : null));
	// Current chats and flat lists mark a colored project's chats with its color; the Projects tree already groups them.
	const projectColor = useProjectColor(flat ? props.chat.projectPath : current ? (tab?.projectPath ?? "") : "");
	const unseen = useApp(state => (tabId ? state.unseenChats[tabId] : undefined));
	const statusId = useId();
	const primary = useApp(state => state.view === "chat" && tabId !== null && state.activeTabId === tabId);
	const secondary = useApp(state => state.view === "chat" && tabId !== null && state.splitTabId === tabId);
	const pinned = session?.pinned ?? false;
	const controller = controllerFor(tabId);
	const liveView = useSessionSelection(controller, sidebarSelection, shallow);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [contextMenuOpen, setContextMenuOpen] = useState(false);
	const [dropdownOpen, setDropdownOpen] = useState(false);
	const rowRef = useRef<HTMLDivElement>(null);
	const titleButton = useRef<HTMLButtonElement>(null);
	const focusMovedTitle = useRef(false);
	const suppressFocusPreview = useRef(false);
	const hover = useChatHover();
	const move = (delta: number, fromMenu = false) => {
		if (!current) return;
		hover.dismiss();
		focusMovedTitle.current = fromMenu;
		props.onMove(props.chat.tabId, delta);
	};
	const onMenuCloseFocus = (event: Event) => {
		if (!focusMovedTitle.current) return;
		focusMovedTitle.current = false;
		event.preventDefault();
		suppressFocusPreview.current = true;
		titleButton.current?.focus();
		suppressFocusPreview.current = false;
	};
	const [renameSaved, setRenameSaved] = useState(false);
	const [changeIcon, setChangeIcon] = useState(false);
	useHoverSuppression(contextMenuOpen || dropdownOpen || confirmDelete || renameSaved || changeIcon);
	const resolvedProjectPath = flat ? props.chat.projectPath : (tab?.projectPath ?? session?.cwd ?? "");
	const resolvedProjectName = flat || current ? props.chat.projectName : (props.projectName ?? folderName(resolvedProjectPath));
	const hoverTarget = useMemo<ChatHoverTarget>(
		() => ({
			key: chat.key,
			variant: current ? "current" : flat ? "flat" : "tree",
			chat,
			projectPath: resolvedProjectPath,
			projectName: resolvedProjectName,
		}),
		[chat, current, flat, resolvedProjectPath, resolvedProjectName],
	);
	useEffect(() => () => hover.dismissIfKey(chat.key), [hover, chat.key]);
	const scope = useContext(IndicatorScope);
	const status = liveView.status;
	const title = liveView.title ?? session?.title ?? tab?.title ?? session?.preview ?? t(session ? "sidebar.untitled" : "chat.newTitle");
	const active = primary || secondary;
	// An open chat lights up as omp adds to its transcript; a saved one as its file changes (omp in a terminal). The
	// chat on screen does not.
	const cueRef = useRef<HTMLSpanElement>(null);
	useRowCue(cueRef, active ? null : controller ? liveView.updates : session?.updatedAt ?? null);
	const rename = getCommand("chat.rename");
	const renameContext = controller ? { session: controller, projectPath: controller.projectPath } : null;
	const liveRename = rename !== undefined && renameContext !== null && Boolean(liveView?.host && liveView.host.phase !== "exited") && (rename.when?.(renameContext) ?? true);
	const canRename = liveRename || session !== null;

	const open = (event?: MouseEvent) => openSidebarChat(chat, event?.metaKey || event?.ctrlKey);
	const togglePin = () => {
		if (!session) return;
		void window.vomp.invoke("sessions:pin", session.file)
			.then(() => useApp.getState().loadSessions(session.cwd))
			.catch(error => toast({ message: error instanceof Error ? error.message : String(error), tone: "err" }));
	};
	const toggleArchive = () => {
		const prefs = useApp.getState().prefs;
		if (!prefs || !session) return;
		const ids = new Set([session.id, ...(session.previousSessionIds ?? [])]);
		const list = session.archived ? prefs.archivedSessions.filter(id => !ids.has(id)) : [...prefs.archivedSessions, session.id];
		void useApp.getState().setPrefs({ archivedSessions: list }).then(() => useApp.getState().loadSessions(session.cwd));
	};

	const items = (kit: MenuKit) => (
		<>
			<kit.Item icon={<ChatCenteredDots />} onSelect={() => open()}>
				{t("sidebar.open")}
			</kit.Item>
			{!primary && (
				<kit.Item icon={<Columns />} shortcut={`${MOD}click`} onSelect={() => openSidebarChat(chat, true)}>
					{t("sidebar.openSplit")}
				</kit.Item>
			)}
			{tabId && (
				<kit.Item icon={<X />} onSelect={() => void closeChat(tabId)}>
					{t("sidebar.close")}
				</kit.Item>
			)}
			{current && (
				<>
					<kit.Item icon={<ArrowUp />} disabled={!props.canMoveUp} shortcut={`${MAC ? "⌥" : "Alt+"}↑`} onSelect={() => move(-1, true)}>
						{t("sidebar.moveUp")}
					</kit.Item>
					<kit.Item icon={<ArrowDown />} disabled={!props.canMoveDown} shortcut={`${MAC ? "⌥" : "Alt+"}↓`} onSelect={() => move(1, true)}>
						{t("sidebar.moveDown")}
					</kit.Item>
				</>
			)}
			{canRename && (
				<kit.Item
					icon={<PencilSimple />}
					onSelect={() => {
						if (liveRename && renameContext) void rename!.run(renameContext);
						else setRenameSaved(true);
					}}
				>
					{t("sidebar.rename")}
				</kit.Item>
			)}
			{canRename && (
				<kit.Item icon={<Smiley />} onSelect={() => setChangeIcon(true)}>
					{t("sidebar.changeIcon")}
				</kit.Item>
			)}
			{session && (
				<>
					<kit.Item icon={pinned ? <PushPinSlash /> : <PushPin />} onSelect={togglePin}>
						{pinned ? t("sidebar.unpinChat") : t("sidebar.pinChat")}
					</kit.Item>
					<kit.Item icon={session.archived ? <BoxArrowUp /> : <Archive />} onSelect={toggleArchive}>
						{session.archived ? t("sidebar.unarchive") : t("sidebar.archive")}
					</kit.Item>
					<kit.Item icon={<FolderOpen />} onSelect={() => void window.vomp.invoke("app:showItem", session.file)}>
						{t("sidebar.reveal")}
					</kit.Item>
					<kit.Separator />
					<kit.Item icon={<Trash />} danger onSelect={() => setConfirmDelete(true)}>
						{t("sidebar.delete")}
					</kit.Item>
				</>
			)}
		</>
	);

	return (
		<>
			<ContextMenu
				onOpenChange={open => {
					setContextMenuOpen(open);
					if (open) hover.dismiss();
				}}
			>
				<ContextMenuTrigger asChild>
					<div
						ref={rowRef}
						className={cn(
							"group relative isolate flex h-8 items-center gap-2 rounded-md pr-1 text-md",
							current || flat ? "@container/row pl-row" : "pl-7",
							current && active
								? "font-medium text-fg [--mark-overlay:var(--pill)]"
								: cn("text-fg-muted hover:bg-hover hover:text-fg hover:[--mark-overlay:var(--hover)]", rowMenuOpen),
						)}
					>
						<span ref={cueRef} aria-hidden className="pointer-events-none absolute inset-0 -z-10 rounded-md bg-accent-muted opacity-0" />
						{/* A short rounded bar, not a full-height stripe: DESIGN §3.2 "Project accent". */}
						{projectColor && (
							<span
								aria-hidden
								data-project-accent
								className="pointer-events-none absolute top-1/2 left-0.5 h-3.5 w-[3px] -translate-y-1/2 rounded-full"
								style={{ background: projectColorValue(projectColor) }}
							/>
						)}
						{current && active && (
							<motion.span
								aria-hidden
								layoutId={`${scope}-current-${primary ? "active" : "split"}`}
								transition={spring.snappy}
								className="absolute inset-0 -z-10 rounded-md bg-pill shadow-(--shadow-pill)"
							/>
						)}
						<ChatStatusMark id={statusId} status={status} label={t(`sidebar.status.${status}`)} quiet={!current && tabId !== null} unseen={unseen} nativeTitle={false} />
						<button
							type="button"
							ref={titleButton}
							className={cn(
								"flex-auto shrink-100 truncate text-left outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:outline-2 focus-visible:after:outline-ring",
								// The title gives way first, down to 60% of a Current chats row; then the project name shrinks.
								current || flat ? "min-w-3/5" : "min-w-0",
								unseen && "font-semibold text-fg",
							)}
							data-row-title
							data-current-tab={current ? tabId : undefined}
							aria-current={current && active ? "true" : undefined}
							aria-describedby={unseen ? statusId : undefined}
							aria-keyshortcuts={current ? `${props.number ? `${MAC ? "Meta" : "Control"}+${props.number} ` : ""}Alt+ArrowUp Alt+ArrowDown` : undefined}
							onPointerEnter={event => {
								if (event.pointerType !== "touch" && rowRef.current) hover.enter(hoverTarget, rowRef.current, event.currentTarget);
							}}
							onPointerLeave={event => {
								if (event.pointerType !== "touch") hover.leave(chat.key);
							}}
							onPointerDown={() => hover.dismiss()}
							onFocus={event => {
								if (!suppressFocusPreview.current && rowRef.current && event.currentTarget.matches(":focus-visible")) {
									hover.focus(hoverTarget, rowRef.current, event.currentTarget);
								}
							}}
							onBlur={() => hover.blur(chat.key)}
							onClick={event => {
								hover.dismiss();
								open(event);
							}}
							onAuxClick={event => {
								// Middle-click closes an open chat.
								if (event.button === 1 && tabId) {
									hover.dismiss();
									void closeChat(tabId);
								}
							}}
							onKeyDown={event => {
								if (current && event.altKey && !event.ctrlKey && !event.metaKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
									event.preventDefault();
									move(event.key === "ArrowUp" ? -1 : 1);
									return;
								}
								if (event.key === "Delete" && tabId) {
									event.preventDefault();
									hover.dismiss();
									void closeChat(tabId);
								}
							}}
						>
							<SessionTitle title={title} nativeTitle={false} />
						</button>
						{!current && pinned && <PushPin className="size-3 shrink-0 text-fg-faint" aria-hidden />}
						{current ? (
							<>
								{props.number !== null && <Kbd className={cn("vo-mod-kbd shrink-0", hideWhileMenuOpen)}>{`${MOD}${props.number}`}</Kbd>}
								{/* Up to 72px of project name; hidden when fewer than about six characters would fit beside the title. */}
								<span
									className={cn(
										"flex max-w-18 min-w-0 items-center gap-1 font-mono text-xs text-fg-faint group-hover:hidden group-focus-within:hidden @max-[10.875rem]/row:hidden",
										props.number !== null && "vo-mod-meta",
										hideWhileMenuOpen,
									)}
								>
									<span className="truncate">{props.chat.projectName}</span>
								</span>
							</>
						) : flat ? (
							<span
								className={cn(
									"flex max-w-18 min-w-0 items-center gap-1 font-mono text-xs text-fg-faint group-hover:hidden group-focus-within:hidden @max-[10.875rem]/row:hidden",
									hideWhileMenuOpen,
								)}
							>
								<span className="truncate">{props.chat.projectName}</span>
							</span>
						) : (
							<span className={cn("shrink-0 font-mono text-xs text-fg-faint group-hover:hidden group-focus-within:hidden", hideWhileMenuOpen)}>
								{session ? <RelativeTime at={session.lastPromptAt} /> : null}
							</span>
						)}
						<Menu
							onOpenChange={open => {
								setDropdownOpen(open);
								if (open) hover.dismiss();
							}}
						>
							<MenuTrigger asChild>
								<IconButton
									// `!` beats the button's own `inline-flex`; `cn` joins classes without resolving conflicts.
									className={cn("relative hidden! group-hover:inline-flex! group-focus-within:inline-flex! data-[state=open]:inline-flex!", showWhileMenuOpen)}
									label={t("sidebar.chatMenu")}
									icon={<DotsThree />}
									size="sm"
									onPointerEnter={() => hover.dismiss()}
								/>
							</MenuTrigger>
							<MenuContent align="end" onCloseAutoFocus={onMenuCloseFocus}>{items(dropdownKit)}</MenuContent>
						</Menu>
					</div>
				</ContextMenuTrigger>
				<ContextMenuContent onCloseAutoFocus={onMenuCloseFocus}>{items(contextKit)}</ContextMenuContent>
			</ContextMenu>
			<TrashChatDialog
				open={confirmDelete}
				onOpenChange={setConfirmDelete}
				title={title}
				target={session ? { file: session.file, cwd: session.cwd, tabId } : null}
			/>
			{renameSaved && session && <RenameChatDialog session={session} close={() => setRenameSaved(false)} />}
			{changeIcon && <ChangeChatIconDialog title={title} live={liveRename ? controller ?? null : null} session={session} close={() => setChangeIcon(false)} />}
		</>
	);
});

/**
 * A Current chats row while chats are being selected: a checkbox named by the chat's title, described by its status,
 * with the whole row as its label. It has no menus, drag, open or close gestures.
 */
export const SelectChatRow = memo(function SelectChatRow({
	chat,
	checked,
	onCheckedChange,
}: {
	chat: CurrentChat;
	checked: boolean;
	onCheckedChange(checked: boolean): void;
}): ReactNode {
	const { t } = useTranslation("shell");
	const session = chat.kind === "session" ? chat.session : null;
	const tabTitle = useApp(state => state.tabs.find(entry => entry.id === chat.tabId)?.title ?? null);
	const unseen = useApp(state => state.unseenChats[chat.tabId]);
	const liveView = useSessionSelection(controllerFor(chat.tabId), sidebarSelection, shallow);
	const active = useApp(state => state.view === "chat" && (state.activeTabId === chat.tabId || state.splitTabId === chat.tabId));
	const inputId = useId();
	const statusId = useId();
	const title = liveView.title ?? session?.title ?? tabTitle ?? session?.preview ?? t(session ? "sidebar.untitled" : "chat.newTitle");
	return (
		<div
			className={cn(
				"relative isolate flex h-8 items-center gap-2 rounded-md pr-1 pl-row text-md has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-ring",
				active ? "font-medium text-fg [--mark-overlay:var(--pill)]" : "text-fg-muted hover:bg-hover hover:text-fg hover:[--mark-overlay:var(--hover)]",
			)}
		>
			{/* The open chat keeps its pill: selection is shown by the checkboxes, not by the row. */}
			{active && <span aria-hidden className="absolute inset-0 -z-10 rounded-md bg-pill shadow-(--shadow-pill)" />}
			<Checkbox id={inputId} checked={checked} onCheckedChange={onCheckedChange} aria-label={title} aria-describedby={statusId} data-select-chat={chat.tabId} />
			{/* The label's overlay makes the whole row toggle the checkbox. */}
			<label htmlFor={inputId} className="flex min-w-0 flex-1 cursor-default items-center gap-2 after:absolute after:inset-0 after:rounded-md">
				<ChatStatusMark id={statusId} status={liveView.status} label={t(`sidebar.status.${liveView.status}`)} unseen={unseen} />
				<SessionTitle title={title} />
			</label>
		</div>
	);
});
