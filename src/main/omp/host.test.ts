import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parse } from "yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Sessions from "./sessions";
import type { RelayEvents } from "./relay";
import type { EditorDraftRequest, EditorDraftResult } from "@shared/contracts/composer";
import type { NativePromptWatch } from "./native-bridge";
import type { MessageBoxOptions } from "electron";
import { broadcast } from "../ipc";
import type { TspRendererEvent } from "@shared/tsp-host";
import { hookQuestions } from "@shared/tsp/hook-questions";
import { treeSelector } from "@shared/tsp/tree-navigation";

const pty = vi.hoisted(() => ({
	data: null as ((data: string | Buffer) => void) | null,
	exit: null as ((event: { exitCode: number }) => void) | null,
	args: [] as string[],
	spawnOptions: null as { env: NodeJS.ProcessEnv; encoding?: string | null; useConptyDll?: boolean } | null,
	root: "",
	events: {} as RelayEvents,
	room: "room",
	sessionId: "old",
	rooms: new Set<string>(),
	collabHosts: null as unknown[] | null,
	linkReady: true,
	collabListCalls: 0,
	collabLinkCalls: 0,
	diagnostic: vi.fn(),
	cwd: "/tmp",
	location: undefined as { cwd: string; sessionFile: string | null; sessionId: string } | undefined,
	historyDbPath: undefined as string | undefined,
	shutdown: undefined as "teardown" | undefined,
	requestShutdown: vi.fn(),
	editorDraft: vi.fn(async (_request: EditorDraftRequest): Promise<EditorDraftResult> => ({ text: "", cleared: true, imageChips: 0, imageSymbol: "IMAGE" })),
	watchPrompt: vi.fn(async (_request: NativePromptWatch) => ({ emptyResume: false })),
	forgetPrompt: vi.fn((_id: string) => {}),
	onPromptInput: null as ((id: string) => void) | null,
	onSnapshot: null as ((snapshot: {
		modes: null;
		theme: null;
		ompVersion?: string;
		asyncJobsGeneration?: number;
		location?: { cwd: string; sessionFile: string | null; sessionId: string };
		scheduledPrompts?: { id: string; text: string; dueAt: number; createdAt: number }[];
		scheduledPromptsTotal?: number;
	}) => void) | null,
	confirm: vi.fn(async (_options?: MessageBoxOptions) => ({ response: 0 })),
	writes: vi.fn(),
	kill: vi.fn(),
	resize: vi.fn(),
	release: vi.fn(),
}));
vi.mock("node-pty", () => ({
	spawn: vi.fn((_bin, args: string[], options: typeof pty.spawnOptions) => {
		pty.args = args;
		pty.spawnOptions = options;
		return { pid: 123, onData: (fn: typeof pty.data) => (pty.data = fn), onExit: (fn: typeof pty.exit) => (pty.exit = fn), write: pty.writes, kill: pty.kill, resize: pty.resize };
	}),
}));
vi.mock("./windows-pty-cleanup", () => ({ releaseWindowsConpty: (...args: unknown[]) => pty.release(...args) }));
const inheritedEnv = vi.hoisted(() => ({ value: {} as NodeJS.ProcessEnv }));
vi.mock("../env", () => ({ userEnv: async () => ({ ...inheritedEnv.value }), ptyEnv: (env: unknown) => env }));
vi.mock("../ipc", () => ({ broadcast: vi.fn() }));
vi.mock("../prefs", () => ({ getPrefs: () => ({ archivedSessions: [], extraProjects: [], theme: "light", reducedMotion: "off" }) }));
vi.mock("../services/diagnostics/events", () => ({ writeDiagnostic: pty.diagnostic }));
vi.mock("./cli", () => ({
	runOmpJson: async (args: string[]) => {
		if (args[1] === "list") {
			pty.collabListCalls++;
			return { hosts: pty.collabHosts ?? [{ instanceId: "host", generation: 1, pid: 123, startedAt: Date.now(), sessionId: pty.sessionId, cwd: pty.cwd }] };
		}
		pty.collabLinkCalls++;
		if (!pty.linkReady) throw new Error("Registry link is not ready");
		return { url: `ws://localhost:9999/r/${pty.room}.key`, generation: 1 };
	},
}));
vi.mock("./collab-registry", () => ({ discoverCollabRoomHost: async () => null }));
vi.mock("./locate", () => ({ ompPath: async () => "/omp" }));
vi.mock("./refused", () => ({ ompStartError: (error: unknown) => error }));
vi.mock("./paths", () => ({ sessionsDir: () => pty.root, agentDir: () => pty.root }));
vi.mock("./sessions", async importOriginal => ({ ...(await importOriginal<typeof Sessions>()), onSessionsChanged: vi.fn() }));
vi.mock("./relay", () => ({
	LoopbackRelay: class {
		url = "ws://localhost:9999";
		set events(events: RelayEvents) {
			pty.events = {
				...events,
				onHostOpen: room => { pty.rooms.add(room); events.onHostOpen?.(room); },
				onHostClose: room => { pty.rooms.delete(room); events.onHostClose?.(room); },
			};
		}
		start = async () => {};
		hasRoom(room: string) { return pty.rooms.has(room); }
		stop() { pty.rooms.clear(); }
	},
}));
// `app.getPath` names a missing profile, so no chat has a saved compaction point.
vi.mock("electron", () => ({ app: { getPath: () => "/nonexistent/visual-omp-host-test-profile" }, BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] }, dialog: { showMessageBox: pty.confirm }, nativeTheme: { on: vi.fn(), removeListener: vi.fn(), shouldUseDarkColors: false }, systemPreferences: { getAnimationSettings: () => ({ prefersReducedMotion: false }) } }));
vi.mock("./native-bridge", () => ({ createNativeBridge: async () => ({ extensionPath: "/native.mjs", url: "http://127.0.0.1/native", requestShutdown: pty.requestShutdown, editorDraft: pty.editorDraft, watchPrompt: pty.watchPrompt, forgetPrompt: pty.forgetPrompt, set onPromptInput(callback: typeof pty.onPromptInput) { pty.onPromptInput = callback; }, set onSnapshot(callback: typeof pty.onSnapshot) { pty.onSnapshot = callback; }, snapshot: { get location() { return pty.location; }, get historyDbPath() { return pty.historyDbPath; }, get shutdown() { return pty.shutdown; } }, beginGeneration: vi.fn(), close: async () => {} }) }));
// Route promise timers through the fake clock in deadline regressions.
vi.mock("node:timers/promises", () => ({ setTimeout: (ms: number, value?: unknown, options?: { signal?: AbortSignal }) => {
	const { promise, resolve, reject } = Promise.withResolvers<unknown>();
	const signal = options?.signal;
	if (signal?.aborted) return Promise.reject(new Error("aborted"));
	const timer = setTimeout(() => {
		signal?.removeEventListener("abort", abort);
		resolve(value);
	}, ms);
	const abort = () => { clearTimeout(timer); reject(new Error("aborted")); };
	signal?.addEventListener("abort", abort, { once: true });
	return promise;
} }));

import { SessionHost, type EditorInputTransaction } from "./host";
import { TspSession } from "./tsp/session";

let host: SessionHost;
beforeEach(async () => {
	pty.root = await mkdtemp(join(tmpdir(), "vomp-host-test-"));
	pty.events = {};
	pty.rooms.clear();
	pty.collabHosts = null;
	pty.linkReady = true;
	pty.collabListCalls = 0;
	pty.collabLinkCalls = 0;
	pty.diagnostic.mockClear();
	pty.cwd = "/tmp";
	pty.location = undefined;
	pty.historyDbPath = undefined;
	pty.shutdown = undefined;
	pty.requestShutdown.mockReset();
	pty.watchPrompt.mockReset().mockResolvedValue({ emptyResume: false });
	pty.forgetPrompt.mockReset();
	pty.onPromptInput = null;
	pty.confirm.mockReset().mockResolvedValue({ response: 0 });
	pty.writes.mockReset();
	pty.editorDraft.mockReset().mockResolvedValue({ text: "", cleared: true, imageChips: 0, imageSymbol: "IMAGE" });
	pty.kill.mockReset();
	pty.release.mockReset().mockResolvedValue(undefined);
	pty.sessionId = "old";
	pty.room = "room";
	host = new SessionHost({ cwd: "/tmp", resumeFile: "/tmp/visual-omp-missing-session-host-test.jsonl" });
	await host.start();
});
afterEach(async () => {
	vi.useRealTimers();
	if (host.state.phase !== "exited") pty.exit?.({ exitCode: 0 });
	await vi.waitFor(() => expect(host.state.phase).toBe("exited"));
	await rm(pty.root, { recursive: true, force: true });
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

async function exit(code: number): Promise<void> {
	pty.exit?.({ exitCode: code });
	await vi.waitFor(() => expect(host.state.phase).toBe("exited"));
}

async function connect(room = "room", sessionId = "old"): Promise<void> {
	pty.room = room;
	pty.sessionId = sessionId;
	pty.events.onHostOpen?.(room);
	await vi.waitFor(() => expect(host.state).toMatchObject({ phase: "live", sessionId }));
}

describe("host overlay", () => {
	it("keeps only the pins that native rendering does not replace", async () => {
		const overlay = parse(await readFile(pty.args[1]!, "utf8"));
		expect(overlay).toMatchObject({
			collab: { autoStart: "control", relayUrl: "ws://localhost:9999", displayName: "visual-omp" },
			update: { auto: false },
			tui: { autoGraph: "always" },
			worktree: { onStart: "off" },
		});
		// Interim replies, SVG, predictions, recaps and worktree exit choices follow the user's omp settings.
		expect(overlay).not.toHaveProperty("out");
		expect(overlay).not.toHaveProperty("composer");
		expect(overlay.statusLine.preset).toBe("full");
		expect(overlay).not.toHaveProperty("recap");
		expect(overlay.tui).not.toHaveProperty("renderSvg");
		expect(overlay.worktree).not.toHaveProperty("onExit");
	});
});

describe("running omp version", () => {
	it("publishes the version omp's extension reports for the host's current generation", async () => {
		await connect();
		pty.onSnapshot?.({ modes: null, theme: null, ompVersion: "18.22.2", asyncJobsGeneration: host.state.generation - 1 });
		expect(host.state.ompVersion).toBeUndefined();
		pty.onSnapshot?.({ modes: null, theme: null, ompVersion: "19.0.0", asyncJobsGeneration: host.state.generation });
		expect(host.state.ompVersion).toBe("19.0.0");
	});

	it("reconciles scheduled prompts with session identity when a new-session snapshot arrives before the location poll", async () => {
		await connect("room", "old");
		const oldPrompt = { id: "sp-old", text: "Check old session", dueAt: 10_000, createdAt: 1_000 };
		const newPrompt = { id: "sp-new", text: "Check new session", dueAt: 20_000, createdAt: 2_000 };
		const stalePrompt = { id: "sp-stale", text: "Stale generation", dueAt: 30_000, createdAt: 3_000 };

		pty.location = { cwd: "/tmp", sessionFile: null, sessionId: "old" };
		pty.onSnapshot?.({
			modes: null,
			theme: null,
			asyncJobsGeneration: host.state.generation,
			location: pty.location,
			scheduledPrompts: [oldPrompt],
			scheduledPromptsTotal: 1,
		});
		expect(host.state.scheduledPrompts).toEqual([oldPrompt]);
		expect(host.state.scheduledPromptsTotal).toBe(1);

		// A stale-generation snapshot for the next session is ignored and never cached.
		pty.onSnapshot?.({
			modes: null,
			theme: null,
			asyncJobsGeneration: host.state.generation - 1,
			location: { cwd: "/tmp", sessionFile: null, sessionId: "next" },
			scheduledPrompts: [stalePrompt],
			scheduledPromptsTotal: 1,
		});

		// New-session snapshot arrives once before #pollFocus runs, with no subsequent publication.
		const nextLocation = { cwd: "/tmp", sessionFile: null, sessionId: "next" };
		pty.location = nextLocation;
		pty.onSnapshot?.({
			modes: null,
			theme: null,
			asyncJobsGeneration: host.state.generation,
			location: nextLocation,
			scheduledPrompts: [newPrompt],
			scheduledPromptsTotal: 1,
		});
		// Before the location poll switches sessionId, the old session state is not mixed with the next session's prompts.
		expect(host.state.sessionId).toBe("old");
		expect(host.state.scheduledPrompts).toEqual([oldPrompt]);

		// Once #pollFocus adopts the new session identity, its scheduled prompts apply together without a second snapshot.
		await vi.waitFor(() => expect(host.state.sessionId).toBe("next"));
		expect(host.state.scheduledPrompts).toEqual([newPrompt]);
		expect(host.state.scheduledPromptsTotal).toBe(1);

		// Switching to an empty session with a single snapshot clears the previous session's scheduled prompts to [].
		const emptyLocation = { cwd: "/tmp", sessionFile: null, sessionId: "empty" };
		pty.location = emptyLocation;
		pty.onSnapshot?.({
			modes: null,
			theme: null,
			asyncJobsGeneration: host.state.generation,
			location: emptyLocation,
			scheduledPrompts: [],
			scheduledPromptsTotal: 0,
		});
		await vi.waitFor(() => expect(host.state.sessionId).toBe("empty"));
		expect(host.state.scheduledPrompts).toEqual([]);
		expect(host.state.scheduledPromptsTotal).toBe(0);

		// Adopting a session whose scheduled prompts were never reported in this generation clears rather than carrying stale prompts.
		const nextWithPrompt = { cwd: "/tmp", sessionFile: null, sessionId: "with-prompt" };
		pty.location = nextWithPrompt;
		pty.onSnapshot?.({
			modes: null,
			theme: null,
			asyncJobsGeneration: host.state.generation,
			location: nextWithPrompt,
			scheduledPrompts: [newPrompt],
			scheduledPromptsTotal: 1,
		});
		await vi.waitFor(() => expect(host.state.sessionId).toBe("with-prompt"));
		expect(host.state.scheduledPrompts).toEqual([newPrompt]);

		pty.location = { cwd: "/tmp", sessionFile: null, sessionId: "unreported" };
		await vi.waitFor(() => expect(host.state.sessionId).toBe("unreported"));
		expect(host.state.scheduledPrompts).toBeUndefined();
		expect(host.state.scheduledPromptsTotal).toBeUndefined();
	});
});

describe("startup exit", () => {
	it("reports native transport cleanup failures after exit without killing the process again", async () => {
		vi.stubGlobal("process", new Proxy(process, { get: (target, key) => key === "platform" ? "win32" : Reflect.get(target, key) }));
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			pty.release.mockRejectedValueOnce(new Error("native worker did not terminate"));
			await exit(0);
			await vi.waitFor(() => expect(host.state.error).toContain("Could not release omp's Windows terminal resources"));
			expect(host.state.error).toContain("native worker did not terminate");
			expect(pty.kill).not.toHaveBeenCalled();
		} finally { log.mockRestore(); }
	});

	it("flushes pending terminal writes and keeps the missing session path as the reason", async () => {
		pty.data?.("\u001b[31mSession file not found: /tmp/visual-omp-missing-session-host-test.jsonl\u001b[0m\r\n\r\n");
		await exit(1);
		expect(host.state.exitReason).toBe("Session file not found: /tmp/visual-omp-missing-session-host-test.jsonl");
		expect(host.state.resumeFileMissing).toBe(true);
		expect(host.state.exitCode).toBe(1);
	});

	it("keeps a named model failure without classifying it as a missing session", async () => {
		pty.data?.("Error: Could not restore model provider/model-name\r\nunrelated startup output\r\n");
		await exit(1);
		expect(host.state.exitReason).toBe("Error: Could not restore model provider/model-name");
		expect(host.state.resumeFileMissing).toBe(false);
	});

	it("offers the same missing-resume recovery for omp 18.15.0's quoted error", async () => {
		pty.data?.('Error: Session "/tmp/visual-omp-missing-session-host-test.jsonl" not found.\r\n');
		await exit(1);
		expect(host.state.resumeFileMissing).toBe(true);
		expect(host.state.exitReason).toContain('Session "/tmp/visual-omp-missing-session-host-test.jsonl" not found.');
	});

	it("retains only the final eight non-empty screen lines", async () => {
		pty.data?.(Array.from({ length: 12 }, (_, i) => `Error: detail ${i + 1}\r\n`).join(""));
		await exit(1);
		expect(host.state.exitReason?.split("\n")).toEqual(Array.from({ length: 8 }, (_, i) => `Error: detail ${i + 5}`));
	});

	it("joins a terminal-wrapped path without losing characters", async () => {
		const path = `/tmp/${"long-folder/".repeat(20)}session.jsonl`;
		pty.data?.(`Session file not found: ${path}\r\n`);
		await exit(1);
		expect(host.state.exitReason).toBe(`Session file not found: ${path}`);
		expect(host.state.resumeFileMissing).toBe(false);
	});

	it("retains the last non-empty startup screen when omp clears it", async () => {
		pty.data?.("Model unavailable: provider/model-name\r\n");
		pty.data?.("\u001b[2J\u001b[H");
		await exit(1);
		expect(host.state.exitReason).toBe("Model unavailable: provider/model-name");
	});

	it("leaves an empty exit reason unset", async () => {
		pty.data?.("\r\n   \r\n");
		await exit(1);
		expect(host.state.exitReason).toBeNull();
		expect(host.state.resumeFileMissing).toBe(false);
	});
});

describe("startup diagnostic boundaries", () => {
	it("limits a wrapped diagnostic to 1,200 characters", async () => {
		pty.data?.(`Error: ${"long diagnostic ".repeat(300)}\r\n`);
		await exit(1);
		expect(host.state.exitReason).toHaveLength(1200);
		expect(host.state.exitReason?.endsWith("…")).toBe(true);
	});

	it("never promotes live TUI content or an unrelated missing-file line after connection", async () => {
		await connect();
		pty.data?.("Session file not found: /tmp/visual-omp-missing-session-host-test.jsonl\r\nprivate draft\r\n");
		await exit(1);
		expect(host.state.exitReason).toBeNull();
		expect(host.state.resumeFileMissing).toBe(false);
	});

	it("forgets an earlier diagnostic as soon as the process opens its own collab room", async () => {
		pty.data?.("Error: transient startup message\r\n");
		await connect();
		await exit(1);
		expect(host.state.exitReason).toBeNull();
	});

	it("does not classify a different missing path as the requested resume file", async () => {
		pty.data?.("Error: Session file not found: /some/other/chat.jsonl\r\n");
		await exit(1);
		expect(host.state.exitReason).toContain("/some/other/chat.jsonl");
		expect(host.state.resumeFileMissing).toBe(false);
	});

	it("ignores arbitrary screen output", async () => {
		pty.data?.("ordinary output without a recognized diagnostic\r\n");
		await exit(1);
		expect(host.state.exitReason).toBeNull();
	});

	it("does not turn a successful startup exit into an error diagnostic", async () => {
		pty.data?.("Error: Session file not found: /tmp/visual-omp-missing-session-host-test.jsonl\r\n");
		await exit(0);
		expect(host.state.exitReason).toBeNull();
		expect(host.state.resumeFileMissing).toBe(false);
	});
});

describe("session-file ownership", () => {
	it("ignores a sibling continuation from another process and follows only this host's reconnect", async () => {
		const bucket = join(pty.root, "project");
		await mkdir(bucket);
		const oldFile = join(bucket, "old.jsonl");
		const newFile = join(bucket, "new.jsonl");
		const header = (id: string, extra = {}) => `${JSON.stringify({ type: "session", id, cwd: "/tmp", ...extra })}\n`;
		await writeFile(oldFile, header("old"));
		await connect("original-room", "old");
		expect(host.state.sessionFile).toBe(oldFile);
		await writeFile(newFile, header("new", { continuationOf: "old", parentSession: "old" }));
		await host.refreshSessionFile();
		expect(host.state).toMatchObject({ sessionId: "old", sessionFile: oldFile, generation: 1 });
		pty.events.onHostClose?.("original-room");
		await connect("replacement-room", "new");
		expect(host.state).toMatchObject({ sessionId: "new", sessionFile: newFile, generation: 2 });
		await host.refreshSessionFile();
		expect(host.state).toMatchObject({ sessionId: "new", sessionFile: newFile, generation: 2 });
	});
});

describe("native host observations", () => {
	it("parses split OSC records and clears the previous root status", async () => {
		pty.data?.("\u001b]7501;state=blocked:kind=question:app=omp:msg=V2hhdCBuZXh0Pw==\u001b");
		pty.data?.("\\");
		await vi.waitFor(() => expect(host.state.programStatus).toEqual({ state: "blocked", kind: "question", msg: "What next?" }));
		pty.data?.("\u001b]7501;state=clear\u0007");
		await vi.waitFor(() => expect(host.state.programStatus).toBeNull());
	});

	it("offers restore only for a nonzero exit lacking this launch's session_exit record", async () => {
		const bucket = join(pty.root, "crash"); await mkdir(bucket);
		const file = join(bucket, "old.jsonl");
		await writeFile(file, `${JSON.stringify({ type: "session", id: "old", cwd: "/tmp" })}\n`);
		await connect();
		await exit(1);
		expect(host.state.restoreAvailable).toBe(true);
	});

	it("starts an explicit recovery with --restore and follows omp's moved folder", async () => {
		await exit(0);
		host = new SessionHost({ cwd: "/tmp", resumeFile: "/tmp/chat.jsonl", restore: true });
		await host.start();
		expect(pty.args).toContain("--restore");
		expect(pty.args).not.toContain("--resume");
		pty.cwd = "/tmp/worktree";
		await connect("moved", "old");
		expect(host.state.cwd).toBe("/tmp/worktree");
		pty.cwd = "/tmp";
	});
});

describe("native worktree lifecycle", () => {
	it("follows same-id moves without a collab reconnect and ignores unmaterialized paths", async () => {
		pty.location = { cwd: "/tmp/worktree", sessionId: "old", sessionFile: join(pty.root, "not-written.jsonl") };
		await vi.waitFor(() => expect(host.state.cwd).toBe("/tmp/worktree"));
		expect(host.state.sessionFile).toBeNull();
		const file = join(pty.root, "moved.jsonl");
		await writeFile(file, `${JSON.stringify({ type: "session", id: "old", cwd: "/tmp/worktree" })}\n`);
		pty.location = { ...pty.location, sessionFile: file };
		await vi.waitFor(() => expect(host.state.sessionFile).toBe(file));
		expect(host.state.generation).toBe(0);
	});
});

it("ignores a second relay room until the owning room closes", async () => {
	await connect("owning-room", "old");
	const owned = host.state;
	pty.events.onHostOpen?.("injected-room");
	expect(host.state).toBe(owned);
	pty.events.onHostClose?.("injected-room");
	expect(host.state).toBe(owned);
	pty.events.onHostClose?.("owning-room");
	await connect("successor-room", "old");
	expect(host.state.generation).toBe(2);
});

it("attaches a successor room that opened before its predecessor closed", async () => {
	await connect("owning-room", "old");
	const owned = host.state;
	pty.room = "successor-room";
	pty.events.onHostOpen?.("successor-room");
	expect(host.state).toBe(owned);
	pty.events.onHostClose?.("owning-room");
	expect(host.state.phase).toBe("restarting");
	await vi.waitFor(() => expect(host.state).toMatchObject({ phase: "live", generation: 2, link: "ws://localhost:9999/r/successor-room.key" }));
});

describe("collab room attachment", () => {
	it("skips malformed registry entries and still attaches to the valid host", async () => {
		pty.collabHosts = [
			{ instanceId: "fixture-missing-fields", pid: 456 },
			{ instanceId: "host", generation: 1, pid: 123, startedAt: Date.now(), sessionId: null, cwd: "/tmp" },
		];
		pty.events.onHostOpen?.("room");
		await vi.waitFor(() => expect(host.state.phase).toBe("live"));
		expect(pty.collabListCalls).toBe(1);
		expect(pty.diagnostic).toHaveBeenCalledWith({ event: "collab-room", chatId: host.id, state: "attached", attempts: 1 });
	});

	it("keeps retrying after the fast attempts and clears the error on attachment", async () => {
		vi.useFakeTimers();
		pty.sessionId = "";
		pty.linkReady = false;
		pty.events.onHostOpen?.("room");
		await vi.advanceTimersByTimeAsync(9_750);
		expect(pty.collabListCalls).toBe(40);
		expect(host.state.error).toBe("Could not connect to omp's live session.");
		expect(pty.diagnostic.mock.calls.filter(([event]) => event.state === "attach-retrying")).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1_999);
		expect(pty.collabListCalls).toBe(40);
		await vi.advanceTimersByTimeAsync(1);
		expect(pty.collabListCalls).toBe(41);
		await vi.advanceTimersByTimeAsync(3_999);
		expect(pty.collabListCalls).toBe(41);
		pty.linkReady = true;
		await vi.advanceTimersByTimeAsync(1);
		expect(host.state).toMatchObject({ phase: "live", error: null });
		expect(pty.diagnostic).toHaveBeenCalledWith({ event: "collab-room", chatId: host.id, state: "attached", attempts: 42 });
	});

	it("caps slow retries at thirty seconds", async () => {
		vi.useFakeTimers();
		pty.linkReady = false;
		pty.events.onHostOpen?.("room");
		await vi.advanceTimersByTimeAsync(9_750);
		let attempts = 40;
		for (const delay of [2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
			await vi.advanceTimersByTimeAsync(delay - 1);
			expect(pty.collabListCalls).toBe(attempts);
			await vi.advanceTimersByTimeAsync(1);
			expect(pty.collabListCalls).toBe(++attempts);
		}
		expect(pty.diagnostic.mock.calls.filter(([event]) => event.state === "attach-retrying")).toHaveLength(1);
		pty.events.onHostClose?.("room");
	});

	it.each(["closed", "exited"] as const)("cancels pending slow retries when the host is %s", async reason => {
		vi.useFakeTimers();
		pty.linkReady = false;
		pty.events.onHostOpen?.("room");
		await vi.advanceTimersByTimeAsync(9_750);
		expect(pty.collabListCalls).toBe(40);
		if (reason === "closed") pty.events.onHostClose?.("room");
		else pty.exit?.({ exitCode: 0 });
		await vi.advanceTimersByTimeAsync(0);
		expect(vi.getTimerCount()).toBe(0);
		await vi.advanceTimersByTimeAsync(120_000);
		expect(pty.collabListCalls).toBe(40);
		if (reason === "closed") {
			expect(host.state.phase).toBe("restarting");
			expect(pty.diagnostic).toHaveBeenCalledWith({ event: "collab-room", chatId: host.id, state: "closed", attempts: 40 });
		}
	});

	it("cancels old room retries when its replacement opens", async () => {
		vi.useFakeTimers();
		pty.sessionId = "";
		pty.linkReady = false;
		pty.events.onHostOpen?.("room");
		await vi.advanceTimersByTimeAsync(9_750);
		pty.events.onHostClose?.("room");
		pty.room = "replacement-room";
		pty.linkReady = true;
		pty.events.onHostOpen?.("replacement-room");
		await vi.advanceTimersByTimeAsync(0);
		expect(host.state).toMatchObject({ phase: "live", link: "ws://localhost:9999/r/replacement-room.key", error: null, generation: 1 });
		await vi.advanceTimersByTimeAsync(120_000);
		expect(pty.collabListCalls).toBe(41);
	});

	it("records ignored rooms and guest resyncs without recording their identity", async () => {
		await connect();
		pty.diagnostic.mockClear();
		pty.events.onHostOpen?.("private-injected-room");
		pty.events.onGuestDropped?.("private-room", 1234);
		expect(pty.diagnostic.mock.calls).toEqual([
			[{ event: "collab-room", chatId: host.id, state: "ignored", attempts: 1 }],
			[{ event: "collab-resync", chatId: host.id, behindBytes: 1234 }],
		]);
	});
});

describe("bounded explicit shutdown escape", () => {
	it("offers an explicit escape for an unacknowledged exit even while collab remains connected", async () => {
		await connect();
		vi.useFakeTimers();
		const decision = Promise.withResolvers<{ response: number }>();
		pty.confirm.mockImplementationOnce(() => decision.promise);
		pty.kill.mockImplementationOnce(() => { pty.exit?.({ exitCode: 1 }); });
		const stopped = host.stop();
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(3999);
		expect(pty.confirm).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(101);
		expect(pty.confirm).toHaveBeenCalledOnce();
		expect(pty.kill).not.toHaveBeenCalled();
		decision.resolve({ response: 1 });
		await vi.advanceTimersByTimeAsync(100);
		await stopped;
		expect(pty.kill).toHaveBeenCalledOnce();
	});

	it("does not auto-kill cleanup after acknowledgement, teardown and room closure", async () => {
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer();
		await connect();
		vi.useFakeTimers();
		const decision = Promise.withResolvers<{ response: number }>();
		pty.confirm.mockImplementationOnce(() => decision.promise);
		const stopped = host.stop();
		await vi.advanceTimersByTimeAsync(0);
		tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "closing", "s:1", null, { id: "closing", k: "toast", p: { role: "omp.toast.status", text: "Closing session…" } }]] });
		await vi.advanceTimersByTimeAsync(100);
		pty.shutdown = "teardown";
		await vi.advanceTimersByTimeAsync(100);
		pty.events.onHostClose?.("room");
		pty.data?.("\u001b]7501;state=clear\u0007");
		await vi.advanceTimersByTimeAsync(100);
		await vi.advanceTimersByTimeAsync(14_000);
		expect(pty.confirm).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1500);
		expect(pty.confirm).toHaveBeenCalledOnce();
		expect(pty.confirm.mock.calls[0]?.[0]?.detail).toContain("may be removing a worktree");
		await vi.advanceTimersByTimeAsync(60_000);
		expect(pty.kill).not.toHaveBeenCalled();
		pty.exit?.({ exitCode: 0 });
		await vi.advanceTimersByTimeAsync(100);
		await stopped;
		expect(pty.kill).not.toHaveBeenCalled();
	});

	it("bounds an explicit force-stop whose exit cannot be confirmed", async () => {
		vi.useFakeTimers();
		pty.confirm.mockResolvedValueOnce({ response: 1 });
		const stopped = host.stop();
		const rejected = expect(stopped).rejects.toThrow("remains tracked");
		await vi.advanceTimersByTimeAsync(8200);
		await rejected;
		expect(pty.kill).toHaveBeenCalledOnce();
		expect(host.state.phase).not.toBe("exited");
	});
});

