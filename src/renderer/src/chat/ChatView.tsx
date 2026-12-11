import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { shallow } from "zustand/shallow";
import { chatSlots } from "../registry/slots";
import { BtwDrawer } from "../features/btw/BtwPane";
import { chatActivityKey, chatTitle, elapsed, useNow } from "../shell/hooks";
import { useApp } from "../state/app";
import { questionPresentation, type SessionController, type SessionView } from "../state/session";
import { type ShownActivity, useOmpActivity } from "../state/tsp/activity";
import { useVisualSelection } from "../state/visualSnapshot";
import { Button, cn, Expand, WorkingIndicator } from "../ui";
import { Composer } from "./composer/Composer";
import { useComposerDrafts } from "./composer/drafts";
import { SessionHeader } from "./SessionHeader";
import { useHelperFocus, closeHelper } from "../features/panes/helperFocus";
import { lazyView, LoadFailed } from "../registry/lazy";
import type { Helper } from "../features/panes/derive";
import { HelperConversationAnnouncement, HelperConversationBanner } from "../features/panes/HelperConversationBanner";
import { usePresentedForm } from "./transcript/formPresentation";

const Transcript = lazyView(() => import("./transcript/Transcript").then(module => module.Transcript), () => <div data-transcript-frame="loading" aria-busy className="min-h-0 flex-1" />, ({ retry }) => <div data-transcript-frame="error" className="min-h-0 flex-1 overflow-y-auto"><LoadFailed retry={retry} /></div>);
const HelperFocusView = lazyView(() => import("../features/panes/HelperFocusView").then(module => module.HelperFocusView), HelperFocusPending, HelperFocusPending);

/** Back and Escape remain available while the helper chunk loads or fails. */
export function HelperFocusPending({ session, helper, parentTitle, retry }: { session: SessionController; helper: Helper; parentTitle: string; retry?: () => void }): ReactNode {
	return <div className="absolute inset-0 z-10 flex flex-col overflow-y-auto bg-bg" onKeyDown={event => {
		if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); closeHelper(session); }
	}}>
		<HelperConversationBanner helper={helper} parentTitle={parentTitle} autoFocus onBack={() => closeHelper(session)} />
		{retry && <LoadFailed retry={retry} />}
	</div>;
}

function Banner({ tone, role = "status", children }: { tone: "info" | "warn" | "err"; role?: "status" | "alert"; children: ReactNode }): ReactNode {
	return (
		<div
			role={role}
			className={cn(
				"mx-auto mt-3 flex w-full max-w-(--chat-max) items-center gap-3 rounded-md px-4 py-2 text-md",
				tone === "err" ? "bg-err-bg text-err" : tone === "warn" ? "bg-warn-bg text-warn" : "bg-info-bg text-info",
			)}
		>
			{children}
		</div>
	);
}

/**
 * A read-only chat follows another omp window's file; the header says it is read-only. This adds what needs more
 * than the header line: a file that stopped updating, and "Continue here" once main reported the file free.
 */
function FollowNotice({ session, follow }: { session: SessionController; follow: SessionView["follow"] }): ReactNode {
	const { t } = useTranslation("chat");
	const [checking, setChecking] = useState(false);
	const [refused, setRefused] = useState(false);
	if (follow && !follow.readable) {
		return (
			<Banner tone="warn" role="alert">
				<span className="min-w-0 flex-1">{t("follow.unreadable", { error: follow.error ?? t("follow.unknownError") })}</span>
				<Button size="sm" className="shrink-0" disabled={checking} onClick={() => {
					setChecking(true);
					void session.retryFollowing().finally(() => setChecking(false));
				}}>{t("follow.retry")}</Button>
			</Banner>
		);
	}
	if (follow?.ownership === "free") {
		const continueHere = async () => {
			setChecking(true);
			setRefused(false);
			const started = await session.continueHere().catch(() => false);
			setChecking(false);
			setRefused(!started);
		};
		return (
			<Banner tone="info">
				<span className="flex-1">
					{t("follow.free")}
					{refused && <span className="ml-2 text-fg-muted">{t("follow.refused")}</span>}
				</span>
				<Button size="sm" disabled={checking} onClick={() => void continueHere()}>
					{t("follow.continue")}
				</Button>
			</Banner>
		);
	}
	return null;
}

