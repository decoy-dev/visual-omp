// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from "react";
import type { PropsWithChildren } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EditorId } from "@shared/editors";
import type { SessionController } from "../../state/session";
import type { GitDiff, GitFileDiff, GitLogCommit, GitLogOptions, GitStatus } from "@shared/contracts/git";
import type { GitView } from "./git-store";
import { DiffPane } from "./DiffPane";
import { TooltipProvider } from "../../ui";
import type * as Ui from "../../ui";
import "../../i18n";

const fake = vi.hoisted(() => ({
	invoke: vi.fn(),
	view: {} as GitView,
	gitListeners: new Set<() => void>(),
	dirty: false,
	files: null as GitFileDiff[] | null,
	root: "/repo",
	preferredEditor: null as EditorId | null,
	resolveRefs: null as (() => Promise<unknown>) | null,
}));
vi.mock("../../state/app", () => {
	const getState = () => ({ prefs: { preferredEditor: fake.preferredEditor } });
	return {
		currentDock: () => ({ width: 420 }),
		useApp: Object.assign((select?: (state: ReturnType<typeof getState>) => unknown) => (select ? select(getState()) : getState()), {
			subscribe: () => () => {},
			getState,
		}),
		controllerFor: vi.fn(),
	};
});
const requestStore = vi.hoisted(() => ({
	listeners: new Set<() => void>(),
	state: { request: null as { projectPath: string; tabId: string | null; path: string } | null },
}));
vi.mock("./git-store", () => {
	const useFileChangesRequest = Object.assign(
		<T,>(select: (state: typeof requestStore.state) => T) => {
			// Subscribe so DiffPane re-renders when request changes or is cleared.
			return useSyncStore(select);
		},
		{
			setState: (patch: Partial<typeof requestStore.state>) => {
				requestStore.state = { ...requestStore.state, ...patch };
				for (const listener of requestStore.listeners) listener();
			},
			getState: () => requestStore.state,
		},
	);
	return {
		useGit: () => useSyncExternalStore(
			listener => {
				fake.gitListeners.add(listener);
				return () => fake.gitListeners.delete(listener);
			},
			() => fake.view,
		),
		refreshGit: vi.fn(),
		useFileChangesRequest,
	};
});
vi.mock("./common", () => ({
	listRowMotion: {}, usePaneVisible: () => true,
	PaneToolbar: ({ children }: PropsWithChildren) => createElement("div", null, children),
}));
vi.mock("../../ui/TargetContextMenu", () => ({ TargetContextMenu: ({ children }: PropsWithChildren) => children }));
vi.mock("motion/react", () => {
	const tag = (name: string) => ({ children, initial, animate, exit, transition, layout, layoutDependency, layoutId, ...props }: PropsWithChildren<Record<string, unknown>>) => createElement(name, props, children);
	return { AnimatePresence: ({ children }: PropsWithChildren) => children, MotionConfig: ({ children }: PropsWithChildren) => children, motion: { div: tag("div"), ul: tag("ul"), li: tag("li"), span: tag("span") }, useReducedMotionConfig: () => true };
});
vi.mock("../../ui", async () => ({
	...await vi.importActual<typeof Ui>("../../ui"),
	PresenceSwap: ({ children }: PropsWithChildren) => children,
	Expand: ({ children, open }: PropsWithChildren<{ open: boolean }>) => open ? children : null,
	useMotionReduced: () => true,
}));

const commit = (i: number): GitLogCommit => ({ sha: (i + 1).toString(16).padStart(40, "0"), shortSha: (i + 1).toString(16).padStart(7, "0"), subject: `Commit ${i}`, body: "", author: "Author", authorDate: "2026-10-29T12:00:00+00:00", files: 1, additions: 1, deletions: 0 });
const file: GitFileDiff = { path: "example.ts", origPath: null, kind: "added", untracked: false, binary: false, oldMode: null, newMode: "100644", additions: 1, deletions: 0, patch: "", truncated: false, hunks: [{ header: "@@ -0,0 +1 @@", oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, section: "", lines: [{ kind: "add", text: "export const example = 1;", oldLine: null, newLine: 1, noNewline: false }] }] };
let element: HTMLDivElement;
let root: Root;
let snapshots: Map<string, GitLogCommit[]>;
let initial: GitLogCommit[];
const buttons = () => [...element.querySelectorAll<HTMLButtonElement>("button")];
const button = (name: string) => buttons().find(node => node.textContent === name)!;
const rows = () => [...element.querySelectorAll<HTMLButtonElement>('ul[aria-label="Commit history"] button')];
const logCalls = () => fake.invoke.mock.calls.filter(call => call[0] === "git:log");
function useSyncStore<T>(select: (state: typeof requestStore.state) => T): T {
	return useSyncExternalStore(
		listener => {
			requestStore.listeners.add(listener);
			return () => requestStore.listeners.delete(listener);
		},
		() => select(requestStore.state),
	);
}

