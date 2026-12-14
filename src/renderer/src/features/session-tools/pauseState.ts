import { create } from "zustand";
import { toast } from "@/ui";
import { i18n } from "../../i18n";
import { useApp } from "../../state/app";
import type { SessionController } from "../../state/session";

export const usePausedChats = create<{
	byTab: Record<string, boolean>;
	setPaused(tabId: string, paused: boolean): void;
}>(set => ({
	byTab: {},
	setPaused(tabId, paused) {
		set(state => {
			if (Boolean(state.byTab[tabId]) === paused) return state;
			if (!paused) {
				const { [tabId]: _removed, ...rest } = state.byTab;
				return { byTab: rest };
			}
			return { byTab: { ...state.byTab, [tabId]: true } };
		});
	},
}));

if (typeof useApp?.subscribe === "function") {
	useApp.subscribe((state, previous) => {
		if (state.tabs === previous.tabs) return;
		const openIds = new Set(state.tabs.map(tab => tab.id));
		const stale = Object.keys(usePausedChats.getState().byTab).filter(id => !openIds.has(id));
		if (stale.length === 0) return;
		usePausedChats.setState(current => ({
			byTab: Object.fromEntries(Object.entries(current.byTab).filter(([id]) => openIds.has(id))),
		}));
	});
}

/** Toggle omp's `/pause` freeze state for a chat session. */
export async function toggleChatPause(session: SessionController): Promise<void> {
	const view = session.getSnapshot();
	if (view.readOnly) {
		toast({ tone: "warn", message: i18n.t("session:pause.readOnly") });
		return;
	}
	const prev = Boolean(usePausedChats.getState().byTab[session.tabId]);
	const next = !prev;
	usePausedChats.getState().setPaused(session.tabId, next);
	try {
		if (view.mode !== "live") await session.whenLive();
		await session.command("/pause");
		toast({ tone: "info", message: i18n.t(next ? "session:pause.pausedToast" : "session:pause.resumedToast") });
	} catch (error) {
		usePausedChats.getState().setPaused(session.tabId, prev);
		toast({
			tone: "err",
			message: i18n.t("session:pause.failed"),
			description: error instanceof Error ? error.message : String(error),
		});
	}
}
