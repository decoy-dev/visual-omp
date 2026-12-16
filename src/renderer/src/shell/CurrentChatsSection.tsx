import { Broom, CheckSquare, DotsThree, X } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { closeAllChats, closeChats, closeIdleChats, controllerFor, useApp } from "../state/app";
import { Button, Checkbox, cn, duration, IconButton, Menu, MenuContent, MenuItem, MenuTrigger, SectionLabel, spring, useMotionReduced } from "../ui";
import { useChatHover, useHoverSuppression } from "./ChatHoverCard";
import { chatTitle } from "./hooks";
import { ChatRow, SelectChatRow } from "./SidebarChatRow";
import { type CurrentChat, currentChatMoveIndex } from "./sidebarRows";

/** Unseen open chats appear first; manual moves change tab order within the source group. */
export function CurrentChats({ chats }: { chats: CurrentChat[] }): ReactNode {
	const { t } = useTranslation("shell");
	const hover = useChatHover();
	const tabs = useApp(state => state.tabs);
	const unseenChats = useApp(state => state.unseenChats);
	const reduced = useMotionReduced();
	const { ordered, unseenCount } = useMemo(() => {
		const unseen: CurrentChat[] = [];
		const seen: CurrentChat[] = [];
		for (const chat of chats) (unseenChats[chat.tabId] ? unseen : seen).push(chat);
		return { ordered: [...unseen, ...seen], unseenCount: unseen.length };
	}, [chats, unseenChats]);
	const [dragId, setDragId] = useState<string | null>(null);
	const [dropIndex, setDropIndex] = useState<number | null>(null);
	const [announcement, setAnnouncement] = useState({ text: "", sequence: 0 });
	const sectionRef = useRef<HTMLElement>(null);
	const menuTrigger = useRef<HTMLButtonElement>(null);
	const [selecting, setSelecting] = useState(false);
	const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
	useHoverSuppression(dragId !== null || selecting);
	/** Where focus goes when selection ends: the menu trigger after Done or Escape; nowhere after a close, whose dialog places it. */
	const refocusMenu = useRef(false);
	const displayed = ordered.map(chat => chat.tabId);
	// Selection is keyed by tab id: closed chats leave it, new chats start unchecked, and chats hidden by search stay selected.
	const selectedIds = tabs.flatMap(tab => (selected.has(tab.id) ? [tab.id] : []));
	const hiddenSelected = selectedIds.filter(id => !displayed.includes(id)).length;
	const filtering = chats.length < tabs.length;
	const visibleSelected = displayed.filter(id => selected.has(id)).length;
	const announce = (text: string) => setAnnouncement(previous => ({ text, sequence: previous.sequence + 1 }));
	const endSelection = (refocus: boolean) => {
		refocusMenu.current = refocus;
		setSelecting(false);
		setSelected(new Set());
		announce(t("sidebar.selectionOff"));
	};
	useEffect(() => {
		const frame = requestAnimationFrame(() => {
			if (selecting) sectionRef.current?.querySelector<HTMLInputElement>("input[data-select-chat]")?.focus();
			else if (refocusMenu.current) menuTrigger.current?.focus();
			refocusMenu.current = false;
		});
		return () => cancelAnimationFrame(frame);
	}, [selecting]);
	useEffect(() => {
		if (selecting && tabs.length === 0) endSelection(false);
	});
	const toggle = (ids: readonly string[], checked: boolean) =>
		setSelected(previous => {
			const next = new Set(previous);
			for (const id of ids) {
				if (checked) next.add(id);
				else next.delete(id);
			}
			return next;
		});
	const closeSelected = async () => {
		if ((await closeChats(selectedIds, "selected")) !== null) endSelection(false);
	};
	const layoutKey = `${displayed.join("\0")}\0${unseenCount}`;
	const moveTo = (tabId: string, position: number) => {
		const state = useApp.getState();
		const from = state.tabs.findIndex(tab => tab.id === tabId);
		const to = currentChatMoveIndex(state.tabs.map(tab => tab.id), displayed, state.unseenChats, tabId, position);
		if (to < 0) return;
		state.moveTab(tabId, to);
		const group = displayed.filter(id => Boolean(state.unseenChats[id]) === Boolean(state.unseenChats[tabId]));
		const groupStart = displayed.indexOf(group[0]!);
		const actual = Math.max(groupStart, Math.min(groupStart + group.length - 1, position));
		const chat = ordered.find(chat => chat.tabId === tabId);
		const session = chat?.kind === "session" ? chat.session : null;
		// The same title the row shows, so the announcement names the chat the person sees.
		const title =
			chatTitle(controllerFor(tabId)?.getSnapshot() ?? null, session?.title ?? state.tabs.find(tab => tab.id === tabId)?.title ?? null) ??
			session?.preview ??
			t(session ? "sidebar.untitled" : "chat.newTitle");
		announce(from === to ? t("sidebar.groupBoundary") : t("sidebar.moved", { title, position: actual + 1, count: ordered.length }));
	};
	const orderedRef = useRef(ordered);
	orderedRef.current = ordered;
	const moveToRef = useRef(moveTo);
	moveToRef.current = moveTo;
	const onMoveRow = useCallback((tabId: string, delta: number) => {
		const position = orderedRef.current.findIndex(entry => entry.tabId === tabId);
		if (position >= 0) moveToRef.current(tabId, position + delta);
	}, []);
	// While selecting, a search with no matching chats keeps Done, Close and the hidden-selection note.
	if (chats.length === 0 && !selecting) return null;
	return (
		<section
			ref={sectionRef}
			aria-label={t("sidebar.current")}
			data-chat-selection={selecting || undefined}
			className="relative mb-stack flex flex-col gap-px"
			onKeyDown={event => {
				if (!selecting || event.key !== "Escape") return;
				event.preventDefault();
				event.stopPropagation();
				endSelection(true);
			}}
		>
			<div className="flex h-7 items-center gap-1 pl-row">
				<SectionLabel as="h2" className="min-w-0 flex-1">
					{t("sidebar.current")}
				</SectionLabel>
				{selecting ? (
					<Button size="sm" variant="ghost" onClick={() => endSelection(true)}>
						{t("sidebar.selectDone")}
					</Button>
				) : (
					<Menu>
						<MenuTrigger asChild>
							<IconButton ref={menuTrigger} size="sm" icon={<DotsThree />} label={t("sidebar.currentMenu")} />
						</MenuTrigger>
						<MenuContent align="end">
							<MenuItem
								icon={<CheckSquare />}
								onSelect={() => {
									hover.dismiss();
									setSelecting(true);
									announce(t("sidebar.selectionOn"));
								}}
							>
								{t("sidebar.selectChats")}
							</MenuItem>
							<MenuItem icon={<Broom />} onSelect={() => void closeIdleChats()}>
								{t("sidebar.closeIdle")}
							</MenuItem>
							<MenuItem icon={<X />} onSelect={() => void closeAllChats()}>
								{t("sidebar.closeAll")}
							</MenuItem>
						</MenuContent>
					</Menu>
				)}
			</div>
			{selecting && (
				<div className="flex flex-col gap-1 pr-1 pb-1 pl-row">
					<Checkbox
						label={<span className="text-sm">{t(filtering ? "sidebar.selectAllVisible" : "sidebar.selectAll")}</span>}
						checked={visibleSelected > 0 && visibleSelected === displayed.length}
						indeterminate={visibleSelected > 0 && visibleSelected < displayed.length}
						disabled={displayed.length === 0}
						onCheckedChange={checked => toggle(displayed, checked)}
					/>
					<div className="flex items-center gap-2">
						<span className="min-w-0 flex-1 text-sm text-fg-muted" aria-live="polite">
							{t("sidebar.selectedCount", { count: selectedIds.length, total: tabs.length })}
						</span>
						<Button size="sm" variant="secondary" disabled={selectedIds.length === 0} aria-label={t("sidebar.closeSelectedLabel")} onClick={() => void closeSelected()}>
							{t("sidebar.closeSelected")}
						</Button>
					</div>
					{hiddenSelected > 0 && <p className="text-sm text-fg-muted">{t("sidebar.selectedHidden", { count: hiddenSelected })}</p>}
				</div>
			)}
			<div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
				<span key={announcement.sequence}>{announcement.text}</span>
			</div>
			<AnimatePresence initial={false}>
				{ordered.map((chat, position) => {
					const index = tabs.findIndex(tab => tab.id === chat.tabId);
					return (
						<motion.div
							key={chat.key}
							layout={reduced ? false : "position"}
							layoutDependency={layoutKey}
							initial={{ opacity: 0, y: reduced ? 0 : -4 }}
							animate={{ opacity: 1, y: 0 }}
							exit={reduced ? { opacity: 0, transition: { duration: duration.fast } } : { opacity: 0, height: 0, overflow: "hidden", transition: { duration: duration.fast } }}
							transition={spring.snappy}
						>
							{unseenCount > 0 && position === unseenCount && <div aria-hidden className="mx-row my-1 h-px bg-border" />}
							{selecting ? (
								<SelectChatRow chat={chat} checked={selected.has(chat.tabId)} onCheckedChange={checked => toggle([chat.tabId], checked)} />
							) : (
								<div
									draggable
									onDragStart={event => {
										hover.dismiss();
										setDragId(chat.tabId);
										event.dataTransfer.effectAllowed = "move";
										event.dataTransfer.setData("application/x-vomp-chat", chat.tabId);
									}}
									onDragEnd={() => {
										setDragId(null);
										setDropIndex(null);
									}}
									onDragOver={event => {
										if (!dragId) return;
										event.preventDefault();
										event.stopPropagation();
										event.dataTransfer.dropEffect = "move";
										const box = event.currentTarget.getBoundingClientRect();
										const group = ordered.map((entry, index) => (Boolean(unseenChats[entry.tabId]) === Boolean(unseenChats[dragId]) ? index : -1)).filter(index => index >= 0);
										const target = event.clientY > box.top + box.height / 2 ? position + 1 : position;
										setDropIndex(Math.max(group[0]!, Math.min(group.at(-1)! + 1, target)));
									}}
									onDrop={event => {
										if (!dragId || dropIndex === null) return;
										event.preventDefault();
										event.stopPropagation();
										const from = displayed.indexOf(dragId);
										moveTo(dragId, from < dropIndex ? dropIndex - 1 : dropIndex);
										sectionRef.current?.querySelector<HTMLButtonElement>(`button[data-current-tab="${CSS.escape(dragId)}"]`)?.focus();
										setDragId(null);
										setDropIndex(null);
									}}
									className={cn(
										"relative",
										dragId === chat.tabId && "opacity-50",
										dragId && dropIndex === position && "before:absolute before:-top-px before:inset-x-row before:h-0.5 before:bg-accent",
										dragId && dropIndex === position + 1 && position === ordered.length - 1 && "after:absolute after:-bottom-px after:inset-x-row after:h-0.5 after:bg-accent",
									)}
								>
									<ChatRow
										variant="current"
										chat={chat}
										number={index >= 0 && index < 9 ? index + 1 : null}
										onMove={onMoveRow}
										canMoveUp={position > 0 && Boolean(unseenChats[ordered[position - 1]!.tabId]) === Boolean(unseenChats[chat.tabId])}
										canMoveDown={position < ordered.length - 1 && Boolean(unseenChats[ordered[position + 1]!.tabId]) === Boolean(unseenChats[chat.tabId])}
									/>
								</div>
							)}
						</motion.div>
					);
				})}
			</AnimatePresence>
		</section>
	);
}