function recapDatabase(file: string, text: string): DatabaseSync {
	const db = new DatabaseSync(file);
	db.exec("CREATE TABLE session_recaps(id INTEGER PRIMARY KEY, session_id TEXT, recap TEXT, created_at INTEGER)");
	db.prepare("INSERT INTO session_recaps VALUES(?,?,?,?)").run(1, "old", text, 20);
	return db;
}

describe("owning-process recap paths", () => {
	it.each([
		["default", ".omp/agent/history.db"],
		["explicit agent override", "explicit/history.db"],
		["named profile", ".omp/profiles/work/agent/history.db"],
		["XDG data root", "xdg/omp/history.db"],
	])("reads the owner's resolved %s path instead of guessing from the app environment", async (label, relative) => {
		const file = join(pty.root, relative);
		await mkdir(join(file, ".."), { recursive: true });
		recapDatabase(file, `Recap from ${label}`).close();
		pty.historyDbPath = file;
		pty.location = { cwd: "/tmp", sessionId: "old", sessionFile: null };
		await vi.waitFor(() => expect(host.state.notices?.some(notice => notice.text === `Recap from ${label}`)).toBe(true));
	});

	it("retains the last journal while SQLite is exclusively locked", async () => {
		await exit(0);
		vi.useFakeTimers();
		host = new SessionHost({ cwd: "/tmp" });
		await host.start();
		const file = join(pty.root, "locked.db");
		const db = recapDatabase(file, "Keep this recap visible.");
		pty.historyDbPath = file;
		pty.location = { cwd: "/tmp", sessionId: "old", sessionFile: null };
		try {
			await vi.advanceTimersByTimeAsync(500);
			expect(host.state.notices?.[0]?.text).toBe("Keep this recap visible.");
			db.exec("BEGIN EXCLUSIVE");
			await vi.advanceTimersByTimeAsync(500);
			expect(host.state.notices?.[0]?.text).toBe("Keep this recap visible.");
			db.exec("ROLLBACK");
		} finally { db.close(); }
	});
});

it("offers a bounded explicit stop while an editor transaction is unresponsive", async () => {
	tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] });
	tspComposer();
	await connect();
	vi.useFakeTimers();
	const transfer = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const pending = host.withEditorInput(async input => {
		entered.resolve();
		await transfer.promise;
		input.assertOpen();
		return "must not be accepted after closing";
	});
	const rejected = expect(pending).rejects.toThrow("closing this chat");
	await entered.promise;
	pty.confirm.mockResolvedValueOnce({ response: 1 });
	pty.kill.mockImplementationOnce(() => { pty.exit?.({ exitCode: 1 }); });
	const stopped = host.stop();
	await vi.advanceTimersByTimeAsync(4200);
	await stopped;
	expect(pty.confirm).toHaveBeenCalledOnce();
	expect(pty.kill).toHaveBeenCalledOnce();
	transfer.resolve();
	await rejected;
});

it("rejects editor transaction methods after their input lock has been released", async () => {
	tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] });
	tspComposer();
	await connect();
	let released: EditorInputTransaction | undefined;
	await host.withEditorInput(async input => { released = input; });
	expect(() => released!.assertOpen()).toThrow("already finished");
	await expect(released!.keys("tab")).rejects.toThrow("already finished");
	expect(pty.writes.mock.calls.some(([bytes]) => String(bytes) === "\t")).toBe(false);
});

async function launchTsp(platform: NodeJS.Platform = "darwin", fakeClock = false, resumeFile?: string): Promise<void> {
	if (host.state.phase !== "exited") await exit(0);
	if (fakeClock) vi.useFakeTimers();
	vi.stubEnv("VOMP_TSP", undefined);
	// The spawn and debug bridge are mocked; only launch-policy selection needs the platform.
	vi.stubGlobal("process", new Proxy(process, { get: (target, key) => key === "platform" ? platform : Reflect.get(target, key) }));
	host = new SessionHost({ cwd: tmpdir(), resumeFile });
	await host.start();
}

function tspMessage(verb: string, body: unknown): void {
	pty.data?.(Buffer.from(`\x1b_tsp;${verb};${JSON.stringify(body)}\x1b\\`));
}

/** Host state as the renderer sees it: reading the published snapshot flushes pending frames. */
function published(): SessionHost["state"] {
	host.publishedTspSnapshot();
	return host.state;
}

function tspComposer(surface = "s:1", editor = "editor", sendable = true): void {
	tspMessage("o", { id: surface, mode: "inline", role: "omp.session" });
	tspMessage("f", { sf: surface, s: 1, ops: [
		["add", "dock", surface, null, { id: "dock", k: "col", p: { role: "omp.editor" }, c: [{ id: editor, k: "editor", p: { sendable, text: "" } }] }],
		["focus", editor],
	] });
}

