/** Install, update and Windows-refusal step, shared by first-run and repair setup. */
import { ArrowClockwise, ArrowRight, Check, Copy, Play, Square } from "@phosphor-icons/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { OmpStatus } from "@shared/ipc";
import { ompUpdateTargetVersion, pinnedOmpInstallCommand } from "@shared/ompUpdates";
import { deferOmpRecovery, useApp } from "../../state/app";
import { Button, cn, Expand, PresenceSwap, toast } from "../../ui";
import { focusRing } from "../../ui/styles";
import { HelpView } from "./HelpPage";
import { InlineTerminal } from "./InlineTerminal";
import { CommandRun } from "./terminal";
import { OMP_UPDATE_SHEET, ompUpdateState, OmpUpdateSheet, useUpdates } from "./updates";

/** DESIGN §4.1: the done state shows both checkmarks briefly before the app takes over. */
const DONE_DELAY_MS = 600;

type Install = { state: "idle" } | { state: "running" | "succeeded" | "failed" | "cancelled"; run: CommandRun; code: number | null };
type OmpCheck = "idle" | "checking" | "missing" | "done";

export function SetupScreen({ onReady, embedded = false, progress, onStatus }: { onReady(): void; embedded?: boolean; progress?: ReactNode; onStatus?(line: { tone: "busy" | "ok" | "err"; text: string } | null): void }) {
	const { t } = useTranslation("onboarding");
	const omp = useApp(state => state.omp);
	const [install, setInstall] = useState<Install>({ state: "idle" });
	const [startingInstall, setStartingInstall] = useState(false);
	const [copied, setCopied] = useState(false);
	const [check, setCheck] = useState<OmpCheck>("idle");
	// Help replaces the setup steps in place; the steps stay mounted (hidden) so a running install keeps its output.
	const [helpOpen, setHelpOpen] = useState(false);
	const helpButton = useRef<HTMLButtonElement>(null);
	const [updateOpen, setUpdateOpen] = useState(false);
	const [inspectLastRun, setInspectLastRun] = useState(false);
	const ompRun = useUpdates(state => state.ompRun);
	const sheet = useApp(state => state.sheet);
	const autoOpenedRunId = useRef<string | null>(null);
	const autoRecheckedRunId = useRef<string | null>(null);
	const [managedBy, setManagedBy] = useState<string | null>(null);
	const [updateBlocked, setUpdateBlocked] = useState(false);
	const [pinnedTarget, setPinnedTarget] = useState<string | null>(null);
	const [unsupportedLatest, setUnsupportedLatest] = useState<string | null>(null);
	const [checkingUpdate, setCheckingUpdate] = useState(false);
	const ready = useRef(onReady);
	ready.current = onReady;
	const doneTimer = useRef<number | undefined>(undefined);
	const [error, setError] = useState<string | null>(null);
	const title = useRef<HTMLHeadingElement>(null);
	const primaryButton = useRef<HTMLButtonElement>(null);
	const active = useRef(true);

	useEffect(() => {
		active.current = true;
		deferOmpRecovery(true);
		title.current?.focus();
		return () => {
			active.current = false;
			deferOmpRecovery(false);
			window.clearTimeout(doneTimer.current);
		};
	}, []);

	useEffect(() => {
		if (install.state === "idle") return;
		const run = install.run;
		return () => run.kill();
	}, [install.state === "idle" ? null : install.run]);
	const windows = window.vomp.platform === "win32";

	const tooOld = Boolean(omp?.found && !omp.supported);
	const refused = Boolean(omp?.refused);
	const done = check === "done";
	const installing = install.state === "running";
	const updateUnavailable = Boolean(managedBy) || updateBlocked;
	const manualUpdateCommand = pinnedTarget ? pinnedOmpInstallCommand(pinnedTarget, window.vomp.platform) : "omp update";

	useEffect(() => {
		if (!tooOld) return;
		let active = true;
		setManagedBy(null);
		setUpdateBlocked(false);
		setPinnedTarget(null);
		setUnsupportedLatest(null);
		setCheckingUpdate(true);
		void window.vomp.invoke("updates:omp:check", true)
			.then(status => {
				if (!active) return;
				setManagedBy(status.managedBy ?? null);
				setUpdateBlocked(Boolean(status.requiresAppUpdate && !status.updateAvailable));
				setPinnedTarget(status.updateAvailable && status.requiresAppUpdate ? ompUpdateTargetVersion(status) : null);
				setUnsupportedLatest(status.requiresAppUpdate ? (status.latestVersion ?? null) : null);
			})
			.catch(reason => { if (active) setError(String(reason)); })
			.finally(() => {
				if (active) setCheckingUpdate(false);
			});
		return () => { active = false; };
	}, [tooOld, omp?.path, omp?.version]);

	const runCheck = async () => {
		setCheck("checking");
		setError(null);
		try {
			const status: OmpStatus = await window.vomp.invoke("omp:status", true);
			if (!active.current) return;
			if (status.found && status.supported && !status.refused) {
				setCheck("done");
				doneTimer.current = window.setTimeout(() => {
					useApp.setState({ omp: status });
					ready.current();
				}, DONE_DELAY_MS);
			} else {
				setCheck("missing");
				useApp.setState({ omp: status });
			}
		} catch (reason) {
			setCheck("missing");
			setError(String(reason));
		}
	};

	useEffect(() => {
		if (!tooOld || ompRun?.trigger !== "app-update") return;
		if (ompRun.finishedAt === null && autoOpenedRunId.current !== ompRun.runId) {
			autoOpenedRunId.current = ompRun.runId;
			setInspectLastRun(true);
			setUpdateOpen(true);
		}
		if (ompUpdateState(ompRun, null, omp?.minVersion) === "done" && autoRecheckedRunId.current !== ompRun.runId) {
			autoRecheckedRunId.current = ompRun.runId;
			void runCheck();
		}
	}, [tooOld, ompRun, omp?.minVersion]);

	useEffect(() => {
		if (!tooOld || sheet?.id !== OMP_UPDATE_SHEET) return;
		const inspect = Boolean((sheet.props as { inspectLastRun?: boolean } | undefined)?.inspectLastRun);
		useApp.getState().closeSheet?.();
		setInspectLastRun(inspect);
		setUpdateOpen(true);
	}, [tooOld, sheet]);

	const startInstall = async () => {
		if (!omp || startingInstall) return;
		setCheck("idle");
		setError(null);
		setStartingInstall(true);
		try {
			const { homeDir } = await window.vomp.invoke("app:info");
			if (!active.current) return;
			const run = await CommandRun.start({ command: omp.installCommand, cwd: homeDir, cols: 80, rows: 12 });
			if (active.current) setInstall({ state: "running", run, code: null });
			else run.kill();
		} catch (reason) {
			if (active.current) setError(String(reason));
		} finally {
			if (active.current) setStartingInstall(false);
		}
	};

	useEffect(() => {
		if (install.state !== "running") return;
		const { run } = install;
		return run.attach({
			data: () => {},
			exit: code =>
				setInstall(previous =>
					previous.state === "idle" || previous.run !== run
						? previous
						: { state: previous.state === "cancelled" ? "cancelled" : code === 0 ? "succeeded" : "failed", run, code },
				),
		});
	}, [install]);

	// A clean installer exit goes straight to the check the user would do next.
	useEffect(() => {
		if (install.state === "succeeded") void runCheck();
	}, [install.state]);

	const cancel = () => {
		if (install.state !== "running") return;
		setInstall({ ...install, state: "cancelled" });
		install.run.kill();
	};

	const copy = async () => {
		if (!omp) return;
		await navigator.clipboard.writeText(tooOld ? manualUpdateCommand : omp.installCommand);
		setCopied(true);
		toast({ tone: "ok", message: t("setup.step1.copied"), description: t("setup.step1.copiedBody") });
	};

	const heading = done ? "done" : tooOld ? "tooOld" : refused ? "refused" : "missing";
	const step1Done = done || install.state === "succeeded";
	const step2Ready = step1Done || copied || install.state === "failed" || install.state === "cancelled" || tooOld || refused;
	const installStatus: Record<Install["state"], string | null> = {
		idle: null,
		running: t("setup.step1.running"),
		succeeded: t("setup.step1.succeeded"),
		failed: t("setup.step1.failed", { code: install.state === "idle" ? 0 : install.code }),
		cancelled: t("setup.step1.cancelled"),
	};
	useEffect(() => {
		onStatus?.(error || install.state === "failed" || check === "missing"
			? { tone: "err", text: error ?? (check === "missing" ? t("setup.step2.stillMissing") : installStatus[install.state]) ?? t("setup.step2.stillMissing") }
			: check === "checking"
				? { tone: "busy", text: t("wizard.preview.checking") }
				: installing || startingInstall
					? { tone: "busy", text: t("wizard.preview.installing") }
					: omp?.found && omp.version
						? { tone: omp.supported && !omp.refused ? "ok" : "err", text: `omp ${omp.version}` }
						: null);
	}, [onStatus, error, install.state, check, installing, startingInstall, omp?.found, omp?.version, omp?.supported, omp?.refused, t]);

	const closeHelp = () => {
		setHelpOpen(false);
		requestAnimationFrame(() => helpButton.current?.focus());
	};

	return (
		<>
		<section className={cn("w-full", helpOpen && "hidden")} onKeyDown={event => {
			if (event.key === "Enter" && !event.defaultPrevented && !event.nativeEvent.isComposing && !(event.target as HTMLElement).closest("button, a, input, textarea") && !installing) {
				event.preventDefault();
				primaryButton.current?.click();
			}
		}}>
			<div className="relative flex w-full flex-col text-left">
				<PresenceSwap swapKey={heading} variant="rise">
					<h1 ref={title} tabIndex={-1} className={cn("font-semibold leading-tight tracking-[-0.02em] text-fg outline-none", embedded ? "text-3xl" : "text-page")}>{t(`setup.${heading}.title`)}</h1>
					{progress}
					<p className="mt-3 text-base text-fg-muted">{t(`setup.${heading}.body`, { version: omp?.minVersion })}</p>
				</PresenceSwap>
				{error && <p role="alert" className="mt-4 text-sm text-err">{error}</p>}
				{tooOld && omp && !done && (
					<dl className="mt-4 flex items-center gap-6 font-mono text-sm">
						<div className="flex gap-2">
							<dt className="text-fg-faint">{t("setup.tooOld.installed")}</dt>
							<dd className="text-err">{omp.version}</dd>
						</div>
						<div className="flex gap-2">
							<dt className="text-fg-faint">{t("setup.tooOld.required")}</dt>
							<dd className="text-fg">{omp.minVersion}+</dd>
						</div>
					</dl>
				)}

				{omp && !omp.found && omp.path && !done && (
					<p className={cn("mt-3 max-w-110 text-sm", refused ? "text-fg-muted [overflow-wrap:anywhere]" : "font-mono text-fg-faint")}>{omp.problem}</p>
				)}
				<ol className={cn("mt-8 w-full divide-y divide-border overflow-hidden text-left", embedded ? "border-y border-border" : "rounded-lg border border-border bg-panel")}>
					<StepRow
						number={1}
						done={step1Done}
						title={tooOld ? t("setup.step1.update") : t("setup.step1.install")}
						body={tooOld
							? managedBy
								? t("setup.step1.managedUpdate", { app: managedBy })
								: updateBlocked
									? (unsupportedLatest ? t("setup.step1.unsupportedUpdate", { version: unsupportedLatest }) : t("setup.step1.unsupportedUpdateGeneric"))
									: pinnedTarget
										? (unsupportedLatest
											? t("setup.step1.updatePinnedBody", { version: pinnedTarget, latest: unsupportedLatest })
											: t("setup.step1.updatePinnedBodyGeneric", { version: pinnedTarget }))
										: t("setup.step1.updateBody")
							: windows ? t("setup.step1.bodyWindows") : t("setup.step1.body")}
					>
						{omp && !(tooOld && updateUnavailable) && (
							<code className="mt-3 block select-all break-all rounded-md border border-border bg-inset px-3 py-2 font-mono text-sm text-fg">
								{windows && (!tooOld || Boolean(pinnedTarget)) && <span className="mr-2 text-fg-faint">PS&gt;</span>}
								{tooOld ? manualUpdateCommand : omp.installCommand}
							</code>
						)}
						<Expand open={install.state !== "idle"} className="pt-3">
							{install.state !== "idle" && (
								<>
									<div className="mb-2 flex items-center gap-2 text-sm text-fg-muted"><span className={cn("size-1.5 rounded-full", installing ? "bg-accent" : "bg-fg-faint")} aria-hidden />{t("setup.step1.terminalLabel")}{install.code !== null && <span className="ml-auto font-mono">{t("wizard.preview.exitCode", { code: install.code })}</span>}</div>
									<InlineTerminal run={install.run} label={t("setup.step1.terminalLabel")} className={embedded ? "h-40" : "h-60"} screenReader />
									<p
										role="status"
										className={cn(
											"mt-2 text-sm transition-colors duration-(--dur)",
											install.state === "failed" ? "text-err" : "text-fg-muted",
										)}
									>
										{installStatus[install.state]}
									</p>
								</>
							)}
						</Expand>
						<div className="mt-3 flex flex-wrap items-center gap-2">
							{installing ? (
								<Button variant="secondary" icon={<Square aria-hidden />} onClick={cancel}>
									{t("setup.step1.cancel")}
								</Button>
							) : (
								<Button
									ref={refused ? undefined : primaryButton}
									variant={refused ? "secondary" : "primary"}
									icon={<Play aria-hidden />}
									onClick={() => {
										if (tooOld) {
											setInspectLastRun(false);
											setUpdateOpen(true);
										} else {
											void startInstall();
										}
									}}
									loading={startingInstall || (tooOld && checkingUpdate)}
									disabled={!omp || done || (tooOld && updateUnavailable)}
								>
									{tooOld ? t("setup.step1.update") : t("setup.step1.run")}
								</Button>
							)}
							<Button
								variant="ghost"
								icon={<Copy aria-hidden />}
								onClick={() => void copy()}
								disabled={!omp || (tooOld && updateUnavailable)}
								title={t(tooOld ? "setup.step1.copyUpdateHint" : "setup.step1.copyHint")}
							>
								{t("setup.step1.copy")}
							</Button>
						</div>
					</StepRow>
					<StepRow
						number={2}
						done={done}
						disabled={!step2Ready}
						title={t("setup.step2.title")}
						body={refused ? t("setup.step2.bodyRefused") : tooOld ? t("setup.step2.bodyUpdate") : t("setup.step2.body")}
					>
						<div className="mt-3">
							<Button
								ref={refused ? primaryButton : undefined}
								variant={refused ? "primary" : "secondary"}
								icon={<ArrowClockwise aria-hidden />}
								onClick={() => void runCheck()}
								loading={check === "checking"}
								disabled={!step2Ready || installing || done}
							>
								{t("setup.step2.check")}
							</Button>
						</div>
						<Expand open={check === "missing"} className="pt-3">
							<div role="status" className="rounded-md border border-border bg-warn-bg px-3 py-2 text-sm">
								{refused ? (
									<p className="font-medium text-fg">{t("setup.step2.stillRefused")}</p>
								) : (
									<>
										<p className="font-medium text-fg">{omp?.problem ?? t("setup.step2.stillMissing")}</p>
										<p className="mt-1 text-fg-muted">{t("setup.step2.stillMissingBody")}</p>
									</>
								)}
							</div>
						</Expand>
					</StepRow>
				</ol>

				<p className="mt-5 text-md text-fg-muted">
					{t("setup.trouble")}{" "}
					<button
						ref={helpButton}
						type="button"
						onClick={() => setHelpOpen(true)}
						className={cn("inline-flex items-center gap-1 rounded-sm font-medium text-accent hover:underline", focusRing)}
					>
						{t("setup.openHelp")}
						<ArrowRight className="size-3.5" aria-hidden />
					</button>
				</p>
			</div>
		</section>
		{helpOpen && (
			<div
				className="fixed inset-0 z-(--z-sheet) flex h-screen w-full flex-col bg-bg"
				onKeyDown={event => {
					if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); closeHelp(); }
				}}
			>
				{/* Frameless window: keep the top strip draggable. */}
				<div aria-hidden className="h-10 shrink-0 [-webkit-app-region:drag]" />
				<div className="flex min-h-0 flex-1">
					<HelpView limited back={{ label: t("setup.backToSetup"), onBack: closeHelp }} focusKey="setup-help" />
				</div>
			</div>
		)}
		{updateOpen && (
			<OmpUpdateSheet
				props={inspectLastRun ? { inspectLastRun: true } : undefined}
				close={() => {
					setUpdateOpen(false);
					setInspectLastRun(false);
					void runCheck();
				}}
			/>
		)}
		</>
	);
}

function StepRow({
	number,
	title,
	body,
	done,
	disabled = false,
	children,
}: {
	number: number;
	title: string;
	body: string;
	done: boolean;
	disabled?: boolean;
	children: ReactNode;
}) {
	const { t } = useTranslation("onboarding");
	return (
		<li className={cn("flex gap-4 p-4 transition-opacity duration-(--dur) ease-(--ease-out-quart)", disabled && "opacity-60")}>
			<span
				className={cn(
					"relative inline-flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-full border font-mono text-sm font-semibold tabular-nums transition-colors duration-(--dur)",
					done ? "border-ok bg-ok text-fg-inverse" : "border-border-strong text-fg-muted",
				)}
			>
				<PresenceSwap swapKey={done ? "done" : "todo"} variant="rise" className="inline-flex items-center justify-center">
					{done ? <Check className="size-4" weight="bold" aria-label={t("setup.stepDone")} /> : number}
				</PresenceSwap>
			</span>
			<div className="min-w-0 flex-1">
				<h2 className="text-md font-semibold text-fg">{title}</h2>
				<p className="mt-1 text-md text-fg-muted">{body}</p>
				{children}
			</div>
		</li>
	);
}
