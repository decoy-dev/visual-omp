import { Play } from "@phosphor-icons/react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { shallow } from "zustand/shallow";
import type { NativeSnapshot } from "@shared/contracts/native";
import type { SessionController, SessionView } from "../state/session";
import { supportsContinue } from "../state/continue";
import { useVisualSelection } from "../state/visualSnapshot";
import { MenuItem, Tooltip, toast } from "../ui";

/** Hook for Continue availability and invocation; only live hosts meeting MIN version expose it. */
export function useContinueAction(session: SessionController) {
	const selectContinue = useCallback((view: SessionView) => ({
		hostId: view.host?.hostId ?? null,
		generation: view.host?.generation ?? null,
		mode: view.mode,
		eligible: Boolean(session.canContinue),
	}), [session]);
	const { hostId, generation, mode, eligible } = useVisualSelection(session.subscribe, session.getSnapshot, selectContinue, shallow);
	const [native, setNative] = useState<{ scope: string; snapshot: NativeSnapshot } | null>(null);
	const [pending, setPending] = useState(false);
	const scope = JSON.stringify([hostId, generation, mode]);
	useEffect(() => {
		if (!hostId || mode !== "live" || typeof window.vomp?.invoke !== "function" || typeof window.vomp?.on !== "function") return;
		let active = true;
		let revision = 0;
		const publish = (snapshot: NativeSnapshot) => { if (active) setNative({ scope, snapshot }); };
		const off = window.vomp.on("native:changed", event => {
			if (event.hostId !== hostId) return;
			revision++;
			publish(event.snapshot);
		});
		void window.vomp.invoke("native:snapshot", hostId).then(snapshot => {
			if (revision === 0) publish(snapshot);
		}).catch(() => {});
		return () => { active = false; off(); };
	}, [session, hostId, mode, scope]);
	const supported = native?.scope === scope && supportsContinue(native.snapshot, session.getSnapshot());
	const run = useCallback(async () => {
		setPending(true);
		try { await session.continueTurn(); }
		catch (error) { toast({ tone: "err", message: error instanceof Error ? error.message : String(error) }); }
		finally { setPending(false); }
	}, [session]);
	return { supported, eligible, pending, run };
}

/** Only the parent header mounts this item; helper input has no resume capability. */
export function ContinueAction({ session }: { session: SessionController }) {
	const { t } = useTranslation("chat");
	const { supported, eligible, pending, run } = useContinueAction(session);
	if (!supported) return null;
	return <Tooltip content={t("continue.hint")}>
		<MenuItem icon={<Play />} disabled={!eligible || pending} onSelect={() => { void run(); }}>
			{t("continue.label")}
		</MenuItem>
	</Tooltip>;
}