describe("tsp rejected prompt recovery", () => {
	const modelDiagnostic = "No model selected.\n\nUse /login, set an API key environment variable, or create /tmp/agent.db\n\nThen use /model to select a model.";
	const keyDiagnostic = "No API key found for anthropic.\n\nUse /login, set an API key environment variable, or create /tmp/agent.db";
	let sequence: number;
	let notice: number;
	let draft: string;

	beforeEach(async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] });
		tspComposer();
		await connect();
		sequence = 1;
		notice = 0;
		draft = "";
		pty.editorDraft.mockImplementation(async request => {
			const text = draft;
			const cleared = request.operation === "take" && request.expected === text;
			if (cleared) draft = "";
			return { text, cleared, imageChips: 0, imageSymbol: "IMAGE" };
		});
		pty.writes.mockClear();
	});

	function restore(text: string): void {
		draft = text;
		tspMessage("f", { sf: "s:1", s: ++sequence, ops: [["set", "editor", { text, cursor: text.length }]] });
	}

	async function diagnostic(text = modelDiagnostic): Promise<void> {
		const id = `rejection-${++notice}`;
		tspMessage("f", { sf: "s:1", s: ++sequence, ops: [["add", id, "s:1", null, {
			id, k: "row", p: { role: "omp.notice.error", tone: "error" },
			c: [{ id: `${id}-text`, k: "text", p: { spans: [{ t: text }] } }],
		}]] });
		// Rejection recovery shares the application queue with real host writers.
		await host.withEditorInput(async input => { input.assertOpen(); });
	}

	function confirmSemanticClear(): void {
		pty.writes.mockImplementation((bytes: string) => {
			if (bytes.includes('"ev":"edit"') && bytes.includes('"text":""')) restore("");
		});
	}

	function expectPromptWrite(text: string): void {
		expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify({ ev: "send", sf: "s:1", id: "editor", text })));
	}

	function takes(): EditorDraftRequest[] {
		return pty.editorDraft.mock.calls.map(([request]) => request).filter(request => request.operation === "take");
	}

	it("arms exact SDK observation before the host's actual prompt write", async () => {
		const armed = Promise.withResolvers<{ emptyResume: boolean }>();
		pty.watchPrompt.mockImplementationOnce(() => armed.promise);
		const sending = host.submit("Watch before writing", "steer", undefined, "arm-first");
		await vi.waitFor(() => expect(pty.watchPrompt).toHaveBeenCalledExactlyOnceWith({ id: "arm-first", sessionId: "old", text: "Watch before writing" }));
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes("Watch before writing"))).toBe(false);
		armed.resolve({ emptyResume: false });
		await sending;
		expectPromptWrite("Watch before writing");
	});

	it("does not reject restored text until this exact public SDK input event is observed", async () => {
		await host.submit("Keep exact text", "steer", undefined, "exact-input");
		restore("Keep exact text");
		await diagnostic();
		pty.onPromptInput?.("some-other-submission");
		await host.withEditorInput(async () => {});
		expect(host.state.promptFailures ?? []).toEqual([]);
		expect(takes()).toEqual([]);
		expect(draft).toBe("Keep exact text");
		confirmSemanticClear();
		pty.onPromptInput?.("exact-input");
		await vi.waitFor(() => expect(host.state.promptFailures).toEqual([{ id: "exact-input", generation: 1, diagnostic: modelDiagnostic, cleared: true }]));
		expect(draft).toBe("");
	});

	it("does not turn an old diagnostic and an empty editor into a rejected ordinary prompt", async () => {
		await diagnostic();
		await host.submit("Accepted ordinary text", "steer", undefined, "stale-error");
		pty.onPromptInput?.("stale-error");
		tspMessage("f", { sf: "s:1", s: ++sequence, ops: [["set", "editor", { cursor: 0 }]] });
		await host.withEditorInput(async () => {});
		expect(host.state.promptFailures ?? []).toEqual([]);
		expect(takes()).toEqual([]);
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes('"ev":"edit"'))).toBe(false);
	});

	it.each([modelDiagnostic, keyDiagnostic])("clears only the matched restored draft and preserves the complete diagnostic: %s", async message => {
		const text = "Two lines\nwith exact spacing  ";
		await host.submit(text, "steer", undefined, "preflight");
		expectPromptWrite(text);
		restore(text);
		confirmSemanticClear();
		pty.onPromptInput?.("preflight");
		await diagnostic(message);
		await vi.waitFor(() => expect(host.state.promptFailures).toEqual([{ id: "preflight", generation: 1, diagnostic: message, cleared: true }]));
		expect(draft).toBe("");
		expect(takes()).toEqual([]);
		expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify({ ev: "edit", sf: "s:1", id: "editor", from: 0, to: text.length, text: "", cursor: 0, len: text.length })));
		expect(host.composerFacts().text).toBe("");
	});

	it("handles the same error again after retry instead of deduplicating its diagnostic text", async () => {
		confirmSemanticClear();
		for (const id of ["first-attempt", "retry-attempt"]) {
			await host.submit("Try again", "steer", undefined, id);
			restore("Try again");
			pty.onPromptInput?.(id);
			await diagnostic();
			await vi.waitFor(() => expect(host.state.promptFailures?.find(failure => failure.id === id)).toMatchObject({ diagnostic: modelDiagnostic, cleared: true }));
			host.acknowledgeSubmission(id);
		}
		expect(host.state.promptFailures).toEqual([]);
		expect(pty.watchPrompt).toHaveBeenCalledTimes(2);
	});

	it("retains a failure until its own acknowledgement, not an unrelated acknowledgement or later input", async () => {
		await host.submit("Rejected once", "steer", undefined, "retained");
		restore("Rejected once");
		confirmSemanticClear();
		pty.onPromptInput?.("retained");
		await diagnostic();
		await vi.waitFor(() => expect(host.state.promptFailures).toHaveLength(1));
		host.acknowledgeSubmission("not-retained");
		await host.submit("Separate accepted message", "steer", undefined, "accepted");
		host.acknowledgeSubmission("accepted");
		expect(host.state.promptFailures).toEqual([{ id: "retained", generation: 1, diagnostic: modelDiagnostic, cleared: true }]);
		host.acknowledgeSubmission("retained");
		expect(host.state.promptFailures).toEqual([]);
		expect(pty.forgetPrompt).toHaveBeenCalledWith("retained");
	});

	it("refuses a duplicate pending id until that exact id is acknowledged", async () => {
		await host.submit("First pending", "steer", undefined, "same-id");
		host.acknowledgeSubmission("other-id");
		pty.writes.mockClear();
		await expect(host.submit("Duplicate pending", "steer", undefined, "same-id")).rejects.toThrow(/pending|already/i);
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes("Duplicate pending"))).toBe(false);
		host.acknowledgeSubmission("same-id");
		await host.submit("New matching-id submission", "steer", undefined, "same-id");
		expectPromptWrite("New matching-id submission");
	});

	it("bounds pending submissions without evicting an unacknowledged prompt", async () => {
		for (let index = 0; index < 128; index++) await host.submit(`Pending ${index}`, "steer", undefined, `pending-${index}`);
		pty.writes.mockClear();
		await expect(host.submit("Overflow stays unsent", "steer", undefined, "overflow")).rejects.toThrow(/pending|acknowledge/i);
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes("Overflow stays unsent"))).toBe(false);
		expect(pty.watchPrompt).toHaveBeenCalledTimes(128);
		host.acknowledgeSubmission("pending-0");
		await host.submit("Capacity released", "steer", undefined, "overflow");
		expectPromptWrite("Capacity released");
	});

	it("rejects foreign SDK input observed while arming instead of attributing it to the unwritten prompt", async () => {
		const armed = Promise.withResolvers<{ emptyResume: boolean }>();
		pty.watchPrompt.mockImplementationOnce(() => armed.promise);
		const sending = host.submit("Never written", "steer", undefined, "early-input");
		const rejected = expect(sending).rejects.toThrow(/another input|again/i);
		await vi.waitFor(() => expect(pty.watchPrompt).toHaveBeenCalledOnce());
		pty.onPromptInput?.("early-input");
		armed.resolve({ emptyResume: false });
		await rejected;
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes("Never written"))).toBe(false);
		expect(host.state.promptFailures ?? []).toEqual([]);
	});

	it("keeps ordinary text unsent when observation is unavailable and accepts a later attempt", async () => {
		const text = "Keep this ordinary draft";
		pty.watchPrompt.mockRejectedValueOnce(new Error("omp did not arm its input observation. Your message was not sent. Try again when omp is ready."));
		await expect(host.submit(text, "steer", undefined, "unavailable-observation")).rejects.toThrow("Try again when omp is ready.");
		expect(draft).toBe("");
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes(text))).toBe(false);
		expect(host.state.promptFailures ?? []).toEqual([]);
		await host.submit(text, "steer", undefined, "later-observation");
		expectPromptWrite(text);
	});

	it("never infers rejection merely because an observed prompt stays pending", async () => {
		await host.submit("Slow but accepted", "steer", undefined, "no-timeout");
		pty.onPromptInput?.("no-timeout");
		vi.useFakeTimers();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(host.state.promptFailures ?? []).toEqual([]);
		expect(takes()).toEqual([]);
	});

	it.each([false, true])("requires trusted emptyResume=%s evidence for Nothing to resume", async emptyResume => {
		pty.watchPrompt.mockResolvedValueOnce({ emptyResume });
		await host.submit(".", "steer", undefined, "resume-empty");
		// This branch is identified by the SDK idle snapshot, not an ordinary input callback.
		await diagnostic("Nothing to resume");
		if (emptyResume) await vi.waitFor(() => expect(host.state.promptFailures).toEqual([{ id: "resume-empty", generation: 1, diagnostic: "Nothing to resume", cleared: true }]));
		else expect(host.state.promptFailures ?? []).toEqual([]);
		expect(takes()).toEqual([]);
	});

	it("does not misattribute a stale Nothing to resume diagnostic when c is sent as an ordinary prompt", async () => {
		pty.watchPrompt.mockResolvedValueOnce({ emptyResume: true });
		await host.submit(".", "steer", undefined, "dot-refused");
		await diagnostic("Nothing to resume");
		await vi.waitFor(() => expect(host.state.promptFailures).toEqual([{ id: "dot-refused", generation: 1, diagnostic: "Nothing to resume", cleared: true }]));
		host.acknowledgeSubmission("dot-refused");

		// With continueShortcuts: ["."], the host reports emptyResume: false for "c".
		// Even with the earlier "Nothing to resume" diagnostic still visible, "c" is not marked failed.
		pty.watchPrompt.mockResolvedValueOnce({ emptyResume: false });
		await host.submit("c", "steer", undefined, "c-ordinary");
		await diagnostic("Nothing to resume");
		expect(host.state.promptFailures ?? []).toEqual([]);
		expect(takes()).toEqual([]);
	});

	it("does not claim Nothing to resume when its trusted empty editor has acquired native text", async () => {
		pty.watchPrompt.mockResolvedValueOnce({ emptyResume: true });
		await host.submit(".", "steer", undefined, "resume-changed");
		restore("Private native text");
		await diagnostic("Nothing to resume");
		expect(host.state.promptFailures ?? []).toEqual([]);
		expect(draft).toBe("Private native text");
		expect(takes()).toEqual([]);
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes('"ev":"edit"'))).toBe(false);
	});

	it("keeps an unmatched draft and its acknowledgement hold without claiming a rejection", async () => {
		await host.submit("Original rejected text", "steer", undefined, "changed-draft");
		restore("New private editor text");
		pty.onPromptInput?.("changed-draft");
		await diagnostic();
		expect(host.state.promptFailures ?? []).toEqual([]);
		expect(pty.forgetPrompt).not.toHaveBeenCalledWith("changed-draft");
		expect(draft).toBe("New private editor text");
		expect(takes()).toEqual([]);
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes('"ev":"edit"'))).toBe(false);
		host.acknowledgeSubmission("changed-draft");
		pty.writes.mockClear();
		await expect(host.submit("Must stay unsent", "steer", undefined, "blocked-after-ack")).rejects.toThrow(/recover|restart/i);
		expect(pty.writes).not.toHaveBeenCalled();
		const stopping = host.stop();
		await vi.waitFor(() => expect(pty.requestShutdown).toHaveBeenCalledOnce());
		expect(pty.writes).not.toHaveBeenCalled();
		await exit(0); await stopping;
	});

	it("compares the exact draft again when native text changes after recovery's read", async () => {
		await host.submit("Rejected original draft", "steer", undefined, "compare-clear-race");
		restore("Rejected original draft");
		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<EditorDraftResult>();
		pty.editorDraft.mockImplementationOnce(async () => { reading.resolve(); return release.promise; });
		pty.onPromptInput?.("compare-clear-race");
		const showing = diagnostic();
		await reading.promise;
		restore("Newer text after the read");
		release.resolve({ text: "Rejected original draft", cleared: false, imageChips: 0 });
		await showing;
		await vi.waitFor(() => expect(host.state.promptFailures).toEqual([{ id: "compare-clear-race", generation: 1, diagnostic: modelDiagnostic, cleared: false }]));
		expect(draft).toBe("Newer text after the read");
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes('"ev":"edit"'))).toBe(false);
		await expect(host.submit("Stay blocked", "steer", undefined, "after-compare-race")).rejects.toThrow(/recover|restart/i);
	});

	it("waits for restored text when a recognized diagnostic is rendered before the editor update", async () => {
		await host.submit("Restore after notice", "steer", undefined, "notice-first");
		pty.onPromptInput?.("notice-first");
		await diagnostic();
		expect(host.state.promptFailures ?? []).toEqual([]);
		confirmSemanticClear();
		restore("Restore after notice");
		await vi.waitFor(() => expect(host.state.promptFailures).toEqual([{ id: "notice-first", generation: 1, diagnostic: modelDiagnostic, cleared: true }]));
		expect(draft).toBe("");
	});

	it.each(["read-error", "read-unavailable", "clear-failure"] as const)("keeps recovery blocked after %s and requires exact ownership before publishing a failure", async failure => {
		await host.submit("Retain this rejected draft", "steer", undefined, "failed-clear");
		restore("Retain this rejected draft");
		if (failure === "read-error") pty.editorDraft.mockRejectedValue(new Error("Exact editor read failed"));
		else if (failure === "read-unavailable") pty.editorDraft.mockResolvedValue({ text: null, cleared: false, error: "Editor unavailable" });
		else pty.writes.mockImplementation((bytes: string) => {
			if (bytes.includes('"ev":"edit"')) throw new Error("Semantic clear write failed");
		});
		pty.onPromptInput?.("failed-clear");
		await diagnostic();
		if (failure === "clear-failure") {
			await vi.waitFor(() => expect(host.state.promptFailures).toEqual([{ id: "failed-clear", generation: 1, diagnostic: modelDiagnostic, cleared: false }]));
		} else {
			expect(host.state.promptFailures ?? []).toEqual([]);
			expect(pty.forgetPrompt).not.toHaveBeenCalledWith("failed-clear");
		}
		expect(draft).toBe("Retain this rejected draft");
		host.acknowledgeSubmission("failed-clear");
		await expect(host.submit("Do not send", "steer", undefined, "after-failure")).rejects.toThrow(/recover|restart/i);
		const stopping = host.stop();
		await vi.waitFor(() => expect(pty.requestShutdown).toHaveBeenCalledOnce());
		expect(pty.writes).not.toHaveBeenCalledWith(expect.stringContaining("/exit"));
		await exit(0); await stopping;
	});

	it("keeps a rejected draft blocked when semantic clear has no confirmation", async () => {
		await host.submit("Unconfirmed semantic draft", "steer", undefined, "unconfirmed-clear");
		restore("Unconfirmed semantic draft");
		pty.onPromptInput?.("unconfirmed-clear");
		vi.useFakeTimers();
		const showing = diagnostic();
		await vi.waitFor(() => expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"ev":"edit"')));
		expect(host.state.promptFailures ?? []).toEqual([]);
		await vi.advanceTimersByTimeAsync(8100);
		await showing;
		expect(host.state.promptFailures).toEqual([{ id: "unconfirmed-clear", generation: 1, diagnostic: modelDiagnostic, cleared: false }]);
		expect(draft).toBe("Unconfirmed semantic draft");
		host.acknowledgeSubmission("unconfirmed-clear");
		await expect(host.submit("No duplicate sends", "steer", undefined, "after-unconfirmed")).rejects.toThrow(/recover|restart/i);
	});

	it.each(["generation", "session", "epoch"] as const)("refuses a prompt whose %s changes while SDK observation is arming", async change => {
		const armed = Promise.withResolvers<{ emptyResume: boolean }>();
		pty.watchPrompt.mockImplementationOnce(() => armed.promise);
		const sending = host.submit("Old scope must stay unsent", "steer", undefined, "stale-watch");
		const rejected = expect(sending).rejects.toThrow(/changed|restart|session/i);
		await vi.waitFor(() => expect(pty.watchPrompt).toHaveBeenCalledOnce());
		if (change === "generation") {
			pty.events.onHostClose?.("room"); await connect("next-room", "next-session");
		} else if (change === "session") {
			pty.location = { cwd: "/tmp", sessionId: "replacement", sessionFile: null };
			await vi.waitFor(() => expect(host.state.sessionId).toBe("replacement"));
		} else {
			tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer();
		}
		armed.resolve({ emptyResume: false });
		await rejected;
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes("Old scope must stay unsent"))).toBe(false);
		expect(host.state.promptFailures ?? []).toEqual([]);
		expect(pty.forgetPrompt).toHaveBeenCalledWith("stale-watch");
	});

	it.each(["generation", "session", "epoch", "editor"] as const)("does not clear a newer %s after an exact recovery read was suspended", async change => {
		await host.submit("Rejected in old scope", "steer", undefined, "stale-read");
		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<EditorDraftResult>();
		pty.editorDraft.mockImplementationOnce(async () => { reading.resolve(); return release.promise; });
		restore("Rejected in old scope");
		pty.onPromptInput?.("stale-read");
		// Do not drain the application queue while the exact read deliberately owns it.
		const showing = diagnostic();
		await reading.promise;
		if (change === "generation") {
			pty.events.onHostClose?.("room"); await connect("next-room", "next-session");
		} else if (change === "session") {
			pty.location = { cwd: "/tmp", sessionId: "replacement", sessionFile: null };
			await vi.waitFor(() => expect(host.state.sessionId).toBe("replacement"));
		} else if (change === "epoch") {
			tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer(); sequence = 1;
		} else {
			tspMessage("f", { sf: "s:1", s: ++sequence, ops: [["del", "editor"], ["add", "editor", "dock", null, { id: "editor", k: "editor", p: { text: "", sendable: true } }], ["focus", "editor"]] });
		}
		restore("New scope private text");
		release.resolve({ text: "Rejected in old scope", cleared: false, imageChips: 0 });
		await showing;
		expect(draft).toBe("New scope private text");
		expect(takes()).toEqual([]);
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes('"ev":"edit"'))).toBe(false);
		expect(host.state.promptFailures ?? []).toEqual([]);
	});

	it.each(["generation", "session", "epoch"] as const)("does not publish stale recovery after its %s changes during clear confirmation", async change => {
		await host.submit("Rejected before clear", "steer", undefined, "stale-clear");
		restore("Rejected before clear");
		const clearing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<EditorDraftResult>();
		pty.writes.mockImplementation((bytes: string) => {
			if (bytes.includes('"ev":"edit"')) clearing.resolve();
		});
		pty.onPromptInput?.("stale-clear");
		const showing = diagnostic().catch(error => {
			if (change !== "generation") throw error;
			expect(String(error)).toMatch(/session changed|not ready/);
		});
		await clearing.promise;
		if (change === "generation") {
			pty.events.onHostClose?.("room"); await connect("next-room", "next-session");
		} else if (change === "session") {
			pty.location = { cwd: "/tmp", sessionId: "replacement", sessionFile: null };
			await vi.waitFor(() => expect(host.state.sessionId).toBe("replacement"));
		} else {
			tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer(); sequence = 1;
		}
		restore("New text written during clear");
		release.resolve({ text: "Rejected before clear", cleared: true, imageChips: 0 });
		await showing;
		expect(draft).toBe("New text written during clear");
		expect(host.state.promptFailures ?? []).toEqual([]);
		expect(pty.writes.mock.calls.filter(([bytes]) => String(bytes).includes('"ev":"edit"'))).toHaveLength(1);
	});
});

describe("TSP side-question writer", () => {
	it.each(["room", "epoch"] as const)("refuses a stale renderer BTW %s scope before sending", async changed => {
		await launchTsp(); tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer(); await connect();
		const scope = { generation: changed === "room" ? 0 : host.state.generation, epoch: changed === "epoch" ? 0 : host.tspSnapshot()!.epoch };
		await expect(host.btwAction("ask", "A stale side question", undefined, scope)).rejects.toThrow(/changed|restarted/);
		expect(pty.writes.mock.calls.some(([data]) => String(data).includes("A stale side question"))).toBe(false);
	});
	it("holds main input behind opening BTW and refuses it once the overlay owns input", async () => {
		await launchTsp(); tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer(); await connect();
		const asking = host.btwAction("ask");
		const main = host.submit("Do not swallow this main prompt");
		const refused = expect(main).rejects.toThrow("Put away the side question");
		await vi.waitFor(() => expect(pty.writes.mock.calls.some(([data]) => String(data).includes('"text":"/btw"'))).toBe(true));
		expect(pty.writes.mock.calls.some(([data]) => String(data).includes("Do not swallow"))).toBe(false);
		tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "layer", "s:1", null, { id: "layer", k: "col", c: [
			{ id: "btw", k: "overlay", p: { role: "omp.overlay.btwHistory" }, c: [{ id: "close", k: "button", p: { text: "Close", actions: { click: "close" } } }] },
		] }]] });
		await asking; await refused;
		expect(published().tspAvailability).toMatchObject({ available: false, reason: "Put away the side question to send a message.", reasonCode: "btw" });
		expect(pty.writes.mock.calls.some(([data]) => String(data).includes('"ev":"ack","sf":"s:1","s":2'))).toBe(true);
		expect(pty.writes.mock.calls.some(([data]) => String(data).includes("Do not swallow"))).toBe(false);
	});

	it("rejects a queued BTW request after the protocol epoch changes", async () => {
		await launchTsp(); tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer(); await connect();
		const gate = Promise.withResolvers<void>(); const entered = Promise.withResolvers<void>();
		const prior = host.withEditorInput(async () => { entered.resolve(); await gate.promise; }); await entered.promise;
		const asking = host.btwAction("ask", "Question for the old process");
		const refused = expect(asking).rejects.toThrow("restarted");
		tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer();
		gate.resolve(); await prior.catch(() => {}); await refused;
		expect(pty.writes.mock.calls.some(([data]) => String(data).includes("Question for the old process"))).toBe(false);
	});
});

describe("TSP restart preparation", () => {
	it("asks the renderer to relaunch once the room closed, without typing anything, and refuses a stale generation", async () => {
		await launchTsp(); tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer(); await connect();
		const { generation } = host.state;
		const epoch = host.tspSnapshot()!.epoch;
		expect(await host.prepareRestart(generation, epoch)).toBe(true);
		await expect(host.prepareRestart(generation, epoch + 1)).rejects.toThrow("semantic screen restarted");
		expect(await host.prepareRestart(generation)).toBe(false);
		pty.events.onHostClose?.("room");
		expect(host.state.phase).toBe("restarting");
		pty.writes.mockClear();
		expect(await host.prepareRestart(generation, epoch)).toBe(false);
		expect(pty.writes).not.toHaveBeenCalled();
		await expect(host.prepareRestart(generation - 1, epoch)).rejects.toThrow("session changed");
	});
});

