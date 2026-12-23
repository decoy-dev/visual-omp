import type { TspNode, TspText } from "../tsp";
import { isReplicatedRole, TSP_ACTIONS, TSP_ROLES } from "./constants";
import { liveSurfaces, plainTspText, region, type TspSurfaces } from "./tree";

export interface TspBtwAsideNote {
	text: string;
	tone: "muted" | "success" | "warning" | "error";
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
	folded: boolean;
	toggleNodeId: string | null;
}

function* walkVisibleNodes(node: TspNode): Generator<TspNode> {
	if (node.p?.hidden) return;
	yield node;
	for (const child of node.c ?? []) yield* walkVisibleNodes(child);
}

function findRole(node: TspNode, role: string): TspNode | undefined {
	for (const candidate of walkVisibleNodes(node)) {
		if (candidate.p?.role === role) return candidate;
	}
	return undefined;
}

function hasRole(node: TspNode, role: string): boolean {
	return findRole(node, role) !== undefined;
}

function findToggleNodeId(node: TspNode): string | null {
	for (const candidate of walkVisibleNodes(node)) {
		if (candidate.k === "button" && (candidate.p?.disabled === true || typeof candidate.p?.disabled === "string" || candidate.p?.busy)) continue;
		const actions = candidate.p?.actions;
		if (!Array.isArray(actions) && actions?.click === TSP_ACTIONS.asideToggle) return candidate.id;
	}
	return null;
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

function noteTone(node: TspNode): TspBtwAsideNote["tone"] {
	const value = textValue(node);
	if (Array.isArray(value)) {
		for (const span of value) {
			const tokens = span.s?.split(/\s+/) ?? [];
			if (tokens.includes("error")) return "error";
			if (tokens.includes("success")) return "success";
			if (tokens.includes("warning")) return "warning";
		}
	}
	if (node.p?.tone === "error") return "error";
	if (node.p?.tone === "success") return "success";
	if (node.p?.tone === "warning") return "warning";
	return "muted";
}

const BTW_NOTE_CLICK_ACTIONS: ReadonlySet<string> = new Set([
	"btw-focus",
	"btw-expand",
	"btw-fold",
	"btw-reply",
	"btw-steer",
	"btw-copy",
	"btw-copy-conversation",
	"btw-inject",
	"btw-branch",
	"btw-stop",
	"btw-history",
]);

function hasAsideShell(node: TspNode): boolean {
	return !node.p?.hidden
		&& node.k === "col"
		&& node.p?.role === TSP_ROLES.btwAside
		&& (hasRole(node, TSP_ROLES.btwAsideHead) || hasRole(node, TSP_ROLES.btwAsideFolded));
}

function parseAsideQuestion(value: TspText | undefined): { question: string; inlineRequest: string | null } {
	if (Array.isArray(value)) {
		const visible = value.filter(span => {
			const tokens = span.s?.split(/\s+/) ?? [];
			return !tokens.includes("hide") && !tokens.includes("icon");
		});
		const firstTokens = visible[0]?.s?.split(/\s+/) ?? [];
		const rest = firstTokens.includes("accent") ? visible.slice(1) : visible;
		const arrowIndex = rest.findIndex(span => {
			const tokens = span.s?.split(/\s+/) ?? [];
			return tokens.includes("accent") && span.t.trim() === "→";
		});
		const questionSpans = arrowIndex >= 0 ? rest.slice(0, arrowIndex) : rest;
		const question = questionSpans.map(span => span.t).join("").trim();
		const inlineRequest = arrowIndex >= 0
			? (rest.slice(arrowIndex + 1).map(span => span.t).join("").trim() || null)
			: null;
		return { question, inlineRequest };
	}
	return {
		question: plainTspText(value).replace(/^(?:\S+\s+)?aside\s*/i, "").trim(),
		inlineRequest: null,
	};
}

function isBtwQuestionLabel(value: TspText | undefined): boolean {
	if (Array.isArray(value)) {
		const first = value.find(span => {
			const tokens = span.s?.split(/\s+/) ?? [];
			return !tokens.includes("hide") && !tokens.includes("icon");
		});
		if (first) {
			const tokens = first.s?.split(/\s+/) ?? [];
			if (tokens.includes("accent")) return /(?:^|\s)btw$/i.test(first.t.trim());
		}
	}
	return /^(?:(?!aside\s)\S+\s+)?btw(?:\s|$)/i.test(plainTspText(value).trim());
}

/** True when `node` is an omp 19.8.10+ `BtwNote` rendered inside `SideAnswerShell` (`omp.btw.aside`). */
export function isBtwNoteCard(node: TspNode): boolean {
	if (!hasAsideShell(node)) return false;
	for (const candidate of walkVisibleNodes(node)) {
		if (candidate.p?.role === TSP_ROLES.btwAsideTurn) return true;
		const actions = candidate.p?.actions;
		if (!Array.isArray(actions) && actions?.click && BTW_NOTE_CLICK_ACTIONS.has(actions.click)) return true;
	}
	const headRow = findRole(node, TSP_ROLES.btwAsideHead);
	const foldedRow = findRole(node, TSP_ROLES.btwAsideFolded);
	const head = headRow ?? foldedRow ?? node;
	const questionNode = findRole(head, TSP_ROLES.btwAsideQuestion) ?? findRole(node, TSP_ROLES.btwAsideQuestion);
	return isBtwQuestionLabel(textValue(questionNode));
}

/** True when `node` is a live mid-turn `omp.btw.aside` card (excluding `BtwNote` and `BtwToMain`). */
export function isBtwAsideCard(node: TspNode): boolean {
	return hasAsideShell(node) && !isBtwNoteCard(node);
}

/** True when `node` is an `omp.btw.aside` `BtwToMain` transcript block (no `head` or `folded` row). */
export function isBtwToMainNode(node: TspNode): boolean {
	return !node.p?.hidden
		&& node.k === "col"
		&& node.p?.role === TSP_ROLES.btwAside
		&& !hasRole(node, TSP_ROLES.btwAsideHead)
		&& !hasRole(node, TSP_ROLES.btwAsideFolded);
}

/** Extract structured fields from an `omp.btw.aside` live card. Returns null for `BtwNote` and `BtwToMain` nodes. */
export function parseBtwAside(surfaceId: string, node: TspNode): TspBtwAside | null {
	if (!isBtwAsideCard(node)) return null;
	const headRow = findRole(node, TSP_ROLES.btwAsideHead);
	const foldedRow = findRole(node, TSP_ROLES.btwAsideFolded);
	const folded = foldedRow !== undefined && headRow === undefined;
	const head = headRow ?? foldedRow ?? node;
	const questionNode = findRole(head, TSP_ROLES.btwAsideQuestion) ?? findRole(node, TSP_ROLES.btwAsideQuestion);
	const { question, inlineRequest } = parseAsideQuestion(textValue(questionNode));

	const answerNode = findRole(node, TSP_ROLES.btwAsideAnswer);
	const answer =
		answerNode?.k === "md"
			? (answerNode.p?.text ?? "")
			: answerNode?.k === "text"
				? plainTspText(answerNode.p?.spans ?? answerNode.p?.text)
				: "";

	let hasSpinner = false;
	for (const child of walkVisibleNodes(head)) {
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
	const request = requestText || inlineRequest || null;

	const errorNode = findRole(node, TSP_ROLES.btwAsideError);
	const errorText = plainTspText(textValue(errorNode)).trim();
	const error = errorText || null;

	const noteNode = findRole(node, TSP_ROLES.btwAsideNote);
	const noteText = noteNode ? plainTspText(textValue(noteNode)).trim() : "";
	const note: TspBtwAsideNote | null = noteNode && noteText ? { text: noteText, tone: noteTone(noteNode) } : null;
	const toggleNodeId = findToggleNodeId(node);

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
		folded,
		toggleNodeId,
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
