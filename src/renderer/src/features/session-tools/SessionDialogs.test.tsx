// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitStatus } from "@shared/contracts/git";
import type { MainView } from "../../state/appTypes";
import type { SessionController, SessionView } from "../../state/session";
import { i18n } from "../../i18n";

beforeAll(async () => {
	await i18n.loadNamespaces("sessionDialogs");
});

const fake = vi.hoisted(() => {
	const invoke = vi.fn();
	return {
		invoke,
		session: null as SessionController | null,
		ompVersion: "19.4.11" as string | null,
		activeProject: "/project" as string | null,
		view: "chat" as MainView,
		activeTabId: "tab-1" as string | null,
		gitStatus: null as GitStatus | null,
		openTerminal: vi.fn(),
		refreshGit: vi.fn(),
	};
});

vi.mock("../../state/app", () => {
	const getState = () => ({
		omp: fake.ompVersion ? { version: fake.ompVersion } : null,
		activeProject: fake.activeProject,
		view: fake.view,
		tabs: [],
		openTerminal: fake.openTerminal,
	});
	return {
		controllerFor: (tabId: string) => (fake.session && fake.session.tabId === tabId ? fake.session : null),
		focusedTabId: () => fake.activeTabId,
		useApp: Object.assign(
			(selector?: (state: ReturnType<typeof getState>) => unknown) => (selector ? selector(getState()) : getState()),
			{ subscribe: () => () => {}, getState },
		),
	};
});

vi.mock("../../state/navigation", () => ({}));

vi.mock("../git/store", () => ({
	useGit: () => (fake.gitStatus ? { status: fake.gitStatus, version: 1 } : null),
	refreshGit: fake.refreshGit,
}));

import { CommitSheet } from "../git/CommitSheet";
import { PauseBanner } from "./PauseBanner";
import { toggleChatPause, usePausedChats } from "./pauseState";
import { SecretsSheet, SessionInfoSheet, sanitizeSecretEntries } from "./SessionDialogs";

let container: HTMLDivElement;
let root: Root;

function createSession(overrides: Partial<SessionView> = {}) {
	const commands: string[] = [];
	const current: SessionView = {
		mode: "live",
		working: false,
		readOnly: false,
		host: {
			hostId: "host-1",
			phase: "live",
			generation: 1,
			sessionId: "sess-info-1",
			ompVersion: fake.ompVersion,
			workspaceDirs: ["/project", "/shared-lib"],
		},
		guest: {
			phase: "live",
			entries: [
				{
					type: "message",
					id: "u1",
					parentId: null,
					timestamp: "2026-12-01T10:00:00Z",
					message: { role: "user", content: "Hello", timestamp: 1 },
				},
			],
			state: {
				model: { provider: "anthropic", id: "claude-sonnet-4-6" },
				thinkingLevel: "medium",
				contextUsage: { tokens: 1200, contextWindow: 200000, percent: 1 },
			},
		},
		...overrides,
	} as unknown as SessionView;

	const session = {
		tabId: "tab-1",
		projectPath: "/project",
		sessionFile: "/sessions/sess-info-1.jsonl",
		subscribe: () => () => {},
		getSnapshot: () => current,
		whenLive: async () => {},
		command: async (cmd: string) => {
			commands.push(cmd);
			return { output: [] };
		},
	} as unknown as SessionController;
	return { session, commands };
}

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	fake.invoke.mockReset().mockResolvedValue(undefined);
	fake.ompVersion = "19.4.11";
	fake.activeProject = "/project";
	fake.view = "chat";
	fake.activeTabId = "tab-1";
	fake.gitStatus = null;
	fake.session = null;
	fake.openTerminal.mockReset();
	fake.refreshGit.mockReset();
	Object.defineProperty(window, "vomp", {
		configurable: true,
		value: { platform: "linux", invoke: fake.invoke, on: () => () => {} },
	});
	usePausedChats.setState({ byTab: {}, pendingByTab: {} });
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	usePausedChats.setState({ byTab: {}, pendingByTab: {} });
	fake.session = null;
	vi.restoreAllMocks();
});

