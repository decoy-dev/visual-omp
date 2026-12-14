import type { CollabUiRequest } from "@oh-my-pi/pi-wire";
import { ChatCircle, Info, Question, ShieldWarning } from "@phosphor-icons/react";
import { type ReactNode, useEffect, useId, useLayoutEffect, useReducer, useRef } from "react";
import { useTranslation } from "react-i18next";
import { deliver } from "../composer/send";
import { pendingAsk, type SessionController } from "../../state/session";
import type { AskFormContextBlock, AskFormOption } from "../../tool-render/tools/askForm";
import { ColorText } from "../../transcript/ColorText";
import { Button, cn, MenuItem, Textarea, toast } from "../../ui";
import { ASK_CHAT, ASK_NEXT, ASK_OTHER, CUSTOM_ANSWER_PREFIX } from "./askSeries";
import { FormContext } from "./FormContext";
import { QuestionPresentationClaim } from "./formNativeClaim";
import { initialQuestionState, reduceQuestionState, resolveQuestionState } from "./questionMachine";
import { CardActionsMenu, ChoiceGrid, cardClass, Heading, otherInputClass } from "./QuestionChoices";

/** Text typed into "Other" is sent as soon as omp asks for the custom answer. */
const pendingCustom = new WeakMap<SessionController, string>();

function labelOf(item: CollabUiRequest & { kind: "select" }, index: number): { label: string; description?: string } {
	const option = item.options[index];
	if (option === undefined) return { label: "" };
	return typeof option === "string" ? { label: option } : option;
}

