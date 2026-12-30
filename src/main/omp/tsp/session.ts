import { z } from "zod";
import { TSP_DEFAULT_APC_LIMIT, TSP_DEFAULT_CREDITS, TSP_KINDS, TSP_VERSION, type TspEvent, type TspFrame, type TspNode, type TspOpen } from "../../../shared/tsp";
import type { TspAvailability, TspSurfaceSnapshot } from "../../../shared/tsp-host";
import { TspRendererEvent } from "../../../shared/tsp-host.schema";
import { liveSurfaces, openOverlay, screenSurface, walkNodes } from "../../../shared/tsp/view-state";
import { isAskCardAction, isAskFormAction, isConsoleAction, isHookNode, isHookPickAction, isJobsSourceAction, isKnownAction, isLiveVoiceAction, isPlanReviewChoiceAction, isPlanTierAction, TSP_ACTIONS, TSP_NOTICE_ROLES, TSP_ROLES } from "../../../shared/tsp/roles";
import { hookAnswerEvents } from "../../../shared/tsp/dialogs";
import { TspHookAnswer } from "../../../shared/tsp/dialogs.schema";
import { planReview } from "../../../shared/tsp/plan-review";
import { pauseOverlay } from "../../../shared/tsp/pause";
import { wrappedOfferOverlay } from "../../../shared/tsp/wrapped";
import { advisorActionEvents, advisorOverlay } from "../../../shared/tsp/advisor";
import { TspAdvisorAction } from "../../../shared/tsp/advisor.schema";
import { commandNodeText } from "../../../shared/tsp/command-result";
import { TspDocument } from "./apply";
import { encodeTspJson } from "./encode";
import type { TspMessage } from "./stream";
import { composerFacts, editorSuggestions } from "./composer";
import { assertBtwEvent, BTW_SEND_BLOCKED_REASON, projectBtw } from "../../../shared/tsp/btw";
import { isAsideToggleAction, isBtwAsideCard } from "../../../shared/tsp/btw-aside";
import { assertShellEvent, shellProps } from "../../../shared/tsp/shell";
import { bracketedPaste } from "../../../shared/bracketed-paste";

/**
 * Kinds advertised to omp in `hello.kinds`. `TSP_KINDS` accepts the full wire grammar so
 * unconditional emitters (such as omp 19.1's Jobs panel `menu` and omp 19.2's PlanReview `doc` and
 * `buttons`) never fail the stream, while omitting `web`, `buttons`, `doc` and `el` (alongside
 * `features: []`) keeps omp on fallback presentations such as semantic pickers instead of
 * interactive in-place document editors, web frames, or raw CSS-styled `el` graphs.
 * `projectPlanReview` supports both legacy `md` + `list` layouts and omp 19.2's `doc` + `dock` layout.
 */
export const TSP_ADVERTISED_KINDS = TSP_KINDS.filter(kind => kind !== "web" && kind !== "buttons" && kind !== "doc" && kind !== "el");

const Query = z.object({ q: z.string(), v: z.array(z.number()).optional(), features: z.array(z.string()).optional() });
const Open = z.object({ id: z.string().min(1), mode: z.enum(["inline", "screen"]), title: z.string().optional(), role: z.string().optional(), adopt: z.boolean().optional() });
interface WireNode { id: string; k: string; p?: Record<string, unknown>; c?: WireNode[] }
const Node: z.ZodType<WireNode> = z.lazy(() => z.object({
	id: z.string(), k: z.string(), p: z.record(z.string(), z.unknown()).optional(), c: z.array(Node).optional(),
}));
const Id = z.string();
const Before = z.string().nullable();
const SafeOp = z.union([
	z.tuple([z.literal("add"), Id, Id, Before, Node]),
	z.tuple([z.literal("set"), Id, z.record(z.string(), z.unknown())]),
	z.tuple([z.literal("text"), Id, z.string(), z.string()]),
	z.tuple([z.literal("splice"), Id, z.number().finite(), z.number().finite(), z.string()]),
	z.tuple([z.literal("move"), Id, Id, Before]),
	z.tuple([z.literal("del"), Id]),
	z.tuple([z.literal("settle"), Id]),
	z.tuple([z.literal("focus"), z.string().nullable()]),
	z.tuple([z.literal("reveal"), Id, z.string()]),
	z.tuple([z.literal("scroll"), Id, z.string()]),
	z.tuple([z.literal("suspend")]),
	z.tuple([z.literal("resume")]),
]);
const Frame = z.object({ sf: z.string().min(1), s: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), ops: z.array(SafeOp) });
const Close = z.object({ id: z.string().min(1), keep: z.boolean() });

interface Surface {
	open: TspOpen;
	doc: TspDocument;
	sequence: number;
	nodeVersions: Map<string, number>;
	closed: boolean;
}

export interface TspEditorTarget {
	surfaceId: string;
	editorId: string;
	epoch: number;
	assertCurrent(): void;
	ended(): boolean;
}

/** A rich ask replaces the dock editor. It never grants input to another focused or dock-owned UI. */
function askEditorOwnsDock(surfaces: readonly TspSurfaceSnapshot[]): boolean {
	const live = liveSurfaces(surfaces);
	const main = live.filter(surface => surface.open.mode === "inline" && surface.open.role === TSP_ROLES.session);
	if (live.length !== 1 || main.length !== 1) return false;
	const surface = main[0]!;
	const dock = surface.document.c?.find(node => node.id === "dock");
	if (!dock) return false;
	const dockNodes = [...walkNodes(dock)];
	const asks = dockNodes.filter(node => node.p?.role === TSP_ROLES.editorAsk || node.p?.role === TSP_ROLES.editorAskHidden);
	if (asks.length !== 1) return false;
	const subtree = [...walkNodes(asks[0]!)];
	if (subtree.some(node => node.k === "editor" && node.p?.mode === "PTY")) return false;
	const askNodes = new Set(subtree.map(node => node.id));
	if (live.some(candidate => candidate.focus !== null && (candidate !== surface || !askNodes.has(candidate.focus)))) return false;
	if (live.some(candidate => [...walkNodes(candidate.document)].some(node => node.p?.role === TSP_ROLES.composerFocus))) return false;
	return !dockNodes.some(node => !askNodes.has(node.id) && (
		node.p?.role?.startsWith(TSP_ROLES.editor) || node.p?.role === TSP_ROLES.approval || node.p?.role === TSP_ROLES.dockDialog || node.k === "editor" || node.k === "input" || node.k === "picker" || node.k === "list" || node.k === "tree"
	));
}

/**
 * From omp 19.0.0 a question waits as a card in the transcript (`omp.ask.card`) instead of replacing the dock editor,
 * and the session surface keeps no focused node while it does. Like the ask editor, it never grants input to other UI.
 */
