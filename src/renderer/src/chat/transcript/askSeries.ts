/**
 * A multi-question `ask` answered as one series (DESIGN §4.8). omp hands a collab guest one
 * question at a time and cannot go back, so the app walks the whole series from the tool call's
 * arguments, keeps each answer locally, and only then replays the answers against omp's
 * sequential guest requests (coding-agent `#runGuestAskQuestion` in extension-ui-controller.ts):
 *
 * - single choice: a radio select of the question's options + Other + Chat; the reply is one label
 * - multiple choice: a checkbox select of the options + Other (+ Next once anything is checked) + Chat,
 *   one toggle per request; Next ends the question
 * - Other: an editor titled "Custom answer: " + question; its text ends the question
 *
 * Option labels on the wire can carry a disambiguating suffix, so answers map to options by index.
 * Pure functions only: the driver in `askSeriesStore.ts` feeds them requests.
 */
import type { CollabUiRequest, SessionEntry, ToolCallContent, WireMessage } from "@oh-my-pi/pi-wire";
import { isRecord } from "../../tool-render/util";
import { ASK_CARD_SKIP, cardDisplaySides, isAskFormRequest, parseAskForm, type AskFormCard, type AskFormField } from "../../tool-render/tools/askForm";

// Sentinel labels and the custom-answer title prefix appended by omp's guest ask (extension-ui-controller.ts).
export const ASK_OTHER = "Other (type your own)";
export const ASK_CHAT = "Chat about this";
export const ASK_NEXT = "Next →";
export const ASK_SKIP = ASK_CARD_SKIP;
export const CUSTOM_ANSWER_PREFIX = "Custom answer: ";

export interface AskOption {
	label: string;
	description?: string;
	/** Original enabled form label, including any text shown as a description. */
	requestLabel?: string;
}

export interface AskQuestion {
	id: string;
	question: string;
	options: AskOption[];
	multi: boolean;
	recommended?: number;
	formField?: AskFormField;
	formCard?: AskFormCard;
}

/** One question's answer: option indices, the "Other" text, and a form text value when applicable. */
export interface AskAnswer {
	selected: readonly number[];
	custom: string;
	text?: string;
}

/** Where the replay is: the question being answered and whether omp's next request is its select or its custom-answer editor. */
export interface ReplayCursor {
	question: number;
	awaiting: "select" | "editor";
	/** Requests answered for this question so far; bounds a multi-select that never reflects its toggles. */
	steps: number;
}

export type ReplayStep =
	| { kind: "answer"; value: string; cursor: ReplayCursor; done: boolean }
	| { kind: "mismatch"; reason: string };

export const REPLAY_START: ReplayCursor = { question: 0, awaiting: "select", steps: 0 };

/** omp's `sanitizeCarriageReturns`: the guest request title is the question run through it. */
export function sanitizeText(text: string): string {
	if (!text.includes("\r")) return text;
	return text.replaceAll("\r\n", "\n").replace(/\r+/g, " ");
}

/** The ask tool's questions, coerced the way omp's `normalizeDialogQuestions` does; null when the arguments hold none. */
export function parseAskQuestions(args: unknown): AskQuestion[] | null {
	if (!isRecord(args) || !Array.isArray(args.questions)) return null;
	const questions: AskQuestion[] = [];
	for (const entry of args.questions) {
		if (!isRecord(entry)) continue;
		const options: AskOption[] = [];
		if (Array.isArray(entry.options)) {
			for (const option of entry.options) {
				if (!isRecord(option)) continue;
				const description = typeof option.description === "string" ? sanitizeText(option.description.trim()) : "";
				options.push({ label: typeof option.label === "string" ? option.label : "", ...(description ? { description } : {}) });
			}
		}
		questions.push({
			id: typeof entry.id === "string" ? entry.id : "?",
			question: typeof entry.question === "string" ? entry.question : "",
			options,
			multi: entry.multi === true,
			...(typeof entry.recommended === "number" && Number.isInteger(entry.recommended) ? { recommended: entry.recommended } : {}),
		});
	}
	return questions.length > 0 ? questions : null;
}