export function QuestionCard({ session, request, note, presentation = true, disabled = false, steadyControls = false, formStatus, minimumHeight, onStepSubmitted, formContext, formOptions, formHasOther, formRequest = false, formSkipReason: formSkipMessage, onFormSkip, onFormCancel }: {
	session: SessionController;
	request: CollabUiRequest;
	note?: string;
	presentation?: boolean;
	disabled?: boolean;
	steadyControls?: boolean;
	formStatus?: string;
	minimumHeight?: number;
	onStepSubmitted?: (reqId: number, value?: string) => void;
	formContext?: readonly AskFormContextBlock[];
	formOptions?: readonly AskFormOption[];
	formHasOther?: boolean;
	formRequest?: boolean;
	formSkipReason?: string;
	onFormSkip?: () => void;
	onFormCancel?: () => void;
}): ReactNode {
	const { t } = useTranslation("chat");
	const [rawState, dispatch] = useReducer(reduceQuestionState, request, initialQuestionState);
	const state = resolveQuestionState(rawState, request);
	const editorRef = useRef<HTMLTextAreaElement>(null);
	const titleId = useId();
	const answer = (value?: string) => {
		onStepSubmitted?.(request.reqId, value);
		session.answer(request.reqId, value);
	};

	const answerMultiChoice = (index: number, labels: readonly string[]) => {
		const value = labels[index];
		if (formHasOther && value === ASK_OTHER) onStepSubmitted?.(request.reqId, value);
		session.answer(request.reqId, value);
	};

	// Native autofocus can scroll every ancestor when a form advances to its editor.
	useLayoutEffect(() => {
		if (!disabled && (request.kind === "editor" || state.explaining)) editorRef.current?.focus({ preventScroll: true });
	}, [request.reqId, request.kind, state.explaining, disabled]);

	// Answer the follow-up editor for an "Other" choice without showing a second card.
	useEffect(() => {
		if (request.kind !== "editor" || !request.title.startsWith(CUSTOM_ANSWER_PREFIX)) return;
		const custom = pendingCustom.get(session);
		if (custom === undefined) return;
		pendingCustom.delete(session);
		onStepSubmitted?.(request.reqId, custom);
		session.answer(request.reqId, custom);
	}, [request, session, onStepSubmitted]);

	// A form card's ... menu sits at the top right; the first lines keep clear of it.
	const cornerPad = formRequest ? "pr-8" : undefined;
	const cornerMenu = formRequest && (
		<div className="absolute top-4 right-3">
			<CardActionsMenu>
				<MenuItem danger disabled={disabled && !steadyControls} onSelect={() => onFormCancel?.()}>{t("question.series.cancelForm")}</MenuItem>
			</CardActionsMenu>
		</div>
	);
	const noteLine = note && (
		<p className={cn("mb-3 flex items-start gap-2 text-sm text-fg-muted", cornerPad)}>
			<Info aria-hidden className="mt-0.5 size-4 shrink-0" />
			{note}
		</p>
	);
	// The current step keeps its minimum through edits and request gaps.
	const steadyCard = cn(cardClass, "relative", minimumHeight ? "flex flex-col" : undefined);
	const statusText = formStatus ?? (pendingAsk(session.getSnapshot()) ? t("question.messageCloses") : undefined);
	const statusLine = statusText && <p role={formStatus === undefined ? undefined : "status"} className={formStatus === undefined ? "mt-3 text-sm text-fg-muted" : "mt-3 grid text-sm text-fg-muted"}>
		{formStatus === undefined ? statusText : <>
			{/* Retain the normal hint's wrapped height while omp retires a request. */}
			<span aria-hidden className="invisible [grid-area:1/1]">{t("question.messageCloses")}</span>
			<span data-form-status-text className="[grid-area:1/1]">{statusText}</span>
		</>}
	</p>;
	const formContextLine = formContext && <div className={cornerPad}><FormContext blocks={formContext} question={request.title} /></div>;

	if (request.kind === "editor") {
		if (request.title.startsWith(CUSTOM_ANSWER_PREFIX) && pendingCustom.has(session)) return null;
		return (
			<div data-question-card={request.reqId} className={steadyCard} style={{ minHeight: minimumHeight }}>
				{presentation && <QuestionPresentationClaim session={session} reqId={request.reqId} />}
				{cornerMenu}
				{noteLine}
				{formContextLine}
				<Heading icon={<Question className="text-accent" />}>
					<p id={titleId} className={cn("selectable mb-3 text-base font-medium text-fg", cornerPad)}>
						<ColorText text={request.title} inlineCode />
					</p>
					<Textarea
						ref={editorRef}
						aria-labelledby={titleId}
						value={state.text}
						onChange={event => dispatch({ type: "setText", request, text: event.target.value })}
						placeholder={t("question.placeholder")}
						minRows={2}
						maxRows={8}
						disabled={disabled}
					/>
				</Heading>
				<div className="mt-auto">
					{statusLine}
					{formSkipMessage && <p id={`${titleId}-skip-reason`} className="mt-2 text-sm text-fg-muted">{formSkipMessage}</p>}
					<div className="mt-3 flex justify-end gap-2">
						{formRequest ? (
							<Button variant="ghost" disabled={(disabled && !steadyControls) || !!formSkipMessage} aria-describedby={formSkipMessage ? `${titleId}-skip-reason` : undefined} onClick={() => onFormSkip?.()}>
								{t("question.series.skipThisQuestion")}
							</Button>
						) : (
							<Button variant="ghost" onClick={() => answer()}>
								{t("question.skip")}
							</Button>
						)}
						<Button variant="primary" disabled={disabled && !steadyControls} onClick={() => answer(state.text)}>
							{t("question.send")}
						</Button>
					</div>
				</div>
			</div>
		);
	}

	const labels = request.options.map((_, index) => labelOf(request, index).label);
	// omp may put remembered grants before the one-time choice. Never use option 0 as the default.
	const once = labels.includes("Approve Once") ? "Approve Once" : labels.includes("Approve") ? "Approve" : null;
	const isApproval = once !== null && labels.at(-1) === "Deny";
	const legacyOther = labels.includes(ASK_CHAT);
	const markable = request.markableCount ?? labels.filter(label => label !== ASK_CHAT && label !== ASK_NEXT && (!legacyOther || label !== ASK_OTHER)).length;
	const formChoiceOptions = formOptions?.filter(option => !option.disabled);
	const choices = labels.slice(0, markable).map((_, index) => {
		const choice = labelOf(request, index);
		const option = formChoiceOptions?.[index];
		if (!option) return choice;
		const matchLabel = option.requestLabel ?? option.label;
		const suffix = choice.label.startsWith(matchLabel) ? choice.label.slice(matchLabel.length) : "";
		const disambiguation = /^\s+\(\d+\)$/.test(suffix) ? suffix : "";
		return { ...choice, label: `${option.label}${disambiguation}`, description: option.description ?? choice.description };
	});
	const hasOther = labels.includes(ASK_OTHER) && (formRequest ? formHasOther === true : legacyOther);
	const hasChat = labels.includes(ASK_CHAT);
	const hasNext = labels.includes(ASK_NEXT);
	const multi = request.selectionMarker === "checkbox";
	const checked = new Set(request.checkedIndices ?? []);

	if (isApproval) {
		return (
			<div data-question-card={request.reqId} className={steadyCard} style={{ minHeight: minimumHeight }}>
				{presentation && <QuestionPresentationClaim session={session} reqId={request.reqId} />}
				{noteLine}
				{formContextLine}
				<Heading icon={<ShieldWarning className="text-warn" />}>
					<p className="mb-2 text-base font-medium text-fg">{t("question.approval")}</p>
					<pre className="selectable max-h-48 overflow-auto rounded-md bg-inset px-3 py-2 font-mono text-code whitespace-pre-wrap text-fg"><ColorText text={request.title} inlineCode /></pre>
				</Heading>
				{labels.length > 2 && (
					<div className="mt-3">
						<p className="text-sm font-medium text-fg">{t("question.approvalChoices")}</p>
						<p className="mt-1 text-sm text-fg-muted">{t(labels.some(label => label.startsWith("Always ")) ? "question.approvalChoicesHelp" : "question.approvalSessionHelp")}</p>
						<div className="mt-2 flex flex-wrap gap-2">
							{labels.filter(label => label !== once && label !== "Deny").map(label => (
								<Button key={label} variant="secondary" disabled={state.denying} className="h-auto! min-h-8 max-w-full whitespace-normal! py-1 text-left [overflow-wrap:anywhere] [&>span]:block [&>span]:min-w-0" data-approval-choice={label} onClick={() => answer(label)}>
									<ColorText text={label} inlineCode />
								</Button>
							))}
						</div>
					</div>
				)}
				<div className="mt-auto">
					<p className="mt-3 text-sm text-fg-muted">{t("question.messageDenies")}</p>
					{state.explaining && (
						<div className="mt-3">
							<Textarea ref={editorRef} aria-label={t("question.denialReason")} placeholder={t("question.denialReason")} value={state.other}
								onChange={event => dispatch({ type: "setOther", request, other: event.target.value })} minRows={2} maxRows={6} disabled={state.denying} />
						</div>
					)}
					<div className="mt-3 flex flex-wrap justify-end gap-2">
						<Button variant="secondary" disabled={state.denying} onClick={() => answer("Deny")}>
							{t("question.deny")}
						</Button>
						<Button variant="secondary" disabled={state.denying || session.getSnapshot().strandedImages || (state.explaining && !state.other.trim())} onClick={() => {
							if (!state.explaining) { dispatch({ type: "startExplaining", request }); return; }
							if (!state.other.trim() || session.getSnapshot().guest?.uiRequest?.reqId !== request.reqId) return;
							dispatch({ type: "setDenying", request, denying: true });
							void deliver(session, state.other.trim(), [], true).catch((error: unknown) => {
								dispatch({ type: "setDenying", request, denying: false });
								toast({ tone: "err", message: t("question.denialFailed"), description: String(error) });
							});
						}}>
							{t(state.explaining ? "question.denySend" : "question.denyExplain")}
						</Button>
						<Button variant="primary" disabled={state.denying} autoFocus data-approval-once={once} onClick={() => answer(once ?? undefined)}>
							{t(labels.length > 2 ? "question.allowOnce" : "question.allow")}
						</Button>
					</div>
				</div>
			</div>
		);
	}

	const submit = () => {
		if (state.other.trim()) {
			pendingCustom.set(session, state.other.trim());
			answer(ASK_OTHER);
			return;
		}
		answer(labels[state.selected]);
	};

	const activeIndex = state.other.trim() || state.selected >= choices.length ? -1 : state.selected;
	const helpText = formRequest ? undefined : request.helpText?.replaceAll("\u{f0311}", "Enter").replaceAll("\u{f12b7}", "Escape");

	return (
		<div data-question-card={request.reqId} className={steadyCard} style={{ minHeight: minimumHeight }}>
			{presentation && <QuestionPresentationClaim session={session} reqId={request.reqId} />}
			{cornerMenu}
			{noteLine}
			{formContextLine}
			<Heading icon={<Question className="text-accent" />}>
				<p id={titleId} className={cn("selectable text-base font-medium text-fg", cornerPad)}>
					<ColorText text={request.title} inlineCode />
				</p>
				{(multi || helpText) && <p className="mt-0.5 text-sm text-fg-muted"><ColorText text={helpText ?? t("question.chooseMany")} inlineCode /></p>}
			</Heading>
			<ChoiceGrid
				choices={choices}
				multi={multi}
				labelledBy={titleId}
				inlineCode
				disabled={disabled && !steadyControls}
				isOn={index => (multi ? checked.has(index) : state.selected === index && !state.other.trim())}
				activeIndex={activeIndex}
				onSelect={index => {
					if (multi) answerMultiChoice(index, labels);
					else dispatch({ type: "selectOption", request, selected: index });
				}}
				onConfirm={index => multi ? answerMultiChoice(index, labels) : answer(labels[index])}
			/>
			{hasOther && !multi && !formRequest && (
				<input
					value={state.other}
					onChange={event => dispatch({ type: "setOther", request, other: event.target.value })}
					onKeyDown={event => {
						if (event.key === "Enter") submit();
					}}
					placeholder={t("question.placeholder")}
					aria-label={ASK_OTHER}
					className={otherInputClass}
				/>
			)}
			<div className="mt-auto">
				{statusLine}
				{formSkipMessage && <p id={`${titleId}-skip-reason`} className="mt-2 text-sm text-fg-muted">{formSkipMessage}</p>}
				<div className="mt-3 flex items-center gap-2">
					{hasChat && (
						<Button variant="ghost" icon={<ChatCircle />} onClick={() => answer(ASK_CHAT)}>
							{ASK_CHAT}
						</Button>
					)}
					<div className="flex-1" />
					{formRequest ? (
						<Button variant="ghost" disabled={(disabled && !steadyControls) || !!formSkipMessage} aria-describedby={formSkipMessage ? `${titleId}-skip-reason` : undefined} onClick={() => onFormSkip?.()}>
							{t("question.series.skipThisQuestion")}
						</Button>
					) : (
						<Button variant="ghost" onClick={() => answer()}>
							{t("question.skip")}
						</Button>
					)}
					{multi ? (
						<Button variant="primary" disabled={!hasNext || (disabled && !steadyControls)} onClick={() => answer(ASK_NEXT)}>
							{t("question.done")}
						</Button>
					) : (
						<Button variant="primary" disabled={disabled && !steadyControls} onClick={submit}>
							{t("question.answer")}
						</Button>
					)}
				</div>
			</div>
		</div>
	);
}
