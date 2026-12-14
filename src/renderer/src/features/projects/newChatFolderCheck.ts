import { errorText } from "@shared/errors";
import { i18n } from "@/i18n";
import { toast } from "@/ui";

export interface NewChatFolderDeps {
	newChatFolder: string | null | undefined;
	defaultChatFolder: string | null;
	setNewChatFolder: (path: string | null) => Promise<void>;
}

/** Save the folder for new chats, or null for omp's unscoped folder. Failures show a toast and resolve false. */
export async function saveNewChatFolderWith(
	path: string | null,
	setNewChatFolder: (path: string | null) => Promise<void>,
): Promise<boolean> {
	try {
		await setNewChatFolder(path);
		return true;
	} catch (error) {
		toast({ tone: "err", message: i18n.t("settings:general.newChatFolder.saveFailed"), description: errorText(error) });
		return false;
	}
}

/** Ask for a folder with the native picker and save it as the folder for new chats. Failures show a toast. */
export async function pickNewChatFolderWith(setNewChatFolder: (path: string | null) => Promise<void>): Promise<boolean> {
	let folder: string | null;
	try {
		folder = await window.vomp.invoke("app:pickFolder", i18n.t("settings:general.newChatFolder.pickTitle"));
	} catch (error) {
		toast({ tone: "err", message: i18n.t("settings:general.newChatFolder.saveFailed"), description: errorText(error) });
		return false;
	}
	return folder ? saveNewChatFolderWith(folder, setNewChatFolder) : false;
}

/** The folder a new chat starts in, or null when the chosen folder is unavailable (a toast then offers the fixes). */
export async function usableNewChatFolderWith({ newChatFolder, defaultChatFolder, setNewChatFolder }: NewChatFolderDeps): Promise<string | null> {
	if (!newChatFolder) return defaultChatFolder ?? (await window.vomp.invoke("app:info")).defaultChatFolder;
	if (await window.vomp.invoke("fs:usableDirectory", newChatFolder)) return newChatFolder;
	toast({
		tone: "err",
		message: i18n.t("settings:general.newChatFolder.unavailable"),
		description: newChatFolder,
		action: { label: i18n.t("settings:general.newChatFolder.choose"), onClick: () => void pickNewChatFolderWith(setNewChatFolder) },
		secondaryAction: { label: i18n.t("settings:general.newChatFolder.reset"), onClick: () => void saveNewChatFolderWith(null, setNewChatFolder) },
	});
	return null;
}
