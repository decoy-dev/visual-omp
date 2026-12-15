import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IpcEventMap, IpcInvokeMap } from "@shared/ipc";

const state = vi.hoisted(() => ({
	eager: new Map<string, (...args: unknown[]) => unknown>(),
	withEvent: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
	lazy: [] as Array<{ channels: readonly string[]; load: () => Promise<unknown> }>,
	broadcasts: [] as Array<{ channel: keyof IpcEventMap; payload: unknown }>,
	isPackaged: false,
	sendCrashReports: true as boolean | undefined,
	tourLayout: { activeTabId: "tour-1" } as unknown,
	hosts: [
		{ hostId: "h-1", generation: 1, phase: "live" },
	],
	host: {
		setCompactAt: vi.fn(async () => undefined),
		submit: vi.fn(async () => ({ accepted: true })),
		tspEvent: vi.fn(async () => undefined),
		tspAnswer: vi.fn(async () => undefined),
		tspAdvisor: vi.fn(async () => undefined),
		keys: vi.fn(async () => undefined),
		publishedTspSnapshot: vi.fn(() => null),
		tspResize: vi.fn(async () => undefined),
		tspQuestions: vi.fn(async () => undefined),
		btwList: vi.fn(async () => []),
		btwAction: vi.fn(async () => ({})),
		acknowledgeSubmission: vi.fn(async () => undefined),
		prepareRestart: vi.fn(async () => undefined),
		retryEditorRestore: vi.fn(async () => undefined),
		ackEditorRestore: vi.fn(async () => undefined),
		takeEditorRestore: vi.fn(async () => undefined),
		tspTreeActivate: vi.fn(async () => undefined),
	},
	setHostsVisible: vi.fn(),
	writeDiagnostic: vi.fn(),
	startTerminal: vi.fn(() => "term-1"),
	projectFiles: vi.fn(async () => ["README.md"]),
}));

vi.mock("electron", () => {
	const noop = vi.fn();
	const EventEmitterMock = class {
		on = noop;
		once = noop;
		off = noop;
		removeListener = noop;
	};
	return {
		app: {
			get isPackaged() { return state.isPackaged; },
			isReady: () => true,
			getVersion: () => "0.9.0",
			getPath: (name: string) => `/tmp/vomp-test-${name}`,
			getAppPath: () => "/tmp/vomp-app",
			on: noop,
			once: noop,
			quit: noop,
			relaunch: noop,
			whenReady: async () => undefined,
		},
		BrowserWindow: {
			getFocusedWindow: () => null,
			getAllWindows: () => [],
			fromWebContents: () => ({ id: 42 }),
		},
		clipboard: { write: noop, readText: () => "", writeText: noop },
		ClipboardItem: class {},
		dialog: { showSaveDialog: vi.fn(async () => ({ canceled: true })), showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
		ipcMain: { handle: noop, on: noop, removeHandler: noop },
		nativeImage: { createFromBuffer: () => ({ isEmpty: () => true, toPNG: () => Buffer.alloc(0) }) },
		nativeTheme: new EventEmitterMock(),
		Notification: class {},
		powerMonitor: new EventEmitterMock(),
		powerSaveBlocker: { start: vi.fn(() => 1), stop: vi.fn(), isStarted: vi.fn(() => false) },
		protocol: { handle: noop, registerSchemesAsPrivileged: noop },
		shell: { openExternal: vi.fn(), openPath: vi.fn(), showItemInFolder: vi.fn() },
	};
});

vi.mock("node-pty", () => ({ spawn: vi.fn() }));

vi.mock("./ipc", () => ({
	handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
		state.eager.set(channel, fn);
	},
	handleWithEvent: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
		state.withEvent.set(channel, fn);
	},
	handleLazy: (channels: readonly string[], load: () => Promise<unknown>) => {
		state.lazy.push({ channels, load });
	},
	onBroadcast: vi.fn(),
	broadcast: (channel: keyof IpcEventMap, payload: unknown) => {
		state.broadcasts.push({ channel, payload });
	},
}));

