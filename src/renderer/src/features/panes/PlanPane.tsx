/**
 * Plan pane (DESIGN §3.7): the chat's plan file (`<session>/local/*plan*.md`, where omp's plan mode
 * writes it) rendered as Markdown, re-read every 2s while the pane is visible. When the plan has
 * checkbox steps, a "Plan checklist" lists them first. When omp's Plan Review screen is open, a bar
 * offers Approve (the review's first option) or the full set of choices.
 */
import { ClipboardText, Play, TreeView } from "@phosphor-icons/react";
import { memo, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { shallow } from "zustand/shallow";
import type { PanePlanFile } from "@shared/contracts/panes";
import type { PaneProps } from "../../registry/slots";
import { useSessionSelection } from "../../shell/hooks";
import { useApp } from "../../state/app";
import type { SessionView } from "../../state/session";
import { Markdown } from "../../transcript/Markdown";
import { Button, EmptyState, Expand, Spinner, toast } from "../../ui";
import { TargetContextMenu } from "../../ui/TargetContextMenu";
import { PaneToolbar, usePaneVisible } from "./common";
import { usePlanReviewPending } from "./plan-review";
import { PlanChecklist } from "./PlanChecklist";
import { useTspPlanReview } from "../session-tools/planReviewTsp";

const POLL_MS = 2000;

function usePlanFile(sessionFile: string | null, visible: boolean): { plan: PanePlanFile | null; loaded: boolean } {
	const [state, setState] = useState<{ file: string | null; plan: PanePlanFile | null; loaded: boolean }>({
		file: null,
		plan: null,
		loaded: false,
	});
	useEffect(() => {
		if (!sessionFile || !visible) return;
		let cancelled = false;
		const read = () =>
			window.vomp
				.invoke("panes:planFile", sessionFile)
				.then(plan => {
					if (cancelled) return;
					setState(previous =>
						previous.file === sessionFile && previous.loaded && previous.plan?.mtime === plan?.mtime && previous.plan?.path === plan?.path
							? previous
							: { file: sessionFile, plan, loaded: true },
					);
				})
				.catch(() => {
					if (!cancelled) setState({ file: sessionFile, plan: null, loaded: true });
				});
		void read();
		const timer = setInterval(read, POLL_MS);
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, [sessionFile, visible]);
	const current = state.file === sessionFile;
	return { plan: current ? state.plan : null, loaded: current && state.loaded };
}

export const PlanPane = memo(function PlanPane({ session }: PaneProps) {
	const { t } = useTranslation("panes");
	const selectPlanPane = useCallback(
		(view: SessionView | null) => ({
			sessionFile: view ? (session?.sessionFile ?? null) : null,
			readOnly: view?.readOnly ?? false,
			tsp: view?.host?.transport === "tsp",
		}),
		[session],
	);
	const { sessionFile, readOnly, tsp } = useSessionSelection(session, selectPlanPane, shallow);
	const visible = usePaneVisible("plan");
	const { plan, loaded } = usePlanFile(sessionFile, visible);
	const pending = usePlanReviewPending(session);
	const semantic = useTspPlanReview(session);
	const [approving, setApproving] = useState(false);

	const turnOn = () => {
		session?.command("/plan").catch((error: unknown) =>
			toast({ tone: "err", message: t("plan.failed"), description: error instanceof Error ? error.message : String(error) }),
		);
	};

	if (!session) return <EmptyState icon={<ClipboardText />} title={t("plan.noChatTitle")} body={t("plan.noChat")} />;
	if (sessionFile && !loaded) {
		return (
			<div className="flex flex-1 items-center justify-center gap-2 text-sm text-fg-muted" role="status">
				<Spinner /> {t("plan.loading")}
			</div>
		);
	}
	if (!plan) {
		return (
			<EmptyState
				icon={<ClipboardText />}
				title={t("plan.offTitle")}
				body={t("plan.off")}
				actions={
					<Button size="sm" variant="secondary" disabled={readOnly} onClick={turnOn}>
						{t("plan.turnOn")}
					</Button>
				}
			/>
		);
	}
	const name = plan.path.slice(plan.path.lastIndexOf("/") + 1);
	return (
		<TargetContextMenu projectPath={session.projectPath} tabId={session.tabId}>
		<div className="flex min-h-0 flex-1 flex-col">
			<PaneToolbar>
				<span data-context-path={plan.path} tabIndex={0} className="min-w-0 flex-1 truncate font-mono text-xs text-fg-muted" title={plan.path}>
					{name}
				</span>
				<span className="shrink-0 text-xs text-fg-faint">{t("plan.updated", { time: new Date(plan.mtime).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) })}</span>
			</PaneToolbar>
			{/* The buttons wrap under the message when the dock is narrow. */}
			<Expand open={pending} className="flex flex-wrap items-center gap-2 border-b border-border bg-accent-muted px-3 py-2">
				<span role="status" className="min-w-0 flex-[1_1_12rem] text-sm font-medium text-fg">
					{t("plan.waiting")}
				</span>
				<span className="ml-auto flex flex-wrap justify-end gap-2">
					<Button size="sm" variant="ghost" icon={<TreeView />} onClick={() => useApp.getState().openTerminal(session.tabId)} title={t("plan.optionsHint")}>
						{t("plan.options")}
					</Button>
					<Button size="sm" variant="primary" icon={<Play />} disabled={tsp && (approving || semantic.disabled || semantic.review?.committed || !semantic.review?.options.some(option => option.action === "execute" && !option.disabled))} onClick={() => {
						if (!tsp) { void session.keys("enter"); return; }
						if (!semantic.review) return;
						setApproving(true);
						void semantic.choose(semantic.review, "execute").catch(error => toast({ tone: "err", message: t("plan.failed"), description: error instanceof Error ? error.message : String(error) })).finally(() => setApproving(false));
					}} title={t("plan.approveHint")}>
						{t("plan.approve")}
					</Button>
				</span>
			</Expand>
			<div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 text-md">
				<PlanChecklist text={plan.text} className="mb-4" />
				<Markdown text={plan.text} />
			</div>
		</div>
		</TargetContextMenu>
	);
});