describe("TSP tree navigation writer", () => {
	it.each(["tree-navigate", "tree-navigate-summary"])("replays %s through exact activation, guarded summary and retained editor clear", async name => {
		await launchTsp();
		const directory = new URL("./tsp/fixtures/18.15.0/", import.meta.url);
		const messages = (await readFile(new URL(`${name}.messages.jsonl`, directory), "utf8")).trim().split("\n").map(line => JSON.parse(line) as { verb: string; body: unknown });
		const inputs = (await readFile(new URL(`${name}.events.jsonl`, directory), "utf8")).trim().split("\n")
			.map(line => JSON.parse(line) as { verb?: string; body?: TspRendererEvent; afterMessage: number })
			.filter((record): record is { verb: string; body: TspRendererEvent; afterMessage: number } => record.verb === "e" && !!record.body && !["ack", "resize", "theme", "motion"].includes(record.body.ev));
		let message = 0; let input = 0;
		const advance = () => {
			const boundary = inputs[input]?.afterMessage ?? messages.length;
			while (message < boundary) { const next = messages[message++]!; tspMessage(next.verb, next.body); }
		};
		const emitted: TspRendererEvent[] = [];
		pty.writes.mockImplementation((bytes: string) => {
			const match = /^\x1b_tsp;e;(.*)\x1b\\$/.exec(bytes);
			if (!match) return;
			const event = JSON.parse(match[1]!) as TspRendererEvent;
			if (["ack", "resize", "theme", "motion"].includes(event.ev)) return;
			expect(event).toEqual(inputs[input++]!.body);
			emitted.push(event);
			if (event.ev === "edit") expect(host.state.tspEditorRestore).toMatchObject({ text: "  Add a branch for the alternate fixture answer.\nKeep café 🧭 spacing.  \n", cleared: false });
			advance();
		});
		advance(); await connect();
		const epoch = host.tspSnapshot()!.epoch;
		host.tspQuestions({ hostId: host.id, generation: 1, epoch, connection: 1, revision: 1, connected: true, requests: [] });
		await host.submit("/tree");
		const target = treeSelector(host.tspSnapshot()!.surfaces)!;
		expect(target).not.toBeNull();
		await host.tspTreeActivate(1, epoch, target.surface.open.id, target.node.id, "00000003");
		if (name.endsWith("summary")) {
			const question = hookQuestions(host.tspSnapshot()!.surfaces, 1)[0]!;
			expect(question.title).toBe("Summarize branch?");
			await host.tspAnswer(1, { kind: "choose", sf: question.surfaceId, id: question.nodeId, target: question.nodeId, item: "0" }, epoch);
		}
		const facts = host.composerFacts();
		expect(facts.text).toBe("  Add a branch for the alternate fixture answer.\nKeep café 🧭 spacing.  \n");
		await host.takeEditorRestore(1, epoch, facts.surfaceId!, facts.editorId!, facts.text);
		expect(host.state.tspEditorRestore).toMatchObject({ text: facts.text, cleared: true });
		expect(host.composerFacts().text).toBe("");
		host.ackEditorRestore(host.state.tspEditorRestore!.id);
		await host.submit("/exit");
		expect(input).toBe(inputs.length);
		expect(emitted.filter(event => event.ev === "activate" && event.item === "00000003")).toHaveLength(1);
		expect(pty.writes).not.toHaveBeenCalledWith("\x03");
		await exit(0);
	});

	it.each(["selector", "missing", "disabled", "filter"] as const)("refuses a queued navigation after its %s changes", async change => {
		await launchTsp(); tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer(); await connect();
		const epoch = host.tspSnapshot()!.epoch;
		tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "layer", "s:1", null, { id: "layer", k: "col", c: [
			{ id: "tree", k: "picker", p: { layout: "tree", noun: "entries", order: ["entry"], items: [{ id: "entry", label: "Target" }], actions: [{ id: "switch", label: "Switch" }] } },
		] }]] });
		const gate = Promise.withResolvers<void>(); const entered = Promise.withResolvers<void>();
		const prior = host.withEditorInput(async () => { entered.resolve(); await gate.promise; }); await entered.promise;
		const navigation = host.tspTreeActivate(1, epoch, "s:1", "tree", "entry");
		const reason = { selector: "selector changed", missing: "no longer in omp's session tree", disabled: "disabled", filter: "hidden by omp's tree filter" }[change];
		const rejected = expect(navigation).rejects.toThrow(reason);
		tspMessage("f", { sf: "s:1", s: 3, ops: [["set", "tree", change === "selector" ? { layout: "rows" } : change === "missing" ? { items: [] } : change === "disabled" ? { items: [{ id: "entry", label: "Target", disabled: true }] } : { order: [] }]] });
		gate.resolve(); await prior; await rejected;
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes('"ev":"activate"'))).toBe(false);
		expect(host.state.error).toBeNull();
	});

	it("leaves a changed editor untouched before retaining a tree restoration", async () => {
		await launchTsp(); tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer(); await connect();
		const epoch = host.tspSnapshot()!.epoch;
		tspMessage("f", { sf: "s:1", s: 2, ops: [["set", "editor", { text: "Newer editor text" }]] });
		await expect(host.takeEditorRestore(1, epoch, "s:1", "editor", "Old restored text")).rejects.toThrow("editor changed");
		expect(host.composerFacts().text).toBe("Newer editor text");
		expect(host.state.tspEditorRestore).toBeNull();
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes('"ev":"edit"'))).toBe(false);
	});
});

/** omp18.15 live ask capture: rich ask owns dock, with no main editor or hook overlay and null focus. */
function tspAskDock(): void {
	tspMessage("o", { id: "s:1", mode: "inline", role: "omp.session" });
	tspMessage("f", { sf: "s:1", s: 1, ops: [
		["add", "main", "s:1", null, { id: "main", k: "col" }],
		["add", "dock", "s:1", null, { id: "dock", k: "col", c: [
			{ id: "ask", k: "col", p: { role: "omp.editor.ask" }, c: [
				{ id: "ask.question", k: "md", p: { role: "omp.ask.question", text: "First smoke question?" } },
				{ id: "ask.options", k: "list", p: { role: "omp.ask.options", selected: "sqlite" }, c: [{ id: "sqlite", k: "item", p: { label: "SQLite" } }] },
			] },
		] }],
		["add", "layer", "s:1", null, { id: "layer", k: "col" }],
		["focus", null],
	] });
}

