/**
 * omp questions delivered as collab requests, including field-by-field HTML forms,
 * tool approvals and extension dialogs. Saved question-list asks can use AskSeriesCard.
 */
import type { CollabUiRequest } from "@oh-my-pi/pi-wire";
import type { TspHostSnapshot } from "@shared/tsp-host";
import { type ReactNode, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { questionPresentation, type SessionController } from "../../state/session";
import { useTspSelection } from "../../state/tsp/useTsp";
import { isAskFormRequest } from "../../tool-render/tools/askForm";
import { AskSeriesCard } from "./AskSeriesCard";
import { toolCallState } from "./askSeries";
import { useAskSeries } from "./askSeriesStore";
import { EMPTY_FORM_ROOTS, type FormOwner, FormScreenAction, sameNativeForms, selectNativeForms } from "./formNativeClaim";
import { FormQuestionCard, FormSeriesPresenter } from "./FormQuestionCard";
import { initialFormFieldIndex, initialPendingQuestionMemory, resolvePendingQuestionMemory } from "./questionMachine";
import { QuestionCard } from "./QuestionCardView";

export { QuestionCard };

/**
 * The card to show after the transcript, keyed so it rises in once per question: the series card
 * for a multi-question ask while it is answered or sent, else omp's pending request.
 */
export function usePendingQuestion(session: SessionController, request: CollabUiRequest | null): { key: string; node: ReactNode; inPlace?: boolean } | null {
	const { t } = useTranslation("chat");
	const series = useAskSeries(session);
	const view = session.getSnapshot();
	const host = view.host;
	const tspHostId = host?.hostId ?? null;
	const tspGeneration = host?.generation;
	const selectForms = useCallback(
		(snapshot: TspHostSnapshot | null) => selectNativeForms(snapshot, tspHostId, tspGeneration),
		[tspHostId, tspGeneration],
	);
	const context = useTspSelection(tspHostId, selectForms, sameNativeForms);
	const current = context?.snapshot ?? null;
	const roots = context?.roots ?? EMPTY_FORM_ROOTS;
	const writable = view.mode === "live" && !view.readOnly && view.guest?.phase === "live" && !view.guest.readOnly;
	const question = questionPresentation(view);
	const active = question.form;

	const [memory, setMemory] = useState(() => initialPendingQuestionMemory(series, active, request));
	const resolvedMemory = resolvePendingQuestionMemory(memory, series, active, request);
	useLayoutEffect(() => {
		if (resolvedMemory !== memory) setMemory(resolvedMemory);
	}, [resolvedMemory, memory]);

	const owner = useRef<FormOwner | null>(null);
	const held = owner.current;
	const { lastFormSeries, lastForm, lastFormRequest } = resolvedMemory;
	const closing = !active && writable && !!lastForm && !!held && held.html === lastForm.html && held.toolCallId === lastForm.toolCallId
		&& held.hostId === current?.hostId && held.generation === current?.generation && held.epoch === current?.epoch
		&& toolCallState(view.guest!, lastForm.toolCallId) === "done"
		&& roots.some(({ surface, node }) => surface.open.id === held.surfaceId && node.id === held.nodeId);
	const form = active ?? (closing ? lastForm : null);
	const formSeriesState = form && series?.toolCallId === form.toolCallId && series.formHtml === form.html
		? series
		: form && closing && lastFormSeries?.toolCallId === form.toolCallId && lastFormSeries.formHtml === form.html ? lastFormSeries : null;
	const note = series?.phase === "fallback" && series.fallbackWhileSending ? t("question.series.fallback") : undefined;
	const formRequest = form && lastFormRequest?.toolCallId === form.toolCallId && lastFormRequest.html === form.html ? lastFormRequest.request : null;
	const fallbackFieldIndex = useMemo(() => form ? initialFormFieldIndex(form.html, formSeriesState, request) : 0, [
		form?.html, formSeriesState?.toolCallId, formSeriesState?.formHtml, formSeriesState?.phase,
		formSeriesState?.fallbackWhileSending, formSeriesState?.index, formSeriesState?.cursor.question, formSeriesState?.questions, request,
	]);
	if (form && formSeriesState && (formSeriesState.phase === "editing" || formSeriesState.phase === "sending" || (formSeriesState.phase === "sent" && (!request || closing)))) {
		return { key: `form:${host?.hostId}:${host?.generation}:${form.toolCallId}`, inPlace: true, node: <FormSeriesPresenter session={session} series={formSeriesState} request={request} form={form} context={context} owner={owner} closing={closing} /> };
	}
	if (form && (!request || isAskFormRequest(form.html, request))) {
		return { key: `form:${host?.hostId}:${host?.generation}:${form.toolCallId}`, inPlace: true, node: <FormQuestionCard session={session} request={request ?? formRequest} requestAvailable={request !== null} form={form} context={context} owner={owner} closing={closing} questionPending={question.pending} note={note} initialFieldIndex={fallbackFieldIndex} /> };
	}
	if (series && !series.formHtml && (series.phase === "editing" || series.phase === "sending" || (series.phase === "sent" && !request))) {
		return { key: `ask:${series.toolCallId}`, node: <AskSeriesCard session={session} series={series} /> };
	}
	if (!request) return roots.length ? { key: "omp-form-fallback", node: <FormScreenAction session={session} standalone /> } : null;
	return { key: String(request.reqId), node: <><QuestionCard session={session} request={request} note={note} />{roots.length > 0 && <FormScreenAction session={session} />}</> };
}
