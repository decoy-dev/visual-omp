/**
 * Settings › General's Folder for new chats (`prefs.newChatFolder`): New chat and Home start chats there. A chosen
 * folder that is no longer a usable directory stops the start and offers to choose another folder or return to
 * omp's unscoped folder.
 */
import { type HomeDraft, useComposerDrafts } from "@/chat/composer/drafts";
import { useApp } from "@/state/app";
import { pickNewChatFolderWith, saveNewChatFolderWith, usableNewChatFolderWith } from "./newChatFolderCheck";

const setNewChatFolder = (path: string | null) => useApp.getState().setPrefs({ newChatFolder: path });

/** Save the folder for new chats, or null for omp's unscoped folder. Failures show a toast and resolve false. */
export function saveNewChatFolder(path: string | null): Promise<boolean> {
	return saveNewChatFolderWith(path, setNewChatFolder);
}

/** Ask for a folder with the native picker and save it as the folder for new chats. Failures show a toast. */
export function pickNewChatFolder(): Promise<boolean> {
	return pickNewChatFolderWith(setNewChatFolder);
}

/** The folder a new chat starts in, or null when the chosen folder is unavailable (a toast then offers the fixes). */
export function usableNewChatFolder(): Promise<string | null> {
	const state = useApp.getState();
	return usableNewChatFolderWith({
		newChatFolder: state.prefs?.newChatFolder,
		defaultChatFolder: state.defaultChatFolder,
		setNewChatFolder,
	});
}

/**
 * Home's send: a folder picked on Home is used as is; otherwise the folder for new chats must be usable, and when it
 * is not nothing starts and the text and attachments stay in the Home draft. Resolves the chat id, or null.
 */
export async function sendHomeDraft(start: (draft: HomeDraft) => Promise<string | null>): Promise<string | null> {
	const picked = useComposerDrafts.getState().homeFolder;
	const folder = picked ?? await usableNewChatFolder();
	if (!folder) return null;
	return useComposerDrafts.getState().sendHome(folder, start);
}