function hasEnabledMenuItem(items: readonly unknown[] | undefined, act: string): boolean {
	return !!items?.some(entry => {
		if (typeof entry === "string") return entry !== "-" && entry !== "---" && entry === act;
		if (!entry || typeof entry !== "object") return false;
		const item = entry as { id?: unknown; disabled?: unknown; hidden?: unknown; items?: readonly unknown[] };
		if (item.hidden === true || item.disabled === true || typeof item.disabled === "string") return false;
		if ("id" in item && item.id === act) return true;
		return hasEnabledMenuItem(item.items, act);
	});
}

function askCardWaits(surfaces: readonly TspSurfaceSnapshot[]): boolean {
	const live = liveSurfaces(surfaces);
	const main = live.filter(surface => surface.open.mode === "inline" && surface.open.role === TSP_ROLES.session);
	if (live.length !== 1 || main.length !== 1) return false;
	const nodes = [...walkNodes(main[0]!.document)];
	if (nodes.some(node => node.p?.role === TSP_ROLES.composerFocus)) return false;
	const cards = nodes.filter(node => node.p?.role === TSP_ROLES.askCard && !node.p?.hidden);
	if (cards.length !== 1) return false;
	const cardNodes = [...walkNodes(cards[0]!)];
	if (cardNodes.some(node => node.k === "editor" && node.p?.mode === "PTY")) return false;
	return main[0]!.focus === null || cardNodes.some(node => node.id === main[0]!.focus);
}

export const TSP_ACCEPTED_VERBS = ["q", "o", "f", "x"] as const;
export const TSP_ACCEPTED_VERB_SET: ReadonlySet<string> = new Set(TSP_ACCEPTED_VERBS);

export type TspUpdate = "hello" | "open" | "frame" | "close";

export interface TspUpdateDetail {
	readonly rootAdded?: boolean;
	readonly nonDelOpErrors?: number;
}

export interface TspErrorDetail {
	readonly sf?: string;
	readonly s?: number;
	readonly op?: number;
}

/** A document or protocol transition refused input before any application bytes were written. */
export class TspInputStateError extends Error {}

/** Image input failed after staging; the message carries the recovery contract across IPC. */
export class TspImageSubmissionError extends TspInputStateError {
	constructor(readonly recovery: "restored" | "required", reason: string) {
		super(`omp screen: Image submission ${recovery === "restored" ? "was restored." : "needs recovery."} ${reason}`);
	}
}

/**
 * omp owns document content and submission semantics. The app applies its semantic documents
 * and validates renderer interaction at the serialized writer. Hook answers require a separate
 * host-owned arbitration transaction. No blobs or aside layout are advertised.
 * Each applied surface frame returns a cumulative ack, coalesced while the writer is occupied.
 */
export class TspSession {
	readonly #write: (data: string) => Promise<void> | void;
	readonly #onUpdate: (reason: TspUpdate, surface?: string, detail?: TspUpdateDetail) => void;
	readonly #onError: (error: Error, detail?: TspErrorDetail) => void;
	readonly #suppressOpErrors: () => boolean;
	#surfaces = new Map<string, Surface>();
	#pendingAcks = new Map<string, number>();
	#tail: Promise<void> = Promise.resolve();
	#negotiated = false;
	#epoch = 0;
	#refreshingInline: string | null = null;
	#programFeatures = new Set<string>();
	#cols: number;
	#dark: boolean;
	#reduceMotion: boolean;
	readonly #publishedNodes = new WeakMap<TspNode, TspNode>();
	readonly #waiters = new Set<() => void>();

	constructor(options: {
		write: (data: string) => Promise<void> | void;
		onUpdate?: (reason: TspUpdate, surface?: string, detail?: TspUpdateDetail) => void;
		onError?: (error: Error, detail?: TspErrorDetail) => void;
		suppressOpErrors?: () => boolean;
		cols: number;
		dark: boolean;
		reduceMotion: boolean;
	}) {
		this.#write = options.write;
		this.#onUpdate = options.onUpdate ?? (() => {});
		this.#onError = options.onError ?? (() => {});
		this.#suppressOpErrors = options.suppressOpErrors ?? (() => false);
		this.#cols = options.cols;
		this.#dark = options.dark;
		this.#reduceMotion = options.reduceMotion;
	}

	/** Drain the serialized protocol writer, including cumulative acknowledgments. */
	drain(): Promise<void> {
		return this.#tail;
	}

	/** Pins the actual editor lifetime, including ids reused within the same surface and epoch. */
	pinEditor(surfaceAllowed: (surface: string) => boolean = () => true): TspEditorTarget {
		const facts = composerFacts(this.snapshot().surfaces.filter(surface => surfaceAllowed(surface.open.id)));
		const surface = this.#surfaces.get(facts.surfaceId!);
		if (!surface || !facts.editorId) throw new TspInputStateError("omp screen: The main editor is not available.");
		const editorId = facts.editorId;
		const epoch = this.#epoch;
		const version = surface.nodeVersions.get(editorId);
		const ended = () => epoch !== this.#epoch || this.#surfaces.get(surface.open.id) !== surface || surface.closed
			|| surface.nodeVersions.get(editorId) !== version || surface.doc.get(editorId)?.k !== "editor";
		return { surfaceId: surface.open.id, editorId, epoch, ended, assertCurrent: () => {
			if (ended()) throw new TspInputStateError("omp screen: The original editor changed.");
			if (surface.doc.suspended || !surfaceAllowed(surface.open.id)) throw new TspInputStateError("omp screen: The original editor is temporarily unavailable.");
			const current = composerFacts(this.snapshot().surfaces.filter(surface => surfaceAllowed(surface.open.id)));
			if (current.surfaceId !== surface.open.id || current.editorId !== editorId) throw new TspInputStateError("omp screen: The original editor changed.");
		} };
	}

