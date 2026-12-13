/**
 * SessionHost: one hidden omp process per chat using the Tern Surface Protocol (TSP).
 *
 * omp runs in a node-pty with a per-session `--config` overlay that makes it host a collab room on
 * a private loopback relay. When the room opens, the control link is resolved through
 * `omp collab list/link --json` and handed to the renderer's guest client, which mirrors the
 * session as native UI. Semantic UI and input travel over TSP; non-TSP bytes are scanned for
 * OSC 7501 status updates, terminal probes (DA1/DSR), and bounded startup diagnostics.
 * See docs/ARCHITECTURE.md.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type IPty, spawn } from "node-pty";
import { stringify } from "yaml";
import { z } from "zod";
import type { HostNotice, HostStartOptions, HostState, HostStopMode, PromptSubmissionFailure } from "@shared/ipc";
import { TSP_CLASSIC_ACTION_UNAVAILABLE, type TspComposerFacts, type TspEditorRestore, type TspHostSnapshot, type TspSurfaceSnapshot } from "@shared/tsp-host";
import { TspRendererEvent } from "@shared/tsp-host.schema";
import { composer, openOverlay, screenSurface, walkNodes } from "@shared/tsp/view-state";
import { TSP_ROLES, TSP_STATUS } from "@shared/tsp/roles";
import { hookQuestions } from "@shared/tsp/hook-questions";
import { QuestionArbitrator } from "@shared/tsp/question-arbitrator";
import { nodeHasLeft } from "@shared/tsp/dialogs";
import { TspHookAnswer } from "@shared/tsp/dialogs.schema";
import { assertTreeEntry, treeSelector } from "@shared/tsp/tree-navigation";
import { TspAdvisorAction } from "@shared/tsp/advisor.schema";
import { tspHostPatch } from "@shared/tsp/patch";
import { composerFacts as readComposerFacts } from "./tsp/composer";
import { app, BrowserWindow, dialog, nativeTheme, systemPreferences, type MessageBoxOptions, type MessageBoxReturnValue } from "electron";
import hostLabels from "../../shared/i18n/en/host.json";
import { crashedWithoutExit, parseProgramStatus, readSessionRecaps } from "./host-observations";
import { createNativeBridge, type NativeBridge } from "./native-bridge";
import { ptyEnv, userEnv } from "../env";
import { assertWorktreeNotRemoving, hasActiveWorktreeRemovals, resolveWorktreeKeys } from "../git/worktree-guard";
import { broadcast } from "../ipc";
import { getPrefs } from "../prefs";
import { createChatCompactionStore, type ChatCompactionStore } from "../services/chat-compaction";
import { afterOverlayReady, ChatCompactionOverlay, resumeSessionId } from "./chat-compaction-overlay";
import { runOmpJson } from "./cli";
import { discoverCollabRoomHost } from "./collab-registry";
import { ompPath } from "./locate";
import { ompStartError } from "./refused";
import { LoopbackRelay } from "./relay";
import { findRoomHost } from "./room-host";
import { findSessionFile, onSessionsChanged } from "./sessions";
import { TspInputStateError, TspSession, type TspEditorTarget } from "./tsp/session";
import { TspStream } from "./tsp/stream";
import { TerminalScanner } from "./tsp/terminal-scanner";
import { worktreeExitConfirmation, type WorktreeExitConfirmation } from "./tsp/worktree";
import { StartupDiagnosticCapture } from "./startup-diagnostics";
import type { BtwInputScope, BtwState, BtwTopicRef } from "../../shared/contracts/btw";
import { BtwDriver, type BtwOperation } from "./tsp/btw-driver";
import { BtwHistoryState } from "./tsp/btw-state";
import { releaseWindowsConpty } from "./windows-pty-cleanup";
import { semanticPromptRejections, type PromptRejection } from "./prompt-rejection";
import { expandedPromptTextMatches } from "../../shared/prompt-input";
import { writeDiagnostic } from "../services/diagnostics/events";

const CollabHost = z.object({
	instanceId: z.string(),
	generation: z.number(),
	pid: z.number(),
	startedAt: z.number(),
	sessionId: z.string().nullable(),
	cwd: z.string(),
});
const CollabHosts = z.object({ hosts: z.array(z.unknown()) });
const CollabLink = z.object({ url: z.string(), generation: z.number() });

/** omp publishes its registry entry shortly after the relay connection opens. */
const LINK_RETRY_MS = 250;
const LINK_RETRY_LIMIT = 40;
const LINK_RETRY_SLOW_MS = 2_000;
const LINK_RETRY_MAX_MS = 30_000;
const FOCUS_POLL_MS = 500;
const FOCUS_POLL_HIDDEN_MS = 10_000;
const TSP_NEGOTIATION_MS = 10_000;
/** One screen refresh: frame publishes within this window reach the renderer as one patch. */
const TSP_PUBLISH_MS = 16;
const STOP_GRACE_MS = 4000;
const STOP_PROGRESS_MS = 15_000;
type ShutdownStage = "requested" | "acknowledged" | "teardown" | "cleanup";

export interface EditorInputTransaction {
	assertOpen(): void;
	/** Uses the held input lock; calling SessionHost.keys() inside a transaction would re-enter it. */
	keys(keys: string, expectedGhost?: string): Promise<void>;
	edit(from: number, to: number, text: string, cursor: number): Promise<void>;
}

interface EditorRestoreCapture { view: TspEditorRestore; generation: number; target: TspEditorTarget }
interface PromptSubmission {
	id: string;
	text: string;
	generation: number;
	sessionId: string;
	epoch: number;
	target: TspEditorTarget;
	diagnostics: ReadonlySet<string>;
	revision: number;
	expected: readonly string[];
	images: number;
	written: boolean;
	inputObserved: boolean;
	inputBeforeWrite: boolean;
	emptyResume: boolean;
	failure?: PromptSubmissionFailure;
}

