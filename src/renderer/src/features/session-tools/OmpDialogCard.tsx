/** Native hook card. Classic reads painted dialogs; TSP reads complete semantic documents. */
import { Info, Question } from "@phosphor-icons/react";
import { createContext, type ReactNode, useContext, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { shallow } from "zustand/shallow";
import { Button, Input, Rise, Textarea } from "@/ui";
import { ChoiceGrid, cardClass, Heading } from "../../chat/transcript/QuestionChoices";
import type { ChatSlotProps } from "../../registry/slots";
import { useApp } from "../../state/app";
import type { SessionController, SessionView } from "../../state/session";
import { useVisualSelection } from "../../state/visualSnapshot";
import { reportFailure } from "./drive";
import { dialogKey, type OmpDialog, type OmpSelectDialog, type OmpTextDialog, parseOmpDialog } from "./ompDialog";
import { cancelDialog, chooseOption, submitText } from "./ompDialogActions";
import { screenPoller, useOmpScreen } from "./status";
import { useTsp } from "../../state/tsp/useTsp";
import { currentHook, dialogAnswer, nativeDialog, waitForNodeToLeave } from "./ompDialogTsp";
import type { TspHookAnswer } from "@shared/tsp/dialogs";
import { usePresentationClaim } from "../../state/tsp/presentation-claims";
import { clearHookDraft, hookDraftKey, useHookDraft } from "../../state/tsp/hook-drafts";

interface DialogActions {
	disabled: boolean;
	draftKey?: string | null;
	choose(index: number): Promise<void>;
	text(text: string): Promise<void>;
	cancel(): Promise<void>;
	optionDisabled(index: number): boolean;
}
const Actions = createContext<DialogActions | null>(null);

type Busy = "answer" | "cancel" | number | null;

function useAction(session: SessionController): [Busy, (busy: Exclude<Busy, null>, action: () => Promise<void>) => Promise<void>] {
	const [busy, setBusy] = useState<Busy>(null);
	const run = async (next: Exclude<Busy, null>, action: () => Promise<void>) => {
		if (busy !== null) return;
		setBusy(next);
		try {
			await action();
		} catch (error) {
			reportFailure(error);
		} finally {
			setBusy(null);
			if (session.getSnapshot().host?.transport !== "tsp") void screenPoller(session).refresh();
		}
	};
	return [busy, run];
}

function Detail({ dialog }: { dialog: OmpDialog }): ReactNode {
	if (dialog.detail.length === 0) return null;
	return <p className="selectable mt-0.5 text-sm whitespace-pre-line text-fg-muted">{dialog.detail.join("\n")}</p>;
}

function SelectBody({ session, dialog }: { session: SessionController; dialog: OmpSelectDialog }): ReactNode {
	const { t } = useTranslation("session");
	const titleId = useId();
	const actions = useContext(Actions);
	// The pick follows its label, because a windowed list repaints other rows as omp's highlight scrolls.
	const [pickedLabel, setPickedLabel] = useState(dialog.options[dialog.selected]?.label ?? "");
	const [pickedIndex, setPickedIndex] = useState(dialog.selected);
	const found = dialog.options.findIndex(option => option.label === pickedLabel);
	const picked = actions ? pickedIndex : found >= 0 ? found : dialog.selected;
	const [busy, run] = useAction(session);
	const answer = (index: number) => run(dialog.confirm ? index : "answer", () => actions ? actions.choose(index) : chooseOption(session, dialog, index));

	if (dialog.confirm) {
		return (
			<>
				<Heading icon={<Question className="text-accent" />}>
					<p id={titleId} className="selectable text-base font-medium text-fg">
						{dialog.title}
					</p>
					<Detail dialog={dialog} />
				</Heading>
				<div className="mt-3 flex justify-end gap-2">
					<Button variant="secondary" loading={busy === 1} disabled={busy !== null || actions?.disabled || actions?.optionDisabled(1)} onClick={() => void answer(1)}>
						{dialog.options[1]?.label}
					</Button>
					<Button variant="primary" loading={busy === 0} disabled={busy !== null || actions?.disabled || actions?.optionDisabled(0)} onClick={() => void answer(0)}>
						{dialog.options[0]?.label}
					</Button>
				</div>
			</>
		);
	}

	return (
		<>
			<Heading icon={<Question className="text-accent" />}>
				<p id={titleId} className="selectable text-base font-medium text-fg">
					{dialog.title}
				</p>
				<Detail dialog={dialog} />
				{dialog.help && <p className="mt-0.5 text-sm text-fg-muted">{dialog.help}</p>}
			</Heading>
			<ChoiceGrid
				choices={dialog.options.map((option, index) => ({ label: option.label, description: option.description ?? undefined, disabled: actions?.optionDisabled(index) }))}
				multi={false}
				labelledBy={titleId}
				isOn={index => index === picked}
				activeIndex={picked}
				onSelect={index => { setPickedLabel(dialog.options[index]?.label ?? ""); setPickedIndex(index); }}
				onConfirm={index => void answer(index)}
				disabled={busy !== null || actions?.disabled}
			/>
			{dialog.hidden > 0 && (
				<div className="mt-3 flex flex-wrap items-center gap-2 text-sm text-fg-muted">
					<Info aria-hidden className="size-4 shrink-0" />
					<span className="min-w-0 flex-1">
						{dialog.query ? t("ompDialog.filtered", { count: dialog.hidden, query: dialog.query }) : t("ompDialog.more", { count: dialog.hidden })}
					</span>
					<Button size="sm" variant="ghost" onClick={() => useApp.getState().openTerminal(session.tabId)}>
						{t("ompDialog.openTerminal")}
					</Button>
				</div>
			)}
			<div className="mt-3 flex justify-end gap-2">
				<Button variant="ghost" loading={busy === "cancel"} disabled={busy !== null || actions?.disabled} onClick={() => void run("cancel", () => actions ? actions.cancel() : cancelDialog(session, dialog))}>
					{t("ompDialog.cancel")}
				</Button>
				<Button variant="primary" loading={busy === "answer"} disabled={busy !== null || actions?.disabled || actions?.optionDisabled(picked)} onClick={() => void answer(picked)}>
					{t("ompDialog.choose")}
				</Button>
			</div>
		</>
	);
}

function TextBody({ session, dialog }: { session: SessionController; dialog: OmpTextDialog }): ReactNode {
	const { t } = useTranslation("session");
	const titleId = useId();
	const actions = useContext(Actions);
	const [text, setText] = useHookDraft(actions?.draftKey ?? null, dialog.value);
	const [busy, run] = useAction(session);
	const send = () => run("answer", () => {
		const value = dialog.kind === "input" ? text.replace(/\s*\n\s*/g, " ") : text;
		return actions ? actions.text(value) : submitText(session, dialog, value);
	});

	return (
		<>
			<Heading icon={<Question className="text-accent" />}>
				<p id={titleId} className="selectable mb-1 text-base font-medium text-fg">
					{dialog.title}
				</p>
				<Detail dialog={dialog} />
				<div className="mt-2">
					{dialog.kind === "input" ? (
						<Input
							aria-labelledby={titleId}
							value={text}
							onChange={event => setText(event.currentTarget.value)}
							onKeyDown={event => {
								if (event.key === "Enter" && !event.nativeEvent.isComposing) {
									event.preventDefault();
									void send();
								}
							}}
							placeholder={t("ompDialog.placeholder")}
							disabled={busy !== null || actions?.disabled}
							autoFocus
						/>
					) : (
						<Textarea
							aria-labelledby={titleId}
							value={text}
							onChange={event => setText(event.currentTarget.value)}
							onKeyDown={event => {
								if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
									event.preventDefault();
									void send();
								}
							}}
							placeholder={t("ompDialog.placeholder")}
							minRows={2}
							maxRows={8}
							disabled={busy !== null || actions?.disabled}
							autoFocus
						/>
					)}
				</div>
			</Heading>
			<div className="mt-3 flex justify-end gap-2">
				<Button variant="ghost" loading={busy === "cancel"} disabled={busy !== null || actions?.disabled} onClick={() => void run("cancel", () => actions ? actions.cancel() : cancelDialog(session, dialog))}>
					{t("ompDialog.cancel")}
				</Button>
				<Button variant="primary" loading={busy === "answer"} disabled={busy !== null || actions?.disabled} onClick={() => void send()}>
					{t("ompDialog.send")}
				</Button>
			</div>
		</>
	);
}