/** The HTML form fields (or `<booldeck>` cards) that omp will ask through collab, in document order. */
export function parseAskFormQuestions(html: string): AskQuestion[] | null {
	const form = parseAskForm(html);
	const fields = form.fields;
	const questions: AskQuestion[] = [];
	for (const [index, field] of fields.entries()) {
		const enabled = field.kind === "choice" ? field.options.filter(option => !option.disabled) : [];
		if (field.kind === "choice" && enabled.length === 0 && !field.other) continue;
		const question: AskQuestion = {
			id: `${field.name}:${index}`,
			question: field.question,
			options: enabled.map(option => ({
				label: option.label,
				...(option.description ? { description: option.description } : {}),
				requestLabel: option.requestLabel ?? option.label,
			})),
			multi: field.multi,
			formField: field,
		};
		const wireLabels = displayLabels(question);
		question.options = question.options.map((option, optionIndex) => {
			const wireLabel = sanitizeText(option.requestLabel ?? option.label);
			const suffix = wireLabels[optionIndex]?.slice(wireLabel.length) ?? "";
			return { ...option, label: `${option.label}${suffix}`, requestLabel: wireLabel };
		});
		questions.push(question);
	}
	for (const [index, card] of form.cards.entries()) {
		if (!card.name) continue;
		const [yesLabel, noLabel] = cardDisplaySides(card);
		questions.push({
			id: `card:${card.name}:${index}`,
			question: card.question,
			options: [
				{ label: yesLabel, requestLabel: yesLabel },
				{ label: noLabel, requestLabel: noLabel },
				{ label: ASK_SKIP, requestLabel: ASK_SKIP },
			],
			multi: false,
			formCard: card,
		});
	}
	return questions.length > 0 ? questions : null;
}

export function initialIndex(question: AskQuestion): number {
	return Math.max(0, Math.min(question.recommended ?? 0, question.options.length - 1));
}

/** The answer a question starts with: omp's recommendation or the HTML field's preselected value. */
export function defaultAnswer(question: AskQuestion): AskAnswer {
	if (question.formCard) return { selected: [], custom: "", text: "" };
	const field = question.formField;
	if (field?.kind === "text") return { selected: [], custom: "", text: field.value ?? "" };
	if (field?.kind === "choice") {
		const enabled = field.options.filter(option => !option.disabled);
		const selected = enabled.flatMap((option, index) => option.selected ? [index] : []);
		if (field.multi) return { selected, custom: "", text: "" };
		if (field.control === "select" && selected.length === 0 && enabled.length > 0) selected.push(0);
		return { selected: selected.length > 0 ? [selected.at(-1)!] : [], custom: "", text: "" };
	}
	return { selected: !question.multi && question.options.length > 0 ? [initialIndex(question)] : [], custom: "" };
}

/** Answer saved when clicking Skip on a form field or booldeck card. */
export function skippedFormAnswer(question: AskQuestion): AskAnswer {
	if (question.formCard) return { selected: [2], custom: "", text: "" };
	return defaultAnswer(question);
}

/** Whether the answer is ready to replay through omp's form request sequence. */
export function isComplete(question: AskQuestion, answer: AskAnswer | undefined): boolean {
	if (!answer) return false;
	if (question.formCard) return answer.selected.length === 1;
	const field = question.formField;
	if (field?.kind === "text") return !field.required || !!answer.text?.trim();
	if (field?.kind === "choice") {
		if (answer.custom.trim() && field.other) return true;
		return field.multi ? !field.required || answer.selected.length > 0 : answer.selected.length === 1;
	}
	if (answer.custom.trim()) return true;
	return question.multi ? answer.selected.length > 0 : answer.selected.length === 1;
}

export type FormSkipReason = "single" | "checkbox" | "text";

