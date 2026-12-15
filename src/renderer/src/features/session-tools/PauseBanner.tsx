import { Play } from "@phosphor-icons/react";
import { useEffect, useRef } from "react";
import { useDeferredTranslation } from "../../i18n";
import type { ChatSlotProps } from "../../registry/slots";
import { useApp } from "../../state/app";
import { usePresentationClaim } from "../../state/tsp/presentation-claims";
import { Button, Notice } from "@/ui";
import { toggleChatPause, useLivePauseOverlay, usePausedChats } from "./pauseState";

/** Banner pinned above the composer while agents in this chat are frozen via `/pause`. */
export function PauseBanner({ session }: ChatSlotProps) {
	const { t } = useDeferredTranslation("sessionDialogs");
	const paused = usePausedChats(state => Boolean(state.byTab[session.tabId]));
	const pending = usePausedChats(state => Boolean(state.pendingByTab[session.tabId]));
	const livePause = useLivePauseOverlay(session);
	const covered = useApp(state => !!state.terminalTabId || !!state.sheet);
	const sawLivePauseTabRef = useRef<string | null>(null);

	usePresentationClaim(
		livePause ? {
			hostId: livePause.snapshot.hostId,
			epoch: livePause.snapshot.epoch,
			surfaceId: livePause.target.surface.open.id,
			nodeId: livePause.target.overlay.id,
		} : null,
		!covered,
		true,
	);

	useEffect(() => {
		if (livePause) {
			sawLivePauseTabRef.current = session.tabId;
			return;
		}
		if (sawLivePauseTabRef.current === session.tabId) {
			sawLivePauseTabRef.current = null;
			usePausedChats.getState().setPaused(session.tabId, false);
		}
	}, [livePause, session.tabId]);

	if (!paused && !livePause) return null;
	return (
		<Notice
			tone="warn"
			actions={
				<Button
					size="sm"
					icon={<Play />}
					loading={pending}
					disabled={pending}
					onClick={() => void toggleChatPause(session)}
				>
					{t("pause.resume")}
				</Button>
			}
		>
			<span className="font-medium">{t("pause.bannerTitle")}</span>{" "}
			<span className="text-fg-muted">{t("pause.bannerBody")}</span>
		</Notice>
	);
}
