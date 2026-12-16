/**
 * SessionHost: one hidden omp process per chat using the Tern Surface Protocol (TSP).
 *
 * omp runs in a node-pty with a per-session `--config` overlay that makes it host a collab room on
 * a private loopback relay. When the room opens, the control link is resolved and handed to the
 * renderer's guest client, while semantic UI and input travel over TSP via focused collaborators.
 * See docs/ARCHITECTURE.md.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type IPty, spawn } from "node-pty";
import { stringify } from "yaml";
import { app } from "electron";
import type { HostStartOptions, HostState, HostStopMode } from "@shared/ipc";
import type { BtwInputScope, BtwState, BtwTopicRef } from "../../shared/contracts/btw";
import type { TspComposerFacts, TspHostSnapshot } from "@shared/tsp-host";
import { ptyEnv, userEnv } from "../env";
import { broadcast } from "../ipc";
import { createChatCompactionStore, type ChatCompactionStore } from "../services/chat-compaction";
import { writeDiagnostic } from "../services/diagnostics/events";
import { ChatCompactionOverlay, resumeSessionId } from "./chat-compaction-overlay";
import { parseProgramStatus } from "./host-observations";
import { HostInputController, type EditorInputTransaction } from "./host-input";
import {
	getHost,
	hostBacklogs,
	isHostsVisible,
	listHosts,
	notifyCollabResync,
	notifyHostState,
	onCollabResync,
	onHostExited,
	onHostState,
	setHostsVisible,
	startRegisteredHost,
	stopAllHosts,
	stopHost,
} from "./host-registry";
import { HostRoomController } from "./host-room";
import { SessionScope } from "./host-scope";
import { ShutdownCoordinator } from "./host-shutdown";
import { PromptSubmissionTracker } from "./host-submissions";
import { HostTspController, TSP_NEGOTIATION_MS } from "./host-tsp";
import { crashedWithoutExit } from "./host-observations";
import { ompPath } from "./locate";
import { createNativeBridge, type NativeBridge } from "./native-bridge";
import { ompStartError } from "./refused";
import { LoopbackRelay } from "./relay";
import type { BtwOperation } from "./tsp/btw-driver";
import { TerminalScanner } from "./tsp/terminal-scanner";
import { releaseWindowsConpty } from "./windows-pty-cleanup";

export { getHost, hostBacklogs, listHosts, onCollabResync, onHostState, setHostsVisible, stopAllHosts, stopHost, type EditorInputTransaction };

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
	#hostEnv: NodeJS.ProcessEnv | undefined;
	#ended = false;
	#spawnedAt = 0;
	#runStartedAt = 0;
	#exited: Promise<void>;
	#markExited: () => void;
	#nativeBridge: NativeBridge | null = null;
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
	readonly #scope: SessionScope;
	readonly #submissions: PromptSubmissionTracker;
	readonly #shutdown: ShutdownCoordinator;
	readonly #room: HostRoomController;
	readonly #tsp: HostTspController;
	readonly #input: HostInputController;
	state: HostState;

	constructor(options: HostStartOptions) {
		this.#options = options;
		this.#cols = options.cols ?? 120;
		this.#rows = options.rows ?? 36;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#exited = promise;
		this.#markExited = resolve;

		this.#scope = new SessionScope({
			isClosing: () => this.#shutdown.closing,
			hasPty: () => this.#pty !== null,
			hasWorktreeDecision: () => this.#shutdown.hasWorktreeDecision,
			state: () => this.state,
			getTsp: () => this.#tsp.session,
			lifecycle: () => this.#tsp.tspSnapshot()?.lifecycle,
		});
		this.#tsp = new HostTspController({
			hostId: this.id,
			scope: this.#scope,
			state: () => this.state,
			isClosing: () => this.#shutdown.closing,
			hadCollabRoom: () => this.#room.hadCollabRoom,
			clearRoomRecovery: () => this.#room.clearRoomRecovery(),
			getRunStartedAt: () => this.#runStartedAt,
			getEditorRestoreView: () => this.#input.editorRestoreView,
			writeInput: data => this.#pty?.write(data),
			onTerminalData: data => this.#terminalScanner.push(data),
			updateState: patch => this.#update(patch),
			patchPublishedFields: fields => {
				this.state = { ...this.state, ...fields };
				broadcast("host:state", this.state);
			},
			onShutdownTspUpdate: (reason, surface, closingNotice) => this.#shutdown.onTspUpdate(reason, surface, closingNotice),
			onPromptRevisionTick: () => this.#submissions.bumpRevision(),
		});
		this.#submissions = new PromptSubmissionTracker({
			scope: this.#scope,
			isClosing: () => this.#shutdown.closing,
			state: () => this.state,
			getTsp: () => this.#tsp.session,
			getNativeBridge: () => this.#nativeBridge,
			composerFacts: () => this.#tsp.composerFacts(),
			onStopWithoutEditor: () => this.#shutdown.markStopWithoutEditor(),
			onPromptFailures: promptFailures => this.#update({ promptFailures }),
		});
		this.#shutdown = new ShutdownCoordinator({
			hostId: this.id,
			getPty: () => this.#pty,
			exitedPromise: () => this.#exited,
			isEnded: () => this.#ended,
			state: () => this.state,
			getTsp: () => this.#tsp.session,
			questions: this.#tsp.questions,
			getNativeBridge: () => this.#nativeBridge,
			inputTail: () => this.#scope.inputTail,
			writeInput: data => this.#pty?.write(data),
			publishTsp: () => this.#tsp.publish(),
			isVisible: () => this.#room.visible,
			stopFocusTimer: () => this.#room.stopFocusTimer(),
			pollFocusNow: () => this.#room.pollFocus(),
			onError: error => this.#update({ error }),
		});
		this.#room = new HostRoomController({
			hostId: this.id,
			relay: this.#relay,
			state: () => this.state,
			hasPty: () => this.#pty !== null,
			hasTsp: () => this.#tsp.session !== null,
			isEnded: () => this.#ended,
			isClosing: () => this.#shutdown.closing,
			getSpawnedAt: () => this.#spawnedAt,
			getHostEnv: () => this.#hostEnv,
			getNativeBridge: () => this.#nativeBridge,
			getTspEpoch: () => this.#tsp.session?.snapshot().epoch,
			tspSnapshot: () => this.#tsp.tspSnapshot(),
			update: patch => this.#update(patch),
			onRoomOpening: () => {
				if (this.#tsp.session) this.#tsp.publish();
				this.#runStartedAt = Date.now();
				this.#tsp.finishStartup();
			},
			onCancelTspRecovery: () => this.#tsp.cancelRecovery(),
			onRefreshTspRoom: (sessionId, epoch, current) => this.#tsp.refreshRoom(sessionId, epoch, current),
			onAppearanceTick: () => this.#tsp.appearanceTick(),
		});
		this.#input = new HostInputController({
			hostId: this.id,
			scope: this.#scope,
			tsp: this.#tsp,
			submissions: this.#submissions,
			shutdown: this.#shutdown,
			compaction: this.#compaction,
			state: () => this.state,
			writeInput: data => this.#pty?.write(data),
			cancelQuestion: (generation, input, epoch) => this.tspAnswer(generation, input, epoch),
			finishStartup: () => this.#tsp.finishStartup(),
		});
		this.#terminalScanner = new TerminalScanner({
			onOsc7501: body => {
				const programStatus = parseProgramStatus(body);
				if (programStatus !== undefined) this.#update({ programStatus });
				if (programStatus === null) this.#shutdown.onOscProgramStatusNull();
			},
			onTerminalReply: reply => this.#tsp.session?.terminalReply(reply),
		});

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
				onHostOpen: roomId => this.#room.onHostOpen(roomId),
				onHostClose: roomId => this.#room.onHostClose(roomId),
				onGuestDropped: (_roomId, behindBytes) => {
					writeDiagnostic({ event: "collab-resync", chatId: this.id, behindBytes });
					notifyCollabResync(this.id);
				},
			};
			// Owner-only directory for this host's config overlay and native bridge extension.
			this.#privateDir = await mkdtemp(join(tmpdir(), "vomp-"));
			this.#nativeBridge = await createNativeBridge(this.id, this.#privateDir);
			this.#nativeBridge.onPromptInput = id => this.#submissions.onPromptInput(id);
			// The version and scheduled prompts omp's own extension reports. A restarted omp keeps the earlier version until it reports.
			this.#nativeBridge.onSnapshot = snapshot => this.#room.onBridgeSnapshot(snapshot);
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
			// omp 19.5.1 lets TERN_TSP override TERM_PROGRAM and PI_TUI_NATIVE in both directions.
			for (const key of Object.keys(childEnv)) if (key.toLowerCase() === "tern_tsp") delete childEnv[key];
			delete childEnv.PI_TUI_NATIVE;

			this.#tsp.start(this.#cols);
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
			this.#pty.onData(data => this.#tsp.onPtyData(data, this.#spawnedAt));
			this.#pty.onExit(({ exitCode, signal }) => void this.#onExit(exitCode, signal));
			this.#tsp.armHandshake(TSP_NEGOTIATION_MS, false);
			this.#update({ phase: "connecting", pid: this.#pty.pid });
			this.#room.initVisible(isHostsVisible());
			this.#room.armFocusTimer();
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

	setCompactAt(generation: number, sessionId: string, tokens: number | null): Promise<void> {
		if (generation !== this.state.generation || sessionId !== this.state.sessionId) {
			return Promise.reject(new Error("The chat changed before its compaction point could be saved."));
		}
		return this.#compaction.set(sessionId, tokens);
	}

	tspQuestions(input: unknown): void { this.#tsp.tspQuestions(input); }
	composerFacts(): TspComposerFacts { return this.#tsp.composerFacts(); }
	tspSnapshot(): TspHostSnapshot | null { return this.#tsp.tspSnapshot(); }
	publishedTspSnapshot(): TspHostSnapshot | null { return this.#tsp.publishedTspSnapshot(); }
	btwList(): Promise<BtwState> { return this.#tsp.btwList(); }
	btwAction(operation: BtwOperation, text = "", topic?: BtwTopicRef | null, scope?: BtwInputScope): Promise<void> {
		return this.#tsp.btwAction(operation, text, topic, scope);
	}
	prepareRestart(generation: number, epoch?: number): Promise<boolean> { return this.#input.prepareRestart(generation, epoch); }
	tspEvent(generation: number, input: unknown, epoch?: number): Promise<void> { return this.#input.tspEvent(generation, input, epoch); }
	tspAdvisor(generation: number, input: unknown, epoch: number): Promise<void> { return this.#input.tspAdvisor(generation, input, epoch); }
	tspTreeActivate(generation: number, epoch: number, surfaceId: string, selectorId: string, entryId: string): Promise<void> {
		return this.#input.tspTreeActivate(generation, epoch, surfaceId, selectorId, entryId);
	}
	tspAnswer(generation: number, input: unknown, epoch: number): Promise<void> { return this.#input.tspAnswer(generation, input, epoch); }
	submit(text: string, mode: "steer" | "followUp" = "steer", imagePaths?: string, submissionId?: string): Promise<void> {
		return this.#input.submit(text, mode, imagePaths, submissionId);
	}
	acknowledgeSubmission(id: string): void { this.#submissions.acknowledge(id); }
	paste(text: string): Promise<void> { return this.#input.paste(text); }
	setEditorTransferBlocked(reason: string | null): void { this.#input.setEditorTransferBlocked(reason); }
	withEditorInput<T>(operation: (input: EditorInputTransaction) => Promise<T>): Promise<T> { return this.#input.withEditorInput(operation); }
	takeEditorRestore(generation: number, epoch: number, surfaceId: string, editorId: string, text: string): Promise<void> {
		return this.#input.takeEditorRestore(generation, epoch, surfaceId, editorId, text);
	}
	ackEditorRestore(id: string): void { this.#input.ackEditorRestore(id); }
	retryEditorRestore(id: string): Promise<void> { return this.#input.retryEditorRestore(id); }
	keys(keys: string, generation?: number, epoch?: number): Promise<void> { return this.#input.keys(keys, generation, epoch); }
	guestBacklogBytes(): number { return this.#relay.guestBacklogBytes(); }
	refreshSessionFile(): Promise<void> { return this.#room.refreshSessionFile(); }
	tspResize(cols: number): Promise<void> { return this.#tsp.resize(cols); }
	invalidateVerifiedSessionFile(): void { this.#room.invalidateVerifiedSessionFile(); }
	setVisible(visible: boolean): void { this.#room.setVisible(visible); }
	stop(mode: HostStopMode = "normal"): Promise<void> { return this.#shutdown.stop(mode); }

	async #onExit(exitCode: number, signal?: number): Promise<void> {
		this.#ended = true;
		this.#tsp.cancelRecovery();
		this.#room.clearOnExit();
		writeDiagnostic({ event: "host-exit", chatId: this.id, transport: "tsp", exitCode, signal: signal ?? null, uptimeMs: Math.max(0, Date.now() - this.#spawnedAt) });
		const pty = this.#pty;
		this.#tsp.onExitCleanup();
		if (!this.#tsp.startupComplete) this.#tsp.rememberStartupDiagnostic(this.#options.resumeFile);
		const { exitReason: rawReason, resumeFileMissing: rawMissing } = this.#tsp.startupExitInfo;
		const exitReason = exitCode !== 0 && !this.#tsp.startupComplete ? rawReason : null;
		const resumeFileMissing = exitReason !== null && rawMissing;
		const restoreAvailable = exitCode !== 0 && !resumeFileMissing && (await crashedWithoutExit(this.state.sessionFile, this.#runStartedAt));
		this.#pty = null;
		this.#update({ phase: "exited", exitCode, exitReason, resumeFileMissing, restoreAvailable, programStatus: null, link: null, scheduledPrompts: [], scheduledPromptsTotal: 0 });
		const released =
			pty && process.platform === "win32"
				? releaseWindowsConpty(pty).catch(error => {
						const reason = error instanceof Error ? error.message : String(error);
						this.#update({ error: `Could not release omp's Windows terminal resources: ${reason}` });
						console.error("[visual-omp] Windows terminal resource cleanup failed:", error);
					})
				: undefined;
		this.#markExited();
		try {
			await this.#cleanup();
		} finally {
			await released;
			onHostExited(this);
		}
	}

	async #cleanup(): Promise<void> {
		this.#ended = true;
		this.#room.cleanup();
		this.#terminalScanner.reset();
		this.#tsp.dispose();
		this.#relay.stop();
		await this.#nativeBridge?.close();
		this.#nativeBridge = null;
		const privateDir = this.#privateDir;
		this.#privateDir = null;
		if (privateDir) {
			await rm(privateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(error => {
				console.warn("[visual-omp] Could not remove temporary host directory:", error instanceof Error ? error.message : String(error));
			});
		}
	}

	#update(patch: Partial<HostState>): void {
		const previousGeneration = this.state.generation;
		if (patch.sessionId !== undefined && patch.sessionId !== this.state.sessionId) {
			this.#tsp.cancelRecovery();
			// Resume, /new and branch give this chat another session: its own point replaces the previous one.
			if (this.#overlayPath) {
				void this.#compaction.identify(patch.sessionId).catch((error: unknown) => {
					console.warn("[visual-omp] Could not apply the chat's compaction point:", error instanceof Error ? error.message : String(error));
				});
			}
		}
		const resetSession =
			patch.phase === "exited" ||
			patch.phase === "restarting" ||
			(patch.generation !== undefined && patch.generation !== previousGeneration) ||
			(patch.sessionId !== undefined && patch.sessionId !== this.state.sessionId);
		this.#room.onStateWillUpdate(patch, resetSession);
		if (resetSession) patch.promptFailures = this.#submissions.clearAll();
		const tsp = this.#tsp.session;
		if (tsp && patch.phase === "restarting") this.#scope.clearSurfaces();
		if (tsp && patch.generation !== undefined && patch.generation !== previousGeneration) {
			this.#scope.applyGenerationSurfaces(tsp.snapshot().surfaces, previousGeneration, patch.generation);
		}
		this.state = { ...this.state, ...patch };
		broadcast("host:state", this.state);
		notifyHostState(this.state);
		if (this.#tsp.session && (patch.generation !== undefined || patch.phase !== undefined || patch.sessionFile !== undefined)) {
			this.#tsp.publish();
		}
	}
}

let compactionStore: ChatCompactionStore | null = null;
/** Per-chat compaction points in the app's profile, shared by every chat. */
function chatCompactionStore(): ChatCompactionStore {
	compactionStore ??= createChatCompactionStore(join(app.getPath("userData"), "chat-compaction.json"));
	return compactionStore;
}

export function startHost(options: HostStartOptions): Promise<HostState> {
	return startRegisteredHost(options, opts => new SessionHost(opts));
}