const render = async (session: SessionController | null = null, projectPath = "/repo") => {
	await act(async () => root.render(createElement(TooltipProvider, null, createElement(DiffPane, { projectPath, session }))));
};
const click = async (node: HTMLButtonElement) => { await act(async () => node.click()); };
const update = async (head: string, dirty = false, session: SessionController | null = null, projectPath = "/repo") => {
	fake.dirty = dirty;
	fake.view = { ...fake.view, version: fake.view.version + 1, status: { ...fake.view.status!, head } };
	await act(async () => {
		for (const listener of fake.gitListeners) listener();
	});
	await render(session, projectPath);
};

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	fake.invoke.mockReset(); fake.dirty = false; fake.files = null; fake.root = "/repo"; fake.preferredEditor = null; fake.resolveRefs = null;
	requestStore.state = { request: null };
	initial = Array.from({ length: 65 }, (_, i) => commit(i));
	snapshots = new Map([[initial[0]!.sha, initial]]);
	fake.view = { version: 1, notRepo: false, error: null, status: { head: initial[0]!.sha, files: [] } as unknown as GitStatus };
	fake.invoke.mockImplementation(async (channel: string, _cwd: string, options?: GitLogOptions & { commit?: string }) => {
		if (channel === "git:log") {
			const history = snapshots.get(options!.head!);
			if (!history) throw new Error("Unknown history snapshot");
			return history.slice(options?.skip ?? 0, (options?.skip ?? 0) + (options?.limit ?? 30));
		}
		if (channel === "git:diff") return { root: fake.root, base: options?.commit ? "empty" : "HEAD", files: options?.commit ? [file] : fake.files ?? (fake.dirty ? [file] : []) } satisfies GitDiff;
		if (channel === "fs:resolveRefs") return fake.resolveRefs ? fake.resolveRefs() : [];
		if (channel === "app:info") return { homeDir: "/home/test" };
		if (channel === "app:openInEditor") return undefined;
		return null;
	});
	Object.assign(window, { vomp: { platform: "darwin", invoke: fake.invoke } });
	element = document.createElement("div"); document.body.append(element); root = createRoot(element);
});
afterEach(async () => { await act(async () => root.unmount()); element.remove(); });

it("pins older pages while a new commit arrives, then refreshes the entire loaded window coherently", async () => {
	await render(); expect(rows()).toHaveLength(30);
	await click(button("Show more")); expect(rows()).toHaveLength(60);
	const added = commit(999);
	snapshots.set(added.sha, [added, ...initial]);
	// HEAD changes in Git before the watcher delivers its next status snapshot.
	await click(button("Show more"));
	expect(rows()).toHaveLength(65);
	expect(rows().map(row => row.title)).toEqual(initial.map(item => item.subject));
	await update(added.sha);
	expect(rows()).toHaveLength(66);
	expect(rows().map(row => row.title)).toEqual([added, ...initial].map(item => item.subject));
	expect(new Set(rows().map(row => row.title)).size).toBe(66);
	expect(logCalls().every(call => call[2].limit === 30)).toBe(true);
});

it("retains loaded pages and avoids history requests when working files change but HEAD does not", async () => {
	await render(); await click(button("Show more"));
	const calls = logCalls().length;
	await update(initial[0]!.sha, true);
	expect(element.textContent!.indexOf("Uncommitted changes")).toBeLessThan(element.textContent!.indexOf("Commit history"));
	expect(rows()).toHaveLength(60);
	expect(logCalls()).toHaveLength(calls);
	expect(button("Review code")).toBeDefined();
	await update(initial[0]!.sha, false);
	expect(element.textContent).toContain("No uncommitted changes");
	expect(rows()).toHaveLength(60);
	expect(logCalls()).toHaveLength(calls);
});

