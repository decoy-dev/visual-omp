/** Session mode and action dialogs, loaded on first open or in idle time (`./modes` registers them). */
import { useCallback, useId, useRef, useState, useSyncExternalStore } from "react";
import { shallow } from "zustand/shallow";
import { Button, Dialog, DialogContent, Input, Select, SelectItem, Textarea, toast } from "@/ui";
import type { SheetProps } from "../../registry/slots";
import { chatTitle } from "../../shell/hooks";
import { controllerFor, useApp } from "../../state/app";
import type { SessionController, SessionView } from "../../state/session";
import { useVisualSelection } from "../../state/visualSnapshot";
import { i18n, useDeferredTranslation } from "../../i18n";
import { setApprovalMode, acknowledgeAuto } from "./approval";
import { reportFailure, reportOutput, runAndReport, runCommand } from "./drive";
import { startHandoffToNewChat } from "./handoffNewChat";
import { canHandoffToNewChat, evaluateHandoffEligibility, handoffViewInputs, isLiveHandoffRunning, subscribeLiveHandoffs } from "./handoffState";
import type { TabProps } from "./modes";
import { setSessionMode } from "./nativeModes";
import { goalBudget, loopRequest } from "./modeInputs";
import { exitPlan } from "./plan";
import { useOmpScreen } from "./status";

export function TextActionSheet({ props, close }: SheetProps<TabProps>) {
	const session = controllerFor(props.tabId);
	return session ? <TextActionDialog session={session} kind={props.kind ?? "compact"} close={close} /> : null;
}

