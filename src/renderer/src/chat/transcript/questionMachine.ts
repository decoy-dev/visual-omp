import type { CollabUiRequest } from "@oh-my-pi/pi-wire";
import { askFormCardForRequest, askFormFieldForRequest, isAskFormRequest, matchesAskFormCard, parseAskForm, type AskForm, type AskFormCard, type AskFormField } from "../../tool-render/tools/askForm";
import { ASK_OTHER, CUSTOM_ANSWER_PREFIX, type AskQuestion, type ReplayCursor, type RunningFormAsk } from "./askSeries";
import type { AskSeriesState } from "./askSeriesStore";

export interface QuestionCardKey {
	reqId: number;
	kind: CollabUiRequest["kind"];
	title: string;
}

export interface QuestionCardState {
	key: QuestionCardKey;
	text: string;
	selected: number;
	other: string;
	explaining: boolean;
	denying: boolean;
}

export type QuestionCardAction =
	| { type: "setText"; request: CollabUiRequest; text: string }
	| { type: "selectOption"; request: CollabUiRequest; selected: number }
	| { type: "setOther"; request: CollabUiRequest; other: string }
	| { type: "startExplaining"; request: CollabUiRequest }
	| { type: "setDenying"; request: CollabUiRequest; denying: boolean };

export function sameQuestionKey(key: QuestionCardKey, request: CollabUiRequest): boolean {
	return key.reqId === request.reqId && key.kind === request.kind && key.title === request.title;
}

export function initialQuestionState(request: CollabUiRequest): QuestionCardState {
	return {
		key: { reqId: request.reqId, kind: request.kind, title: request.title },
		text: request.kind === "editor" ? (request.prefill ?? "") : "",
		selected: request.kind === "select" ? (request.initialIndex ?? 0) : 0,
		other: "",
		explaining: false,
		denying: false,
	};
}

export function resolveQuestionState(state: QuestionCardState, request: CollabUiRequest): QuestionCardState {
	return sameQuestionKey(state.key, request) ? state : initialQuestionState(request);
}

export function reduceQuestionState(prev: QuestionCardState, action: QuestionCardAction): QuestionCardState {
	const base = resolveQuestionState(prev, action.request);
	switch (action.type) {
		case "setText":
			return { ...base, text: action.text };
		case "selectOption":
			return { ...base, selected: action.selected, other: "" };
		case "setOther":
			return { ...base, other: action.other };
		case "startExplaining":
			return { ...base, explaining: true };
		case "setDenying":
			if (!action.denying && !sameQuestionKey(prev.key, action.request)) return prev;
			return { ...base, denying: action.denying };
	}
}

export interface DisplayedFormQuestion {
	html: string;
	toolCallId: string;
	request: CollabUiRequest | null;
	step: number;
	fieldIndex: number;
	initialFieldIndex: number;
	submittedReqId: number | null;
	submittedValue: string | null;
	otherEditorReqId: number | null;
}

export interface FormCancelReplay {
	html: string;
	toolCallId: string;
	editorReqId: number;
	fieldIndex: number;
}

export interface FormSkipReplay {
	html: string;
	toolCallId: string;
	fieldIndex: number;
	questionIndex: number;
	cursor: ReplayCursor;
}

export interface FormQuestionInput {
	html: string;
	toolCallId: string;
	request: CollabUiRequest | null;
	initialFieldIndex: number;
	parsedForm: AskForm;
}

export interface FormQuestionDerived {
	state: DisplayedFormQuestion;
	shown: CollabUiRequest | null;
	matchedField: AskFormField | null;
	matchedCard: AskFormCard | null;
	itemIndexForSeries: number;
}

export type FormQuestionAction =
	| { type: "sync"; next: DisplayedFormQuestion }
	| { type: "submitted"; current: DisplayedFormQuestion; reqId: number; value: string | null };