describe("semantic transport", () => {
	it("launches a raw-byte Tern client unconditionally", async () => {
		await launchTsp();
		expect(parse(await readFile(pty.args[1]!, "utf8"))).not.toHaveProperty("composer");
		expect(pty.spawnOptions?.env).toMatchObject({ TERM_PROGRAM: "tern" });
		expect(pty.spawnOptions?.env).not.toHaveProperty("PI_TUI_NATIVE");
		expect(pty.spawnOptions?.encoding).toBeNull();
		expect(pty.spawnOptions).not.toHaveProperty("useConptyDll");
		expect(host.state.transport).toBe("tsp");
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspMessage("o", { id: "s:1", mode: "inline" });
		tspMessage("f", { sf: "s:1", s: 1, ops: [["add", "dock", "s:1", null, { id: "dock", k: "col", c: [{ id: "editor", k: "editor", p: { sendable: true, text: "" } }] }]] });
		await connect();
		const snapshot = host.tspSnapshot();
		expect(snapshot).toMatchObject({ hostId: host.id, generation: 1, negotiated: true });
		expect(snapshot?.surfaces[0]?.sequence).toBe(1);
		expect(broadcast).toHaveBeenCalledWith("host:tsp-patch", expect.objectContaining({ generation: 1 }));
		await host.tspEvent(1, { ev: "send", sf: "s:1", id: "editor", text: "/btw" });
		expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"text":"/btw"'));
		await expect(host.tspEvent(0, { ev: "send", sf: "s:1", id: "editor", text: "/btw" })).rejects.toThrow("session changed");
		await expect(host.tspEvent(1, { ev: "ack", sf: "s:1", s: 99 })).rejects.toThrow("main-owned");
	});

	it("drops an inherited TERN_TSP (case-insensitively) from host launches", async () => {
		inheritedEnv.value = { TERN_TSP: "0", tern_tsp: "0", PI_TUI_NATIVE: "1" };
		try {
			await launchTsp();
			expect(pty.spawnOptions?.env).toMatchObject({ TERM_PROGRAM: "tern" });
			expect(pty.spawnOptions?.env).not.toHaveProperty("TERN_TSP");
			expect(pty.spawnOptions?.env).not.toHaveProperty("tern_tsp");
			expect(pty.spawnOptions?.env).not.toHaveProperty("PI_TUI_NATIVE");
		} finally {
			inheritedEnv.value = {};
		}
	});

	it("publishes streamed frames once per screen refresh as a patch of the changed nodes", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer(); await connect();
		tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "main", "s:1", null, { id: "main", k: "col", c: [{ id: "reply", k: "text", p: { text: "" } }] }]] });
		const base = host.publishedTspSnapshot()!.revision;
		vi.mocked(broadcast).mockClear();
		const sent = (channel: string) => vi.mocked(broadcast).mock.calls.filter(call => call[0] === channel).map(call => call[1]);
		for (const [index, word] of ["one", " two", " three"].entries()) tspMessage("f", { sf: "s:1", s: 3 + index, ops: [["text", "reply", "append", word]] });
		expect(sent("host:tsp-patch")).toEqual([]);
		await vi.waitFor(() => expect(sent("host:tsp-patch")).toHaveLength(1));
		expect(sent("host:tsp-patch")[0]).toMatchObject({ base, surfaces: [{ reset: false, nodes: [{ id: "reply", k: "text", p: { text: "one two three" } }] }] });
		// Transcript text leaves the composer and availability alone, so host state is not re-sent.
		tspMessage("f", { sf: "s:1", s: 6, ops: [["text", "reply", "append", "!"]] });
		vi.mocked(broadcast).mockClear();
		host.publishedTspSnapshot();
		expect(vi.mocked(broadcast).mock.calls.map(call => call[0])).toEqual(["host:tsp-patch"]);
		// Any other update publishes at once, carrying frames still waiting for the refresh.
		tspMessage("f", { sf: "s:1", s: 7, ops: [["text", "reply", "append", "?"]] });
		vi.mocked(broadcast).mockClear();
		tspMessage("o", { id: "settings", mode: "screen" });
		expect(sent("host:tsp-patch")).toMatchObject([{ surfaces: [{ nodes: [{ id: "reply", p: { text: "one two three!?" } }] }, { reset: true }] }]);
	});

	it("keeps matched collab questions read-only through both event and answer routes", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] });
		tspComposer();
		await connect();
		const epoch = host.tspSnapshot()!.epoch;
		tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "layer", "s:1", null, { id: "layer", k: "col", c: [{ id: "hook", k: "overlay", p: { role: "omp.overlay.hook-select", head: "Choose" }, c: [{ id: "pick", k: "picker", p: { items: [{ id: "yes", label: "Yes" }] } }] }] }]] });
		const state = { hostId: host.id, generation: 1, epoch, connection: 1, revision: 1, connected: true, requests: [{ reqId: 4, kind: "select", title: "Choose", options: ["Yes"] }] };
		await vi.waitFor(() => expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"s":2')));
		const writesBeforeMirror = pty.writes.mock.calls.length;
		host.tspQuestions(state);
		expect(host.tspSnapshot()?.questionMatches).toMatchObject([{ status: "matched", reqId: 4 }]);
		await expect(host.tspEvent(1, { ev: "activate", sf: "s:1", id: "pick", item: "yes" }, epoch)).rejects.toThrow("guarded question");
		await expect(host.tspAnswer(1, { kind: "choose", sf: "s:1", id: "hook", target: "pick", item: "yes" }, epoch)).rejects.toThrow("matched");
		host.tspQuestions({ ...state, epoch: epoch - 1, revision: 2, requests: [] });
		expect(host.tspSnapshot()?.questionMatches?.[0]?.status).toBe("matched");
		host.tspQuestions({ ...state, revision: 2, requests: [] });
		expect(host.tspSnapshot()?.questionMatches?.[0]?.status).toBe("settling");
		expect(pty.writes).toHaveBeenCalledTimes(writesBeforeMirror);
		tspMessage("f", { sf: "s:1", s: 3, ops: [["del", "hook"]] });
		expect(host.tspSnapshot()?.questionMatches).toEqual([]);
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes('"ev":"activate"'))).toBe(false);
	});

	it("rejects malformed question mirrors and never writes payload answer fields to the PTY", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer(); await connect();
		await vi.waitFor(() => expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"ev":"ack"')));
		const writesBeforeMirror = pty.writes.mock.calls.length;
		const initial = host.tspSnapshot()!;
		const state = { hostId: host.id, generation: 1, epoch: initial.epoch, connection: 1, revision: 1, connected: true, requests: [] };
		for (const input of [undefined, null, [], { ...state, generation: "1" }, { ...state, revision: -1 }, { ...state, requests: [{ reqId: "4", kind: "editor", title: "Bad" }] }, { ...state, requests: [{ reqId: 4, kind: "select", title: "Bad", options: [3] }] }, { ...state, answer: "yes", ev: "activate" }]) {
			host.tspQuestions(input);
			expect(host.tspSnapshot()?.revision).toBe(initial.revision);
			expect(pty.writes).toHaveBeenCalledTimes(writesBeforeMirror);
		}
		host.tspQuestions({ ...state, requests: [{ reqId: 4, kind: "editor", title: "Question", prefill: "", answer: "yes", value: "yes", ev: "send", sf: "s:1", id: "editor" }] });
		expect(host.tspSnapshot()?.revision).toBe(initial.revision + 1);
		expect(pty.writes).toHaveBeenCalledTimes(writesBeforeMirror);
	});
	it.each(["select", "confirm", "input", "editor"] as const)("answers an unmatched %s through the application writer and waits for node departure", async kind => {
		await launchTsp(); tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer(); await connect();
		const epoch = host.tspSnapshot()!.epoch;
		const text = kind === "input" || kind === "editor";
		const node = { id: "hook", k: "overlay", p: { role: `omp.overlay.hook-${kind}`, head: "Local question" }, c: text
			? [{ id: "field", k: kind, p: { text: "seed" } }, { id: "submit", k: "text", p: { text: "Submit", actions: { click: "submit" } } }]
			: [{ id: "pick", k: "picker", p: { items: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] } }] };
		tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "hook", "s:1", null, node]] });
		host.tspQuestions({ hostId: host.id, generation: 1, epoch, connection: 1, revision: 1, connected: true, requests: [] });
		const answer = text ? { kind: "text", sf: "s:1", id: "hook", target: "field", text: "Answer", len: 4 } : { kind: "choose", sf: "s:1", id: "hook", target: "pick", item: "yes" };
		await host.tspAnswer(1, answer, epoch);
		expect(host.tspSnapshot()?.questionMatches).toMatchObject([{ status: "answering" }]);
		await expect(host.tspAnswer(1, answer, epoch)).rejects.toThrow("answering");
		const output = pty.writes.mock.calls.map(([bytes]) => String(bytes)).join("");
		expect(output).toContain(text ? '"ev":"edit"' : '"ev":"activate"');
		if (text) expect(output).toContain('"id":"submit","act":"submit"');
		tspMessage("f", { sf: "s:1", s: 3, ops: [["del", "hook"]] });
		expect(host.tspSnapshot()?.questionMatches).toEqual([]);
	});

	it("refuses unavailable, ambiguous, stale and missing hook answers without answer bytes", async () => {
		await launchTsp(); tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer(); await connect();
		const epoch = host.tspSnapshot()!.epoch;
		tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "hook", "s:1", null, { id: "hook", k: "overlay", p: { role: "omp.overlay.hook-select", head: "Choose" }, c: [{ id: "pick", k: "picker", p: { items: [{ id: "yes", label: "Yes" }] } }] }]] });
		const answer = { kind: "choose", sf: "s:1", id: "hook", target: "pick", item: "yes" };
		await expect(host.tspAnswer(1, answer, epoch)).rejects.toThrow("unavailable");
		const state = { hostId: host.id, generation: 1, epoch, connection: 1, revision: 1, connected: true, requests: [{ reqId: 4, kind: "select", title: "Other", options: ["No"] }] };
		host.tspQuestions(state);
		await expect(host.tspAnswer(1, answer, epoch)).rejects.toThrow("ambiguous");
		host.tspQuestions({ ...state, revision: 2, requests: [] });
		await expect(host.tspAnswer(0, answer, epoch)).rejects.toThrow("session changed");
		await expect(host.tspAnswer(1, answer, epoch - 1)).rejects.toThrow("restarted");
		for (const key of ["enter", "\r", "x"]) await expect(host.keys(key, 1, epoch)).rejects.toThrow("Raw keys");
		tspMessage("f", { sf: "s:1", s: 3, ops: [["del", "hook"]] });
		await expect(host.tspAnswer(1, answer, epoch)).rejects.toThrow("node is no longer available");
		expect(pty.writes.mock.calls.some(([bytes]) => /"ev":"(?:activate|edit|action)"/.test(String(bytes)))).toBe(false);
	});
	it("rechecks a newly matched question after a local answer enters the application queue", async () => {
		await launchTsp(); tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer(); await connect();
		const epoch = host.tspSnapshot()!.epoch;
		tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "hook", "s:1", null, { id: "hook", k: "overlay", p: { role: "omp.overlay.hook-select", head: "Choose" }, c: [{ id: "pick", k: "picker", p: { items: [{ id: "yes", label: "Yes" }] } }] }]] });
		const state = { hostId: host.id, generation: 1, epoch, connection: 1, revision: 1, connected: true, requests: [] };
		host.tspQuestions(state);
		const queued = host.tspAnswer(1, { kind: "choose", sf: "s:1", id: "hook", target: "pick", item: "yes" }, epoch);
		const rejected = expect(queued).rejects.toThrow("matched");
		host.tspQuestions({ ...state, revision: 2, requests: [{ reqId: 4, kind: "select", title: "Choose", options: ["Yes"] }] });
		await rejected;
		await expect(host.keys("escape", 1, epoch)).rejects.toThrow("matched");
		expect(pty.writes.mock.calls.some(([bytes]) => /"ev":"(?:activate|edit|action)"/.test(String(bytes)))).toBe(false);
	});
	it("cancels an unmatched hook with its declared close action instead of raw Escape", async () => {
		await launchTsp(); tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer(); await connect();
		const epoch = host.tspSnapshot()!.epoch;
		tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "hook", "s:1", null, { id: "hook", k: "picker", p: { title: "Choose", noun: "options", layout: "rows", items: [{ id: "0", label: "Yes" }], actions: [{ id: "confirm", label: "Select" }, { id: "close", label: "Cancel" }] } }]] });
		host.tspQuestions({ hostId: host.id, generation: 1, epoch, connection: 1, revision: 1, connected: true, requests: [] });
		await host.keys("escape", 1, epoch);
		expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"id":"hook","act":"close"'));
		expect(host.tspSnapshot()?.questionMatches).toMatchObject([{ status: "answering" }]);
	});

	it.each(["darwin", "linux", "win32"] as const)("always launches TSP on %s even when VOMP_TSP=0 is set in the environment", async platform => {
		await exit(0);
		vi.stubEnv("VOMP_TSP", "0");
		vi.stubGlobal("process", new Proxy(process, { get: (target, key) => key === "platform" ? platform : Reflect.get(target, key) }));
		host = new SessionHost({ cwd: tmpdir() });
		await host.start();
		expect(host.state.transport).toBe("tsp");
		expect(pty.spawnOptions?.env).toMatchObject({ TERM_PROGRAM: "tern" });
		expect(pty.spawnOptions?.env).not.toHaveProperty("PI_TUI_NATIVE");
		expect(pty.spawnOptions?.env).not.toHaveProperty("OMP_TUI_DEBUG");
		expect(pty.spawnOptions).toMatchObject({ encoding: null });
		expect(pty.spawnOptions?.useConptyDll === true).toBe(platform === "win32");
		const overlay = parse(await readFile(pty.args[1]!, "utf8"));
		expect(overlay).not.toHaveProperty("composer");
		expect(overlay.statusLine).toMatchObject({ preset: "full", compactThinkingLevel: false, segmentOptions: { model: { showThinkingLevel: true } } });
		expect(overlay.statusLine).not.toHaveProperty("leftSegments");
		expect(overlay.statusLine).not.toHaveProperty("rightSegments");
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer();
		await connect();
		await host.submit("Default semantic message");
		expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"ev":"send"'));
		expect(host.state.transport).toBe("tsp");
	});

	it("uses bundled ConPTY and raw bytes for a Windows TSP host", async () => {
		await launchTsp("win32");
		expect(pty.spawnOptions?.env).toMatchObject({ TERM_PROGRAM: "tern" });
		expect(pty.spawnOptions?.env).not.toHaveProperty("PI_TUI_NATIVE");
		expect(pty.spawnOptions?.env).not.toHaveProperty("OMP_TUI_DEBUG");
		expect(pty.spawnOptions).toMatchObject({ encoding: null, useConptyDll: true });
		expect(parse(await readFile(pty.args[1]!, "utf8"))).not.toHaveProperty("composer");
		expect(host.state.transport).toBe("tsp");
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer();
		await connect();
		expect(host.tspSnapshot()).toMatchObject({ negotiated: true, lifecycle: "live" });
		await host.tspEvent(1, { ev: "send", sf: "s:1", id: "editor", text: "café 🐢" });
		expect(pty.writes).toHaveBeenCalledWith(expect.stringMatching(/^\x1b_tsp;e;.*"text":"café 🐢".*\x1b\\$/));
	});

	it.each([1, 13, 197])("replays missing-resume startup bytes in %i-byte reads with fresh-chat recovery", async size => {
		await launchTsp("darwin", false, "/tmp/vomp-fixture/missing-session.jsonl");
		const raw = await readFile(new URL("./tsp/fixtures/18.15.0/startup-missing-resume.raw.bin", import.meta.url));
		for (let offset = 0; offset < raw.length; offset += size) pty.data?.(raw.subarray(offset, offset + size));
		await exit(1);
		expect(host.state).toMatchObject({
			transport: "tsp", exitCode: 1, resumeFileMissing: true, restoreAvailable: false,
			exitReason: 'Error: Session "/tmp/vomp-fixture/missing-session.jsonl" not found.',
		});
		expect(host.tspSnapshot()?.surfaces).toEqual([]);
	});

	it("keeps the composer accepting input after the recorded no-model warning", async () => {
		await launchTsp();
		const messages = (await readFile(new URL("./tsp/fixtures/18.15.0/startup-no-model.messages.jsonl", import.meta.url), "utf8")).trim().split("\n").map(line => JSON.parse(line));
		for (const message of messages) {
			tspMessage(message.verb, message.body);
			if (JSON.stringify(message.body).includes("No default model selected.")) break;
		}
		await connect();
		expect(host.state.exitReason).toBeNull();
		expect(host.state.notices).toEqual([]);
		expect(host.tspSnapshot()?.availability).toEqual({ available: true, reason: null });
		await host.submit("Recorded no-model composer input");
		expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"text":"Recorded no-model composer input"'));
	});

	it("retains a raw startup diagnostic even when a same-chunk clear removes painted rows", async () => {
		await launchTsp();
		pty.data?.(Buffer.from("Error: before TUI\r\n\x1b[2J\x1b[Hordinary output"));
		await exit(1);
		expect(host.state.exitReason).toBe("Error: before TUI");
	});

	it("bounds pre-surface diagnostics to eight lines and strips split terminal escapes", async () => {
		await launchTsp();
		const bytes = Buffer.from('\x1b]0;Error: hidden title\x07' + Array.from({ length: 12 }, (_, i) => `\x1b[31mError: café ${i + 1}\x1b[0m\r\n`).join("") + '\x1bPError: hidden DCS\x1b\\');
		for (const byte of bytes) pty.data?.(Buffer.from([byte]));
		await exit(1);
		expect(host.state.exitReason?.split("\n")).toEqual(Array.from({ length: 8 }, (_, i) => `Error: café ${i + 5}`));
	});

	it("bounds a pre-surface diagnostic to 1,200 characters without a final newline", async () => {
		await launchTsp();
		pty.data?.(Buffer.from(`\x1b[31mError: ${"large ".repeat(1000)}\x1b[0m`));
		await exit(1);
		expect(host.state.exitReason).toHaveLength(1200);
		expect(host.state.exitReason?.endsWith("…")).toBe(true);
		expect(host.state.resumeFileMissing).toBe(false);
	});

	it("does not offer missing-resume recovery for another file or a successful TSP exit", async () => {
		await launchTsp("darwin", false, "/tmp/another-session.jsonl");
		const raw = await readFile(new URL("./tsp/fixtures/18.15.0/startup-missing-resume.raw.bin", import.meta.url));
		pty.data?.(raw);
		await exit(1);
		expect(host.state.resumeFileMissing).toBe(false);
		expect(host.state.exitReason).toContain("missing-session.jsonl");
		await launchTsp("darwin", false, "/tmp/vomp-fixture/missing-session.jsonl");
		pty.data?.(raw);
		await exit(0);
		expect(host.state.exitReason).toBeNull();
		expect(host.state.resumeFileMissing).toBe(false);
	});

	it("keeps OSC status on the non-TSP path and stops diagnostics when a surface opens", async () => {
		await launchTsp();
		pty.data?.(Buffer.from("Error: raw startup café\r\n"));
		tspMessage("q", { q: "hello", v: [1] });
		tspMessage("o", { id: "s:1", mode: "inline" });
		tspMessage("f", { sf: "s:1", s: 1, ops: [["add", "main", "s:1", null, { id: "main", k: "text", p: { text: "Error: semantic text is not a startup diagnostic" } }]] });
		pty.data?.(Buffer.from("Error: post-surface output\r\n\x1b]7501;state=working:app=omp\x07"));
		await vi.waitFor(() => expect(host.state.programStatus).toMatchObject({ state: "working" }));
		expect(broadcast).not.toHaveBeenCalledWith("host:data", expect.objectContaining({ data: expect.stringContaining("semantic text") }));
		await exit(1);
		expect(host.state.exitReason).toBeNull();
		expect(host.state.notices).toEqual([]);
	});

	it("returns protocol credits while unsupported painted input is refused without host error", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1] });
		tspMessage("o", { id: "s:1", mode: "inline" });
		await connect();
		await expect(host.withEditorInput(async input => input.assertOpen())).rejects.toThrow("semantic UI is not ready");
		tspMessage("f", { sf: "s:1", s: 1, ops: [] });
		await vi.waitFor(() => expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"ev":"ack"')));
		expect(host.state.error).toBeNull();
	});

	it("rechecks generations for semantic input waiting on the application queue", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer();
		await connect();
		const queued = host.tspEvent(1, { ev: "send", sf: "s:1", id: "editor", text: "/btw" });
		const rejected = expect(queued).rejects.toThrow("session changed");
		pty.events.onHostClose?.("room");
		await rejected;
	});

	it("submits plain text using semantic readiness", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] });
		tspComposer("s:1", "editor", false);
		await connect();
		await expect(host.submit("hello")).rejects.toThrow("not ready");
		tspMessage("f", { sf: "s:1", s: 2, ops: [["set", "editor", { sendable: true }]] });
		await host.submit("/btw", "steer");
		expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"ev":"send","sf":"s:1","id":"editor","text":"/btw"'));
		await host.submit("hello", "followUp");
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes('"ev":"edit"') && String(bytes).endsWith("\x11"))).toBe(true);
		await host.submit("!pwd");
		pty.writes.mockImplementation((bytes: string) => { if (bytes === "\x1b[200~pasted text\x1b[201~") tspMessage("f", { sf: "s:1", s: 3, ops: [["set", "editor", { text: "pasted text" }]] }); });
		await host.paste("pasted text");
		await expect(host.submit("")).rejects.toThrow("Enter a message");
		expect(host.state.error).toBeNull();
		await host.keys("escape", host.state.generation, host.tspSnapshot()!.epoch);
		expect(pty.writes).toHaveBeenCalledWith("\x1b");
	});

	it("gates semantic submits and edits while exact-transfer recovery blocks input", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] });
		tspComposer();
		await connect();
		host.setEditorTransferBlocked("Recover the displaced draft first.");
		await expect(host.submit("hello")).rejects.toThrow("Recover");
		await expect(host.tspEvent(1, { ev: "edit", sf: "s:1", id: "editor", from: 0, to: 0, text: "hello", cursor: 5, len: 0 })).rejects.toThrow("Recover");
		expect(host.state.error).toBeNull();
	});

	it("returns Escape-dequeued text once and clears omp's editor through edit", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send", "edit", "undo"] });
		tspComposer();
		await connect();
		const epoch = host.tspSnapshot()!.epoch;
		tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "queue", "dock", null, { id: "queue", k: "col", p: { role: "omp.queue" }, c: [{ id: "queued", k: "row", p: { role: "omp.queue.item" }, c: [{ id: "queued-text", k: "text", p: { text: "Queued follow-up" } }] }] }]] });
		pty.writes.mockImplementation((bytes: string) => {
			if (bytes === "\x1b") tspMessage("f", { sf: "s:1", s: 3, ops: [["del", "queue"], ["text", "editor", "append", "Queued follow-up"]] });
			if (bytes.includes('"ev":"edit"')) tspMessage("f", { sf: "s:1", s: 4, ops: [["set", "editor", { text: "", cursor: 0 }]] });
		});
		await expect(host.keys("escape", 1, epoch)).resolves.toBeUndefined();
		const capture = host.state.tspEditorRestore!;
		expect(capture).toMatchObject({ text: "Queued follow-up", cleared: true });
		host.ackEditorRestore(capture.id);
		expect(host.composerFacts()).toMatchObject({ text: "", queued: [] });
		expect(pty.writes.mock.calls.filter(([bytes]) => String(bytes).includes('"ev":"edit"'))).toHaveLength(1);
		await host.keys("undo", 1, epoch);
		expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"ev":"undo"'));
	});

	it("refuses a same-epoch replacement during Escape restore without clearing its text", async () => {
		await launchTsp(); tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer(); await connect();
		const epoch = host.tspSnapshot()!.epoch;
		tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "queue", "dock", null, { id: "queue", k: "row", p: { role: "omp.queue.item" } }]] });
		pty.writes.mockImplementation((bytes: string) => {
			if (bytes === "\x1b") { tspMessage("x", { id: "s:1", keep: false }); tspComposer("replacement", "replacement-editor"); tspMessage("f", { sf: "replacement", s: 2, ops: [["set", "replacement-editor", { text: "Private replacement draft" }]] }); }
		});
		await expect(host.keys("escape", 1, epoch)).rejects.toThrow("original editor changed");
		expect(host.composerFacts().text).toBe("Private replacement draft");
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes('"ev":"edit"'))).toBe(false);
		expect(host.state.tspEditorRestore).toBeNull();
	});

	it.each(["delayed", "epoch"] as const)("retains restored text before clear and through %s confirmation", async outcome => {
		await launchTsp(); tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer(); await connect();
		const epoch = host.tspSnapshot()!.epoch;
		tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "queue", "dock", null, { id: "queue", k: "row", p: { role: "omp.queue.item" } }]] });
		pty.writes.mockImplementation((bytes: string) => {
			if (bytes === "\x1b") tspMessage("f", { sf: "s:1", s: 3, ops: [["del", "queue"], ["set", "editor", { text: "Saved queued text" }]] });
			if (bytes.includes('"ev":"edit"')) {
				expect(host.state.tspEditorRestore).toMatchObject({ text: "Saved queued text", cleared: false });
				if (outcome === "epoch") { tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer(); tspMessage("f", { sf: "s:1", s: 2, ops: [["set", "editor", { text: "New epoch draft" }]] }); }
			}
		});
		const restoring = host.keys("escape", 1, epoch);
		const rejected = outcome === "epoch" ? expect(restoring).rejects.toThrow("restored message is saved") : null;
		await vi.waitFor(() => expect(host.state.tspEditorRestore?.text).toBe("Saved queued text"));
		if (outcome === "delayed") { tspMessage("f", { sf: "s:1", s: 4, ops: [["set", "editor", { text: "" }]] }); await restoring; }
		else { await rejected; expect(host.composerFacts().text).toBe("New epoch draft"); }
		const capture = host.state.tspEditorRestore!;
		await host.retryEditorRestore(capture.id); await host.retryEditorRestore(capture.id);
		expect(host.state.tspEditorRestore).toMatchObject({ text: "Saved queued text", cleared: true });
		expect(pty.writes.mock.calls.filter(([bytes]) => String(bytes).includes('"ev":"edit"'))).toHaveLength(1);
		host.ackEditorRestore(capture.id); expect(host.state.tspEditorRestore).toBeNull();
	});

	it("keeps a suspended restoration blocked until the original editor resumes and clears", async () => {
		await launchTsp(); tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer(); await connect();
		const epoch = host.tspSnapshot()!.epoch;
		tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "queue", "dock", null, { id: "queue", k: "row", p: { role: "omp.queue.item" } }]] });
		let clears = 0;
		pty.writes.mockImplementation((bytes: string) => {
			if (bytes === "\x1b") tspMessage("f", { sf: "s:1", s: 3, ops: [["del", "queue"], ["set", "editor", { text: "Retained queued text" }]] });
			if (bytes.includes('"ev":"edit"')) {
				if (++clears === 1) tspMessage("f", { sf: "s:1", s: 4, ops: [["suspend"]] });
				else tspMessage("f", { sf: "s:1", s: 6, ops: [["set", "editor", { text: "" }]] });
			}
		});
		await expect(host.keys("escape", 1, epoch)).rejects.toThrow("restored message is saved");
		const capture = host.state.tspEditorRestore!;
		await expect(host.retryEditorRestore(capture.id)).rejects.toThrow("temporarily unavailable");
		expect(host.state.tspEditorRestore).toMatchObject({ text: "Retained queued text", cleared: false });
		expect(() => host.ackEditorRestore(capture.id)).toThrow("Recover");
		await expect(host.submit("Another message")).rejects.toThrow("Recover the restored message");
		expect(clears).toBe(1);
		tspMessage("f", { sf: "s:1", s: 5, ops: [["resume"]] });
		expect(host.composerFacts().text).toBe("Retained queued text");
		await host.retryEditorRestore(capture.id);
		expect(host.state.tspEditorRestore).toMatchObject({ text: "Retained queued text", cleared: true });
		expect(host.composerFacts().text).toBe("");
		expect(clears).toBe(2);
		host.ackEditorRestore(capture.id);
		expect(host.state.tspEditorRestore).toBeNull();
	});

	it.each(["text", "editor", "surface"] as const)("rejects follow-up after its original %s changes in the host input queue", async change => {
		await launchTsp(); tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer(); await connect();
		const gate = Promise.withResolvers<void>(); const entered = Promise.withResolvers<void>();
		const prior = host.withEditorInput(async () => { entered.resolve(); await gate.promise; }); await entered.promise;
		const queued = host.submit("Follow-up", "followUp"); const rejected = expect(queued).rejects.toThrow("editor changed");
		if (change === "text") tspMessage("f", { sf: "s:1", s: 2, ops: [["set", "editor", { text: "Newer text" }]] });
		else if (change === "surface") tspComposer();
		else tspMessage("f", { sf: "s:1", s: 2, ops: [["del", "editor"], ["add", "editor", "dock", null, { id: "editor", k: "editor", p: { text: "", sendable: true } }], ["focus", "editor"]] });
		gate.resolve(); await prior; await rejected;
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes('"ev":"edit"'))).toBe(false);
	});

	it("holds a follow-up behind an attaching paste and preserves its image marker", async () => {
		await launchTsp(); tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer(); await connect();
		const paste = host.paste("/tmp/image.png"); const follow = host.submit("Follow-up", "followUp");
		await vi.waitFor(() => expect(pty.writes).toHaveBeenCalledWith("\x1b[200~/tmp/image.png\x1b[201~"));
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes('"ev":"edit"'))).toBe(false);
		tspMessage("f", { sf: "s:1", s: 2, ops: [["set", "editor", { text: "IMAGE #1 " }], ["add", "chips", "dock", null, { id: "chips", k: "row", p: { role: "omp.composer.chips" }, c: [{ id: "image", k: "image", p: { alt: "Attached" } }] }]] });
		await paste; await follow;
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes('"text":"IMAGE #1 Follow-up"') && String(bytes).endsWith("\x11"))).toBe(true);
	});

	it.each(["gone", "changed", "editor", "surface"] as const)("guards Tab capture when the ghost or target is %s", async change => {
		await launchTsp(); tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer(); await connect();
		tspMessage("f", { sf: "s:1", s: 2, ops: [["set", "editor", { ghost: "Original ghost" }]] });
		const gate = Promise.withResolvers<void>(); const entered = Promise.withResolvers<void>();
		const taking = host.withEditorInput(async input => { entered.resolve(); if (change === "gone" || change === "changed") await gate.promise; await input.keys("tab", "Original ghost"); });
		const rejected = expect(taking).rejects.toThrow(change === "gone" || change === "changed" ? "suggestion changed" : "original editor changed");
		await entered.promise;
		if (change === "gone" || change === "changed") { tspMessage("f", { sf: "s:1", s: 3, ops: [["set", "editor", { ghost: change === "gone" ? "" : "Different ghost" }]] }); gate.resolve(); }
		else {
			await vi.waitFor(() => expect(pty.writes).toHaveBeenCalledWith("\t"));
			if (change === "surface") tspComposer();
			else tspMessage("f", { sf: "s:1", s: 3, ops: [["del", "editor"], ["add", "editor", "dock", null, { id: "editor", k: "editor", p: { text: "Replacement", sendable: true } }], ["focus", "editor"]] });
		}
		await rejected;
		if (change === "gone" || change === "changed") expect(pty.writes).not.toHaveBeenCalledWith("\t");
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes('"ev":"edit"'))).toBe(false);
	});

	it.each(["ordered", "early-successor"] as const)("refreshes omp's editor after a same-process room replacement (%s)", async order => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer(); await connect();
		const epoch = host.tspSnapshot()!.epoch;
		vi.useFakeTimers();
		pty.writes.mockClear();
		if (order === "early-successor") { pty.room = "replacement"; pty.events.onHostOpen?.("replacement"); }
		pty.events.onHostClose?.("room");
		expect(host.state.tspAvailability?.available).toBe(false);
		if (order === "ordered") await connect("replacement");
		await vi.waitFor(() => expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"ev":"gone","ids":["s:1"]')));
		expect(host.tspSnapshot()).toMatchObject({ generation: 2, epoch, lifecycle: "transitioning", surfaces: [] });
		await expect(host.submit("Not before omp refreshes")).rejects.toThrow("semantic UI is not ready");
		tspComposer("s:2", "fresh-editor");
		await vi.waitFor(() => expect(host.state.tspAvailability?.available).toBe(true));
		expect(host.tspSnapshot()).toMatchObject({ generation: 2, epoch, lifecycle: "live", documentGeneration: 2 });
		await host.submit("Fresh room input");
		expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"sf":"s:2","id":"fresh-editor","text":"Fresh room input"'));
		await expect(host.tspEvent(1, { ev: "visible", sf: "s:2", visible: true }, epoch)).rejects.toThrow("session changed");
		await vi.advanceTimersByTimeAsync(5001);
		expect(host.state.tspFailed).toBe(false);
	});

	it.each(["session", "epoch", "process"] as const)("does not refresh or adopt a previous %s across room replacement", async changed => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer(); await connect();
		pty.events.onHostClose?.("room");
		if (changed === "epoch") {
			tspMessage("q", { q: "hello", v: [1], features: ["send"] });
			tspComposer();
		}
		if (changed === "process") pty.collabHosts = [{ instanceId: "replacement-process", generation: 2, pid: 456, startedAt: Date.now(), sessionId: "old", cwd: "/tmp" }];
		pty.writes.mockClear();
		await connect("replacement", changed === "session" ? "new" : "old");
		await Promise.resolve();
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes('"ev":"gone"'))).toBe(false);
		expect(host.state.tspAvailability?.available).toBe(false);
		await expect(host.submit("Never adopt old input")).rejects.toThrow("semantic UI is not ready");
	});

	it.each(["no-response", "open-without-frame", "fullscreen-menu"] as const)("fails bounded semantic recovery after %s and permits Restart", async response => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer(); await connect();
		if (response === "fullscreen-menu") tspMessage("o", { id: "menu", mode: "screen" });
		vi.useFakeTimers();
		pty.events.onHostClose?.("room");
		await connect("replacement");
		await vi.waitFor(() => expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"ev":"gone"')));
		if (response === "open-without-frame") tspMessage("o", { id: "s:2", mode: "inline", role: "omp.session" });
		expect(host.tspSnapshot()?.lifecycle).toBe("transitioning");
		await vi.advanceTimersByTimeAsync(5001);
		expect(host.state.tspFailed).toBe(true);
		expect(host.tspSnapshot()).toMatchObject({ lifecycle: "failed", failure: expect.stringContaining("did not refresh"), availability: { available: false, reason: expect.stringContaining("Restart omp") } });
		expect(await host.prepareRestart(host.state.generation, host.tspSnapshot()!.epoch)).toBe(false);
	});

	it.each(["A-to-B", "A-to-B-to-A"] as const)("invalidates a queued refresh when the native session changes %s", async change => {
		vi.useFakeTimers();
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer(); await connect();
		const original = TspSession.prototype.refreshInlineSurface;
		const refresh = vi.spyOn(TspSession.prototype, "refreshInlineSurface").mockImplementation(function (this: TspSession, isCurrent) {
			original.call(this, () => {
				pty.location = { cwd: "/tmp", sessionFile: null, sessionId: "other" };
				vi.advanceTimersByTime(500);
				if (change === "A-to-B-to-A") {
					pty.location = { cwd: "/tmp", sessionFile: null, sessionId: "old" };
					vi.advanceTimersByTime(500);
				}
				return isCurrent();
			});
		});
		try {
			pty.events.onHostClose?.("room");
			pty.room = "replacement";
			pty.events.onHostOpen?.("replacement");
			await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
			expect(host.state.sessionId).toBe(change === "A-to-B-to-A" ? "old" : "other");
			expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes('"ev":"gone"'))).toBe(false);
			expect(host.tspSnapshot()?.surfaces[0]?.open.id).toBe("s:1");
			expect(host.state.tspAvailability?.available).toBe(false);
			await vi.advanceTimersByTimeAsync(5001);
			expect(host.state.tspFailed).toBe(false);
		} finally { refresh.mockRestore(); }
	});

	it("keeps semantic input current when only the relay guest drops and resyncs", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer(); await connect();
		const before = host.tspSnapshot()!;
		pty.writes.mockClear();
		pty.events.onGuestDropped?.("room", 5 * 1024 * 1024);
		expect(host.tspSnapshot()).toMatchObject({ generation: before.generation, epoch: before.epoch, lifecycle: "live", availability: { available: true } });
		expect(pty.writes).not.toHaveBeenCalled();
		await host.submit("Guest resynced, same editor");
		expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"sf":"s:1","id":"editor","text":"Guest resynced, same editor"'));
	});

	it("keeps old surface generations stale across room changes and submits only to a fresh surface", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer("s:old", "old-editor");
		await connect();
		expect(host.tspSnapshot()).toMatchObject({ lifecycle: "live", documentGeneration: 1 });
		pty.events.onHostClose?.("room");
		expect(host.tspSnapshot()).toMatchObject({ lifecycle: "transitioning", documentGeneration: null });
		await connect("room2", "new");
		expect(host.tspSnapshot()).toMatchObject({ generation: 2, lifecycle: "transitioning" });
		await expect(host.submit("hello")).rejects.toThrow("semantic UI is not ready");
		tspComposer("s:new", "new-editor");
		expect(host.tspSnapshot()).toMatchObject({ lifecycle: "live", generation: 2 });
		expect(host.tspSnapshot()?.surfaces.map(surface => [surface.open.id, surface.documentGeneration])).toEqual([["s:old", null], ["s:new", 2]]);
		await host.submit("/btw");
		expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"sf":"s:new","id":"new-editor","text":"/btw"'));
		expect(pty.writes).not.toHaveBeenCalledWith(expect.stringContaining('"ev":"send","sf":"s:old"'));
		await expect(host.tspEvent(2, { ev: "visible", sf: "s:old", visible: true })).rejects.toThrow("earlier session");
	});

	it("marks documents unavailable on exit without a close and never copies them into a replacement host", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer();
		await connect();
		const previous = host;
		await exit(1);
		expect(previous.tspSnapshot()).toMatchObject({ lifecycle: "exited", documentGeneration: null });
		expect(previous.tspSnapshot()?.surfaces[0]?.documentGeneration).toBeNull();
		await launchTsp();
		expect(host.tspSnapshot()?.surfaces).toEqual([]);
		expect(host.tspSnapshot()?.hostId).not.toBe(previous.id);
	});

	it.each([
		{ bytes: "\x1b_tsp;f;{\x1b\\", diagnostic: "Invalid TSP JSON" },
		{ bytes: '\x1b_tsp;o;{"id":42,"mode":"inline"}\x1b\\', diagnostic: "Invalid TSP surface" },
	])("publishes restartable protocol failure after negotiation: $diagnostic", async ({ bytes, diagnostic }) => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer();
		await connect();
		expect(host.tspSnapshot()?.lifecycle).toBe("live");
		expect(host.state.tspFailed).toBe(false);
		vi.mocked(broadcast).mockClear();
		pty.data?.(Buffer.from(bytes));
		expect(host.tspSnapshot()).toMatchObject({ lifecycle: "failed", negotiated: true, failure: expect.stringContaining(diagnostic) });
		expect(host.state.tspFailed).toBe(true);
		expect(host.state.tspAvailability).toMatchObject({ available: false, reason: expect.stringContaining(diagnostic) });
		expect(broadcast).toHaveBeenCalledWith("host:state", expect.objectContaining({ hostId: host.id, tspFailed: true }));
		expect(broadcast).toHaveBeenCalledWith("host:tsp-patch", expect.objectContaining({ lifecycle: "failed" }));
		// A fresh hello is the only protocol transition that clears the failed epoch.
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		expect(host.state.tspFailed).toBe(false);
		expect(host.tspSnapshot()?.failure).toBeNull();
		tspComposer();
		expect(host.tspSnapshot()?.lifecycle).toBe("live");
	});

	it.each([null, [2]])("shows bounded negotiation failure for absent or incompatible hello %j", async versions => {
		await launchTsp("darwin", true);
		pty.data?.(Buffer.from("classic output"));
		if (versions) tspMessage("q", { q: "hello", v: versions });
		await vi.advanceTimersByTimeAsync(10_001);
		expect(host.tspSnapshot()).toMatchObject({ lifecycle: "failed", negotiated: false, failure: "omp did not start its semantic screen" });
		expect(host.state.tspFailed).toBe(true);
		expect(host.state.error).toBeNull();
	});

	it("cancels failed-negotiation reporting after a supported hello or process exit", async () => {
		await launchTsp("darwin", true);
		tspMessage("q", { q: "hello", v: [1] });
		tspMessage("o", { id: "s:1", mode: "inline" });
		await vi.advanceTimersByTimeAsync(10_001);
		expect(host.tspSnapshot()?.failure).toBeNull();
		pty.exit?.({ exitCode: 0 });
		await vi.advanceTimersByTimeAsync(100);
		expect(host.tspSnapshot()?.lifecycle).toBe("exited");
		expect(host.tspSnapshot()?.failure).toBeNull();
	});

	it("fails a negotiated hello that never opens a surface after five seconds", async () => {
		await launchTsp("darwin", true);
		tspMessage("q", { q: "hello", v: [1] });
		await vi.advanceTimersByTimeAsync(4999);
		expect(host.state.tspFailed).toBe(false);
		await vi.advanceTimersByTimeAsync(2);
		expect(host.state.tspFailed).toBe(true);
		expect(host.tspSnapshot()?.failure).toBe("omp did not start its semantic screen");
	});

	it("does not diagnose a silent process as a failed handshake until output arrives", async () => {
		await launchTsp("darwin", true);
		await vi.advanceTimersByTimeAsync(10_001);
		expect(host.tspSnapshot()?.failure).toBeNull();
		pty.data?.(Buffer.from("late classic output"));
		await vi.advanceTimersByTimeAsync(1);
		expect(host.state.tspFailed).toBe(true);
	});


	it("blocks submission for nonmodal overlays and screen surfaces and exposes the reason", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer(); await connect();
		expect(host.state.tspAvailability?.available).toBe(true);
		tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "layer", "s:1", null, { id: "layer", k: "col", c: [{ id: "overlay", k: "overlay", p: { modal: false } }] }]] });
		expect(published().tspAvailability).toMatchObject({ available: false, reason: expect.stringContaining("menu") });
		await expect(host.submit("hello")).rejects.toThrow("menu");
		tspMessage("f", { sf: "s:1", s: 3, ops: [["del", "overlay"]] });
		tspMessage("o", { id: "settings", mode: "screen" });
		await expect(host.submit("hello")).rejects.toThrow("Close the omp screen");
		tspMessage("x", { id: "settings", keep: false });
		expect(host.state.tspAvailability?.available).toBe(true);
	});

	it("publishes the rich ask owner for a current no-editor surface without permitting semantic submission", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspAskDock(); await connect();
		const snapshot = host.tspSnapshot()!;
		expect(snapshot).toMatchObject({ negotiated: true, lifecycle: "live", questionMatches: [], availability: { available: false, reasonCode: "ask-editor" } });
		expect(snapshot.surfaces[0]).toMatchObject({ focus: null, closed: false, suspended: false, documentGeneration: 1 });
		pty.writes.mockClear();
		await expect(host.submit("Use Postgres.")).rejects.toThrow("not ready");
		expect(pty.writes.mock.calls.some(([data]) => data.includes('"ev":"send"'))).toBe(false);
		tspMessage("f", { sf: "s:1", s: 2, ops: [["suspend"]] });
		expect(published().tspAvailability?.reasonCode).toBeUndefined();
		tspMessage("f", { sf: "s:1", s: 3, ops: [["resume"]] });
		expect(published().tspAvailability?.reasonCode).toBe("ask-editor");
		tspMessage("f", { sf: "s:1", s: 4, ops: [["add", "menu", "layer", null, { id: "menu", k: "overlay", p: { head: "Extension menu" } }]] });
		expect(published().tspAvailability?.reasonCode).toBeUndefined();
		tspMessage("f", { sf: "s:1", s: 5, ops: [["del", "menu"]] });
		tspMessage("o", { id: "settings", mode: "screen" });
		expect(host.state.tspAvailability?.reasonCode).toBeUndefined();
		tspMessage("x", { id: "settings", keep: false });
		expect(host.state.tspAvailability?.reasonCode).toBe("ask-editor");
		pty.events.onHostClose?.("room");
		await connect("next-room", "next-session");
		expect(host.tspSnapshot()?.lifecycle).toBe("transitioning");
		expect(host.state.tspAvailability?.reasonCode).toBeUndefined();
		tspMessage("f", { sf: "s:1", s: 6, ops: [] });
		expect(published().tspAvailability?.reasonCode).toBe("ask-editor");
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		expect(host.state.tspAvailability?.reasonCode).toBeUndefined();
	});

	it("points to the question card only while the blocking hook has a unique collab match", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer(); await connect();
		const epoch = host.tspSnapshot()!.epoch;
		tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "layer", "s:1", null, { id: "layer", k: "col", c: [
			{ id: "hook", k: "overlay", p: { role: "omp.overlay.hook-select", head: "Choose" }, c: [{ id: "pick", k: "picker", p: { items: [{ id: "yes", label: "Yes" }] } }] },
		] }]] });
		expect(published().tspAvailability?.reason).toBe("Answer omp's question before sending a message.");
		host.tspQuestions({ hostId: host.id, generation: 1, epoch, connection: 1, revision: 1, connected: true, requests: [{ reqId: 4, kind: "select", title: "Choose", options: ["Yes"] }] });
		expect(host.state.tspAvailability).toEqual({ available: false, reason: "Answer the question card before sending a message.", reasonCode: "matched-question", questionReqId: 4 });
		expect(host.tspSnapshot()?.availability).toEqual(host.state.tspAvailability);
		tspMessage("o", { id: "settings", mode: "screen" });
		expect(host.state.tspAvailability).toEqual({ available: false, reason: "Close the omp screen before sending a message." });
		tspMessage("x", { id: "settings", keep: false });
		host.tspQuestions({ hostId: host.id, generation: 1, epoch, connection: 1, revision: 2, connected: true, requests: [] });
		expect(host.state.tspAvailability?.reason).toBe("Answer omp's question before sending a message.");
		expect(host.state.tspAvailability?.reasonCode).toBeUndefined();
		tspMessage("f", { sf: "s:1", s: 3, ops: [["del", "hook"], ["add", "menu", "layer", null, { id: "menu", k: "overlay", p: { head: "Other menu" } }]] });
		expect(published().tspAvailability?.reason).toBe("Close the open omp menu before sending a message.");
	});

	it("resets documents and rejects a previous epoch when a second hello reuses the PTY", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer(); await connect();
		const epoch = host.tspSnapshot()!.epoch!;
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		expect(host.tspSnapshot()?.surfaces).toEqual([]);
		expect(host.tspSnapshot()?.epoch).toBe(epoch + 1);
		tspComposer();
		await expect(host.tspEvent(1, { ev: "visible", sf: "s:1", visible: true }, epoch)).rejects.toThrow("restarted");
		await expect(host.keys("\x1b", 1, epoch)).rejects.toThrow("restarted");
		await expect(host.keys("tab")).rejects.toThrow("not available");
		await host.tspEvent(1, { ev: "visible", sf: "s:1", visible: true }, epoch + 1);
	});

	it.each(["none", "overlay", "screen"])("closes through TSP send from %s and refuses new input", async presentation => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer(); await connect();
		if (presentation === "overlay") tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "layer", "s:1", null, { id: "layer", k: "col", c: [{ id: "overlay", k: "overlay" }] }]] });
		if (presentation === "screen") tspMessage("o", { id: "settings", mode: "screen" });
		const stopping = host.stop();
		await expect(host.submit("late")).rejects.toThrow("closing");
		await expect(host.keys("escape")).rejects.toThrow("closing");
		if (presentation !== "none") {
			await vi.waitFor(() => expect(pty.writes).toHaveBeenCalledWith("\x1b"));
			expect(pty.writes).not.toHaveBeenCalledWith(expect.stringContaining('"text":"/exit"'));
			if (presentation === "screen") tspMessage("x", { id: "settings", keep: false });
			else tspMessage("f", { sf: "s:1", s: 3, ops: [["del", "overlay"]] });
		}
		await vi.waitFor(() => expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"text":"/exit"')));
		expect(pty.writes).not.toHaveBeenCalledWith("\x1b[200~/exit\x1b[201~\r");
		tspMessage("f", { sf: "s:1", s: 4, ops: [["add", "closing", "s:1", null, { id: "closing", k: "toast", p: { role: "omp.toast.status", text: "Closing session…" } }]] });
		await exit(0); await stopping;
		expect(pty.kill).not.toHaveBeenCalled();
	});
	it.each(["matched", "ambiguous", "unavailable", "answering"].flatMap(status => ["layer", "dock"].map(place => ({ status, place }))))("never writes shutdown Escape for a $status hook in $place", async ({ status, place }) => {
		await launchTsp("darwin", true);
		tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] }); tspComposer(); await connect();
		const epoch = host.tspSnapshot()!.epoch;
		const editor = place === "dock";
		const hook = editor
			? { id: "hook", k: "col", p: { role: "omp.overlay.hook-editor" }, c: [{ id: "title", k: "text", p: { role: "omp.hook-editor.title", spans: [{ t: "Choose" }] } }, { id: "field", k: "editor", p: { text: "seed" } }, { id: "submit", k: "text", p: { text: "Submit", actions: { click: "submit" } } }] }
			: { id: "hook", k: "overlay", p: { role: "omp.overlay.hook-select", head: "Choose" }, c: [{ id: "pick", k: "picker", p: { items: [{ id: "yes", label: "Yes" }] } }] };
		tspMessage("f", { sf: "s:1", s: 2, ops: place === "layer" ? [["add", "layer", "s:1", null, { id: "layer", k: "col", c: [hook] }]] : [["add", "hook", "dock", null, hook]] });
		const request = editor ? { reqId: 4, kind: "editor", title: "Choose", prefill: "seed" } : { reqId: 4, kind: "select", title: "Choose", options: ["Yes"] };
		if (status !== "unavailable") host.tspQuestions({ hostId: host.id, generation: 1, epoch, connection: 1, revision: 1, connected: true, requests: status === "answering" ? [] : [{ ...request, title: status === "ambiguous" ? "Other" : "Choose" }] });
		if (status === "answering") await host.tspAnswer(1, editor ? { kind: "text", sf: "s:1", id: "hook", target: "field", len: 4, text: "Answer" } : { kind: "choose", sf: "s:1", id: "hook", target: "pick", item: "yes" }, epoch);
		expect(host.tspSnapshot()?.questionMatches?.[0]?.status).toBe(status);
		await host.tspEvent(1, { ev: "visible", sf: "s:1", visible: true }, epoch); pty.writes.mockClear();
		const stopping = host.stop();
		expect(host.tspSnapshot()).toMatchObject({ closing: true, availability: { available: false, reason: "This chat is closing." } });
		await expect(host.tspAnswer(1, { kind: "cancel", sf: "s:1", id: "hook" }, epoch)).rejects.toThrow("closing");
		await vi.advanceTimersByTimeAsync(4200);
		expect(pty.writes).not.toHaveBeenCalledWith("\x1b");
		expect(pty.writes).not.toHaveBeenCalledWith(expect.stringContaining('"text":"/exit"'));
		expect(pty.confirm).toHaveBeenCalledOnce();
		expect(pty.kill).not.toHaveBeenCalled();
		pty.exit?.({ exitCode: 0 }); await vi.advanceTimersByTimeAsync(100); await stopping;
	});

	it.each(["toast", "noticeInfo", "surface"])("acknowledges shutdown from a semantic %s before the short grace expires", async acknowledgement => {
		await launchTsp("darwin", true);
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer(); await connect();
		const stopping = host.stop();
		await vi.waitFor(() => expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"text":"/exit"')));
		if (acknowledgement === "surface") tspMessage("x", { id: "s:1", keep: true });
		else if (acknowledgement === "noticeInfo") {
			tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "closing", "s:1", null, {
				id: "closing", k: "row", p: { role: "omp.notice.info", tone: "info" },
				c: [{ id: "closing/text", k: "text", p: { spans: [{ t: "Still closing… (flushing memory backend / network)" }] } }],
			}]] });
		} else tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "closing", "s:1", null, { id: "closing", k: "toast", p: { role: "omp.toast.status", text: "Closing session…" } }]] });
		await vi.advanceTimersByTimeAsync(5000);
		expect(pty.confirm).not.toHaveBeenCalled();
		pty.exit?.({ exitCode: 0 });
		await vi.advanceTimersByTimeAsync(100);
		await stopping;
		expect(pty.kill).not.toHaveBeenCalled();
	});

	it("blocks sibling raw keys and queued semantic events, and arbitrates Escape before cancellation", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send", "edit"] });
		tspComposer(); await connect();
		const epoch = host.tspSnapshot()!.epoch;
		const queued = host.tspEvent(1, { ev: "action", sf: "s:1", id: "editor", act: "submit" }, epoch);
		const refused = expect(queued).rejects.toThrow("guarded question");
		tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "layer", "s:1", null, { id: "layer", k: "col", c: [
			{ id: "hook", k: "overlay", p: { role: "omp.overlay.hook-input" }, c: [{ id: "field", k: "input", p: { text: "", sendable: true } }] },
			{ id: "fallback", k: "rows", p: { lines: ["Extension fallback"] } },
		] }]] });
		await refused;
		for (const keys of ["\r", "\x1b[200~answer\x1b[201~\r", "yes"]) await expect(host.keys(keys, 1, epoch)).rejects.toThrow("Raw keys");
		for (const event of [
			{ ev: "send", sf: "s:1", id: "field", text: "answer" },
			{ ev: "action", sf: "s:1", id: "fallback", act: "submit" },
			{ ev: "edit", sf: "s:1", id: "field", from: 0, to: 0, len: 0, cursor: 1, text: "x" },
		]) await expect(host.tspEvent(1, event, epoch)).rejects.toThrow("guarded question");
		await expect(host.keys("escape", 1, epoch)).rejects.toThrow("unavailable");
		host.tspQuestions({ hostId: host.id, generation: 1, epoch, connection: 1, revision: 1, connected: true, requests: [] });
		await host.keys("escape", 1, epoch);
		expect(pty.writes).toHaveBeenCalledWith("\x1b");
		expect(pty.writes).not.toHaveBeenCalledWith(expect.stringContaining('"act":"submit"'));
		expect(pty.writes).not.toHaveBeenCalledWith(expect.stringContaining('"text":"answer"'));
	});

	it.each(["overlay", "epoch"])("continues shutdown stages when a queued exit is invalidated by %s", async transition => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer(); await connect();
		const original = TspSession.prototype.submit;
		const submit = vi.spyOn(TspSession.prototype, "submit").mockImplementationOnce(function (this: TspSession, ...args) {
			const pending = original.apply(this, args);
			if (transition === "overlay") tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "layer", "s:1", null, { id: "layer", k: "col", c: [{ id: "menu", k: "overlay" }] }]] });
			else tspMessage("q", { q: "hello", v: [1], features: ["send"] });
			return pending;
		});
		try {
			const stopping = host.stop();
			await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
			if (transition === "overlay") {
				await vi.waitFor(() => expect(pty.writes).toHaveBeenCalledWith("\x1b"));
				tspMessage("f", { sf: "s:1", s: 3, ops: [["del", "menu"]] });
			} else tspComposer();
			await vi.waitFor(() => expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"text":"/exit"')));
			expect(submit).toHaveBeenCalledTimes(2);
			await exit(0); await stopping;
			expect(pty.kill).not.toHaveBeenCalled();
		} finally { submit.mockRestore(); }
	});

	it("propagates unrelated semantic writer failures during shutdown", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer(); await connect();
		const submit = vi.spyOn(TspSession.prototype, "submit").mockRejectedValueOnce(new Error("writer failed"));
		try { await expect(host.stop()).rejects.toThrow("writer failed"); }
		finally { submit.mockRestore(); }
	});

	it("contains malformed protocol operations while preserving subsequent ordinary output", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1] });
		tspMessage("o", { id: "s:1", mode: "inline" });
		expect(() => pty.data?.(Buffer.from('\x1b_tsp;f;{"sf":"s:1","s":1,"ops":[["add"]]}\x1b\\\x1b]7501;state=working:app=omp\x07'))).not.toThrow();
		expect(host.tspSnapshot()).toMatchObject({ lifecycle: "failed", failure: expect.stringContaining("Invalid TSP frame") });
		expect(host.state.error).toBeNull();
		expect(host.state.programStatus).toMatchObject({ state: "working" });
		expect(broadcast).not.toHaveBeenCalledWith("host:data", expect.anything());
		await exit(1);
		expect(host.state.exitReason).toBeNull();
	});
});

