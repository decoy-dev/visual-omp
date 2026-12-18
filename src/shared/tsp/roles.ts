import type { TspNode } from "../tsp";
import type { TspSurfaceSnapshot } from "../tsp-host";
import { advisorScope } from "./advisor";
import { isBtwAsideCard } from "./btw-aside";
import { settledCommandPanel } from "./command-panels";
import {
	askFormPresentation,
	isHookNode,
	isHookPickAction,
	isNativeHookNode,
	isTreeSelectorNode,
	isUserRunNode,
	TSP_CLAIMS,
	TSP_ROLES,
} from "./constants";
import { projectPlanReview, projectPlanSave } from "./plan-review";
import { commandReport } from "./reports";
import { shellProps } from "./shell";

export * from "./constants";
export { isKnownRole } from "./known-roles";

export function isClaimable(node: TspNode, surface?: TspSurfaceSnapshot): boolean {
	if (node.k === "shell") return !node.p?.hidden && shellProps(node.p) !== null;
	if (node.p?.role === TSP_ROLES.report) return commandReport(node) !== null;
	if (node.p?.role === TSP_ROLES.cleanse || node.p?.role === TSP_ROLES.omfg) return settledCommandPanel(node) !== null;
	if (isTreeSelectorNode(node)) return true;
	if (node.k === "prefs" || node.p?.role === TSP_ROLES.advisor) return advisorScope(node, surface?.open.mode) !== null;
	if (node.p?.role === TSP_ROLES.userShell || node.p?.role === TSP_ROLES.userPython) return isUserRunNode(node);
	if (isBtwAsideCard(node)) return true;
	if (node.p?.role === TSP_ROLES.planReview) return projectPlanReview(node, "") !== null;
	if (node.p?.role === TSP_ROLES.planSave) return projectPlanSave(node, "") !== null;
	if (node.p?.role === TSP_ROLES.pause) return !node.p?.hidden;
	if (node.p?.role === TSP_ROLES.wrapped) return !node.p?.hidden;
	if (node.p?.role === TSP_ROLES.editorAsk || node.p?.role === TSP_ROLES.editorAskHidden) return askFormPresentation(node) !== null;
	if (isHookNode(node)) {
		if (!isNativeHookNode(node)) return false;
		if (node.p?.role === TSP_ROLES.hookConfirm) {
			const hasConfirmButton = (child: TspNode): boolean =>
				!child.p?.hidden && (
					child.k === "button" && !Array.isArray(child.p?.actions) && !!child.p?.actions?.click && isHookPickAction(child.p.actions.click)
					|| !!child.c?.some(hasConfirmButton)
				);
			if (hasConfirmButton(node)) return true;
		}
		const supported = (child: TspNode): boolean => !child.p?.hidden && (child.k === "picker" && !!child.p?.items?.length || child.k === "list" && !!child.c?.some(item => item.k === "item" && !item.p?.hidden) || child.k === "input" || child.k === "editor" || !!child.c?.some(supported));
		return supported(node);
	}
	return !!node.p?.role && Object.hasOwn(TSP_CLAIMS, node.p.role);
}