function selectClassicDialog(view: SessionView) {
	return {
		live: view.mode === "live" && !view.readOnly && view.host?.transport !== "tsp",
		focused: view.host?.tui?.focused ?? null,
		asking: Boolean(view.guest?.uiRequest),
	};
}

/** The card after the transcript while omp shows one of its in-place dialogs. */
function ClassicDialogCard({ session }: ChatSlotProps) {
	const { t } = useTranslation("session");
	const { live, focused, asking } = useVisualSelection(session.subscribe, session.getSnapshot, selectClassicDialog, shallow);
	const { lines } = useOmpScreen(session);

	// A dialog takes keyboard focus from omp's editor: read the screen now instead of on the next idle tick.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `focused` is the trigger, not an input.
	useEffect(() => {
		if (live) void screenPoller(session).refresh();
	}, [focused, live, session]);

	const dialog = live && !asking ? parseOmpDialog(lines) : null;
	if (!dialog) return null;
	return (
		<Rise as="section" key={dialogKey(dialog)} className="my-3" aria-label={t("ompDialog.aria")}>
			<div className={cardClass}>
				{dialog.kind === "select" ? <SelectBody session={session} dialog={dialog} /> : <TextBody session={session} dialog={dialog} />}
			</div>
		</Rise>
	);
}

function selectTspDialog(view: SessionView) {
	return {
		hostId: view.host?.hostId ?? null,
		generation: view.host?.generation,
		mode: view.mode,
		readOnly: view.readOnly,
	};
}