	#registerInputNodes(surface: Surface, node: WireNode): void {
		if (node.k === "editor" || node.k === "shell") surface.nodeVersions.set(node.id, (surface.nodeVersions.get(node.id) ?? 0) + 1);
		for (const child of node.c ?? []) this.#registerInputNodes(surface, child);
	}

	imageCount(surfaceId: string): number {
		const surface = this.#surfaces.get(surfaceId);
		if (!surface || surface.closed) return 0;
		const chips = [...walkNodes(surface.doc.snapshot())].find(node => node.p?.role === TSP_ROLES.composerChips);
		return chips ? [...walkNodes(chips)].filter(node => node.k === "image").length : 0;
	}

	/** Native edits bypass omp's async paste queue. Keep the host lock until the paste is reflected. */
	async paste(text: string, assertCurrent: () => void, surfaceAllowed: (surface: string) => boolean): Promise<void> {
		const target = this.pinEditor(surfaceAllowed);
		const before = composerFacts(this.snapshot().surfaces);
		const images = this.imageCount(target.surfaceId);
		const tokens = text.match(/(?:\\.|[^\s])+/g) ?? [];
		const imagePaths = tokens.length > 0 && tokens.every(token => /\.(?:png|jpe?g|gif|webp)$/i.test(token));
		const check = () => { assertCurrent(); target.assertCurrent(); };
		await this.#enqueue(() => {
			check();
			if (!this.availability(surfaceAllowed).available) throw new TspInputStateError("omp screen: The main editor is not ready for a paste.");
			return this.#write(bracketedPaste(text));
		});
		await this.waitFor(() => imagePaths ? this.imageCount(target.surfaceId) >= images + tokens.length
			: composerFacts(this.snapshot().surfaces).text !== before.text || this.imageCount(target.surfaceId) > images,
		check, 8000, "omp screen: omp did not finish the paste. Check its editor before sending again.");
	}

	/** Document waits never occupy the protocol writer, so credits keep flowing. */
	waitFor(predicate: () => boolean, assertCurrent: () => void, timeoutMs: number, reason: string): Promise<void> {
		const result = Promise.withResolvers<void>();
		const finish = (error?: unknown) => {
			clearTimeout(timer);
			this.#waiters.delete(check);
			if (error) result.reject(error); else result.resolve();
		};
		const check = () => {
			try { assertCurrent(); if (predicate()) finish(); }
			catch (error) { finish(error); }
		};
		const timer = setTimeout(() => finish(new TspInputStateError(reason)), timeoutMs);
		this.#waiters.add(check);
		check();
		return result.promise;
	}

	#updated(reason: TspUpdate, surface?: string, detail?: TspUpdateDetail): void {
		this.#onUpdate(reason, surface, detail);
		for (const check of this.#waiters) check();
	}

	/** Bound shell data before snapshots and their derived patches can cross renderer IPC. */
	#snapshotNode(node: TspNode): TspNode {
		const cached = this.#publishedNodes.get(node);
		if (cached) return cached;
		const children = node.c?.map(child => this.#snapshotNode(child));
		const changed = children?.some((child, index) => child !== node.c![index]);
		// An omitted presentation is an unavailable marker. Keep identity and hidden state for matching and recovery.
		const result: TspNode = node.k === "shell" && !shellProps(node.p)
			? { id: node.id, k: "shell", ...(node.p?.hidden ? { p: { hidden: true } } : {}), ...(children ? { c: children } : {}) } as TspNode
			: changed ? { ...node, c: children } as TspNode : node;
		this.#publishedNodes.set(node, result);
		return result;
	}

	snapshot(): { negotiated: boolean; epoch: number; surfaces: TspSurfaceSnapshot[] } {
		return {
			negotiated: this.#negotiated,
			epoch: this.#epoch,
			surfaces: [...this.#surfaces.values()].map(surface => ({
				open: { ...surface.open }, sequence: surface.sequence, closed: surface.closed,
				document: this.#snapshotNode(surface.doc.snapshot()), focus: surface.doc.focus,
				suspended: surface.doc.suspended, settled: [...surface.doc.settled],
			})),
		};
	}

	receive(message: TspMessage): void {
		// Unknown verbs (including blobs and stylesheets, which we do not advertise) are deliberately ignored.
		if (!TSP_ACCEPTED_VERB_SET.has(message.verb)) return;
		let body: unknown;
		try { body = JSON.parse(message.body); }
		catch { this.#report("Invalid TSP JSON"); return; }
		switch (message.verb) {
			case "q": {
				const query = Query.safeParse(body);
				if (!query.success) { this.#report("Invalid TSP query"); return; }
				if (query.data.q !== "hello" || !query.data.v?.includes(TSP_VERSION)) return;
				// A replacement process may reuse this transport and every surface id.
				this.#epoch++;
				this.#surfaces.clear();
				this.#pendingAcks.clear();
				this.#refreshingInline = null;
				this.#programFeatures = new Set(query.data.features);
				// First reply precedes every event, including acks for optimistic native frames.
				// Notify omp that visual-omp owns checkout/git/PR display so hosted omp skips redundant VCS polling.
				this.#internal(this.#enqueue(() => this.#write(
					encodeTspJson("r", {
						r: "hello", v: TSP_VERSION, term: "visual-omp", kinds: TSP_ADVERTISED_KINDS, features: [],
						apc: TSP_DEFAULT_APC_LIMIT, credits: TSP_DEFAULT_CREDITS, cols: this.#cols,
						dark: this.#dark, reduceMotion: this.#reduceMotion,
					}) + encodeTspJson("e", { ev: "checkout", shown: true }),
				)));
				this.#negotiated = true;
				this.#updated("hello");
				return;
			}
			case "o": {
				const open = Open.safeParse(body);
				if (!open.success) { this.#report("Invalid TSP surface"); return; }
				if (open.data.mode === "inline" && !open.data.adopt) this.#refreshingInline = null;
				const previous = this.#surfaces.get(open.data.id);
				if (open.data.adopt && !previous) {
					this.#internal(this.#enqueue(() => this.#write(encodeTspJson("e", { ev: "gone", ids: [open.data.id] }))));
					return;
				}
				if (open.data.adopt && previous) {
					previous.open = open.data;
					previous.closed = false;
				} else {
					this.#surfaces.set(open.data.id, { open: open.data, doc: new TspDocument(open.data.id), sequence: 0, closed: false, nodeVersions: new Map() });
				}
				this.#updated("open", open.data.id);
				return;
			}
			case "f": {
				const frame = Frame.safeParse(body);
				if (!frame.success) { this.#report("Invalid TSP frame"); return; }
				// Frames already in the PTY before `gone` belong to the evicted inline document.
				if (frame.data.sf === this.#refreshingInline) return;
				const surface = this.#surfaces.get(frame.data.sf);
				if (!surface || surface.closed) { this.#report("Frame for an unavailable TSP surface", frame.data.sf, frame.data.s); return; }
				if (frame.data.s > surface.sequence) {
					const errors = surface.doc.applyFrame(frame.data as TspFrame);
					const failedOps = new Set(errors.map(error => error.op));
					let rootAdded = false;
					for (const [index, op] of frame.data.ops.entries()) {
						if (op[0] === "add" && !failedOps.has(index)) {
							this.#registerInputNodes(surface, op[4]);
							if (op[2] === frame.data.sf) rootAdded = true;
						}
					}
					const nonDelOpErrors = errors.filter(error => frame.data.ops[error.op]?.[0] !== "del").length;
					surface.sequence = frame.data.s;
					if (!this.#suppressOpErrors()) {
						for (const error of errors) this.#report(error.msg, frame.data.sf, error.s, error.op);
					}
					this.#updated("frame", frame.data.sf, { rootAdded, nonDelOpErrors });
				}
				this.#ack(frame.data.sf);
				return;
			}
			case "x": {
				const close = Close.safeParse(body);
				if (!close.success) { this.#report("Invalid TSP close"); return; }
				const surface = this.#surfaces.get(close.data.id);
				if (!surface) return;
				if (close.data.keep) { surface.doc.close(); surface.closed = true; }
				else this.#surfaces.delete(close.data.id);
				this.#updated("close", close.data.id);
			}
		}
	}

	/** Called under the host's application input lock for renderer-originated events. */
	send(input: unknown, assertCurrent?: () => void): Promise<void> {
		if (!this.#negotiated) return Promise.reject(new Error("omp screen: The protocol has not negotiated yet."));
		const parsed = TspRendererEvent.safeParse(input);
		if (!parsed.success) return Promise.reject(new Error("omp screen: Invalid renderer event."));
		const event = parsed.data;
		const epoch = this.#epoch;
		const initialSurface = this.#surfaces.get(event.sf);
		const shellTarget = "id" in event && initialSurface?.doc.get(event.id)?.k === "shell"
			? { surface: initialSurface, version: initialSurface.nodeVersions.get(event.id) } : null;
		return this.#enqueue(async () => {
			assertCurrent?.();
			if (epoch !== this.#epoch) throw new TspInputStateError("omp screen: The semantic screen restarted.");
			if (event.ev === "action" && !isKnownAction(event.act)) throw new TspInputStateError(`omp screen: The omp action ${event.act} is not supported by visual-omp.`);
			assertBtwEvent(this.snapshot().surfaces, event);
			if (["send", "edit", "undo"].includes(event.ev) && !this.#programFeatures.has(event.ev)) throw new Error(`omp screen: omp does not accept ${event.ev} events.`);
			if (event.ev !== "visible" && this.hasHookDialog() || event.ev === "action" && isHookPickAction(event.act)) {
				throw new TspInputStateError("omp screen: This question requires the guarded question answer controls.");
			}
			const surface = this.#surfaces.get(event.sf);
			if (!surface || surface.closed || surface.doc.suspended) throw new TspInputStateError("omp screen: The target surface is no longer available.");
			if ("id" in event) {
				const node = surface.doc.get(event.id);
				if (!node) throw new TspInputStateError("omp screen: The target node is no longer available.");
				if (shellTarget || node.k === "shell" || event.ev === "action" && event.act === TSP_ACTIONS.shellViz) {
					assertShellEvent({ open: surface.open, sequence: surface.sequence, closed: surface.closed,
						document: surface.doc.snapshot(), focus: surface.doc.focus, suspended: surface.doc.suspended, settled: [] }, event);
					if (!shellTarget || shellTarget.surface !== surface || surface.nodeVersions.get(event.id) !== shellTarget.version || node.k !== "shell") {
						throw new TspInputStateError("omp screen: The original shell visualization changed.");
					}
				}
				if (event.ev === "action" && (event.act === TSP_ACTIONS.model || event.act === TSP_ACTIONS.thinkingCycle)
					&& node.p?.actions?.click !== event.act) throw new TspInputStateError("omp screen: The target no longer offers this model or thinking action.");
				if (event.ev === "action" && isAskFormAction(event.act)) {
					const doc = surface.doc.snapshot();
					const form = [...walkNodes(doc)].find(root => (root.p?.role === TSP_ROLES.editorAsk || root.p?.role === TSP_ROLES.editorAskHidden || root.p?.role === TSP_ROLES.askCard) && visibleDescendant(root, node.id));
					if (!form || !visibleDescendant(doc, node.id) || Array.isArray(node.p?.actions) || node.p?.actions?.click !== event.act || node.k === "button" && (node.p?.disabled === true || typeof node.p?.disabled === "string" || node.p?.busy)) throw new TspInputStateError("omp screen: The form no longer offers this action.");
				}
				if (event.ev === "action" && event.act === TSP_ACTIONS.remove) {
					if (node.k !== "attachment" || node.p?.removable !== true || !visibleDescendant(surface.doc.snapshot(), node.id)) {
						throw new TspInputStateError("omp screen: That attachment can no longer be removed.");
					}
				}
				if (event.ev === "action" && isAskCardAction(event.act)) {
					const card = [...walkNodes(surface.doc.snapshot())].find(root => root.p?.role === TSP_ROLES.askCard && !root.p?.hidden && [...walkNodes(root)].some(child => child.id === node.id));
					if (!card || Array.isArray(node.p?.actions) || node.p?.actions?.click !== event.act || node.k === "button" && (node.p?.disabled === true || typeof node.p?.disabled === "string" || node.p?.busy)) throw new TspInputStateError("omp screen: The question card no longer offers this action.");
				}
				if (event.ev === "action" && isAsideToggleAction(event.act)) {
					const doc = surface.doc.snapshot();
					const validAside = [...walkNodes(doc)].some(root => isBtwAsideCard(root) && visibleDescendant(root, node.id));
					if (!validAside || !visibleDescendant(doc, node.id) || Array.isArray(node.p?.actions) || node.p?.actions?.click !== event.act || node.k === "button" && (node.p?.disabled === true || typeof node.p?.disabled === "string" || node.p?.busy)) {
						throw new TspInputStateError("omp screen: That side answer can no longer be toggled.");
					}
				}
				if (event.ev === "action" && (event.act === TSP_ACTIONS.pick || event.act === TSP_ACTIONS.confirm)) {
					const doc = surface.doc.snapshot();
					const validCard = [...walkNodes(doc)].some(root => root.p?.role === TSP_ROLES.setupChangedDefault && !root.p?.hidden && visibleDescendant(root, node.id));
					const allowedAction = event.act === TSP_ACTIONS.pick ? node.p?.actions?.click === TSP_ACTIONS.pick : node.p?.actions?.dblclick === TSP_ACTIONS.confirm;
					const props = node.p;
					const disabled = Boolean(props && (("disabled" in props && (props.disabled === true || typeof props.disabled === "string")) || ("busy" in props && props.busy)));
					if (event.act === TSP_ACTIONS.pick && (!validCard || !visibleDescendant(doc, node.id) || node.p?.role !== TSP_ROLES.setupChangedDefaultCard || Array.isArray(node.p?.actions) || !allowedAction || disabled)) {
						throw new TspInputStateError("omp screen: That choice can no longer be picked.");
					}
					if (event.act === TSP_ACTIONS.confirm && node.p?.role === TSP_ROLES.setupChangedDefaultCard && (!validCard || !visibleDescendant(doc, node.id) || Array.isArray(node.p?.actions) || !allowedAction || disabled)) {
						throw new TspInputStateError("omp screen: That choice can no longer be confirmed.");
					}
				}
				if (event.ev === "action" && isLiveVoiceAction(event.act)) {
					const doc = surface.doc.snapshot();
					const validLive = [...walkNodes(doc)].some(root => root.p?.role === TSP_ROLES.appLive && !root.p?.hidden && visibleDescendant(root, node.id));
					if (!validLive || !visibleDescendant(doc, node.id) || Array.isArray(node.p?.actions) || node.p?.actions?.click !== event.act || node.k === "button" && (node.p?.disabled === true || typeof node.p?.disabled === "string" || node.p?.busy)) {
						throw new TspInputStateError("omp screen: That voice call control is no longer available.");
					}
				}
				if (event.ev === "action" && isConsoleAction(event.act)) {
					const doc = surface.doc.snapshot();
					const validConsole = [...walkNodes(doc)].some(root => root.p?.role === TSP_ROLES.consoleOverlay && !root.p?.hidden && visibleDescendant(root, node.id));
					if (!validConsole || !visibleDescendant(doc, node.id) || Array.isArray(node.p?.actions) || node.p?.actions?.click !== event.act || node.k === "button" && (node.p?.disabled === true || typeof node.p?.disabled === "string" || node.p?.busy)) {
						throw new TspInputStateError("omp screen: That console control is no longer available.");
					}
				}
				if (event.ev === "action" && isJobsSourceAction(event.act)) {
					if (node.k !== "menu" || node.p?.hidden || node.p?.disabled === true || typeof node.p?.disabled === "string" || !hasEnabledMenuItem(node.p?.items, event.act)) {
						throw new TspInputStateError("omp screen: That job output source is no longer available.");
					}
				}
				if (event.ev === "action" && event.act === TSP_ACTIONS.closeTab) {
					if (node.k !== "tabs" || !visibleDescendant(surface.doc.snapshot(), node.id) || typeof event.value !== "string"
						|| !node.p?.items.some(item => item.id === event.value && typeof item.close === "string" && item.close.length > 0)) {
						throw new TspInputStateError("omp screen: That tab can no longer be closed.");
					}
				}
				if (event.ev === "action" && event.act === TSP_ACTIONS.compactionCancel) {
					if (node.k !== "meter" || !visibleDescendant(surface.doc.snapshot(), node.id)
						|| !node.p?.marks?.some(mark => mark.act === event.act)) {
						throw new TspInputStateError("omp screen: That queued compaction can no longer be cancelled.");
					}
				}
				if (event.ev === "action" && (isPlanReviewChoiceAction(event.act) || isPlanTierAction(event.act))) {
					const overlay = [...walkNodes(surface.doc.snapshot())].find(root => root.k === "overlay" && root.p?.role === TSP_ROLES.planReview && !root.p?.hidden && [...walkNodes(root)].some(child => child.id === node.id));
					if (!overlay) throw new TspInputStateError("omp screen: Plan Review is no longer available.");
					if (event.act === "refine") {
						const clickAction = Array.isArray(node.p?.actions) ? undefined : node.p?.actions?.click;
						if (node.k !== "button" || node.p?.hidden || node.p?.disabled === true || typeof node.p?.disabled === "string" || node.p?.busy || clickAction !== "refine") {
							throw new TspInputStateError("omp screen: Plan Review no longer offers Refine.");
						}
					} else if (node.k !== "menu" || node.p?.hidden || node.p?.disabled === true || typeof node.p?.disabled === "string" || !hasEnabledMenuItem(node.p?.items, event.act)) {
						throw new TspInputStateError("omp screen: Plan Review no longer offers that choice.");
					}
				}
				if ((event.ev === "select" || event.ev === "activate") && node.k === "tabs" && node.p?.role === TSP_ROLES.askQuestions
					&& !node.p.items.some(item => item.id === event.item)) throw new TspInputStateError("omp screen: The form question tab is no longer available.");
				if (event.ev === "activate" && node.k === "picker") {
					const item = node.p?.items?.find(item => item.id === event.item);
					if (!item || item.disabled) throw new TspInputStateError("omp screen: The picker item is no longer available.");
				}
				if (event.ev === "send" && ((node.k !== "editor" && node.k !== "input") || node.p?.sendable !== true)) throw new TspInputStateError("omp screen: The editor is not ready to send.");
				if (event.ev === "send") {
					const surfaces = this.snapshot().surfaces;
					if (screenSurface(surfaces)) throw new TspInputStateError("omp screen: Close the omp screen before sending a message.");
					if (projectBtw(surfaces)) throw new TspInputStateError(`omp screen: ${BTW_SEND_BLOCKED_REASON}`);
					if (composerFacts(surfaces).blockedBy === "panel") throw new TspInputStateError("omp screen: Close the open omp menu before sending a message.");
				}
				if (event.ev === "edit") {
					if ((node.k !== "editor" && node.k !== "input") || node.p?.readonly === true || event.len !== (node.p?.text?.length ?? 0)) throw new Error("omp screen: The editor changed before the edit could be applied.");
				}
			}
			await this.#write(encodeTspJson("e", event));
		});
	}
	/** Save and close share one write; scope and declarations are checked on the current document. */
	advisorAction(input: unknown, assertCurrent: () => void): Promise<void> {
		const parsed = TspAdvisorAction.safeParse(input);
		if (!parsed.success) return Promise.reject(new TspInputStateError("omp screen: Invalid advisor action."));
		const action = parsed.data;
		const epoch = this.#epoch;
		return this.#enqueue(() => {
			assertCurrent();
			if (!this.#negotiated || epoch !== this.#epoch) throw new TspInputStateError("omp screen: The semantic screen restarted.");
			if (this.hasHookDialog()) throw new TspInputStateError("omp screen: Answer the question before applying advisor configuration.");
			const surfaces = this.snapshot().surfaces;
			if (liveSurfaces(surfaces).some(surface => [...walkNodes(surface.document)].some(node => node.p?.role === TSP_ROLES.approval || node.p?.role === TSP_ROLES.approvalChoices))) throw new TspInputStateError("Answer the approval before applying advisor configuration.");
			const target = advisorOverlay(surfaces);
			if (!target || target.surface.open.id !== action.sf || target.node.id !== action.id) throw new TspInputStateError("The advisor configuration is no longer available.");
			const events = advisorActionEvents(target, action);
			return this.#write(events.map(event => encodeTspJson("e", event)).join(""));
		});
	}

	/** A complete local hook answer is one writer operation, with no yield between edit and submit. */
	answerHook(input: unknown, assertCurrent: (surfaceId: string, nodeId: string) => void): Promise<void> {
		const parsed = TspHookAnswer.safeParse(input);
		if (!parsed.success) return Promise.reject(new TspInputStateError("omp screen: Invalid question answer."));
		const answer = parsed.data;
		const epoch = this.#epoch;
		return this.#enqueue(() => {
			if (!this.#negotiated || epoch !== this.#epoch) throw new TspInputStateError("omp screen: The semantic screen restarted.");
			const surface = this.#surfaces.get(answer.sf);
			if (!surface || surface.closed || surface.doc.suspended) throw new TspInputStateError("omp screen: The target surface is no longer available.");
			const node = surface.doc.get(answer.id);
			if (!node) throw new TspInputStateError("omp screen: The question node is no longer available.");
			const events = hookAnswerEvents(node, answer);
			if (events.some(event => event.ev === "edit") && !this.#programFeatures.has("edit")) throw new TspInputStateError("omp screen: omp does not accept edit events.");
			assertCurrent(answer.sf, answer.id);
			return this.#write(events.length ? events.map(event => encodeTspJson("e", event)).join("") : "\x1b");
		});
	}
	/** Restart uses declared dismissal only. omp's editor suggestions do not block it: its submission closes them first. */
	async prepareRestart(assertCurrent: () => void, surfaceAllowed: (surface: string) => boolean = () => true): Promise<boolean> {
		assertCurrent();
		if (this.availability(surfaceAllowed).available) return true;
		const surfaces = this.snapshot().surfaces.filter(surface => surfaceAllowed(surface.open.id));
		if (this.hasHookDialog() || composerFacts(surfaces).blockedBy === "approval") return false;
		const screen = screenSurface(surfaces);
		const target = screen ? { surface: screen, node: screen.document } : openOverlay(surfaces, true);
		if (!target) return false;
		const controls = [...walkNodes(target.node)];
		const acts = target.node.p?.role === TSP_ROLES.wrapped
			? ([TSP_ACTIONS.close, TSP_ACTIONS.cancel, TSP_ACTIONS.later] as const)
			: ([TSP_ACTIONS.close, TSP_ACTIONS.cancel] as const);
		let dismissal: { id: string; act: "close" | "cancel" | "later" } | undefined;
		for (const act of acts) {
			for (const node of controls) {
				if (node.k === "button" && !node.p?.disabled && node.p?.actions?.click === act
					|| Array.isArray(node.p?.actions) && node.p.actions.some(action => action.id === act && !action.disabled)) {
					dismissal = { id: node.id, act };
					break;
				}
			}
			if (dismissal) break;
		}
		if (!dismissal) return false;
		const event = { ev: "action", sf: target.surface.open.id, ...dismissal } as const;
		const epoch = this.#epoch;
		await this.send(event, () => {
			assertCurrent();
			const current = this.#surfaces.get(event.sf);
			const node = current?.doc.get(event.id);
			if (epoch !== this.#epoch || !surfaceAllowed(event.sf) || current?.closed || !node
				|| !(node.k === "button" && !node.p?.disabled && node.p?.actions?.click === event.act
					|| Array.isArray(node.p?.actions) && node.p.actions.some(action => action.id === event.act && !action.disabled))) {
				throw new TspInputStateError("omp screen: The omp menu changed before it could close.");
			}
		});
		await this.waitFor(() => this.availability(surfaceAllowed).available, assertCurrent, 8000, "omp did not confirm that its menu closed.");
		return true;
	}
	/** The main editor's own suggestions: the list omp hoisted from that editor's surface. */
	#suggestionsOpen(surfaceAllowed: (surface: string) => boolean): boolean {
		const surfaces = this.snapshot().surfaces;
		const facts = composerFacts(surfaces.filter(surface => surfaceAllowed(surface.open.id)));
		const surface = facts.surfaceId ? liveSurfaces(surfaces).find(entry => entry.open.id === facts.surfaceId) : undefined;
		return !!surface && !!editorSuggestions(surface);
	}
	/** At the final write: suggestions omp reopened would drop a `send` or take its keys. */
	#assertNoSuggestions(surfaceId: string): void {
		const surface = liveSurfaces(this.snapshot().surfaces).find(entry => entry.open.id === surfaceId);
		if (surface && editorSuggestions(surface)) throw new TspInputStateError("omp screen: omp opened its suggestions before the message could be sent. Send it again.");
	}
	/**
	 * omp opens its editor suggestions when text before the cursor matches one (`#30` offers GitHub references). A
	 * `send` is dropped while they hold omp's focus, and Enter would accept one, so they close first: Escape closes a
	 * visible list and does nothing else (omp's `Editor` handles `tui.select.cancel` before any other key). Escape
	 * reaches whatever holds omp's input, so it goes only while the pinned main editor owns input with no menu,
	 * question or screen open. Without suggestions, `next` runs at once, so its checks stay synchronous.
	 */
	#afterSuggestions(assertCurrent: () => void, surfaceAllowed: (surface: string) => boolean, next: () => Promise<void>): Promise<void> {
		if (!this.#suggestionsOpen(surfaceAllowed)) return next();
		let target: TspEditorTarget;
		try { target = this.pinEditor(surfaceAllowed); } catch (error) { return Promise.reject(error); }
		const check = () => { assertCurrent(); target.assertCurrent(); };
		return this.#enqueue(() => {
			check();
			const availability = this.availability(surfaceAllowed);
			if (!availability.available) throw new TspInputStateError(`omp screen: The main editor is not ready to send. ${availability.reason}`);
			// A sendable approval prompt still counts as available, but Escape would answer it.
			if (composerFacts(this.snapshot().surfaces.filter(surface => surfaceAllowed(surface.open.id))).blockedBy) throw new TspInputStateError("omp screen: Answer omp's prompt before sending a message.");
			return this.#suggestionsOpen(surfaceAllowed) ? this.#write("\x1b") : undefined;
		})
			.then(() => this.waitFor(() => !this.#suggestionsOpen(surfaceAllowed), check, 3000, "omp did not close its suggestions."))
			.then(next);
	}

	/** Atomic text submission to omp's main composer, preserving its displaced-draft semantics. */
	submit(text: string, assertCurrent?: () => void, surfaceAllowed: (surface: string) => boolean = () => true): Promise<void> {
		if (!text.trim()) return Promise.reject(new Error("omp screen: Enter a message before sending."));
		return this.#afterSuggestions(() => assertCurrent?.(), surfaceAllowed, () => {
			const surfaces = this.snapshot().surfaces;
			const availability = this.availability(surfaceAllowed);
			if (!availability.available) return Promise.reject(new TspInputStateError(`omp screen: The main editor is not ready to send. ${availability.reason}`));
			const facts = composerFacts(surfaces.filter(surface => surfaceAllowed(surface.open.id)));
			const original = this.#surfaces.get(facts.surfaceId!);
			return this.send({ ev: "send", sf: facts.surfaceId!, id: facts.editorId!, text }, () => {
				assertCurrent?.();
				if (!surfaceAllowed(facts.surfaceId!) || this.#surfaces.get(facts.surfaceId!) !== original) throw new TspInputStateError("omp screen: The main editor changed before the message could be sent.");
				if (!this.availability(surfaceAllowed).available) throw new TspInputStateError("omp screen: The main editor is not ready to send.");
				this.#assertNoSuggestions(facts.surfaceId!);
			});
		});
	}

	/** Follow-up has no wire event. Edit and Ctrl+Q must be one atomic write. */
	followUp(text: string, assertCurrent: () => void, surfaceAllowed: (surface: string) => boolean = () => true): Promise<void> {
		return this.#afterSuggestions(assertCurrent, surfaceAllowed, () => {
			const facts = composerFacts(this.snapshot().surfaces.filter(surface => surfaceAllowed(surface.open.id)));
			const value = facts.surfaceId && this.imageCount(facts.surfaceId) > 0 ? facts.text + text : text;
			return this.editAndKeys(0, facts.text.length, value, value.length, "\x11", assertCurrent, surfaceAllowed);
		});
	}

	editAndKeys(from: number, to: number, text: string, cursor: number, keys: string, assertCurrent: () => void, surfaceAllowed: (surface: string) => boolean = () => true): Promise<void> {
		const epoch = this.#epoch;
		const facts = composerFacts(this.snapshot().surfaces.filter(surface => surfaceAllowed(surface.open.id)));
		const original = this.#surfaces.get(facts.surfaceId!);
		const target = this.pinEditor(surfaceAllowed);
		return this.#enqueue(() => {
			assertCurrent();
			target.assertCurrent();
			if (epoch !== this.#epoch) throw new TspInputStateError("omp screen: The semantic screen restarted.");
			const now = composerFacts(this.snapshot().surfaces.filter(surface => surfaceAllowed(surface.open.id)));
			if (!this.#programFeatures.has("edit")) throw new TspInputStateError("omp screen: omp does not accept edit events.");
			if (!this.availability(surfaceAllowed).available || !now.sendable) throw new TspInputStateError(`omp screen: ${this.availability(surfaceAllowed).reason}`);
			if (this.#surfaces.get(facts.surfaceId!) !== original || now.surfaceId !== facts.surfaceId || now.editorId !== facts.editorId || now.text !== facts.text) throw new TspInputStateError("omp screen: The editor changed before the edit could be applied.");
			this.#assertNoSuggestions(facts.surfaceId!);
			const event = TspRendererEvent.parse({ ev: "edit", sf: facts.surfaceId, id: facts.editorId, from, to, text, cursor, len: facts.text.length });
			return this.#write(encodeTspJson("e", event) + keys);
		});
	}

	/** `send` omits staged images. Preserve them with the composer's submit action. */
	submitImages(text: string, paths: string, assertCurrent: () => void, surfaceAllowed: (surface: string) => boolean = () => true, prepared?: (text: string) => void): Promise<void> {
		return this.#afterSuggestions(assertCurrent, surfaceAllowed, () => this.#submitImagesNow(text, paths, assertCurrent, surfaceAllowed, prepared));
	}
	async #submitImagesNow(text: string, paths: string, assertCurrent: () => void, surfaceAllowed: (surface: string) => boolean, prepared?: (text: string) => void): Promise<void> {
		const facts = composerFacts(this.snapshot().surfaces.filter(surface => surfaceAllowed(surface.open.id)));
		const target = this.pinEditor(surfaceAllowed);
		const assertTarget = () => { assertCurrent(); target.assertCurrent(); };
		const originalImages = this.imageCount(target.surfaceId);
		const tokens = paths.match(/(?:\\.|[^\s])+/g) ?? [];
		const notices = () => [...walkNodes(this.#surfaces.get(target.surfaceId)!.doc.snapshot())]
			.filter(node => Boolean(node.p?.role && Object.hasOwn(TSP_NOTICE_ROLES, node.p.role)))
			.map(node => ({ id: node.id, text: commandNodeText(node) }));
		let pasteFinished = false;
		let submitting = false;
		let stagedWrites = 0;
		try {
			// Await each path separately so rejection cannot leave a later paste callback pending.
			for (const [index, path] of tokens.entries()) {
				const priorNotices = new Map(notices().map(notice => [notice.id, notice.text]));
				const expected = (index === 0 ? 0 : this.imageCount(target.surfaceId)) + 1;
				const before = composerFacts(this.snapshot().surfaces.filter(surface => surfaceAllowed(surface.open.id)));
				const fallbackText = (index === 0 ? "" : before.text) + path.replace(/\\(.)/g, "$1");
				pasteFinished = false;
				await this.editAndKeys(index === 0 ? 0 : before.text.length, before.text.length, "", index === 0 ? 0 : before.text.length,
					bracketedPaste(path), assertTarget, surfaceAllowed);
				stagedWrites++;
				await this.waitFor(() => {
					const currentText = composerFacts(this.snapshot().surfaces.filter(surface => surfaceAllowed(surface.open.id))).text;
					const failure = notices().find(notice => (priorNotices.get(notice.id) !== notice.text
						|| fallbackText !== before.text && currentText === fallbackText)
						&& /^(?:Failed to read pasted image path|Pasted path is not a supported image|Image not found at |Image file too large:|Unsupported pasted image format:)/.test(notice.text));
					if (failure) { pasteFinished = true; throw new Error(failure.text); }
					if (this.imageCount(target.surfaceId) < expected) return false;
					pasteFinished = true;
					return true;
				}, assertTarget, 8000, "omp did not attach the image. Check its editor before sending again.");
			}
			const attached = composerFacts(this.snapshot().surfaces.filter(surface => surfaceAllowed(surface.open.id)));
			const submit = { ev: "action", sf: target.surfaceId, id: target.editorId, act: TSP_ACTIONS.submit } as const;
			prepared?.(attached.text + text);
			submitting = true;
			await this.editAndKeys(attached.text.length, attached.text.length, text, attached.text.length + text.length,
				encodeTspJson("e", submit), assertTarget, surfaceAllowed);
		} catch (error) {
			if (stagedWrites === 0 && error instanceof TspInputStateError) throw error;
			const reason = error instanceof Error ? error.message : String(error);
			if (pasteFinished && !submitting) {
				try {
					assertTarget();
					const failed = composerFacts(this.snapshot().surfaces.filter(surface => surfaceAllowed(surface.open.id)));
					// Public edit remains valid while the failed path's autocomplete owns a panel.
					await this.send({ ev: "edit", sf: target.surfaceId, id: target.editorId, from: 0, to: failed.text.length,
						text: facts.text, cursor: facts.cursor, len: failed.text.length }, () => {
						assertTarget();
						if (composerFacts(this.snapshot().surfaces).text !== failed.text) throw new TspInputStateError("The editor changed before the image input could be restored.");
					});
					await this.waitFor(() => {
						const restored = composerFacts(this.snapshot().surfaces.filter(surface => surfaceAllowed(surface.open.id)));
						return restored.text === facts.text && restored.cursor === facts.cursor && this.imageCount(target.surfaceId) === originalImages
							&& restored.blockedBy !== "panel";
					}, assertTarget, 8000, "omp did not confirm the restored editor.");
				} catch (recoveryError) {
					throw new TspImageSubmissionError("required", `${reason} ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`);
				}
				throw new TspImageSubmissionError("restored", reason);
			}
			throw new TspImageSubmissionError("required", reason);
		}
	}

	availability(surfaceAllowed: (surface: string) => boolean = () => true): TspAvailability {
		const surfaces = this.snapshot().surfaces;
		if (!this.#negotiated) return { available: false, reason: "Waiting for omp to start its semantic screen." };
		if (!this.#programFeatures.has("send")) return { available: false, reason: "omp does not accept send events." };
		const live = liveSurfaces(surfaces);
		const scoped = surfaces.filter(surface => surfaceAllowed(surface.open.id));
		const facts = composerFacts(scoped);
		if (screenSurface(surfaces)) return { available: false, reason: "Close the omp screen before sending a message." };
		if (facts.blockedBy === "approval" && facts.sendable) return { available: true, reason: null };
		const hasHook = live.some(surface => [...walkNodes(surface.document)].some(isHookNode));
		if (facts.blockedBy === "panel" || openOverlay(surfaces, true)) {
			if (projectBtw(surfaces)) return { available: false, reason: BTW_SEND_BLOCKED_REASON, reasonCode: "btw" };
			if (hasHook) return { available: false, reason: "Answer omp's question before sending a message." };
			if (planReview(surfaces)) return { available: false, reason: "Choose how to continue with the plan before sending a message." };
			if (pauseOverlay(surfaces)) return { available: false, reason: "Agents are paused. Resume this chat before sending a message." };
			if (wrappedOfferOverlay(surfaces)) return { available: false, reason: "Dismiss or play omp Wrapped before sending a message." };
			return { available: false, reason: "Close the open omp menu before sending a message." };
		}
		if (!hasHook && (askEditorOwnsDock(scoped) || askCardWaits(scoped))) {
			return { available: false, reason: "Answer the question card before sending a message.", reasonCode: "ask-editor" };
		}
		if (!facts.editorId) return { available: false, reason: "Wait for omp to finish opening its main editor." };
		if (!facts.sendable) return { available: false, reason: "Wait for omp to enable its main editor." };
		return { available: true, reason: null };
	}

	hasHookDialog(): boolean {
		return liveSurfaces(this.snapshot().surfaces).some(surface => [...walkNodes(surface.document)].some(isHookNode));
	}

	/** Ordinary terminal reports share the protocol queue, so DA1 never overtakes hello. */
	terminalReply(data: string): void {
		this.#internal(this.#enqueue(() => this.#write(data)));
	}

	/** Evict the inline document so omp's `gone` handler recreates it from its current UI, not a cached frame. */
	refreshInlineSurface(isCurrent: () => boolean): void {
		const epoch = this.#epoch;
		this.#internal(this.#enqueue(async () => {
			if (!this.#negotiated || epoch !== this.#epoch || !isCurrent()) return;
			let inline: Surface | undefined;
			for (const surface of this.#surfaces.values()) {
				if (!surface.closed && surface.open.mode === "inline") { inline = surface; break; }
			}
			if (!inline) return;
			this.#refreshingInline = inline.open.id;
			this.#surfaces.delete(inline.open.id);
			this.#pendingAcks.delete(inline.open.id);
			this.#updated("close", inline.open.id);
			await this.#write(encodeTspJson("e", { ev: "gone", ids: [inline.open.id] }));
		}));
	}

	resize(cols: number): Promise<void> {
		if (this.#cols === cols) return Promise.resolve();
		this.#cols = cols;
		return this.#environment({ ev: "resize", cols });
	}

	theme(dark: boolean): Promise<void> {
		if (this.#dark === dark) return Promise.resolve();
		this.#dark = dark;
		return this.#environment({ ev: "theme", dark });
	}

	motion(reduce: boolean): Promise<void> {
		if (this.#reduceMotion === reduce) return Promise.resolve();
		this.#reduceMotion = reduce;
		return this.#environment({ ev: "motion", reduce });
	}

	#environment(event: TspEvent): Promise<void> {
		// During startup the latest values belong in hello, never in an earlier APC event.
		return this.#negotiated ? this.#enqueue(() => this.#write(encodeTspJson("e", event))) : Promise.resolve();
	}

	#ack(id: string): void {
		const surface = this.#surfaces.get(id);
		if (!this.#negotiated || !surface) return;
		const pending = this.#pendingAcks.has(id);
		this.#pendingAcks.set(id, surface.sequence);
		if (pending) return;
		const epoch = this.#epoch;
		this.#internal(this.#enqueue(async () => {
			if (epoch !== this.#epoch) return;
			const sequence = this.#pendingAcks.get(id)!;
			this.#pendingAcks.delete(id);
			// A close may already have removed the document; applied frames still return their credit.
			await this.#write(encodeTspJson("e", { ev: "ack", sf: id, s: sequence }));
		}));
	}

	/** Reports a surface-less transport failure so omp can resync its semantic surfaces in place. */
	reportTransportError(msg: string): Promise<boolean> {
		if (!this.#negotiated) return Promise.resolve(false);
		const epoch = this.#epoch;
		const pending = this.#enqueue(async () => {
			if (!this.#negotiated || epoch !== this.#epoch) return false;
			await this.#write(encodeTspJson("e", { ev: "error", msg }));
			return true;
		});
		this.#internal(pending.then(() => undefined));
		return pending.catch(() => false);
	}

	#report(msg: string, sf?: string, s?: number, op?: number): void {
		if (this.#negotiated) this.#internal(this.#enqueue(() => this.#write(encodeTspJson("e", { ev: "error", sf, s, op, msg }))));
		this.#onError(new Error(msg), { sf, s, op });
	}

	#enqueue<T = void>(work: () => Promise<T> | T): Promise<T> {
		const pending = this.#tail.then(work);
		this.#tail = pending.then(() => undefined, () => undefined);
		return pending;
	}

	#internal(pending: Promise<void>): void {
		void pending.catch(error => this.#onError(error instanceof Error ? error : new Error(String(error))));
	}
}

/** True when `targetId` sits inside `root` with no hidden ancestor (nor hidden itself). */
function visibleDescendant(root: TspNode, targetId: string): boolean {
	if (root.p?.hidden) return false;
	if (root.id === targetId) return true;
	return root.c?.some(child => visibleDescendant(child, targetId)) ?? false;
}
