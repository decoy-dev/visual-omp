/** Interactive ask calls, including saved question lists and HTML forms. */
import type { ReactNode } from "react";
import { Badge, InvalidArg, Note, ResultImages, ResultText, Row } from "../parts";
import type { ToolRenderer, ToolRenderProps } from "../types";
import { detailsRecord, isAskClosedByMessage, isRecord, normalizeWs, num, str } from "../util";
import { ColorText } from "../../transcript/ColorText";
import { truncateInlineCode } from "../../transcript/colors";
import { parseAskForm } from "./askForm";

interface AskOption {
	label: string;
	description?: string;
}

interface AskQuestion {
	id: string;
	question: string;
	options: AskOption[];
	multi: boolean;
	recommended?: number;
}

/** Selections made for one question (from `details` or `details.results[]`). */
interface AskAnswer {
	id?: string;
	selectedOptions: string[];
	customInput?: string;
	/** Free-form note the user attached to the answer via the rich ask dialog. */
	note?: string;
	timedOut?: boolean;
}

interface AskOptionNote {
	name: string;
	question: string;
	option: string;
	value: string;
	text: string;
}

/** The TUI appends this to the recommended option's label before selection. */
const RECOMMENDED_SUFFIX = " (Recommended)";

function stripRecommended(label: string): string {
	return label.endsWith(RECOMMENDED_SUFFIX) ? label.slice(0, -RECOMMENDED_SUFFIX.length) : label;
}

/** Bare strings become labels; entries without a string label are dropped. */
function normalizeOptions(raw: unknown): AskOption[] {
	if (!Array.isArray(raw)) return [];
	const out: AskOption[] = [];
	for (const entry of raw) {
		if (typeof entry === "string") {
			out.push({ label: entry });
			continue;
		}
		if (!isRecord(entry)) continue;
		const label = str(entry.label);
		if (label === null) continue;
		const description = str(entry.description);
		out.push(description !== null ? { label, description } : { label });
	}
	return out;
}

/**
 * Coerce untrusted `questions` call args. Models occasionally double-encode
 * the array as a JSON string; partially streamed args can be missing fields.
 */
function normalizeQuestions(raw: unknown): AskQuestion[] {
	if (typeof raw === "string") {
		try {
			raw = JSON.parse(raw);
		} catch {
			return [];
		}
	}
	if (!Array.isArray(raw)) return [];
	const out: AskQuestion[] = [];
	for (const entry of raw) {
		if (!isRecord(entry)) continue;
		out.push({
			id: str(entry.id) ?? "?",
			question: str(entry.question) ?? "",
			options: normalizeOptions(entry.options),
			multi: entry.multi === true,
			recommended: num(entry.recommended) ?? undefined,
		});
	}
	return out;
}

/** Question list from call args; tolerates the legacy single-question shape. */
function questionsOf(args: Record<string, unknown>): AskQuestion[] {
	const questions = normalizeQuestions(args.questions);
	if (questions.length > 0) return questions;
	const question = str(args.question);
	if (question === null) return [];
	return [
		{
			id: "?",
			question,
			options: normalizeOptions(args.options),
			multi: args.multi === true,
			recommended: num(args.recommended) ?? undefined,
		},
	];
}

function answerOf(rec: Record<string, unknown>): AskAnswer {
	const selectedOptions: string[] = [];
	if (Array.isArray(rec.selectedOptions)) {
		for (const entry of rec.selectedOptions) {
			const label = str(entry);
			if (label !== null) selectedOptions.push(stripRecommended(label));
		}
	}
	return {
		id: str(rec.id) ?? undefined,
		selectedOptions,
		customInput: str(rec.customInput) ?? undefined,
		note: str(rec.note) ?? undefined,
		timedOut: rec.timedOut === true,
	};
}

/**
 * Per-question answers from `result.details` — `results[]` in multi-part mode,
 * flat single-question fields otherwise. Null when the result carries no
 * usable selection data (error, cancel before details).
 */