interface StateBannerSlice {
	readOnly: boolean;
	follow: SessionView["follow"];
	mode: SessionView["mode"];
	exitCode: number | null | undefined;
	resumeFileMissing: boolean;
	restoreAvailable: boolean;
	exitReason: string | null | undefined;
	error: string | null;
}

function selectStateBanner(view: SessionView): StateBannerSlice {
	return {
		readOnly: view.readOnly,
		follow: view.follow,
		mode: view.mode,
		exitCode: view.host?.exitCode,
		resumeFileMissing: view.host?.resumeFileMissing === true,
		restoreAvailable: view.host?.restoreAvailable === true,
		exitReason: view.host?.exitReason,
		error: view.error,
	};
}

function StateBannerView({ session, state }: { session: SessionController; state: StateBannerSlice }): ReactNode {
	const { t } = useTranslation("chat");
	if (state.readOnly) return <FollowNotice session={session} follow={state.follow} />;
	if (state.mode === "exited") {
		const code = state.exitCode;
		const missingFile = state.resumeFileMissing;
		const restore = !missingFile && state.restoreAvailable;
		const reason = state.exitReason ?? state.error;
		return (
			<Banner tone="err">
				<div className="min-w-0 flex-1">
					<p>{t("exited", { code: code !== null && code !== undefined && code !== 0 ? t("exitedCode", { code }) : "" })}</p>
					{reason && <p className="selectable mt-1 whitespace-pre-wrap break-words text-sm">{reason}</p>}
				</div>
				<Button
					size="sm"
					className="shrink-0"
					onClick={() => void (missingFile ? useApp.getState().newChat(session.projectPath) : restore ? session.restore() : session.ensureLive())}
				>
					{t(missingFile ? "startFreshChat" : restore ? "restoreOmp" : "restartOmp")}
				</Button>
			</Banner>
		);
	}
	if (state.error) return <Banner tone="err">{state.error}</Banner>;
	return null;
}

export function StateBanner({ session, view }: { session: SessionController; view: SessionView }): ReactNode {
	return <StateBannerView session={session} state={selectStateBanner(view)} />;
}

function SessionStateBanner({ session }: { session: SessionController }): ReactNode {
	const state = useVisualSelection(session.subscribe, session.getSnapshot, selectStateBanner, shallow);
	return <StateBannerView session={session} state={state} />;
}

/** Windows has no way to see a terminal omp on this chat's file; a quiet reminder until dismissed. */
function OwnerNotice({ session, ownerUnverified }: { session: SessionController; ownerUnverified: boolean }): ReactNode {
	const { t } = useTranslation("chat");
	if (!ownerUnverified) return null;
	return (
		<div role="note" className="mx-auto mt-2 flex w-full max-w-(--chat-max) items-center gap-3 px-6 text-sm text-fg-muted">
			<span className="flex-1">{t("ownerUnverified.text")}</span>
			<Button size="sm" variant="ghost" onClick={() => session.dismissOwnerNotice()}>
				{t("ownerUnverified.dismiss")}
			</Button>
		</div>
	);
}

interface WorkingStatusSlice {
	hostId: string | null;
	generation: number;
	transport: NonNullable<SessionView["host"]>["transport"] | undefined;
	mode: SessionView["mode"];
	readOnly: boolean;
	working: boolean;
	workingSince: number | null;
	awaitingAsyncWork: boolean;
	questionPending: boolean;
	questionFormCallId: string | null;
	activityKey: string;
}

function selectWorkingStatus(view: SessionView): WorkingStatusSlice {
	const host = view.host;
	const question = questionPresentation(view);
	return {
		hostId: host?.hostId ?? null,
		generation: host?.generation ?? 0,
		transport: host?.transport,
		mode: view.mode,
		readOnly: view.readOnly,
		working: view.working,
		workingSince: view.workingSince,
		awaitingAsyncWork: view.guest?.awaitingAsyncWork === true,
		questionPending: question.pending,
		questionFormCallId: question.form?.toolCallId ?? null,
		activityKey: chatActivityKey(view),
	};
}

