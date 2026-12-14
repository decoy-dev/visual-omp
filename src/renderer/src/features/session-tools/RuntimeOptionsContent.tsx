import { useState } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { Button, Switch, toast } from "@/ui";
import type { SessionController } from "../../state/session";
import { setServiceTier } from "./model";

export type RuntimeSpeed = "standard" | "slow" | "fast" | "ultrafast";

interface TabRuntimeState {
	speed: RuntimeSpeed;
	extendedContext: boolean;
}

const DEFAULT_RUNTIME: TabRuntimeState = {
	speed: "standard",
	extendedContext: false,
};

const SERVICE_TIERS: Record<Exclude<RuntimeSpeed, "standard">, string> = {
	slow: "flex",
	fast: "priority",
	ultrafast: "ultrafast",
};

export const useRuntimeOptions = create<{
	byTab: Record<string, TabRuntimeState>;
	setTab(tabId: string, patch: Partial<TabRuntimeState>): void;
}>((set) => ({
	byTab: {},
	setTab(tabId, patch) {
		set((state) => ({
			byTab: {
				...state.byTab,
				[tabId]: { ...(state.byTab[tabId] ?? DEFAULT_RUNTIME), ...patch },
			},
		}));
	},
}));

export interface RuntimeOptionsContentProps {
	session: SessionController;
	readOnly: boolean;
	working?: boolean;
	onDone?: () => void;
}

export function RuntimeOptionsContent({ session, readOnly, onDone: _onDone }: RuntimeOptionsContentProps) {
	const { t } = useTranslation("session");
	const tabId = session.tabId || "default";
	const runtime = useRuntimeOptions((state) => state.byTab[tabId] ?? DEFAULT_RUNTIME);
	const [busyCommand, setBusyCommand] = useState<string | null>(null);

	const runCommand = async (command: string, onSuccess?: () => void) => {
		if (readOnly || busyCommand !== null) return;
		setBusyCommand(command);
		try {
			await session.command(command, () => {});
			onSuccess?.();
			toast({ message: t("runtime.sent", { command }) });
		} catch (error) {
			toast({
				tone: "err",
				message: t("runtime.failed"),
				description: error instanceof Error ? error.message : String(error),
			});
		} finally {
			setBusyCommand(null);
		}
	};

	const selectSpeed = async (target: Exclude<RuntimeSpeed, "standard">) => {
		if (readOnly || busyCommand !== null) return;
		const turningOff = runtime.speed === target;
		const nextSpeed: RuntimeSpeed = turningOff ? "standard" : target;
		const command = `/${target} ${turningOff ? "off" : "on"}`;
		setBusyCommand(command);
		try {
			let handled = false;
			if (
				typeof session.whenLive === "function"
				&& typeof session.getSnapshot === "function"
				&& typeof window.vomp?.invoke === "function"
			) {
				handled = await setServiceTier(session, { tier: turningOff ? null : SERVICE_TIERS[target] });
			}
			if (!handled) {
				await session.command(command, () => {});
			}
			useRuntimeOptions.getState().setTab(tabId, { speed: nextSpeed });
			toast({ message: t("runtime.sent", { command }) });
		} catch (error) {
			toast({
				tone: "err",
				message: t("runtime.failed"),
				description: error instanceof Error ? error.message : String(error),
			});
		} finally {
			setBusyCommand(null);
		}
	};

	return (
		<section className="space-y-3" data-runtime-options="" aria-label={t("runtime.title")}>
			{readOnly && <p className="text-xs text-fg-muted">{t("runtime.readOnly")}</p>}
			<section className="space-y-1.5" aria-label={t("runtime.speedSection")}>
				<p className="text-xs font-medium text-fg-muted">{t("runtime.speedSection")}</p>
				<fieldset aria-label={t("runtime.speedSection")} className="m-0 grid grid-cols-3 gap-1.5 border-0 p-0">
					{(["slow", "fast", "ultrafast"] as const).map((tier) => {
						const active = runtime.speed === tier;
						return (
							<Button
								key={tier}
								size="sm"
								variant={active ? "primary" : "secondary"}
								aria-pressed={active}
								disabled={readOnly || busyCommand !== null}
								loading={busyCommand === `/${tier} on` || busyCommand === `/${tier} off`}
								onClick={() => { void selectSpeed(tier); }}
							>
								<span className="sr-only">{" "}</span>
								{t(`runtime.${tier}`)}
								<span className="sr-only">{" "}</span>
							</Button>
						);
					})}
				</fieldset>
			</section>

			<div className="space-y-2.5 border-t border-border pt-3">
				<p className="text-xs font-medium text-fg-muted">{t("runtime.togglesSection")}</p>
				<Switch
					label={t("runtime.extendedContext")}
					description={t("runtime.extendedContextDetail")}
					checked={runtime.extendedContext}
					disabled={readOnly || busyCommand !== null}
					onCheckedChange={(checked) => {
						const cmd = checked ? "/extended-context on" : "/extended-context off";
						void runCommand(cmd, () => {
							useRuntimeOptions.getState().setTab(tabId, { extendedContext: checked });
						});
					}}
				/>
				<div className="flex items-start justify-between gap-3">
					<div className="min-w-0 flex-1">
						<p className="text-md font-medium leading-tight text-fg">{t("runtime.prewalk")}</p>
						<p className="mt-0.5 text-sm text-fg-muted">{t("runtime.prewalkDetail")}</p>
					</div>
					<div className="flex shrink-0 items-center gap-1">
						<Button
							size="sm"
							variant="secondary"
							disabled={readOnly || busyCommand !== null}
							loading={busyCommand === "/prewalk"}
							onClick={() => { void runCommand("/prewalk"); }}
						>
							{t("runtime.prewalkArm")}
						</Button>
						<Button
							size="sm"
							variant="ghost"
							disabled={readOnly || busyCommand !== null}
							loading={busyCommand === "/prewalk off"}
							onClick={() => { void runCommand("/prewalk off"); }}
						>
							{t("runtime.prewalkCancel")}
						</Button>
					</div>
				</div>
			</div>
		</section>
	);
}
