/**
 * HostTspController: manages TspSession, TspStream, handshake/recovery timers, throttled snapshot
 * and patch publishing, QuestionArbitrator synchronization, BTW history, and startup diagnostics.
 */
import { nativeTheme, systemPreferences } from "electron";
import type { HostState } from "@shared/ipc";
import type { BtwInputScope, BtwState, BtwTopicRef } from "@shared/contracts/btw";
import type { TspComposerFacts, TspHostSnapshot, TspSurfaceSnapshot } from "@shared/tsp-host";
import { commandNodeText } from "@shared/tsp/command-result";
import { hookQuestions } from "@shared/tsp/hook-questions";
import { tspHostPatch } from "@shared/tsp/patch";
import { QuestionArbitrator } from "@shared/tsp/question-arbitrator";
import { TSP_ROLES, TSP_STATUS } from "@shared/tsp/roles";
import { openOverlay, screenSurface, walkNodes } from "@shared/tsp/view-state";
import hostLabels from "../../shared/i18n/en/host.json";
import { broadcast } from "../ipc";
import { getPrefs } from "../prefs";
import type { SessionScope } from "./host-scope";
import { StartupDiagnosticCapture, type StartupDiagnostic } from "./startup-diagnostics";
import { BtwDriver, type BtwOperation } from "./tsp/btw-driver";
import { BtwHistoryState } from "./tsp/btw-state";
import { composerFacts as readComposerFacts } from "./tsp/composer";
import { TSP_ACCEPTED_VERB_SET, TspSession } from "./tsp/session";
import { TspStream } from "./tsp/stream";

export const TSP_NEGOTIATION_MS = 10_000;
export const TSP_TRANSPORT_RECOVERY_MS = 5_000;
export const TSP_TRANSPORT_RECOVERY_WINDOW_MS = 15_000;
export const TSP_TRANSPORT_RECOVERY_MAX_ATTEMPTS = 2;
/** One screen refresh: frame publishes within this window reach the renderer as one patch. */
const TSP_PUBLISH_MS = 16;

type PublishedHostFields = Pick<HostState, "tspFailed" | "tspAvailability" | "tspComposer" | "tspEpoch" | "tspEditorRestore">;

interface TspFactCache {
	key: string;
	composer: TspComposerFacts;
	surfaces: Array<TspSurfaceSnapshot & { documentGeneration: number | null }>;
	current: boolean;
	currentQuestions: ReturnType<typeof hookQuestions>;
	allQuestions: ReturnType<typeof hookQuestions>;
	sessionAvailability: TspHostSnapshot["availability"];
	overlay: ReturnType<typeof openOverlay>;
	hasScreen: boolean;
}

export interface HostTspContext {
	hostId: string;
	scope: SessionScope;
	state: () => HostState;
	isClosing: () => boolean;
	hadCollabRoom: () => boolean;
	clearRoomRecovery: () => void;
	getRunStartedAt: () => number;
	getEditorRestoreView: () => TspHostSnapshot["editorRestore"];
	writeInput: (data: string) => void;
	onTerminalData: (data: Uint8Array) => void;
	updateState: (patch: Partial<HostState>) => void;
	patchPublishedFields: (fields: PublishedHostFields) => void;
	onShutdownTspUpdate: (reason: string, surface: string | undefined, closingNotice: boolean) => void;
	onPromptRevisionTick: () => void;
}

export class HostTspController {
	readonly #ctx: HostTspContext;
	#tsp: TspSession | null = null;
	#tspStream: TspStream | null = null;
	#tspStartup: StartupDiagnosticCapture | null = null;
	#tspRevision = 0;
	/** The snapshot every renderer copy matches; the next patch is computed against it. */
	#tspPublished: TspHostSnapshot | null = null;
	#tspPublishTimer: NodeJS.Timeout | null = null;
	#tspFailure: string | null = null;
	#tspHandshakeTimer: NodeJS.Timeout | null = null;
	#tspRecovery: { generation: number; epoch: number; sessionId: string } | null = null;
	#tspTransportRecovery: { epoch: number; errorSent: boolean; reason: string } | null = null;
	#tspTransportRecoveryTimer: NodeJS.Timeout | null = null;
	#tspTransportErrorTimes: number[] = [];
	#tspFirstBytes = Buffer.alloc(0);
	#tspQuestions = new QuestionArbitrator();
	#surfaceHookCache = new Map<string, { sequence: number; closed: boolean; suspended: boolean; questions: ReturnType<typeof hookQuestions> }>();
	#tspFactCache: TspFactCache | null = null;
	#btwHistory: BtwHistoryState | null = null;
	#startupComplete = false;
	#lastExitReason: string | null = null;
	#startupResumeFileMissing = false;