function WorkingRowView({ state, session, activity, stopFocus }: { state: WorkingStatusSlice; session: SessionController; activity: ShownActivity | null; stopFocus: RefObject<boolean> }): ReactNode {
	const { t } = useTranslation(["chat", "tools"]);
	const now = useNow(1000);
	const activityName = t(state.activityKey);
	const time = state.workingSince === null ? null : elapsed(now - state.workingSince);
	const waiting = state.awaitingAsyncWork;
	const own = !state.working && !waiting ? activity : null;
	const label = own ? t("chat:ompActivity", { activity: own.label, elapsed: elapsed(now - own.since) })
		: waiting ? t("chat:waitingJobs") : time === null ? t("chat:workingActivityUntimed", { activity: activityName }) : t("chat:workingActivity", { elapsed: time, activity: activityName });
	return (
		<div className="mx-auto flex min-h-9 w-full max-w-(--chat-max) items-center gap-2 px-6 pb-2">
			<WorkingIndicator label={label} />
			{waiting && !state.readOnly && state.mode === "live" && (
				<Button size="sm" variant="ghost" className="ml-auto shrink-0" onClick={() => session.abort()}>
					{t("chat:stopWaiting")}
				</Button>
			)}
			{own && (
				<Button data-omp-stop size="sm" variant="ghost" className="ml-auto shrink-0" onClick={own.stop} onFocus={() => { stopFocus.current = true; }} onBlur={event => { if (event.relatedTarget) stopFocus.current = false; }}>
					{t("chat:stopOmpActivity")}
				</Button>
			)}
		</div>
	);
}

/**
 * "Working… 14s · Running commands" pinned above the composer while omp works (DESIGN §4.6), the one place the turn's
 * elapsed time shows. The activity names the kind of work (`activityKey`), not the command or file itself, which the
 * step's own row shows: the newest running call, else the call streaming in, else writing a reply or thinking. The
 * time counts from the session controller's observed start, so switching chats or remounting keeps it; a turn
 * already under way when the chat joined shows no time. Status only: stopping is the composer's action slot. Mounted
 * only while working. Outside a model turn, omp's own progress for its work (`useOmpActivity`, such as /handoff
 * writing its document) takes the row with omp's label and a Stop button, because the composer has no turn to stop.
 */
export function WorkingRow({ view, session, activity, stopFocus }: { view: SessionView; session: SessionController; activity: ShownActivity | null; stopFocus: RefObject<boolean> }): ReactNode {
	return <WorkingRowView state={selectWorkingStatus(view)} session={session} activity={activity} stopFocus={stopFocus} />;
}

function WorkingStatusView({ state, session, activity, stopFocus }: { state: WorkingStatusSlice; session: SessionController; activity: ShownActivity | null; stopFocus: RefObject<boolean> }): ReactNode {
	const nativeForm = usePresentedForm(state.mode === "live" && !state.readOnly && state.transport === "tsp" ? state.hostId : null, state.generation);
	const form = state.questionFormCallId ?? nativeForm;
	const hostScope = `${state.hostId ?? undefined}:${state.hostId ? state.generation : undefined}`;
	const previousForm = useRef(form);
	const previousHost = useRef(hostScope);
	const formDeparture = previousHost.current === hostScope && previousForm.current !== null && form === null;
	const open = !state.questionPending && form === null && (state.working || state.awaitingAsyncWork || activity !== null);
	// Keep the instant branch for this open segment, so the next streamed update cannot
	// remount an animated disclosure and briefly collapse the newly shown row again.
	const instantOpen = useRef(false);
	const instant = formDeparture || previousHost.current === hostScope && open && instantOpen.current;
	useLayoutEffect(() => {
		previousForm.current = form;
		previousHost.current = hostScope;
		instantOpen.current = open && instant;
	}, [form, hostScope, open, instant]);
	return <Expand open={open} instant={instant}>
		<WorkingRowView state={state} session={session} activity={activity} stopFocus={stopFocus} />
	</Expand>;
}

/** The footer stays absent until the completed form's native presentation departs. */
export function WorkingStatus(props: Parameters<typeof WorkingRow>[0]): ReactNode {
	return <WorkingStatusView state={selectWorkingStatus(props.view)} session={props.session} activity={props.activity} stopFocus={props.stopFocus} />;
}

