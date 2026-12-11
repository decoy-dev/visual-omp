/**
 * Rewind and resume-from-here use omp's `/tree` selector over TSP; fork uses a separate RPC process.
 * Activates omp's session entry key and recovers its exact restored editor text through semantic transfer.
 * Picking a user message rewinds past it; picking another entry continues from that point.
 */
import { i18n } from "../../i18n";
import { useApp } from "../../state/app";
import type { SessionController } from "../../state/session";
import { readyEditor } from "./drive";
import { parseSessionTree, type SessionTree } from "./tree";
import { navigateSemantic } from "./navigateTsp";
import { cancelRewindUndo, offerRewindUndo, rewindCheckpoint } from "./rewindUndo";

export class NavigationError extends Error {}

/** The session file's tree, with the leaf omp is really on (a rewind moves it without writing). */
export async function loadTree(session: SessionController): Promise<SessionTree> {
	const file = session.sessionFile;
	if (!file) throw new NavigationError(i18n.t("session:navigate.noFile"));
	const host = session.getSnapshot().host;
	const newest = host && host.phase !== "exited" ? file : await window.vomp.invoke("sessions:resolve", file);
	const tree = parseSessionTree(await window.vomp.invoke("sessions:read", newest));
	const leaf = session.getSnapshot().displayLeaf;
	return leaf && tree.entries.has(leaf) ? { ...tree, leafId: leaf } : tree;
}

export interface NavigateResult {
	/** Text omp moved back into its editor (rewinding past a user message), now in the app's composer. */
	draft: string | null;
}

/**
 * Move the chat to `entryId` via `/tree`. For a user message this rewinds to just before it and puts
 * its text in the composer. Throws NavigationError when omp could not be driven there (the caller
 * then offers omp's own screen).
 */
export async function navigateTo(session: SessionController, entryId: string): Promise<NavigateResult> {
	if (session.getSnapshot().working) throw new NavigationError(i18n.t("session:navigate.busy"));
	await readyEditor(session);
	const tree = await loadTree(session);
	const entry = tree.entries.get(entryId);
	if (!entry) throw new NavigationError(i18n.t("session:navigate.missing"));
	cancelRewindUndo(session);
	const checkpoint = rewindCheckpoint(session);
	try {
		const result = await navigateSemantic(session, entry);
		const leaf = tree.leafId && tree.entries.get(tree.leafId);
		const nextLeaf = entry.userTurn ? entry.parentId : entry.id;
		const restorable = leaf && !leaf.userTurn;
		if (restorable && nextLeaf !== tree.leafId && checkpoint.current()) {
			offerRewindUndo(session, checkpoint, result.draft !== null, async (assertCurrent, confirmLeaf) => {
				assertCurrent();
				await readyEditor(session);
				assertCurrent();
				await navigateSemantic(session, leaf, assertCurrent, confirmLeaf);
			});
		} else checkpoint.dispose();
		return result;
	} catch (error) { checkpoint.dispose(); throw error; }
}

/** Copy this chat, optionally cut at a message, without moving or typing into its live host. */
export async function forkChat(session: SessionController, entryId?: string): Promise<void> {
	if (session.getSnapshot().working) throw new NavigationError(i18n.t("session:navigate.busy"));
	if (!session.sessionFile) throw new NavigationError(i18n.t("session:navigate.noFile"));
	const original = await window.vomp.invoke("sessions:resolve", session.sessionFile);
	const forked = await window.vomp.invoke("sessions:fork", original, session.projectPath, entryId);
	const summary = await window.vomp.invoke("sessions:summary", forked.file);
	if (!summary) throw new NavigationError(i18n.t("session:navigate.noFile"));
	useApp.getState().openSession(summary);
}
