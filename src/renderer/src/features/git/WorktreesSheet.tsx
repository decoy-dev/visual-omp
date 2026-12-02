import type { GitWorktree } from "@shared/contracts/git";
import { ArrowsClockwise, ChatCenteredDots, CopySimple, FolderOpen, GitBranch, Plus, Trash } from "@phosphor-icons/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SheetProps } from "@/registry/slots";
import { controllerFor, useApp } from "@/state/app";
import { workInFlight } from "@/state/chatWork";
import { Button, Chip, Dialog, DialogClose, DialogContent, EmptyState, IconButton, Sheet, SheetContent, Spinner, toast } from "@/ui";
import { stateKnown } from "../onboarding/quit";
import { useTerminals } from "../panes/terminal";
import { useLargeHandoffs } from "../session-tools/largeHandoff";
import { openChatIn, startWorktree } from "./actions";
import type { GitSheetProps } from "./CommitSheet";
import { linkedWorktrees } from "./format";
import { refreshGit } from "./store";
import {
	classifyWorktreeUsage,
	hasUncertainWorktreeIdentity,
	hasWorktreeBlockers,
	isPathInsideWorktree,
	resolveCanonicalPaths,
	type WorktreeUsage,
	worktreeFolderName,
	worktreeNeedsForce,
} from "./worktreeModel";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const invokeResolveRefs = (refs: string[]) => window.vomp.invoke("fs:resolveRefs", { refs, bases: [] });

/** Subscribe to all open controllers' state transitions while this sheet is open so active/unknown guards stay live. */
function useControllerRevision(tabIds: readonly string[]): number {
	const [rev, setRev] = useState(0);
	const key = tabIds.join("\0");
	useEffect(() => {
		const unsubs: Array<() => void> = [];
		for (const id of tabIds) {
			const controller = controllerFor(id);
			if (controller) unsubs.push(controller.subscribe(() => setRev(n => n + 1)));
		}
		return () => {
			for (const unsub of unsubs) unsub();
		};
	}, [key]);
	return rev;
}

interface CanonicalCache {
	checked: Set<string>;
	canonical: Map<string, string>;
	unresolved: Set<string>;
}

async function resolveIntoCache(paths: readonly string[], cache: CanonicalCache): Promise<void> {
	const pending = paths.filter(path => path && !cache.checked.has(path));
	if (pending.length === 0) return;
	const { canonical, unresolved } = await resolveCanonicalPaths(pending, invokeResolveRefs);
	for (const path of pending) cache.checked.add(path);
	for (const [k, v] of canonical) cache.canonical.set(k, v);
	for (const item of unresolved) cache.unresolved.add(item);
}

/**
 * Re-read live stores and resolve any newly seen paths until the store snapshot stabilizes
 * (bounded to 3 passes so rapidly mutating state fails closed cleanly).
 */
async function readSettledUsage(
	wt: GitWorktree,
	cache: CanonicalCache,
	platform: string | undefined,
): Promise<{ usage: WorktreeUsage; uncertain: boolean; stabilized: boolean }> {
	for (let attempt = 0; attempt < 3; attempt++) {
		const tabs = useApp.getState().tabs;
		const terminals = useTerminals.getState().tabs;
		const handoffs = Object.values(useLargeHandoffs.getState().inFlight);
		const needed = [
			wt.path,
			...tabs.map(tab => tab.projectPath),
			...terminals.map(term => term.cwd),
			...handoffs.map(handoff => handoff.projectPath),
		];
		await resolveIntoCache(needed, cache);
		const afterTabs = useApp.getState().tabs;
		const afterTerms = useTerminals.getState().tabs;
		const afterHandoffs = Object.values(useLargeHandoffs.getState().inFlight);
		const unseen = [
			...afterTabs.map(tab => tab.projectPath),
			...afterTerms.map(term => term.cwd),
			...afterHandoffs.map(handoff => handoff.projectPath),
		].some(path => path && !cache.checked.has(path));
		if (!unseen) {
			const usage = classifyWorktreeUsage(
				wt.path,
				afterTabs,
				afterTerms,
				tabId => controllerFor(tabId)?.getSnapshot() ?? null,
				platform,
				cache.canonical,
				stateKnown,
				afterHandoffs,
			);
			const uncertain = hasUncertainWorktreeIdentity(wt, afterTabs, afterTerms, cache.unresolved, afterHandoffs);
			return { usage, uncertain, stabilized: true };
		}
	}
	const finalTabs = useApp.getState().tabs;
	const finalTerms = useTerminals.getState().tabs;
	const finalHandoffs = Object.values(useLargeHandoffs.getState().inFlight);
	return {
		usage: classifyWorktreeUsage(
			wt.path,
			finalTabs,
			finalTerms,
			tabId => controllerFor(tabId)?.getSnapshot() ?? null,
			platform,
			cache.canonical,
			stateKnown,
			finalHandoffs,
		),
		uncertain: true,
		stabilized: false,
	};
}