/** Why a form field cannot be left at its default, or null when Skip can use that default. */
export function formSkipReason(question: AskQuestion): FormSkipReason | null {
	if (question.formCard) return null;
	const field = question.formField;
	if (!field) return null;
	const answer = defaultAnswer(question);
	if (field.kind === "text") return field.required && !answer.text?.trim() ? "text" : null;
	if (!field.multi) {
		if (answer.selected.length > 0) return null;
		return question.options.length === 0 && field.other ? "text" : "single";
	}
	return field.required && answer.selected.length === 0 ? "checkbox" : null;
}

function optionLabel(request: CollabUiRequest & { kind: "select" }, index: number): string | undefined {
	const option = request.options[index];
	if (option === undefined) return undefined;
	return typeof option === "string" ? option : option.label;
}

/**
 * omp's display labels for the question's options (`disambiguateDisplayLabels`): each label with
 * carriage returns cleaned, and a " (2)", " (3)"… suffix on one that repeats an earlier label or a sentinel.
 */
export function displayLabels(question: AskQuestion): string[] {
	const reserved = question.formField ? [ASK_OTHER, ASK_NEXT] : [ASK_OTHER, ASK_CHAT, ASK_NEXT];
	const taken = new Set<string>(reserved);
	return question.options.map(option => {
		const base = sanitizeText(option.requestLabel ?? option.label);
		let candidate = base;
		for (let suffix = 2; taken.has(candidate); suffix++) candidate = `${base} (${suffix})`;
		taken.add(candidate);
		return candidate;
	});
}

function formSelectMismatch(question: AskQuestion, request: CollabUiRequest): string | null {
	const field = question.formField;
	if (!field || field.kind !== "choice") return "expected a form choice field";
	if (request.kind !== "select") return `expected a select, got ${request.kind}`;
	if (request.title !== sanitizeText(question.question)) return "the title is a different question";
	if ((request.selectionMarker ?? "radio") !== (field.multi ? "checkbox" : "radio")) return "the selection marker differs";
	const labels = displayLabels(question);
	const rows = [...labels, ...(field.other ? [ASK_OTHER] : [])];
	const checked = request.checkedIndices ?? [];
	if (checked.some(index => !Number.isInteger(index) || index < 0 || index >= rows.length)) return "a checked index is out of range";
	if (new Set(checked).size !== checked.length) return "a checked index is repeated";
	if (request.markableCount !== undefined && request.markableCount !== rows.length) return "the option count differs";
	const other = field.other ? [ASK_OTHER] : [];
	const tail = field.multi ? [...other, ...(!field.required || checked.length > 0 ? [ASK_NEXT] : [])] : other;
	const optionalTail = field.multi && field.required && checked.length === 0 ? [...other, ASK_NEXT] : undefined;
	const mismatch = matchRequestOptions(request, labels, tail, optionalTail);
	if (mismatch) return mismatch;
	if (field.multi) return null;
	if (checked.length > 0) return "a single-choice request has checked options";
	const initial = defaultAnswer(question).selected[0] ?? 0;
	if ((request.initialIndex ?? 0) !== initial) return "the initial choice differs";
	return null;
}

function matchRequestOptions(
	request: Extract<CollabUiRequest, { kind: "select" }>,
	labels: readonly string[],
	requiredTail: readonly string[],
	optionalTail?: readonly string[],
): string | null {
	const candidates = optionalTail ? [[...labels, ...requiredTail], [...labels, ...optionalTail]] : [[...labels, ...requiredTail]];
	const expected = candidates.find(candidate => candidate.length === request.options.length);
	if (!expected) return "the option count differs";
	for (let index = 0; index < expected.length; index++) {
		if (optionLabel(request, index) !== expected[index]) return index < labels.length ? "the options differ" : "the trailing options differ";
	}
	return null;
}

