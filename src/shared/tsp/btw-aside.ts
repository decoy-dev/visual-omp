import type { TspNode, TspText } from "../tsp";
import { isReplicatedRole, TSP_ACTIONS, TSP_ROLES } from "./constants";
import { liveSurfaces, plainTspText, region, type TspSurfaces } from "./tree";

export type TspBtwAsideToggleAction =
	| typeof TSP_ACTIONS.asideToggle
	| typeof TSP_ACTIONS.btwExpand
	| typeof TSP_ACTIONS.btwFold;

export interface TspBtwAsideNote {
	text: string;
	tone: "muted" | "success" | "warning" | "error";
}

export interface TspBtwAsideTurn {
	question: string | null;
	answer: string;
	request: string | null;
	error: string | null;
	note: TspBtwAsideNote | null;
}

export interface TspBtwAside {
	surfaceId: string;
	nodeId: string;
	question: string;
	answer: string;
	request: string | null;
	error: string | null;
	note: TspBtwAsideNote | null;
	turns?: readonly TspBtwAsideTurn[];
	running: boolean;
	passed: boolean;
	folded: boolean;
	toggleNodeId: string | null;
	toggleAction: TspBtwAsideToggleAction | null;
}

const ASIDE_TOGGLE_ACTIONS: ReadonlySet<string> = new Set([
	TSP_ACTIONS.asideToggle,
	TSP_ACTIONS.btwExpand,
	TSP_ACTIONS.btwFold,
]);