vi.mock("./attention", () => ({ registerAttention: vi.fn(), tagScoopShortcut: vi.fn() }));
vi.mock("./files", () => ({
	listDir: vi.fn(async () => []),
	pathExists: vi.fn(async () => true),
	projectFiles: state.projectFiles,
	usableDirectory: vi.fn(async () => true),
	writeText: vi.fn(async () => undefined),
}));
vi.mock("./fileActions", () => ({ openFile: vi.fn(), showItem: vi.fn() }));
vi.mock("./prefs", () => ({
	flushPrefs: vi.fn(async () => undefined),
	getPrefs: () => ({ sendCrashReports: state.sendCrashReports }),
	setPrefs: vi.fn(async () => ({ sendCrashReports: state.sendCrashReports })),
	setRendererPrefs: vi.fn(async (patch: Record<string, unknown>) => ({ sendCrashReports: state.sendCrashReports, ...patch })),
}));
vi.mock("./omp/host", () => ({
	getHost: () => state.host,
	listHosts: () => state.hosts,
	setHostsVisible: state.setHostsVisible,
	startHost: vi.fn(async () => "h-new"),
	stopHost: vi.fn(async () => undefined),
	onHostState: vi.fn(() => () => {}),
	onCollabResync: vi.fn(() => () => {}),
	hostBacklogs: vi.fn(() => []),
}));
vi.mock("./omp/locate", () => ({ ompStatus: vi.fn(async () => ({ available: true })) }));
vi.mock("./omp/sessions", () => ({
	findSessionFile: vi.fn(async () => null),
	resolveSessionFile: vi.fn(async () => null),
	listProjects: vi.fn(async () => []),
	listSessions: vi.fn(async () => []),
	readPlanFile: vi.fn(async () => null),
	readSessionFile: vi.fn(async () => null),
	readSessionSummary: vi.fn(async () => null),
	recentSessions: vi.fn(async () => []),
	sessionsSnapshot: vi.fn(async () => ({ projects: [], recent: [], byProject: {} })),
	sessionSummary: vi.fn(async () => null),
	sessionFileSize: vi.fn(async () => 0),
	markSessionsDirty: vi.fn(),
	allSessions: vi.fn(async () => []),
	watchSessions: vi.fn(),
	stopWatchingSessions: vi.fn(),
}));
vi.mock("./omp/elsewhere", () => ({ sessionOwnership: vi.fn(async () => new Map()) }));
vi.mock("./omp/follow", () => ({ followSessions: vi.fn() }));
vi.mock("./omp/session-trash", () => ({ trashSessionConversation: vi.fn(async () => undefined) }));
vi.mock("./terminals", () => ({
	killTerminal: vi.fn(),
	resizeTerminal: vi.fn(),
	startTerminal: state.startTerminal,
	writeTerminal: vi.fn(),
}));
vi.mock("./services/approval-default", () => ({ gateHostStart: (_gate: unknown, fn: unknown) => fn }));
vi.mock("./features/config", () => ({
	register: vi.fn(),
	ensureNewUserApproval: vi.fn(),
}));
vi.mock("./features/skills", () => ({
	register: vi.fn(),
	visualProofsReady: vi.fn(),
}));
vi.mock("./services/contextImages", () => ({ contextImageBytes: vi.fn() }));
vi.mock("./services/editors", () => ({ detectEditors: vi.fn(async () => []), openInEditor: vi.fn(async () => undefined) }));
vi.mock("./services/external-url", () => ({ parseSafeExternalUrl: (u: string) => new URL(u) }));
vi.mock("./services/remote-image", () => ({ fetchRemoteImage: vi.fn(async () => "") }));
vi.mock("./services/greeting", () => ({ readCustomGreeting: vi.fn(async () => []) }));
vi.mock("./services/diagnostics/events", () => ({ writeDiagnostic: state.writeDiagnostic }));
vi.mock("./services/diagnostics/log", () => ({ rendererExceptionFingerprint: () => "fp-1", openLogsFolder: vi.fn() }));
vi.mock("./services/diagnostics/testing", () => ({ runDiagnosticTest: vi.fn() }));
vi.mock("./services/release-tour", () => ({ readReleaseTour: () => state.tourLayout }));

import { registerHandlers } from "./handlers";