async function recording<T = unknown>(name: string, suffix: string): Promise<{ verb: string; body: T; keys?: string; afterMessage: number }[]> {
	return (await readFile(new URL(`./tsp/fixtures/18.15.0/${name}.${suffix}.jsonl`, import.meta.url), "utf8")).trim().split("\n").map(line => JSON.parse(line));
}
describe("recorded TSP lifecycle gate", () => {
	it("allows a recorded startup import picker before collab attaches, then adopts its replacement session", async () => {
		await launchTsp();
		const messages = await recording("import-claude", "messages");
		const events = await recording<TspRendererEvent>("import-claude", "events");
		const choices = events.filter(event => event.body?.ev === "select" || event.body?.ev === "activate");
		const boundary = choices[0]!.afterMessage;
		for (const message of messages.slice(0, boundary)) tspMessage(message.verb, message.body);
		expect(host.state).toMatchObject({ phase: "connecting", link: null, generation: 0 });
		expect(host.tspSnapshot()).toMatchObject({ negotiated: true, epoch: 1, lifecycle: "live", failure: null, surfaces: [{ documentGeneration: null }, { documentGeneration: 0 }] });
		const epoch = host.tspSnapshot()!.epoch;
		await host.keys("\x1b[B", 0, epoch);
		for (const choice of choices) await host.tspEvent(0, choice.body, epoch);
		for (const choice of choices) expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify(choice.body)));
		const exitBoundary = events.find(event => event.body?.ev === "send")!.afterMessage;
		for (const message of messages.slice(boundary, exitBoundary)) tspMessage(message.verb, message.body);
		expect(host.tspSnapshot()).toMatchObject({ epoch: 2, lifecycle: "live" });
		await expect(host.tspEvent(0, choices[0]!.body, epoch)).rejects.toThrow("restarted");
		await connect("imported", "imported-session");
		expect(host.tspSnapshot()).toMatchObject({ epoch: 2, generation: 1, lifecycle: "live", documentGeneration: 1 });
		await host.submit("Continue imported chat");
		expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"text":"Continue imported chat"'));
	});
	it("keeps startup hooks mirror-gated while ordinary startup pickers accept input before the first room", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer();
		const hook = { id: "hook", k: "picker", p: { title: "Start in a worktree?", noun: "options", layout: "rows", items: [{ id: "0", label: "Yes" }, { id: "1", label: "No" }], actions: [{ id: "confirm", label: "Select" }, { id: "close", label: "Cancel" }] } };
		tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "hook", "s:1", null, hook]] });
		const epoch = host.tspSnapshot()!.epoch;
		expect(host.tspSnapshot()?.questionMatches).toMatchObject([{ status: "unavailable" }]);
		await expect(host.tspAnswer(0, { kind: "choose", sf: "s:1", id: "hook", target: "hook", item: "1" }, epoch)).rejects.toThrow("unavailable");
		await expect(host.tspEvent(0, { ev: "activate", sf: "s:1", id: "hook", item: "1" }, epoch)).rejects.toThrow("guarded question");
		tspMessage("f", { sf: "s:1", s: 3, ops: [["del", "hook"], ["add", "import", "s:1", null, { id: "import", k: "picker", p: { title: "Import a session", noun: "sessions", layout: "cards", items: [{ id: "fixture", label: "Fixture session" }], actions: [{ id: "resume", label: "Import" }, { id: "close", label: "Cancel" }] } }]] });
		await host.tspEvent(0, { ev: "activate", sf: "s:1", id: "import", item: "fixture" }, epoch);
		expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"ev":"activate","sf":"s:1","id":"import","item":"fixture"'));
		tspMessage("f", { sf: "s:1", s: 4, ops: [["del", "import"], ["add", "hook", "s:1", null, hook]] });
		await connect();
		expect(host.tspSnapshot()?.questionMatches).toMatchObject([{ status: "unavailable" }]);
		await expect(host.tspAnswer(1, { kind: "choose", sf: "s:1", id: "hook", target: "hook", item: "1" }, epoch)).rejects.toThrow("unavailable");
		host.tspQuestions({ hostId: host.id, generation: 1, epoch, connection: 1, revision: 1, connected: true, requests: [{ reqId: 9, kind: "select", title: "Start in a worktree?", options: ["Yes", "No"] }] });
		expect(host.tspSnapshot()?.questionMatches).toMatchObject([{ status: "matched", reqId: 9 }]);
		await expect(host.tspAnswer(1, { kind: "choose", sf: "s:1", id: "hook", target: "hook", item: "1" }, epoch)).rejects.toThrow("matched");
	});
	it("retains pre-room input across an epoch restart and permanently revokes it at the first room-open callback", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] }); tspComposer();
		const firstEpoch = host.tspSnapshot()!.epoch;
		tspMessage("q", { q: "hello", v: [1], features: ["send"] }); tspComposer();
		expect(host.tspSnapshot()).toMatchObject({ epoch: firstEpoch + 1, generation: 0, lifecycle: "live" });
		await expect(host.keys("\x1b[B", 0, firstEpoch)).rejects.toThrow("restarted");
		await host.keys("\x1b[B", 0, firstEpoch + 1);
		const queued = host.tspEvent(0, { ev: "visible", sf: "s:1", visible: true }, firstEpoch + 1);
		const refused = expect(queued).rejects.toThrow("semantic UI is not ready");
		pty.events.onHostOpen?.("room");
		expect(host.tspSnapshot()?.lifecycle).toBe("transitioning");
		await refused;
		await vi.waitFor(() => expect(host.state.phase).toBe("live"));
		pty.events.onHostClose?.("room");
		tspMessage("q", { q: "hello", v: [1], features: ["send"] }); tspComposer();
		expect(host.tspSnapshot()).toMatchObject({ generation: 1, lifecycle: "transitioning", surfaces: [{ documentGeneration: null }] });
		await expect(host.keys("\x1b[B", 1, firstEpoch + 2)).rejects.toThrow("semantic UI is not ready");
		await connect("replacement", "replacement-session");
		expect(host.tspSnapshot()).toMatchObject({ generation: 2, lifecycle: "transitioning" });
		tspMessage("f", { sf: "s:1", s: 2, ops: [["set", "editor", { sendable: true }]] });
		expect(host.tspSnapshot()?.lifecycle).toBe("live");
	});
	it.each(["new", "resume", "sibling-continuation"])("keeps recorded documents through a %s room generation change and renews authority per surface", async name => {
		await launchTsp();
		const messages = await recording(name, "messages");
		const events = await recording<TspRendererEvent>(name, "events");
		const boundary = events.find(event => event.body?.ev === "send")!.afterMessage;
		const exitBoundary = events.find(event => event.body?.ev === "send" && "text" in event.body && event.body.text === "/exit")!.afterMessage;
		for (const message of messages.slice(0, boundary)) tspMessage(message.verb, message.body);
		await connect();
		const before = host.tspSnapshot()!;
		pty.events.onHostClose?.("room");
		expect(host.tspSnapshot()!.surfaces[0]!.document).toEqual(before.surfaces[0]!.document);
		await connect(`${name}-room`, `${name}-session`);
		expect(host.tspSnapshot()).toMatchObject({ epoch: before.epoch, generation: 2, lifecycle: "transitioning" });
		expect(host.tspSnapshot()!.surfaces[0]!.document).toEqual(before.surfaces[0]!.document);
		await expect(host.tspEvent(1, { ev: "visible", sf: "s:1", visible: true }, before.epoch)).rejects.toThrow("session changed");
		for (const message of messages.slice(boundary, exitBoundary)) tspMessage(message.verb, message.body);
		expect(host.tspSnapshot()).toMatchObject({ epoch: before.epoch, generation: 2, lifecycle: "live" });
		await host.submit("Current room input");
		expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"text":"Current room input"'));
	});
	it("resets retained documents on the recorded restart hello and refuses events from the reused surface's previous epoch", async () => {
		await launchTsp();
		const messages = await recording("restart", "messages");
		const restart = messages.findIndex((message, index) => index > 0 && message.verb === "q");
		expect(restart).toBeGreaterThan(0);
		for (const message of messages.slice(0, 4)) tspMessage(message.verb, message.body);
		await connect();
		const before = host.tspSnapshot()!;
		for (const message of messages.slice(4, restart)) tspMessage(message.verb, message.body);
		expect(host.tspSnapshot()?.surfaces[0]?.closed).toBe(true);
		tspMessage(messages[restart]!.verb, messages[restart]!.body);
		expect(host.tspSnapshot()).toMatchObject({ epoch: before.epoch + 1, surfaces: [] });
		for (const message of messages.slice(restart + 1, restart + 4)) tspMessage(message.verb, message.body);
		expect(host.tspSnapshot()).toMatchObject({ epoch: before.epoch + 1, lifecycle: "live", surfaces: [{ open: { id: "s:1" }, closed: false }] });
		await expect(host.tspEvent(1, { ev: "visible", sf: "s:1", visible: true }, before.epoch)).rejects.toThrow("restarted");
		await host.tspEvent(1, { ev: "visible", sf: "s:1", visible: true }, before.epoch + 1);
	});
	it("keeps a closed surface read-only and routes application input to its live replacement", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] }); tspComposer(); await connect();
		tspMessage("f", { sf: "s:1", s: 2, ops: [["add", "main", "s:1", null, { id: "main", k: "col", c: [{ id: "history", k: "text", p: { text: "Retained output" } }] }]] });
		tspMessage("x", { id: "s:1", keep: true });
		tspComposer("s:2", "replacement-editor");
		expect(host.tspSnapshot()?.surfaces[0]).toMatchObject({ closed: true, document: { c: [{ id: "main", c: [{ id: "history", p: { text: "Retained output" } }] }] } });
		await expect(host.tspEvent(1, { ev: "action", sf: "s:1", id: "history", act: "close" })).rejects.toThrow("surface is no longer available");
		await host.submit("Replacement input");
		expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"sf":"s:2","id":"replacement-editor","text":"Replacement input"'));
	});
	it.each(["exit", "exit-with-overlay"])("replays recorded %s through shutdown and rejects application input after closing begins", async name => {
		await launchTsp();
		const messages = await recording("exit-with-overlay" === name ? name : "exit", "messages");
		const closeOverlay = name === "exit-with-overlay";
		const boundary = closeOverlay ? 5 : 4;
		for (const message of messages.slice(0, boundary)) tspMessage(message.verb, message.body);
		await connect();
		const epoch = host.tspSnapshot()!.epoch;
		pty.writes.mockClear();
		const stopping = host.stop();
		await expect(host.submit("late input")).rejects.toThrow("closing");
		await expect(host.keys("\x1b", 1, epoch)).rejects.toThrow("closing");
		await expect(host.tspEvent(1, { ev: "visible", sf: "s:1", visible: true }, epoch)).rejects.toThrow("closing");
		if (closeOverlay) {
			await vi.waitFor(() => expect(pty.writes).toHaveBeenCalledWith("\x1b"));
			expect(pty.writes).not.toHaveBeenCalledWith(expect.stringContaining('"text":"/exit"'));
			tspMessage(messages[boundary]!.verb, messages[boundary]!.body);
		}
		const expected = (await recording<TspRendererEvent>(name, "events")).find(event => event.body?.ev === "send" && "text" in event.body && event.body.text === "/exit")!.body;
		await vi.waitFor(() => expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify(expected))));
		for (const message of messages.slice(boundary + Number(closeOverlay))) tspMessage(message.verb, message.body);
		await exit(0); await stopping;
		expect(pty.kill).not.toHaveBeenCalled(); expect(pty.confirm).not.toHaveBeenCalled();
	});
	it.each([{ name: "worktree-exit-ask", response: 0 }, { name: "worktree-exit-ask-remove", response: 1 }])("replays native shutdown choice for $name with omp's exact risk text", async ({ name, response }) => {
		await launchTsp("darwin", true);
		const messages = await recording(name, "messages");
		const events = await recording<TspRendererEvent>(name, "events");
		const exitEvent = events.find(event => event.body?.ev === "send" && event.body.text === "/exit")!;
		const choice = events.find(event => event.body?.ev === "activate")!;
		for (const message of messages.slice(0, exitEvent.afterMessage)) tspMessage(message.verb, message.body);
		await connect();
		const decision = Promise.withResolvers<{ response: number }>();
		pty.confirm.mockImplementationOnce(() => decision.promise);
		pty.writes.mockClear();
		const stopping = host.stop();
		await vi.waitFor(() => expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify(exitEvent.body))));
		for (const message of messages.slice(exitEvent.afterMessage, choice.afterMessage)) tspMessage(message.verb, message.body);
		await vi.advanceTimersByTimeAsync(100);
		expect(pty.confirm).toHaveBeenCalledOnce();
		const picker = host.tspSnapshot()!.surfaces[0]!.document.c!.find(node => node.id === "layer")!.c!.find(node => node.k === "picker")!;
		expect(picker.k).toBe("picker");
		const risk = picker.k === "picker" ? picker.p!.subtitle : "";
		expect(risk).toContain("has uncommitted changes");
		expect(pty.confirm).toHaveBeenCalledWith(expect.objectContaining({
			type: "warning", message: "Remove worktree?", detail: risk,
			buttons: ["Keep worktree", "Remove worktree"], defaultId: 0, cancelId: 0,
		}));
		await vi.advanceTimersByTimeAsync(60_000);
		expect(pty.confirm).toHaveBeenCalledOnce();
		expect(pty.kill).not.toHaveBeenCalled();
		await expect(host.tspAnswer(1, { kind: "choose", sf: "s:1", id: picker.id, target: picker.id, item: "0" }, host.tspSnapshot()!.epoch)).rejects.toThrow("closing");
		decision.resolve({ response });
		await vi.advanceTimersByTimeAsync(1);
		expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify(choice.body)));
		expect(pty.writes).not.toHaveBeenCalledWith("\x1b");
		for (const message of messages.slice(choice.afterMessage, -1)) tspMessage(message.verb, message.body);
		await vi.advanceTimersByTimeAsync(14_000);
		expect(pty.confirm).toHaveBeenCalledOnce();
		const close = messages.at(-1)!;
		tspMessage(close.verb, close.body);
		pty.exit?.({ exitCode: 0 }); await vi.advanceTimersByTimeAsync(100); await stopping;
		expect(pty.kill).not.toHaveBeenCalled();
	});

	it.each(["epoch", "risk", "disabled", "replacement", "closed", "exit", "generation"])("refuses an outstanding native removal after its %s changes", async change => {
		await launchTsp("darwin", true);
		const messages = await recording("worktree-exit-ask-remove", "messages");
		const choice = (await recording<TspRendererEvent>("worktree-exit-ask-remove", "events")).find(event => event.body?.ev === "activate")!;
		for (const message of messages.slice(0, choice.afterMessage)) tspMessage(message.verb, message.body);
		await connect();
		const decision = Promise.withResolvers<{ response: number }>();
		pty.confirm.mockImplementationOnce(() => decision.promise).mockImplementationOnce(() => new Promise(() => {}));
		const stopping = host.stop();
		await vi.advanceTimersByTimeAsync(1);
		expect(pty.confirm).toHaveBeenCalledOnce();
		pty.writes.mockClear();
		const id = choice.body.ev === "activate" ? choice.body.id : "";
		if (change === "epoch") tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		if (change === "risk") tspMessage("f", { sf: "s:1", s: 100, ops: [["set", id, { subtitle: "Changed risk description" }]] });
		if (change === "disabled") tspMessage("f", { sf: "s:1", s: 100, ops: [["set", id, { items: [{ id: "0", label: "Yes", disabled: true }, { id: "1", label: "No" }] }]] });
		if (change === "replacement") tspMessage("f", { sf: "s:1", s: 100, ops: [["del", id]] });
		if (change === "closed") tspMessage("x", { id: "s:1", keep: true });
		if (change === "generation") {
			pty.events.onHostClose?.("room");
			await connect("other-room");
			await vi.waitFor(() => expect(host.state.generation).toBe(2));
		}
		if (change === "exit") { pty.exit?.({ exitCode: 0 }); await vi.advanceTimersByTimeAsync(1); }
		decision.resolve({ response: 1 });
		await vi.advanceTimersByTimeAsync(1);
		expect(pty.writes).not.toHaveBeenCalledWith(expect.stringContaining('"ev":"activate"'));
		expect(pty.writes).not.toHaveBeenCalledWith("\x1b");
		if (change !== "exit") pty.exit?.({ exitCode: 0 });
		await vi.advanceTimersByTimeAsync(100); await stopping;
	});

	it("keeps recorded startup creation evidence outside the shutdown answer path", async () => {
		await launchTsp("darwin", true);
		const messages = await recording("worktree-start-ask", "messages");
		for (const message of messages.slice(0, -1)) tspMessage(message.verb, message.body);
		await connect();
		const stopping = host.stop();
		await vi.advanceTimersByTimeAsync(1000);
		expect(pty.confirm).not.toHaveBeenCalled();
		expect(pty.writes).not.toHaveBeenCalledWith("\x1b");
		expect(pty.writes).not.toHaveBeenCalledWith(expect.stringContaining('"ev":"activate"'));
		pty.exit?.({ exitCode: 0 }); await vi.advanceTimersByTimeAsync(100); await stopping;
	});

	it.each(["connected", "teardown"])("does not re-answer a typed exit question during %s shutdown", async connection => {
		await launchTsp("darwin", true);
		const messages = await recording("worktree-exit-ask", "messages");
		const choice = (await recording<TspRendererEvent>("worktree-exit-ask", "events")).find(event => event.body?.ev === "activate")!;
		for (const message of messages.slice(0, choice.afterMessage)) tspMessage(message.verb, message.body);
		await connect();
		await vi.advanceTimersByTimeAsync(1000);
		expect(pty.confirm).not.toHaveBeenCalled();
		const snapshot = host.tspSnapshot()!;
		host.tspQuestions({ hostId: host.id, generation: 1, epoch: snapshot.epoch, connection: 1, revision: 1, connected: true, requests: [] });
		const event = choice.body;
		if (event.ev !== "activate") throw new Error("Missing recorded activation");
		await host.tspAnswer(1, { kind: "choose", sf: event.sf, id: event.id, target: event.id, item: event.item }, snapshot.epoch);
		expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify(event)));
		if (connection === "teardown") {
			host.tspQuestions({ hostId: host.id, generation: 1, epoch: snapshot.epoch, connection: 1, revision: 2, connected: false, requests: [] });
			pty.events.onHostClose?.("room");
		}
		const stopping = host.stop();
		await vi.advanceTimersByTimeAsync(1000);
		expect(pty.confirm).not.toHaveBeenCalled();
		expect(pty.writes.mock.calls.filter(([data]) => data.includes('"ev":"activate"'))).toHaveLength(1);
		for (const message of messages.slice(choice.afterMessage)) tspMessage(message.verb, message.body);
		pty.exit?.({ exitCode: 0 }); await vi.advanceTimersByTimeAsync(100); await stopping;
	});

	it.each(["stalled", "exited"])("does not repeat an activated shutdown answer when omp is %s", async outcome => {
		await launchTsp("darwin", true);
		const messages = await recording("worktree-exit-ask", "messages");
		const choice = (await recording<TspRendererEvent>("worktree-exit-ask", "events")).find(event => event.body?.ev === "activate")!;
		for (const message of messages.slice(0, choice.afterMessage)) tspMessage(message.verb, message.body);
		await connect();
		pty.writes.mockClear();
		const stopping = host.stop();
		await vi.advanceTimersByTimeAsync(1);
		expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify(choice.body)));
		if (outcome === "stalled") {
			await vi.advanceTimersByTimeAsync(9000);
			expect(pty.confirm).toHaveBeenCalledOnce();
			expect(pty.writes.mock.calls.filter(([data]) => data.includes('"ev":"activate"'))).toHaveLength(1);
			expect(pty.writes).not.toHaveBeenCalledWith("\x1b");
		}
		// Process exit is enough, including when omp omits a final frame or close.
		let stopped = false;
		void stopping.then(() => { stopped = true; });
		pty.exit?.({ exitCode: 0 });
		await vi.advanceTimersByTimeAsync(100);
		expect(stopped).toBe(true);
		await stopping;
	});

	it.each(["matched", "ambiguous", "settling"].flatMap(status => ["before", "pending", "writer", "disconnected"].map(when => ({ status, when }))).concat([{ status: "identity", when: "writer" }]))("preserves $status ownership at $when shutdown arbitration", async ({ status, when }) => {
		await launchTsp("darwin", true);
		const messages = await recording("worktree-exit-ask", "messages");
		const choice = (await recording<TspRendererEvent>("worktree-exit-ask", "events")).find(event => event.body?.ev === "activate")!;
		for (const message of messages.slice(0, choice.afterMessage)) tspMessage(message.verb, message.body);
		await connect();
		const snapshot = host.tspSnapshot()!;
		const question = hookQuestions(snapshot.surfaces, 1)[0]!;
		let revision = 0;
		const request = { reqId: 31, kind: "select", title: question.title, options: question.options! };
		const mirror = (requests: typeof request[], connected = true) => host.tspQuestions({
			hostId: host.id, generation: 1, epoch: snapshot.epoch, connection: 1, revision: ++revision, connected, requests,
		});
		const takeOwnership = () => {
			if (status === "identity") {
				tspMessage("f", { sf: question.surfaceId, s: 100, ops: [["set", question.nodeId, { subtitle: "Changed after the native decision" }]] });
				return;
			}
			mirror(status === "ambiguous" ? [request, { ...request, reqId: 32 }] : [request]);
			if (status === "settling") mirror([]);
			expect(host.tspSnapshot()!.questionMatches![0]!.status).toBe(status);
		};
		mirror([]);
		const decision = Promise.withResolvers<{ response: number }>();
		pty.confirm.mockImplementationOnce(() => decision.promise).mockImplementationOnce(() => new Promise(() => {}));
		if (when === "before" || when === "disconnected") {
			takeOwnership();
			if (when === "disconnected") {
				mirror([], false);
				pty.events.onHostClose?.("room");
			}
		}
		pty.writes.mockClear();
		const stopping = host.stop();
		await vi.advanceTimersByTimeAsync(1);
		if (when === "pending") takeOwnership();
		const original = TspSession.prototype.answerHook;
		const writer = when === "writer" ? vi.spyOn(TspSession.prototype, "answerHook").mockImplementationOnce(function (this: TspSession, input, assertCurrent) {
			const pending = original.call(this, input, assertCurrent);
			takeOwnership();
			return pending;
		}) : null;
		if (when === "before" || when === "disconnected") expect(pty.confirm).not.toHaveBeenCalled();
		else expect(pty.confirm).toHaveBeenCalledOnce();
		decision.resolve({ response: 1 });
		try {
			await vi.advanceTimersByTimeAsync(100);
			if (writer) expect(writer).toHaveBeenCalledOnce();
			expect(pty.writes).not.toHaveBeenCalledWith(expect.stringContaining('"ev":"activate"'));
			expect(pty.writes).not.toHaveBeenCalledWith("\x1b");
		} finally { writer?.mockRestore(); }
		pty.exit?.({ exitCode: 0 }); await vi.advanceTimersByTimeAsync(100); await stopping;
	});

	it("allows the exact unowned shutdown question after collab room teardown", async () => {
		await launchTsp("darwin", true);
		const messages = await recording("worktree-exit-ask", "messages");
		const choice = (await recording<TspRendererEvent>("worktree-exit-ask", "events")).find(event => event.body?.ev === "activate")!;
		for (const message of messages.slice(0, choice.afterMessage)) tspMessage(message.verb, message.body);
		await connect();
		const snapshot = host.tspSnapshot()!;
		host.tspQuestions({ hostId: host.id, generation: 1, epoch: snapshot.epoch, connection: 1, revision: 1, connected: true, requests: [] });
		host.tspQuestions({ hostId: host.id, generation: 1, epoch: snapshot.epoch, connection: 1, revision: 2, connected: false, requests: [] });
		pty.events.onHostClose?.("room");
		pty.writes.mockClear();
		const stopping = host.stop();
		await vi.advanceTimersByTimeAsync(100);
		expect(pty.confirm).toHaveBeenCalledOnce();
		expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify(choice.body)));
		await vi.advanceTimersByTimeAsync(9000);
		expect(pty.confirm).toHaveBeenCalledOnce();
		expect(pty.writes.mock.calls.filter(([data]) => data.includes('"ev":"activate"'))).toHaveLength(1);
		for (const message of messages.slice(choice.afterMessage)) tspMessage(message.verb, message.body);
		pty.exit?.({ exitCode: 0 }); await vi.advanceTimersByTimeAsync(100); await stopping;
	});
});