export class SessionHost {
	readonly id = randomUUID();
	readonly #options: HostStartOptions;
	readonly #relay = new LoopbackRelay();
	readonly #terminalScanner: TerminalScanner;
	readonly #cols: number;
	readonly #rows: number;
	#pty: IPty | null = null;
	#privateDir: string | null = null;
	#overlayPath: string | null = null;
	/** The compaction point saved for the session this host runs, carried by its config overlay. */
	readonly #compaction = new ChatCompactionOverlay(
		chatCompactionStore(),
		tokens => this.#writeOverlay(tokens),
		compactAt => this.#update({ compactAt }),
		error => {
			console.warn("[visual-omp] Could not read the saved compaction points:", error instanceof Error ? error.message : String(error));
		},
		() => this.#reloadCompactionOverlay(),
	);
	#hostEnv: NodeJS.ProcessEnv | undefined;
	#roomId: string | null = null;
	/** A room omp opened while the current one was still open; it is attached once the current room closes. */
	#successorRoomId: string | null = null;
	#collabIdentity: { instanceId: string; pid: number; sessionId: string | null } | null = null;
	#tspRoomRecovery: { instanceId: string; pid: number; sessionId: string; epoch: number } | null = null;
	#tspRecovery: { generation: number; epoch: number; sessionId: string } | null = null;
	#linkRetryAbort: AbortController | null = null;
	#linkAttempts = 0;
	#ended = false;
	#hadCollabRoom = false;
	#spawnedAt = 0;
	#runStartedAt = 0;
	#focusTimer: NodeJS.Timeout | null = null;
	#visible = true;
	/** Positive-only cache of the exact `location.sessionFile` confirmed to exist; never caches ENOENT. */
	#verifiedSessionFile: string | null = null;
	#exited: Promise<void>;
	#markExited: () => void;
	#lastExitReason: string | null = null;
	#startupComplete = false;
	#startupResumeFileMissing = false;
	#recapIdentity: string | null = null;
	#latestScheduledSnapshot: { generation: number; sessionId: string | null; prompts: NonNullable<HostState["scheduledPrompts"]>; total: number } | null = null;
	#confirmingWorktree = false;
	#worktreeDecision: Promise<void> | null = null;
	#polling = false;
	#stopping: Promise<void> | null = null;
	#closing = false;
	#stopWithoutEditor = false;
	#inputTail: Promise<void> = Promise.resolve();
	#editorTransferBlocked: string | null = null;
	#shutdownStage: ShutdownStage = "requested";
	#shutdownProgressAt = 0;
	#nativeBridge: NativeBridge | null = null;
	#tsp: TspSession | null = null;
	#tspStream: TspStream | null = null;
	#tspStartup: StartupDiagnosticCapture | null = null;
	#tspRevision = 0;
	/** The snapshot every renderer copy matches; the next patch is computed against it. */
	#tspPublished: TspHostSnapshot | null = null;
	#tspPublishTimer: NodeJS.Timeout | null = null;
	#tspSurfaceGenerations = new Map<string, number>();
	#tspFailure: string | null = null;
	#tspHandshakeTimer: NodeJS.Timeout | null = null;
	#tspExitSurface: string | null = null;
	#tspShutdownScope: { generation: number; epoch: number } | null = null;
	#tspFirstBytes = Buffer.alloc(0);
	#tspQuestions = new QuestionArbitrator();
	#surfaceHookCache = new Map<string, { sequence: number; closed: boolean; suspended: boolean; questions: ReturnType<typeof hookQuestions> }>();
	#tspFactCache: {
		key: string;
		composer: TspComposerFacts;
		surfaces: Array<TspSurfaceSnapshot & { documentGeneration: number | null }>;
		current: boolean;
		currentQuestions: ReturnType<typeof hookQuestions>;
		allQuestions: ReturnType<typeof hookQuestions>;
		sessionAvailability: TspHostSnapshot["availability"];
		overlay: ReturnType<typeof openOverlay>;
		hasScreen: boolean;
	} | null = null;
	#editorRestore: EditorRestoreCapture | null = null;
	#tspPastesPending = 0;
	#btwHistory: BtwHistoryState | null = null;
	#promptSubmissions = new Map<string, PromptSubmission>();
	#promptRevision = 0;
	#promptCheckQueued = false;
	#promptRecheck = false;
	#tspAppearanceChanged = (): void => {
		if (!this.#tsp || this.state.phase === "exited") return;
		const { dark, reduceMotion } = this.#tspAppearance();
		void Promise.all([this.#tsp.theme(dark), this.#tsp.motion(reduceMotion)]).catch(error => this.#update({ error: String(error) }));
	};
	state: HostState;

	constructor(options: HostStartOptions) {
		this.#options = options;
		this.#cols = options.cols ?? 120;
		this.#rows = options.rows ?? 36;
		this.#terminalScanner = new TerminalScanner({
			onOsc7501: body => {
				const programStatus = parseProgramStatus(body);
				if (programStatus !== undefined) this.#update({ programStatus });
				if (programStatus === null && this.#closing && this.#shutdownStage === "teardown") this.#shutdownProgress("cleanup");
			},
			onTerminalReply: reply => this.#tsp?.terminalReply(reply),
		});
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#exited = promise;
		this.#markExited = resolve;
		this.state = {
			hostId: this.id,
			cwd: options.cwd,
			phase: "starting",
			transport: "tsp",
			link: null,
			generation: 0,
			sessionId: null,
			sessionFile: options.resumeFile ?? null,
			pid: null,
			exitCode: null,
			exitReason: null,
			resumeFileMissing: false,
			error: null,
			programStatus: null,
			restoreAvailable: false,
			notices: [],
			cols: this.#cols,
			rows: this.#rows,
		};
	}

	async start(): Promise<void> {
		try {
			const [bin, env] = await Promise.all([ompPath(), userEnv()]);
			await this.#relay.start();
			this.#relay.events = {
				onHostOpen: roomId => {
					// A second relay room must never replace the session this host already owns. Legitimate rotations
					// close the previous room first; a successor seen early waits for that close, and the link lookup
					// still has to prove the room belongs to this omp before the chat uses it.
					if (this.#roomId !== null) {
						this.#successorRoomId = roomId;
						writeDiagnostic({ event: "collab-room", chatId: this.id, state: "ignored", attempts: this.#linkAttempts });
						return;
					}
					this.#openRoom(roomId);
				},
				onHostClose: roomId => this.#onRoomClosed(roomId),
				onGuestDropped: (_roomId, behindBytes) => {
					writeDiagnostic({ event: "collab-resync", chatId: this.id, behindBytes });
					for (const listener of resyncListeners) listener(this.id);
				},
			};
			// Owner-only directory for this host's config overlay and native bridge extension.
			this.#privateDir = await mkdtemp(join(tmpdir(), "vomp-"));
			this.#nativeBridge = await createNativeBridge(this.id, this.#privateDir);
			this.#nativeBridge.onPromptInput = id => {
				const submission = this.#promptSubmissions.get(id);
				if (!submission) return;
				if (submission.written) submission.inputObserved = true;
				else submission.inputBeforeWrite = true;
				this.#queuePromptRejectionCheck();
			};
			// The version and scheduled prompts omp's own extension reports. A restarted omp keeps the earlier version until it reports.
			this.#nativeBridge.onSnapshot = snapshot => {
				if (snapshot.asyncJobsGeneration !== this.state.generation) return;
				const patch: Partial<HostState> = {};
				if (snapshot.ompVersion && snapshot.ompVersion !== this.state.ompVersion) {
					patch.ompVersion = snapshot.ompVersion;
				}
				if (snapshot.scheduledPrompts !== undefined) {
					const next = snapshot.scheduledPrompts;
					const nextTotal = Math.max(next.length, snapshot.scheduledPromptsTotal ?? next.length);
					const snapshotSessionId = snapshot.location?.sessionId ?? null;
					this.#latestScheduledSnapshot = {
						generation: snapshot.asyncJobsGeneration,
						sessionId: snapshotSessionId,
						prompts: next,
						total: nextTotal,
					};
					const sameSession = !snapshotSessionId || !this.state.sessionId || snapshotSessionId === this.state.sessionId;
					if (sameSession) {
						Object.assign(patch, this.#scheduledPromptsPatch(next, nextTotal));
					}
				}
				if (Object.keys(patch).length > 0) this.#update(patch);
			};
			const overlay = join(this.#privateDir, "overlay.yml");
			this.#overlayPath = overlay;
			// A resumed chat starts with its own compaction point, before omp accepts any input.
			const compactAt = await this.#compaction.initial(this.#options.resumeFile ? await resumeSessionId(this.#options.resumeFile) : null);
			await writeFile(overlay, stringify(this.#overlayConfig(compactAt)), { mode: 0o600 });
			this.#update({ compactAt });
			const args = ["--config", overlay, "--extension", this.#nativeBridge.extensionPath];
			if (this.#options.resumeFile) args.push(this.#options.restore ? "--restore" : "--resume", this.#options.resumeFile);
			args.push(...(this.#options.extraArgs ?? []));
			const childEnv: NodeJS.ProcessEnv = { ...env, OMP_SKIP_SETUP: "1", VOMP_NATIVE_BRIDGE: this.#nativeBridge.url, TERM_PROGRAM: "tern" };
			this.#hostEnv = env;
			delete childEnv.PI_TUI_NATIVE;

			this.#tspStartup = new StartupDiagnosticCapture();
			const appearance = this.#tspAppearance();
			this.#tsp = new TspSession({
				write: data => this.#writeInput(data),
				onUpdate: (reason, surface) => {
					if (reason === "hello") {
						this.#cancelTspRecovery();
						this.#tspSurfaceGenerations.clear();
						this.#tspFailure = null;
						this.#update({ tspFailed: false });
						this.#armTspHandshake(5000, true);
					}
					if (reason === "open") {
						this.#finishStartup();
						if (!this.#tspRecovery) {
							clearTimeout(this.#tspHandshakeTimer ?? undefined);
							this.#tspHandshakeTimer = null;
						}
					}
					if (reason === "close" && !this.#closing && !this.#tspFailure && !this.#tspRecovery && !this.#tsp!.snapshot().surfaces.some(surface => !surface.closed)) {
						this.#armTspHandshake(5000, true);
					}
					if (this.#closing && ((reason === "close" && surface === this.#tspExitSurface) || this.#tspClosingNotice())) {
						this.#shutdownProgress("acknowledged");
					}
					if (reason === "frame" && surface && (this.state.phase === "live" || !this.#hadCollabRoom)) {
						this.#tspSurfaceGenerations.set(surface, this.state.generation);
						if (this.#tspRecovery) this.#cancelTspRecovery();
					}
					// omp sends a frame per streamed token; other updates publish at once.
					if (reason === "frame") this.#scheduleTspPublish();
					else this.#publishTsp();
					this.#promptRevision++;
					this.#queuePromptRejectionCheck();
				},
				onError: error => this.#handleTspError(error),
				cols: this.#cols,
				...appearance,
			});
			this.#tspStream = new TspStream({
				onMessage: message => this.#tsp!.receive(message),
				onData: data => this.#terminalOutput(data),
				onError: error => this.#handleTspError(error),
			});
			nativeTheme.on("updated", this.#tspAppearanceChanged);

			try {
				this.#spawnedAt = Date.now();
				this.#runStartedAt = this.#spawnedAt;
				this.#pty = spawn(bin, args, {
					name: "xterm-256color",
					cols: this.#cols,
					rows: this.#rows,
					cwd: this.#options.cwd,
					env: ptyEnv(childEnv),
					encoding: null,
					...(process.platform === "win32" ? { useConptyDll: true } : {}),
				});
			} catch (error) {
				throw await ompStartError(error, bin);
			}
			writeDiagnostic({ event: "host-start", chatId: this.id, transport: "tsp" });
			this.#pty.onData(data => {
				const bytes = typeof data === "string" ? Buffer.from(data) : data;
				if (this.#tspFirstBytes.length < 2048) {
					this.#tspFirstBytes = Buffer.concat([this.#tspFirstBytes, bytes.subarray(0, 2048 - this.#tspFirstBytes.length)]);
				}
				this.#tspStream!.push(bytes);
				if (!this.#tspHandshakeTimer && !this.#tsp!.snapshot().negotiated && !this.#tspFailure) {
					this.#armTspHandshake(Math.max(0, TSP_NEGOTIATION_MS - (Date.now() - this.#spawnedAt)), false);
				}
			});
			this.#pty.onExit(({ exitCode, signal }) => void this.#onExit(exitCode, signal));
			this.#armTspHandshake(TSP_NEGOTIATION_MS, false);
			this.#update({ phase: "connecting", pid: this.#pty.pid });
			this.#visible = hostsVisible;
			this.#armFocusTimer();
		} catch (error) {
			this.#update({ phase: "exited", error: error instanceof Error ? error.message : String(error) });
			await this.#cleanup();
		}
	}

	/** Settings layered over the user's config for this process only. */
	#overlayConfig(compactAt: number | null): Record<string, unknown> {
		return {
			collab: { autoStart: "control", relayUrl: this.#relay.url, displayName: "visual-omp" },
			startup: { setupWizard: false, checkUpdate: false, changelogMode: "hidden", quiet: true },
			// Disable omp's background self-updater in app-hosted chats without changing the user's global config.
			update: { auto: false },
			// A marker-sized paste followed by Enter becomes an attachment chip; never open the local paste menu.
			paste: { largeMenuThreshold: 0 },
			marketplace: { autoUpdate: "off" },
			tui: {
				// Tables chart with omp's local rules only. `auto` and `smart` add model judge calls whose
				// chart plans collab does not carry; the app draws the same local chart natively.
				autoGraph: "always",
			},
			worktree: {
				// Avoid unexpected startup worktree prompts racing early session input.
				onStart: "off",
			},
			title: {
				// omp's default `title.icons` heads a title with a Nerd Font glyph while its symbol preset is
				// `nerd`, and omp 18.16's screen (TSP) presenter sets that preset itself, over `symbolPreset`
				// below. The app has no Nerd Font and strips those glyphs, so app chats keep emoji icons.
				icons: "emoji",
			},
			symbolPreset: "unicode",
			statusLine: {
				// omp owns the supported segment list. Full adds prompt cache facts on TSP hosts.
				preset: "full",
				separator: "powerline",
				compactThinkingLevel: false,
				segmentOptions: { model: { showThinkingLevel: true } },
			},
			// The chat's own compaction point outranks the global and project config; a model's own
			// `compaction.modelThresholds` entry still applies, as it does over omp's global point.
			...(compactAt !== null ? { compaction: { thresholdTokens: compactAt } } : {}),
		};
	}

	/** Replaces the overlay in one rename, so omp's watcher never reads a partial file. */
	async #writeOverlay(compactAt: number | null): Promise<void> {
		const overlay = this.#overlayPath;
		if (!overlay) throw new Error("omp has not started in this chat.");
		const temporary = `${overlay}.${randomUUID()}.tmp`;
		await writeFile(temporary, stringify(this.#overlayConfig(compactAt)), { mode: 0o600 });
		await rename(temporary, overlay);
	}

	async #reloadCompactionOverlay(): Promise<boolean> {
		const bridge = this.#nativeBridge;
		if (!bridge || this.state.phase !== "live" || !bridge.hasExtension()) return false;
		try {
			return await bridge.reloadSettings(this.state.generation);
		} catch {
			return false;
		}
	}

	/** Saves this chat's compaction point, null for omp's own settings, for the session it was chosen in. */
	setCompactAt(generation: number, sessionId: string, tokens: number | null): Promise<void> {
		if (generation !== this.state.generation || sessionId !== this.state.sessionId) {
			return Promise.reject(new Error("The chat changed before its compaction point could be saved."));
		}
		return this.#compaction.set(sessionId, tokens);
	}

	/** Every PTY input write is atomic, including bracketed paste and its submit key. */
	#writeInput(data: string): void {
		this.#pty?.write(data);
	}

	#terminalOutput(data: Uint8Array): void {
		if (this.#tspStartup && !this.#startupComplete) this.#tspStartup.push(data);
		this.#terminalScanner.push(data);
	}

	#tspAppearance(): { dark: boolean; reduceMotion: boolean } {
		const prefs = getPrefs();
		return {
			dark: prefs.theme === "system" ? nativeTheme.shouldUseDarkColors : prefs.theme === "dark",
			reduceMotion: prefs.reducedMotion === "system" ? systemPreferences.getAnimationSettings().prefersReducedMotion : prefs.reducedMotion === "on",
		};
	}

	#armTspHandshake(delay: number, waitingForSurface: boolean): void {
		clearTimeout(this.#tspHandshakeTimer ?? undefined);
		this.#tspHandshakeTimer = setTimeout(() => {
			this.#tspHandshakeTimer = null;
			if (this.state.phase === "exited") return;
			if (waitingForSurface ? this.#tsp!.snapshot().surfaces.some(surface => !surface.closed) : this.#tsp!.snapshot().negotiated || this.#tspFirstBytes.length === 0) return;
			this.#tspFailure = "omp did not start its semantic screen";
			console.warn("[visual-omp] omp did not start its semantic screen. First PTY bytes (base64, at most 2048 bytes):", this.#tspFirstBytes.toString("base64"));
			this.#update({ tspFailed: true });
			this.#publishTsp();
		}, delay);
		this.#tspHandshakeTimer.unref();
	}

	#cancelTspRecovery(): void {
		this.#tspRoomRecovery = null;
		if (!this.#tspRecovery) return;
		this.#tspRecovery = null;
		clearTimeout(this.#tspHandshakeTimer ?? undefined);
		this.#tspHandshakeTimer = null;
	}

	#refreshTspRoom(sessionId: string, epoch: number, roomCurrent: () => boolean): void {
		const scope = { generation: this.state.generation, epoch, sessionId };
		this.#tspRecovery = scope;
		clearTimeout(this.#tspHandshakeTimer ?? undefined);
		this.#tspHandshakeTimer = setTimeout(() => {
			this.#tspHandshakeTimer = null;
			if (this.#tspRecovery !== scope) return;
			this.#tspRecovery = null;
			this.#tspFailure = "omp did not refresh its semantic screen. Restart omp to try again.";
			this.#publishTsp();
		}, 5000);
		this.#tspHandshakeTimer.unref();
		this.#tsp!.refreshInlineSurface(() => this.#tspRecovery === scope && roomCurrent() && !this.#closing
			&& this.state.phase === "live" && this.state.generation === scope.generation && this.state.sessionId === scope.sessionId);
	}

	#tspClosingNotice(): boolean {
		return this.#tsp?.snapshot().surfaces.some(surface => [...walkNodes(surface.document)].some(node =>
			node.k === "toast" && node.p?.role === TSP_ROLES.toastStatus && typeof node.p.text === "string" && node.p.text.startsWith(TSP_STATUS.closing))) ?? false;
	}

	#handleTspError(error: Error): void {
		if (this.state.phase === "exited") return;
		this.#cancelTspRecovery();
		this.#tspFailure = `omp screen: ${error.message}. Restart omp to try again.`;
		this.#publishTsp();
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

	#tspFacts(protocol: ReturnType<TspSession["snapshot"]>) {
		const gen = this.state.generation;
		let key = `${protocol.epoch}:${gen}:${protocol.negotiated ? 1 : 0}`;
		for (const surface of protocol.surfaces) {
			const surfaceGen = this.#tspSurfaceGenerations.get(surface.open.id);
			key += `|${surface.open.id}@${surface.sequence}:${surface.closed ? 1 : 0}:${surface.suspended ? 1 : 0}:${surface.focus ?? ""}:${surfaceGen ?? "n"}`;
		}
		if (this.#tspFactCache?.key === key) return this.#tspFactCache;

		const activeIds = new Set(protocol.surfaces.map(surface => surface.open.id));
		for (const id of this.#surfaceHookCache.keys()) if (!activeIds.has(id)) this.#surfaceHookCache.delete(id);

		const surfaces = protocol.surfaces.map(surface => ({ ...surface, documentGeneration: this.#tspSurfaceGenerations.get(surface.open.id) ?? null }));
		const scoped: TspSurfaceSnapshot[] = [];
		const currentQuestions: ReturnType<typeof hookQuestions> = [];
		const allQuestions: ReturnType<typeof hookQuestions> = [];
		let current = false;

		for (let i = 0; i < protocol.surfaces.length; i++) {
			const rawSurface = protocol.surfaces[i]!;
			const surface = surfaces[i]!;
			const questions = this.#cachedSurfaceHookQuestions(rawSurface);
			allQuestions.push(...questions);
			if (surface.documentGeneration === gen) {
				scoped.push(rawSurface);
				if (!surface.closed) current = true;
				currentQuestions.push(...questions);
			}
		}

		const next = {
			key,
			composer: readComposerFacts(scoped),
			surfaces,
			current,
			currentQuestions,
			allQuestions,
			sessionAvailability: this.#tsp!.availability(surface => this.#tspSurfaceGenerations.get(surface) === gen),
			overlay: openOverlay(surfaces, true),
			hasScreen: Boolean(screenSurface(surfaces)),
		};
		this.#tspFactCache = next;
		return next;
	}

	tspQuestions(input: unknown): void {
		if (!this.#tsp) return;
		const scope = { hostId: this.id, generation: this.state.generation, epoch: this.#tsp.snapshot().epoch };
		if (this.#tspQuestions.update(scope, input)) this.#publishTsp();
	}

	composerFacts() {
		if (!this.#tsp) return readComposerFacts([]);
		return this.#tspFacts(this.#tsp.snapshot()).composer;
	}

	tspSnapshot(): TspHostSnapshot | null {
		if (!this.#tsp) return null;
		const protocol = this.#tsp.snapshot();
		const facts = this.#tspFacts(protocol);
		// Non-hook startup menus can precede the first collab room. Once any room
		// opens, link resolution and later rotations keep the normal authority gate.
		const lifecycle = this.state.phase === "exited" ? "exited" : this.#tspFailure ? "failed" : facts.current && (this.state.phase === "live" || !this.#hadCollabRoom) ? "live" : "transitioning";
		const reason = this.#closing ? "This chat is closing." : this.#tspFailure ?? (lifecycle !== "live" ? "Waiting for omp to open its semantic screen." : this.#editorTransferBlocked);
		const questionMatches = this.#tspQuestions.matches(
			{ hostId: this.id, generation: this.state.generation, epoch: protocol.epoch },
			facts.currentQuestions, facts.allQuestions,
		);
		const matchedQuestion = facts.overlay && questionMatches.find(match => match.surfaceId === facts.overlay!.surface.open.id && match.nodeId === facts.overlay!.node.id && match.status === "matched");
		const availability = reason ? { available: false, reason }
			: matchedQuestion && !facts.hasScreen ? { available: false, reason: hostLabels.matchedQuestion, reasonCode: "matched-question" as const, questionReqId: matchedQuestion.reqId }
			: facts.sessionAvailability;
		return { hostId: this.id, generation: this.state.generation, revision: this.#tspRevision, epoch: protocol.epoch, closing: this.#closing, availability, composer: facts.composer, editorRestore: this.#editorRestore?.view ?? null, negotiated: protocol.negotiated, lifecycle, documentGeneration: facts.current ? this.state.generation : null, failure: this.#tspFailure, surfaces: facts.surfaces, questionMatches };
	}

	async btwList(): Promise<BtwState> {
		const snapshot = this.tspSnapshot();
		if (!snapshot) throw new Error("Side questions are unavailable before omp connects.");
		this.#btwHistory ??= new BtwHistoryState(state => broadcast("btw:changed", state));
		this.#btwHistory.update(snapshot, this.state.sessionFile, this.#runStartedAt);
		return this.#btwHistory.refresh();
	}

	btwAction(operation: BtwOperation, text = "", topic?: BtwTopicRef | null, scope?: BtwInputScope): Promise<void> {
		const generation = scope?.generation ?? this.state.generation;
		const epoch = scope?.epoch ?? this.#tsp?.snapshot().epoch;
		return this.#applicationInput(async () => {
			const assertCurrent = () => {
				this.#assertTspInput(generation);
				if (epoch !== this.#tsp!.snapshot().epoch) throw new Error("The semantic screen restarted before the side-question action.");
				if (this.#editorTransferBlocked) throw new Error(this.#editorTransferBlocked);
			};
			assertCurrent();
			await this.btwList();
			const driver = new BtwDriver({
				session: this.#tsp!, assertCurrent,
				snapshot: () => this.tspSnapshot()!,
				state: () => {
					const state = this.#btwHistory?.state;
					if (!state) throw new Error("The side-question history is unavailable.");
					return state;
				},
			});
			await driver.run(operation, text, topic ? this.#btwHistory!.resolveTopicRef(topic) : topic);
		});
	}

	/** The published snapshot that later `host:tsp-patch` events apply to. Pending frames publish first. */
	publishedTspSnapshot(): TspHostSnapshot | null {
		if (this.#tspPublishTimer || (this.#tsp && !this.#tspPublished)) this.#publishTsp();
		return this.#tspPublished;
	}

	/** Frames arrive in bursts; publish them at most once per screen refresh. */
	#scheduleTspPublish(): void {
		if (this.#tspPublishTimer) return;
		this.#tspPublishTimer = setTimeout(() => {
			this.#tspPublishTimer = null;
			this.#publishTsp();
		}, TSP_PUBLISH_MS);
	}

	#publishTsp(): void {
		clearTimeout(this.#tspPublishTimer ?? undefined);
		this.#tspPublishTimer = null;
		this.#tspRevision++;
		const snapshot = this.tspSnapshot();
		if (!snapshot) return;
		const fields = { tspFailed: snapshot.lifecycle === "failed", tspAvailability: snapshot.availability, tspComposer: snapshot.composer, tspEpoch: snapshot.epoch, tspEditorRestore: snapshot.editorRestore };
		const current = { tspFailed: this.state.tspFailed, tspAvailability: this.state.tspAvailability, tspComposer: this.state.tspComposer, tspEpoch: this.state.tspEpoch, tspEditorRestore: this.state.tspEditorRestore };
		if (JSON.stringify(fields) !== JSON.stringify(current)) {
			this.state = { ...this.state, ...fields };
			broadcast("host:state", this.state);
		}
		broadcast("host:tsp-patch", tspHostPatch(this.#tspPublished, snapshot));
		this.#tspPublished = snapshot;
		this.#btwHistory ??= new BtwHistoryState(state => broadcast("btw:changed", state));
		this.#btwHistory.update(snapshot, this.state.sessionFile, this.#runStartedAt);
	}

	#assertTspInput(generation: number): void {
		this.#assertApplicationInput(true);
		if (!this.#tsp || generation !== this.state.generation || this.tspSnapshot()?.lifecycle !== "live") {
			throw new Error("omp screen: The session changed or its semantic UI is not ready.");
		}
	}

	/**
	 * Restart may dismiss menus, but never confirms their selected item or invents an action. Without a live semantic
	 * screen for the current generation (omp is between rooms, or its room closed and none replaced it), there is
	 * nothing to dismiss or type into: `false` tells the renderer to relaunch the saved chat instead.
	 */
	prepareRestart(generation: number, epoch?: number): Promise<boolean> {
		return this.#applicationInput(async () => {
			this.#assertApplicationInput(true);
			if (!this.#tsp || generation !== this.state.generation) throw new Error("omp screen: The session changed or its semantic UI is not ready.");
			if (epoch === undefined || this.tspSnapshot()?.lifecycle !== "live") return false;
			const assertCurrent = (): void => {
				this.#assertTspInput(generation);
				if (epoch !== this.#tsp!.snapshot().epoch) throw new Error("omp screen: The semantic screen restarted.");
			};
			assertCurrent();
			return this.#tsp.prepareRestart(assertCurrent, surface => this.#tspSurfaceGenerations.get(surface) === generation);
		});
	}

	tspEvent(generation: number, input: unknown, epoch = this.#tsp?.snapshot().epoch): Promise<void> {
		const parsed = TspRendererEvent.safeParse(input);
		if (!parsed.success) return Promise.reject(new Error("omp screen: Invalid or main-owned renderer event."));
		const event = parsed.data;
		const assertCurrent = (): void => {
			this.#assertTspInput(generation);
			if (epoch !== this.#tsp!.snapshot().epoch) throw new Error("omp screen: The semantic screen restarted.");
			if (["send", "edit", "undo"].includes(event.ev) && this.#editorTransferBlocked) throw new Error(`omp screen: ${this.#editorTransferBlocked}`);
			if (this.#tspSurfaceGenerations.get(event.sf) !== generation) throw new Error("omp screen: The target surface belongs to an earlier session.");
			if (event.ev === "action" && this.composerFacts().blockedBy === "approval") throw new Error("omp screen: Answer the approval before changing omp settings.");
		};
		return this.#applicationInput(async () => {
			assertCurrent();
			await this.#tsp!.send(event, assertCurrent);
		});
	}

	/** Bind advisor file actions to the prepared scope at both serialized input boundaries. */
	tspAdvisor(generation: number, input: unknown, epoch: number): Promise<void> {
		const parsed = TspAdvisorAction.safeParse(input);
		if (!parsed.success) return Promise.reject(new Error("omp screen: Invalid advisor action."));
		const action = parsed.data;
		const assertCurrent = (): void => {
			this.#assertTspInput(generation);
			if (epoch !== this.#tsp!.snapshot().epoch) throw new Error("omp screen: The semantic screen restarted.");
			if (this.#tspSurfaceGenerations.get(action.sf) !== generation) throw new Error("omp screen: The target surface belongs to an earlier session.");
			if (this.#editorTransferBlocked) throw new Error(`omp screen: ${this.#editorTransferBlocked}`);
			if (this.composerFacts().blockedBy === "approval") throw new Error("Answer the approval before applying advisor configuration.");
		};
		return this.#applicationInput(async () => {
			assertCurrent();
			await this.#tsp!.advisorAction(action, assertCurrent);
		});
	}

	/** Navigation never predicts row positions, and the protocol writer repeats every target check. */
	tspTreeActivate(generation: number, epoch: number, surfaceId: string, selectorId: string, entryId: string): Promise<void> {
		const assertCurrent = (): void => {
			this.#assertTspInput(generation);
			const snapshot = this.tspSnapshot()!;
			if (epoch !== snapshot.epoch) throw new Error("omp screen: The semantic screen restarted.");
			if (this.#editorTransferBlocked) throw new Error(`omp screen: ${this.#editorTransferBlocked}`);
			if (this.#tspSurfaceGenerations.get(surfaceId) !== generation) throw new Error("omp screen: The target surface belongs to an earlier session.");
			const target = treeSelector(snapshot.surfaces);
			if (!target || target.surface.open.id !== surfaceId || target.node.id !== selectorId) throw new Error("omp screen: The session tree selector changed. Open the tree again.");
			assertTreeEntry(target.node, entryId);
		};
		return this.#applicationInput(async () => {
			assertCurrent();
			await this.#tsp!.send({ ev: "activate", sf: surfaceId, id: selectorId, item: entryId }, assertCurrent);
		});
	}

	/** Local hook answers are arbitrated again inside both serialized input boundaries. */
	tspAnswer(generation: number, input: unknown, epoch: number): Promise<void> {
		const parsed = TspHookAnswer.safeParse(input);
		if (!parsed.success) return Promise.reject(new Error("omp screen: Invalid question answer."));
		const answer = parsed.data;
		return this.#applicationInput(async () => {
			this.#assertTspInput(generation);
			await this.#tsp!.answerHook(answer, (surfaceId, nodeId) => {
				this.#assertTspInput(generation);
				const snapshot = this.tspSnapshot()!;
				if (epoch !== snapshot.epoch) throw new Error("omp screen: The semantic screen restarted.");
				if (this.#tspSurfaceGenerations.get(surfaceId) !== generation) throw new Error("omp screen: The target surface belongs to an earlier session.");
				if (this.#editorTransferBlocked) throw new Error(`omp screen: ${this.#editorTransferBlocked}`);
				this.#tspQuestions.answer({ hostId: this.id, generation, epoch }, hookQuestions(snapshot.surfaces, generation), surfaceId, nodeId);
			});
			this.#publishTsp();
		});
	}

	/**
	 * Submit `text` (and optional escaped image paths) through TSP.
	 * `steer` interrupts a running turn at the next safe point; `followUp` waits for the yield.
	 * A prompt waits until the overlay carries the compaction point for the session it goes to, and is refused
	 * if the chat moves to another session, generation or semantic screen meanwhile.
	 */
	submit(text: string, mode: "steer" | "followUp" = "steer", imagePaths?: string, submissionId?: string): Promise<void> {
		// A follow-up belongs to the editor text it was sent from, so the editor is pinned before any wait.
		let followUpSource: { target: TspEditorTarget; text: string } | null = null;
		if (this.#tsp && mode === "followUp" && this.#tspPastesPending === 0) {
			const generation = this.state.generation;
			try { followUpSource = { target: this.#tsp.pinEditor(surface => this.#tspSurfaceGenerations.get(surface) === generation), text: this.composerFacts().text }; }
			catch (error) { return Promise.reject(error); }
		}
		const scope = () => `${this.state.generation}\0${this.state.sessionId}\0${this.#tsp?.snapshot().epoch}`;
		return afterOverlayReady(this.#compaction, scope, () => this.#submitNow(text, mode, followUpSource, imagePaths, submissionId));
	}

	#submitNow(text: string, mode: "steer" | "followUp", followUpSource: { target: TspEditorTarget; text: string } | null, imagePaths?: string, submissionId?: string): Promise<void> {
		const generation = this.state.generation;
		const epoch = this.#tsp?.snapshot().epoch;
		return this.#applicationInput(async () => {
			const assertCurrent = (): void => {
				this.#assertTspInput(generation);
				if (epoch !== this.#tsp!.snapshot().epoch) throw new Error("omp screen: The semantic screen restarted.");
				if (this.#editorTransferBlocked) throw new Error(`omp screen: ${this.#editorTransferBlocked}`);
				if (followUpSource) {
					followUpSource.target.assertCurrent();
					if (this.composerFacts().text !== followUpSource.text) throw new Error("omp screen: The editor changed before the follow-up could be written.");
				}
			};
			assertCurrent();
			if (text.startsWith("/") && this.composerFacts().blockedBy === "approval") throw new Error("omp screen: Answer the approval before sending a command.");
			const allowed = (surface: string) => this.#tspSurfaceGenerations.get(surface) === generation;
			const submission = submissionId ? await this.#beginPromptSubmission(submissionId, text, imagePaths?.match(/(?:\\.|[^\s])+/g)?.length ?? 0) : null;
			try {
				assertCurrent();
				if (submission) submission.written = true;
				if (imagePaths) await this.#tsp!.submitImages(text, imagePaths, assertCurrent, allowed, prepared => {
					if (submission) submission.expected = [text, prepared];
				});
				else if (mode === "followUp") await this.#tsp!.followUp(text, assertCurrent, allowed);
				else await this.#tsp!.submit(text, assertCurrent, allowed);
			} catch (error) {
				if (submission) this.acknowledgeSubmission(submission.id);
				throw error;
			}
			this.#finishStartup();
		});
	}

	/** Positive collab evidence and retained rejection rows acknowledge only their own submission. */
	acknowledgeSubmission(id: string): void {
		if (!this.#promptSubmissions.delete(id)) return;
		this.#nativeBridge?.forgetPrompt(id);
		this.#publishPromptFailures();
		this.#queuePromptRejectionCheck();
	}

	#publishPromptFailures(): void {
		this.#update({ promptFailures: [...this.#promptSubmissions.values()].flatMap(submission => submission.failure ? [submission.failure] : []) });
	}

	#promptDiagnostics(): PromptRejection[] {
		if (!this.#tsp) return [];
		return semanticPromptRejections(this.#tsp.snapshot().surfaces.filter(surface => this.#tspSurfaceGenerations.get(surface.open.id) === this.state.generation));
	}

	#assertPromptScope(submission: PromptSubmission): void {
		this.#assertApplicationInput();
		if (this.#promptSubmissions.get(submission.id) !== submission || this.state.generation !== submission.generation || this.state.sessionId !== submission.sessionId) {
			throw new Error("The chat changed before its submitted message could be recovered.");
		}
		if (!this.#tsp || this.#tsp.snapshot().epoch !== submission.epoch) {
			throw new Error("omp restarted before its submitted message could be recovered.");
		}
		submission.target.assertCurrent();
	}

	async #beginPromptSubmission(id: string, text: string, images = 0): Promise<PromptSubmission> {
		if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || this.#promptSubmissions.has(id)) throw new Error("This submission is already pending.");
		if (this.#promptSubmissions.size >= 128) throw new Error("Wait for omp to acknowledge its pending messages.");
		const bridge = this.#nativeBridge;
		const sessionId = this.state.sessionId;
		if (!bridge || !sessionId || !this.#tsp) throw new Error("Wait for omp to connect before sending a message.");
		const generation = this.state.generation;
		const submission: PromptSubmission = {
			id,
			text,
			generation,
			sessionId,
			epoch: this.#tsp.snapshot().epoch,
			target: this.#tsp.pinEditor(surface => this.#tspSurfaceGenerations.get(surface) === generation),
			diagnostics: new Set(this.#promptDiagnostics().map(diagnostic => diagnostic.key)),
			revision: this.#promptRevision,
			expected: [text],
			images,
			written: false,
			inputObserved: false,
			inputBeforeWrite: false,
			emptyResume: false,
		};
		this.#promptSubmissions.set(id, submission);
		try {
			const observed = await bridge.watchPrompt({ id, sessionId, text, ...(images > 0 ? { images } : {}) });
			this.#assertPromptScope(submission);
			if (submission.inputBeforeWrite) throw new Error("omp received another input before this message could be written. Send it again.");
			submission.emptyResume = observed.emptyResume;
			return submission;
		} catch (error) {
			this.acknowledgeSubmission(id);
			throw error;
		}
	}

	#queuePromptRejectionCheck(): void {
		if (this.#closing || this.#promptSubmissions.size === 0) return;
		let pending = false;
		for (const submission of this.#promptSubmissions.values()) if (submission.written && !submission.failure) { pending = true; break; }
		if (!pending) return;
		this.#promptRecheck = true;
		if (this.#promptCheckQueued) return;
		this.#promptCheckQueued = true;
		void this.#applicationInput(async () => {
			while (this.#promptRecheck && !this.#closing) {
				this.#promptRecheck = false;
				await this.#checkPromptRejections();
			}
		}).catch(() => {
			// A room change or close invalidates recovery; neither proves that a prompt was rejected.
		}).finally(() => {
			this.#promptCheckQueued = false;
			if (this.#promptRecheck && !this.#closing) this.#queuePromptRejectionCheck();
		});
	}

	async #checkPromptRejections(): Promise<void> {
		const diagnostics = this.#promptDiagnostics();
		if (!diagnostics.length) return;
		for (const submission of this.#promptSubmissions.values()) {
			if (submission.generation !== this.state.generation || submission.sessionId !== this.state.sessionId
				|| !this.#tsp || submission.epoch !== this.#tsp.snapshot().epoch || submission.target.ended()) {
				this.acknowledgeSubmission(submission.id);
				continue;
			}
			if (!submission.written || submission.failure || this.#promptRevision <= submission.revision) continue;
			const diagnostic = diagnostics.find(diagnostic => diagnostic.kind === "resume"
				? submission.emptyResume && (submission.text === "." || submission.text === "c")
				: submission.inputObserved && !submission.diagnostics.has(diagnostic.key));
			if (!diagnostic) continue;
			this.#assertPromptScope(submission);
			let cleared = false;
			let owned = false;
			try {
				const read = await this.#nativeBridge!.editorDraft({ operation: "peek", sessionId: submission.sessionId });
				this.#assertPromptScope(submission);
				if (read.error || read.text === null) throw new Error(read.error ?? "omp's editor could not be read.");
				if (diagnostic.kind === "resume" && read.text !== "") continue;
				const matchesDraft = (candidate: PromptSubmission): boolean => candidate.expected.includes(read.text!)
					|| expandedPromptTextMatches(read.text!, candidate.text, candidate.images);
				let matching: PromptSubmission | undefined, ambiguous = false;
				for (const candidate of this.#promptSubmissions.values()) {
					if (!candidate.written || candidate.failure || !candidate.inputObserved || read.text === ""
						|| candidate.generation !== submission.generation || candidate.sessionId !== submission.sessionId || !matchesDraft(candidate)) continue;
					if (matching) { ambiguous = true; break; }
					matching = candidate;
				}
				if (matching && (ambiguous || matching !== submission)) continue;
				// An old diagnostic beside an empty editor does not prove ordinary input was rejected.
				if (diagnostic.kind === "preflight" && read.text === "") continue;
				if (read.text === "" && !read.imageChips) { owned = true; cleared = true; }
				else {
					if (!matchesDraft(submission)) throw new Error("omp's editor has newer text. It was left unchanged.");
					owned = true;
					const facts = this.composerFacts();
					if (facts.text !== read.text) throw new Error("omp's semantic editor changed before recovery.");
					await this.#tsp.editAndKeys(0, facts.text.length, "", 0, "", () => this.#assertPromptScope(submission), surface => this.#tspSurfaceGenerations.get(surface) === submission.generation);
					await this.#tsp.waitFor(() => this.composerFacts().text === "" && this.#tsp!.imageCount(facts.surfaceId!) === 0, () => this.#assertPromptScope(submission), 8000, "omp did not confirm that its rejected message cleared.");
					cleared = true;
				}
			} catch {
				// A diagnostic without its exact restored draft cannot establish submission ownership.
				this.#assertPromptScope(submission);
				this.#editorTransferBlocked = "Restart omp to recover its uncertain editor before sending more text.";
				this.#stopWithoutEditor = true;
			}
			if (!owned) continue;
			submission.failure = { id: submission.id, generation: submission.generation, diagnostic: diagnostic.text, cleared };
			this.#nativeBridge?.forgetPrompt(submission.id);
			if (!cleared) {
				this.#editorTransferBlocked = "Restart omp to recover its rejected message before sending more text.";
				this.#stopWithoutEditor = true;
			}
			this.#publishPromptFailures();
			return;
		}
	}

	/** Serialize a bracketed paste into the TSP editor while guarding follow-up ordering. */
	paste(text: string): Promise<void> {
		if (!this.#tsp) return Promise.reject(new Error("omp is not running"));
		const generation = this.state.generation;
		const epoch = this.#tsp.snapshot().epoch;
		this.#tspPastesPending++;
		return this.#applicationInput(async () => {
			this.#assertTspInput(generation);
			if (epoch !== this.#tsp!.snapshot().epoch || !this.tspSnapshot()?.availability.available) {
				throw new Error("omp screen: Close the open omp menu before pasting.");
			}
			if (this.#editorTransferBlocked) throw new Error(`omp screen: ${this.#editorTransferBlocked}`);
			await this.#tsp!.paste(text, () => {
				this.#assertTspInput(generation);
				if (epoch !== this.#tsp!.snapshot().epoch) throw new Error("omp screen: The semantic screen restarted.");
			}, surface => this.#tspSurfaceGenerations.get(surface) === generation);
		}).catch(error => {
			this.#editorTransferBlocked = "The paste did not finish. Restart omp before sending another message.";
			this.#publishTsp();
			throw error;
		}).finally(() => { this.#tspPastesPending--; });
	}

	/** Exact-transfer recovery gates composed input, while manual keys, recovery and Stop remain available. */
	setEditorTransferBlocked(reason: string | null): void {
		this.#editorTransferBlocked = reason;
		if (this.#tsp) this.#publishTsp();
	}

	/** Hold the application input lock across one exact editor transfer and its verification. */
	withEditorInput<T>(operation: (input: EditorInputTransaction) => Promise<T>): Promise<T> {
		return this.#applicationInput(async () => {
			await this.#resolveWorktreeQuestion();
			this.#assertApplicationInput(true);
			if (this.#editorRestore) throw new Error("omp screen: Recover and acknowledge the restored message before another editor transfer.");
			const generation = this.state.generation;
			const epoch = this.#tsp?.snapshot().epoch;
			let active = true;
			const assertOpen = (): void => {
				if (!active) throw new Error(hostLabels.editorTransactionClosed);
				this.#assertTspInput(generation);
				if (epoch !== this.#tsp!.snapshot().epoch) throw new Error("omp screen: The semantic screen restarted.");
			};
			const input: EditorInputTransaction = {
				assertOpen,
				edit: async (from, to, text, cursor) => {
					assertOpen();
					await this.#tsp!.editAndKeys(from, to, text, cursor, "", assertOpen, surface => this.#tspSurfaceGenerations.get(surface) === generation);
				},
				keys: async (keys, expectedGhost) => {
					assertOpen();
					const before = this.composerFacts();
					if (keys === "tab" && expectedGhost !== undefined && before.ghost !== expectedGhost) {
						throw new Error("omp screen: The offered suggestion changed before Tab.");
					}
					const target = this.#tsp!.pinEditor(surface => this.#tspSurfaceGenerations.get(surface) === generation);
					if (this.#tsp!.hasHookDialog() || !before.sendable || before.blockedBy) {
						throw new Error("omp screen: Close the open omp menu before editing.");
					}
					this.#writeInput(keys === "tab" ? "\t" : keys === "escape" ? "\x1b" : keys);
					if (keys === "tab" && before.ghost) {
						await this.#tsp!.waitFor(() => this.composerFacts().text !== before.text, () => { assertOpen(); target.assertCurrent(); }, 8000, "omp screen: omp did not accept the offered suggestion.");
					}
				},
			};
			try {
				const result = await operation(input);
				assertOpen();
				return result;
			}
			finally { active = false; }
		});
	}

	#assertApplicationInput(afterPreflight = false): void {
		if (this.#closing) throw new Error(hostLabels.closingInput);
		if (!this.#pty) throw new Error("omp is not running");
		if (afterPreflight && this.#worktreeDecision) throw new Error(hostLabels.worktreeQuestionUnresolved);
	}

	#applicationInput<T>(work: () => Promise<T>): Promise<T> {
		try { this.#assertApplicationInput(); } catch (error) { return Promise.reject(error); }
		const pending = this.#inputTail.then(async () => {
			this.#assertApplicationInput();
			return work();
		});
		this.#inputTail = pending.then(() => undefined, () => undefined);
		return pending;
	}

	async #resolveWorktreeQuestion(): Promise<void> {
		if (!this.#tsp || !this.#closing || this.#tspShutdownScope?.generation !== this.state.generation || this.#tspShutdownScope.epoch !== this.#tsp.snapshot().epoch) return;
		if (this.#worktreeDecision) return this.#worktreeDecision;
		const confirmation = worktreeExitConfirmation(this.#tsp.snapshot().surfaces);
		if (!confirmation) return;
		if (!this.#tspQuestions.canAnswerShutdown(
			{ hostId: this.id, generation: this.state.generation, epoch: this.#tsp.snapshot().epoch },
			hookQuestions(this.#tsp.snapshot().surfaces, this.state.generation), confirmation.sf, confirmation.id,
		)) return;
		this.#worktreeDecision = this.#confirmTspWorktree(confirmation).finally(() => { this.#worktreeDecision = null; });
		return this.#worktreeDecision;
	}

	/** Closing owns only this exact exit confirm; ordinary hook input remains rejected. */
	async #confirmTspWorktree(confirmation: WorktreeExitConfirmation): Promise<void> {
		const session = this.#tsp!;
		const epoch = session.snapshot().epoch;
		const generation = this.state.generation;
		const pty = this.#pty;
		const scope = { hostId: this.id, generation, epoch };
		const current = () => {
			if (!this.#closing || this.#pty !== pty || this.state.phase === "exited" || session.snapshot().epoch !== epoch || this.state.generation !== generation) return null;
			const next = worktreeExitConfirmation(session.snapshot().surfaces);
			return next && JSON.stringify(next) === JSON.stringify(confirmation)
				&& this.#tspQuestions.canAnswerShutdown(scope, hookQuestions(session.snapshot().surfaces, generation), confirmation.sf, confirmation.id) ? next : null;
		};
		this.#confirmingWorktree = true;
		try {
			const result = await this.#messageBox({
				type: "warning", message: confirmation.title, detail: confirmation.detail,
				buttons: [hostLabels.keepWorktree, hostLabels.removeWorktree],
				defaultId: 0, cancelId: 0, noLink: true,
			});
			if (!current()) return;
			const event = result.response === 1 ? confirmation.remove : confirmation.keep;
			if (event.ev !== "activate") return;
			await session.answerHook({ kind: "choose", sf: confirmation.sf, id: confirmation.id, target: event.id, item: event.item }, () => {
				if (!current()) throw new TspInputStateError(hostLabels.worktreeQuestionUnresolved);
				this.#tspQuestions.answer(scope, hookQuestions(session.snapshot().surfaces, generation), confirmation.sf, confirmation.id, "shutdown");
			});
			this.#publishTsp();
			await Promise.race([this.#exited, session.waitFor(() => nodeHasLeft(session.snapshot().surfaces, confirmation.sf, confirmation.id), () => {
				if (session.snapshot().epoch !== epoch || this.state.generation !== generation) throw new TspInputStateError(hostLabels.worktreeQuestionUnresolved);
			}, 8000, hostLabels.worktreeQuestionUnresolved)]);
		} finally {
			this.#shutdownProgressAt = Date.now();
			this.#confirmingWorktree = false;
		}
	}

	/** The same retained transfer used by Escape also owns a tree-restored editor draft. */
	takeEditorRestore(generation: number, epoch: number, surfaceId: string, editorId: string, text: string): Promise<void> {
		return this.#applicationInput(async () => {
			this.#assertTspInput(generation);
			if (epoch !== this.#tsp!.snapshot().epoch) throw new Error("omp screen: The semantic screen restarted.");
			if (this.#editorRestore || this.#editorTransferBlocked) throw new Error("omp screen: Recover the previous editor transfer before restoring another message.");
			const facts = this.composerFacts();
			if (!facts.sendable || facts.blockedBy || facts.surfaceId !== surfaceId || facts.editorId !== editorId || facts.text !== text) {
				throw new Error("omp screen: The restored editor changed before its draft could be saved. It was left unchanged.");
			}
			if (!text) return;
			const target = this.#tsp!.pinEditor(surface => surface === surfaceId && this.#tspSurfaceGenerations.get(surface) === generation);
			await this.#captureEditorRestore(generation, target, text);
		});
	}

	async #captureEditorRestore(generation: number, target: TspEditorTarget, text: string): Promise<void> {
		const capture = { view: { id: randomUUID(), hostId: this.id, text, cleared: false, error: null } as TspEditorRestore, generation, target };
		this.#editorRestore = capture;
		this.#editorTransferBlocked = "Recover the restored message before sending more text to omp.";
		this.#publishTsp();
		await this.#finishEditorRestore(capture);
	}

	ackEditorRestore(id: string): void {
		if (!this.#editorRestore || this.#editorRestore.view.id !== id) return;
		if (!this.#editorRestore.view.cleared) throw new Error("omp screen: Recover omp's editor before acknowledging the restored message.");
		this.#editorRestore = null;
		this.#editorTransferBlocked = null;
		this.#publishTsp();
	}

	retryEditorRestore(id: string): Promise<void> {
		const capture = this.#editorRestore;
		if (!capture || capture.view.id !== id) return Promise.resolve();
		if (this.state.phase === "exited") {
			capture.view = { ...capture.view, cleared: true, error: "omp stopped. The restored message is saved in the app composer." };
			this.#publishTsp();
			return Promise.resolve();
		}
		return this.#applicationInput(() => this.#finishEditorRestore(capture));
	}

	async #finishEditorRestore(capture: EditorRestoreCapture): Promise<void> {
		try {
			if (capture.view.cleared) return;
			if (capture.target.ended()) {
				capture.view = { ...capture.view, cleared: true, error: "The original editor closed. The restored message is saved in the app composer." };
				return;
			}
			capture.target.assertCurrent();
			const assertCurrent = () => {
				this.#assertTspInput(capture.generation);
				capture.target.assertCurrent();
			};
			const facts = this.composerFacts();
			if (facts.surfaceId !== capture.target.surfaceId || facts.editorId !== capture.target.editorId) throw new Error("The original editor changed.");
			if (facts.text) {
				if (facts.text !== capture.view.text) throw new Error("omp's editor contains newer text. It was left unchanged.");
				await this.#tsp!.editAndKeys(0, facts.text.length, "", 0, "", assertCurrent, surface => surface === capture.target.surfaceId);
			}
			await this.#tsp!.waitFor(() => this.composerFacts().text === "", assertCurrent, 8000, "omp did not confirm that its restored editor cleared.");
			capture.view = { ...capture.view, cleared: true, error: null };
		} catch (error) {
			capture.view = { ...capture.view, error: error instanceof Error ? error.message : String(error) };
			throw new Error(`omp screen: The restored message is saved. Retry editor recovery. ${capture.view.error}`);
		} finally { this.#publishTsp(); }
	}

	keys(keys: string, generation?: number, epoch?: number): Promise<void> {
		if (keys === "escape" || keys === "\x1b") {
			const snapshot = this.tspSnapshot();
			const dialogs = snapshot ? hookQuestions(snapshot.surfaces, this.state.generation) : [];
			if (dialogs.length) {
				if (generation === undefined || epoch === undefined || dialogs.length !== 1) return Promise.reject(new Error("omp screen: The current question is ambiguous."));
				const target = dialogs[0]!;
				return this.tspAnswer(generation, { kind: "cancel", sf: target.surfaceId, id: target.nodeId }, epoch);
			}
		}
		return this.#applicationInput(async () => {
			if (generation === undefined || epoch === undefined) throw new Error(TSP_CLASSIC_ACTION_UNAVAILABLE);
			this.#assertTspInput(generation);
			if (epoch !== this.#tsp!.snapshot().epoch) throw new Error("omp screen: The semantic screen restarted.");
			if (this.#tsp!.hasHookDialog()) throw new Error("omp screen: Answer or cancel this question using its controls. Raw keys are unavailable while a question is open.");
			if (this.#editorRestore) {
				await this.#finishEditorRestore(this.#editorRestore);
				return;
			}
			const before = this.composerFacts();
			const target = before.queued.length ? this.#tsp!.pinEditor(surface => this.#tspSurfaceGenerations.get(surface) === generation) : null;
			if (keys === "undo" || keys === "\x1a") {
				if (!before.sendable || !before.surfaceId || !before.editorId || before.blockedBy) throw new Error("omp screen: Close the open omp menu before undoing an edit.");
				await this.#tsp!.send({ ev: "undo", sf: before.surfaceId, id: before.editorId }, () => {
					this.#assertTspInput(generation);
					if (epoch !== this.#tsp!.snapshot().epoch) throw new Error("omp screen: The semantic screen restarted.");
				});
				return;
			}
			this.#writeInput(keys === "escape" ? "\x1b" : keys === "tab" ? "\t" : keys);
			if ((keys === "escape" || keys === "\x1b") && before.queued.length > 0) {
				const assertCurrent = () => {
					target!.assertCurrent();
					this.#assertTspInput(generation);
					if (epoch !== this.#tsp!.snapshot().epoch) throw new Error("omp screen: The semantic screen restarted.");
					const current = this.composerFacts();
					if (current.surfaceId !== target!.surfaceId || current.editorId !== target!.editorId) throw new Error("omp screen: The original editor changed.");
				};
				await this.#tsp!.waitFor(() => {
					const facts = this.composerFacts();
					return facts.queued.length === 0 && !!facts.text && facts.sendable;
				}, assertCurrent, 8000, "omp screen: omp did not return the queued text to its editor.");
				const facts = this.composerFacts();
				if (this.#editorTransferBlocked) throw new Error(`omp screen: ${this.#editorTransferBlocked}`);
				await this.#captureEditorRestore(generation, target!, facts.text);
			}
		});
	}

	/** The largest number of bytes waiting to reach one of the windows following this chat. */
	guestBacklogBytes(): number {
		return this.#relay.guestBacklogBytes();
	}

	/** Learn the session file once omp creates it (new chats) so reattaching renderers can match it. */
	async refreshSessionFile(): Promise<void> {
		const initial = this.state;
		if (initial.sessionFile || !initial.sessionId || initial.phase === "exited") return;
		const file = await findSessionFile(initial.sessionId);
		if (this.state !== initial || !file) return;
		this.#update({ sessionFile: file });
	}

	tspResize(cols: number): Promise<void> {
		if (!Number.isInteger(cols) || cols < 20 || cols > 1000) return Promise.reject(new Error("Invalid omp screen width."));
		return this.#tsp?.resize(cols) ?? Promise.resolve();
	}

	/** Drop the positive-only `stat(sessionFile)` cache after a deletion or rename event. */
	invalidateVerifiedSessionFile(): void {
		this.#verifiedSessionFile = null;
	}

	/** Adjust focus-poll cadence for window visibility, flushing immediately on show/focus. */
	setVisible(visible: boolean): void {
		if (this.#visible === visible) return;
		this.#visible = visible;
		if (this.#ended || this.#closing || !this.#pty || this.state.phase === "exited") return;
		this.#armFocusTimer();
		if (visible) void this.#pollFocus();
	}

	#armFocusTimer(): void {
		clearInterval(this.#focusTimer ?? undefined);
		this.#focusTimer = null;
		if (this.#ended || this.#closing || !this.#pty || this.state.phase === "exited") return;
		const intervalMs = this.#visible ? FOCUS_POLL_MS : FOCUS_POLL_HIDDEN_MS;
		this.#focusTimer = setInterval(() => void this.#pollFocus(), intervalMs);
		this.#focusTimer.unref();
	}

	/** Closing cancels application input immediately. Only an explicit native decision can force-stop omp. */
	stop(mode: HostStopMode = "normal"): Promise<void> {
		const wasHidden = !this.#visible && !this.#closing;
		this.#closing = true;
		clearInterval(this.#focusTimer ?? undefined);
		this.#focusTimer = null;
		if (wasHidden && !this.#ended && this.#pty && this.state.phase !== "exited") {
			void this.#pollFocus();
		}
		this.#stopWithoutEditor ||= mode === "editor-recovery";
		if (this.#tsp) {
			this.#tspShutdownScope ??= { generation: this.state.generation, epoch: this.#tsp.snapshot().epoch };
			this.#publishTsp();
		}
		this.#stopping ??= this.#stop().finally(() => { this.#stopping = null; });
		return this.#stopping;
	}

	async #stop(): Promise<void> {
		const pty = this.#pty;
		if (!pty || this.state.phase === "exited") return;
		// A submission may be awaiting a native startup decision. It rejects when that decision
		// finishes because closing was set synchronously, before this drain.
		if (!(await this.#drainApplicationInput(pty))) return;
		if (this.#nativeBridge?.snapshot.shutdown === "teardown" && !(this.#tsp?.availability().available)) {
			this.#shutdownProgress("teardown");
		}
		let prepared = true;
		if (this.#shutdownStage === "requested" || this.#shutdownStage === "acknowledged") {
			try { await this.#resolveWorktreeQuestion(); }
			catch (error) {
				prepared = false;
				this.#update({ error: error instanceof Error ? error.message : String(error) });
			}
		}
		if (this.#pty !== pty) return;
		let exitSent = false;
		let escapedOverlay: string | null = null;
		if (this.#stopWithoutEditor && prepared && this.#shutdownStage === "requested") {
			// SDK shutdown preserves upstream settled-boundary and worktree exit decisions. A kernel
			// signal also avoids Enter, but skips shutdown()'s owned-worktree planning.
			try { this.#nativeBridge?.requestShutdown(); }
			catch (error) { this.#update({ error: error instanceof Error ? error.message : String(error) }); }
			// A missing/unresponsive bridge goes through the existing explicit native stop decision.
		}
		this.#shutdownProgressAt = Date.now();
		while (this.#pty === pty) {
			try { await this.#resolveWorktreeQuestion(); }
			catch (error) { this.#update({ error: error instanceof Error ? error.message : String(error) }); }
			if (this.#pty !== pty) return;
			if (this.#tsp && !this.#stopWithoutEditor && !exitSent && this.#shutdownStage === "requested") {
				const surfaces = this.#tsp.snapshot().surfaces;
				const overlay = openOverlay(surfaces, true);
				const screen = screenSurface(surfaces);
				// Shutdown must never answer a hook through a second, raw-key route.
				if ((overlay || screen) && !this.#tsp.hasHookDialog()) {
					const identity = overlay ? `${overlay.surface.open.id}:${overlay.node.id}` : screen!.open.id;
					if (escapedOverlay !== identity) { escapedOverlay = identity; this.#writeInput("\x1b"); }
				} else if (!this.#tsp.hasHookDialog() && this.#tsp.availability().available) {
					this.#tspExitSurface = composer(surfaces)?.surface.open.id ?? null;
					try {
						await this.#tsp.submit("/exit");
						exitSent = true;
					} catch (error) {
						if (!(error instanceof TspInputStateError)) throw error;
						this.#tspExitSurface = null;
						// A new overlay or epoch invalidated the queued send. Continue through the
						// existing shutdown deadline and native force-stop decision.
					}
				}
			}
			if (this.#nativeBridge?.snapshot.shutdown === "teardown" && (exitSent || !(this.#tsp?.availability().available))) {
				this.#shutdownProgress("teardown");
			}
			if (this.#confirmingWorktree) this.#shutdownProgressAt = Date.now();
			const deadline = this.#shutdownStage === "requested" ? STOP_GRACE_MS : STOP_PROGRESS_MS;
			if (!this.#confirmingWorktree && Date.now() - this.#shutdownProgressAt >= deadline) {
				// Neither room closure nor a timeout proves worktree removal is finished. There
				// is deliberately no automatic kill, including after the semantic UI stops.
				if (await this.#offerShutdownEscape(pty)) return;
				this.#shutdownProgressAt = Date.now();
			}
			await Promise.race([this.#exited, sleep(100)]);
		}
	}

	async #drainApplicationInput(pty: IPty): Promise<boolean> {
		const tail = this.#inputTail;
		let drained = false;
		void tail.then(() => { drained = true; });
		await Promise.resolve();
		let progressAt = Date.now();
		while (!drained && this.#pty === pty) {
			if (this.#confirmingWorktree) progressAt = Date.now();
			if (!this.#confirmingWorktree && Date.now() - progressAt >= STOP_GRACE_MS) {
				if (await this.#offerShutdownEscape(pty)) return false;
				progressAt = Date.now();
			}
			await Promise.race([tail, this.#exited, sleep(100)]);
		}
		return drained && this.#pty === pty;
	}

	/** Returns true only after natural exit or the user's explicit, confirmed force-stop. */
	async #offerShutdownEscape(pty: IPty): Promise<boolean> {
		let response: number;
		({ response } = await this.#messageBox({
			type: "warning",
			message: hostLabels.shutdownTitle,
			detail: `${this.state.cwd}\n\n${hostLabels.shutdownStages[this.#shutdownStage]}`,
			buttons: [hostLabels.keepWaiting, hostLabels.stopNow],
			defaultId: 0,
			cancelId: 0,
			noLink: true,
		}));
		if (this.#pty !== pty) return true;
		if (response !== 1) return false;
		pty.kill();
		const exited = await Promise.race([this.#exited.then(() => true), sleep(STOP_GRACE_MS, false)]);
		if (!exited) throw new Error(hostLabels.stopUnconfirmed);
		return true;
	}

	async #messageBox(options: MessageBoxOptions): Promise<MessageBoxReturnValue> {
		const abort = new AbortController();
		let settled = false;
		const exited = this.#exited.then(() => {
			if (!settled) abort.abort();
			return { response: options.cancelId ?? 0, checkboxChecked: false };
		});
		// A parent keeps macOS message boxes asynchronous and allows exit to dismiss them.
		const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find(window => !window.isDestroyed());
		try {
			const pending = parent
				? dialog.showMessageBox(parent, { ...options, signal: abort.signal })
				: dialog.showMessageBox({ ...options, signal: abort.signal });
			return await Promise.race([pending, exited]);
		} finally {
			settled = true;
			abort.abort();
		}
	}

	#shutdownProgress(stage: ShutdownStage): void {
		const order: ShutdownStage[] = ["requested", "acknowledged", "teardown", "cleanup"];
		if (order.indexOf(stage) <= order.indexOf(this.#shutdownStage)) return;
		this.#shutdownStage = stage;
		this.#shutdownProgressAt = Date.now();
	}

	async #resolveLink(roomId: string): Promise<void> {
		this.#linkRetryAbort?.abort();
		const abort = new AbortController();
		this.#linkRetryAbort = abort;
		this.#roomId = roomId;
		this.#linkAttempts = 0;
		const current = () => !abort.signal.aborted && !this.#ended && this.#roomId === roomId
			&& this.#relay.hasRoom(roomId) && this.state.phase !== "exited";
		const ruledOut = new Set<string>();
		const extraPids = (): readonly number[] | undefined => {
			const reportedPid = this.#nativeBridge?.snapshot.pid;
			return typeof reportedPid === "number" && reportedPid !== this.#pty?.pid ? [reportedPid] : undefined;
		};
		let retryMs = LINK_RETRY_SLOW_MS;
		try {
			while (current()) {
				this.#linkAttempts++;
				try {
					const knownExtraPids = extraPids();
					// Happy path: direct two-connection NDJSON lookup against ~/.omp/run/collab-hosts (0 CLI spawns).
					let found: { host: z.infer<typeof CollabHost>; link: string } | null = await discoverCollabRoomHost({
						pid: this.#pty?.pid,
						extraPids: knownExtraPids,
						spawnedAt: this.#spawnedAt,
						relayUrl: this.#relay.url,
						roomId,
						ruledOut,
						env: this.#hostEnv,
					});
					if (!current()) return;
					if (!found) {
						const registry = CollabHosts.parse(await runOmpJson(["collab", "list", "--json"]));
						const hosts = registry.hosts.flatMap(entry => {
							const result = CollabHost.safeParse(entry);
							return result.success ? [result.data] : [];
						});
						if (!current()) return;
						found = await findRoomHost(hosts, {
							pid: this.#pty?.pid,
							extraPids: knownExtraPids,
							spawnedAt: this.#spawnedAt,
							relayUrl: this.#relay.url,
							roomId,
							ruledOut,
							linkFor: async (instanceId: string) => CollabLink.parse(await runOmpJson(["collab", "link", instanceId, "--json"])).url,
						});
					}
					if (found) {
						const { host, link } = found;
						if (!current()) return;
						const sessionFile = host.sessionId ? await findSessionFile(host.sessionId) : null;
						if (!current()) return;
						const recovery = this.#tspRoomRecovery;
						this.#tspRoomRecovery = null;
						this.#collabIdentity = { instanceId: host.instanceId, pid: host.pid, sessionId: host.sessionId };
						this.#latestScheduledSnapshot = null;
						this.#nativeBridge?.beginGeneration(this.state.generation + 1);
						this.#update({
							phase: "live",
							link,
							generation: this.state.generation + 1,
							processStartedAt: host.startedAt,
							sessionId: host.sessionId,
							cwd: host.cwd,
							sessionFile: sessionFile ?? this.state.sessionFile,
							scheduledPrompts: undefined,
							scheduledPromptsTotal: undefined,
							error: null,
						});
						if (recovery && recovery.instanceId === host.instanceId && recovery.pid === host.pid
							&& recovery.sessionId === host.sessionId && recovery.epoch === this.#tsp?.snapshot().epoch) {
							this.#refreshTspRoom(recovery.sessionId, recovery.epoch, current);
						}
						writeDiagnostic({ event: "collab-room", chatId: this.id, state: "attached", attempts: this.#linkAttempts });
						return;
					}
				} catch {}
				if (!current()) return;
				if (this.#linkAttempts < LINK_RETRY_LIMIT) {
					await sleep(LINK_RETRY_MS, undefined, { signal: abort.signal });
				} else {
					if (this.#linkAttempts === LINK_RETRY_LIMIT) {
						this.#update({ error: "Could not connect to omp's live session." });
						writeDiagnostic({ event: "collab-room", chatId: this.id, state: "attach-retrying", attempts: this.#linkAttempts });
					}
					await sleep(retryMs, undefined, { signal: abort.signal });
					retryMs = Math.min(retryMs * 2, LINK_RETRY_MAX_MS);
				}
			}
		} catch (error) {
			if (!abort.signal.aborted) throw error;
		} finally {
			if (this.#linkRetryAbort === abort) this.#linkRetryAbort = null;
		}
	}

	#openRoom(roomId: string): void {
		if (this.#ended || this.state.phase === "exited") return;
		this.#hadCollabRoom = true;
		if (this.#tsp) this.#publishTsp();
		this.#runStartedAt = Date.now();
		this.#finishStartup();
		void this.#resolveLink(roomId);
	}

	#onRoomClosed(roomId: string): void {
		if (this.#successorRoomId === roomId) this.#successorRoomId = null;
		if (this.#roomId !== roomId) return;
		const identity = this.#collabIdentity;
		const semantic = this.tspSnapshot();
		this.#cancelTspRecovery();
		this.#tspRoomRecovery = identity?.sessionId && identity.sessionId === this.state.sessionId && semantic?.lifecycle === "live"
			? { ...identity, sessionId: identity.sessionId, epoch: semantic.epoch } : null;
		this.#roomId = null;
		this.#verifiedSessionFile = null;
		this.#linkRetryAbort?.abort();
		writeDiagnostic({ event: "collab-room", chatId: this.id, state: "closed", attempts: this.#linkAttempts });
		if (this.state.phase !== "exited") this.#update({ phase: "restarting", link: null });
		const successor = this.#successorRoomId;
		this.#successorRoomId = null;
		if (successor && this.#relay.hasRoom(successor)) this.#openRoom(successor);
	}

	#scheduledPromptsPatch(next: NonNullable<HostState["scheduledPrompts"]>, nextTotal: number): Partial<HostState> {
		const previous = this.state.scheduledPrompts;
		const unchanged = previous !== undefined
			&& this.state.scheduledPromptsTotal === nextTotal
			&& previous.length === next.length
			&& previous.every((item, index) => {
				const other = next[index]!;
				return item.id === other.id && item.text === other.text && item.dueAt === other.dueAt && item.createdAt === other.createdAt;
			});
		return unchanged ? {} : { scheduledPrompts: next, scheduledPromptsTotal: nextTotal };
	}

	async #pollFocus(): Promise<void> {
		if (!this.#pty || !this.#tsp || this.state.phase === "exited" || this.#polling) return;
		this.#polling = true;
		try {
			this.#tspAppearanceChanged();
			const generation = this.state.generation;
			const location = this.#nativeBridge?.snapshot.location;
			if (location) {
				// omp allocates a path before its first durable write. Empty launches must not become
				// restorable tabs merely because the extension knows that future filename. Cache only
				// positive exists checks per exact path so unwritten paths always re-stat until written.
				if (location.sessionId !== this.state.sessionId) this.#verifiedSessionFile = null;
				let sessionFile: string | null = null;
				if (location.sessionFile) {
					if (this.#verifiedSessionFile === location.sessionFile) {
						sessionFile = location.sessionFile;
					} else {
						this.#verifiedSessionFile = null;
						const exists = await stat(location.sessionFile).then(info => info.isFile(), () => false);
						if (this.#ended || this.state.generation !== generation) return;
						if (exists) {
							this.#verifiedSessionFile = location.sessionFile;
							sessionFile = location.sessionFile;
						}
					}
				} else {
					this.#verifiedSessionFile = null;
				}
				if (this.#ended || this.state.generation !== generation) return;
				const latestLocation = this.#nativeBridge?.snapshot.location;
				const locationUnchanged = latestLocation?.cwd === location.cwd
					&& latestLocation.sessionFile === location.sessionFile
					&& latestLocation.sessionId === location.sessionId;
				if (locationUnchanged) {
					const sessionChanged = location.sessionId !== this.state.sessionId;
					if (location.cwd !== this.state.cwd || sessionFile !== this.state.sessionFile || sessionChanged) {
						const patch: Partial<HostState> = { cwd: location.cwd, sessionFile, sessionId: location.sessionId };
						if (sessionChanged) {
							const pending = this.#latestScheduledSnapshot;
							if (pending && pending.generation === this.state.generation && pending.sessionId === location.sessionId) {
								Object.assign(patch, this.#scheduledPromptsPatch(pending.prompts, pending.total));
							} else {
								patch.scheduledPrompts = undefined;
								patch.scheduledPromptsTotal = undefined;
							}
						}
						this.#update(patch);
					}
				}
			}
			const historyFile = this.#nativeBridge?.snapshot.historyDbPath;
			if (this.state.sessionId && historyFile) {
				const identity = `${historyFile}\0${this.state.sessionId}`;
				const startup = (this.state.notices ?? []).filter(notice => notice.kind === "startup");
				if (this.#recapIdentity !== identity) {
					this.#recapIdentity = identity;
					this.#update({ notices: startup });
				}
				const recaps = readSessionRecaps(historyFile, this.state.sessionId);
				// A locked or temporarily unreadable store leaves the last successful journal visible.
				if (recaps !== null) {
					const notices = [...startup, ...recaps];
					if (!noticesEqual(this.state.notices, notices)) this.#update({ notices });
				}
			}
		} catch (error) {
			this.#update({ error: error instanceof Error ? error.message : String(error) });
		} finally { this.#polling = false; }
	}

	async #onExit(exitCode: number, signal?: number): Promise<void> {
		this.#ended = true;
		this.#latestScheduledSnapshot = null;
		this.#cancelTspRecovery();
		this.#linkRetryAbort?.abort();
		writeDiagnostic({ event: "host-exit", chatId: this.id, transport: "tsp", exitCode, signal: signal ?? null, uptimeMs: Math.max(0, Date.now() - this.#spawnedAt) });
		const pty = this.#pty;
		clearTimeout(this.#tspHandshakeTimer ?? undefined);
		this.#tspHandshakeTimer = null;
		this.#tspSurfaceGenerations.clear();
		this.#tspStream?.end();
		this.#tspStartup?.end();
		this.#roomId = null;
		if (!this.#startupComplete) this.#rememberStartupDiagnostic();
		const exitReason = exitCode !== 0 && !this.#startupComplete ? this.#lastExitReason : null;
		const resumeFileMissing = exitReason !== null && this.#startupResumeFileMissing;
		const restoreAvailable = exitCode !== 0 && !resumeFileMissing && await crashedWithoutExit(this.state.sessionFile, this.#runStartedAt);
		this.#pty = null;
		this.#update({ phase: "exited", exitCode, exitReason, resumeFileMissing, restoreAvailable, programStatus: null, link: null, scheduledPrompts: [], scheduledPromptsTotal: 0 });
		const released = pty && process.platform === "win32" ? releaseWindowsConpty(pty).catch(error => {
			const reason = error instanceof Error ? error.message : String(error);
			this.#update({ error: `Could not release omp's Windows terminal resources: ${reason}` });
			console.error("[visual-omp] Windows terminal resource cleanup failed:", error);
		}) : undefined;
		this.#markExited();
		try { await this.#cleanup(); }
		finally {
			await released;
			if (hosts.get(this.id) === this) scheduleExitedHostEviction(this.id);
		}
	}

	#finishStartup(): void {
		this.#startupComplete = true;
		this.#lastExitReason = null;
		this.#startupResumeFileMissing = false;
		this.#tspStartup = null;
	}

	/** Keep recognized startup diagnostics from non-TSP startup bytes before a surface opens. */
	#rememberStartupDiagnostic(): void {
		const diagnostic = this.#tspStartup?.diagnostic(this.#options.resumeFile);
		if (diagnostic) {
			this.#lastExitReason = diagnostic.text;
			this.#startupResumeFileMissing = diagnostic.resumeFileMissing;
		}
	}

	async #cleanup(): Promise<void> {
		this.#ended = true;
		this.#latestScheduledSnapshot = null;
		this.#linkRetryAbort?.abort();
		clearTimeout(this.#tspHandshakeTimer ?? undefined);
		this.#tspHandshakeTimer = null;
		clearTimeout(this.#tspPublishTimer ?? undefined);
		this.#tspPublishTimer = null;
		clearInterval(this.#focusTimer ?? undefined);
		this.#focusTimer = null;
		this.#verifiedSessionFile = null;
		this.#terminalScanner.reset();
		this.#surfaceHookCache.clear();
		this.#tspFactCache = null;
		this.#btwHistory?.close();
		if (this.#tsp) nativeTheme.removeListener("updated", this.#tspAppearanceChanged);
		this.#relay.stop();
		await this.#nativeBridge?.close();
		this.#nativeBridge = null;
		if (this.#privateDir) await rm(this.#privateDir, { recursive: true, force: true });
		this.#privateDir = null;
	}

	#update(patch: Partial<HostState>): void {
		const previousGeneration = this.state.generation;
		if (patch.sessionId !== undefined && patch.sessionId !== this.state.sessionId) {
			this.#cancelTspRecovery();
			// Resume, /new and branch give this chat another session: its own point replaces the previous one.
			if (this.#overlayPath) {
				void this.#compaction.identify(patch.sessionId).catch((error: unknown) => {
					console.warn("[visual-omp] Could not apply the chat's compaction point:", error instanceof Error ? error.message : String(error));
				});
			}
		}
		if (patch.phase === "exited" || patch.phase === "restarting" || patch.generation !== undefined && patch.generation !== previousGeneration
			|| patch.sessionId !== undefined && patch.sessionId !== this.state.sessionId) {
			this.#verifiedSessionFile = null;
			for (const id of this.#promptSubmissions.keys()) this.#nativeBridge?.forgetPrompt(id);
			this.#promptSubmissions.clear();
			patch.promptFailures = [];
		} else if (patch.sessionFile !== undefined && patch.sessionFile !== this.#verifiedSessionFile) {
			this.#verifiedSessionFile = null;
		}
		if (this.#tsp && patch.phase === "restarting") this.#tspSurfaceGenerations.clear();
		if (this.#tsp && patch.generation !== undefined && patch.generation !== previousGeneration) {
			if (previousGeneration === 0) {
				for (const surface of this.#tsp.snapshot().surfaces) if (surface.sequence > 0) this.#tspSurfaceGenerations.set(surface.open.id, patch.generation);
			} else this.#tspSurfaceGenerations.clear();
		}
		this.state = { ...this.state, ...patch };
		broadcast("host:state", this.state);
		for (const listener of hostStateListeners) listener(this.state);
		if (this.#tsp && (patch.generation !== undefined || patch.phase !== undefined || patch.sessionFile !== undefined)) this.#publishTsp();
	}
}

function noticesEqual(a: readonly HostNotice[] | undefined, b: readonly HostNotice[]): boolean {
	if (!a || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const left = a[i]!;
		const right = b[i]!;
		if (left.id !== right.id || left.kind !== right.kind || left.text !== right.text || left.timestamp !== right.timestamp) return false;
	}
	return true;
}

let compactionStore: ChatCompactionStore | null = null;
/** Per-chat compaction points in the app's profile, shared by every chat. */
function chatCompactionStore(): ChatCompactionStore {
	compactionStore ??= createChatCompactionStore(join(app.getPath("userData"), "chat-compaction.json"));
	return compactionStore;
}

const EXITED_HOST_EVICT_MS = 60_000;
const hosts = new Map<string, SessionHost>();
const exitedHostTimers = new Map<string, ReturnType<typeof setTimeout>>();
const hostStateListeners = new Set<(state: HostState) => void>();
const resyncListeners = new Set<(hostId: string) => void>();
let hostsVisible = true;

function evictHost(hostId: string): void {
	const timer = exitedHostTimers.get(hostId);
	if (timer) {
		clearTimeout(timer);
		exitedHostTimers.delete(hostId);
	}
	hosts.delete(hostId);
}

function scheduleExitedHostEviction(hostId: string): void {
	const existing = exitedHostTimers.get(hostId);
	if (existing) clearTimeout(existing);
	const timer = setTimeout(() => {
		exitedHostTimers.delete(hostId);
		if (hosts.get(hostId)?.state.phase === "exited") {
			hosts.delete(hostId);
		}
	}, EXITED_HOST_EVICT_MS);
	timer.unref?.();
	exitedHostTimers.set(hostId, timer);
}

/** Adjust focus polling across all running hosts when the app window hides or becomes visible. */
export function setHostsVisible(visible: boolean): void {
	if (hostsVisible === visible) return;
	hostsVisible = visible;
	for (const host of hosts.values()) host.setVisible(visible);
}

/** Hears each chat whose window connection was dropped for falling behind and has to resync. */
export function onCollabResync(listener: (hostId: string) => void): () => void {
	resyncListeners.add(listener);
	return () => resyncListeners.delete(listener);
}

/** The bytes waiting to reach the window, per running chat with any waiting. */
export function hostBacklogs(): Map<string, number> {
	const backlogs = new Map<string, number>();
	for (const host of hosts.values()) {
		const bytes = host.guestBacklogBytes();
		if (bytes > 0) backlogs.set(host.id, bytes);
	}
	return backlogs;
}

/** Main-process lifecycle observers, including live sharing across room rotations. */
export function onHostState(listener: (state: HostState) => void): () => void {
	hostStateListeners.add(listener);
	return () => hostStateListeners.delete(listener);
}

// A new chat's session file appears after omp writes its first entry; keep host state current.
// Directory rename/delete events also invalidate the positive-only stat(sessionFile) cache.
onSessionsChanged(info => {
	for (const host of hosts.values()) {
		if (info?.hasRename) host.invalidateVerifiedSessionFile();
		void host.refreshSessionFile();
	}
});

export async function startHost(options: HostStartOptions): Promise<HostState> {
	if (hasActiveWorktreeRemovals()) {
		const cwdKeys = await resolveWorktreeKeys(options.cwd);
		assertWorktreeNotRemoving(cwdKeys);
	}
	if (options.resumeFile) {
		for (const [id, existing] of hosts) {
			if (existing.state.phase === "exited" && existing.state.sessionFile === options.resumeFile) {
				evictHost(id);
			}
		}
	}
	const host = new SessionHost(options);
	hosts.set(host.id, host);
	try {
		await host.start();
	} catch (error) {
		evictHost(host.id);
		throw error;
	}
	if (host.state.phase === "exited") {
		evictHost(host.id);
	}
	return host.state;
}

export function getHost(hostId: string): SessionHost {
	const host = hosts.get(hostId);
	if (!host) throw new Error(`no omp session ${hostId}`);
	return host;
}

export function listHosts(): HostState[] {
	return [...hosts.values()].map(host => host.state);
}

export async function stopHost(hostId: string, mode?: HostStopMode): Promise<void> {
	const timer = exitedHostTimers.get(hostId);
	if (timer) {
		clearTimeout(timer);
		exitedHostTimers.delete(hostId);
	}
	const host = hosts.get(hostId);
	if (!host) return;
	await host.stop(mode);
	evictHost(hostId);
}

export async function stopAllHosts(): Promise<void> {
	await Promise.all([...hosts.keys()].map(hostId => stopHost(hostId)));
}
