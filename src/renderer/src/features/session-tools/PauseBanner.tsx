import { Play } from "@phosphor-icons/react";
import { useDeferredTranslation } from "../../i18n";
import type { ChatSlotProps } from "../../registry/slots";
import { Button, Notice } from "@/ui";
import { toggleChatPause, usePausedChats } from "./pauseState";

/** Banner pinned above the composer while agents in this chat are frozen via `/pause`. */
export function PauseBanner({ session }: ChatSlotProps) {
	const { t } = useDeferredTranslation("sessionDialogs");
	const paused = usePausedChats(state => Boolean(state.byTab[session.tabId]));
	if (!paused) return null;
	return (
		<Notice
			tone="warn"
			actions={
				<Button size="sm" icon={<Play />} onClick={() => void toggleChatPause(session)}>
					{t("pause.resume")}
				</Button>
			}
		>
			<span className="font-medium">{t("pause.bannerTitle")}</span>{" "}
			<span className="text-fg-muted">{t("pause.bannerBody")}</span>
		</Notice>
	);
}