it.each(["matched", "ambiguous"] as const)("writes no answer bytes for recorded hook-collab-aware with %s requests", async status => {
	await launchTsp();
	const messages = await recording("hook-collab-aware", "messages");
	for (const message of messages.slice(0, -1)) tspMessage(message.verb, message.body);
	await connect();
	const snapshot = host.tspSnapshot()!;
	const dialog = hookQuestions(snapshot.surfaces, 1)[0]!;
	expect(dialog).toBeDefined();
	const request = { reqId: 4, kind: "select", title: dialog.title, options: dialog.options ?? [] };
	const requests = status === "matched" ? [request] : [request, { ...request, reqId: 5 }];
	await host.tspEvent(1, { ev: "visible", sf: dialog.surfaceId, visible: true }, snapshot.epoch);
	pty.writes.mockClear();
	host.tspQuestions({ hostId: host.id, generation: 1, epoch: snapshot.epoch, connection: 1, revision: 1, connected: true, requests });
	expect(host.tspSnapshot()?.questionMatches).toMatchObject([{ status }]);
	await expect(host.tspAnswer(1, { kind: "choose", sf: dialog.surfaceId, id: dialog.nodeId, target: dialog.nodeId, item: "1" }, snapshot.epoch)).rejects.toThrow(status);
	await expect(host.keys("escape", 1, snapshot.epoch)).rejects.toThrow(status);
	expect(pty.writes).not.toHaveBeenCalled();
	expect(requests.map(request => request.reqId)).toEqual(status === "matched" ? [4] : [4, 5]);
});