function TspDialogCard({ session }: ChatSlotProps) {
	const { t } = useTranslation(["session", "palette"]);
	const covered = useApp(state => !!state.terminalTabId || !!state.sheet);
	const { hostId, generation, mode, readOnly } = useVisualSelection(session.subscribe, session.getSnapshot, selectTspDialog, shallow);
	const { snapshot, store } = useTsp(hostId);
	const target = currentHook(snapshot, hostId, generation);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [closed, setClosed] = useState(false);
	const inFlight = useRef(false);
	const abort = useRef<AbortController | null>(null);
	const key = target && snapshot ? `${snapshot.epoch}:${target.surface.open.id}:${target.node.id}` : "";
	useEffect(() => {
		setPending(false); setError(null); setClosed(false); inFlight.current = false;
		return () => abort.current?.abort();
	}, [key]);
	const status = snapshot?.questionMatches?.find(match => match.surfaceId === target?.surface.open.id && match.nodeId === target?.node.id)?.status ?? "unavailable";
	usePresentationClaim(target && snapshot ? { hostId: snapshot.hostId, epoch: snapshot.epoch, surfaceId: target.surface.open.id, nodeId: target.node.id } : null,
		(mode === "live" || mode === "starting") && status !== "matched" && !covered,
		(mode === "live" || mode === "starting") && status !== "matched");
	if (!target || !snapshot || (mode !== "live" && mode !== "starting")) return null;
	// A matched request is already drawn by QuestionCard. Other uncertain states remain readable here.
	if (status === "matched") return null;
	const disabled = mode !== "live" || readOnly || snapshot.closing || status !== "unmatched" || pending
		|| target.dialog.body.kind !== "select" && target.dialog.body.readonly;
	const answer = async (value: TspHookAnswer) => {
		if (disabled || inFlight.current) return;
		inFlight.current = true; setPending(true); setError(null);
		const controller = new AbortController(); abort.current = controller;
		const completion = waitForNodeToLeave(store, snapshot, value.sf, value.id, controller.signal);
		// Attach a rejection handler before invoke, whose failure can abort the subscription.
		void completion.catch(() => {});
		try {
			await window.vomp.invoke("host:tsp-answer", snapshot.hostId, snapshot.generation, value, snapshot.epoch);
			if (value.kind !== "cancel") clearHookDraft(hookDraftKey(snapshot, target.surface.open.id, target.dialog));
			await completion;
		} catch (error) {
			controller.abort();
			const message = error instanceof Error ? error.message : String(error);
			const gone = message.includes("omp screen: The question node is no longer available.") || message.includes("omp screen: The target surface is no longer available.");
			inFlight.current = gone; setPending(gone); setClosed(gone);
			if (!gone) setError(message);
			return;
		}
	};
	const actions: DialogActions = {
		disabled: !!disabled,
		draftKey: hookDraftKey(snapshot, target.surface.open.id, target.dialog),
		choose: index => answer(dialogAnswer(target.surface.open.id, target.dialog, { index })),
		text: text => answer(dialogAnswer(target.surface.open.id, target.dialog, { text })),
		cancel: () => answer(dialogAnswer(target.surface.open.id, target.dialog, { cancel: true })),
		optionDisabled: index => target.dialog.body.kind === "select" && !!target.dialog.body.options[index]?.disabled,
	};
	const label = snapshot.closing ? "hookClosing" : closed ? "hookClosed" : pending || status === "answering" ? "hookAnswering" : status === "ambiguous" ? "hookAmbiguous" : status === "settling" ? "hookSettling" : readOnly ? "hookViewOnly" : "hookReadOnly";
	const dialog = nativeDialog(target.dialog);
	return <Actions.Provider value={actions}>
		<Rise as="section" key={key} className="my-3" aria-label={t("ompDialog.aria")} aria-busy={pending || status === "answering" || status === "settling"}
			onKeyDown={event => { if (event.key === "Escape" && !disabled) { event.preventDefault(); event.stopPropagation(); void actions.cancel(); } }}>
			<div className={cardClass}>
				{(disabled || closed) && <p role="status" className="mb-3 text-sm text-fg-muted">{t(`palette:tsp.${label}`)}</p>}
				{error && <p role="alert" className="mb-3 whitespace-pre-wrap break-words text-sm text-err">{error}</p>}
				{dialog.kind === "select" ? <SelectBody session={session} dialog={dialog} /> : <TextBody session={session} dialog={dialog} />}
			</div>
		</Rise>
	</Actions.Provider>;
}

const selectIsTsp = (view: SessionView) => view.host?.transport === "tsp";

/** Public slot props and classic behavior stay unchanged. */
export function OmpDialogCard(props: ChatSlotProps) {
	const tsp = useVisualSelection(props.session.subscribe, props.session.getSnapshot, selectIsTsp);
	return tsp ? <TspDialogCard {...props} /> : <ClassicDialogCard {...props} />;
}
