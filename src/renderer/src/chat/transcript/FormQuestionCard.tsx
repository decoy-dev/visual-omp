import type { CollabUiRequest } from "@oh-my-pi/pi-wire";
import { type SyntheticEvent, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionController } from "../../state/session";
import { askFormFieldForRequest, parseAskForm } from "../../tool-render/tools/askForm";
import { AskSeriesCard } from "./AskSeriesCard";
import { formSkipReason, parseAskFormQuestions, replayStep, REPLAY_START, skippedFormAnswer, type RunningFormAsk } from "./askSeries";
import type { AskSeriesState } from "./askSeriesStore";
import { FormScreenAction, type FormOwnerRef, type NativeForms, useFormPresentation } from "./formNativeClaim";
import { QuestionCard } from "./QuestionCardView";
import {
	advanceDisplayedFormQuestion,
	type FormCancelReplay,
	type FormSkipReplay,
	initialDisplayedFormQuestion,
	reduceDisplayedFormQuestion,
} from "./questionMachine";

export function FormQuestionCard({ session, request, form, context, owner, closing, questionPending, note, requestAvailable, initialFieldIndex }: {
	session: SessionController;
	request: CollabUiRequest | null;
	form: RunningFormAsk;
	context: NativeForms | null;
	owner: FormOwnerRef;
	closing: boolean;
	questionPending: boolean;
	note?: string;
	requestAvailable: boolean;
	initialFieldIndex: number;
}) {
	const { t } = useTranslation("chat");
	const parsedForm = useMemo(() => parseAskForm(form.html), [form.html]);
	const formQuestions = useMemo(() => parseAskFormQuestions(form.html) ?? [], [form.html]);
	const formAnswers = useMemo(() => formQuestions.map(skippedFormAnswer), [formQuestions]);
	const [skipReplay, setSkipReplay] = useState<FormSkipReplay | null>(null);
	const [cancelReplay, setCancelReplay] = useState<FormCancelReplay | null>(null);
	const skipAnsweredReqIds = useRef(new Set<number>());
	const [displayedState, dispatchDisplayed] = useReducer(
		reduceDisplayedFormQuestion,
		{ html: form.html, toolCallId: form.toolCallId, request, initialFieldIndex },
		initialDisplayedFormQuestion,
	);
	const derived = advanceDisplayedFormQuestion(displayedState, {
		html: form.html,
		toolCallId: form.toolCallId,
		request,
		initialFieldIndex,
		parsedForm,
	});
	const displayed = derived.state;
	const latestDisplayedRef = useRef(displayed);
	latestDisplayedRef.current = displayed;
	useLayoutEffect(() => {
		if (displayed !== displayedState) dispatchDisplayed({ type: "sync", next: displayed });
	}, [displayed, displayedState]);

	const { shown, matchedField, matchedCard, itemIndexForSeries } = derived;
	const formQuestionIndex = matchedField
		? formQuestions.findIndex(question => question.id === `${matchedField.name}:${itemIndexForSeries}`)
		: matchedCard
			? formQuestions.findIndex(question => question.id === `card:${matchedCard.name}:${itemIndexForSeries - parsedForm.fields.length}`)
			: -1;
	const formQuestion = formQuestionIndex >= 0 ? formQuestions[formQuestionIndex] : undefined;
	const skipReason = formQuestion ? formSkipReason(formQuestion) : "single";
	const skipReasonText = skipReason ? t(`question.series.skipUnavailable.${skipReason}`) : undefined;
	const claimed = useFormPresentation(context, shown?.reqId, form, owner);
	const waiting = closing || !request || !requestAvailable;
	const markStepSubmitted = useCallback((reqId: number, value?: string) => {
		dispatchDisplayed({ type: "submitted", current: latestDisplayedRef.current, reqId, value: value ?? null });
	}, []);
	const skipFormQuestion = useCallback(() => {
		if (!shown || !formQuestion || skipReason !== null || !requestAvailable || skipAnsweredReqIds.current.has(shown.reqId) || session.getSnapshot().guest?.uiRequest?.reqId !== shown.reqId) return;
		const cursor = { ...REPLAY_START, question: formQuestionIndex };
		if (formQuestion.formField?.kind === "text") {
			const value = formAnswers[formQuestionIndex]?.text ?? "";
			skipAnsweredReqIds.current.add(shown.reqId);
			markStepSubmitted(shown.reqId, value);
			session.answer(shown.reqId, value);
			return;
		}
		const replay: FormSkipReplay = { html: form.html, toolCallId: form.toolCallId, fieldIndex: displayed.fieldIndex, questionIndex: formQuestionIndex, cursor };
		if (shown.kind === "editor") {
			skipAnsweredReqIds.current.add(shown.reqId);
			setSkipReplay(replay);
			session.answer(shown.reqId, undefined);
			return;
		}
		const step = replayStep(formQuestions, formAnswers, cursor, shown);
		if (step.kind === "mismatch") return;
		skipAnsweredReqIds.current.add(shown.reqId);
		if (step.cursor.question !== formQuestionIndex || step.done) {
			markStepSubmitted(shown.reqId, step.value);
			setSkipReplay(null);
		} else setSkipReplay({ ...replay, cursor: step.cursor });
		session.answer(shown.reqId, step.value);
	}, [shown, formQuestion, skipReason, requestAvailable, session, formQuestionIndex, formAnswers, markStepSubmitted, form, displayed.fieldIndex, formQuestions]);
	useEffect(() => {
		if (!skipReplay || !requestAvailable) return;
		if (skipReplay.html !== form.html || skipReplay.toolCallId !== form.toolCallId || skipReplay.fieldIndex !== displayed.fieldIndex) {
			setSkipReplay(null);
			return;
		}
		if (!request || skipAnsweredReqIds.current.has(request.reqId) || session.getSnapshot().guest?.uiRequest?.reqId !== request.reqId) return;
		const step = replayStep(formQuestions, formAnswers, skipReplay.cursor, request);
		if (step.kind === "mismatch") {
			setSkipReplay(null);
			return;
		}
		skipAnsweredReqIds.current.add(request.reqId);
		if (step.cursor.question !== skipReplay.questionIndex || step.done) {
			markStepSubmitted(request.reqId, step.value);
			setSkipReplay(null);
		} else setSkipReplay({ ...skipReplay, cursor: step.cursor });
		session.answer(request.reqId, step.value);
	}, [skipReplay, requestAvailable, form.html, form.toolCallId, displayed.fieldIndex, request, session, formQuestions, formAnswers, markStepSubmitted]);
	useEffect(() => {
		if (!cancelReplay) return;
		if (cancelReplay.html !== form.html || cancelReplay.toolCallId !== form.toolCallId || cancelReplay.fieldIndex !== displayed.fieldIndex) {
			setCancelReplay(null);
			return;
		}
		if (!requestAvailable || !request || request.reqId === cancelReplay.editorReqId) return;
		if (request.kind !== "select") {
			setCancelReplay(null);
			return;
		}
		const field = askFormFieldForRequest(parsedForm, request, cancelReplay.fieldIndex);
		if (!field || parsedForm.fields.indexOf(field) !== cancelReplay.fieldIndex) {
			setCancelReplay(null);
			return;
		}
		if (skipAnsweredReqIds.current.has(request.reqId) || session.getSnapshot().guest?.uiRequest?.reqId !== request.reqId) return;
		skipAnsweredReqIds.current.add(request.reqId);
		setCancelReplay(null);
		session.answer(request.reqId, undefined);
	}, [cancelReplay, form.html, form.toolCallId, displayed.fieldIndex, requestAvailable, request, parsedForm, session]);
	const cancelForm = useCallback(() => {
		if (!shown || !requestAvailable || closing || session.getSnapshot().guest?.uiRequest?.reqId !== shown.reqId) return;
		if (shown.kind === "editor" && matchedField?.kind === "choice" && matchedField.other === true) {
			setCancelReplay({ html: form.html, toolCallId: form.toolCallId, editorReqId: shown.reqId, fieldIndex: parsedForm.fields.indexOf(matchedField) });
		}
		session.answer(shown.reqId, undefined);
	}, [shown, requestAvailable, closing, session, matchedField, form.html, form.toolCallId, parsedForm]);
	const fieldsetRef = useRef<HTMLFieldSetElement>(null);
	const formRef = useRef<HTMLDivElement>(null);
	const measured = useRef({ html: form.html, toolCallId: form.toolCallId, step: displayed.step, card: 0, form: 0 });
	const [minimumHeight, setMinimumHeight] = useState({ card: 0, form: 0 });
	const held = measured.current.html === form.html && measured.current.toolCallId === form.toolCallId
		&& measured.current.step === displayed.step;
	useLayoutEffect(() => {
		const fieldset = fieldsetRef.current;
		if (!fieldset) return;
		const measure = () => {
			const cardHeight = fieldset.getBoundingClientRect().height;
			const formHeight = formRef.current?.getBoundingClientRect().height ?? cardHeight;
			const previous = measured.current;
			const sameStep = previous.html === form.html && previous.toolCallId === form.toolCallId && previous.step === displayed.step;
			const next = {
				html: form.html,
				toolCallId: form.toolCallId,
				step: displayed.step,
				card: sameStep ? Math.max(previous.card, cardHeight) : cardHeight,
				form: sameStep ? Math.max(previous.form, formHeight) : formHeight,
			};
			measured.current = next;
			setMinimumHeight({ card: next.card, form: next.form });
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(fieldset);
		if (formRef.current) observer.observe(formRef.current);
		return () => observer.disconnect();
	}, [form.html, form.toolCallId, displayed.step, shown, waiting]);
	const guard = (event: SyntheticEvent) => {
		if (!waiting && session.getSnapshot().guest?.uiRequest?.reqId === request?.reqId) return;
		event.preventDefault(); event.stopPropagation();
	};
	if (!shown && context?.roots.length && !claimed) return <FormScreenAction session={session} standalone />;
	return <div ref={formRef} data-form-question aria-busy={waiting} style={{ minHeight: held ? minimumHeight.form : 0 }}>
		<fieldset ref={fieldsetRef} disabled={closing} aria-disabled={waiting || undefined} className="m-0 min-w-0 border-0 p-0"
			onClickCapture={guard} onDoubleClickCapture={guard}
			onKeyDownCapture={event => {
				if (["Enter", " ", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) guard(event);
			}}>
			{shown && <QuestionCard key={form.toolCallId} session={session} request={shown} note={note} presentation={false} disabled={waiting} steadyControls={questionPending}
				formRequest formSkipReason={skipReasonText} onFormSkip={skipFormQuestion} onFormCancel={cancelForm}
				formContext={matchedField?.context ?? matchedCard?.context} formOptions={matchedField?.options} formHasOther={matchedField?.other}
				minimumHeight={held ? minimumHeight.card : 0}
				onStepSubmitted={markStepSubmitted}
				formStatus={t(questionPending ? "question.messageCloses" : "question.formClosing")} />}
		</fieldset>
		{!claimed && !!context?.roots.length && <FormScreenAction session={session} />}
	</div>;
}

export function FormSeriesPresenter({ session, series, request, form, context, owner, closing }: {
	session: SessionController;
	series: AskSeriesState;
	request: CollabUiRequest | null;
	form: RunningFormAsk;
	context: NativeForms | null;
	owner: FormOwnerRef;
	closing: boolean;
}) {
	const claimed = useFormPresentation(context, request?.reqId, form, owner);
	return <div data-form-question aria-busy={closing || series.phase !== "editing" || undefined}>
		<AskSeriesCard session={session} series={series} closing={closing} />
		{!claimed && !!context?.roots.length && <FormScreenAction session={session} />}
	</div>;
}