function answersOf(details: Record<string, unknown> | null): AskAnswer[] | null {
	if (!details) return null;
	if (Array.isArray(details.results)) {
		const out: AskAnswer[] = [];
		for (const entry of details.results) if (isRecord(entry)) out.push(answerOf(entry));
		return out.length > 0 ? out : null;
	}
	if (details.question !== undefined || details.selectedOptions !== undefined || details.customInput !== undefined) {
		return [answerOf(details)];
	}
	return null;
}

/**
 * Rebuild renderable questions from result details when call args are
 * malformed or absent — `QuestionResult` carries question text and bare
 * option labels (no descriptions, no recommended index).
 */
function questionsFromDetails(details: Record<string, unknown>): AskQuestion[] {
	const source = Array.isArray(details.results) ? details.results : [details];
	const out: AskQuestion[] = [];
	for (const entry of source) {
		if (!isRecord(entry)) continue;
		const question = str(entry.question);
		if (question === null) continue;
		out.push({
			id: str(entry.id) ?? "?",
			question,
			options: normalizeOptions(entry.options),
			multi: entry.multi === true,
		});
	}
	return out;
}

function Summary({ args, result }: ToolRenderProps): ReactNode {
	if (typeof args.html === "string" || Array.isArray(detailsRecord(result)?.answers)) {
		const form = typeof args.html === "string" ? parseAskForm(args.html) : null;
		const answers = detailsRecord(result)?.answers;
		const fieldCount = form?.fields.length ?? 0;
		const cardCount = form?.cards.length ?? 0;
		const formCount = fieldCount + cardCount;
		const count = formCount > 0 ? formCount : (Array.isArray(answers) ? answers.length : 0);
		const unit = fieldCount === 0 && cardCount > 0 ? (count === 1 ? "card" : "cards") : (count === 1 ? "field" : "fields");
		const title = form?.legends.join(", ") || form?.fields[0]?.question || form?.cards[0]?.question || "Form";
		return <><span><ColorText text={truncateInlineCode(title, 70)} inlineCode /></span><Badge>{count} {unit}</Badge>{isAskClosedByMessage(result) && <Badge>Closed after a message</Badge>}</>;
	}
	const questions = questionsOf(args);
	const first = questions[0];
	if (!first) return <InvalidArg what="questions" />;
	return (
		<>
			<span><ColorText text={truncateInlineCode(normalizeWs(first.question), 70)} inlineCode /></span>
			{questions.length > 1 && <Badge>{questions.length} questions</Badge>}
			{isAskClosedByMessage(result) && <Badge>Closed after a message</Badge>}
		</>
	);
}

function QuestionBlock({ q, answer }: { q: AskQuestion; answer: AskAnswer | undefined }): ReactNode {
	const selected = new Set(answer?.selectedOptions);
	return (
		<div className="tv-list">
			<Row>
				{q.id !== "?" && <span className="tv-faint">[{q.id}] </span>}
				{q.question ? <span><ColorText text={q.question} inlineCode /></span> : <InvalidArg what="question" />}
				{q.multi && <Badge>multi</Badge>}
			</Row>
			{q.options.map((opt, i) => {
				const isSelected = selected.has(stripRecommended(opt.label));
				const marker = q.multi ? (isSelected ? "■" : "□") : isSelected ? "●" : "○";
				return (
					<Row key={i} k={<span className={isSelected ? "tv-ok-text" : undefined}>{marker}</span>}>
						<span className={answer && !isSelected ? "tv-muted" : undefined}><ColorText text={opt.label} inlineCode /></span>
						{i === q.recommended && <Badge tone="accent">recommended</Badge>}
						{opt.description && <span className="tv-muted">: <ColorText text={opt.description} inlineCode /></span>}
					</Row>
				);
			})}
			{answer?.customInput !== undefined && (
				<Row k="✎">
					<span className="tv-ok-text"><ColorText text={answer.customInput} /></span>
				</Row>
			)}
			{answer?.note !== undefined && (
				<Row k="note:">
					<span className="tv-muted"><ColorText text={answer.note} /></span>
				</Row>
			)}
			{answer && answer.selectedOptions.length === 0 && answer.customInput === undefined && (
				<Row k="answer">
					<span className="tv-warn-text">no selection</span>
				</Row>
			)}
			{answer?.timedOut && <Note tone="warn">auto-selected after the timeout, so the user did not choose this</Note>}
		</div>
	);
}