function TextActionDialog({ session, kind, close }: { session: SessionController; kind: NonNullable<TabProps["kind"]>; close(): void }) {
	const { t } = useDeferredTranslation("sessionDialogs");
	const handoffRunning = useSyncExternalStore(subscribeLiveHandoffs, () => isLiveHandoffRunning(session.tabId));
	const selectHandoffInputs = useCallback((view: SessionView) => {
		if (kind !== "handoff-new") return null;
		return handoffViewInputs(session, view);
	}, [session, kind]);
	const handoffInputs = useVisualSelection(session.subscribe, session.getSnapshot, selectHandoffInputs, shallow);
	const handoffCheck = handoffInputs ? evaluateHandoffEligibility(handoffInputs, handoffRunning) : null;
	const [value, setValue] = useState(() => {
		if (kind !== "rename") return "";
		const view = session.getSnapshot();
		const tabTitle = useApp?.getState?.()?.tabs?.find(tab => tab.id === session.tabId)?.title ?? null;
		return (chatTitle(view, tabTitle) ?? "").trim();
	});
	const [busy, setBusy] = useState(false);
	const [generating, setGenerating] = useState(false);
	const submittingRef = useRef(false);
	const key = kind === "rename" ? "rename" : kind === "handoff" ? "handoff" : kind === "handoff-new" ? "handoffNew" : kind === "guided" ? "guided" : kind === "tan" ? "tan" : "compact";
	const submit = async () => {
		if (submittingRef.current || busy || generating) return;
		if ((kind === "rename" || kind === "tan") && !value.trim()) return;
		if (kind === "handoff-new") {
			const eligibility = canHandoffToNewChat(session, session.getSnapshot());
			if (!eligibility.ok) {
				reportFailure(new Error(t(`handoffNew.${eligibility.reasonKey ?? "empty"}`)));
				return;
			}
			submittingRef.current = true;
			const focus = value.trim();
			close();
			void startHandoffToNewChat(session, focus).catch(reportFailure);
			return;
		}
		submittingRef.current = true;
		setBusy(true);
		try {
			const trimmed = value.trim();
			const view = session.getSnapshot();
			const host = view.host;
			if (host && view.mode === "live" && !view.readOnly && typeof window.vomp?.invoke === "function") {
				if (kind === "rename" && trimmed) {
					const nativeResult = await window.vomp.invoke("native:setSessionName", host.hostId, host.generation, trimmed);
					if (nativeResult && typeof nativeResult === "object" && "ok" in nativeResult) {
						if (nativeResult.ok) { close(); return; }
						if (nativeResult.reason !== "unavailable") throw new Error(nativeResult.message || t("rename.title"));
					}
				}
				if (kind === "compact" && !view.working) {
					const nativeResult = await window.vomp.invoke("native:compact", host.hostId, host.generation, trimmed ? { instructions: trimmed } : {});
					if (nativeResult && typeof nativeResult === "object" && "ok" in nativeResult) {
						if (nativeResult.ok) { close(); return; }
						if (nativeResult.reason !== "unavailable") throw new Error(nativeResult.message || t("compact.title"));
					}
				}
			}
			const command = kind === "rename" ? `/rename ${trimmed}` : kind === "handoff" ? `/handoff${trimmed ? ` ${trimmed}` : ""}` : kind === "guided" ? `/guided-goal${trimmed ? ` ${trimmed}` : ""}` : kind === "tan" ? `/tan ${trimmed}` : `/compact${trimmed ? ` ${trimmed}` : ""}`;
			await runCommand(session, command, {
				timeoutMs: 10000,
				present: result => {
					if (!result.output.length) return false;
					if (result.status) return reportOutput(result.output, undefined, result.status);
					toast({ message: result.output.at(-1) ?? t(`${key}.title`) });
					return true;
				},
			});
			close();
		} catch (error) {
			reportFailure(error);
		} finally {
			submittingRef.current = false;
			setBusy(false);
		}
	};
	const generate = async () => {
		if (submittingRef.current || busy || generating || session.getSnapshot().readOnly) return;
		submittingRef.current = true;
		setGenerating(true);
		try {
			await runCommand(session, "/rename", {
				timeoutMs: 10000,
				present: result => {
					if (!result.output.length) return false;
					if (result.status) return reportOutput(result.output, undefined, result.status);
					toast({ message: result.output.at(-1) ?? t("rename.title") });
					return true;
				},
			});
			close();
		} catch (error) {
			reportFailure(error);
		} finally {
			submittingRef.current = false;
			setGenerating(false);
		}
	};
	const readOnly = Boolean(session.getSnapshot().readOnly);
	const submitDisabled = generating || ((kind === "rename" || kind === "tan") && !value.trim()) || (handoffCheck !== null && !handoffCheck.ok);
	return (
		<Dialog open onOpenChange={open => !open && close()}>
			<DialogContent
				title={t(`${key}.title`)}
				description={t(`${key}.description`)}
				size="md"
				footer={
					<>
						<Button variant="ghost" onClick={close}>{t("common.cancel")}</Button>
						{kind === "rename" && (
							<Button variant="secondary" loading={generating} disabled={busy || readOnly} onClick={() => void generate()}>
								{t("rename.generate")}
							</Button>
						)}
						<Button variant="primary" loading={busy} disabled={submitDisabled} onClick={() => void submit()}>
							{t(`${key}.action`)}
						</Button>
					</>
				}
			>
				{kind === "rename" ? (
					<Input
						autoFocus
						label={t("rename.label")}
						value={value}
						disabled={busy || generating}
						onChange={event => setValue(event.currentTarget.value)}
						onKeyDown={event => {
							if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229 || event.repeat || busy || generating) return;
							event.preventDefault();
							if (!value.trim()) return;
							void submit();
						}}
					/>
				) : (
					<>
						<Textarea autoFocus rows={4} label={t(`${key}.label`)} value={value} onChange={event => setValue(event.currentTarget.value)} onKeyDown={event => { if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !event.repeat && !busy && !(handoffCheck !== null && !handoffCheck.ok)) { event.preventDefault(); void submit(); } }} />
						{handoffCheck && !handoffCheck.ok && <p className="mt-2 text-sm text-fg-muted">{t(`handoffNew.${handoffCheck.reasonKey ?? "empty"}`)}</p>}
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}

export function GoalSheet({ props, close }: SheetProps<TabProps>) {
	const session = controllerFor(props.tabId);
	return session ? <GoalDialog session={session} close={close} /> : null;
}

function GoalDialog({ session, close }: { session: SessionController; close(): void }) {
	const { t } = useDeferredTranslation("sessionDialogs");
	const status = useOmpScreen(session).status;
	const active = status?.goal === "active";
	const paused = status?.goal === "paused";
	const [objective, setObjective] = useState("");
	const [budget, setBudget] = useState("");
	const [busy, setBusy] = useState(false);
	const run = async (action: "pause" | "resume" | "drop") => {
		setBusy(true);
		try { await setSessionMode(session, { mode: "goal", action }); }
		catch (error) { reportFailure(error); }
		finally { setBusy(false); }
	};
	const start = async (guided: boolean) => {
		if (guided) { close(); await runAndReport(session, "/guided-goal"); return; }
		if (!objective.trim()) return;
		setBusy(true);
		try {
			let tokenBudget: number | undefined;
			try { tokenBudget = goalBudget(budget); }
			catch { throw new Error(i18n.t("advisor:mode.budget")); }
			await setSessionMode(session, { mode: "goal", action: "enter", objective: objective.trim(), tokenBudget });
			close();
		} catch (error) { reportFailure(error); }
		finally { setBusy(false); }
	};
	return (
		<Dialog open onOpenChange={open => !open && close()}>
			<DialogContent title={t("goal.title")} description={t("goal.description")} size="md" footer={<><Button variant="ghost" onClick={close}>{t("common.cancel")}</Button>{active || paused ? <><Button variant="secondary" loading={busy} onClick={() => void run(paused ? "resume" : "pause")}>{t(paused ? "goal.resume" : "goal.pause")}</Button><Button variant="danger-ghost" loading={busy} onClick={() => void run("drop")}>{t("goal.drop")}</Button></> : <Button variant="primary" loading={busy} disabled={!objective.trim()} onClick={() => void start(false)}>{t("goal.start")}</Button>}</>}>
				{active || paused ? <p className="text-md text-fg-muted">{t(paused ? "goal.pausedBody" : "goal.activeBody")}</p> : <div className="space-y-3"><Textarea autoFocus rows={4} label={t("goal.objective")} value={objective} onChange={event => setObjective(event.currentTarget.value)} /><Input label={t("goal.budget")} description={t("goal.budgetHint")} inputMode="numeric" value={budget} onChange={event => setBudget(event.currentTarget.value)} /><Button variant="ghost" onClick={() => void start(true)}>{t("goal.guided")}</Button></div>}
			</DialogContent>
		</Dialog>
	);
}

export function LoopSheet({ props, close }: SheetProps<TabProps>) {
	const { t } = useDeferredTranslation("sessionDialogs");
	const session = controllerFor(props.tabId);
	const boundId = useId();
	const [kind, setKind] = useState<"count" | "duration" | "until" | "while">("count");
	const [limit, setLimit] = useState("5");
	const [check, setCheck] = useState("");
	const [prompt, setPrompt] = useState("");
	const [busy, setBusy] = useState(false);
	if (!session) return null;
	const submit = async () => {
		setBusy(true);
		try {
			let request: ReturnType<typeof loopRequest>;
			try { request = loopRequest(kind, limit, check, prompt); }
			catch { throw new Error(i18n.t(`advisor:mode.${kind}`)); }
			await setSessionMode(session, request);
			if (request.prompt) await session.send(request.prompt);
			close();
		} catch (error) { reportFailure(error); }
		finally { setBusy(false); }
	};
	return <Dialog open onOpenChange={open => !open && close()}><DialogContent title={t("loop.title")} description={t("loop.description")} size="md" footer={<><Button variant="ghost" onClick={close}>{t("common.cancel")}</Button><Button variant="primary" loading={busy} onClick={() => void submit()}>{t("loop.start")}</Button></>}>
		<div className="space-y-3">
			<div className="space-y-1">
				<label htmlFor={boundId} className="block text-md font-medium text-fg">{t("loop.bound")}</label>
				<Select id={boundId} value={kind} onValueChange={value => setKind(value as typeof kind)} className="w-full">
					<SelectItem value="count">{t("loop.count")}</SelectItem>
					<SelectItem value="duration">{t("loop.duration")}</SelectItem>
					<SelectItem value="until">{t("loop.until")}</SelectItem>
					<SelectItem value="while">{t("loop.while")}</SelectItem>
				</Select>
			</div>
			{kind === "until" || kind === "while" ? <Input label={t("loop.check")} value={check} spellCheck={false} onChange={event => setCheck(event.currentTarget.value)} placeholder="npm test" /> : <Input label={t(kind === "count" ? "loop.countLabel" : "loop.durationLabel")} value={limit} spellCheck={false} onChange={event => setLimit(event.currentTarget.value)} placeholder={kind === "count" ? "5" : "10m"} />}
			<Textarea rows={3} label={t("loop.prompt")} description={t("loop.promptHint")} value={prompt} onChange={event => setPrompt(event.currentTarget.value)} />
		</div>
	</DialogContent></Dialog>;
}

export function AutoConfirmSheet({ props, close }: SheetProps<{ cwd: string; onConfirmed?: () => void | Promise<void> }>) {
	const { t } = useDeferredTranslation("sessionDialogs");
	const [busy, setBusy] = useState(false);
	const confirm = async () => {
		setBusy(true);
		try {
			acknowledgeAuto();
			await setApprovalMode(props.cwd, "yolo");
			close();
			await props.onConfirmed?.();
		} catch (error) { reportFailure(error); }
		finally { setBusy(false); }
	};
	return <Dialog open onOpenChange={open => !open && close()}><DialogContent title={t("permission.autoConfirm.title")} description={t("permission.autoConfirm.description")} destructive size="sm" footer={<><Button variant="ghost" onClick={close}>{t("common.cancel")}</Button><Button variant="primary" loading={busy} onClick={() => void confirm()}>{t("permission.autoConfirm.confirm")}</Button></>} /></Dialog>;
}

export function PlanExitSheet({ props, close }: SheetProps<TabProps>) {
	const { t } = useDeferredTranslation("sessionDialogs");
	const session = controllerFor(props.tabId);
	if (!session) return null;
	return <Dialog open onOpenChange={open => !open && close()}><DialogContent title={t("plan.exitTitle")} description={t("plan.exitDescription")} footer={<><Button variant="ghost" onClick={close}>{t("common.cancel")}</Button><Button variant="danger-ghost" onClick={() => { close(); void exitPlan(session); }}>{t("plan.exitConfirm")}</Button></>} /></Dialog>;
}