function SessionWorkingStatus({ session, activity, stopFocus }: { session: SessionController; activity: ShownActivity | null; stopFocus: RefObject<boolean> }): ReactNode {
	const state = useVisualSelection(session.subscribe, session.getSnapshot, selectWorkingStatus, shallow);
	return <WorkingStatusView state={state} session={session} activity={activity} stopFocus={stopFocus} />;
}

interface ChatViewSlice {
	title: string | null;
	readOnly: boolean;
	transport: NonNullable<SessionView["host"]>["transport"] | undefined;
	btwPaused: boolean;
	ownerUnverified: boolean;
}

function selectChatView(view: SessionView): ChatViewSlice {
	return {
		title: chatTitle(view, null),
		readOnly: view.readOnly,
		transport: view.host?.transport,
		btwPaused: view.host?.tspAvailability?.available === false && view.host.tspAvailability.reasonCode === "btw",
		ownerUnverified: view.ownerUnverified,
	};
}

export function ChatView({ session, title, focused }: { session: SessionController; title: string | null; focused: boolean }): ReactNode {
	const { t } = useTranslation("shell");
	const state = useVisualSelection(session.subscribe, session.getSnapshot, selectChatView, shallow);
	const mode = useApp(state => state.prefs?.transcriptMode ?? "normal");
	const slots = chatSlots.use();
	const requested = useApp(state => !!state.btwDrawers[session.tabId]);
	const helper = useHelperFocus(session.tabId);
	const activity = useOmpActivity(session);
	// Stop leaves with the run it stops; a keyboard user who had it focused returns to this chat's composer,
	// unless focus already moved somewhere else.
	const stopFocus = useRef(false);
	const active = activity !== null;
	useEffect(() => {
		if (active || !stopFocus.current) return;
		stopFocus.current = false;
		// The row may still be fading out with Stop focused, or Stop may already be gone and focus on the body.
		const current = document.activeElement;
		if (current === null || current === document.body || current instanceof HTMLElement && current.dataset.ompStop !== undefined) useComposerDrafts.getState().focus(session.tabId);
	}, [active, session]);
	const parentTitle = state.title || title || t("chat.newTitle");
	const paused = !state.readOnly && state.transport === "tsp" && (requested || state.btwPaused);
	return (
		<section
			className={cn("relative flex min-h-0 min-w-0 flex-1 flex-col bg-bg", !focused && "opacity-[0.97]")}
			aria-label={title ?? undefined}
			onFocusCapture={() => {
				const appState = useApp.getState();
				if (appState.splitTabId === session.tabId) appState.focusSplit("secondary");
				else if (appState.activeTabId === session.tabId) appState.focusSplit("primary");
			}}
		>
			<SessionHeader session={session} fallbackTitle={title} />
			<div data-chat-column className="relative flex min-h-0 flex-1 flex-col">
				<div data-chat-content inert={paused || !!helper} aria-hidden={paused || !!helper || undefined} className={cn("flex min-h-0 flex-1 flex-col", helper && "invisible")}>
				<SessionStateBanner session={session} />
				<OwnerNotice session={session} ownerUnverified={state.ownerUnverified} />
				<Transcript session={session} mode={mode} />
				{slots
					.filter(slot => slot.placement === "aboveComposer")
					.map(slot => (
						<slot.component key={slot.id} session={session} />
					))}
				<SessionWorkingStatus session={session} activity={activity} stopFocus={stopFocus} />
				<div data-tour="composer" className="mx-auto w-full max-w-[calc(var(--chat-max)+48px)] px-6 pb-4">
					<Composer session={session} />
				</div>
				</div>
				{state.transport === "tsp" && <BtwDrawer session={session} />}
				{helper && <>
					<HelperConversationAnnouncement key={helper.id} helper={helper} parentTitle={parentTitle} />
					<HelperFocusView session={session} helper={helper} parentTitle={parentTitle} />
				</>}
			</div>
			{slots
				.filter(slot => slot.placement === "watchers")
				.map(slot => (
					<slot.component key={slot.id} session={session} />
				))}
		</section>
	);
}
