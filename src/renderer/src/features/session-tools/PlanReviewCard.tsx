/**
 * DESIGN §4.9 Plan Review card: projects omp's semantic plan overlay and activates its option ids.
 */
import { CaretDown, Check, ClipboardText, PencilSimple, Plus, Trash } from "@phosphor-icons/react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { shallow } from "zustand/shallow";
import { Button, Card, Chip, cn, Expand, FadeIn, IconButton, Input, Menu, MenuContent, MenuItem, MenuTrigger, PresenceSwap, Rise, Segmented, Textarea } from "@/ui";
import { composerText, useComposerDrafts } from "../../chat/composer/drafts";
import type { ChatSlotProps } from "../../registry/slots";
import type { SessionView } from "../../state/session";
import { useVisualSelection } from "../../state/visualSnapshot";
import { Markdown } from "../../transcript/Markdown";
import { PlanChecklist } from "../panes/PlanChecklist";
import { acknowledgeAuto, autoAcknowledged, setApprovalMode } from "./approval";
import { reportFailure } from "./drive";
import { exitPlan } from "./plan";
import { formatPlanAnnotationsPrompt, type PlanAnnotation, splitPlanBlocks, usePlanAnnotations } from "./planAnnotations";
import type { PlanReviewScreen } from "./screen";
import { useTspPlanReview } from "./planReviewTsp";
import { usePresentationClaim } from "../../state/tsp/presentation-claims";
import { useApp } from "../../state/app";
import { planSliderEvent, type PlanAction, type TspPlanSave } from "@shared/tsp/plan-review";

const EMPTY_PLAN_NOTES: readonly PlanAnnotation[] = [];

/**
 * omp 18.22.0's "Save plan" prompt, answered inside the card: a file name (empty keeps omp's suggested name),
 * Cancel and Save copy. The review stays open beneath it.
 */
function SavePlanForm({ prompt, disabled, answer }: { prompt: TspPlanSave; disabled: boolean; answer(choice: { path: string } | "cancel"): Promise<void> }) {
	const { t } = useTranslation("session");
	const [path, setPath] = useState(prompt.text);
	const [busy, setBusy] = useState<"save" | "cancel" | null>(null);
	const run = async (kind: "save" | "cancel") => {
		if (busy || disabled) return;
		setBusy(kind);
		try { await answer(kind === "cancel" ? "cancel" : { path }); }
		catch (error) { reportFailure(error); }
		finally { setBusy(null); }
	};
	return (
		<form
			className="mt-4 border-t border-border px-4 py-3"
			aria-label={t("plan.saveCopy.title")}
			onSubmit={event => { event.preventDefault(); void run("save"); }}
			onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); void run("cancel"); } }}
		>
			<p className="text-sm font-medium text-fg">{t("plan.saveCopy.title")}</p>
			<p className="mt-1 text-sm text-fg-muted">{prompt.defaultPath ? t("plan.saveCopy.help", { name: prompt.defaultPath }) : t("plan.saveCopy.helpNoDefault")}</p>
			<div className="mt-3 flex flex-wrap items-end gap-2">
				<Input
					className="min-w-0 flex-1"
					label={t("plan.saveCopy.label")}
					placeholder={prompt.defaultPath ?? ""}
					spellCheck={false}
					autoFocus
					value={path}
					disabled={disabled || busy !== null}
					onChange={event => setPath(event.currentTarget.value)}
				/>
				<Button variant="ghost" disabled={disabled || busy !== null} loading={busy === "cancel"} onClick={() => void run("cancel")}>{t("plan.saveCopy.cancel")}</Button>
				<Button type="submit" variant="primary" disabled={disabled || busy !== null} loading={busy === "save"}>{t("plan.saveCopy.save")}</Button>
			</div>
		</form>
	);
}

function selectPlanReviewCard(view: SessionView) {
	return {
		working: view.working,
		percent: view.guest?.state?.contextUsage?.percent ?? 0,
	};
}

