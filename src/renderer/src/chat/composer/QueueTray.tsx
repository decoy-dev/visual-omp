/**
 * Messages waiting for omp to finish its current reply (DESIGN §3.6), in a tray tucked on top of the
 * composer card so they read as the next things omp gets: send one now (steers the running turn), edit
 * its text inline, remove it, or drag rows to change the order. A message with images carries a chip
 * with their count, and its images go with it. Shows at most three rows; the rest collapse into
 * "N more". The tray also carries the chip that points at an unanswered omp question, and the notice
 * with "Restart omp" while omp's message box may still hold a failed message's images.
 */
import { ArrowCounterClockwise, Clock, DotsSixVertical, Hourglass, ImageSquare, PaperPlaneRight, PencilSimple, Question, Warning, X } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import { type DragEvent, type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isResumeDeclined } from "../../registry/guards";
import { useNow } from "../../shell/hooks";
import { EMPTY_SCHEDULED_PROMPTS, formatScheduledDue, type ScheduledPrompt, scheduledPromptsStateForDisplay } from "../../state/scheduledPrompts";
import type { QueuedMessage, SessionController } from "../../state/session";
import { Button, Chip, cn, duration, ease, Expand, IconButton, PulseDot, releaseScrollFollow, spring, toast, useMotionReduced } from "../../ui";

const VISIBLE_ROWS = 3;

interface QueueTrayProps {
	session: SessionController;
	queue: readonly QueuedMessage[];
	/** Messages marked "Send now" that are waiting for omp's next step to record them in the transcript. */
	sendingNow?: readonly QueuedMessage[];
	/** Active `/schedule` prompts recorded by omp in this chat (bounded preview). */
	scheduled?: readonly ScheduledPrompt[];
	/** Full count of active `/schedule` prompts in omp before snapshot truncation. */
	scheduledTotal?: number;
	readOnly?: boolean;
	/** Pending omp question (reqId) not yet answered. */
	questionId: number | null;
	askWaiting?: boolean;
	/** Form layout leaves with its paired native node, without a second collapse animation. */
	formQuestion?: boolean;
	sendBlocked?: boolean;
	scheduleCancelBlocked?: boolean;
	/** omp may still hold rejected text or images (`SessionView.strandedImages`). */
	strandedImages: boolean;
}

