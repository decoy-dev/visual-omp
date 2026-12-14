import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Switch, toast } from "@/ui";
import type { SessionController } from "../../state/session";

export interface RuntimeOptionsContentProps {
	session: SessionController;
	readOnly: boolean;
	working: boolean;
	onDone?: () => void;
}

export function RuntimeOptionsContent({ session, readOnly, working, onDone: _onDone }: RuntimeOptionsContentProps) {
	const { t } = useTranslation("session");
	const [busyCommand, setBusyCommand] = useState<string | null>(null);
	const [extendedContext, setExtendedContext] = useState(false);
	const [prewalk, setPrewalk] = useState(false);

	const run = async (command: string, onSuccess?: () => void) => {
		if (readOnly || busyCommand !== null) return;
		setBusyCommand(command);
		try {
			if (working && typeof session.send === "function") {
				await session.send(command);
			} else {
				await session.command(command, () => {});
			}
			onSuccess?.();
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
				<p className="text-xs font-medium text-fg-muted">{`${t("runtime.speedSection")} `}</p>
				<div role="group" aria-label={t("runtime.speedSection")} className="grid grid-cols-3 gap-1.5">
					<Button
						size="sm"
						variant="secondary"
						disabled={readOnly || busyCommand !== null}
						loading={busyCommand === "/slow"}
						onClick={() => { void run("/slow"); }}
					>
						{t("runtime.slow")}
					</Button>{" "}
					<Button
						size="sm"
						variant="secondary"
						disabled={readOnly || busyCommand !== null}
						loading={busyCommand === "/fast"}
						onClick={() => { void run("/fast"); }}
					>
						{t("runtime.fast")}
					</Button>{" "}
					<Button
						size="sm"
						variant="secondary"
						disabled={readOnly || busyCommand !== null}
						loading={busyCommand === "/ultrafast"}
						onClick={() => { void run("/ultrafast"); }}
					>
						{t("runtime.ultrafast")}
					</Button>{" "}
				</div>
			</section>

			<div className="space-y-2 border-t border-border pt-3">
				<p className="text-xs font-medium text-fg-muted">{t("runtime.togglesSection")}</p>
				<Switch
					label={t("runtime.extendedContext")}
					description={t("runtime.extendedContextDetail")}
					checked={extendedContext}
					disabled={readOnly || busyCommand !== null}
					onCheckedChange={(checked) => {
						const cmd = checked ? "/extended-context on" : "/extended-context off";
						void run(cmd, () => setExtendedContext(checked));
					}}
				/>
				<Switch
					label={t("runtime.prewalk")}
					description={t("runtime.prewalkDetail")}
					checked={prewalk}
					disabled={readOnly || busyCommand !== null}
					onCheckedChange={(checked) => {
						const cmd = checked ? "/prewalk" : "/prewalk off";
						void run(cmd, () => setPrewalk(checked));
					}}
				/>
			</div>
		</section>
	);
}
