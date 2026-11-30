import type { TspNode } from "../tsp";
import type { TspSurfaceSnapshot } from "../tsp-host";
import { isClaimable, isClaimed, isHookNode, isReplicatedRole, TSP_ROLES } from "./roles";
import { mainOutputFingerprint } from "./main-output";

export interface TspNodeTarget { surface: TspSurfaceSnapshot; node: TspNode }
export type TspSurfaces = readonly TspSurfaceSnapshot[];
/** Renderer supplies ownership scoped to one exact host and protocol epoch. */
export type TspPresentationClaims = ReadonlyMap<string, ReadonlySet<string>>;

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
/**
 * The top layer wins. Input ownership includes claimed nodes; presentation omits them. omp's editor suggestions
 * (hoisted into the layer) belong to the editor, not a menu: the app's own composer is the editor.
 */
export function openOverlay(surfaces: TspSurfaces, includeClaimed = false, presented?: TspPresentationClaims): TspNodeTarget | null {
	for (const surface of [...liveSurfaces(surfaces)].reverse()) {
		const claimed = (node: TspNode) => isClaimed(node) || !!presented?.get(surface.open.id)?.has(node.id) && isClaimable(node, surface);
		const nodes = region(surface, "layer").filter(node => !node.p?.hidden && node.k !== "toast" && !isEditorSuggestion(node) && (includeClaimed || !claimed(node)));
		const node = nodes.at(-1);
		if (node) return { surface, node };
		let hook: TspNode | undefined;
		for (const root of region(surface, "dock")) for (const candidate of walkNodes(root)) if (isHookNode(candidate) && (includeClaimed || !claimed(candidate))) hook = candidate;
		if (hook) return { surface, node: hook };
	}
	return null;
}
export function screenSurface(surfaces: TspSurfaces): TspSurfaceSnapshot | null {
	return liveSurfaces(surfaces).findLast(surface => surface.open.mode === "screen") ?? null;
}
export function focusedNode(surfaces: TspSurfaces): TspNodeTarget | null {
	for (const surface of [...liveSurfaces(surfaces)].reverse()) {
		if (!surface.focus) continue;
		for (const node of walkNodes(surface.document)) if (node.id === surface.focus) return { surface, node };
	}
	return null;
}
/** Returns the live main composer only when omp explicitly opens its submit gate. */
export function composer(surfaces: TspSurfaces): TspNodeTarget | null {
	for (const surface of liveSurfaces(surfaces)) {
		if (surface.open.mode !== "inline" || surface.open.role !== TSP_ROLES.session) continue;
		if ([...walkNodes(surface.document)].some(node => node.p?.role === TSP_ROLES.composerFocus)) continue;
		const find = (node: TspNode, main: boolean): TspNode | null => {
			const role = node.p?.role;
			const inComposer = role?.startsWith(TSP_ROLES.editor) ? role === TSP_ROLES.editor : main;
			if (inComposer && node.id === surface.focus && node.k === "editor" && node.p?.sendable === true && node.p.mode !== "PTY") return node;
			for (const child of node.c ?? []) { const result = find(child, inComposer); if (result) return result; }
			return null;
		};
		const dock = surface.document.c?.find(node => node.id === "dock");
		if (dock) { const node = find(dock, false); if (node) return { surface, node }; }
	}
	return null;
}
/** Keep whole unclaimed subtrees; replicated transcript and the app composer never appear twice. */
export function unclaimed(surface: TspSurfaceSnapshot, area: "main" | "dock" | "layer", presented?: ReadonlySet<string>, feedback?: ReadonlyMap<string, string>): readonly TspNode[] {
	// Shell presentations supplement collab's bash row. Keep an unmatched exact node inspectable.
	const shellDescendants = (node: TspNode): TspNode[] => {
		if (node.p?.hidden || isClaimed(node) || presented?.has(node.id) && isClaimable(node, surface)) return [];
		if (node.k === "shell") return [node];
		return node.c?.flatMap(shellDescendants) ?? [];
	};
	const project = (node: TspNode, inUserRun: boolean): TspNode[] => {
		const version = area === "main" ? feedback?.get(node.id) : undefined;
		// A visible shell makes this subtree ineligible for a feedback fingerprint.
		if (version !== undefined && version === mainOutputFingerprint(node)) return [];
		if (node.p?.hidden || isClaimed(node) || presented?.has(node.id) && isClaimable(node, surface)) return [];
		if (area === "main" && !inUserRun && isReplicatedRole(node.p?.role)) return shellDescendants(node);
		if (node.p?.role === TSP_ROLES.editor) return [];
		// User-run bodies reuse omp.tool.* roles without being replicated assistant tool messages.
		const userRun = inUserRun || node.p?.role === TSP_ROLES.userShell || node.p?.role === TSP_ROLES.userPython;
		const children = node.c?.flatMap(child => project(child, userRun));
		if ((node.k === "col" || node.k === "row") && !node.p?.role && !node.p?.actions && !children?.length) return [];
		return [{ ...node, ...(children ? { c: children } : {}) } as TspNode];
	};
	return region(surface, area).flatMap(node => project(node, false));
}
