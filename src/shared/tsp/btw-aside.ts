import type { TspNode, TspText } from "../tsp";
import { isReplicatedRole, TSP_ROLES } from "./constants";
import { liveSurfaces, plainTspText, region, type TspSurfaces, walkNodes } from "./tree";

export interface TspBtwAsideNote {
	text: string;
	tone: "muted" | "success" | "warning";
}

export interface TspBtwAside {
	surfaceId: string;
	nodeId: string;
	question: string;
	answer: string;
	request: string | null;
	error: string | null;
	note: TspBtwAsideNote | null;
	running: boolean;
	passed: boolean;
}

function findRole(node: TspNode, role: string): TspNode | undefined {
	for (const candidate of walkNodes(node)) {
		if (candidate.p?.role === role) return candidate;
	}
	return undefined;
}

function hasRole(node: TspNode, role: string): boolean {
	return findRole(node, role) !== undefined;
}

function textValue(node: TspNode | undefined): TspText | undefined {
	if (!node) return undefined;
	if (node.k === "text" || node.k === "shimmer") return node.p?.spans ?? node.p?.text;
	if (node.k === "md" || node.k === "doc" || node.k === "code") return node.p?.text;
	return undefined;
}

function mutedSpanText(value: TspText | undefined): string | null {
	if (!Array.isArray(value)) return null;
	const muted = value
		.filter(span => {
			const tokens = span.s?.split(/\s+/) ?? [];
			return tokens.includes("muted") && !tokens.includes("hide") && !tokens.includes("icon");
		})
		.map(span => span.t)
		.join("");
	return muted.length > 0 ? muted.trim() : null;
}

function noteTone(node: TspNode): "muted" | "success" | "warning" {
	const value = textValue(node);
	if (Array.isArray(value)) {
		for (const span of value) {
			const tokens = span.s?.split(/\s+/) ?? [];
			if (tokens.includes("success")) return "success";
			if (tokens.includes("warning")) return "warning";
		}
	}
	if (node.p?.tone === "success") return "success";
	if (node.p?.tone === "warning") return "warning";
	return "muted";
}

/** True when `node` is a live `omp.btw.aside` card (carries an `omp.btw.aside.head` row). */
export function isBtwAsideCard(node: TspNode): boolean {
	return !node.p?.hidden && node.k === "col" && node.p?.role === TSP_ROLES.btwAside && hasRole(node, TSP_ROLES.btwAsideHead);
}

/** True when `node` is an `omp.btw.aside` `BtwToMain` transcript block (no `omp.btw.aside.head` row). */
export function isBtwToMainNode(node: TspNode): boolean {
	return !node.p?.hidden && node.k === "col" && node.p?.role === TSP_ROLES.btwAside && !hasRole(node, TSP_ROLES.btwAsideHead);
}

/** Extract structured fields from an `omp.btw.aside` live card. Returns null for `BtwToMain` nodes. */
export function parseBtwAside(surfaceId: string, node: TspNode): TspBtwAside | null {
	if (!isBtwAsideCard(node)) return null;
	const head = findRole(node, TSP_ROLES.btwAsideHead) ?? node;
	const questionNode = findRole(head, TSP_ROLES.btwAsideQuestion) ?? findRole(node, TSP_ROLES.btwAsideQuestion);
	const rawQuestion = textValue(questionNode);
	const question =
		mutedSpanText(rawQuestion)
		?? plainTspText(rawQuestion).replace(/^(?:\S+\s+)?aside\s*/i, "").trim();

	const answerNode = findRole(node, TSP_ROLES.btwAsideAnswer);
	const answer =
		answerNode?.k === "md"
			? (answerNode.p?.text ?? "")
			: answerNode?.k === "text"
				? plainTspText(answerNode.p?.spans ?? answerNode.p?.text)
				: "";

	let hasSpinner = false;
	for (const child of walkNodes(head)) {
		if (child.k === "spinner") {
			hasSpinner = true;
			break;
		}
	}
	const running = hasSpinner || (answerNode?.k === "md" && answerNode.p?.stream === true);

	const requestNode = findRole(node, TSP_ROLES.btwAsideRequest);
	const rawRequest = textValue(requestNode);
	const requestText =
		mutedSpanText(rawRequest)
		?? plainTspText(rawRequest).replace(/^→\s*/, "").trim();
	const request = requestText || null;

	const errorNode = findRole(node, TSP_ROLES.btwAsideError);
	const errorText = plainTspText(textValue(errorNode)).trim();
	const error = errorText || null;

	const noteNode = findRole(node, TSP_ROLES.btwAsideNote);
	const noteText = noteNode ? plainTspText(textValue(noteNode)).trim() : "";
	const note: TspBtwAsideNote | null = noteNode && noteText ? { text: noteText, tone: noteTone(noteNode) } : null;

	return {
		surfaceId,
		nodeId: node.id,
		question,
		answer,
		request,
		error,
		note,
		running,
		passed: node.p?.tone === "success",
	};
}

/** Collect every live `omp.btw.aside` card from `main` in live inline surfaces, in document order. */
export function extractBtwAsides(surfaces: TspSurfaces): TspBtwAside[] {
	const cards: TspBtwAside[] = [];
	const visit = (node: TspNode, surfaceId: string) => {
		if (node.p?.hidden || isReplicatedRole(node.p?.role)) return;
		const parsed = parseBtwAside(surfaceId, node);
		if (parsed) {
			cards.push(parsed);
			return;
		}
		for (const child of node.c ?? []) visit(child, surfaceId);
	};
	for (const surface of liveSurfaces(surfaces)) {
		if (surface.open.mode !== "inline") continue;
		for (const node of region(surface, "main")) visit(node, surface.open.id);
	}
	return cards;
}