function formEditorMismatch(question: AskQuestion, request: CollabUiRequest): string | null {
	if (request.kind !== "editor") return `expected an editor, got ${request.kind}`;
	const field = question.formField;
	if (!field || (field.kind === "choice" && !field.other)) return "the field does not accept text";
	return request.title === sanitizeText(question.question) ? null : "the editor title is a different question";
}



/**
 * Why a select request is not this question, or null when its labels and sentinels match.
 */
export function selectMismatch(question: AskQuestion, request: CollabUiRequest): string | null {
	if (question.formField) return formSelectMismatch(question, request);
	if (question.formCard) {
		if (request.kind !== "select") return `expected a select, got ${request.kind}`;
		if (request.title !== sanitizeText(question.question)) return "the title is a different question";
		if ((request.selectionMarker ?? "radio") !== "radio") return "the selection marker differs";
		if (request.checkedIndices?.length) return "a card request has checked options";
		return matchRequestOptions(request, question.options.map(option => sanitizeText(option.requestLabel ?? option.label)), []);
	}
	if (request.kind !== "select") return `expected a select, got ${request.kind}`;
	if (request.title !== sanitizeText(question.question)) return "the title is a different question";
	const count = question.options.length;
	if ((request.selectionMarker ?? "radio") !== (question.multi ? "checkbox" : "radio")) return "the selection marker differs";
	if (request.markableCount !== undefined && request.markableCount !== count) return "the option count differs";
	const checked = request.checkedIndices ?? [];
	if (checked.some(index => !Number.isInteger(index) || index < 0 || index >= count)) return "a checked index is out of range";
	const tail = question.multi ? [ASK_OTHER, ...(checked.length > 0 ? [ASK_NEXT] : []), ASK_CHAT] : [ASK_OTHER, ASK_CHAT];
	const optionalTail = question.multi && checked.length === 0 ? [ASK_OTHER, ASK_NEXT, ASK_CHAT] : undefined;
	return matchRequestOptions(request, displayLabels(question), tail, optionalTail);
}
/** omp's first request of a series: question 1 with the form's own defaults. */
export function isSeriesStart(questions: readonly AskQuestion[], request: CollabUiRequest): boolean {
	const first = questions[0];
	if (!first) return false;
	if (first.formCard) {
		return request.kind === "select" && selectMismatch(first, request) === null && (request.initialIndex ?? 0) === 0;
	}
	if (first.formField) {
		const field = first.formField;
		if (field.kind === "text") return formEditorMismatch(first, request) === null && request.kind === "editor" && (request.prefill ?? "") === (field.value ?? "");
		if (request.kind !== "select" || formSelectMismatch(first, request) !== null) return false;
		const defaults = defaultAnswer(first).selected;
		const checked = request.checkedIndices ?? [];
		if (field.multi) return defaults.length === checked.length && defaults.every(index => checked.includes(index));
		return (request.initialIndex ?? 0) === (defaults[0] ?? 0);
	}
	return questions.length > 1 && selectMismatch(first, request) === null && request.kind === "select" && !request.checkedIndices?.length;
}

/** Text without whitespace, which `boundPromptTitle` collapses and wraps at the terminal width. */
function compact(text: string): string {
	return text.replace(/\s+/g, "");
}

/**
 * Why `request` is not omp's custom-answer editor for question `index`, or null when it is. omp titles it
 * `boundPromptTitle("Custom answer: ", question)`: flattened, wrapped to the terminal width and, past three
 * rows, cut with "…". A cut title must still be a prefix of this question's title and of no other's.
 */
export function editorMismatch(questions: readonly AskQuestion[], index: number, request: CollabUiRequest): string | null {
	if (request.kind !== "editor") return "expected the custom answer editor";
	const titleFor = (question: AskQuestion) => compact(CUSTOM_ANSWER_PREFIX + sanitizeText(question.question));
	const question = questions[index];
	if (!question) return "expected no custom answer editor";
	const title = compact(request.title);
	const expected = titleFor(question);
	if (title === expected) return null;
	const kept = title.endsWith("…") ? title.slice(0, -1) : null;
	if (kept === null || kept.length <= compact(CUSTOM_ANSWER_PREFIX).length || !expected.startsWith(kept)) {
		return "the custom answer editor is for a different question";
	}
	if (questions.some((other, at) => at !== index && titleFor(other).startsWith(kept))) return "the custom answer editor's cut title fits more than one question";
	return null;
}

