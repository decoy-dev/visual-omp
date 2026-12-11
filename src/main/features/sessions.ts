import { broadcast, handle } from "../ipc";
import { markSessionsDirty, resolveSessionFile, sessionFileSize, sessionSummary } from "../omp/sessions";
import { forkSavedSession } from "../omp/fork";
import { toggleConversationPin } from "../omp/session-pins";
import { renameSavedSession } from "../omp/session-rename";
import { cancelSavedSessionHandoff, exportCommittedHandoff, handoffSavedSession } from "../omp/session-handoff";
import { helperSessionFile } from "../omp/helper-file";
import { loadSavedToolOutput } from "../omp/session-tool-output";
import { listHosts } from "../omp/host";
import { followedSessionFiles } from "../omp/follow";

/** Current main-owned reports only; asking to read a file never registers it. */
export function reportedSessionFiles(): readonly string[] {
	return [
		...listHosts().flatMap(host => host.sessionFile === null ? [] : [host.sessionFile]),
		...followedSessionFiles(),
	];
}

export function register(): void {
	handle("sessions:resolve", resolveSessionFile);
	handle("sessions:summary", sessionSummary);
	handle("sessions:size", sessionFileSize);
	handle("sessions:helperFile", helperSessionFile);
	handle("sessions:toolOutput", (file, toolCallId, manual) => loadSavedToolOutput(file, toolCallId, manual, reportedSessionFiles));
	handle("sessions:fork", async (file, folder, entryId) => {
		const result = await forkSavedSession(file, folder, entryId);
		markSessionsDirty();
		return result;
	});
	handle("sessions:handoff", async (operationId, file, folder, focus) => {
		const result = await handoffSavedSession(operationId, file, folder, focus);
		markSessionsDirty();
		broadcast("sessions:changed", { cwd: null });
		return result;
	});
	handle("sessions:exportHandoff", (file, folder, entryId) => exportCommittedHandoff(file, folder, entryId));
	handle("sessions:cancelHandoff", cancelSavedSessionHandoff);
	handle("sessions:pin", async file => {
		const session = await sessionSummary(file);
		if (!session) throw new Error("This saved chat could not be found.");
		const pinned = await toggleConversationPin(session);
		markSessionsDirty();
		broadcast("sessions:changed", { cwd: null });
		return pinned;
	});
	handle("sessions:rename", async (file, title) => {
		const name = await renameSavedSession(file, title);
		markSessionsDirty();
		broadcast("sessions:changed", { cwd: null });
		return name;
	});
}
