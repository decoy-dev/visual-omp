/**
 * Side panel badges for panes that load from their own chunk (Changes, Outputs, Tasks, Plan, Terminal). Badges
 * stay mounted in the pane selector from startup, so they live here, apart from the panes.
 */
import { memo, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { shallow } from "zustand/shallow";
import type { PaneProps } from "../../registry/slots";
import { useSessionSelection } from "../../shell/hooks";
import { useApp } from "../../state/app";
import type { SessionView } from "../../state/session";
import { Badge, StatusDot } from "../../ui";
import { usePaneVisible } from "./paneVisible";
import { usePlanReviewPending } from "./plan-review";
import { useTerminals } from "./terminal";
import { useGit } from "./git-store";
import { sameChatOutputsInput, selectChatOutputs, useChatOutputs } from "./outputs-store";
import { EMPTY_CHAT, useLivePreview } from "../live-preview/store";
import { backgroundJobs, helpersOf, helpersMayRun, ompRunning } from "./derive";

/** Changes: `+N −M` for the project's uncommitted changes. */
export const DiffBadge = memo(function DiffBadge({ projectPath }: PaneProps) {
	const { t } = useTranslation("panes");
	const git = useGit(projectPath);
	const totals = git.status?.totals;
	if (!totals || totals.files === 0) return null;
	return (
		<span className="font-mono text-xs tabular-nums" aria-label={t("diff.badge", { add: totals.additions, del: totals.deletions })}>
			<span className="text-diff-add-text">+{totals.additions}</span> <span className="text-diff-del-text">−{totals.deletions}</span>
		</span>
	);
});

/** Newest output time each chat's Outputs pane has shown, by tab; the first value is the chat's newest result when the tab badge first saw it. */
const useOutputsSeen = create<Record<string, number>>(() => ({}));

useApp.subscribe((state, previous) => {
	if (state.tabs === previous.tabs) return;
	const seen = useOutputsSeen.getState();
	const open = new Set(state.tabs.map(tab => tab.id));
	let next: Record<string, number> | null = null;
	for (const id of Object.keys(seen)) {
		if (!open.has(id)) {
			next ??= { ...seen };
			delete next[id];
		}
	}
	if (next) useOutputsSeen.setState(next, true);
});

/** Outputs: how many outputs arrived (or were made again) since the pane last showed this chat. */
export const OutputsBadge = memo(function OutputsBadge({ session }: PaneProps) {
	const { t } = useTranslation("panes");
	const outputsInput = useSessionSelection(session, selectChatOutputs, sameChatOutputsInput);
	const chat = useChatOutputs(session, outputsInput);
	const visible = usePaneVisible("outputs");
	const tabId = session?.tabId ?? null;
	const liveSubjects = useLivePreview(state => (tabId ? state.chats[tabId]?.subjects : undefined) ?? EMPTY_CHAT.subjects);
	const seen = useOutputsSeen(state => (tabId ? state[tabId] : undefined));
	// `latest` covers calls whose made files arrive after this first look, so they aren't counted as new.
	const newest = Math.max(chat?.latest ?? 0, ...liveSubjects.map(subject => subject.startedAt));
	useEffect(() => {
		if (tabId && chat && seen !== newest && (visible || seen === undefined)) useOutputsSeen.setState({ [tabId]: newest });
	}, [tabId, chat, seen, newest, visible]);
	const saved = chat?.outputs.filter(output => seen !== undefined && output.time > seen) ?? [];
	const pending = liveSubjects.filter(subject => (subject.state === "writing" || subject.state === "running") && seen !== undefined && subject.startedAt > seen && !saved.some(output => output.path && output.path === subject.path));
	const count = seen !== undefined && !visible ? saved.length + pending.length : 0;
	return count > 0 ? <Badge count={count} label={t("outputs.newCount", { count })} /> : null;
});

function selectTasksBadge(view: SessionView | null) {
	return {
		entries: view?.guest?.entries,
		activeTools: view?.guest?.activeTools,
		backgroundTools: view?.guest?.backgroundTools,
		agents: view?.guest?.agents,
		progress: view?.guest?.progress,
		lifecycle: view?.guest?.lifecycle,
		running: ompRunning(view),
		helpersLive: helpersMayRun(view),
		processStartedAt: view?.host?.processStartedAt,
	};
}

/** Tab badge: how many helpers and background jobs are running. */
export const TasksBadge = memo(function TasksBadge({ session }: PaneProps) {
	const { t } = useTranslation("panes");
	const { entries, activeTools, backgroundTools, agents, progress, lifecycle, running, helpersLive, processStartedAt } = useSessionSelection(session, selectTasksBadge, shallow);
	const count = useMemo(() => {
		const helpers = helpersOf(agents && progress && lifecycle ? { agents, progress, lifecycle } : null, helpersLive).filter(helper => helper.status === "running").length;
		const jobs = entries ? backgroundJobs(entries, running, activeTools, backgroundTools, null, undefined, processStartedAt).filter(job => job.state === "running").length : 0;
		return helpers + jobs;
	}, [agents, progress, lifecycle, entries, activeTools, backgroundTools, running, helpersLive, processStartedAt]);
	return count > 0 ? <Badge count={count} label={t("tasks.runningCount", { count })} /> : null;
});

/** Tab badge: `!` while omp waits for a decision on the plan. */
export const PlanBadge = memo(function PlanBadge({ session }: PaneProps) {
	const { t } = useTranslation("panes");
	const pending = usePlanReviewPending(session);
	if (!pending) return null;
	return (
		<span className="inline-flex size-4 items-center justify-center rounded-full bg-accent text-xs leading-none font-bold text-accent-fg" title={t("plan.waiting")}>
			<span aria-hidden>!</span>
			<span className="sr-only">{t("plan.waiting")}</span>
		</span>
	);
});

/** Tab badge: ● while a command started from the app is still running in the active project. */
export const TerminalBadge = memo(function TerminalBadge({ projectPath }: PaneProps) {
	const { t } = useTranslation("panes");
	const running = useTerminals(state =>
		Boolean(projectPath) && state.tabs.some(tab => tab.cwd === projectPath && tab.command !== null && tab.exitCode === null),
	);
	return running ? <StatusDot status="live" label={t("terminal.running")} /> : null;
});
