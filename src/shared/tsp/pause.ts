import type { TspNode } from "../tsp";
import type { TspSurfaceSnapshot } from "../tsp-host";
import { TSP_ACTIONS, TSP_ROLES } from "./constants";
import { liveSurfaces, type TspSurfaces, walkNodes } from "./tree";

export interface TspPauseOverlay {
	surface: TspSurfaceSnapshot;
	overlay: TspNode;
	resumeButton: TspNode | null;
}

function isResumeButton(node: TspNode): boolean {
	if (node.k !== "button" || node.p?.hidden || node.p?.disabled === true || typeof node.p?.disabled === "string" || node.p?.busy) {
		return false;
	}
	const actions = node.p?.actions;
	if (!actions) return false;
	if (Array.isArray(actions)) return actions.some(action => action.id === TSP_ACTIONS.resume && !action.disabled);
	return actions.click === TSP_ACTIONS.resume;
}

/** Locate omp's active `/pause` modal overlay and its Resume button, if open. */
export function pauseOverlay(surfaces: TspSurfaces): TspPauseOverlay | null {
	for (const surface of [...liveSurfaces(surfaces)].reverse()) {
		for (const node of walkNodes(surface.document)) {
			if (node.k !== "overlay" || node.p?.role !== TSP_ROLES.pause || node.p?.hidden) continue;
			let resumeButton: TspNode | null = null;
			for (const child of walkNodes(node)) {
				if (isResumeButton(child)) {
					resumeButton = child;
					break;
				}
			}
			return { surface, overlay: node, resumeButton };
		}
	}
	return null;
}
