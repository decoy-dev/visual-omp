/**
 * Lazy-loaded floating preview card body for hovered or keyboard-focused sidebar chat rows (DESIGN §3.2).
 * Loaded on hover intent or during idle preloading so model, work-summary and notice helpers stay out of the entry chunk.
 */
import { Clock, Cpu, Folder, FolderMinus, ListChecks } from "@phosphor-icons/react";
import { type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useBranchEntries } from "../chat/branch";
import { useComposerDrafts } from "../chat/composer/drafts";
import { composerModel } from "../collab/lib/modelFallback";
import { backgroundJobs, helpersMayRun, helpersOf, latestTodo, ompRunning, runningHelpers, workSummary } from "../features/panes/derive";
import { tildePath } from "../features/projects/folders/paths";
import { folderName } from "../features/projects/format";
import { useShares } from "../features/projects/share-store";
import { controllerFor, useApp } from "../state/app";
import { projectColorValue, useProjectColor } from "../state/projectColors";
import { scheduledPromptsStateForDisplay } from "../state/scheduledPrompts";
import { liveEntries, type SessionView } from "../state/session";
import { Chip, cn, contextZone, Kbd, SessionTitle } from "../ui";
import { floatingSurface } from "../ui/styles";
import type { ActiveChatHover, ChatHoverTarget } from "./ChatHoverCard";
import { ChatStatusMark } from "./ChatStatusMark";
import { chatActivityKey, chatStatus, chatTitle, elapsed, useNow, useSessionView } from "./hooks";
import {
	chatCreatedAt,
	chatUpdatedAt,
	formatHoverCreated,
	formatHoverModelName,
	formatHoverUpdated,
	type HoverPosition,
	type HoverTimeLabels,
	resolveHoverPosition,
	resolveHoverSnippet,
	shouldShowCreated,
} from "./chatHoverInfo";

const MAC = window.vomp.platform === "darwin";
const MOD = MAC ? "⌘" : "Ctrl+";

const ESTIMATED_CARD_WIDTH = 320;
const ESTIMATED_CARD_HEIGHT = 184;

function readPosition(anchorEl: HTMLElement, sidebarEl: HTMLElement | null, width: number, height: number): HoverPosition {
	return resolveHoverPosition(
		anchorEl.getBoundingClientRect(),
		sidebarEl ? sidebarEl.getBoundingClientRect() : null,
		{ width, height },
		{ width: window.innerWidth, height: window.innerHeight },
	);
}

export interface ChatHoverPortalProps {
	previewId: string;
	active: ActiveChatHover;
	sidebarRef: RefObject<HTMLElement | null>;
	sidebarWidth: number;
	onDisconnect(): void;
}

