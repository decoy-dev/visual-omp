/**
 * Turning a composer draft into what omp's own editor receives.
 *
 * - Shell / Python modes prefix the text exactly like typing in omp: `!cmd` runs a shell command,
 *   `$ code` runs Python (the sigil needs a space after it, input-controller.ts).
 * - Images travel the way a terminal delivers a file drag: bracketed pastes of absolute image paths
 *   make omp's editor attach them (custom-editor.ts accepts png/jpg/jpeg/gif/webp; spaces and shell
 *   metacharacters are backslash-escaped). The host confirms omp's image tokens before message text
 *   and Enter. The chat's controller delivers them (`SessionController.send`), so a message with
 *   images queues like any other.
 */
import { bracketedPaste } from "@shared/bracketed-paste";
import type { HostState } from "@shared/ipc";
import { compareSemver } from "@shared/semver";
import { tspAllowsAskPrompt } from "@shared/tsp-host";
import type { SessionController } from "../../state/session";
import type { Attachment, ComposerMode } from "./drafts";

/** Extensions omp's editor attaches from a pasted path. */
export const ATTACHABLE_IMAGE = /\.(?:png|jpe?g|gif|webp)$/i;

/** Main identifies the blocking question; the renderer supplies the localized card instruction. */
export function tspComposerReason(host: { hostId?: string | null; tspAvailability?: HostState["tspAvailability"] } | null, questionHint: string, askReqId?: number): string | null {
	if (!host || host.hostId === null || host.tspAvailability?.available === true) return null;
	if (askReqId !== undefined && tspAllowsAskPrompt(host.tspAvailability, askReqId)) return null;
	if (host.tspAvailability?.reasonCode === "matched-question" || host.tspAvailability?.reasonCode === "ask-editor") return questionHint;
	return host.tspAvailability?.reason ?? "Waiting for omp to open its semantic screen.";
}

/** Characters omp un-escapes in pasted paths (`SHELL_ESCAPED_PATH_CHAR_REGEX`). */
const SHELL_SPECIAL = /[\\\s'"()[\]{}&;<>|?*!$`]/g;

export function applyMode(text: string, mode: ComposerMode | null): string {
	const trimmed = text.trim();
	if (!mode || !trimmed) return trimmed;
	if (mode === "shell") return trimmed.startsWith("!") ? trimmed : `!${trimmed}`;
	return /^\$\$?(\s|$)/.test(trimmed) ? trimmed : `$ ${trimmed}`;
}

/**
 * From omp 19.0.0 a draft that starts with `?` is the `/btw` shortcut: omp runs `/btw <question>` instead of
 * sending a message (input-controller.ts `parseBtwShortcutInput`). The app routes it the same way, so the side
 * question opens where `/btw` does. A lone `?` stays a message, as in omp.
 */
export function btwShortcut(text: string, ompVersion: string | null | undefined): string | null {
	if (!ompVersion || compareSemver(ompVersion, "19.0.0") < 0) return null;
	const trimmed = text.trim();
	if (!trimmed.startsWith("?")) return null;
	const question = trimmed.slice(1).trim();
	return question ? `/btw ${question}` : null;
}

/** The bracketed paste that attaches `paths` in omp's editor. */
export function imagePaste(paths: readonly string[]): string {
	return bracketedPaste(paths.map(path => path.replace(SHELL_SPECIAL, "\\$&")).join(" "));
}

/** Absolute image paths for omp's bracketed-paste path detector (before escaping). */
export function imagePathsText(paths: readonly string[]): string {
	return paths.map(path => path.replace(SHELL_SPECIAL, "\\$&")).join(" ");
}

/** Everything written by a terminal for one message with images: attach, type, submit. */
export function imageMessageBytes(paths: readonly string[], text: string): string {
	// An empty bracketed paste means "paste the clipboard image" to omp, so skip it for image-only messages.
	return `${imagePaste(paths)}${text ? bracketedPaste(text) : ""}\r`;
}

/**
 * Send a composed message with its images. It joins the end of the chat's queue while omp is busy
 * (`SessionController.busy`); `now` (Send now) steers the running turn instead.
 */
export async function deliver(
	session: SessionController,
	text: string,
	images: readonly Attachment[],
	now: boolean,
): Promise<void> {
	const view = session.getSnapshot();
	if (now && (view.working || view.guest?.uiRequest)) await session.steer(text, images);
	else await session.send(text, images);
}
