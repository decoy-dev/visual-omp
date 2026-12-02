import { useTranslation } from "react-i18next";

export function WaitingForSave({ tooLarge = false }: { tooLarge?: boolean }) {
	const { t } = useTranslation("panes");
	return <p className="p-2 text-sm text-fg-muted" role="status">{t(tooLarge ? "live.sourceTooLarge" : "live.waitingForSave")}</p>;
}