function FormBody({ args, result }: ToolRenderProps): ReactNode {
	const form = typeof args.html === "string" ? parseAskForm(args.html) : null;
	const details = detailsRecord(result);
	const answers = Array.isArray(details?.answers) ? details.answers.filter(isRecord) : null;
	const notes = Array.isArray(details?.notes) ? details.notes.filter((note): note is AskOptionNote =>
		isRecord(note) && ["name", "question", "option", "value", "text"].every(key => typeof note[key] === "string"),
	) : [];
	return <>
		{answers ? answers.map((answer, index) => <div className="tv-list" key={index}>
			<Row><ColorText text={str(answer.question) ?? str(answer.name) ?? ""} inlineCode /></Row>
			<Row k="answer"><ColorText text={str(answer.answer) || "(no answer)"} /></Row>
			{notes.filter(note => note.name === answer.name && note.question === answer.question).map((note, noteIndex) =>
				<Note key={noteIndex}>✎ <ColorText text={`${note.option}: ${note.text}`} /></Note>,
			)}
		</div>) : form ? <>
			{form.fields.map((field, index) => <div className="tv-list" key={`field:${index}`}>
				<Row><ColorText text={form.legends.includes(field.question) ? field.name.replace(/[_-]+/g, " ") : field.question} inlineCode /></Row>
				{field.options.map((option, optionIndex) => <Row key={optionIndex} k={field.multi ? (option.selected ? "■" : "□") : option.selected ? "●" : "○"}><ColorText text={option.label} inlineCode />{option.selected && <> <Badge tone="accent">preselected</Badge></>}</Row>)}
				{field.value && <Row k="value"><ColorText text={field.value} /></Row>}
			</div>)}
			{form.cards.map((card, index) => <div className="tv-list" key={`card:${index}`}>
				<Row><ColorText text={card.question} inlineCode /></Row>
				<Row k="choices"><Badge tone="ok">{card.yes}</Badge> <Badge tone="err">{card.no}</Badge></Row>
			</div>)}
		</> : null}
		{form?.images.map((alt, index) => <Row key={`image:${index}`}><ColorText text={alt} /></Row>)}
		<ResultImages result={result} />
		{details?.timedOut === true && <Note tone="warn">Submitted the current values after the timeout.</Note>}
		{isAskClosedByMessage(result) ? <Note>Question closed after a message. The reply can continue.</Note> : !answers && <ResultText result={result} maxLines={10} />}
	</>;
}

function Body({ args, result }: ToolRenderProps): ReactNode {
	if (typeof args.html === "string" || Array.isArray(detailsRecord(result)?.answers)) return <FormBody name="ask" args={args} result={result} />;
	const details = detailsRecord(result);
	const answers = answersOf(details);
	let questions = questionsOf(args);
	if (questions.length === 0 && details) questions = questionsFromDetails(details);
	return (
		<>
			{questions.map((q, i) => {
				const answer = answers ? (answers.find(a => a.id !== undefined && a.id === q.id) ?? answers[i]) : undefined;
				return <QuestionBlock key={i} q={q} answer={answer} />;
			})}
			{questions.length === 0 && !result && <InvalidArg what="questions" />}
			<ResultImages result={result} />
			{isAskClosedByMessage(result) ? <Note>Question closed after a message. The reply can continue.</Note> : !answers && <ResultText result={result} maxLines={10} />}
		</>
	);
}

export const askRenderer: ToolRenderer = { Summary, Body };