describe("SessionDialogs and PauseBanner", () => {
	it("sanitizeSecretEntries drops raw values and Deduplicates handles", () => {
		const sanitized = sanitizeSecretEntries([
			{ id: 1, name: "PROD_KEY", handle: "PROD_KEY", masked: "••••4321", value: "sk-raw-canary", scope: "global" },
			{ id: 2, name: "PROD_KEY", masked: "••••9999", value: "sk-duplicate" },
		]);
		expect(sanitized).toEqual([
			{ id: "1", name: "PROD_KEY", handle: "PROD_KEY", masked: "••••4321", scope: "global" },
		]);
		expect(JSON.stringify(sanitized)).not.toContain("sk-raw-canary");
	});

	it("renders masked secret handles without leaking raw values in text or attributes, and exposes no raw secret inputs", async () => {
		const canary = "sk-dom-canary-DO-NOT-LEAK-9988";
		const { session } = createSession();
		fake.session = session;
		fake.invoke.mockResolvedValue([
			{ id: 1, name: "PROD_ANTHROPIC_KEY", handle: "PROD_ANTHROPIC_KEY", masked: "••••4321", value: canary, scope: "global" },
		]);

		const consoleErrors = vi.spyOn(console, "error").mockImplementation(() => {});
		await act(async () => {
			root.render(createElement(SecretsSheet, { props: { tabId: "tab-1" }, close: vi.fn() }));
		});
		await act(async () => {
			await Promise.resolve();
		});

		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.textContent).toContain("PROD_ANTHROPIC_KEY");
		expect(dialog?.textContent).toContain("••••4321");
		expect(document.documentElement.textContent).not.toContain(canary);
		for (const el of document.querySelectorAll("*")) {
			for (const attr of el.attributes) {
				expect(attr.value).not.toContain(canary);
			}
		}
		expect(dialog?.querySelectorAll("input").length ?? 0).toBe(0);
		expect(consoleErrors).not.toHaveBeenCalled();
	});

	it("renders an error notice when secrets:list fails instead of showing empty state", async () => {
		const { session } = createSession();
		fake.session = session;
		fake.invoke.mockRejectedValue(new Error("keystore unavailable"));

		await act(async () => {
			root.render(createElement(SecretsSheet, { props: { tabId: "tab-1" }, close: vi.fn() }));
		});
		await act(async () => {
			await Promise.resolve();
		});

		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.textContent).toContain("keystore unavailable");
		expect(dialog?.textContent).not.toContain("No secrets saved");
	});

	it("does not re-invoke secrets:list when close identity changes, and opens /secrets add in terminal on Add click", async () => {
		const { session, commands } = createSession();
		fake.session = session;
		fake.invoke.mockResolvedValue([]);
		const firstClose = vi.fn();
		const secondClose = vi.fn();

		await act(async () => {
			root.render(createElement(SecretsSheet, { props: { tabId: "tab-1" }, close: firstClose }));
		});
		await act(async () => {
			await Promise.resolve();
		});
		await act(async () => {
			root.render(createElement(SecretsSheet, { props: { tabId: "tab-1" }, close: secondClose }));
		});
		expect(fake.invoke).toHaveBeenCalledTimes(1);

		const addBtn = [...(document.querySelector('[role="dialog"]')?.querySelectorAll("button") ?? [])].find(btn =>
			btn.textContent?.includes("Add secret in terminal"),
		);
		expect(addBtn).toBeDefined();
		await act(async () => {
			addBtn!.click();
			await Promise.resolve();
		});
		expect(commands).toEqual(["/secrets add"]);
		expect(fake.openTerminal).toHaveBeenCalledWith("tab-1");
		expect(secondClose).toHaveBeenCalled();
	});

	it("closes and renders nothing in SecretsSheet when omp version is below 19.4.2", async () => {
		fake.ompVersion = "19.4.1";
		const { session } = createSession();
		fake.session = session;
		const close = vi.fn();

		await act(async () => {
			root.render(createElement(SecretsSheet, { props: { tabId: "tab-1" }, close }));
		});

		expect(close).toHaveBeenCalled();
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(fake.invoke).not.toHaveBeenCalled();
	});

	it("renders SessionInfoSheet cleanly without getSnapshot or hook errors", async () => {
		const { session } = createSession();
		fake.session = session;
		fake.invoke.mockResolvedValue({ ok: true, usage: { tokens: 4000, contextWindow: 200000, percent: 2 } });
		const consoleErrors = vi.spyOn(console, "error").mockImplementation(() => {});

		await act(async () => {
			root.render(createElement(SessionInfoSheet, { props: { tabId: "tab-1" }, close: vi.fn() }));
		});
		await act(async () => {
			await Promise.resolve();
		});

		const text = document.querySelector('[role="dialog"]')?.textContent ?? "";
		expect(text).toContain("sess-info-1");
		expect(text).toContain("/project");
		expect(text).toContain("/shared-lib");
		expect(text).toContain("anthropic/claude-sonnet-4-6");
		expect(text).toContain("19.4.11");
		expect(consoleErrors).not.toHaveBeenCalled();
	});

	it("shows PauseBanner when paused and calls /pause when Resume is clicked", async () => {
		const { session, commands } = createSession();
		await act(async () => {
			root.render(createElement(PauseBanner, { session }));
		});
		expect(container.textContent).toBe("");

		await act(async () => {
			usePausedChats.getState().setPaused("tab-1", true);
		});
		expect(container.textContent).toContain("Agents paused");

		const resumeBtn = [...container.querySelectorAll("button")].find(btn => btn.textContent?.includes("Resume"));
		expect(resumeBtn).toBeDefined();
		await act(async () => {
			resumeBtn!.click();
			await Promise.resolve();
		});
		expect(commands).toEqual(["/pause"]);
		expect(usePausedChats.getState().byTab["tab-1"]).toBeUndefined();
	});

	it("resumes a live TSP omp.overlay.pause overlay via host:tsp-event instead of host:submit", async () => {
		let patchListener: ((patch: unknown) => void) | null = null;
		const pausedSnapshot = {
			hostId: "host-pause-tsp",
			generation: 1,
			epoch: 3,
			revision: 1,
			lifecycle: "live",
			negotiated: true,
			closing: false,
			availability: { available: false, reason: "Agents are paused. Resume this chat before sending a message." },
			composer: { sendable: false, text: "", cursor: 0, ghost: "", editorId: "editor", surfaceId: "s:1", queued: [], blockedBy: "panel" },
			surfaces: [{
				open: { id: "s:1", mode: "inline", role: "omp.session" },
				sequence: 1,
				closed: false,
				suspended: false,
				focus: null,
				settled: [],
				documentGeneration: 1,
				document: {
					id: "s:1",
					k: "col",
					c: [{
						id: "layer",
						k: "col",
						c: [{
							id: "layer/0",
							k: "overlay",
							p: { role: "omp.overlay.pause", head: "Paused", modal: true },
							c: [{
								id: "layer/0/0/actions/resume",
								k: "button",
								p: { role: "omp.btn", text: "Resume", actions: { click: "resume" }, keys: ["escape"] },
							}],
						}],
					}],
				},
			}],
		};
		const resumedPatch = {
			...pausedSnapshot,
			revision: 2,
			base: null,
			availability: { available: true, reason: null },
			composer: { ...pausedSnapshot.composer, sendable: true, blockedBy: null },
			surfaces: [{
				open: pausedSnapshot.surfaces[0]!.open,
				sequence: 2,
				closed: false,
				suspended: false,
				focus: null,
				settled: [],
				documentGeneration: 1,
				reset: true,
				nodes: [
					{ id: "s:1", k: "col", c: ["layer"] },
					{ id: "layer", k: "col" },
				],
			}],
		};
		const invoke = vi.fn(async (channel: string) => {
			if (channel === "host:tsp-snapshot") return pausedSnapshot;
			if (channel === "host:tsp-event") {
				queueMicrotask(() => patchListener?.(resumedPatch));
				return undefined;
			}
			return undefined;
		});
		Object.defineProperty(window, "vomp", {
			configurable: true,
			value: {
				platform: "linux",
				invoke,
				on: (channel: string, listener: (payload: unknown) => void) => {
					if (channel === "host:tsp-patch") patchListener = listener;
					return () => { if (patchListener === listener) patchListener = null; };
				},
			},
		});

		const { session, commands } = createSession({
			host: {
				hostId: "host-pause-tsp",
				generation: 1,
				phase: "live",
				sessionId: "sess-pause",
				ompVersion: "19.6.1",
			} as SessionView["host"],
		});
		await act(async () => {
			root.render(createElement(PauseBanner, { session }));
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(container.textContent).toContain("Agents paused");

		const resumeBtn = [...container.querySelectorAll("button")].find(btn => btn.textContent?.includes("Resume"));
		expect(resumeBtn).toBeDefined();
		await act(async () => {
			resumeBtn!.click();
			await new Promise(resolve => setTimeout(resolve, 0));
			await Promise.resolve();
		});
		await vi.waitFor(() => {
			expect(usePausedChats.getState().pendingByTab["tab-1"]).toBeUndefined();
		});
		expect(invoke).toHaveBeenCalledWith(
			"host:tsp-event",
			"host-pause-tsp",
			1,
			{ ev: "action", sf: "s:1", id: "layer/0/0/actions/resume", act: "resume" },
			3,
		);
		expect(commands).toEqual([]);
		expect(container.textContent).toBe("");
	});

	it("coalesces overlapping toggleChatPause calls for the same tab while a toggle is in flight", async () => {
		let resolveCommand!: () => void;
		const commands: string[] = [];
		const { session } = createSession();
		(session as unknown as { command: (cmd: string) => Promise<void> }).command = (cmd: string) => {
			commands.push(cmd);
			return new Promise<void>(resolve => { resolveCommand = resolve; });
		};
		const first = toggleChatPause(session);
		const second = toggleChatPause(session);
		expect(commands).toEqual(["/pause"]);
		expect(usePausedChats.getState().pendingByTab["tab-1"]).toBe(true);
		resolveCommand();
		await Promise.all([first, second]);
		expect(usePausedChats.getState().pendingByTab["tab-1"]).toBeUndefined();
		expect(usePausedChats.getState().byTab["tab-1"]).toBe(true);
	});

	it("clears paused state instead of leaving a ghost banner when the TSP pause overlay closes externally mid-resume", async () => {
		let patchListener: ((patch: unknown) => void) | null = null;
		const pausedSnapshot = {
			hostId: "host-pause-race",
			generation: 1,
			epoch: 4,
			revision: 1,
			lifecycle: "live",
			negotiated: true,
			closing: false,
			availability: { available: false, reason: "Agents are paused. Resume this chat before sending a message." },
			composer: { sendable: false, text: "", cursor: 0, ghost: "", editorId: "editor", surfaceId: "s:1", queued: [], blockedBy: "panel" },
			surfaces: [{
				open: { id: "s:1", mode: "inline", role: "omp.session" },
				sequence: 1,
				closed: false,
				suspended: false,
				focus: null,
				settled: [],
				documentGeneration: 1,
				document: {
					id: "s:1",
					k: "col",
					c: [{
						id: "layer",
						k: "col",
						c: [{
							id: "layer/0",
							k: "overlay",
							p: { role: "omp.overlay.pause", head: "Paused", modal: true },
							c: [{ id: "layer/0/0/actions/resume", k: "button", p: { role: "omp.btn", text: "Resume", actions: { click: "resume" } } }],
						}],
					}],
				},
			}],
		};
		const closedPatch = {
			...pausedSnapshot,
			revision: 2,
			base: null,
			availability: { available: true, reason: null },
			composer: { ...pausedSnapshot.composer, sendable: true, blockedBy: null },
			surfaces: [{
				open: pausedSnapshot.surfaces[0]!.open,
				sequence: 2,
				closed: false,
				suspended: false,
				focus: null,
				settled: [],
				documentGeneration: 1,
				reset: true,
				nodes: [{ id: "s:1", k: "col", c: ["layer"] }, { id: "layer", k: "col" }],
			}],
		};
		const invoke = vi.fn(async (channel: string) => {
			if (channel === "host:tsp-snapshot") return pausedSnapshot;
			if (channel === "host:tsp-event") {
				patchListener?.(closedPatch);
				throw new Error("omp screen: The target node is no longer available.");
			}
			return undefined;
		});
		Object.defineProperty(window, "vomp", {
			configurable: true,
			value: {
				platform: "linux",
				invoke,
				on: (channel: string, listener: (payload: unknown) => void) => {
					if (channel === "host:tsp-patch") patchListener = listener;
					return () => { if (patchListener === listener) patchListener = null; };
				},
			},
		});

		const { session } = createSession({
			host: { hostId: "host-pause-race", generation: 1, phase: "live", sessionId: "sess-race", ompVersion: "19.6.1" } as SessionView["host"],
		});
		usePausedChats.getState().setPaused("tab-1", true);
		await act(async () => {
			root.render(createElement(PauseBanner, { session }));
			await Promise.resolve();
			await Promise.resolve();
		});
		await act(async () => {
			await toggleChatPause(session);
		});
		expect(usePausedChats.getState().byTab["tab-1"]).toBeUndefined();
		expect(container.textContent).toBe("");
	});

	it("reports pause-specific copy on waitForNodeToLeave timeout instead of question wording", async () => {
		vi.useFakeTimers();
		try {
			const { waitForNodeToLeave } = await import("./ompDialogTsp");
			const snapshot = {
				hostId: "host-pause-timeout",
				generation: 1,
				documentGeneration: 1,
				epoch: 1,
				revision: 1,
				lifecycle: "live" as const,
				negotiated: true,
				closing: false,
				failure: null,
				availability: { available: false, reason: "Agents are paused. Resume this chat before sending a message." },
				composer: { sendable: false, text: "", cursor: 0, ghost: "", editorId: "editor", surfaceId: "s:1", queued: [], blockedBy: "panel" as const },
				surfaces: [{
					open: { id: "s:1", mode: "inline" as const, role: "omp.session" },
					sequence: 1,
					closed: false,
					suspended: false,
					focus: null,
					settled: [],
					documentGeneration: 1,
					document: { id: "s:1", k: "col" as const, c: [{ id: "layer/0", k: "overlay" as const, p: { role: "omp.overlay.pause" } }] },
				}],
			};
			const store = { getSnapshot: () => snapshot, subscribe: () => () => {} };
			const pending = waitForNodeToLeave(store, snapshot, "s:1", "layer/0", undefined, 50, {
				timeout: "omp screen: omp has not closed the pause overlay yet.",
				abort: "omp screen: Resuming from pause was interrupted.",
			});
			const caught = pending.catch((err: unknown) => err);
			await vi.advanceTimersByTimeAsync(60);
			const err = await caught;
			expect(err).toBeInstanceOf(Error);
			expect((err as Error).message).toBe("omp screen: omp has not closed the pause overlay yet.");
		} finally {
			vi.useRealTimers();
		}
	});

	it("shows 'Only this chat's changes' in CommitSheet only when an active chat matches the repo", async () => {
		fake.gitStatus = {
			root: "/project",
			branch: "main",
			head: "0123456789abcdef0123456789abcdef01234567",
			detached: false,
			unborn: false,
			upstream: null,
			ahead: 0,
			behind: 0,
			operation: null,
			files: [
				{ path: "src/app.ts", origPath: null, kind: "modified", index: null, worktree: "modified", conflict: null, submodule: false, additions: 3, deletions: 1, binary: false },
			],
			totals: { files: 1, staged: 0, unstaged: 1, untracked: 0, conflicted: 0, additions: 3, deletions: 1 },
		};

		const { TooltipProvider } = await import("@/ui");
		const { session } = createSession();
		fake.session = session;
		await act(async () => {
			root.render(createElement(TooltipProvider, null, createElement(CommitSheet, { props: { cwd: "/project", tabId: "tab-1" }, close: vi.fn() })));
		});
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Only this chat's changes");

		fake.view = "home";
		fake.activeTabId = null;
		fake.session = null;
		await act(async () => {
			root.render(createElement(TooltipProvider, null, createElement(CommitSheet, { props: { cwd: "/project" }, close: vi.fn() })));
		});
		expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("Only this chat's changes");
	});
});