export function sameQuestionShape(a: CollabUiRequest | null, b: CollabUiRequest): boolean {
	if (!a || a.kind !== b.kind || a.title !== b.title) return false;
	if (a.kind === "editor" && b.kind === "editor") return true;
	if (a.kind !== "select" || b.kind !== "select") return false;
	return a.selectionMarker === b.selectionMarker && a.options.length === b.options.length
		&& a.options.every((option, index) => {
			const next = b.options[index]!;
			return (typeof option === "string" ? option : option.label) === (typeof next === "string" ? next : next.label);
		});
}

export function matchesFormFieldRequest(form: AskForm, request: CollabUiRequest, field: AskFormField, fieldIndex: number): boolean {
	return askFormFieldForRequest(form, request, fieldIndex) === field
		|| (request.kind === "editor" && field.kind === "choice" && field.other === true && request.title.startsWith(CUSTOM_ANSWER_PREFIX));
}

export function isEnteringOtherEditor(form: AskForm, previous: CollabUiRequest | null, request: CollabUiRequest, fieldIndex: number, submittedValue: string | null): boolean {
	const field = form.fields[fieldIndex];
	return field?.kind === "choice" && field.other === true
		&& previous?.kind === "select" && request.kind === "editor" && submittedValue === ASK_OTHER;
}

export function nextAskFormFieldIndex(
	form: AskForm,
	previous: CollabUiRequest | null,
	request: CollabUiRequest,
	fieldIndex: number,
	submittedReqId: number | null,
	submittedValue: string | null,
	otherEditorReqId: number | null,
): number {
	if (!previous) return fieldIndex;
	const currentField = form.fields[fieldIndex];
	if (currentField) {
		const validationReask = request.kind === "editor"
			&& form.fields.some(field => field.kind === "text" && request.title.startsWith(`${field.question} (`));
		if (validationReask) {
			const currentValidation = currentField.kind === "text" && submittedReqId === previous.reqId
				&& request.title.startsWith(`${currentField.question} (`);
			if (currentValidation) return fieldIndex;
			let reaskedIndex = -1;
			for (let index = fieldIndex - 1; index >= 0; index--) {
				const field = form.fields[index]!;
				if (field.kind === "text" && request.title.startsWith(`${field.question} (`)) {
					reaskedIndex = index;
					break;
				}
			}
			if (reaskedIndex >= 0) return reaskedIndex;
		}
		const previousMatches = matchesFormFieldRequest(form, previous, currentField, fieldIndex);
		const requestMatches = matchesFormFieldRequest(form, request, currentField, fieldIndex);
		const enteringOtherEditor = isEnteringOtherEditor(form, previous, request, fieldIndex, submittedValue);
		const returnedToCheckboxField = previous.reqId === otherEditorReqId && currentField.kind === "choice" && currentField.multi && requestMatches;
		const completedCurrent = previousMatches && submittedReqId === previous.reqId && !enteringOtherEditor && !returnedToCheckboxField;
		if (enteringOtherEditor || (requestMatches && !completedCurrent)) return fieldIndex;
		const next = askFormFieldForRequest(form, request, fieldIndex + Number(completedCurrent));
		if (next) return form.fields.indexOf(next);
		const nextCard = askFormCardForRequest(form, request, 0);
		return nextCard ? form.fields.length + form.cards.indexOf(nextCard) : fieldIndex;
	}
	const cardIndex = fieldIndex - form.fields.length;
	const currentCard = cardIndex >= 0 ? form.cards[cardIndex] : undefined;
	if (!currentCard) return fieldIndex;
	const previousMatches = matchesAskFormCard(currentCard, previous);
	const requestMatches = matchesAskFormCard(currentCard, request);
	const completedCurrent = previousMatches && submittedReqId === previous.reqId;
	if (requestMatches && !completedCurrent) return fieldIndex;
	const nextCard = askFormCardForRequest(form, request, cardIndex + Number(completedCurrent));
	return nextCard ? form.fields.length + form.cards.indexOf(nextCard) : fieldIndex;
}