function advance(cursor: ReplayCursor, total: number, value: string): ReplayStep {
	const question = cursor.question + 1;
	return { kind: "answer", value, cursor: { question, awaiting: "select", steps: 0 }, done: question >= total };
}

/** Replays one HTML form field, including its checkbox and Other round trips. */
function replayFormStep(questions: readonly AskQuestion[], question: AskQuestion, answer: AskAnswer, cursor: ReplayCursor, request: CollabUiRequest): ReplayStep {
	const field = question.formField!;
	if (cursor.awaiting === "editor") {
		const mismatch = formEditorMismatch(question, request);
		if (mismatch) return { kind: "mismatch", reason: mismatch };
		if (field.kind === "text") return advance(cursor, questions.length, answer.text ?? "");
		if (!answer.custom.trim()) return { kind: "mismatch", reason: "the form Other answer is empty" };
		if (field.multi) return { kind: "answer", value: answer.custom.trim(), cursor: { ...cursor, awaiting: "select", steps: cursor.steps + 1 }, done: false };
		return advance(cursor, questions.length, answer.custom.trim());
	}

	if (field.kind === "text") {
		const mismatch = formEditorMismatch(question, request);
		if (mismatch) return { kind: "mismatch", reason: mismatch };
		return advance(cursor, questions.length, answer.text ?? "");
	}
	const mismatch = formSelectMismatch(question, request);
	if (mismatch) return { kind: "mismatch", reason: mismatch };
	if (request.kind !== "select") return { kind: "mismatch", reason: "expected a select" };
	const custom = answer.custom.trim();
	if (!field.multi) {
		if (custom) {
			if (!field.other) return { kind: "mismatch", reason: "the field does not accept an Other answer" };
			return { kind: "answer", value: ASK_OTHER, cursor: { ...cursor, awaiting: "editor", steps: cursor.steps + 1 }, done: false };
		}
		const label = optionLabel(request, answer.selected[0] ?? 0);
		if (label === undefined) return { kind: "mismatch", reason: "the chosen option is missing" };
		return advance(cursor, questions.length, label);
	}

	if (cursor.steps > question.options.length * 2 + (field.other ? 3 : 1)) return { kind: "mismatch", reason: "the choices did not take effect" };
	const checked = new Set(request.checkedIndices ?? []);
	const wanted = new Set(answer.selected);
	const otherIndex = question.options.length;
	if (custom) {
		if (!field.other) return { kind: "mismatch", reason: "the field does not accept an Other answer" };
		wanted.add(otherIndex);
	}
	const toggle = [...wanted].find(index => !checked.has(index)) ?? [...checked].find(index => !wanted.has(index));
	if (toggle !== undefined) {
		const label = optionLabel(request, toggle);
		if (label === undefined) return { kind: "mismatch", reason: "the chosen option is missing" };
		const opensOther = toggle === otherIndex && custom !== "" && !checked.has(toggle);
		return { kind: "answer", value: label, cursor: { ...cursor, awaiting: opensOther ? "editor" : "select", steps: cursor.steps + 1 }, done: false };
	}
	return advance(cursor, questions.length, ASK_NEXT);
}

/**
 * The reply to omp's next request while replaying `answers`, and where the replay goes next. A request
 * that does not have the expected shape is a mismatch: the caller stops replaying and lets the user
 * answer by hand.
 */
