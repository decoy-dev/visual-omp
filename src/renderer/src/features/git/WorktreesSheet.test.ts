// @vitest-environment happy-dom
import type { FileRef } from "@shared/contracts/fileRefs";
import type { GitWorktree } from "@shared/contracts/git";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n";
import type { SessionView } from "@/state/session";
import { TooltipProvider } from "@/ui";
import {
	classifyWorktreeUsage,
	FILE_REF_BATCH_SIZE,
	hasUncertainWorktreeIdentity,
	isPathInsideWorktree,
	resolveCanonicalPaths,
	worktreeNeedsForce,
} from "./worktreeModel";

const fake = vi.hoisted(() => {
	const invoke = vi.fn();
	const toast = vi.fn();
	const refreshGit = vi.fn();
	const openChatIn = vi.fn();
	const startWorktree = vi.fn();
	const controllers = new Map<string, { getSnapshot(): SessionView | null; subscribe(fn: () => void): () => void; listeners: Set<() => void>; set(next: Partial<SessionView>): void }>();
	const appState = {
		activeProject: "/repo-wt-dirty" as string | null,
		projects: [{ path: "/repo", name: "repo" }, { path: "/repo-wt-dirty", name: "repo-wt-dirty" }],
		prefs: { extraProjects: ["/repo-wt-dirty"] },
		tabs: [] as { id: string; projectPath: string; title?: string | null }[],
		activateTab: vi.fn(),
		closeTab: vi.fn(async (tabId: string) => {
			appState.tabs = appState.tabs.filter(t => t.id !== tabId);
		}),
		refreshProjects: vi.fn(async () => {}),
	};
	const termState = {
		tabs: [] as { termId: string; cwd: string; command: string | null; seq: number; exitCode: number | null }[],
		close: vi.fn((termId: string) => {
			termState.tabs = termState.tabs.filter(t => t.termId !== termId);
		}),
	};
	const handoffState = {
		pending: {} as Record<string, unknown>,
		inFlight: {} as Record<string, { id: string; tabId: string; projectPath: string }>,
	};
	let knownPredicate: (view: SessionView) => boolean = () => true;
	const listeners = new Set<() => void>();
	const useApp = Object.assign(
		<T,>(select: (state: typeof appState) => T) => select(appState),
		{
			getState: () => appState,
			setState: (patch: Partial<typeof appState>) => {
				Object.assign(appState, patch);
				for (const fn of listeners) fn();
			},
			subscribe: (fn: () => void) => {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
		},
	);
	const useTerminals = Object.assign(
		<T,>(select: (state: typeof termState) => T) => select(termState),
		{ getState: () => termState },
	);
	const useLargeHandoffs = Object.assign(
		<T,>(select: (state: typeof handoffState) => T) => select(handoffState),
		{ getState: () => handoffState },
	);
	return {
		invoke, toast, refreshGit, openChatIn, startWorktree, controllers, appState, termState, handoffState,
		useApp, useTerminals, useLargeHandoffs,
		setKnownPredicate(fn: (view: SessionView) => boolean) { knownPredicate = fn; },
		stateKnown: (view: SessionView) => knownPredicate(view),
	};
});

vi.mock("@/state/app", () => ({
	useApp: fake.useApp,
	controllerFor: (id: string) => fake.controllers.get(id) ?? null,
}));
vi.mock("../onboarding/quit", () => ({ stateKnown: fake.stateKnown }));
vi.mock("../session-tools/largeHandoff", () => ({ useLargeHandoffs: fake.useLargeHandoffs }));
vi.mock("../panes/terminal", () => ({ useTerminals: fake.useTerminals }));
vi.mock("./actions", () => ({ openChatIn: fake.openChatIn, startWorktree: fake.startWorktree }));
vi.mock("./store", () => ({ refreshGit: fake.refreshGit }));
vi.mock("@/ui", async importOriginal => {
	const actual = await importOriginal<typeof import("@/ui")>();
	return {
		...actual,
		toast: fake.toast,
		Sheet: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? createElement("div", { "data-sheet": "" }, children) : null),
		SheetContent: ({ title, description, footer, children }: { title: string; description?: string; footer?: ReactNode; children?: ReactNode }) =>
			createElement("div", { role: "dialog", "aria-label": title }, createElement("h2", null, title), description ? createElement("p", null, description) : null, children, footer),
		Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? createElement("div", { "data-confirm-dialog": "" }, children) : null),
		DialogContent: ({ title, description, footer, children }: { title: string; description?: string; footer?: ReactNode; children?: ReactNode }) =>
			createElement("div", { role: "alertdialog", "aria-label": title }, createElement("h3", null, title), description ? createElement("p", null, description) : null, children, footer),
		DialogClose: ({ children }: { children: ReactNode }) => children,
	};
});