export function initialFormFieldIndex(html: string, series: AskSeriesState | null, request: CollabUiRequest | null): number {
	if (!series || series.formHtml !== html || series.questions.length === 0) return 0;
	const form = parseAskForm(html);
	const fieldIndexOf = (question: AskQuestion | undefined): number => {
		if (!question) return -1;
		const index = Number(question.id.slice(question.id.lastIndexOf(":") + 1));
		if (question.formField) {
			return Number.isInteger(index) && form.fields[index]?.name === question.formField.name ? index : -1;
		}
		if (question.formCard) {
			return Number.isInteger(index) && form.cards[index]?.name === question.formCard.name ? form.fields.length + index : -1;
		}
		return -1;
	};
	const editing = series.phase === "editing" || (series.phase === "fallback" && !series.fallbackWhileSending);
	const cursor = Math.min(series.cursor.question, series.questions.length - 1);
	const currentQuestion = editing ? series.questions[0] : series.questions[cursor] ?? series.questions.at(-1);
	const currentIndex = fieldIndexOf(currentQuestion);
	const replayQuestion = series.questions[Math.min(series.cursor.question, series.questions.length) - 1];
	if ((series.phase === "sent" || (series.phase === "fallback" && series.fallbackWhileSending))
		&& request?.kind === "editor" && replayQuestion?.formField?.kind === "text"
		&& request.title.startsWith(`${replayQuestion.question} (`)) {
		const replayFieldIndex = fieldIndexOf(replayQuestion);
		if (replayFieldIndex >= 0) return replayFieldIndex;
	}
	return currentIndex >= 0 ? currentIndex : 0;
}

export function initialDisplayedFormQuestion(input: Pick<FormQuestionInput, "html" | "toolCallId" | "request" | "initialFieldIndex">): DisplayedFormQuestion {
	return {
		html: input.html,
		toolCallId: input.toolCallId,
		request: input.request,
		step: 0,
		fieldIndex: input.initialFieldIndex,
		initialFieldIndex: input.initialFieldIndex,
		submittedReqId: null,
		submittedValue: null,
		otherEditorReqId: null,
	};
}

export function advanceDisplayedFormQuestion(prev: DisplayedFormQuestion, input: FormQuestionInput): FormQuestionDerived {
	const { html, toolCallId, request, initialFieldIndex, parsedForm } = input;
	let next = prev;
	if (prev.html !== html || prev.toolCallId !== toolCallId || prev.initialFieldIndex !== initialFieldIndex) {
		const newForm = prev.html !== html || prev.toolCallId !== toolCallId;
		next = {
			html,
			toolCallId,
			request,
			step: newForm ? 0 : prev.step + 1,
			fieldIndex: initialFieldIndex,
			initialFieldIndex,
			submittedReqId: null,
			submittedValue: null,
			otherEditorReqId: null,
		};
	} else if (request && request.reqId !== prev.request?.reqId) {
		const previousRequest = prev.request;
		const advances = previousRequest !== null && (
			prev.submittedReqId === previousRequest.reqId || !sameQuestionShape(previousRequest, request)
		);
		const enteringOtherEditor = isEnteringOtherEditor(parsedForm, previousRequest, request, prev.fieldIndex, prev.submittedValue);
		const fieldIndex = previousRequest === null
			? initialFieldIndex
			: nextAskFormFieldIndex(parsedForm, previousRequest, request, prev.fieldIndex, prev.submittedReqId, prev.submittedValue, prev.otherEditorReqId);
		next = {
			html,
			toolCallId,
			request,
			step: prev.step + Number(advances),
			fieldIndex,
			initialFieldIndex: prev.initialFieldIndex,
			submittedReqId: null,
			submittedValue: null,
			otherEditorReqId: enteringOtherEditor ? request.reqId : null,
		};
	} else if (request && request !== prev.request) {
		next = { ...prev, request };
	}

	const shown = request ?? (next.html === html ? next.request : null);
	const currentField = parsedForm.fields[next.fieldIndex];
	const validationReask = shown?.kind === "editor" && currentField?.kind === "text" && shown.title.startsWith(`${currentField.question} (`);
	const matchedField = shown
		? (validationReask
			? currentField
			: askFormFieldForRequest(parsedForm, shown, next.fieldIndex)
				?? (currentField && shown.kind === "editor" && currentField.kind === "choice" && currentField.other === true && shown.title.startsWith(CUSTOM_ANSWER_PREFIX) ? currentField : null))
		: null;
	const cardStart = Math.max(0, next.fieldIndex - parsedForm.fields.length);
	const matchedCard = !matchedField && shown ? askFormCardForRequest(parsedForm, shown, cardStart) : null;
	const itemIndexForSeries = matchedField
		? parsedForm.fields.indexOf(matchedField)
		: matchedCard
			? parsedForm.fields.length + parsedForm.cards.indexOf(matchedCard)
			: -1;
	if (shown && itemIndexForSeries >= 0 && itemIndexForSeries !== next.fieldIndex) {
		next = { ...next, fieldIndex: itemIndexForSeries };
	}
	return { state: next, shown, matchedField, matchedCard, itemIndexForSeries };
}