export function PlanReviewCard({ session }: ChatSlotProps) {
	const { t } = useTranslation("session");
	const { working, percent } = useVisualSelection(session.subscribe, session.getSnapshot, selectPlanReviewCard, shallow);
	const tsp = useTspPlanReview(session);
	const review: PlanReviewScreen | null = tsp.review ? {
		options: tsp.review.options,
		slider: tsp.review.slider ? { roles: tsp.review.slider.items.map(item => item.label), selected: tsp.review.slider.selected, model: tsp.review.slider.items[tsp.review.slider.selected]?.detail ?? null } : null,
	} : null;
	const [expanded, setExpanded] = useState(true);
	const [busy, setBusy] = useState<PlanAction | "discard" | null>(null);
	const [done, setDone] = useState<PlanAction | null>(null);
	const notes = usePlanAnnotations(state => state.byTab[session.tabId] ?? EMPTY_PLAN_NOTES);
	const [annotatingLine, setAnnotatingLine] = useState<number | null>(null);
	const [noteDraft, setNoteDraft] = useState("");
	const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
	const [editingNoteText, setEditingNoteText] = useState("");
	const open = review !== null;
	const covered = useApp(state => !!state.terminalTabId || !!state.sheet);
	const runExecuteRef = useRef<() => void>(() => {});
	usePresentationClaim(tsp.review && tsp.snapshot ? {
		hostId: tsp.snapshot.hostId, epoch: tsp.snapshot.epoch, surfaceId: tsp.review.sf, nodeId: tsp.review.id,
	} : null, !covered, true);
	const savePrompt = tsp.savePrompt;
	usePresentationClaim(savePrompt && tsp.snapshot ? {
		hostId: tsp.snapshot.hostId, epoch: tsp.snapshot.epoch, surfaceId: savePrompt.sf, nodeId: savePrompt.id,
	} : null, !covered, true);

	useEffect(() => { if (open) setDone(null); }, [open]);

	// The confirmation row stays until the approved run finishes (or briefly when nothing runs).
	useEffect(() => {
		if (!done || open) return;
		if (working) return;
		const timer = window.setTimeout(() => setDone(null), 8000);
		return () => window.clearTimeout(timer);
	}, [done, open, working]);

	if (!open && done) {
		return (
			<FadeIn role="status" className="flex items-center gap-2 py-2 text-sm text-fg-muted">
				<Check className="size-4 text-ok" aria-hidden />
				{t(`plan.done.${done}`)}
			</FadeIn>
		);
	}
	if (!review || !tsp.review) return null;
	const planText = tsp.review.body ?? null;
	const planBlocks = planText ? splitPlanBlocks(planText) : [];
	// While omp's Save prompt is open, only the prompt answers; the review's own choices wait.
	const unavailable = tsp.disabled || tsp.review.committed === true || savePrompt !== null;
	const listed = (action: PlanAction) => tsp.review?.options.some(option => option.action === action && !option.disabled) === true;
	// omp 18.22.0 lists Refine only while its own review has annotations or deleted sections; closing the review stands in for it.
	const offered = (action: PlanAction) => listed(action) || (action === "refine" && !!tsp.review?.cancelId);
	// omp 18.22.0 replaced Save and quit with Save, which names a file and keeps the review open.
	const saveAction: PlanAction = !listed("save") && listed("saveCopy") ? "saveCopy" : "save";

	const keepOffered = tsp.review.options.some(option => option.action === "keep") === true;
	const title = tsp.review.title || t("plan.untitled");
	const slider = review.slider && review.slider.roles.length > 1 ? review.slider : null;

	const saveNewNote = () => {
		if (annotatingLine === null || !noteDraft.trim()) return;
		usePlanAnnotations.getState().add(session.tabId, annotatingLine, noteDraft);
		setAnnotatingLine(null);
		setNoteDraft("");
	};

	const saveEditedNote = () => {
		if (!editingNoteId || !editingNoteText.trim()) return;
		usePlanAnnotations.getState().update(session.tabId, editingNoteId, editingNoteText);
		setEditingNoteId(null);
		setEditingNoteText("");
	};

	const handleNoteKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>, onSave: () => void, onCancel: () => void) => {
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			onCancel();
			return;
		}
		if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			onSave();
		}
	};

	const act = async (action: PlanAction, before?: () => Promise<void>) => {
		if (busy || unavailable || !offered(action) || !tsp.review) return;
		setBusy(action);
		try {
			const feedbackNotes = action === "refine" && notes.length > 0
				? formatPlanAnnotationsPrompt(
					notes,
					t("planNotes.promptIntro"),
					(line, text) => t("planNotes.promptLine", { line, text }),
				)
				: undefined;
			const refineDraft = feedbackNotes ?? t("plan.refinePrefix");
			await before?.();
			const resolvedVia = await tsp.choose(tsp.review, action, feedbackNotes);
			if (action === "refine") {
				tsp.assertCurrent();
				if (notes.length > 0) usePlanAnnotations.getState().clear(session.tabId);
				if (resolvedVia !== "native") {
					const existing = composerText(useComposerDrafts.getState(), session.tabId);
					const nextDraft = existing.trim().length > 0
						? (existing.includes(refineDraft) ? existing : `${existing.replace(/\s+$/, "")}\n\n${refineDraft}`)
						: refineDraft;
					useComposerDrafts.getState().setDraft(session.tabId, nextDraft);
					useComposerDrafts.getState().focus(session.tabId);
				}
			}
			setDone(action === "save" || action === "saveCopy" ? null : action);
		} catch (error) {
			reportFailure(error);
		} finally {
			setBusy(null);
		}
	};
	runExecuteRef.current = () => {
		void act("execute");
	};

	// "Discard plan": close the review, then leave plan mode (the draft file stays in the session folder).
	const discard = async () => {
		if (busy || unavailable || !tsp.review) return;
		setBusy("discard");
		try {
			await tsp.choose(tsp.review, "discard");
			tsp.assertCurrent();
			await exitPlan(session);
		} catch (error) {
			reportFailure(error);
		} finally {
			setBusy(null);
		}
	};

	return (
		<Rise as="section" className="my-3" aria-label={t("plan.aria")}>
			<Card padding="none" className="overflow-hidden">
				<div className="flex items-start gap-3 px-4 pt-4">
					<ClipboardText className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
					<div className="min-w-0 flex-1">
						<h3 className="text-base font-semibold text-fg">{title}</h3>
						<p className="mt-1 text-sm text-fg-muted" role={tsp.review.committed ? "status" : undefined}>{t(tsp.review.committed ? "plan.applying" : "plan.waiting")}</p>
					</div>
					<Button
						size="sm"
						variant="ghost"
						aria-expanded={expanded}
						iconRight={<CaretDown className={cn("transition-transform duration-(--dur) ease-(--ease-out)", expanded && "rotate-180")} />}
						onClick={() => setExpanded(value => !value)}
					>
						{expanded ? t("plan.hide") : t("plan.show")}
					</Button>
				</div>
				<Expand open={expanded}>
					<div className="mt-3 max-h-96 overflow-y-auto border-t border-border px-4 py-3 text-md">
						<PresenceSwap swapKey={planText ? "plan" : "missing"}>
							{planText ? (
								<>
									<PlanChecklist text={planText} className="mb-3" />
									<div className="space-y-1">
										{planBlocks.map(block => {
											const blockNotes = notes.filter(note => note.line >= block.startLine && note.line <= block.endLine);
											const editingHere = annotatingLine === block.startLine;
											return (
												<div key={block.key} className="space-y-1.5">
													<div className="group flex items-start gap-2">
														<button
															type="button"
															disabled={!!busy || unavailable}
															aria-label={t("planNotes.annotateLine", { line: block.startLine })}
															title={t("planNotes.annotateLine", { line: block.startLine })}
															onClick={() => {
																setEditingNoteId(null);
																setAnnotatingLine(current => current === block.startLine ? null : block.startLine);
																setNoteDraft("");
															}}
															className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-fg-faint opacity-60 transition-opacity hover:bg-hover hover:text-fg hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-30"
														>
															<Plus className="size-3.5" aria-hidden />
														</button>
														<div className="min-w-0 flex-1">
															<Markdown text={block.text} />
														</div>
													</div>
													{blockNotes.map(note => (
														<div key={note.id} className="ml-7 rounded-sm border border-border bg-panel p-2 text-sm">
															{editingNoteId === note.id ? (
																<div className="space-y-2">
																	<Textarea
																		rows={2}
																		autoFocus
																		value={editingNoteText}
																		aria-label={t("planNotes.lineLabel", { line: note.line })}
																		placeholder={t("planNotes.placeholder")}
																		onChange={event => setEditingNoteText(event.target.value)}
																		onKeyDown={event => handleNoteKeyDown(event, saveEditedNote, () => setEditingNoteId(null))}
																	/>
																	<div className="flex items-center justify-between gap-2">
																		<span className="text-xs text-fg-muted">{t("planNotes.hint")}</span>
																		<div className="flex items-center gap-1.5">
																			<Button size="sm" variant="ghost" onClick={() => setEditingNoteId(null)}>{t("planNotes.cancel")}</Button>
																			<Button size="sm" variant="primary" disabled={!editingNoteText.trim()} onClick={saveEditedNote}>{t("planNotes.save")}</Button>
																		</div>
																	</div>
																</div>
															) : (
																<div className="flex items-start justify-between gap-2">
																	<p className="min-w-0 flex-1 whitespace-pre-wrap text-fg">{note.text}</p>
																	<div className="flex shrink-0 items-center gap-1">
																		<IconButton
																			size="sm"
																			label={t("planNotes.edit")}
																			icon={<PencilSimple />}
																			onClick={() => {
																				setAnnotatingLine(null);
																				setEditingNoteId(note.id);
																				setEditingNoteText(note.text);
																			}}
																		/>
																		<IconButton
																			size="sm"
																			label={t("planNotes.delete")}
																			icon={<Trash />}
																			onClick={() => usePlanAnnotations.getState().remove(session.tabId, note.id)}
																		/>
																	</div>
																</div>
															)}
														</div>
													))}
													{editingHere && (
														<div className="ml-7 space-y-2 rounded-sm border border-border bg-panel p-2">
															<Textarea
																rows={2}
																autoFocus
																value={noteDraft}
																aria-label={t("planNotes.annotateLine", { line: block.startLine })}
																placeholder={t("planNotes.placeholder")}
																onChange={event => setNoteDraft(event.target.value)}
																onKeyDown={event => handleNoteKeyDown(event, saveNewNote, () => { setAnnotatingLine(null); setNoteDraft(""); })}
															/>
															<div className="flex items-center justify-between gap-2">
																<span className="text-xs text-fg-muted">{t("planNotes.hint")}</span>
																<div className="flex items-center gap-1.5">
																	<Button size="sm" variant="ghost" onClick={() => { setAnnotatingLine(null); setNoteDraft(""); }}>
																		{t("planNotes.cancel")}
																	</Button>
																	<Button size="sm" variant="primary" disabled={!noteDraft.trim()} onClick={saveNewNote}>
																		{t("planNotes.add")}
																	</Button>
																</div>
															</div>
														</div>
													)}
												</div>
											);
										})}
									</div>
								</>
							) : (
								<p className="text-sm text-fg-muted">{t("plan.missing")}</p>
							)}
						</PresenceSwap>
					</div>
				</Expand>
				{notes.length > 0 && (
					<div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-inset px-4 py-2 text-sm">
						<span className="text-fg-muted">{t("planNotes.count", { count: notes.length })}</span>
						<div className="flex items-center gap-2">
							<Button size="sm" variant="ghost" disabled={!!busy} onClick={() => usePlanAnnotations.getState().clear(session.tabId)}>
								{t("planNotes.clear")}
							</Button>
							<Button size="sm" variant="secondary" disabled={!!busy || unavailable || !offered("refine")} loading={busy === "refine"} onClick={() => void act("refine")}>
								{t("planNotes.sendToRefine")}
							</Button>
						</div>
					</div>
				)}
				<Expand open={slider !== null}>
					{slider && (
						<div className="mx-4 mt-3 flex flex-wrap items-center gap-2">
							<span className="text-sm text-fg-muted">{t("plan.continueWith")}</span>
							<Segmented
								size="sm"
								aria-label={t("plan.continueWith")}
								value={slider.roles[slider.selected] ?? ""}
								options={slider.roles.map(role => ({ value: role, label: role }))}
								disabled={!!busy || unavailable}
								onValueChange={role => {
									const index = slider.roles.indexOf(role);
									if (tsp.review?.slider) void tsp.send(planSliderEvent(tsp.review, index)).catch(reportFailure);
								}}
							/>
							{slider.model && <span className="text-sm text-fg-faint">{slider.model}</span>}
						</div>
					)}
				</Expand>
				{savePrompt ? (
					<SavePlanForm key={savePrompt.id} prompt={savePrompt} disabled={tsp.disabled} answer={choice => tsp.answerSave(savePrompt, choice)} />
				) : (
				<div className="mt-4 flex flex-wrap items-center gap-2 border-t border-border px-4 py-3">
					<Button variant="primary" disabled={!!busy || unavailable || !offered("execute")} loading={busy === "execute"} onClick={() => void act("execute")}>
						{t("plan.actions.execute")}
					</Button>
					<Button variant="secondary" disabled={!!busy || unavailable || !offered("compact")} loading={busy === "compact"} onClick={() => void act("compact")}>
						{t("plan.actions.compact")}
						{percent >= 60 && (
							<Chip tone="ok" className="ml-1 h-5">
								{t("plan.freesContext")}
							</Chip>
						)}
					</Button>
					<Menu>
						<MenuTrigger asChild>
							<Button variant="ghost" disabled={!!busy || unavailable} iconRight={<CaretDown />} loading={busy === "refine" || busy === "keep" || busy === "discard"}>
								{t("plan.actions.more")}
							</Button>
						</MenuTrigger>
						<MenuContent className="w-72">
							<MenuItem disabled={!offered("refine")} onSelect={() => void act("refine")}>{t("plan.actions.refine")}</MenuItem>
							{keepOffered && <MenuItem disabled={!offered("keep")} onSelect={() => void act("keep")}>{t("plan.actions.keep")}</MenuItem>}
							<MenuItem
								disabled={!offered("execute")}
								onSelect={() => {
									if (!autoAcknowledged()) {
										useApp.getState().openSheet("session-auto-confirm", {
											cwd: session.projectPath,
											onConfirmed: () => runExecuteRef.current(),
										});
										return;
									}
									void act("execute", async () => {
										acknowledgeAuto();
										await setApprovalMode(session.projectPath, "yolo");
									});
								}}
							>
								{t("plan.actions.auto")}
							</MenuItem>
							<MenuItem danger onSelect={() => void discard()}>
								{t("plan.actions.discard")}
							</MenuItem>
						</MenuContent>
					</Menu>
					<span className="flex-1" />
					<Button variant="ghost" disabled={!offered(saveAction) || !!busy || unavailable} loading={busy === saveAction} onClick={() => void act(saveAction)}>
						{t(`plan.actions.${saveAction}`)}
					</Button>
				</div>
				)}
			</Card>
		</Rise>
	);
}