export function ChatHoverPortal({ previewId, active, sidebarRef, sidebarWidth, onDisconnect }: ChatHoverPortalProps): ReactNode {
	const cardRef = useRef<HTMLDivElement>(null);
	const unseen = useApp(state => (active.target.chat.tabId ? state.unseenChats[active.target.chat.tabId] : undefined));
	const [position, setPosition] = useState<HoverPosition>(() =>
		readPosition(active.anchorEl, sidebarRef.current, ESTIMATED_CARD_WIDTH, ESTIMATED_CARD_HEIGHT),
	);

	// Link aria-describedby directly on the single open trigger button without subscribing unhovered rows.
	useEffect(() => {
		const trigger = active.triggerEl;
		if (!trigger?.isConnected) return;
		const existing = (trigger.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
		if (!existing.includes(previewId)) {
			trigger.setAttribute("aria-describedby", [...existing, previewId].join(" "));
		}
		return () => {
			const next = (trigger.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(id => id && id !== previewId);
			if (next.length > 0) trigger.setAttribute("aria-describedby", next.join(" "));
			else trigger.removeAttribute("aria-describedby");
		};
	}, [active.triggerEl, previewId, unseen]);

	const measure = useCallback(() => {
		if (!active.anchorEl.isConnected) {
			onDisconnect();
			return;
		}
		const card = cardRef.current;
		const width = card?.offsetWidth || ESTIMATED_CARD_WIDTH;
		const height = Math.min(card?.offsetHeight || ESTIMATED_CARD_HEIGHT, Math.max(80, window.innerHeight - 44));
		const next = readPosition(active.anchorEl, sidebarRef.current, width, height);
		setPosition(previous => (previous.left === next.left && previous.top === next.top && previous.side === next.side ? previous : next));
	}, [active.anchorEl, sidebarRef, onDisconnect]);

	useLayoutEffect(() => {
		measure();
	}, [measure, active.target.key, sidebarWidth]);

	useEffect(() => {
		const card = cardRef.current;
		const observer = typeof ResizeObserver === "function" && card ? new ResizeObserver(measure) : null;
		if (card && observer) observer.observe(card);
		window.addEventListener("resize", measure);
		return () => {
			observer?.disconnect();
			window.removeEventListener("resize", measure);
		};
	}, [measure]);

	return createPortal(
		<div
			ref={cardRef}
			id={previewId}
			role="tooltip"
			data-chat-hover-card=""
			data-side={position.side}
			data-state="open"
			style={{ left: position.left, top: position.top }}
			className={cn(floatingSurface, "pointer-events-none fixed max-h-[calc(100vh-44px)] w-80 max-w-[calc(100vw-16px)] overflow-hidden select-none p-3")}
		>
			<ChatHoverCardContent target={active.target} />
		</div>,
		document.body,
	);
}

/** Resolve the live or saved chat's model, active work and status details only while this single card is mounted. */
function ChatHoverCardContent({ target }: { target: ChatHoverTarget }): ReactNode {
	const { t } = useTranslation(["shell", "chat", "tools", "panes"]);
	const { chat, variant } = target;
	const tabId = chat.tabId;
	const fallbackSession = chat.kind === "session" ? chat.session : null;
	const tab = useApp(state => (tabId ? (state.tabs.find(entry => entry.id === tabId) ?? null) : null));
	const tabIndex = useApp(state => (variant === "current" && tabId ? state.tabs.findIndex(entry => entry.id === tabId) : -1));
	const projectPath = tab?.projectPath ?? fallbackSession?.cwd ?? target.projectPath;
	const session = useApp(state => {
		const file = fallbackSession?.file ?? tab?.sessionFile;
		if (!file) return fallbackSession;
		const list = state.sessionsByProject[projectPath];
		return list?.find(entry => entry.file === file || entry.previousSessionFiles?.includes(file)) ?? fallbackSession;
	});
	const project = useApp(state => state.projects.find(entry => entry.path === projectPath) ?? null);
	const unseen = useApp(state => (tabId ? state.unseenChats[tabId] : undefined));
	const projectColor = useProjectColor(projectPath);
	const homeDir = useApp(state => state.homeDir);

	const controller = controllerFor(tabId);
	const view = useSessionView(controller);
	const status = chatStatus(view);
	const now = useNow(status === "working" || status === "helpersWorking" ? 1000 : 30_000);

	const draftText = useComposerDrafts(state => (tabId ? (state.drafts[tabId] ?? "") : ""));
	const attachmentCount = useComposerDrafts(state => (tabId ? (state.attachments[tabId]?.length ?? 0) : 0));
	const hostId = view?.host?.hostId ?? null;
	const share = useShares(state => (hostId ? state.byHost[hostId] : undefined));

	const live = liveEntries(view);
	const shown = useBranchEntries(live, view?.displayLeaf ?? null, view?.history ?? null);
	const entries = live ?? view?.history?.entries ?? null;

	const title =
		chatTitle(view, session?.title ?? tab?.title ?? null)
		?? session?.preview
		?? t(session ? "sidebar.untitled" : "chat.newTitle");
	const projectName = project?.name ?? (target.projectName || folderName(projectPath));
	const projectExists = project ? project.exists : true;
	const displayPath = projectPath ? tildePath(projectPath, homeDir) : null;
	const shortcutNumber = variant === "current" && tabIndex >= 0 && tabIndex < 9 ? tabIndex + 1 : null;

	const { statusLabel, statusTone, statusDetail } = describeHoverStatus(status, unseen, view, now, t);
	const snippet = useMemo(
		() => resolveHoverSnippet({ title, status, unseen, view, session, draftText }),
		[title, status, unseen, view, session, draftText],
	);

	const updatedAt = chatUpdatedAt(session, view);
	const createdAt = chatCreatedAt(session, view);
	const timeLabels = useMemo<HoverTimeLabels>(
		() => ({
			updatedJustNow: time => t("sidebar.hover.updatedJustNow", { time }),
			updatedAgo: (ago, time) => t("sidebar.hover.updatedAgo", { ago, time }),
			updatedExact: date => t("sidebar.hover.updatedExact", { date }),
			yesterday: time => t("sidebar.hover.yesterday", { time }),
			created: date => t("sidebar.hover.created", { date }),
		}),
		[t],
	);
	const updatedText = updatedAt !== null ? formatHoverUpdated(updatedAt, now, timeLabels) : null;
	const createdText = shouldShowCreated(createdAt, updatedAt) && createdAt !== null ? formatHoverCreated(createdAt, now, timeLabels) : null;

	const modelState = useMemo(() => {
		if (!view) return null;
		const { model, fallback } = composerModel(shown, view.guest?.state?.model, view.guest?.stream ?? null);
		return { name: formatHoverModelName(model), fallback: fallback !== null };
	}, [view, shown]);
	const rawContextPercent = view?.guest?.state?.contextUsage?.percent;
	const contextPercent = typeof rawContextPercent === "number" && Number.isFinite(rawContextPercent) ? rawContextPercent : null;
	const contextTone = contextPercent !== null ? contextZone(contextPercent) : "normal";

	const work = useMemo(() => {
		if (!view) return null;
		const guest = view.guest;
		return workSummary(
			latestTodo(shown),
			helpersOf(guest ? { agents: guest.agents, progress: guest.progress, lifecycle: guest.lifecycle } : null, helpersMayRun(view)),
			entries ? backgroundJobs(entries, ompRunning(view), guest?.activeTools, guest?.backgroundTools, null, undefined, view.host?.processStartedAt) : [],
		);
	}, [view, shown, entries]);

	const flags: string[] = [];
	if (session?.pinned) flags.push(t("sidebar.hover.pinned"));
	if (session?.archived) flags.push(t("sidebar.hover.archived"));
	if (share && share.phase === "live") {
		flags.push(share.remoteGuests > 0 ? t("sidebar.hover.sharedCount", { count: share.remoteGuests }) : t("sidebar.hover.shared"));
	}

	const queueCount = view?.queue.length ?? 0;
	const scheduledCount = scheduledPromptsStateForDisplay(view).total;
	const activityFacts = [
		work?.tasks ? t("panes:work.chip.tasks", { done: work.tasks.done, count: work.tasks.total }) : null,
		work && work.helpersWorking > 0 && status !== "helpersWorking" ? t("panes:work.chip.helpers", { count: work.helpersWorking }) : null,
		work && work.jobsRunning > 0 ? t("panes:work.chip.jobs", { count: work.jobsRunning }) : null,
		scheduledCount > 0 ? t("sidebar.hover.scheduled", { count: scheduledCount }) : null,
		queueCount > 0 ? t("sidebar.hover.queued", { count: queueCount }) : null,
		draftText.trim() && snippet?.kind !== "draft" ? t("sidebar.hover.unsentDraft") : null,
		attachmentCount > 0 ? t("sidebar.hover.attachments", { count: attachmentCount }) : null,
	].filter((item): item is string => item !== null);

	const showModelRow = Boolean(modelState?.name || contextPercent !== null);
	const showMetaSection = Boolean(projectName || updatedText || showModelRow || activityFacts.length > 0);

	return (
		<div className="flex flex-col">
			<div className="flex items-start gap-2">
				<SessionTitle title={title} wrap nativeTitle={false} className="min-w-0 flex-1 text-md leading-5 font-semibold text-fg" />
				{shortcutNumber !== null && <Kbd aria-hidden className="mt-0.5 shrink-0">{`${MOD}${shortcutNumber}`}</Kbd>}
			</div>

			<div className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm">
				<span aria-hidden className="inline-flex shrink-0">
					<ChatStatusMark status={status} label="" unseen={unseen} nativeTitle={false} />
				</span>
				<span className={cn("font-medium", statusTone)}>{statusLabel}</span>
				{statusDetail && (
					<>
						<span aria-hidden className="text-fg-faint">·</span>
						<span className="min-w-0 truncate text-fg-muted tabular-nums">{statusDetail}</span>
					</>
				)}
				{flags.map(flag => (
					<Chip key={flag} className="h-4.5 px-1.5">{flag}</Chip>
				))}
			</div>

			{snippet && (
				<p
					data-hover-snippet={snippet.kind}
					className={cn(
						"mt-2.5 border-t border-border pt-2 text-sm leading-snug line-clamp-2 break-words",
						snippet.kind === "error" ? "text-err" : snippet.kind === "question" ? "text-fg" : "text-fg-muted",
					)}
				>
					{snippet.kind === "draft" && <span className="mr-1 font-medium text-fg">{t("sidebar.hover.draftPrefix")}</span>}
					{snippet.text}
				</p>
			)}

			{showMetaSection && (
				<div className="mt-2.5 flex flex-col gap-1.5 border-t border-border pt-2 text-xs text-fg-muted">
					{projectName && (
						<div className="flex items-start gap-2">
							{projectExists ? (
								<Folder
									aria-hidden
									weight={projectColor ? "fill" : "regular"}
									className="mt-0.5 size-3.5 shrink-0 text-fg-faint"
									style={projectColor ? { color: projectColorValue(projectColor) } : undefined}
								/>
							) : (
								<FolderMinus aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warn" />
							)}
							<div className="min-w-0 flex-1">
								<div className="flex items-center gap-1.5">
									<span className="truncate font-medium text-fg">{projectName}</span>
									{!projectExists && <span className="shrink-0 text-warn">{t("sidebar.hover.missingFolder")}</span>}
								</div>
								{displayPath && displayPath !== projectName && (
									<div className="truncate font-mono text-fg-faint">{displayPath}</div>
								)}
							</div>
						</div>
					)}

					{updatedText && (
						<div className="flex items-start gap-2">
							<Clock aria-hidden className="mt-0.5 size-3.5 shrink-0 text-fg-faint" />
							<div className="min-w-0 flex-1 tabular-nums">
								<div className="text-fg-muted">{updatedText}</div>
								{createdText && <div className="text-fg-faint">{createdText}</div>}
							</div>
						</div>
					)}

					{showModelRow && (
						<div className="flex items-center gap-2">
							<Cpu aria-hidden className="size-3.5 shrink-0 text-fg-faint" />
							<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5">
								{modelState?.name && <span className="truncate text-fg-muted">{modelState.name}</span>}
								{modelState?.fallback && <span className="shrink-0 font-medium text-warn">{t("sidebar.hover.fallback")}</span>}
								{modelState?.name && contextPercent !== null && <span aria-hidden className="text-fg-faint">·</span>}
								{contextPercent !== null && (
									<span
										className={cn(
											"shrink-0 font-mono tabular-nums",
											contextTone === "err" ? "text-err" : contextTone === "warn" ? "text-warn" : "text-fg-muted",
										)}
									>
										{t("sidebar.hover.context", { percent: Math.round(contextPercent) })}
									</span>
								)}
							</div>
						</div>
					)}

					{activityFacts.length > 0 && (
						<div className="flex items-start gap-2">
							<ListChecks aria-hidden className="mt-0.5 size-3.5 shrink-0 text-fg-faint" />
							<div className="min-w-0 flex-1 text-fg-muted tabular-nums">{activityFacts.join(" · ")}</div>
						</div>
					)}
				</div>
			)}
		</div>
	);
}

function describeHoverStatus(
	status: ReturnType<typeof chatStatus>,
	unseen: "finished" | "needsInput" | undefined,
	view: SessionView | null,
	now: number,
	t: (key: string, options?: Record<string, unknown>) => string,
): { statusLabel: string; statusTone: string; statusDetail: string | null } {
	if (view?.readOnly) {
		const detail =
			view.follow?.ownership === "free"
				? t("sidebar.hover.readOnlyFree")
				: view.follow?.ownership === "unknown"
					? t("sidebar.hover.readOnlyUnknown")
					: t("sidebar.hover.readOnlyElsewhere");
		return { statusLabel: t("sidebar.hover.readOnly"), statusTone: "text-fg-muted", statusDetail: detail };
	}
	if (status === "needsInput") {
		return { statusLabel: t("sidebar.status.needsInput"), statusTone: "text-warn", statusDetail: null };
	}
	if (status === "error") {
		return { statusLabel: t("sidebar.status.error"), statusTone: "text-err", statusDetail: null };
	}
	if (status === "working") {
		const parts = [
			view ? t(chatActivityKey(view)) : null,
			view?.workingSince != null ? elapsed(now - view.workingSince) : null,
		].filter((part): part is string => Boolean(part));
		return { statusLabel: t("sidebar.status.working"), statusTone: "text-accent", statusDetail: parts.length ? parts.join(" · ") : null };
	}
	if (status === "helpersWorking") {
		const count = view ? runningHelpers(view) : 0;
		return {
			statusLabel: t("sidebar.status.helpersWorking"),
			statusTone: "text-accent",
			statusDetail: count > 0 ? t("sidebar.hover.helpers", { count }) : null,
		};
	}
	if (view?.mode === "exited") {
		return { statusLabel: t("sidebar.hover.stopped"), statusTone: "text-err", statusDetail: null };
	}
	if (view?.mode === "reconnecting") {
		return { statusLabel: t("sidebar.hover.reconnecting"), statusTone: "text-warn", statusDetail: null };
	}
	if (view?.mode === "starting") {
		return { statusLabel: t("sidebar.hover.starting"), statusTone: "text-fg-muted", statusDetail: null };
	}
	if (unseen === "finished") {
		return { statusLabel: t("sidebar.unseen.finished"), statusTone: "text-info", statusDetail: null };
	}
	return { statusLabel: t(`sidebar.status.${status}`), statusTone: "text-fg-muted", statusDetail: null };
}
