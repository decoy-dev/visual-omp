import { createElement, useEffect } from "react";
import { lazyView, LoadFailedNotice } from "../../registry/lazy";
import { setResumeGuard } from "../../registry/guards";
import { chatSlots, globals, sheets, type ChatSlotProps } from "../../registry/slots";
import { askLargeResume, LargeResumeHost } from "./largeResume";
import { NativeCardFailed, NativeCardLoading, NativeCardPresentation } from "./NativeCardLoading";
import { usePausedChats } from "./pauseState";
import { ModelButton, PermissionButton, ThinkingButton } from "./pickers";
import { RuntimeOptionsButton } from "./RuntimeOptionsButton";
import "./modes";

const PlanReviewCard = lazyView(() => import("./PlanReviewCard").then(m => m.PlanReviewCard), NativeCardLoading, NativeCardFailed);
const OmpDialogCard = lazyView(() => import("./OmpDialogCard").then(m => m.OmpDialogCard), NativeCardLoading, NativeCardFailed);
const AccountButton = lazyView(() => import("./AccountButton").then(m => m.AccountButton), null, LoadFailedNotice);
const LargeHandoffRow = lazyView(() => import("./largeHandoff").then(m => m.LargeHandoffRow), null, LoadFailedNotice);
const PauseBanner = lazyView(() => import("./PauseBanner").then(m => m.PauseBanner), null, LoadFailedNotice);
const sessionDialogs = () => import("./SessionDialogs");

function PauseBannerGate(props: ChatSlotProps) {
	const paused = usePausedChats(state => Boolean(state.byTab[props.session.tabId]));
	return paused ? createElement(PauseBanner, props) : null;
}

chatSlots.register({ id: "session-permission", placement: "composerTools", order: 20, component: PermissionButton });
chatSlots.register({ id: "session-model", placement: "composerTools", order: 70, component: ModelButton });
chatSlots.register({ id: "session-account", placement: "composerTools", order: 75, component: AccountButton });
chatSlots.register({ id: "session-thinking", placement: "composerTools", order: 80, component: ThinkingButton });
chatSlots.register({ id: "session-runtime-options", placement: "composerTools", order: 85, component: RuntimeOptionsButton });
chatSlots.register({ id: "session-pause-banner", placement: "aboveComposer", order: 4, component: PauseBannerGate });
chatSlots.register({ id: "session-large-handoff", placement: "aboveComposer", order: 5, component: LargeHandoffRow });
chatSlots.register({ id: "session-plan-review", placement: "transcriptEnd", order: 10,
	component: (props: ChatSlotProps) => createElement(NativeCardPresentation, { ...props, kind: "plan" }, createElement(PlanReviewCard, props)) });
chatSlots.register({ id: "session-omp-dialog", placement: "transcriptEnd", order: 20,
	component: (props: ChatSlotProps) => createElement(NativeCardPresentation, { ...props, kind: "dialog" }, createElement(OmpDialogCard, props)) });

// The chat map and the session-file parsing behind it load from their own chunk; the sheet slides in once loaded.
sheets.register({ id: "session-tree", component: lazyView(() => import("./TreeSheet").then(m => m.TreeSheet)) });
sheets.register({ id: "session-advisor", component: lazyView(() => import("./AdvisorSheet").then(m => m.AdvisorSheet)) });
sheets.register({ id: "session-info", component: lazyView(() => sessionDialogs().then(m => m.SessionInfoSheet)) });
sheets.register({ id: "session-secrets", component: lazyView(() => sessionDialogs().then(m => m.SecretsSheet)) });

function NativeCardPreloader() {
	useEffect(() => {
		if (typeof requestIdleCallback === "function") {
			const idleId = requestIdleCallback(() => {
				void PlanReviewCard.preload().catch(() => {});
			}, { timeout: 500 });
			return () => cancelIdleCallback(idleId);
		}
		const timer = window.setTimeout(() => {
			void PlanReviewCard.preload().catch(() => {});
		}, 250);
		return () => window.clearTimeout(timer);
	}, []);
	return null;
}

// Before omp resumes a very large saved chat, the user chooses to resume it, start a new chat or cancel. The questions
// load with the app; the dialog loads from its own chunk on the first question or in idle time (`./largeResume`).
setResumeGuard(askLargeResume);
globals.register({ id: "session-large-resume", component: LargeResumeHost });
globals.register({ id: "session-native-card-preload", component: NativeCardPreloader });