import { WorktreesSheet } from "./WorktreesSheet";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function makeController(view: Partial<SessionView>) {
	const listeners = new Set<() => void>();
	let current = {
		working: false,
		guest: null,
		host: null,
		mode: "live",
		readOnly: false,
		history: null,
		carryover: null,
		...view,
	} as unknown as SessionView;
	return {
		listeners,
		getSnapshot: () => current,
		subscribe: (fn: () => void) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		set(next: Partial<SessionView>) {
			current = { ...current, ...next } as SessionView;
			for (const fn of listeners) fn();
		},
	};
}

describe("worktreeModel", () => {
	it("matches exact paths, subfolders, macOS /private aliases, Windows casing and canonical symlinks without false prefix collisions", () => {
		expect(isPathInsideWorktree("/repo-wt1", "/repo-wt1", "darwin")).toBe(true);
		expect(isPathInsideWorktree("/repo-wt1/packages/app", "/repo-wt1", "darwin")).toBe(true);
		expect(isPathInsideWorktree("/repo-wt10", "/repo-wt1", "darwin")).toBe(false);
		expect(isPathInsideWorktree("/private/tmp/repo-wt1/sub", "/tmp/repo-wt1", "darwin")).toBe(true);
		expect(isPathInsideWorktree("c:\\work\\wt1\\src", "C:\\Work\\WT1", "win32")).toBe(true);
		expect(isPathInsideWorktree("/links/wt1", "/real/wt1", "darwin", "/real/wt1", "/real/wt1")).toBe(true);
	});

	it("batches canonical resolution by 100, isolates UNC/overlong paths, and fails closed on unresolved paths", async () => {
		const calls: number[] = [];
		const paths = [
			...Array.from({ length: 125 }, (_, i) => `/projects/p-${i}`),
			"\\\\server\\share\\unc",
			`/too-long/${"a".repeat(1025)}`,
		];
		const res = await resolveCanonicalPaths(paths, async refs => {
			calls.push(refs.length);
			return refs.map(ref => ({ kind: "folder", path: ref.replace("/projects/", "/real/") }) satisfies FileRef);
		});
		expect(calls).toEqual([FILE_REF_BATCH_SIZE, 25]);
		expect(res.canonical.get("/projects/p-0")).toBe("/real/p-0");
		expect(res.canonical.get("/projects/p-124")).toBe("/real/p-124");
		expect(res.unresolved.has("\\\\server\\share\\unc")).toBe(true);
		expect(res.unresolved.size).toBe(2);

		const wt: GitWorktree = {
			path: "/real/p-0", head: "abc", branch: "feat", detached: false, bare: false,
			locked: false, lockReason: null, prunable: false, pruneReason: null, isMain: false, isCurrent: false,
		};
		expect(hasUncertainWorktreeIdentity(wt, [{ id: "1", projectPath: "\\\\server\\share\\unc" }], [], res.unresolved)).toBe(true);
		expect(hasUncertainWorktreeIdentity(wt, [{ id: "1", projectPath: "/projects/p-0" }], [], res.unresolved)).toBe(false);
		expect(hasUncertainWorktreeIdentity({ ...wt, prunable: true }, [{ id: "1", projectPath: "\\\\server\\share\\unc" }], [], res.unresolved)).toBe(false);
	});

	it("classifies idle tabs, active replying/scheduled tabs and running terminals", () => {
		const snapshots = new Map<string, SessionView>([
			["idle", { working: false, guest: null, host: null, mode: "live", readOnly: false, history: null } as unknown as SessionView],
			["scheduled", {
				working: false,
				guest: null,
				host: { phase: "running", scheduledPrompts: [{ id: "p1", text: "ping", mode: "once" }], scheduledPromptsTotal: 1 },
				mode: "live",
				readOnly: false,
				history: null,
			} as unknown as SessionView],
		]);
		const usage = classifyWorktreeUsage(
			"/repo-wt1",
			[
				{ id: "idle", projectPath: "/repo-wt1" },
				{ id: "scheduled", projectPath: "/repo-wt1/packages/ui" },
				{ id: "other", projectPath: "/repo" },
			],
			[
				{ termId: "t1", cwd: "/repo-wt1", command: null, seq: 1, exitCode: null },
				{ termId: "t2", cwd: "/repo-wt1", command: null, seq: 2, exitCode: 0 },
			],
			id => snapshots.get(id) ?? null,
			"darwin",
		);
		expect(usage.openTabs.map(t => t.id)).toEqual(["idle", "scheduled"]);
		expect(usage.activeTabs.map(a => a.tab.id)).toEqual(["scheduled"]);
		expect(usage.idleTabs.map(t => t.id)).toEqual(["idle"]);
		expect(usage.runningTerminals.map(t => t.termId)).toEqual(["t1"]);
		expect(usage.exitedTerminals.map(t => t.termId)).toEqual(["t2"]);
	});

	it("only requires --force for non-prunable worktrees with positive dirtyFiles", () => {
		const base: GitWorktree = {
			path: "/wt", head: "abc", branch: "feat", detached: false, bare: false,
			locked: false, lockReason: null, prunable: false, pruneReason: null, isMain: false, isCurrent: false,
		};
		expect(worktreeNeedsForce({ ...base, dirtyFiles: 0 })).toBe(false);
		expect(worktreeNeedsForce({ ...base, dirtyFiles: null })).toBe(false);
		expect(worktreeNeedsForce({ ...base, dirtyFiles: 2 })).toBe(true);
		expect(worktreeNeedsForce({ ...base, prunable: true, dirtyFiles: 2 })).toBe(false);
	});
});