export function isAsideToggleAction(action: string): action is TspBtwAsideToggleAction {
	return ASIDE_TOGGLE_ACTIONS.has(action);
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

function findToggleControl(node: TspNode, folded: boolean): { id: string; action: TspBtwAsideToggleAction } | null {
	const preferred = folded ? TSP_ACTIONS.btwExpand : TSP_ACTIONS.btwFold;
	let fallback: { id: string; action: TspBtwAsideToggleAction } | null = null;
	for (const candidate of walkVisibleNodes(node)) {
		if (candidate.k === "button" && (candidate.p?.disabled === true || typeof candidate.p?.disabled === "string" || candidate.p?.busy)) continue;
		const actions = candidate.p?.actions;
		const click = !Array.isArray(actions) ? actions?.click : undefined;
		if (!click || !isAsideToggleAction(click)) continue;
		if (click === preferred) return { id: candidate.id, action: click };
		if (!fallback) fallback = { id: candidate.id, action: click };
	}
	return fallback;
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

function spanTone(tokens: readonly string[]): TspBtwAsideNote["tone"] {
	if (tokens.includes("error")) return "error";
	if (tokens.includes("success")) return "success";
	if (tokens.includes("warning")) return "warning";
	return "muted";
}

function noteTone(node: TspNode): TspBtwAsideNote["tone"] {
	const value = textValue(node);
	if (Array.isArray(value)) {
		for (const span of value) {
			const tone = spanTone(span.s?.split(/\s+/) ?? []);
			if (tone !== "muted") return tone;
		}
	}
	if (node.p?.tone === "error") return "error";
	if (node.p?.tone === "success") return "success";
	if (node.p?.tone === "warning") return "warning";
	return "muted";
}

function readAnswerText(answerNode: TspNode | undefined): string {
	return answerNode?.k === "md"
		? (answerNode.p?.text ?? "")
		: answerNode?.k === "text"
			? plainTspText(answerNode.p?.spans ?? answerNode.p?.text)
			: "";
}

function readRequestText(requestNode: TspNode | undefined): string | null {
	const rawRequest = textValue(requestNode);
	const requestText =
		mutedSpanText(rawRequest)
		?? plainTspText(rawRequest).replace(/^→\s*/, "").trim();
	return requestText || null;
}

function readNote(noteNode: TspNode | undefined): TspBtwAsideNote | null {
	if (!noteNode) return null;
	const noteText = plainTspText(textValue(noteNode)).trim();
	return noteText ? { text: noteText, tone: noteTone(noteNode) } : null;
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

function parseFollowUpQuestion(value: TspText | undefined): { question: string; note: TspBtwAsideNote | null } {
	if (Array.isArray(value)) {
		const visible = value.filter(span => {
			const tokens = span.s?.split(/\s+/) ?? [];
			return !tokens.includes("hide") && !tokens.includes("icon");
		});
		if (visible.length >= 2) {
			const separator = visible.at(-2)!;
			const trailing = visible.at(-1)!;
			const sepTokens = separator.s?.split(/\s+/) ?? [];
			const trailingText = trailing.t.trim();
			if (sepTokens.includes("dim") && separator.t.trim() === "" && trailingText.length > 0) {
				const question = visible.slice(0, -2).map(span => span.t).join("").trim();
				return {
					question,
					note: { text: trailingText, tone: spanTone(trailing.s?.split(/\s+/) ?? []) },
				};
			}
		}
		return { question: visible.map(span => span.t).join("").trim(), note: null };
	}
	return { question: plainTspText(value).trim(), note: null };
}

function questionBadge(value: TspText | undefined): "aside" | "btw" | null {
	if (Array.isArray(value)) {
		const first = value.find(span => {
			const tokens = span.s?.split(/\s+/) ?? [];
			return !tokens.includes("hide") && !tokens.includes("icon");
		});
		if (first) {
			const tokens = first.s?.split(/\s+/) ?? [];
			if (tokens.includes("accent")) {
				const label = first.t.trim();
				if (/(?:^|\s)aside$/i.test(label)) return "aside";
				if (/(?:^|\s)btw$/i.test(label)) return "btw";
			}
		}
	}
	const text = plainTspText(value).trim();
	if (/^(?:(?!btw\s)\S+\s+)?aside(?:\s|$)/i.test(text)) return "aside";
	if (/^(?:(?!aside\s)\S+\s+)?btw(?:\s|$)/i.test(text)) return "btw";
	return null;
}

/** True when `node` is an omp 19.8.10+ `BtwNote` rendered inside `SideAnswerShell` (`omp.btw.aside`). */
export function isBtwNoteCard(node: TspNode): boolean {
	if (!hasAsideShell(node)) return false;
	const headRow = findRole(node, TSP_ROLES.btwAsideHead);
	const foldedRow = findRole(node, TSP_ROLES.btwAsideFolded);
	const head = headRow ?? foldedRow ?? node;
	const questionNode = findRole(head, TSP_ROLES.btwAsideQuestion) ?? findRole(node, TSP_ROLES.btwAsideQuestion);
	// omp 19.8.15+ unifies mid-turn asides and /btw notes under BtwCard, so the header badge takes priority.
	const badge = questionBadge(textValue(questionNode));
	if (badge === "aside") return false;
	if (badge === "btw") return true;
	for (const candidate of walkVisibleNodes(node)) {
		if (candidate.p?.role === TSP_ROLES.btwAsideTurn) return true;
		const actions = candidate.p?.actions;
		if (!Array.isArray(actions) && actions?.click && BTW_NOTE_CLICK_ACTIONS.has(actions.click)) return true;
	}
	return false;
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

function collectTurnNodes(node: TspNode): TspNode[] {
	const turns: TspNode[] = [];
	const visit = (candidate: TspNode): void => {
		if (candidate.p?.hidden) return;
		if (candidate.p?.role === TSP_ROLES.btwAsideTurn) {
			turns.push(candidate);
			return;
		}
		for (const child of candidate.c ?? []) visit(child);
	};
	visit(node);
	return turns;
}

function findOuterNote(node: TspNode, head: TspNode): TspBtwAsideNote | null {
	const headNote = readNote(findRole(head, TSP_ROLES.btwAsideNote));
	if (headNote) return headNote;
	let fallback: TspBtwAsideNote | null = null;
	const visit = (candidate: TspNode): void => {
		if (candidate.p?.hidden || candidate.p?.role === TSP_ROLES.btwAsideTurn) return;
		if (candidate.p?.role === TSP_ROLES.btwAsideNote && !fallback) {
			fallback = readNote(candidate);
			return;
		}
		for (const child of candidate.c ?? []) visit(child);
	};
	visit(node);
	return fallback;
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

	let hasSpinner = false;
	for (const child of walkVisibleNodes(head)) {
		if (child.k === "spinner") {
			hasSpinner = true;
			break;
		}
	}

	const toggle = findToggleControl(node, folded);
	const turnNodes = collectTurnNodes(node);
	if (turnNodes.length > 0) {
		let streaming = false;
		const turns: TspBtwAsideTurn[] = turnNodes.map(turnNode => {
			const turnQuestionNode = findRole(turnNode, TSP_ROLES.btwAsideQuestion);
			const parsedQuestion = turnQuestionNode ? parseFollowUpQuestion(textValue(turnQuestionNode)) : null;
			const answerNode = findRole(turnNode, TSP_ROLES.btwAsideAnswer);
			if (answerNode?.k === "md" && answerNode.p?.stream === true) streaming = true;
			const errorText = plainTspText(textValue(findRole(turnNode, TSP_ROLES.btwAsideError))).trim();
			const turnNote = readNote(findRole(turnNode, TSP_ROLES.btwAsideNote)) ?? parsedQuestion?.note ?? null;
			return {
				question: parsedQuestion?.question || null,
				answer: readAnswerText(answerNode),
				request: readRequestText(findRole(turnNode, TSP_ROLES.btwAsideRequest)),
				error: errorText || null,
				note: turnNote,
			};
		});
		const firstTurn = turns[0]!;
		return {
			surfaceId,
			nodeId: node.id,
			question,
			answer: firstTurn.answer,
			request: firstTurn.request ?? inlineRequest ?? null,
			error: firstTurn.error,
			note: findOuterNote(node, head),
			turns,
			running: hasSpinner || streaming,
			passed: node.p?.tone === "success",
			folded,
			toggleNodeId: toggle?.id ?? null,
			toggleAction: toggle?.action ?? null,
		};
	}

	const answerNode = findRole(node, TSP_ROLES.btwAsideAnswer);
	const answer = readAnswerText(answerNode);
	const running = hasSpinner || (answerNode?.k === "md" && answerNode.p?.stream === true);
	const request = readRequestText(findRole(node, TSP_ROLES.btwAsideRequest)) ?? inlineRequest ?? null;
	const errorText = plainTspText(textValue(findRole(node, TSP_ROLES.btwAsideError))).trim();
	const error = errorText || null;
	const note = readNote(findRole(node, TSP_ROLES.btwAsideNote));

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
		toggleNodeId: toggle?.id ?? null,
		toggleAction: toggle?.action ?? null,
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