export function replayStep(
	questions: readonly AskQuestion[],
	answers: readonly (AskAnswer | undefined)[],
	cursor: ReplayCursor,
	request: CollabUiRequest,
): ReplayStep {
	if (cursor.question > 0 && request.kind === "editor") {
		const previous = questions[cursor.question - 1];
		if (previous?.formField?.kind === "text" && request.title.startsWith(`${sanitizeText(previous.question)} (`) && request.title.endsWith(")")) {
			return { kind: "mismatch", reason: "omp re-asked a text field after validation" };
		}
	}
	const question = questions[cursor.question];
	if (!question) return { kind: "mismatch", reason: "omp asked again after the last answer" };
	const answer = answers[cursor.question];
	if (!answer || !isComplete(question, answer)) return { kind: "mismatch", reason: `question ${cursor.question + 1} has no answer` };
	if (answer.selected.some(index => !Number.isInteger(index) || index < 0 || index >= question.options.length)) {
		return { kind: "mismatch", reason: "an answer points past the options" };
	}
	if (question.formField) return replayFormStep(questions, question, answer, cursor, request);
	if (question.formCard) {
		const mismatch = selectMismatch(question, request);
		if (mismatch) return { kind: "mismatch", reason: mismatch };
		if (request.kind !== "select") return { kind: "mismatch", reason: "expected a select" };
		const label = optionLabel(request, answer.selected[0] ?? 2);
		if (label === undefined) return { kind: "mismatch", reason: "the chosen option is missing" };
		return advance(cursor, questions.length, label);
	}
	const custom = answer.custom.trim();

	if (cursor.awaiting === "editor") {
		const mismatch = editorMismatch(questions, cursor.question, request);
		if (mismatch) return { kind: "mismatch", reason: mismatch };
		return advance(cursor, questions.length, custom);
	}

	const mismatch = selectMismatch(question, request);
	if (mismatch) return { kind: "mismatch", reason: mismatch };
	if (request.kind !== "select") return { kind: "mismatch", reason: "expected a select" };
	const other: ReplayStep = { kind: "answer", value: ASK_OTHER, cursor: { ...cursor, awaiting: "editor", steps: cursor.steps + 1 }, done: false };

	if (!question.multi) {
		if (custom) return other;
		const label = optionLabel(request, answer.selected[0] ?? 0);
		if (label === undefined) return { kind: "mismatch", reason: "the chosen option is missing" };
		return advance(cursor, questions.length, label);
	}

	// One toggle per request until omp's checked set equals the answer, then Other or Next.
	if (cursor.steps > question.options.length * 2 + 1) return { kind: "mismatch", reason: "the choices did not take effect" };
	const checked = new Set(request.checkedIndices ?? []);
	const wanted = new Set(answer.selected);
	const toggle = answer.selected.find(index => !checked.has(index)) ?? [...checked].find(index => !wanted.has(index));
	if (toggle !== undefined) {
		const label = optionLabel(request, toggle);
		if (label === undefined) return { kind: "mismatch", reason: "the chosen option is missing" };
		return { kind: "answer", value: label, cursor: { ...cursor, steps: cursor.steps + 1 }, done: false };
	}
	if (custom) return other;
	return advance(cursor, questions.length, ASK_NEXT);
}

// ---------------- Finding the running ask ----------------

export interface RunningAsk {
	toolCallId: string;
	questions: AskQuestion[];
}

export interface AskSource {
	activeTools: ReadonlyMap<string, { toolCallId: string; toolName: string; args: unknown }>;
	entries: readonly SessionEntry[];
	stream: WireMessage | null;
	working: boolean;
}

function toolCalls(message: WireMessage | null | undefined): ToolCallContent[] {
	if (!message || message.role !== "assistant") return [];
	return message.content.filter((block): block is ToolCallContent => block.type === "toolCall");
}

