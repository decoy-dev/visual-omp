import { SlidersHorizontal } from "@phosphor-icons/react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionController, SessionView } from "../../state/session";
import { useVisualSelection } from "../../state/visualSnapshot";
import { cn, Popover, PopoverContent, PopoverTrigger } from "../../ui";
import { rowPicker } from "../../ui/styles";
// Imported synchronously so Radix PopoverContent mounts controls on the opening frame.
import { RuntimeOptionsContent } from "./RuntimeOptionsContent";

const selectRuntimeTrigger = (view: SessionView) => ({
	readOnly: view.readOnly,
	working: view.working,
	mode: view.mode,
	hasHost: view.host !== null,
});

const sameRuntimeTrigger = (
	a: ReturnType<typeof selectRuntimeTrigger>,
	b: ReturnType<typeof selectRuntimeTrigger>,
) =>
	a.readOnly === b.readOnly && a.working === b.working && a.mode === b.mode && a.hasHost === b.hasHost;

export function RuntimeOptionsButton({ session }: { session: SessionController }) {
	const { t } = useTranslation("session");
	const [open, setOpen] = useState(false);
	const state = useVisualSelection(session.subscribe, session.getSnapshot, selectRuntimeTrigger, sameRuntimeTrigger);
	const disabled = state.readOnly;
	return (
		<Popover open={open && !disabled} onOpenChange={(next) => {
			if (disabled) return;
			setOpen(next);
		}}>
			<PopoverTrigger asChild>
				<button
					type="button"
					disabled={disabled}
					aria-label={t("runtime.label")}
					title={t("runtime.label")}
					className={cn(rowPicker, "h-7 shrink-0 px-1.5")}
				>
					<SlidersHorizontal className="size-3.5 shrink-0 text-fg-muted" aria-hidden />
					<span className="truncate @max-[31rem]/composer:hidden">{t("runtime.label")}</span>
				</button>
			</PopoverTrigger>
			<PopoverContent
				width={300}
				side="top"
				align="end"
				title={t("runtime.title")}
				description={t("runtime.description")}
			>
				<RuntimeOptionsContent
					session={session}
					readOnly={state.readOnly}
					working={state.working}
					onDone={() => setOpen(false)}
				/>
			</PopoverContent>
		</Popover>
	);
}