it.each(["request-before-node", "node-before-request", "reconnect", "remote-guest"] as const)("arbitrates recorded hooks with %s ordering at the main writer", async ordering => {
	await launchTsp();
	const messages = await recording("hook-collab-aware", "messages");
	const model = new TspSession({ cols: 110, dark: false, reduceMotion: true, write: () => {} });
	for (const message of messages.slice(0, -1)) model.receive({ verb: message.verb, params: {}, body: JSON.stringify(message.body) });
	const recorded = hookQuestions(model.snapshot().surfaces, 1)[0]!;
	const request = { reqId: 4, kind: "select", title: recorded.title, options: recorded.options! };
	const hookIndex = messages.findIndex(message => message.verb === "f" && JSON.stringify(message.body).includes('"noun":"options"'));
	for (const message of messages.slice(0, hookIndex)) tspMessage(message.verb, message.body);
	await connect();
	const epoch = host.tspSnapshot()!.epoch;
	const mirror = { hostId: host.id, generation: 1, epoch, connection: 1, revision: 1, connected: true, requests: [] as typeof request[] };
	host.tspQuestions({ ...mirror, requests: ordering === "request-before-node" ? [request] : [] });
	for (const message of messages.slice(hookIndex, -1)) tspMessage(message.verb, message.body);
	const answer = { kind: "choose" as const, sf: recorded.surfaceId, id: recorded.nodeId, target: recorded.nodeId, item: "1" };
	if (ordering !== "request-before-node") expect(host.tspSnapshot()?.questionMatches).toMatchObject([{ status: "unmatched" }]);
	host.tspQuestions({ ...mirror, revision: 2, requests: [request] });
	expect(host.tspSnapshot()?.questionMatches).toMatchObject([{ status: "matched" }]);
	expect(host.tspSnapshot()?.availability).toMatchObject({ available: false, reasonCode: "matched-question", questionReqId: 4 });
	await host.tspEvent(1, { ev: "visible", sf: recorded.surfaceId, visible: true }, epoch);
	pty.writes.mockClear();
	await expect(host.tspAnswer(1, answer, epoch)).rejects.toThrow("matched");
	if (ordering === "reconnect") {
		host.tspQuestions({ ...mirror, revision: 3, connected: false, requests: [request] });
		expect(host.tspSnapshot()?.questionMatches).toMatchObject([{ status: "unavailable" }]);
		await expect(host.tspAnswer(1, answer, epoch)).rejects.toThrow("unavailable");
		host.tspQuestions({ ...mirror, connection: 2, revision: 4, requests: [request] });
		expect(host.tspSnapshot()?.questionMatches).toMatchObject([{ status: "matched" }]);
		await expect(host.tspAnswer(1, answer, epoch)).rejects.toThrow("matched");
	}
	if (ordering === "remote-guest") {
		// ui-request-end after a remote answer retains the guard until omp removes its node.
		host.tspQuestions({ ...mirror, revision: 3, requests: [] });
		expect(host.tspSnapshot()?.questionMatches).toMatchObject([{ status: "settling" }]);
		await expect(host.tspAnswer(1, answer, epoch)).rejects.toThrow("settling");
		for (const message of (await recording("hook-select", "messages")).slice(5)) tspMessage(message.verb, message.body);
		expect(host.tspSnapshot()?.questionMatches).toEqual([]);
	}
	expect(pty.writes.mock.calls.some(([bytes]) => /"ev":"(?:activate|edit|action)"/.test(String(bytes)))).toBe(false);
});

it("marks the recorded unconfirmed optimistic surface fallback tspFailed instead of waiting on an empty screen", async () => {
	await launchTsp("darwin", true);
	const raw = await readFile(new URL("./tsp/fixtures/18.15.0/handshake-timeout.raw.bin", import.meta.url));
	pty.data?.(raw);
	expect(host.tspSnapshot()).toMatchObject({ negotiated: true, lifecycle: "transitioning", surfaces: [] });
	await vi.advanceTimersByTimeAsync(4999);
	expect(host.state.tspFailed).toBe(false);
	await vi.advanceTimersByTimeAsync(2);
	expect(host.state.tspFailed).toBe(true);
	expect(host.tspSnapshot()).toMatchObject({ lifecycle: "failed", failure: "omp did not start its semantic screen" });
	await expect(host.keys("\x1b", 0, host.tspSnapshot()!.epoch)).rejects.toThrow("semantic UI is not ready");
});

it.each(["valid", "generation", "epoch", "queued-room-change"] as const)("guards recorded advisor apply through the host writer for %s", async condition => {
	await launchTsp();
	const messages = await recording("advisor-apply-project", "messages");
	const action = (await recording<TspRendererEvent>("advisor-apply-project", "events")).find(event => event.body?.ev === "action")!;
	for (const message of messages.slice(0, action.afterMessage)) tspMessage(message.verb, message.body);
	await connect();
	const epoch = host.tspSnapshot()!.epoch;
	const input = { sf: "s:2", id: "k", scope: "project", act: "apply" };
	if (condition === "valid") {
		await host.tspAdvisor(1, input, epoch);
		expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"ev":"action","sf":"s:2","id":"k","act":"save"'));
		const bytes = pty.writes.mock.calls.map(([bytes]) => String(bytes)).find(bytes => bytes.includes('"act":"save"'))!;
		expect(bytes).toContain('"act":"close"');
	} else {
		const applying = host.tspAdvisor(condition === "generation" ? 0 : 1, input, condition === "epoch" ? epoch - 1 : epoch);
		const rejected = expect(applying).rejects.toThrow(condition === "epoch" ? "restarted" : "session changed");
		if (condition === "queued-room-change") pty.events.onHostClose?.("room");
		await rejected;
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes('"act":"save"'))).toBe(false);
	}
});

it("unrefs the focus polling interval so it cannot keep Node alive on quit", async () => {
	await exit(0);
	const intervals: NodeJS.Timeout[] = [];
	const realSetInterval = globalThis.setInterval;
	const spy = vi.spyOn(globalThis, "setInterval").mockImplementation(((...args: Parameters<typeof setInterval>) => {
		const handle = realSetInterval(...args);
		intervals.push(handle);
		return handle;
	}) as typeof setInterval);
	try {
		host = new SessionHost({ cwd: "/tmp", resumeFile: "/tmp/visual-omp-missing-session-unref-test.jsonl" });
		await host.start();
		expect(intervals).toHaveLength(1);
		expect(intervals[0]?.hasRef()).toBe(false);
	} finally {
		spy.mockRestore();
	}
});

describe("TSP stream filtering and bounded in-place transport recovery", () => {
	it("ignores chunked b blobs larger than 16 MiB without failing the semantic screen", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer();
		await connect();
		expect(host.tspSnapshot()?.lifecycle).toBe("live");

		// Stream 17 MiB of base64 b chunks (170 x 100 KiB).
		const chunkBody = "A".repeat(100 * 1024);
		for (let i = 0; i < 170; i++) {
			const more = i < 169 ? ";m=1" : "";
			pty.data?.(Buffer.from(`\x1b_tsp;b;id=big;c=blob${more};${chunkBody}\x1b\\`));
		}
		expect(host.state.tspFailed).toBe(false);
		expect(host.tspSnapshot()?.lifecycle).toBe("live");
		expect(host.state.tspAvailability?.available).toBe(true);
	});

	it("recovers in place from a transport error when omp resyncs the surface", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer();
		await connect();
		pty.writes.mockClear();

		// Trigger a TspStream transport error via an interrupted accepted f frame.
		pty.data?.(Buffer.from('\x1b_tsp;f;{"sf":"s:1","s":2\x1b[0m'));
		expect(host.state.tspFailed).toBe(false);
		expect(host.tspSnapshot()).toMatchObject({
			lifecycle: "transitioning",
			availability: { available: false, reason: "Waiting for omp to refresh its semantic screen." },
		});
		await vi.waitFor(() =>
			expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"ev":"error","msg":"TSP frame interrupted before terminator"')),
		);
		const errorWrite = pty.writes.mock.calls.map(([bytes]) => String(bytes)).find(bytes => bytes.includes('"ev":"error"'))!;
		expect(errorWrite).not.toContain('"sf"');
		pty.writes.mockClear();

		// In-flight op-level error and non-root frame during recovery do not fail, clear recovery, or bounce ev: "error" back to omp.
		tspMessage("f", { sf: "s:1", s: 2, ops: [["set", "missing-node", { text: "stale" }]] });
		expect(host.state.tspFailed).toBe(false);
		expect(host.tspSnapshot()?.lifecycle).toBe("transitioning");

		// Resync frame deleting missing region + re-adding top-level regions under s:1 restores live state without writing ev: "error".
		tspMessage("f", {
			sf: "s:1",
			s: 3,
			ops: [
				["del", "nonexistent"],
				["del", "main"],
				["del", "dock"],
				["add", "main", "s:1", null, { id: "main", k: "col" }],
				["add", "dock", "s:1", null, { id: "dock", k: "col", p: { role: "omp.editor" }, c: [{ id: "editor", k: "editor", p: { text: "", sendable: true } }] }],
				["focus", "editor"],
			],
		});
		expect(host.state.tspFailed).toBe(false);
		expect(host.tspSnapshot()?.lifecycle).toBe("live");
		expect(host.state.tspAvailability?.available).toBe(true);
		await vi.waitFor(() => expect(pty.writes).toHaveBeenCalledWith(expect.stringContaining('"ev":"ack","sf":"s:1","s":3')));
		expect(pty.writes.mock.calls.some(([bytes]) => String(bytes).includes('"ev":"error"'))).toBe(false);
	});

	it("latches tspFailed when transport errors repeat beyond the recovery attempt budget", async () => {
		await launchTsp();
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer();
		await connect();

		// 1st and 2nd errors enter transport recovery; 3rd within the 15s window latches tspFailed.
		pty.data?.(Buffer.from('\x1b_tsp;f;{"sf":"s:1"\x1b[0m'));
		expect(host.state.tspFailed).toBe(false);
		pty.data?.(Buffer.from('\x1b_tsp;f;{"sf":"s:1"\x1b[0m'));
		expect(host.state.tspFailed).toBe(false);
		pty.data?.(Buffer.from('\x1b_tsp;f;{"sf":"s:1"\x1b[0m'));
		expect(host.state.tspFailed).toBe(true);
		expect(host.tspSnapshot()).toMatchObject({
			lifecycle: "failed",
			failure: "omp screen: TSP frame interrupted before terminator. Restart omp to try again.",
		});
	});

	it("latches tspFailed when omp does not resync within five seconds of a transport error", async () => {
		await launchTsp("darwin", true);
		tspMessage("q", { q: "hello", v: [1], features: ["send"] });
		tspComposer();
		await connect();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			pty.data?.(Buffer.from('\x1b_tsp;f;{"sf":"s:1"\x1b[0m'));
			expect(host.state.tspFailed).toBe(false);
			expect(host.tspSnapshot()?.lifecycle).toBe("transitioning");
			await vi.advanceTimersByTimeAsync(4999);
			expect(host.state.tspFailed).toBe(false);
			await vi.advanceTimersByTimeAsync(2);
			expect(host.state.tspFailed).toBe(true);
			expect(host.tspSnapshot()).toMatchObject({
				lifecycle: "failed",
				failure: "omp did not refresh its semantic screen. Restart omp to try again.",
			});
		} finally {
			warn.mockRestore();
		}
	});
});