it("supports keyboard history navigation and read-only selection while retaining history on Back", async () => {
	await render();
	const first = rows()[0]!;
	first.focus();
	await act(async () => first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
	expect(document.activeElement).toBe(rows()[1]);
	await click(document.activeElement as HTMLButtonElement);
	expect(button("Back to changes")).toBe(document.activeElement);
	expect(element.querySelector('[role="region"][aria-label="Commit details"]')?.textContent).toContain("Read-only");
	expect(element.querySelector('ul[aria-label="Changed files"]')).not.toBeNull();
	expect(element.querySelector('button[aria-label="Discard changes to this file"]')).toBeNull();
	expect(element.querySelector('button[aria-label^="Comment on line"]')).toBeNull();
	expect(button("Review code")).toBeUndefined();
	await click(element.querySelector<HTMLButtonElement>('button[aria-label="Collapse this file"]')!);
	expect(element.querySelector('button[aria-label="Expand this file"]')).not.toBeNull();
	const calls = logCalls().length;
	await click(button("Back to changes"));
	expect(document.activeElement?.textContent).toBe("Commit history");
	expect(rows()).toHaveLength(30);
	expect(logCalls()).toHaveLength(calls);
});

it("filters uncommitted changes to the focused chat and opens files in the preferred editor at the first changed line", async () => {
	const otherFile: GitFileDiff = { ...file, path: "other.ts", hunks: [{ ...file.hunks[0]!, newStart: 4, lines: [{ kind: "add", text: "export const other = 2;", oldLine: null, newLine: 7, noNewline: false }] }] };
	fake.files = [file, otherFile];
	fake.preferredEditor = "cursor";
	const entries = [
		{
			type: "message",
			id: "a1",
			parentId: null,
			timestamp: "2026-12-02T10:00:00Z",
			message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "edit", arguments: { path: "/repo/other.ts" } }], model: "claude", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } }, stopReason: "toolUse", timestamp: 1000 },
		},
		{
			type: "message",
			id: "r1",
			parentId: "a1",
			timestamp: "2026-12-02T10:00:01Z",
			message: { role: "toolResult", toolCallId: "c1", toolName: "edit", content: [{ type: "text", text: "ok" }], details: { path: "/repo/other.ts" }, isError: false, timestamp: 1001 },
		},
	];
	const state = { carryover: entries, displayLeaf: null, history: null, guest: null, mode: "live" };
	const session = { tabId: "tab-1", getSnapshot: () => state, subscribe: () => () => {} } as unknown as SessionController;
	await render(session);
	expect(element.querySelectorAll("section[aria-label='example.ts']")).toHaveLength(1);
	expect(element.querySelectorAll("section[aria-label='other.ts']")).toHaveLength(1);
	await click(button("This chat (1)"));
	expect(element.querySelectorAll("section[aria-label='example.ts']")).toHaveLength(0);
	expect(element.querySelectorAll("section[aria-label='other.ts']")).toHaveLength(1);
	const openBtn = element.querySelector<HTMLButtonElement>('button[aria-label="Open in Cursor"]');
	expect(openBtn).not.toBeNull();
	await click(openBtn!);
	expect(fake.invoke).toHaveBeenCalledWith("app:openInEditor", "/repo/other.ts", 7);

	// If the chat's edited file is no longer dirty, show the recovery button to return to all changes.
	fake.files = [file];
	await update(initial[0]!.sha, true, session);
	expect(element.textContent).toContain("None of the files edited in this chat have uncommitted changes.");
	await click(button("Show all changes"));
	expect(element.querySelectorAll("section[aria-label='example.ts']")).toHaveLength(1);
});