	#tspAppearanceChanged = (): void => {
		if (!this.#tsp || this.#ctx.state().phase === "exited") return;
		const { dark, reduceMotion } = this.#appearance();
		void Promise.all([this.#tsp.theme(dark), this.#tsp.motion(reduceMotion)]).catch(error => this.#ctx.updateState({ error: String(error) }));
	};

	constructor(ctx: HostTspContext) {
		this.#ctx = ctx;
	}

	get session(): TspSession | null {
		return this.#tsp;
	}

	get questions(): QuestionArbitrator {
		return this.#tspQuestions;
	}

	get startupComplete(): boolean {
		return this.#startupComplete;
	}

	get startupExitInfo(): { exitReason: string | null; resumeFileMissing: boolean } {
		return { exitReason: this.#lastExitReason, resumeFileMissing: this.#startupResumeFileMissing };
	}

	start(cols: number): void {
		this.#tspStartup = new StartupDiagnosticCapture();
		const appearance = this.#appearance();
		this.#tsp = new TspSession({
			write: data => this.#ctx.writeInput(data),
			onUpdate: (reason, surface, detail) => {
				if (reason === "hello") {
					this.cancelRecovery();
					this.#clearTransportRecovery(true);
					this.#tspStream?.resetChunks();
					this.#ctx.scope.clearSurfaces();
					this.#tspFailure = null;
					this.#ctx.updateState({ tspFailed: false });
					this.armHandshake(5000, true);
				}
				if (reason === "open") {
					this.finishStartup();
					if (!this.#tspRecovery) {
						clearTimeout(this.#tspHandshakeTimer ?? undefined);
						this.#tspHandshakeTimer = null;
					}
				}
				if (
					reason === "close" &&
					!this.#ctx.isClosing() &&
					!this.#tspFailure &&
					!this.#tspRecovery &&
					!this.#tsp?.snapshot().surfaces.some(item => !item.closed)
				) {
					this.armHandshake(5000, true);
				}
				this.#ctx.onShutdownTspUpdate(reason, surface, this.closingNotice());
				const state = this.#ctx.state();
				let transportRecovered = false;
				if (reason === "frame") {
					if (this.#tspTransportRecovery?.errorSent && detail?.rootAdded && (detail.nonDelOpErrors ?? 0) === 0) {
						this.#clearTransportRecovery(false);
						transportRecovered = true;
					}
					if (surface && (state.phase === "live" || !this.#ctx.hadCollabRoom())) {
						this.#ctx.scope.setSurfaceGeneration(surface, state.generation);
						if (this.#tspRecovery && !this.#tspTransportRecovery) this.cancelRecovery();
					}
				}
				// omp sends a frame per streamed token; other updates publish at once.
				if (reason === "frame" && !transportRecovered) this.schedulePublish();
				else this.publish();
				this.#ctx.onPromptRevisionTick();
			},
			onError: (error, detail) => {
				if (this.#tspTransportRecovery && detail?.op !== undefined) return;
				this.handleError(error);
			},
			suppressOpErrors: () => this.#tspTransportRecovery !== null,
			cols,
			...appearance,
		});
		this.#tspStream = new TspStream({
			acceptVerbs: TSP_ACCEPTED_VERB_SET,
			onMessage: message => this.#tsp?.receive(message),
			onData: data => this.#terminalOutput(data),
			onError: error => this.handleTransportError(error),
		});
		nativeTheme.on("updated", this.#tspAppearanceChanged);
	}

	onPtyData(data: Buffer | string, spawnedAt: number): void {
		const bytes = typeof data === "string" ? Buffer.from(data) : data;
		if (this.#tspFirstBytes.length < 2048) {
			this.#tspFirstBytes = Buffer.concat([this.#tspFirstBytes, bytes.subarray(0, 2048 - this.#tspFirstBytes.length)]);
		}
		this.#tspStream?.push(bytes);
		if (!this.#tspHandshakeTimer && this.#tsp && !this.#tsp.snapshot().negotiated && !this.#tspFailure) {
			this.armHandshake(Math.max(0, TSP_NEGOTIATION_MS - (Date.now() - spawnedAt)), false);
		}
	}

	appearanceTick(): void {
		this.#tspAppearanceChanged();
	}

	#terminalOutput(data: Uint8Array): void {
		if (this.#tspStartup && !this.#startupComplete) this.#tspStartup.push(data);
		this.#ctx.onTerminalData(data);
	}

	#appearance(): { dark: boolean; reduceMotion: boolean } {
		const prefs = getPrefs();
		return {
			dark: prefs.theme === "system" ? nativeTheme.shouldUseDarkColors : prefs.theme === "dark",
			reduceMotion: prefs.reducedMotion === "system" ? systemPreferences.getAnimationSettings().prefersReducedMotion : prefs.reducedMotion === "on",
		};
	}

	armHandshake(delay: number, waitingForSurface: boolean): void {
		clearTimeout(this.#tspHandshakeTimer ?? undefined);
		this.#tspHandshakeTimer = setTimeout(() => {
			this.#tspHandshakeTimer = null;
			if (this.#ctx.state().phase === "exited") return;
			const tsp = this.#tsp;
			if (!tsp) return;
			if (waitingForSurface ? tsp.snapshot().surfaces.some(surface => !surface.closed) : tsp.snapshot().negotiated || this.#tspFirstBytes.length === 0) {
				return;
			}
			this.#tspFailure = "omp did not start its semantic screen";
			console.warn("[visual-omp] omp did not start its semantic screen. First PTY bytes (base64, at most 2048 bytes):", this.#tspFirstBytes.toString("base64"));
			this.#ctx.updateState({ tspFailed: true });
			this.publish();
		}, delay);
		this.#tspHandshakeTimer.unref();
	}

	cancelRecovery(): void {
		this.#ctx.clearRoomRecovery();
		if (!this.#tspRecovery) return;
		this.#tspRecovery = null;
		clearTimeout(this.#tspHandshakeTimer ?? undefined);
		this.#tspHandshakeTimer = null;
	}

	refreshRoom(sessionId: string, epoch: number, roomCurrent: () => boolean): void {
		this.#clearTransportRecovery(false);
		const scope = { generation: this.#ctx.state().generation, epoch, sessionId };
		this.#tspRecovery = scope;
		clearTimeout(this.#tspHandshakeTimer ?? undefined);
		this.#tspHandshakeTimer = setTimeout(() => {
			this.#tspHandshakeTimer = null;
			if (this.#tspRecovery !== scope) return;
			this.#tspRecovery = null;
			this.#tspFailure = "omp did not refresh its semantic screen. Restart omp to try again.";
			this.publish();
		}, 5000);
		this.#tspHandshakeTimer.unref();
		this.#tsp?.refreshInlineSurface(
			() =>
				this.#tspRecovery === scope &&
				roomCurrent() &&
				!this.#ctx.isClosing() &&
				this.#ctx.state().phase === "live" &&
				this.#ctx.state().generation === scope.generation &&
				this.#ctx.state().sessionId === scope.sessionId,
		);
	}

	closingNotice(): boolean {
		return (
			this.#tsp?.snapshot().surfaces.some(surface =>
				[...walkNodes(surface.document)].some(
					node =>
						(node.k === "toast" && node.p?.role === TSP_ROLES.toastStatus && typeof node.p.text === "string" && node.p.text.startsWith(TSP_STATUS.closing))
						|| (node.p?.role === TSP_ROLES.noticeInfo && commandNodeText(node).startsWith(TSP_STATUS.stillClosing)),
				),
			) ?? false
		);
	}

	#clearTransportRecovery(resetBudget: boolean): void {
		clearTimeout(this.#tspTransportRecoveryTimer ?? undefined);
		this.#tspTransportRecoveryTimer = null;
		this.#tspTransportRecovery = null;
		if (resetBudget) this.#tspTransportErrorTimes = [];
	}

	handleTransportError(error: Error): void {
		if (this.#ctx.state().phase === "exited" || this.#tspFailure !== null) return;
		const tsp = this.#tsp;
		if (!tsp?.snapshot().negotiated) {
			this.handleError(error);
			return;
		}
		const now = Date.now();
		this.#tspTransportErrorTimes = this.#tspTransportErrorTimes.filter(at => at >= now - TSP_TRANSPORT_RECOVERY_WINDOW_MS);
		if (this.#tspTransportErrorTimes.length >= TSP_TRANSPORT_RECOVERY_MAX_ATTEMPTS) {
			this.handleError(error);
			return;
		}
		this.#tspTransportErrorTimes.push(now);
		const scope = { epoch: tsp.snapshot().epoch, errorSent: false, reason: error.message };
		this.#tspTransportRecovery = scope;
		clearTimeout(this.#tspTransportRecoveryTimer ?? undefined);
		this.#tspTransportRecoveryTimer = setTimeout(() => {
			this.#tspTransportRecoveryTimer = null;
			if (this.#tspTransportRecovery !== scope || this.#ctx.state().phase === "exited" || this.#tspFailure) return;
			this.#clearTransportRecovery(true);
			this.#tspFailure = "omp did not refresh its semantic screen. Restart omp to try again.";
			console.warn("[visual-omp] omp did not refresh its semantic screen after TSP transport error:", scope.reason);
			this.publish();
		}, TSP_TRANSPORT_RECOVERY_MS);
		this.#tspTransportRecoveryTimer.unref();
		this.publish();
		void tsp.reportTransportError(error.message).then(sent => {
			if (sent && this.#tspTransportRecovery === scope) scope.errorSent = true;
		});
	}

	handleError(error: Error): void {
		if (this.#ctx.state().phase === "exited") return;
		this.cancelRecovery();
		this.#clearTransportRecovery(true);
		this.#tspFailure = `omp screen: ${error.message}. Restart omp to try again.`;
		this.publish();
	}

	#cachedSurfaceHookQuestions(surface: TspSurfaceSnapshot): ReturnType<typeof hookQuestions> {
		const id = surface.open.id;
		const cached = this.#surfaceHookCache.get(id);
		if (cached && cached.sequence === surface.sequence && cached.closed === surface.closed && cached.suspended === surface.suspended) {
			return cached.questions;
		}
		const questions = hookQuestions([surface], 0);
		this.#surfaceHookCache.set(id, { sequence: surface.sequence, closed: surface.closed, suspended: surface.suspended, questions });
		return questions;
	}

	#facts(protocol: ReturnType<TspSession["snapshot"]>): TspFactCache {
		const gen = this.#ctx.state().generation;
		let key = `${protocol.epoch}:${gen}:${protocol.negotiated ? 1 : 0}`;
		for (const surface of protocol.surfaces) {
			const surfaceGen = this.#ctx.scope.surfaceGeneration(surface.open.id);
			key += `|${surface.open.id}@${surface.sequence}:${surface.closed ? 1 : 0}:${surface.suspended ? 1 : 0}:${surface.focus ?? ""}:${surfaceGen ?? "n"}`;
		}
		if (this.#tspFactCache?.key === key) return this.#tspFactCache;

		const activeIds = new Set(protocol.surfaces.map(surface => surface.open.id));
		for (const id of this.#surfaceHookCache.keys()) if (!activeIds.has(id)) this.#surfaceHookCache.delete(id);

		const surfaces = protocol.surfaces.map(surface => ({ ...surface, documentGeneration: this.#ctx.scope.surfaceGeneration(surface.open.id) ?? null }));
		const scoped: TspSurfaceSnapshot[] = [];
		const currentQuestions: ReturnType<typeof hookQuestions> = [];
		const allQuestions: ReturnType<typeof hookQuestions> = [];
		let current = false;

		for (let i = 0; i < protocol.surfaces.length; i++) {
			const rawSurface = protocol.surfaces[i];
			const surface = surfaces[i];
			if (!rawSurface || !surface) continue;
			const questions = this.#cachedSurfaceHookQuestions(rawSurface);
			allQuestions.push(...questions);
			if (surface.documentGeneration === gen) {
				scoped.push(rawSurface);
				if (!surface.closed) current = true;
				currentQuestions.push(...questions);
			}
		}

		const tsp = this.#tsp;
		const next: TspFactCache = {
			key,
			composer: readComposerFacts(scoped),
			surfaces,
			current,
			currentQuestions,
			allQuestions,
			sessionAvailability: tsp ? tsp.availability(surface => this.#ctx.scope.isSurfaceAllowed(surface, gen)) : { available: false, reason: "Waiting for omp to connect." },
			overlay: openOverlay(surfaces, true),
			hasScreen: Boolean(screenSurface(surfaces)),
		};
		this.#tspFactCache = next;
		return next;
	}

	tspQuestions(input: unknown): void {
		if (!this.#tsp) return;
		const scope = { hostId: this.#ctx.hostId, generation: this.#ctx.state().generation, epoch: this.#tsp.snapshot().epoch };
		if (this.#tspQuestions.update(scope, input)) this.publish();
	}

	composerFacts(): TspComposerFacts {
		if (!this.#tsp) return readComposerFacts([]);
		return this.#facts(this.#tsp.snapshot()).composer;
	}

	tspSnapshot(): TspHostSnapshot | null {
		if (!this.#tsp) return null;
		const protocol = this.#tsp.snapshot();
		const facts = this.#facts(protocol);
		const state = this.#ctx.state();
		// Non-hook startup menus can precede the first collab room. Once any room
		// opens, link resolution and later rotations keep the normal authority gate.
		const lifecycle = state.phase === "exited"
			? "exited"
			: this.#tspFailure
				? "failed"
				: this.#tspTransportRecovery
					? "transitioning"
					: facts.current && (state.phase === "live" || !this.#ctx.hadCollabRoom())
						? "live"
						: "transitioning";
		const reason = this.#ctx.isClosing()
			? "This chat is closing."
			: (this.#tspFailure ?? (this.#tspTransportRecovery
				? "Waiting for omp to refresh its semantic screen."
				: lifecycle !== "live"
					? "Waiting for omp to open its semantic screen."
					: this.#ctx.scope.editorTransferBlocked));
		const questionMatches = this.#tspQuestions.matches(
			{ hostId: this.#ctx.hostId, generation: state.generation, epoch: protocol.epoch },
			facts.currentQuestions,
			facts.allQuestions,
		);
		const overlay = facts.overlay;
		const matchedQuestion =
			overlay && questionMatches.find(match => match.surfaceId === overlay.surface.open.id && match.nodeId === overlay.node.id && match.status === "matched");
		const availability = reason
			? { available: false, reason }
			: matchedQuestion && !facts.hasScreen
				? { available: false, reason: hostLabels.matchedQuestion, reasonCode: "matched-question" as const, questionReqId: matchedQuestion.reqId }
				: facts.sessionAvailability;
		return {
			hostId: this.#ctx.hostId,
			generation: state.generation,
			revision: this.#tspRevision,
			epoch: protocol.epoch,
			closing: this.#ctx.isClosing(),
			availability,
			composer: facts.composer,
			editorRestore: this.#ctx.getEditorRestoreView(),
			negotiated: protocol.negotiated,
			lifecycle,
			documentGeneration: facts.current ? state.generation : null,
			failure: this.#tspFailure,
			surfaces: facts.surfaces,
			questionMatches,
		};
	}

	async btwList(): Promise<BtwState> {
		const snapshot = this.tspSnapshot();
		if (!snapshot) throw new Error("Side questions are unavailable before omp connects.");
		this.#btwHistory ??= new BtwHistoryState(state => broadcast("btw:changed", state));
		this.#btwHistory.update(snapshot, this.#ctx.state().sessionFile, this.#ctx.getRunStartedAt());
		return this.#btwHistory.refresh();
	}

	btwAction(operation: BtwOperation, text = "", topic?: BtwTopicRef | null, scope?: BtwInputScope): Promise<void> {
		const generation = scope?.generation ?? this.#ctx.state().generation;
		const epoch = scope?.epoch ?? this.#tsp?.snapshot().epoch;
		return this.#ctx.scope.enqueueInput(async () => {
			const assertCurrent = () => {
				this.#ctx.scope.assertTspInput(generation);
				this.#ctx.scope.assertEpoch(epoch, "The semantic screen restarted before the side-question action.");
				if (this.#ctx.scope.editorTransferBlocked) throw new Error(this.#ctx.scope.editorTransferBlocked);
			};
			assertCurrent();
			await this.btwList();
			const tsp = this.#tsp;
			const history = this.#btwHistory;
			if (!tsp) throw new Error("omp screen: The session changed or its semantic UI is not ready.");
			const driver = new BtwDriver({
				session: tsp,
				assertCurrent,
				snapshot: () => {
					const snap = this.tspSnapshot();
					if (!snap) throw new Error("Side questions are unavailable before omp connects.");
					return snap;
				},
				state: () => {
					const state = history?.state;
					if (!state) throw new Error("The side-question history is unavailable.");
					return state;
				},
			});
			await driver.run(operation, text, topic && history ? history.resolveTopicRef(topic) : topic);
		});
	}

	/** The published snapshot that later `host:tsp-patch` events apply to. Pending frames publish first. */
	publishedTspSnapshot(): TspHostSnapshot | null {
		if (this.#tspPublishTimer || (this.#tsp && !this.#tspPublished)) this.publish();
		return this.#tspPublished;
	}

	/** Frames arrive in bursts; publish them at most once per screen refresh. */
	schedulePublish(): void {
		if (this.#tspPublishTimer) return;
		this.#tspPublishTimer = setTimeout(() => {
			this.#tspPublishTimer = null;
			this.publish();
		}, TSP_PUBLISH_MS);
	}

	publish(): void {
		clearTimeout(this.#tspPublishTimer ?? undefined);
		this.#tspPublishTimer = null;
		this.#tspRevision++;
		const snapshot = this.tspSnapshot();
		if (!snapshot) return;
		const state = this.#ctx.state();
		const fields: PublishedHostFields = {
			tspFailed: snapshot.lifecycle === "failed",
			tspAvailability: snapshot.availability,
			tspComposer: snapshot.composer,
			tspEpoch: snapshot.epoch,
			tspEditorRestore: snapshot.editorRestore,
		};
		const current: PublishedHostFields = {
			tspFailed: state.tspFailed,
			tspAvailability: state.tspAvailability,
			tspComposer: state.tspComposer,
			tspEpoch: state.tspEpoch,
			tspEditorRestore: state.tspEditorRestore,
		};
		if (JSON.stringify(fields) !== JSON.stringify(current)) {
			this.#ctx.patchPublishedFields(fields);
		}
		broadcast("host:tsp-patch", tspHostPatch(this.#tspPublished, snapshot));
		this.#tspPublished = snapshot;
		this.#btwHistory ??= new BtwHistoryState(btwState => broadcast("btw:changed", btwState));
		this.#btwHistory.update(snapshot, this.#ctx.state().sessionFile, this.#ctx.getRunStartedAt());
	}

	resize(cols: number): Promise<void> {
		if (!Number.isInteger(cols) || cols < 20 || cols > 1000) return Promise.reject(new Error("Invalid omp screen width."));
		return this.#tsp?.resize(cols) ?? Promise.resolve();
	}

	finishStartup(): void {
		this.#startupComplete = true;
		this.#lastExitReason = null;
		this.#startupResumeFileMissing = false;
		this.#tspStartup = null;
	}

	rememberStartupDiagnostic(resumeFile?: string): void {
		const diagnostic: StartupDiagnostic | null | undefined = this.#tspStartup?.diagnostic(resumeFile);
		if (diagnostic) {
			this.#lastExitReason = diagnostic.text;
			this.#startupResumeFileMissing = diagnostic.resumeFileMissing;
		}
	}

	onExitCleanup(): void {
		clearTimeout(this.#tspHandshakeTimer ?? undefined);
		this.#tspHandshakeTimer = null;
		this.#clearTransportRecovery(true);
		this.#ctx.scope.clearSurfaces();
		this.#tspStream?.end();
		this.#tspStartup?.end();
	}

	dispose(): void {
		clearTimeout(this.#tspHandshakeTimer ?? undefined);
		this.#tspHandshakeTimer = null;
		clearTimeout(this.#tspPublishTimer ?? undefined);
		this.#tspPublishTimer = null;
		this.#clearTransportRecovery(true);
		this.#surfaceHookCache.clear();
		this.#tspFactCache = null;
		this.#btwHistory?.close();
		if (this.#tsp) nativeTheme.removeListener("updated", this.#tspAppearanceChanged);
	}
}
