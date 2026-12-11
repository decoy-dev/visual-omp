import type { TspNode } from "../../shared/tsp";
import { commandNodeText } from "../../shared/tsp/command-result";
import { TSP_ROLES } from "../../shared/tsp/roles";
import { liveSurfaces, type TspSurfaces } from "../../shared/tsp/view-state";

export interface PromptRejection {
	/** Compare before and after submission; a current diagnostic alone is not proof of rejection. */
	key: string;
	/** omp's complete message, without the classic renderer's presentation-only Error label. */
	text: string;
	kind: "preflight" | "resume";
}

const GUIDANCE = "Use /login, set an API key environment variable, or create ";
const MODEL_GUIDANCE = "Then use /model to select a model.";

function rejectionKind(text: string): PromptRejection["kind"] | null {
	// agent-session.resume currently omits the period; accept only these complete messages.
	if (text === "Nothing to resume" || text === "Nothing to resume.") return "resume";
	const paragraphs = text.split("\n\n");
	if (!paragraphs[1]?.startsWith(GUIDANCE)) return null;
	const path = paragraphs[1].slice(GUIDANCE.length);
	if (!path.trim() || /[\r\n\x00-\x1f]/.test(path)) return null;
	if (paragraphs[0] === "No model selected." && paragraphs.length === 3 && paragraphs[2] === MODEL_GUIDANCE) return "preflight";
	if (/^No API key found for [^\s\r\n]+\.$/.test(paragraphs[0] ?? "") && paragraphs.length === 2) return "preflight";
	return null;
}

/** Current, visible error notices only. The caller supplies generation-scoped surfaces. */
export function semanticPromptRejections(surfaces: TspSurfaces): PromptRejection[] {
	const result: PromptRejection[] = [];
	const visit = (node: TspNode, surfaceId: string): void => {
		if (node.p?.hidden) return;
		if (node.p?.role === TSP_ROLES.noticeError) {
			const text = commandNodeText(node);
			const kind = rejectionKind(text);
			if (kind) result.push({ key: JSON.stringify([surfaceId, node.id, text]), text, kind });
			return;
		}
		for (const child of node.c ?? []) visit(child, surfaceId);
	};
	for (const surface of liveSurfaces(surfaces)) visit(surface.document, surface.open.id);
	return result;
}