it("preserves unsaved comment drafts and saved-comment edits across filter switches, and flags repo-wide review and hidden comments", async () => {
	const otherFile: GitFileDiff = { ...file, path: "other.ts", hunks: [{ ...file.hunks[0]!, newStart: 4, lines: [{ kind: "add", text: "export const other = 2;", oldLine: null, newLine: 7, noNewline: false }] }] };
	fake.files = [file, otherFile];
	const entries = [
		{
			type: "message",
			id: "a1",
			parentId: null,
			timestamp: "2026-12-02T10:00:00Z",
			message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "edit", arguments: { path: "/repo/other.ts" } }], model: "claude", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } }, stopReason: "toolUse", timestamp: 1000 },
		},
		{
			type: "message",
			id: "r1",
			parentId: "a1",
			timestamp: "2026-12-02T10:00:01Z",
			message: { role: "toolResult", toolCallId: "c1", toolName: "edit", content: [{ type: "text", text: "ok" }], details: { path: "/repo/other.ts" }, isError: false, timestamp: 1001 },
		},
	];
	const state = { carryover: entries, displayLeaf: null, history: null, guest: null, mode: "live" };
	const session = { tabId: "tab-2", getSnapshot: () => state, subscribe: () => () => {} } as unknown as SessionController;
	await render(session);

	// 1. Add a saved comment on example.ts (excluded under "This chat"), then start editing it.
	const exampleSection = () => element.querySelector("section[aria-label='example.ts']")!;
	await click(exampleSection().querySelector<HTMLButtonElement>('button[aria-label="Comment on line 1"]')!);
	const setTextarea = async (textarea: HTMLTextAreaElement, value: string) => {
		const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
		await act(async () => {
			setter.call(textarea, value);
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
	};
	await setTextarea(exampleSection().querySelector<HTMLTextAreaElement>("textarea")!, "Saved note");
	await click(button("Add comment"));

	// Start editing the saved comment on example.ts AND open a new unsaved draft on example.ts.
	await click(exampleSection().querySelector<HTMLButtonElement>('button[aria-label="Edit comment"]')!);
	await setTextarea(exampleSection().querySelector<HTMLTextAreaElement>("textarea")!, "Saved note (edited draft)");
	await click(exampleSection().querySelector<HTMLButtonElement>('button[aria-label="Comment on line 1"]')!);
	const boxesBefore = [...exampleSection().querySelectorAll<HTMLTextAreaElement>("textarea")];
	await setTextarea(boxesBefore[1]!, "Unsaved new draft");

	// 2. Switch to "This chat (1)": review button clarifies repo-wide scope and footer flags hidden comment.
	await click(button("This chat (1)"));
	expect(button("Review all changes")?.title).toContain("all uncommitted changes in this repository");
	expect(element.textContent).toContain("1 comment ready to send (1 in other files)");

	// 3. Return via "Show all changes": both unsaved comment edit and unsaved new draft survive intact.
	await click(button("Show all changes"));
	const boxesAfter = [...exampleSection().querySelectorAll<HTMLTextAreaElement>("textarea")];
	expect(boxesAfter.map(box => box.value)).toEqual(["Saved note (edited draft)", "Unsaved new draft"]);
	await click(button("Clear comments"));
});

it("retains a file-change jump request until canonical project lookup resolves, then reveals and selects a hidden target", async () => {
	// Arbitrary user symlink (/links/app -> /real/repo/packages/app) requires fs:resolveRefs to match gitRoot.
	const projectPath = "/links/app";
	fake.root = "/real/repo";
	const indexFile: GitFileDiff = { ...file, path: "packages/app/src/index.ts" };
	const chatFile: GitFileDiff = { ...file, path: "packages/app/src/chat.ts" };
	fake.files = [chatFile, indexFile];

	let finishResolveRefs!: (value: unknown) => void;
	fake.resolveRefs = () => new Promise(resolve => { finishResolveRefs = resolve; });

	const entries = [
		{
			type: "message",
			id: "a1",
			parentId: null,
			timestamp: "2026-12-02T10:00:00Z",
			message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "edit", arguments: { path: "/real/repo/packages/app/src/chat.ts" } }], model: "claude", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } }, stopReason: "toolUse", timestamp: 1000 },
		},
		{
			type: "message",
			id: "r1",
			parentId: "a1",
			timestamp: "2026-12-02T10:00:01Z",
			message: { role: "toolResult", toolCallId: "c1", toolName: "edit", content: [{ type: "text", text: "ok" }], details: { path: "/real/repo/packages/app/src/chat.ts" }, isError: false, timestamp: 1001 },
		},
	];
	const state = { carryover: entries, displayLeaf: null, history: null, guest: null, mode: "live" };
	const session = { tabId: "tab-canon", getSnapshot: () => state, subscribe: () => () => {} } as unknown as SessionController;

	// git:diff resolves immediately while fs:resolveRefs is still pending.
	await render(session, projectPath);
	await click(button("This chat (1)"));
	expect(element.querySelector("section[aria-label='packages/app/src/index.ts']")).toBeNull();

	// Queue a jump request using the symlinked path while canonical lookup is still unresolved.
	const { useFileChangesRequest } = await import("./git-store");
	await act(async () => {
		useFileChangesRequest.setState({
			request: { projectPath, tabId: "tab-canon", path: "/links/app/src/index.ts" },
		});
	});
	// Request must NOT be discarded while canonical project lookup is pending.
	expect(requestStore.state.request).not.toBeNull();

	// Now resolve fs:resolveRefs -> DiffPane resets the filter, reveals index.ts, selects it, and consumes the request.
	await act(async () => {
		finishResolveRefs([{ kind: "folder", path: "/real/repo/packages/app" }]);
	});
	expect(requestStore.state.request).toBeNull();
	expect(element.querySelector("section[aria-label='packages/app/src/index.ts']")).not.toBeNull();
	const current = element.querySelector<HTMLButtonElement>('ul[aria-label="Changed files"] button[aria-current="true"]');
	expect(current?.title).toBe("packages/app/src/index.ts");
});