/** Mounted only while scheduled prompts are visible, so idle chats run no countdown interval. */
function ScheduledSection({
	session,
	scheduled,
	shownCount,
	omitted,
	readOnly,
	cancelDisabled,
	hasBelow,
	onEmptyExit,
}: {
	session: SessionController;
	scheduled: readonly ScheduledPrompt[];
	shownCount: number;
	omitted: number;
	readOnly: boolean;
	cancelDisabled: boolean;
	hasBelow: boolean;
	onEmptyExit: () => void;
}) {
	const { t } = useTranslation("composer");
	const now = useNow(15_000);
	const [expanded, setExpanded] = useState(false);
	const [cancelling, setCancelling] = useState<ReadonlySet<number>>(() => new Set());
	const mountedRef = useRef(true);
	useEffect(() => {
		setCancelling(new Set());
	}, [session]);
	useEffect(() => {
		mountedRef.current = true;
		return () => { mountedRef.current = false; };
	}, []);
	const dueLabels = useMemo(
		() => ({
			dueNow: t("scheduled.dueNow"),
			dueIn: (durationText: string, clock: string) => t("scheduled.dueIn", { duration: durationText, clock }),
		}),
		[t],
	);
	const rows = expanded ? scheduled : scheduled.slice(0, VISIBLE_ROWS);
	const hidden = scheduled.length - rows.length;

	const cancelPrompt = (item: ScheduledPrompt) => {
		if (cancelling.has(item.id)) return;
		const before = session.getSnapshot();
		const expectedHostId = before.host?.hostId ?? null;
		const expectedGeneration = before.host?.generation ?? null;
		const expectedSessionId = before.host?.sessionId ?? before.guest?.header?.id ?? before.history?.header?.id ?? null;
		setCancelling(current => new Set(current).add(item.id));
		session.command(`/schedule cancel ${item.id}`, () => {
			// Recheck host, room generation, session identity and exact prompt inside serialized submission
			// so a session switch while queued can never cancel a different prompt that reuses the same numeric id.
			const current = session.getSnapshot();
			const currentSessionId = current.host?.sessionId ?? current.guest?.header?.id ?? current.history?.header?.id ?? null;
			if (
				current.readOnly
				|| !current.host
				|| current.host.phase === "exited"
				|| current.mode === "exited"
				|| (expectedHostId !== null && current.host.hostId !== expectedHostId)
				|| (expectedGeneration !== null && current.host.generation !== expectedGeneration)
				|| (expectedSessionId !== null && currentSessionId !== expectedSessionId)
			) {
				throw new Error(t("scheduled.sessionChanged"));
			}
			const stillPresent = scheduledPromptsStateForDisplay(current).prompts.some(
				entry => entry.id === item.id && entry.text === item.text && entry.dueAt === item.dueAt && entry.createdAt === item.createdAt,
			);
			if (!stillPresent) {
				throw new Error(t("scheduled.alreadyGone"));
			}
		}).catch((error: unknown) => {
			if (!isResumeDeclined(error)) {
				toast({
					tone: "err",
					message: t("scheduled.cancelFailed"),
					description: error instanceof Error ? error.message : String(error),
				});
			}
		}).finally(() => {
			if (!mountedRef.current) return;
			setCancelling(current => {
				if (!current.has(item.id)) return current;
				const next = new Set(current);
				next.delete(item.id);
				return next;
			});
		});
	};

	const reducedMotion = useMotionReduced();
	let scheduledLayoutKey = "";
	for (const item of rows) scheduledLayoutKey += `${item.id}\0`;
	return (
		<section aria-label={t("scheduled.label", { count: shownCount })} data-scheduled-tray className={cn("p-menu", hasBelow && "pb-0")}>
			<p className="flex items-center gap-1.5 px-1.5 pb-1 text-xs font-medium text-fg-muted">
				<Clock className="size-3 text-fg-faint" aria-hidden />
				{t(readOnly ? "scheduled.readOnlyTitle" : "scheduled.title", { count: shownCount })}
			</p>
			<ol className="relative flex flex-col gap-0.5">
				<AnimatePresence
					initial={false}
					mode="popLayout"
					onExitComplete={onEmptyExit}
				>
					{rows.map(item => (
						<motion.li
							key={item.id}
							data-scheduled-prompt={item.id}
							layout={reducedMotion ? false : "position"}
							layoutDependency={scheduledLayoutKey}
							initial={{ opacity: 0, y: 6 }}
							animate={{ opacity: 1, y: 0 }}
							exit={{ opacity: 0, x: 12, transition: { duration: duration.fast, ease: "easeIn" } }}
							transition={{ layout: spring.gentle, y: spring.gentle, opacity: { duration: duration.base, ease: ease.outQuart } }}
						>
							<div className="relative flex h-8 items-center gap-2 rounded-sm bg-panel pr-1 pl-2.5 text-sm shadow-(--shadow-card)">
								<span className="min-w-0 flex-1 truncate text-fg" title={item.text}>
									{item.text}
								</span>
								<span className="shrink-0 text-xs text-fg-muted tabular-nums">
									{formatScheduledDue(item.dueAt, now, dueLabels)}
								</span>
								{!readOnly && (
									<IconButton
										size="sm"
										label={t("scheduled.cancel")}
										icon={<X />}
										disabled={cancelDisabled || cancelling.has(item.id)}
										onClick={() => cancelPrompt(item)}
									/>
								)}
							</div>
						</motion.li>
					))}
				</AnimatePresence>
			</ol>
			{(hidden > 0 || expanded) && scheduled.length > VISIBLE_ROWS && (
				<button
					type="button"
					onClick={() => setExpanded(value => !value)}
					className="mt-1 ml-2.5 rounded-sm px-1 text-xs font-medium text-fg-muted outline-none hover:text-fg focus-visible:outline-2 focus-visible:outline-ring"
				>
					{expanded ? t("queue.less") : t("queue.more", { count: hidden })}
				</button>
			)}
			{omitted > 0 && (
				<p data-scheduled-omitted className="mt-1 px-2.5 text-xs text-fg-faint">
					{t("scheduled.omitted", { count: omitted })}
				</p>
			)}
		</section>
	);
}