describe("WorktreesSheet", () => {
	let container: HTMLDivElement;
	let root: Root;
	let worktreeList: GitWorktree[];
	let resolveRefsHandler: (refs: string[]) => Promise<Array<FileRef | null>>;
	let termKillHandler: (termId: string) => Promise<void>;
	let hostStopHandler: (hostId: string) => Promise<void>;

	beforeAll(async () => {
		await i18n.loadNamespaces(["git"]);
	});

	beforeEach(() => {
		fake.invoke.mockReset();
		fake.toast.mockReset();
		fake.refreshGit.mockReset();
		fake.openChatIn.mockReset();
		fake.startWorktree.mockReset();
		fake.controllers.clear();
		fake.handoffState.inFlight = {};
		fake.setKnownPredicate(() => true);
		fake.appState.activeProject = "/repo-wt-dirty";
		fake.appState.projects = [{ path: "/repo", name: "repo" }, { path: "/repo-wt-dirty", name: "repo-wt-dirty" }];
		fake.appState.prefs = { extraProjects: ["/repo-wt-dirty"] };
		fake.appState.tabs = [];
		fake.appState.activateTab.mockClear();
		fake.appState.closeTab.mockClear();
		fake.appState.closeTab.mockImplementation(async (tabId: string) => {
			fake.appState.tabs = fake.appState.tabs.filter(t => t.id !== tabId);
		});
		fake.appState.refreshProjects.mockClear();
		fake.termState.tabs = [];
		fake.termState.close.mockClear();

		worktreeList = [
			{ path: "/repo", head: "1111111", branch: "main", detached: false, bare: false, locked: false, lockReason: null, prunable: false, pruneReason: null, isMain: true, isCurrent: false, dirtyFiles: 0 },
			{ path: "/repo-wt-busy", head: "2222222", branch: "feat/busy", detached: false, bare: false, locked: false, lockReason: null, prunable: false, pruneReason: null, isMain: false, isCurrent: false, dirtyFiles: 0 },
			{ path: "/repo-wt-dirty", head: "3333333", branch: "feat/dirty", detached: false, bare: false, locked: false, lockReason: null, prunable: false, pruneReason: null, isMain: false, isCurrent: true, dirtyFiles: 2 },
			{ path: "/repo-wt-stale", head: "4444444", branch: "feat/stale", detached: false, bare: false, locked: false, lockReason: null, prunable: true, pruneReason: "missing", isMain: false, isCurrent: false, dirtyFiles: null },
		];
		resolveRefsHandler = async refs => refs.map(path => ({ kind: "folder", path }));
		termKillHandler = async () => {};
		hostStopHandler = async () => {};

		fake.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
			if (channel === "git:worktrees") return worktreeList;
			if (channel === "fs:resolveRefs") {
				const req = args[0] as { refs: string[] };
				return resolveRefsHandler(req.refs);
			}
			if (channel === "term:kill") return termKillHandler(args[0] as string);
			if (channel === "host:stop") return hostStopHandler(args[0] as string);
			if (channel === "git:worktreeRemove") {
				worktreeList = worktreeList.filter(item => item.path !== args[1]);
				return undefined;
			}
			return undefined;
		});

		Object.assign(window, { vomp: { platform: "darwin", invoke: fake.invoke } });
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
	});

	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
	});

	const render = async () => {
		await act(async () => {
			root.render(
				createElement(
					TooltipProvider,
					null,
					createElement(WorktreesSheet, { props: { cwd: "/repo-wt-dirty" }, close: vi.fn() }),
				),
			);
		});
	};

	it("blocks removing a copy with active work and safely closes idle chat/terminal before removing a dirty copy", async () => {
		fake.appState.tabs = [
			{ id: "tab-busy", projectPath: "/repo-wt-busy" },
			{ id: "tab-idle", projectPath: "/repo-wt-dirty" },
		];
		fake.controllers.set("tab-busy", makeController({ working: true }));
		fake.controllers.set("tab-idle", makeController({ working: false }));
		fake.termState.tabs = [{ termId: "term-1", cwd: "/repo-wt-dirty", command: null, seq: 1, exitCode: null }];

		await render();

		const items = [...container.querySelectorAll("li")];
		expect(items).toHaveLength(3);

		const busyRow = items.find(li => li.textContent?.includes("repo-wt-busy"))!;
		const busyRemove = [...busyRow.querySelectorAll("button")].find(b => b.textContent === "Remove copy")!;
		expect(busyRemove.disabled).toBe(true);
		expect(busyRow.textContent).toContain("Wait for active work");

		const dirtyRow = items.find(li => li.textContent?.includes("repo-wt-dirty"))!;
		const dirtyRemove = [...dirtyRow.querySelectorAll("button")].find(b => b.textContent === "Remove copy")!;
		expect(dirtyRemove.disabled).toBe(false);
		await act(async () => dirtyRemove.click());

		const dialog = container.querySelector('[role="alertdialog"]')!;
		expect(dialog.textContent).toContain("2 uncommitted changes");
		expect(dialog.textContent).toContain("1 open chat in this copy will be closed first.");
		expect(dialog.textContent).toContain("1 running terminal in this copy will be stopped first.");

		const confirm = [...dialog.querySelectorAll("button")].find(b => b.textContent === "Discard changes and remove")!;
		await act(async () => confirm.click());

		expect(fake.invoke).toHaveBeenCalledWith("term:kill", "term-1");
		expect(fake.termState.close).toHaveBeenCalledWith("term-1");
		expect(fake.appState.closeTab).toHaveBeenCalledWith("tab-idle");
		expect(fake.invoke).toHaveBeenCalledWith("git:worktreeRemove", "/repo", "/repo-wt-dirty", true);
		expect(fake.invoke).toHaveBeenCalledWith("project:remove", "/repo-wt-dirty");
		expect(fake.appState.activeProject).toBe("/repo");
		expect(fake.refreshGit).toHaveBeenCalledWith("/repo", { pr: true });
	});

	it("fails closed when canonical path resolution fails while an open chat exists", async () => {
		fake.appState.tabs = [{ id: "tab-symlink", projectPath: "/symlink-alias" }];
		fake.controllers.set("tab-symlink", makeController({ working: true }));
		resolveRefsHandler = async () => {
			throw new Error("IPC rejected");
		};

		await render();
		const dirtyRow = [...container.querySelectorAll("li")].find(li => li.textContent?.includes("repo-wt-dirty"))!;
		const dirtyRemove = [...dirtyRow.querySelectorAll("button")].find(b => b.textContent === "Remove copy")!;
		expect(dirtyRemove.disabled).toBe(true);
		expect(dirtyRow.textContent).toContain("Couldn't verify folder paths");
	});

	it("fails closed when fs:resolveRefs returns null for an active chat alias", async () => {
		fake.appState.tabs = [{ id: "tab-alias", projectPath: "/unresolvable-alias" }];
		fake.controllers.set("tab-alias", makeController({ working: true }));
		resolveRefsHandler = async refs => refs.map(path => (path === "/unresolvable-alias" ? null : { kind: "folder", path }));

		await render();
		const dirtyRow = [...container.querySelectorAll("li")].find(li => li.textContent?.includes("repo-wt-dirty"))!;
		const dirtyRemove = [...dirtyRow.querySelectorAll("button")].find(b => b.textContent === "Remove copy")!;
		expect(dirtyRemove.disabled).toBe(true);
		expect(dirtyRow.textContent).toContain("Couldn't verify folder paths");
		expect(fake.invoke).not.toHaveBeenCalledWith("git:worktreeRemove", expect.anything(), expect.anything(), expect.anything());
	});

	it("aborts before closing a tab or removing the worktree if an idle chat starts work while term:kill is pending", async () => {
		const idleCtrl = makeController({ working: false });
		fake.appState.tabs = [{ id: "tab-idle", projectPath: "/repo-wt-dirty" }];
		fake.controllers.set("tab-idle", idleCtrl);
		fake.termState.tabs = [{ termId: "term-1", cwd: "/repo-wt-dirty", command: null, seq: 1, exitCode: null }];

		let finishKill!: () => void;
		termKillHandler = () => new Promise<void>(resolve => { finishKill = resolve; });

		await render();
		const dirtyRow = [...container.querySelectorAll("li")].find(li => li.textContent?.includes("repo-wt-dirty"))!;
		const dirtyRemove = [...dirtyRow.querySelectorAll("button")].find(b => b.textContent === "Remove copy")!;
		await act(async () => dirtyRemove.click());

		const dialog = container.querySelector('[role="alertdialog"]')!;
		const confirm = [...dialog.querySelectorAll("button")].find(b => b.textContent === "Discard changes and remove")!;
		// Start removal, then simulate the idle tab becoming active while term:kill is still awaiting.
		act(() => { confirm.click(); });
		await vi.waitFor(() => expect(finishKill).toBeDefined());
		act(() => { idleCtrl.set({ working: true }); });
		await act(async () => { finishKill(); });

		expect(fake.appState.closeTab).not.toHaveBeenCalled();
		expect(fake.invoke).not.toHaveBeenCalledWith("git:worktreeRemove", expect.anything(), expect.anything(), expect.anything());
		expect(fake.toast).toHaveBeenCalledWith(expect.objectContaining({ tone: "warn" }));
	});

	it("aborts before git:worktreeRemove if a new chat opens in the copy while closing tabs, and prevents duplicate confirmations", async () => {
		fake.appState.tabs = [{ id: "tab-idle", projectPath: "/repo-wt-dirty" }];
		fake.controllers.set("tab-idle", makeController({ working: false }));

		let releaseClose!: () => void;
		fake.appState.closeTab.mockImplementation(async (tabId: string) => {
			await new Promise<void>(resolve => { releaseClose = resolve; });
			fake.appState.tabs = [
				...fake.appState.tabs.filter(t => t.id !== tabId),
				{ id: "tab-new", projectPath: "/repo-wt-dirty" },
			];
			fake.controllers.set("tab-new", makeController({ working: false }));
		});

		await render();
		const dirtyRow = [...container.querySelectorAll("li")].find(li => li.textContent?.includes("repo-wt-dirty"))!;
		const dirtyRemove = [...dirtyRow.querySelectorAll("button")].find(b => b.textContent === "Remove copy")!;
		await act(async () => dirtyRemove.click());

		const dialog = container.querySelector('[role="alertdialog"]')!;
		const confirm = [...dialog.querySelectorAll("button")].find(b => b.textContent === "Discard changes and remove")!;
		// Rapid double-click must stay single-flight.
		act(() => {
			confirm.click();
			confirm.click();
		});
		await vi.waitFor(() => expect(releaseClose).toBeDefined());
		await act(async () => { releaseClose(); });

		expect(fake.appState.closeTab).toHaveBeenCalledTimes(1);
		expect(fake.invoke).not.toHaveBeenCalledWith("git:worktreeRemove", expect.anything(), expect.anything(), expect.anything());
		expect(fake.toast).toHaveBeenCalledWith(expect.objectContaining({ tone: "warn" }));
	});

	it("prunes stale missing-folder worktrees without passing force", async () => {
		await render();
		const staleRow = [...container.querySelectorAll("li")].find(li => li.textContent?.includes("repo-wt-stale"))!;
		const pruneBtn = [...staleRow.querySelectorAll("button")].find(b => b.textContent === "Remove stale link")!;
		await act(async () => pruneBtn.click());
		const dialog = container.querySelector('[role="alertdialog"]')!;
		const confirm = [...dialog.querySelectorAll("button")].find(b => b.textContent === "Remove stale link")!;
		await act(async () => confirm.click());
		expect(fake.invoke).toHaveBeenCalledWith("git:worktreeRemove", "/repo", "/repo-wt-stale", false);
	});

	it("blocks removal when chat state is unknown (starting/unsynced host) or an in-flight handoff targets the copy", async () => {
		fake.appState.tabs = [{ id: "tab-unsynced", projectPath: "/repo-wt-busy" }];
		fake.controllers.set("tab-unsynced", makeController({ working: false }));
		fake.setKnownPredicate(() => false);
		fake.handoffState.inFlight = {
			"h-1": { id: "h-1", tabId: "closed-tab", projectPath: "/repo-wt-dirty" },
		};

		await render();
		const busyRow = [...container.querySelectorAll("li")].find(li => li.textContent?.includes("repo-wt-busy"))!;
		expect([...busyRow.querySelectorAll("button")].find(b => b.textContent === "Remove copy")!.disabled).toBe(true);
		expect(busyRow.textContent).toContain("Checking whether chats in this copy are still active");

		const dirtyRow = [...container.querySelectorAll("li")].find(li => li.textContent?.includes("repo-wt-dirty"))!;
		expect([...dirtyRow.querySelectorAll("button")].find(b => b.textContent === "Remove copy")!.disabled).toBe(true);
		expect(dirtyRow.textContent).toContain("A handoff is running in this copy");
	});

	it("preserves blockers and aborts deletion if term:kill or host:stop fails", async () => {
		fake.appState.tabs = [{ id: "tab-idle", projectPath: "/repo-wt-dirty" }];
		fake.controllers.set(
			"tab-idle",
			makeController({ working: false, host: { hostId: "h-dirty", phase: "running" } as unknown as SessionView["host"] }),
		);
		fake.termState.tabs = [{ termId: "term-1", cwd: "/repo-wt-dirty", command: null, seq: 1, exitCode: null }];
		termKillHandler = async () => { throw new Error("term busy"); };

		await render();
		const dirtyRow = () => [...container.querySelectorAll("li")].find(li => li.textContent?.includes("repo-wt-dirty"))!;
		await act(async () => [...dirtyRow().querySelectorAll("button")].find(b => b.textContent === "Remove copy")!.click());
		await act(async () => [...container.querySelector('[role="alertdialog"]')!.querySelectorAll("button")].find(b => b.textContent === "Discard changes and remove")!.click());

		expect(fake.termState.close).not.toHaveBeenCalled();
		expect(fake.appState.closeTab).not.toHaveBeenCalled();
		expect(fake.invoke).not.toHaveBeenCalledWith("git:worktreeRemove", expect.anything(), expect.anything(), expect.anything());

		// Now let term:kill succeed, but fail host:stop: tab must remain open and worktree must not be deleted.
		termKillHandler = async () => {};
		hostStopHandler = async () => { throw new Error("host stuck"); };
		await act(async () => [...dirtyRow().querySelectorAll("button")].find(b => b.textContent === "Remove copy")!.click());
		await act(async () => [...container.querySelector('[role="alertdialog"]')!.querySelectorAll("button")].find(b => b.textContent === "Discard changes and remove")!.click());

		expect(fake.invoke).toHaveBeenCalledWith("host:stop", "h-dirty");
		expect(fake.appState.closeTab).not.toHaveBeenCalled();
		expect(fake.invoke).not.toHaveBeenCalledWith("git:worktreeRemove", expect.anything(), expect.anything(), expect.anything());
	});

	it("resolves symlinked sidebar project paths before deletion so dangling aliases are removed and activeProject falls back", async () => {
		let deleted = false;
		fake.appState.activeProject = "/links/wt-dirty";
		fake.appState.projects = [{ path: "/repo", name: "repo" }, { path: "/links/wt-dirty", name: "wt-dirty" }];
		fake.appState.prefs = { extraProjects: ["/links/wt-dirty"] };
		fake.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
			if (channel === "git:worktrees") {
				return deleted
					? [{ path: "/repo", head: "aaa", branch: "main", detached: false, bare: false, locked: false, lockReason: null, prunable: false, pruneReason: null, isMain: true, isCurrent: true, dirtyFiles: 0 }]
					: [
							{ path: "/repo", head: "aaa", branch: "main", detached: false, bare: false, locked: false, lockReason: null, prunable: false, pruneReason: null, isMain: true, isCurrent: false, dirtyFiles: 0 },
							{ path: "/repo-wt-dirty", head: "bbb", branch: "feat/dirty", detached: false, bare: false, locked: false, lockReason: null, prunable: false, pruneReason: null, isMain: false, isCurrent: true, dirtyFiles: 2 },
						];
			}
			if (channel === "fs:resolveRefs") {
				const { refs } = args[0] as { refs: string[] };
				// Once git:worktreeRemove deletes /repo-wt-dirty, the symlink /links/wt-dirty becomes dangling and resolves to null!
				return refs.map(ref => {
					if (ref === "/links/wt-dirty") return deleted ? null : ({ kind: "folder", path: "/repo-wt-dirty" } satisfies FileRef);
					if (ref === "/repo-wt-dirty") return deleted ? null : ({ kind: "folder", path: "/repo-wt-dirty" } satisfies FileRef);
					return { kind: "folder", path: ref } satisfies FileRef;
				});
			}
			if (channel === "git:worktreeRemove") {
				deleted = true;
				return undefined;
			}
			return undefined;
		});

		await render();
		const dirtyRow = [...container.querySelectorAll("li")].find(li => li.textContent?.includes("repo-wt-dirty"))!;
		await act(async () => [...dirtyRow.querySelectorAll("button")].find(b => b.textContent === "Remove copy")!.click());
		await act(async () => [...container.querySelector('[role="alertdialog"]')!.querySelectorAll("button")].find(b => b.textContent === "Discard changes and remove")!.click());

		expect(fake.invoke).toHaveBeenCalledWith("project:remove", "/links/wt-dirty");
		expect(fake.appState.activeProject).toBe("/repo");
	});

	it("canonicalizes symlinked targetCwd before deletion and removes the deleted copy from a bare or mainless sheet", async () => {
		let deleted = false;
		const worktreeListCalls: string[] = [];
		fake.appState.activeProject = "/other-project";
		fake.appState.projects = [{ path: "/other-project", name: "other-project" }];
		fake.appState.prefs = { extraProjects: [] };
		fake.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
			if (channel === "git:worktrees") {
				const cwd = args[0] as string;
				worktreeListCalls.push(cwd);
				if (deleted && cwd === "/links/bare-target") throw new Error("ENOENT: deleted worktree");
				return deleted
					? [{ path: "/bare-repo.git", head: "0000000", branch: null, detached: false, bare: true, locked: false, lockReason: null, prunable: false, pruneReason: null, isMain: true, isCurrent: false, dirtyFiles: null }]
					: [
							{ path: "/bare-repo.git", head: "0000000", branch: null, detached: false, bare: true, locked: false, lockReason: null, prunable: false, pruneReason: null, isMain: true, isCurrent: false, dirtyFiles: null },
							{ path: "/bare-wt-only", head: "bbb", branch: "feat/only", detached: false, bare: false, locked: false, lockReason: null, prunable: false, pruneReason: null, isMain: false, isCurrent: true, dirtyFiles: 0 },
						];
			}
			if (channel === "fs:resolveRefs") {
				const { refs } = args[0] as { refs: string[] };
				return refs.map(ref => {
					if (ref === "/links/bare-target") return deleted ? null : ({ kind: "folder", path: "/bare-wt-only" } satisfies FileRef);
					if (ref === "/bare-wt-only") return deleted ? null : ({ kind: "folder", path: "/bare-wt-only" } satisfies FileRef);
					return { kind: "folder", path: ref } satisfies FileRef;
				});
			}
			if (channel === "git:worktreeRemove") {
				deleted = true;
				return undefined;
			}
			return undefined;
		});

		await act(async () => {
			root.render(
				createElement(
					TooltipProvider,
					null,
					createElement(WorktreesSheet, { props: { cwd: "/links/bare-target" }, close: vi.fn() }),
				),
			);
		});
		const row = [...container.querySelectorAll("li")].find(li => li.textContent?.includes("bare-wt-only"))!;
		await act(async () => [...row.querySelectorAll("button")].find(b => b.textContent === "Remove copy")!.click());
		await act(async () => [...container.querySelector('[role="alertdialog"]')!.querySelectorAll("button")].find(b => b.textContent === "Remove copy")!.click());

		expect(worktreeListCalls[0]).toBe("/links/bare-target");
		expect(worktreeListCalls.slice(1).every(cwd => cwd === "/bare-repo.git")).toBe(true);
		expect(fake.invoke).not.toHaveBeenCalledWith("project:remove", "/links/bare-target");
		expect([...container.querySelectorAll("li")].some(li => li.textContent?.includes("bare-wt-only"))).toBe(false);

		// Mainless case with symlinked targetCwd: resolves targetCwd before deletion, skips reloading deleted path, and prunes list.
		deleted = false;
		const mainlessCalls: string[] = [];
		fake.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
			if (channel === "git:worktrees") {
				const cwd = args[0] as string;
				mainlessCalls.push(cwd);
				if (deleted && cwd === "/links/only-wt") throw new Error("ENOENT: deleted worktree");
				return [
					{ path: "/real-only-wt", head: "ccc", branch: "feat/solo", detached: false, bare: false, locked: false, lockReason: null, prunable: false, pruneReason: null, isMain: false, isCurrent: true, dirtyFiles: 0 },
				];
			}
			if (channel === "fs:resolveRefs") {
				const { refs } = args[0] as { refs: string[] };
				return refs.map(ref => {
					if (ref === "/links/only-wt") return deleted ? null : ({ kind: "folder", path: "/real-only-wt" } satisfies FileRef);
					if (ref === "/real-only-wt") return deleted ? null : ({ kind: "folder", path: "/real-only-wt" } satisfies FileRef);
					return { kind: "folder", path: ref } satisfies FileRef;
				});
			}
			if (channel === "git:worktreeRemove") {
				deleted = true;
				return undefined;
			}
			return undefined;
		});

		await act(async () => {
			root.render(
				createElement(
					TooltipProvider,
					null,
					createElement(WorktreesSheet, { props: { cwd: "/links/only-wt" }, close: vi.fn() }),
				),
			);
		});
		const soloRow = [...container.querySelectorAll("li")].find(li => li.textContent?.includes("real-only-wt"))!;
		await act(async () => [...soloRow.querySelectorAll("button")].find(b => b.textContent === "Remove copy")!.click());
		await act(async () => [...container.querySelector('[role="alertdialog"]')!.querySelectorAll("button")].find(b => b.textContent === "Remove copy")!.click());

		expect(mainlessCalls).toEqual(["/links/only-wt"]);
		expect(fake.invoke).not.toHaveBeenCalledWith("project:remove", "/links/only-wt");
		expect([...container.querySelectorAll("li")].some(li => li.textContent?.includes("real-only-wt"))).toBe(false);
	});
});
