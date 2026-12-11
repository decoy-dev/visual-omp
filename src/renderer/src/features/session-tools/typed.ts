/**
 * Slash commands the app passes through to omp (treatment R in docs/COMMANDS.md): watches TSP
 * document readiness and scoped semantic command outcomes. Unrecognized command feedback remains
 * in transcript notices, and OverlayWatcher opens the semantic screen when requested.
 */
import { commandOutcomeSpec } from "@shared/tsp/command-result";
import type { TspCommandNoticeReservation } from "../../state/tsp/notices";
import { screenActivity } from "../../state/tsp/screen-activity";
import { displayedEntries } from "../../chat/branch";
import { type SessionController, setSlashDelivery } from "../../state/session";
import { OmpBusyError, readyEditor, reportFailure, TspEditorWatch } from "./drive";
import { addTspCommandResult, mainCommandFeedback, roomKey } from "./results";
import { routeSlash } from "./slash";
import { startCommandPanels } from "./command-panels";

/** The chat's running watch, ended by the next command typed into the same omp. */
const watches = new WeakMap<SessionController, { supersede: () => void }>();
/** The chat's latest typing, so concurrent sends type one at a time. */
const typing = new WeakMap<SessionController, Promise<unknown>>();

async function editorBack(session: SessionController): Promise<void> {
	const watch = new TspEditorWatch(session);
	try { await watch.back(); }
	finally { watch.dispose(); }
}

/**
 * Type `line` once omp's semantic editor is ready and watch its scoped outcome, after any earlier
 * send to this chat has typed. Rejects before anything is typed if omp is busy or stopped; resolves
 * once the line is submitted, with the running watch boxed so callers can hold the queue until done.
 */
function typeAndWatch(session: SessionController, line: string): Promise<{ watching: Promise<void> }> {
	const typed = (typing.get(session) ?? Promise.resolve())
		.catch(() => undefined)
		.then(async () => {
			await readyEditor(session);
			const watch = new TspEditorWatch(session);
			let reservation: TspCommandNoticeReservation | undefined;
			let cancelFeedback: (() => void) | undefined;
			let cancelPanels: (() => void) | undefined;
			let releaseRequest = () => {};
			const offRequest = watch.subscribe(() => { if (watch.ended) releaseRequest(); });
			try {
				await watch.ready();
				watches.get(session)?.supersede();
				const entry = { supersede: () => { releaseRequest(); reservation?.cancel(); watch.dispose(); } };
				watches.set(session, entry);
				const baseline = watch.snapshot!;
				const declared = commandOutcomeSpec(line);
				const spec = declared?.panel ? null : declared;
				const anchor = displayedEntries(session.getSnapshot()).at(-1)?.id ?? null;
				const room = roomKey(session.getSnapshot());
				if (spec) reservation = session.tspNotices.beginCommand(baseline, spec);
				const timestamp = Date.now();
				const outcome = spec ? watch.outcome(baseline, spec, timestamp).then(result => {
					if (!result) reservation?.cancel();
					return result;
				}) : null;
				const editor = watch.watch();
				await session.command(line, () => {
					session.tspNotices.endMainFeedback();
					const current = watch.snapshot;
					if (!current || watch.ended) return;
					releaseRequest = screenActivity.hold(current, "request");
					cancelPanels = startCommandPanels(session, line, current, anchor, room);
					if (!spec && !declared?.panel) cancelFeedback = session.tspNotices.beginMainFeedback(current, line, mainCommandFeedback(session, line, () => displayedEntries(session.getSnapshot()).at(-1)?.id ?? null, room));
				});
				if (!watch.ended) session.recordInput(line, timestamp);
				const watching = Promise.all([outcome, editor]).then(([result]) => {
					if (result && !watch.ended) {
						addTspCommandResult(session, line, result, anchor, room);
						reservation?.commit(result);
					} else reservation?.cancel();
				}).finally(() => {
					if (watches.get(session) === entry) watches.delete(session);
					releaseRequest(); offRequest(); reservation?.cancel(); watch.dispose();
				});
				return { watching };
			} catch (error) {
				releaseRequest(); offRequest(); cancelPanels?.(); cancelFeedback?.(); reservation?.cancel(); watch.dispose();
				throw error;
			}
		});
	typing.set(session, typed);
	return typed;
}

/**
 * Deliver a pass-through slash command. While omp is busy (`SessionController.busy`), the line joins
 * the end of the chat's queue and is routed and typed when it drains; with `now` (Send now) it is typed
 * at once and still watched for a result. Otherwise it is typed now, and the chat's queue is held until
 * the command's watch ends. Rejects when the line could not be typed so the caller can keep the draft.
 */
export async function sendSlashCommand(session: SessionController, line: string, options: { now?: boolean } = {}): Promise<void> {
	const trimmed = line.trim();
	if (!trimmed) return;
	if (!(options.now && session.getSnapshot().working) && session.busy) {
		await session.send(trimmed);
		return;
	}
	session.noteSent();
	const typed = typeAndWatch(session, trimmed);
	session.holdQueue(typed.then(({ watching }) => watching));
	await typed;
}

// Queued slash lines (drained or sent now from the queue tray) take the same path as the composer's.
setSlashDelivery(async (session, line, { report }) => {
	let typed: { watching: Promise<void> } | null;
	try {
		typed = (await routeSlash(session, line)) ? null : await typeAndWatch(session, line.trim());
	} catch (error) {
		// omp shows a screen of its own: the line stays queued and goes once the screen closes.
		if (error instanceof OmpBusyError) session.holdQueue(editorBack(session));
		// Send now from the tray shows its own notification for the failure.
		else if (report) reportFailure(error);
		throw error;
	}
	await typed?.watching;
});
