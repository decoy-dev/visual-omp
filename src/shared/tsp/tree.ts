import type { TspNode, TspText } from "../tsp";
import type { TspSurfaceSnapshot } from "../tsp-host";
import { TSP_ROLES } from "./constants";

export interface TspNodeTarget { surface: TspSurfaceSnapshot; node: TspNode }
export type TspSurfaces = readonly TspSurfaceSnapshot[];
/** Renderer supplies ownership scoped to one exact host and protocol epoch. */
export type TspPresentationClaims = ReadonlyMap<string, ReadonlySet<string>>;

export function plainTspText(value: TspText | undefined): string {
	return typeof value === "string"
		? value
		: value?.filter(span => !span.s?.split(" ").some(token => token === "hide" || token === "icon")).map(span => span.t).join("") ?? "";
}

export function* walkNodes(node: TspNode): Generator<TspNode> {
	if (node.p?.hidden) return;
	yield node;
	for (const child of node.c ?? []) yield* walkNodes(child);
}
export function region(surface: TspSurfaceSnapshot, id: "main" | "dock" | "layer"): readonly TspNode[] {
	return surface.document.c?.find(node => node.id === id)?.c ?? [];
}
export function liveSurfaces(surfaces: TspSurfaces): TspSurfaceSnapshot[] {
	return surfaces.filter(surface => !surface.closed && !surface.suspended);
}
/** Modeless editor suggestions (`omp.autocomplete`, `omp.mention-picker`, or `modal: false` pickers) belong to the editor. */
export function isEditorSuggestion(node: TspNode): boolean {
	return !node.p?.hidden && (
		node.p?.role === TSP_ROLES.autocomplete
		|| node.p?.role === TSP_ROLES.mentionPicker
		|| (node.k === "picker" && node.p?.modal === false)
	);
}