/** What the mirror shows of a tool call: made and still waiting, finished with a result, or not there at all. */
export function toolCallState(source: Pick<AskSource, "entries" | "stream">, toolCallId: string): "pending" | "done" | "missing" {
	for (let index = source.entries.length - 1; index >= 0; index--) {
		const entry = source.entries[index];
		if (entry?.type !== "message") continue;
		const { message } = entry;
		if (message.role === "toolResult" && message.toolCallId === toolCallId) return "done";
		if (toolCalls(message).some(call => call.id === toolCallId)) return "pending";
	}
	return toolCalls(source.stream).some(call => call.id === toolCallId) ? "pending" : "missing";
}

/**
 * The ask tool call is still waiting: it is running, or (after a reconnect drops the running tools) the
 * turn is still going and the mirror holds that very call without a result.
 */
export function isAskRunning(source: AskSource, toolCallId: string): boolean {
	return source.activeTools.has(toolCallId) || (source.working && toolCallState(source, toolCallId) === "pending");
}

/**
 * Ask calls of the turn omp is running that have no result yet. A reload drops the running tools, so the
 * transcript reads these from the saved entries, as `isAskRunning` does for the question card.
 */
export function waitingAskCalls(entries: readonly SessionEntry[], working: boolean): ReadonlySet<string> {
	const waiting = new Set<string>();
	if (!working) return waiting;
	const answered = new Set<string>();
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry?.type !== "message") continue;
		const { message } = entry;
		if (message.role === "user" && !message.synthetic) break;
		if (message.role === "toolResult") answered.add(message.toolCallId);
		for (const call of toolCalls(message)) if (call.name === "ask" && !answered.has(call.id)) waiting.add(call.id);
	}
	return waiting;
}

/** Find a running ask by its arguments, including a still-pending call restored after reconnect. */
function findRunningAsk(source: AskSource, matches: (args: unknown) => AskQuestion[] | null): RunningAsk | null {
	for (const tool of [...source.activeTools.values()].reverse()) {
		if (tool.toolName !== "ask") continue;
		const questions = matches(tool.args);
		if (questions) return { toolCallId: tool.toolCallId, questions };
	}
	if (!source.working) return null;
	const candidates = [...toolCalls(source.stream)];
	for (let index = source.entries.length - 1; index >= 0; index--) {
		const entry = source.entries[index];
		if (entry?.type !== "message") continue;
		if (entry.message.role === "user") break;
		candidates.push(...toolCalls(entry.message));
	}
	for (const call of candidates) {
		if (call.name !== "ask" || toolCallState(source, call.id) !== "pending") continue;
		const questions = matches(call.arguments);
		if (questions) return { toolCallId: call.id, questions };
	}
	return null;
}
export interface RunningFormAsk { toolCallId: string; html: string }
/** The active HTML form owns one presentation across its sequential guest requests. */
export function findRunningFormAsk(source: AskSource): RunningFormAsk | null {
	let html = "";
	const call = findRunningAsk(source, args => {
		if (!isRecord(args) || typeof args.html !== "string") return null;
		html = args.html;
		return [];
	});
	return call ? { toolCallId: call.toolCallId, html } : null;
}


/**
 * Only a request matching a live ask may be replaced by a user message. Sentinel labels or
 * an editor title alone are insufficient: extensions can use the same controls.
 */
export function isAskRequest(source: AskSource, request: CollabUiRequest): boolean {
	return findRunningAsk(source, args => {
		if (isRecord(args) && typeof args.html === "string") return isAskFormRequest(args.html, request) ? [] : null;
		const questions = parseAskQuestions(args);
		return questions?.some((question, index) => request.kind === "select"
			? selectMismatch(question, request) === null
			: editorMismatch(questions, index, request) === null) ? questions : null;
	}) !== null;
}

/** The running multi-question ask whose first question is the request title. */
export function findSeriesAsk(source: AskSource, title: string): RunningAsk | null {
	return findRunningAsk(source, args => {
		const questions = parseAskQuestions(args);
		return questions && questions.length > 1 && sanitizeText(questions[0]?.question ?? "") === title ? questions : null;
	});
}
