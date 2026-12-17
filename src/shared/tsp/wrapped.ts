import type { TspNode } from "../tsp";
import type { TspSurfaceSnapshot } from "../tsp-host";
import { TSP_ACTIONS, TSP_ROLES } from "./constants";
import { liveSurfaces, plainTspText, type TspSurfaces, walkNodes } from "./tree";

export interface TspWrappedOfferOverlay {
	surface: TspSurfaceSnapshot;
	overlay: TspNode;
	title: string;
	teaser: string;
	playButton: TspNode | null;
	laterButton: TspNode | null;
}

function isActionButton(node: TspNode, targetAct: string): boolean {
	if (node.k !== "button" || node.p?.hidden || node.p?.disabled === true || typeof node.p?.disabled === "string" || node.p?.busy) {
		return false;
	}
	const actions = node.p?.actions;
	if (!actions) return false;
	if (Array.isArray(actions)) return actions.some(action => action.id === targetAct && !action.disabled);
	return actions.click === targetAct;
}

function* nonButtonNodes(node: TspNode): Generator<TspNode> {
	if (node.p?.hidden || node.k === "button") return;
	yield node;
	for (const child of node.c ?? []) yield* nonButtonNodes(child);
}

/** Locate omp's active Wrapped startup offer overlay (`omp.overlay.wrapped`) and its Play / Not now controls. */
export function wrappedOfferOverlay(surfaces: TspSurfaces): TspWrappedOfferOverlay | null {
	for (const surface of [...liveSurfaces(surfaces)].reverse()) {
		for (const node of walkNodes(surface.document)) {
			if (node.k !== "overlay" || node.p?.role !== TSP_ROLES.wrapped || node.p?.hidden) continue;
			let playButton: TspNode | null = null;
			let laterButton: TspNode | null = null;
			for (const child of walkNodes(node)) {
				if (!playButton && isActionButton(child, TSP_ACTIONS.play)) playButton = child;
				if (!laterButton && isActionButton(child, TSP_ACTIONS.later)) laterButton = child;
			}
			let shimmerTitle = "";
			const textCandidates: { node: TspNode; text: string; muted: boolean }[] = [];
			for (const child of nonButtonNodes(node)) {
				if (child.k === "shimmer" && !shimmerTitle) {
					shimmerTitle = plainTspText(child.p?.spans ?? child.p?.text).trim();
				} else if (child.k === "text") {
					const text = plainTspText(child.p?.spans ?? child.p?.text).trim();
					if (text) textCandidates.push({ node: child, text, muted: child.p?.tone === "muted" });
				}
			}
			const titleEntry = shimmerTitle
				? null
				: (textCandidates.find(entry => !entry.muted) ?? textCandidates[0] ?? null);
			const title = shimmerTitle || titleEntry?.text || "";
			const teaserEntry =
				textCandidates.find(entry => entry.node !== titleEntry?.node && entry.muted)
				?? textCandidates.find(entry => entry.node !== titleEntry?.node && entry.text !== title)
				?? null;
			const teaser = teaserEntry?.text ?? "";
			return { surface, overlay: node, title, teaser, playButton, laterButton };
		}
	}
	return null;
}