/** Bring the question card into view and put focus on its first control. */
function revealQuestion(reqId: number, reduced: boolean): void {
	const card =
		document.querySelector<HTMLElement>(`[data-question-card="${reqId}"]`) ??
		document.querySelector<HTMLElement>("[data-question-card]");
	if (!card) return;
	releaseScrollFollow(card);
	card.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "smooth" });
	card.querySelector<HTMLElement>("button, [tabindex='0'], textarea, input")?.focus({ preventScroll: true });
}

/**
 * The tray stays mounted in the composer and opens or closes itself. After the last queued message leaves, the
 * section is held open until that row's exit animation finishes, then collapses.
 */
export function QueueTray({ session, queue, sendingNow = [], scheduled = EMPTY_SCHEDULED_PROMPTS, scheduledTotal, readOnly = false, questionId, askWaiting = false, formQuestion = false, sendBlocked = false, scheduleCancelBlocked = false, strandedImages }: QueueTrayProps) {
	const { t } = useTranslation("composer");
	const [expanded, setExpanded] = useState(false);
	const [sendingExpanded, setSendingExpanded] = useState(false);
	const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
	const [dragId, setDragId] = useState<string | null>(null);
	const [dropIndex, setDropIndex] = useState<number | null>(null);
	const reducedMotion = useMotionReduced();
	const previousForm = useRef(formQuestion);
	const formDeparture = previousForm.current && !formQuestion && questionId === null;
	useLayoutEffect(() => { previousForm.current = formQuestion; }, [formQuestion]);
	// Held open while rows are still leaving; the last visible count labels the section during that exit.
	const [held, setHeld] = useState(queue.length > 0);
	if (queue.length > 0 && !held) setHeld(true);
	const queueLength = useRef(queue.length);
	queueLength.current = queue.length;
	const shownCount = useRef(queue.length);
	if (queue.length > 0) shownCount.current = queue.length;
	const count = shownCount.current;
	const [sendingHeld, setSendingHeld] = useState(sendingNow.length > 0);
	if (sendingNow.length > 0 && !sendingHeld) setSendingHeld(true);
	const sendingLength = useRef(sendingNow.length);
	sendingLength.current = sendingNow.length;
	const shownSendingCount = useRef(sendingNow.length);
	if (sendingNow.length > 0) shownSendingCount.current = sendingNow.length;
	const sendingCount = shownSendingCount.current;
	const effectiveScheduledTotal = Math.max(scheduled.length, scheduledTotal ?? scheduled.length);
	const liveScheduledOmitted = Math.max(0, effectiveScheduledTotal - scheduled.length);
	const [scheduledHeld, setScheduledHeld] = useState(effectiveScheduledTotal > 0);
	if (effectiveScheduledTotal > 0 && !scheduledHeld) setScheduledHeld(true);
	const scheduledLength = useRef(effectiveScheduledTotal);
	scheduledLength.current = effectiveScheduledTotal;
	const shownScheduledCount = useRef(effectiveScheduledTotal);
	const shownScheduledOmitted = useRef(liveScheduledOmitted);
	if (effectiveScheduledTotal > 0) {
		shownScheduledCount.current = effectiveScheduledTotal;
		shownScheduledOmitted.current = liveScheduledOmitted;
	}
	const scheduledCount = shownScheduledCount.current;
	const scheduledOmitted = shownScheduledOmitted.current;
	const scheduledRowCount = useRef(scheduled.length);
	scheduledRowCount.current = scheduled.length;
	const hadScheduledRows = useRef(scheduled.length > 0);
	useEffect(() => {
		if (scheduled.length > 0) {
			hadScheduledRows.current = true;
			return;
		}
		if (effectiveScheduledTotal === 0 && scheduledHeld && !hadScheduledRows.current) {
			setScheduledHeld(false);
		}
	}, [effectiveScheduledTotal, scheduled.length, scheduledHeld]);
	const rows = expanded ? queue : queue.slice(0, VISIBLE_ROWS);
	const hidden = queue.length - rows.length;
	const sendingRows = sendingExpanded ? sendingNow : sendingNow.slice(0, VISIBLE_ROWS);
	const sendingHidden = sendingNow.length - sendingRows.length;
	// "Restart omp" stays disabled from the click until the restart clears the hold, or fails.
	const [restarting, setRestarting] = useState(false);
	if (restarting && !strandedImages) setRestarting(false);

	const restart = () => {
		setRestarting(true);
		session.restart().catch((error: unknown) => {
			setRestarting(false);
			if (!isResumeDeclined(error)) toast({ tone: "err", message: t("queue.restartFailed"), description: error instanceof Error ? error.message : String(error) });
		});
	};

	const commitEdit = () => {
		if (!editing) return;
		const text = editing.text.trim();
		// Clearing the text of a message with images keeps the images queued on their own.
		const images = queue.find(item => item.id === editing.id)?.images.length ?? 0;
		if (text || images > 0) session.editQueued(editing.id, text);
		else session.removeQueued(editing.id);
		setEditing(null);
	};

	const onEditKey = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key === "Enter" && !event.nativeEvent.isComposing) {
			event.preventDefault();
			commitEdit();
		} else if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			setEditing(null);
		}
	};

	const onDragOver = (event: DragEvent<HTMLDivElement>, index: number) => {
		if (!dragId) return;
		event.preventDefault();
		event.stopPropagation();
		event.dataTransfer.dropEffect = "move";
		const box = event.currentTarget.getBoundingClientRect();
		setDropIndex(event.clientY > box.top + box.height / 2 ? index + 1 : index);
	};

	const onDrop = (event: DragEvent<HTMLDivElement>) => {
		if (!dragId || dropIndex === null) return;
		event.preventDefault();
		event.stopPropagation();
		const from = queue.findIndex(item => item.id === dragId);
		session.moveQueued(dragId, from < dropIndex ? dropIndex - 1 : dropIndex);
		setDragId(null);
		setDropIndex(null);
	};

	return (
		<Expand open={held || sendingHeld || scheduledHeld || questionId !== null || strandedImages} instant={formDeparture && !held && !sendingHeld && !scheduledHeld && !strandedImages}>
			<div className="mx-3 rounded-t-lg border border-b-0 border-border-strong bg-inset">
			<Expand open={questionId !== null} instant={formDeparture}>
				<div className="flex flex-wrap items-center gap-2 px-3 pt-2 pb-1.5">
					<button
						type="button"
						onClick={() => {
							if (questionId !== null) revealQuestion(questionId, reducedMotion);
						}}
						className="inline-flex h-6 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-accent-muted px-2.5 text-xs font-semibold text-accent outline-none transition-colors duration-(--dur-fast) hover:bg-selected focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
					>
						<Question weight="bold" className="size-3" aria-hidden />
						{t("question.chip")}
					</button>
					<span data-question-hint className="text-xs text-fg-faint">{t(askWaiting ? "question.askHint" : "question.hint")}</span>
				</div>
			</Expand>
			<Expand open={strandedImages}>
				<div role="status" className="flex items-center gap-2 px-3 pt-2 pb-1.5">
					<Warning weight="fill" className="size-3.5 shrink-0 text-warn" aria-hidden />
					<p className="min-w-0 flex-1 text-xs text-fg-muted">{t("queue.stranded")}</p>
					<Button
						size="sm"
						variant="secondary"
						icon={<ArrowCounterClockwise />}
						className="h-6 shrink-0 px-2"
						disabled={restarting}
						onClick={restart}
					>
						{t("queue.restart")}
					</Button>
				</div>
			</Expand>
			<Expand open={scheduledHeld}>
				<ScheduledSection
					session={session}
					scheduled={scheduled}
					shownCount={scheduledCount}
					omitted={scheduledOmitted}
					readOnly={readOnly}
					cancelDisabled={strandedImages || scheduleCancelBlocked || questionId !== null || askWaiting}
					hasBelow={sendingHeld || held}
					onEmptyExit={() => {
						if (scheduledRowCount.current === 0) hadScheduledRows.current = false;
						if (scheduledLength.current === 0) setScheduledHeld(false);
					}}
				/>
			</Expand>
			<Expand open={sendingHeld}>
				<section aria-label={t("queue.sendingNowLabel", { count: sendingCount })} className={cn("p-menu", held && "pb-0")}>
					<p className="flex items-center gap-1.5 px-1.5 pb-1 text-xs font-medium text-fg-muted">
						<PaperPlaneRight className="size-3 text-accent" aria-hidden />
						{t("queue.sendingNowTitle", { count: sendingCount })}
					</p>
					<ol className="relative flex flex-col gap-0.5">
						<AnimatePresence
							initial={false}
							mode="popLayout"
							onExitComplete={() => {
								if (sendingLength.current === 0) setSendingHeld(false);
							}}
						>
							{(() => {
								let sendingLayoutKey = "";
								for (const item of sendingRows) sendingLayoutKey += `${item.id}\0`;
								return sendingRows.map(item => (
									<motion.li
										key={item.id}
										layout={reducedMotion ? false : "position"}
										layoutDependency={sendingLayoutKey}
										initial={{ opacity: 0, y: 6 }}
										animate={{ opacity: 1, y: 0 }}
										exit={{ opacity: 0, x: 12, transition: { duration: duration.fast, ease: "easeIn" } }}
										transition={{ layout: spring.gentle, y: spring.gentle, opacity: { duration: duration.base, ease: ease.outQuart } }}
									>
									<div className="relative flex h-8 items-center gap-1 rounded-sm bg-panel pr-2 text-sm shadow-(--shadow-card)">
										<span className="inline-flex h-8 w-6 shrink-0 items-center justify-center">
											<PulseDot />
										</span>
										{item.images.length > 0 && (
											<Chip icon={<ImageSquare />} title={item.images.map(image => image.name).join("\n")} className="h-5 px-2">
												<span className="@max-[28rem]/composer:sr-only">{t("queue.images", { count: item.images.length })}</span>
												<span aria-hidden className="hidden @max-[28rem]/composer:inline">
													{item.images.length}
												</span>
											</Chip>
										)}
										<span className="min-w-0 flex-1 truncate text-fg" title={item.text}>
											{item.text}
										</span>
										<span className="shrink-0 text-xs font-medium text-accent">{t("queue.sendingNowBadge")}</span>
									</div>
								</motion.li>
								));
							})()}
						</AnimatePresence>
					</ol>
					{(sendingHidden > 0 || sendingExpanded) && sendingNow.length > VISIBLE_ROWS && (
						<button
							type="button"
							onClick={() => setSendingExpanded(value => !value)}
							className="mt-1 ml-7 rounded-sm px-1 text-xs font-medium text-fg-muted outline-none hover:text-fg focus-visible:outline-2 focus-visible:outline-ring"
						>
							{sendingExpanded ? t("queue.less") : t("queue.more", { count: sendingHidden })}
						</button>
					)}
				</section>
			</Expand>
			<Expand open={held}>
				<section aria-label={t("queue.label", { count })} className="p-menu">
					<p className="flex items-center gap-1.5 px-1.5 pb-1 text-xs font-medium text-fg-muted">
						<Hourglass className="size-3 text-fg-faint" aria-hidden />
						{queue.some(item => item.error) ? t("queue.failedTitle") : t("queue.title", { count })}
					</p>
					<ol className="relative flex flex-col gap-0.5">
						<AnimatePresence
							initial={false}
							mode="popLayout"
							onExitComplete={() => {
								if (queueLength.current === 0) setHeld(false);
							}}
						>
							{(() => {
								let queueLayoutKey = "";
								for (const item of rows) queueLayoutKey += `${item.id}\0${item.error ? "1" : "0"}\0${editing?.id === item.id ? "1" : "0"}\0`;
								return rows.map((item, index) => (
									// Motion owns the li (enter, leave, reorder); the inner div keeps native drag and drop.
									<motion.li
										key={item.id}
										layout={reducedMotion ? false : "position"}
										layoutDependency={queueLayoutKey}
										initial={{ opacity: 0, y: 6 }}
										animate={{ opacity: 1, y: 0 }}
										exit={{ opacity: 0, x: 12, transition: { duration: duration.fast, ease: "easeIn" } }}
										transition={{ layout: spring.gentle, y: spring.gentle, opacity: { duration: duration.base, ease: ease.outQuart } }}
									>
									<div
										draggable={editing?.id !== item.id}
										onDragStart={event => {
											setDragId(item.id);
											event.dataTransfer.effectAllowed = "move";
											event.dataTransfer.setData("application/x-vomp-queue", item.id);
										}}
										onDragEnd={() => {
											setDragId(null);
											setDropIndex(null);
										}}
										onDragOver={event => onDragOver(event, index)}
										onDrop={onDrop}
										className={cn(
											"group relative flex h-8 items-center gap-1 rounded-sm bg-panel pr-1 text-sm shadow-(--shadow-card) transition-opacity duration-(--dur-fast)",
											dragId === item.id && "opacity-50",
											dropIndex === index && dragId && "before:absolute before:-top-px before:inset-x-1 before:h-0.5 before:rounded-full before:bg-accent",
											dropIndex === index + 1 && index === rows.length - 1 && dragId &&
												"after:absolute after:-bottom-px after:inset-x-1 after:h-0.5 after:rounded-full after:bg-accent",
										)}
									>
										<button
											type="button"
											aria-label={t("queue.reorder", { position: index + 1, count: queue.length })}
											title={t("queue.dragHint")}
											onKeyDown={event => {
												if (event.key === "ArrowUp" && index > 0) {
													event.preventDefault();
													session.moveQueued(item.id, index - 1);
												} else if (event.key === "ArrowDown" && index < queue.length - 1) {
													event.preventDefault();
													session.moveQueued(item.id, index + 1);
												}
											}}
											className="inline-flex h-8 w-6 shrink-0 cursor-grab items-center justify-center rounded-sm text-fg-faint outline-none hover:text-fg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring active:cursor-grabbing"
										>
											<DotsSixVertical weight="bold" className="size-3.5" aria-hidden />
										</button>
										{item.images.length > 0 && (
											// A narrow composer shows only the count, so the message text keeps some room.
											<Chip icon={<ImageSquare />} title={item.images.map(image => image.name).join("\n")} className="h-5 px-2">
												<span className="@max-[28rem]/composer:sr-only">{t("queue.images", { count: item.images.length })}</span>
												<span aria-hidden className="hidden @max-[28rem]/composer:inline">
													{item.images.length}
												</span>
											</Chip>
										)}
										{editing?.id === item.id ? (
											<input
												// biome-ignore lint/a11y/noAutofocus: inline edit opens on explicit user action.
												autoFocus
												aria-label={t("queue.editLabel")}
												value={editing.text}
												onChange={event => setEditing({ id: item.id, text: event.target.value })}
												onKeyDown={onEditKey}
												onBlur={commitEdit}
												className="h-6 min-w-0 flex-1 rounded-sm border border-ring bg-panel px-2 text-sm text-fg outline-none"
											/>
										) : (
											<span className="min-w-0 flex-1 truncate text-fg" title={item.text}>
												{item.text}
											</span>
										)}
										<Button
											size="sm"
											variant="ghost"
											icon={<PaperPlaneRight />}
											className="h-6 px-2 text-accent"
											title={t("queue.sendNowTip")}
											// A stranded image or a guarded omp dialog keeps the queued message intact.
											disabled={strandedImages || sendBlocked}
											onClick={() =>
												session.sendNow(item.id).catch((error: unknown) =>
													toast({
														tone: "err",
														message: t("queue.sendFailed"),
														description: error instanceof Error ? error.message : String(error),
													}),
												)
											}
										>
											{/* A narrow composer keeps only the icon, so the message text keeps its width. */}
											<span className="@max-[28rem]/composer:sr-only">{t("queue.sendNow")}</span>
										</Button>
										<IconButton
											size="sm"
											label={t("queue.edit")}
											icon={<PencilSimple />}
											onClick={() => setEditing({ id: item.id, text: item.text })}
										/>
										<IconButton
											size="sm"
											label={t("queue.remove")}
											icon={<X />}
											onClick={() => session.removeQueued(item.id)}
										/>
									</div>
									{item.error && <p role="status" className="px-2 py-1 text-xs whitespace-pre-wrap text-err [overflow-wrap:anywhere]">{item.error}</p>}
								</motion.li>
								));
							})()}
						</AnimatePresence>
					</ol>
					{(hidden > 0 || expanded) && queue.length > VISIBLE_ROWS && (
						<button
							type="button"
							onClick={() => setExpanded(value => !value)}
							className="mt-1 ml-7 rounded-sm px-1 text-xs font-medium text-fg-muted outline-none hover:text-fg focus-visible:outline-2 focus-visible:outline-ring"
						>
							{expanded ? t("queue.less") : t("queue.more", { count: hidden })}
						</button>
					)}
				</section>
			</Expand>
			</div>
		</Expand>
	);
}