describe("registerHandlers (A-35)", () => {
	const onQuitDecision = vi.fn();

	beforeEach(() => {
		state.eager.clear();
		state.withEvent.clear();
		state.lazy.length = 0;
		state.isPackaged = false;
		state.sendCrashReports = true;
		state.tourLayout = { activeTabId: "tour-1" };
		onQuitDecision.mockReset();
		state.setHostsVisible.mockReset();
		state.writeDiagnostic.mockReset();
		state.host.setCompactAt.mockClear();
		state.host.tspEvent.mockClear();
		state.host.tspAnswer.mockClear();
		state.host.tspAdvisor.mockClear();
		registerHandlers(onQuitDecision);
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	it("registers core eager channels and lazy feature module channel groups", () => {
		for (const channel of [
			"app:info",
			"app:greeting",
			"app:prefs:get",
			"app:prefs:set",
			"app:rendererError",
			"app:confirmQuit",
			"sessions:projects",
			"host:start",
			"host:submit",
			"host:setCompactAt",
			"host:tsp-event",
			"host:tsp-answer",
			"host:tsp-advisor",
			"term:kill",
			"fs:files",
		] satisfies Array<keyof IpcInvokeMap>) {
			expect(state.eager.has(channel), `missing eager handler ${channel}`).toBe(true);
		}
		for (const channel of ["app:visibility", "app:diagnosticsTest", "term:start"]) {
			expect(state.withEvent.has(channel), `missing event handler ${channel}`).toBe(true);
		}
		const lazyChannels = new Set(state.lazy.flatMap(entry => entry.channels));
		for (const channel of [
			"advisor:read",
			"agents:list",
			"mcp:list",
			"memory:status",
			"plugins:list",
			"share:link",
			"usage:limits",
			"workspace:checkRemote",
		]) {
			expect(lazyChannels.has(channel), `missing lazy handler ${channel}`).toBe(true);
		}
	});

	it("requires an integer protocol epoch on TSP write handlers and forwards valid calls", async () => {
		const tspEvent = state.eager.get("host:tsp-event")!;
		const tspAnswer = state.eager.get("host:tsp-answer")!;
		const tspAdvisor = state.eager.get("host:tsp-advisor")!;

		expect(() => tspEvent("h-1", 1, { ev: "action", sf: "sf", id: "n", act: "ok" }, 1.5)).toThrow(/protocol epoch/i);
		expect(() => tspAnswer("h-1", 1, { ev: "answer" }, Number.NaN)).toThrow(/protocol epoch/i);
		expect(() => tspAdvisor("h-1", 1, { ev: "open" }, undefined)).toThrow(/protocol epoch/i);

		await tspEvent("h-1", 2, { ev: "action", sf: "sf", id: "n", act: "ok" }, 3);
		await tspAnswer("h-1", 2, { ev: "answer" }, 4);
		await tspAdvisor("h-1", 2, { ev: "open" }, 5);
		expect(state.host.tspEvent).toHaveBeenCalledWith(2, { ev: "action", sf: "sf", id: "n", act: "ok" }, 3);
		expect(state.host.tspAnswer).toHaveBeenCalledWith(2, { ev: "answer" }, 4);
		expect(state.host.tspAdvisor).toHaveBeenCalledWith(2, { ev: "open" }, 5);
	});

	it("validates compaction tokens and routes quit decisions", async () => {
		const setCompactAt = state.eager.get("host:setCompactAt")!;
		expect(() => setCompactAt("h-1", 1, "s-1", -10)).toThrow(/whole number of tokens/i);
		expect(() => setCompactAt("h-1", 1, "s-1", 1.25)).toThrow(/whole number of tokens/i);

		await setCompactAt("h-1", 1, "s-1", 4096);
		await setCompactAt("h-1", 1, "s-1", null);
		expect(state.host.setCompactAt).toHaveBeenNthCalledWith(1, 1, "s-1", 4096);
		expect(state.host.setCompactAt).toHaveBeenNthCalledWith(2, 1, "s-1", null);

		const confirmQuit = state.eager.get("app:confirmQuit")!;
		confirmQuit(true);
		confirmQuit(false);
		expect(onQuitDecision).toHaveBeenNthCalledWith(1, true);
		expect(onQuitDecision).toHaveBeenNthCalledWith(2, false);
	});

	it("tracks window visibility, crash report gating, and packaged tourLayout suppression", () => {
		const visibility = state.withEvent.get("app:visibility")!;
		const listeners = new Map<string, () => void>();
		const sender = {
			once: (event: string, fn: () => void) => {
				listeners.set(event, fn);
			},
		};

		visibility({ sender }, "invalid");
		expect(state.setHostsVisible).not.toHaveBeenCalled();

		visibility({ sender }, "visible");
		expect(state.setHostsVisible).toHaveBeenLastCalledWith(true);
		visibility({ sender }, "visible");
		expect(state.setHostsVisible).toHaveBeenCalledTimes(1);

		visibility({ sender }, "hidden");
		expect(state.setHostsVisible).toHaveBeenLastCalledWith(false);
		visibility({ sender }, "visible");
		expect(state.setHostsVisible).toHaveBeenLastCalledWith(true);

		listeners.get("destroyed")?.();
		expect(state.setHostsVisible).toHaveBeenLastCalledWith(false);
		expect(state.setHostsVisible).toHaveBeenCalledTimes(4);

		const reportError = state.eager.get("app:rendererError")!;
		state.writeDiagnostic.mockReset();
		state.sendCrashReports = false;
		reportError({ kind: "error", errorType: "TypeError" });
		expect(state.writeDiagnostic).not.toHaveBeenCalled();

		state.sendCrashReports = true;
		reportError({ kind: "error", errorType: "TypeError" });
		expect(state.writeDiagnostic).toHaveBeenCalledOnce();

		const appInfo = state.eager.get("app:info")!;
		state.isPackaged = false;
		expect((appInfo() as { tourLayout?: unknown }).tourLayout).toEqual({ activeTabId: "tour-1" });
		state.isPackaged = true;
		expect(appInfo()).not.toHaveProperty("tourLayout");
	});

	it("forwards optional search parameters on fs:files", async () => {
		const fsFiles = state.eager.get("fs:files")!;
		await fsFiles("/repo");
		await fsFiles("/repo", { query: "login", limit: 40, mode: "mention" });
		expect(state.projectFiles).toHaveBeenNthCalledWith(1, "/repo", undefined);
		expect(state.projectFiles).toHaveBeenNthCalledWith(2, "/repo", { query: "login", limit: 40, mode: "mention" });
	});
});