export function WorktreesSheet({ props, close }: SheetProps<GitSheetProps>) {
	const { t } = useTranslation("git");
	const activeProject = useApp(state => state.activeProject);
	const tabs = useApp(state => state.tabs);
	const terminals = useTerminals(state => state.tabs);
	const inFlightHandoffsMap = useLargeHandoffs(state => state.inFlight);
	const inFlightHandoffs = useMemo(() => Object.values(inFlightHandoffsMap), [inFlightHandoffsMap]);
	const baseCwd = props.cwd ?? activeProject;
	const [queryCwd, setQueryCwd] = useState<string | null>(baseCwd);
	const [list, setList] = useState<GitWorktree[] | null>(null);
	const [canonicalMap, setCanonicalMap] = useState<Map<string, string>>(() => new Map());
	const [unresolvedPaths, setUnresolvedPaths] = useState<Set<string>>(() => new Set());
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [confirmTarget, setConfirmTarget] = useState<GitWorktree | null>(null);
	const [removingPath, setRemovingPath] = useState<string | null>(null);
	const [creating, setCreating] = useState(false);
	const loadSeq = useRef(0);
	const removingRef = useRef(false);
	const tabIds = useMemo(() => tabs.map(tab => tab.id), [tabs]);
	const controllerRev = useControllerRevision(tabIds);
	const platform = window.vomp?.platform;

	useEffect(() => {
		setQueryCwd(baseCwd);
	}, [baseCwd]);

	const load = useCallback(async (targetCwd: string | null) => {
		if (!targetCwd) return;
		const seq = ++loadSeq.current;
		setLoading(true);
		setError(null);
		try {
			const next = await window.vomp.invoke("git:worktrees", targetCwd, { status: true });
			const currentTabs = useApp.getState().tabs;
			const currentTerms = useTerminals.getState().tabs;
			const currentHandoffs = Object.values(useLargeHandoffs.getState().inFlight);
			const { canonical, unresolved } = await resolveCanonicalPaths(
				[
					...next.map(entry => entry.path),
					...currentTabs.map(tab => tab.projectPath),
					...currentTerms.map(term => term.cwd),
					...currentHandoffs.map(handoff => handoff.projectPath),
				],
				invokeResolveRefs,
			);
			if (seq !== loadSeq.current) return;
			setList(next);
			setCanonicalMap(canonical);
			setUnresolvedPaths(unresolved);
		} catch (err) {
			if (seq === loadSeq.current) setError(errorText(err));
		} finally {
			if (seq === loadSeq.current) setLoading(false);
		}
	}, []);

	useEffect(() => {
		void load(queryCwd);
	}, [queryCwd, load]);

	const main = useMemo(() => list?.find(entry => entry.isMain) ?? null, [list]);
	const linked = useMemo(() => (list ? linkedWorktrees(list) : []), [list]);

	const usageByPath = useMemo(() => {
		// Include controllerRev so active/unknown guards re-evaluate when a host syncs or a turn starts/stops.
		void controllerRev;
		const map = new Map<string, WorktreeUsage>();
		for (const wt of list ?? []) {
			map.set(
				wt.path,
				classifyWorktreeUsage(
					wt.path,
					tabs,
					terminals,
					tabId => controllerFor(tabId)?.getSnapshot() ?? null,
					platform,
					canonicalMap,
					stateKnown,
					inFlightHandoffs,
				),
			);
		}
		return map;
	}, [list, tabs, terminals, inFlightHandoffs, controllerRev, platform, canonicalMap]);

	const uncertainByPath = useMemo(() => {
		const set = new Set<string>();
		for (const wt of list ?? []) {
			if (hasUncertainWorktreeIdentity(wt, tabs, terminals, unresolvedPaths, inFlightHandoffs)) set.add(wt.path);
		}
		return set;
	}, [list, tabs, terminals, inFlightHandoffs, unresolvedPaths]);

	const openCopyChat = async (wt: GitWorktree) => {
		if (removingRef.current) return;
		const usage = usageByPath.get(wt.path);
		const firstTab = usage?.openTabs[0];
		if (firstTab) {
			useApp.getState().activateTab(firstTab.id);
			close();
			return;
		}
		await openChatIn(wt.path);
		close();
	};

	const createCopy = async () => {
		if (removingRef.current) return;
		const root = main && !main.bare ? main.path : queryCwd;
		if (!root || creating) return;
		setCreating(true);
		try {
			await startWorktree(root);
			close();
		} finally {
			setCreating(false);
		}
	};

	const blockerReason = (wt: GitWorktree, usage: WorktreeUsage | null, uncertain: boolean): string | undefined => {
		if (wt.locked) {
			return wt.lockReason ? t("worktrees.lockedReason", { reason: wt.lockReason }) : t("worktrees.lockedHint");
		}
		if ((usage?.activeTabs.length ?? 0) > 0) return t("worktrees.busyHint");
		if ((usage?.activeHandoffs.length ?? 0) > 0) return t("worktrees.handoffBusyHint");
		if ((usage?.unknownTabs.length ?? 0) > 0) return t("worktrees.checkingStateHint");
		if (uncertain) return t("worktrees.verifyFailed");
		return undefined;
	};

	const removeCopy = async (wt: GitWorktree) => {
		// Synchronous single-flight lock before any await prevents duplicate confirmations or overlapping removals.
		if (removingRef.current) return;
		removingRef.current = true;
		setRemovingPath(wt.path);
		setConfirmTarget(null);

		const targetCwd = main?.path ?? queryCwd ?? wt.path;
		const cache: CanonicalCache = { checked: new Set(), canonical: new Map(), unresolved: new Set() };
		const abort = async (messageKey: string) => {
			toast({ tone: "warn", message: t(messageKey) });
			await load(queryCwd);
		};

		const blockerMessageKey = (usage: WorktreeUsage): string | null => {
			if (usage.activeTabs.length > 0) return "worktrees.busyError";
			if (usage.activeHandoffs.length > 0) return "worktrees.handoffBusyHint";
			if (usage.unknownTabs.length > 0) return "worktrees.checkingStateHint";
			return null;
		};

		try {
			const initial = await readSettledUsage(wt, cache, platform);
			if (!initial.stabilized || initial.uncertain) {
				await abort("worktrees.verifyFailed");
				return;
			}
			const initialBlocker = blockerMessageKey(initial.usage);
			if (initialBlocker) {
				await abort(initialBlocker);
				return;
			}

			const expectedIdleIds = new Set(initial.usage.idleTabs.map(tab => tab.id));
			const expectedRunningTermIds = new Set(initial.usage.runningTerminals.map(term => term.termId));
			const expectedExitedTermIds = new Set(initial.usage.exitedTerminals.map(term => term.termId));

			// Validate that no active work/handoff/unknown host appeared and no new tabs/terminals opened inside this copy.
			const checkBeforeClose = async (): Promise<boolean> => {
				const check = await readSettledUsage(wt, cache, platform);
				if (!check.stabilized || check.uncertain) {
					await abort("worktrees.verifyFailed");
					return false;
				}
				const blocker = blockerMessageKey(check.usage);
				if (blocker) {
					await abort(blocker);
					return false;
				}
				const hasUnexpectedTab = check.usage.openTabs.some(tab => !expectedIdleIds.has(tab.id));
				const hasUnexpectedTerm = check.usage.runningTerminals.some(term => !expectedRunningTermIds.has(term.termId));
				if (hasUnexpectedTab || hasUnexpectedTerm) {
					await abort("worktrees.changedWhileRemoving");
					return false;
				}
				return true;
			};

			// Require confirmed process termination for running terminals and omp hosts before closing UI tabs or deleting the folder.
			for (const termId of expectedRunningTermIds) {
				if (!(await checkBeforeClose())) return;
				try {
					await window.vomp.invoke("term:kill", termId);
				} catch (err) {
					toast({ tone: "err", message: t("worktrees.stopFailed"), description: errorText(err) });
					await load(queryCwd);
					return;
				}
				useTerminals.getState().close(termId);
			}
			for (const termId of expectedExitedTermIds) {
				useTerminals.getState().close(termId);
			}
			for (const tabId of expectedIdleIds) {
				if (!(await checkBeforeClose())) return;
				const view = controllerFor(tabId)?.getSnapshot() ?? null;
				if (!view || !stateKnown(view)) {
					await abort("worktrees.checkingStateHint");
					return;
				}
				if (workInFlight(view)) {
					await abort("worktrees.busyError");
					return;
				}
				if (view.host && view.host.phase !== "exited") {
					try {
						await window.vomp.invoke("host:stop", view.host.hostId);
					} catch (err) {
						toast({ tone: "err", message: t("worktrees.stopFailed"), description: errorText(err) });
						await load(queryCwd);
						return;
					}
				}
				await useApp.getState().closeTab(tabId);
			}

			// Final barrier right before invoking git: ensure no chat, handoff, or running terminal remains in this copy.
			const finalCheck = await readSettledUsage(wt, cache, platform);
			if (!finalCheck.stabilized || finalCheck.uncertain) {
				await abort("worktrees.verifyFailed");
				return;
			}
			const finalBlocker = blockerMessageKey(finalCheck.usage);
			if (finalBlocker) {
				await abort(finalBlocker);
				return;
			}
			if (finalCheck.usage.openTabs.length > 0 || finalCheck.usage.runningTerminals.length > 0) {
				await abort("worktrees.changedWhileRemoving");
				return;
			}

			// Resolve sidebar project registrations before deleting the folder so symlink/junction aliases
			// targeting the removed copy still exist on disk and resolve to their canonical path.
			const preDeleteApp = useApp.getState();
			const preDeleteTrackedPaths = [
				wt.path,
				...preDeleteApp.projects.map(project => project.path),
				...(preDeleteApp.prefs?.extraProjects ?? []),
				...(preDeleteApp.activeProject ? [preDeleteApp.activeProject] : []),
			];
			await resolveIntoCache([...preDeleteTrackedPaths, targetCwd], cache);

			const force = worktreeNeedsForce(wt);
			await window.vomp.invoke("git:worktreeRemove", targetCwd, wt.path, force);

			// Clean up sidebar registrations for the removed worktree (and any subfolder projects inside it).
			const latestApp = useApp.getState();
			const trackedPaths = [
				...preDeleteTrackedPaths,
				...latestApp.projects.map(project => project.path),
				...(latestApp.prefs?.extraProjects ?? []),
				...(latestApp.activeProject ? [latestApp.activeProject] : []),
			];
			const wtCanon = cache.canonical.get(wt.path) ?? null;
			for (const candidate of new Set(trackedPaths)) {
				if (isPathInsideWorktree(candidate, wt.path, platform, cache.canonical.get(candidate), wtCanon)) {
					await window.vomp.invoke("project:remove", candidate).catch(() => {});
				}
			}
			await useApp.getState().refreshProjects();

			const fallbackMain = main && !main.bare ? main.path : null;
			const afterApp = useApp.getState();
			if (
				afterApp.activeProject
				&& isPathInsideWorktree(afterApp.activeProject, wt.path, platform, cache.canonical.get(afterApp.activeProject), wtCanon)
			) {
				useApp.setState({ activeProject: fallbackMain ?? afterApp.projects[0]?.path ?? null });
			}

			toast({ tone: "ok", message: t("worktrees.removed", { name: worktreeFolderName(wt.path) }) });
			if (fallbackMain) {
				setQueryCwd(fallbackMain);
				refreshGit(fallbackMain, { pr: true });
				await load(fallbackMain);
			} else {
				const surviving = linked.find(entry => entry.path !== wt.path && !entry.prunable)?.path ?? null;
				const nextCwd = surviving
					?? (!isPathInsideWorktree(targetCwd, wt.path, platform, cache.canonical.get(targetCwd), wtCanon) ? targetCwd : null)
					?? (main?.bare ? main.path : null);
				setQueryCwd(nextCwd);
				if (nextCwd) await load(nextCwd);
				else setList(prev => (prev ? prev.filter(entry => entry.path !== wt.path) : prev));
			}
		} catch (err) {
			toast({ tone: "err", message: t("worktrees.removeFailed"), description: errorText(err) });
			await load(targetCwd);
		} finally {
			removingRef.current = false;
			setRemovingPath(null);
		}
	};

	const confirmUsage = confirmTarget ? usageByPath.get(confirmTarget.path) ?? null : null;
	const confirmDirty = confirmTarget ? worktreeNeedsForce(confirmTarget) : false;
	const confirmUncertain = confirmTarget ? uncertainByPath.has(confirmTarget.path) : false;
	const confirmBlocked = Boolean(
		confirmTarget && ((confirmUsage && hasWorktreeBlockers(confirmUsage)) || confirmUncertain || confirmTarget.locked),
	);
	const confirmReason = confirmTarget ? blockerReason(confirmTarget, confirmUsage, confirmUncertain) : undefined;
	const mainBranch = main ? (main.branch ?? (main.head ? main.head.slice(0, 7) : t("branch.detached"))) : "";

	return (
		<>
			<Sheet open onOpenChange={next => { if (!next && !removingPath) close(); }}>
				<SheetContent
					width={560}
					title={t("worktrees.title")}
					description={t("worktrees.description")}
					footer={
						<div className="flex w-full items-center justify-between gap-2">
							<Button
								size="sm"
								variant="ghost"
								icon={<ArrowsClockwise />}
								disabled={loading || removingPath !== null}
								onClick={() => void load(queryCwd)}
							>
								{t("worktrees.refresh")}
							</Button>
							<div className="flex items-center gap-2">
								<Button variant="ghost" disabled={removingPath !== null} onClick={close}>
									{t("worktrees.close")}
								</Button>
								<Button
									variant="primary"
									icon={<Plus />}
									loading={creating}
									disabled={!queryCwd || removingPath !== null}
									onClick={() => void createCopy()}
								>
									{t("worktrees.newCopy")}
								</Button>
							</div>
						</div>
					}
				>
					{loading && list === null ? (
						<div className="flex items-center justify-center gap-2 py-12 text-sm text-fg-muted" role="status">
							<Spinner />
							{t("worktrees.loading")}
						</div>
					) : error ? (
						<EmptyState
							icon={<CopySimple />}
							title={t("worktrees.loadFailed")}
							body={error}
							actions={
								<Button size="sm" variant="secondary" onClick={() => void load(queryCwd)}>
									{t("worktrees.refresh")}
								</Button>
							}
						/>
					) : (
						<div className="flex flex-col gap-5">
							{main && !main.bare && (
								<section aria-label={t("worktrees.mainHeading")} className="flex flex-col gap-2">
									<h3 className="text-sm font-semibold text-fg">{t("worktrees.mainHeading")}</h3>
									<div className="flex items-start justify-between gap-3 rounded-md border border-border bg-panel px-3 py-2.5">
										<div className="min-w-0 flex-1">
											<div className="flex min-w-0 flex-wrap items-center gap-2">
												<span className="max-w-full truncate text-sm font-medium text-fg">
													{worktreeFolderName(main.path)}
												</span>
												<span className="inline-flex min-w-0 max-w-full items-center gap-1 font-mono text-xs text-fg-muted" title={mainBranch}>
													<GitBranch className="size-3.5 shrink-0" aria-hidden />
													<span className="min-w-0 truncate">{mainBranch}</span>
												</span>
												{main.isCurrent && <Chip tone="neutral">{t("worktrees.current")}</Chip>}
											</div>
											<p className="mt-0.5 truncate font-mono text-xs text-fg-faint" title={main.path}>
												{main.path}
											</p>
										</div>
										<div className="flex shrink-0 items-center gap-1">
											<IconButton
												size="sm"
												label={t("worktrees.reveal")}
												icon={<FolderOpen />}
												onClick={() => void window.vomp.invoke("app:showItem", main.path)}
											/>
											{!main.isCurrent && (
												<Button
													size="sm"
													variant="secondary"
													icon={<ChatCenteredDots />}
													disabled={removingPath !== null}
													onClick={() => void openCopyChat(main)}
												>
													{(usageByPath.get(main.path)?.openTabs.length ?? 0) > 0
														? t("worktrees.openChat")
														: t("worktrees.newChat")}
												</Button>
											)}
										</div>
									</div>
								</section>
							)}

							<section aria-label={t("worktrees.linkedHeading")} className="flex flex-col gap-2">
								<div className="flex items-center justify-between gap-2">
									<h3 className="text-sm font-semibold text-fg">{t("worktrees.linkedHeading")}</h3>
									{linked.length > 0 && (
										<span className="text-xs text-fg-muted tabular-nums">
											{t("worktrees.count", { count: linked.length })}
										</span>
									)}
								</div>
								{linked.length === 0 ? (
									<EmptyState
										icon={<CopySimple />}
										title={t("worktrees.emptyTitle")}
										body={t("worktrees.emptyBody")}
									/>
								) : (
									<ul
										className="divide-y divide-border rounded-md border border-border bg-panel"
										aria-label={t("worktrees.linkedHeading")}
									>
										{linked.map(wt => {
											const usage = usageByPath.get(wt.path) ?? null;
											const openCount = usage?.openTabs.length ?? 0;
											const runningTerms = usage?.runningTerminals.length ?? 0;
											const dirtyCount = typeof wt.dirtyFiles === "number" ? wt.dirtyFiles : null;
											const uncertain = uncertainByPath.has(wt.path);
											const blocked = Boolean((usage && hasWorktreeBlockers(usage)) || uncertain || wt.locked);
											const removing = removingPath === wt.path;
											const removeDisabled = removingPath !== null || blocked;
											const removeReason = blockerReason(wt, usage, uncertain);
											const wtBranch = wt.branch ?? (wt.head ? wt.head.slice(0, 7) : t("branch.detached"));
											return (
												<li key={wt.path} className="flex flex-col gap-2 px-3 py-2.5">
													<div className="flex items-start justify-between gap-3">
														<div className="min-w-0 flex-1">
															<div className="flex min-w-0 flex-wrap items-center gap-2">
																<span className="max-w-full truncate text-sm font-medium text-fg">
																	{worktreeFolderName(wt.path)}
																</span>
																<span className="inline-flex min-w-0 max-w-full items-center gap-1 font-mono text-xs text-fg-muted" title={wtBranch}>
																	<GitBranch className="size-3.5 shrink-0" aria-hidden />
																	<span className="min-w-0 truncate">{wtBranch}</span>
																</span>
																{wt.isCurrent && <Chip tone="neutral">{t("worktrees.current")}</Chip>}
															</div>
															<p className="mt-0.5 truncate font-mono text-xs text-fg-faint" title={wt.path}>
																{wt.path}
															</p>
														</div>
														<div className="flex shrink-0 items-center gap-1">
															{!wt.prunable && (
																<IconButton
																	size="sm"
																	label={t("worktrees.reveal")}
																	icon={<FolderOpen />}
																	onClick={() => void window.vomp.invoke("app:showItem", wt.path)}
																/>
															)}
															{!wt.prunable && (
																<Button
																	size="sm"
																	variant="secondary"
																	icon={<ChatCenteredDots />}
																	disabled={removingPath !== null}
																	onClick={() => void openCopyChat(wt)}
																>
																	{openCount > 0 ? t("worktrees.openChat") : t("worktrees.newChat")}
																</Button>
															)}
															<Button
																size="sm"
																variant="danger-ghost"
																icon={<Trash />}
																loading={removing}
																disabled={removeDisabled}
																onClick={() => setConfirmTarget(wt)}
															>
																{wt.prunable ? t("worktrees.prune") : t("worktrees.remove")}
															</Button>
														</div>
													</div>
													<div className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
														{wt.prunable ? (
															<Chip tone="warn">{t("worktrees.missingFolder")}</Chip>
														) : dirtyCount !== null && dirtyCount > 0 ? (
															<Chip tone="warn">{t("worktrees.dirtyFiles", { count: dirtyCount })}</Chip>
														) : dirtyCount === 0 ? (
															<Chip tone="ok">{t("worktrees.clean")}</Chip>
														) : null}
														{openCount > 0 && (
															<span>{t("worktrees.openChats", { count: openCount })}</span>
														)}
														{runningTerms > 0 && (
															<span>{t("worktrees.openTerminals", { count: runningTerms })}</span>
														)}
													</div>
													{removeReason && (
														<p className="text-xs text-fg-muted">{removeReason}</p>
													)}
												</li>
											);
										})}
									</ul>
								)}
							</section>
						</div>
					)}
				</SheetContent>
			</Sheet>

			<Dialog open={confirmTarget !== null} onOpenChange={next => !next && setConfirmTarget(null)}>
				{confirmTarget && (
					<DialogContent
						destructive
						size="sm"
						title={t(confirmTarget.prunable ? "worktrees.confirmPruneTitle" : "worktrees.confirmRemoveTitle", {
							name: worktreeFolderName(confirmTarget.path),
						})}
						description={
							confirmTarget.prunable
								? t("worktrees.confirmPruneBody")
								: confirmDirty
									? t("worktrees.confirmDirtyBody", { count: confirmTarget.dirtyFiles ?? 0 })
									: t("worktrees.confirmCleanBody")
						}
						footer={
							<>
								<DialogClose asChild>
									<Button variant="ghost">{t("worktrees.cancel")}</Button>
								</DialogClose>
								<Button variant="danger" disabled={confirmBlocked} onClick={() => void removeCopy(confirmTarget)}>
									{confirmTarget.prunable
										? t("worktrees.prune")
										: confirmDirty
											? t("worktrees.confirmDirtyAction")
											: t("worktrees.remove")}
								</Button>
							</>
						}
					>
						<div className="flex flex-col gap-1.5 text-sm text-fg-muted">
							<p className="break-all font-mono text-xs text-fg-faint">{confirmTarget.path}</p>
							{confirmReason && <p className="text-warn">{confirmReason}</p>}
							{(confirmUsage?.idleTabs.length ?? 0) > 0 && (
								<p>{t("worktrees.confirmClosesChats", { count: confirmUsage!.idleTabs.length })}</p>
							)}
							{(confirmUsage?.runningTerminals.length ?? 0) > 0 && (
								<p>{t("worktrees.confirmClosesTerminals", { count: confirmUsage!.runningTerminals.length })}</p>
							)}
						</div>
					</DialogContent>
				)}
			</Dialog>
		</>
	);
}
