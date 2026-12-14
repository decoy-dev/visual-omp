import { useState } from "react";
import { usePresentedForm } from "../transcript/formPresentation";
import type { composerSelection } from "./selection";

type ComposerView = ReturnType<typeof composerSelection>;

export function useComposerQuestionDisplay({
	view,
	readOnly,
	drawerOpen,
	tspReason,
}: {
	view: ComposerView;
	readOnly: boolean;
	drawerOpen: boolean;
	tspReason: string | null;
}) {
	const currentQuestionId = view.uiRequest?.reqId ?? null;
	const questionHost = `${view.hostId}:${view.generation}`;
	const presentedForm = usePresentedForm(view.mode === "live" && !readOnly ? view.hostId : null, view.generation);
	const formKey = view.formCallId === null ? null : `${questionHost}:${view.formCallId}`;
	const [questionDisplay, setQuestionDisplay] = useState({
		host: questionHost,
		scope: formKey,
		native: presentedForm,
		id: currentQuestionId,
		sendReady: !tspReason,
		retired: null as string | null,
	});
	const sameHost = questionDisplay.host === questionHost;
	// Native presentation can outlast the tool result. It never grants input authority.
	const formPresented = formKey !== null || presentedForm !== null;
	const displayScope =
		formKey ?? (presentedForm !== null ? (sameHost && questionDisplay.native === presentedForm ? (questionDisplay.scope ?? presentedForm) : presentedForm) : null);
	const sameScope =
		sameHost &&
		questionDisplay.scope === displayScope &&
		(presentedForm === null || questionDisplay.native === null || questionDisplay.native === presentedForm);
	const questionId = currentQuestionId ?? (displayScope !== null && sameScope ? questionDisplay.id : null);
	const questionBlockReason = view.tspAvailability?.reasonCode === "ask-editor" || view.tspAvailability?.reasonCode === "matched-question";
	const questionBlockKey = questionBlockReason ? `${view.tspAvailability?.reasonCode}:${view.tspAvailability?.questionReqId ?? ""}` : null;
	// Main's availability can arrive after the native departure. Keep its old ask reason from
	// adding a second status row, while leaving that reason in the submission guard.
	const retiredForm =
		view.mode === "live" &&
		!readOnly &&
		view.hostId !== null &&
		sameHost &&
		currentQuestionId === null &&
		displayScope === null &&
		questionBlockKey !== null &&
		(questionDisplay.retired === questionBlockKey ||
			(questionDisplay.scope !== null &&
				(view.tspAvailability?.reasonCode === "ask-editor" ||
					view.tspAvailability?.questionReqId === undefined ||
					view.tspAvailability.questionReqId === questionDisplay.id)))
			? questionBlockKey
			: null;
	const formQuestionBlocked = questionBlockReason && (formPresented || retiredForm !== null);
	// Retain appearance only. Submission checks the current request and native readiness again.
	const retainSendReady = !drawerOpen && view.questionPending && formQuestionBlocked && sameScope;
	const sendReady = !tspReason || (retainSendReady && questionDisplay.sendReady);
	const native = presentedForm ?? (displayScope !== null && sameScope ? questionDisplay.native : null);
	if (
		!sameScope ||
		questionDisplay.native !== native ||
		questionDisplay.id !== questionId ||
		questionDisplay.sendReady !== sendReady ||
		questionDisplay.retired !== retiredForm
	) {
		setQuestionDisplay({ host: questionHost, scope: displayScope, native, id: questionId, sendReady, retired: retiredForm });
	}
	return {
		formPresented,
		displayScope,
		questionId,
		formQuestionBlocked,
		sendReady,
	};
}
