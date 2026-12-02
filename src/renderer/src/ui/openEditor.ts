import { errorText } from "../features/extensions/format";
import { toast } from "./toast";

/** Open a local file in the user's configured code editor (or system default when none is set). */
export function openInPreferredEditor(path: string, line: number | undefined, t: (key: string) => string): void {
	void window.vomp
		.invoke("app:openInEditor", path, line)
		.catch((error: unknown) => toast({ tone: "err", message: t("outputs.openFailed"), description: errorText(error) }));
}