export function reduceDisplayedFormQuestion(prev: DisplayedFormQuestion, action: FormQuestionAction): DisplayedFormQuestion {
	if (action.type === "sync") {
		if (
			prev.request?.reqId !== undefined &&
			prev.request.reqId === action.next.request?.reqId &&
			prev.submittedReqId === action.next.request?.reqId &&
			action.next.submittedReqId === null
		) {
			return { ...action.next, submittedReqId: prev.submittedReqId, submittedValue: prev.submittedValue };
		}
		return action.next;
	}
	const base = prev.request?.reqId === action.reqId ? prev : action.current;
	return base.request?.reqId === action.reqId
		? { ...base, submittedReqId: action.reqId, submittedValue: action.value }
		: prev;
}

export interface PendingQuestionMemory {
	lastFormSeries: AskSeriesState | null;
	lastForm: RunningFormAsk | null;
	lastFormRequest: { toolCallId: string; html: string; request: CollabUiRequest | null } | null;
}

export function initialPendingQuestionMemory(
	series: AskSeriesState | null,
	active: RunningFormAsk | null,
	request: CollabUiRequest | null,
): PendingQuestionMemory {
	return {
		lastFormSeries: series?.formHtml ? series : null,
		lastForm: active ?? null,
		lastFormRequest: active
			? { toolCallId: active.toolCallId, html: active.html, request: request && isAskFormRequest(active.html, request) ? request : null }
			: null,
	};
}

export function resolvePendingQuestionMemory(
	prev: PendingQuestionMemory,
	series: AskSeriesState | null,
	active: RunningFormAsk | null,
	request: CollabUiRequest | null,
): PendingQuestionMemory {
	const nextLastFormSeries = series?.formHtml && prev.lastFormSeries !== series ? series : prev.lastFormSeries;
	const nextLastForm = active && (prev.lastForm?.toolCallId !== active.toolCallId || prev.lastForm.html !== active.html)
		? active
		: prev.lastForm;
	let nextLastFormRequest = prev.lastFormRequest;
	if (active && (prev.lastFormRequest?.toolCallId !== active.toolCallId || prev.lastFormRequest.html !== active.html)) {
		nextLastFormRequest = {
			toolCallId: active.toolCallId,
			html: active.html,
			request: request && isAskFormRequest(active.html, request) ? request : null,
		};
	} else if (active && request && isAskFormRequest(active.html, request) && prev.lastFormRequest?.request?.reqId !== request.reqId) {
		nextLastFormRequest = { toolCallId: active.toolCallId, html: active.html, request };
	}
	if (
		nextLastFormSeries === prev.lastFormSeries
		&& nextLastForm === prev.lastForm
		&& nextLastFormRequest === prev.lastFormRequest
	) {
		return prev;
	}
	return { lastFormSeries: nextLastFormSeries, lastForm: nextLastForm, lastFormRequest: nextLastFormRequest };
}
