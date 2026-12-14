// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { useComposerDrafts } from "../../chat/composer/drafts";
import type * as ShellHooks from "../../shell/hooks";
import type { SessionController, SessionView } from "../../state/session";
import { LargeHandoffRow, useLargeHandoffs } from "./largeHandoff";
import { startHandoffToNewChat } from "./handoffNewChat";
import { canHandoffToNewChat, isLiveHandoffRunning } from "./handoffState";
import { TextActionSheet } from "./ModeSheets";
import { i18n } from "../../i18n";

beforeAll(async () => {
	await i18n.loadNamespaces("sessionDialogs");
});

const app = vi.hoisted(() => ({
	state: { tabs: [] as { id: string; title: string }[], newChat: vi.fn<(folder: string) => Promise<string | null>>() },
	listeners: new Set<(state: { tabs: { id: string; title: string }[] }) => void>(),
	controllers: new Map<string, unknown>(),
}));
vi.mock("../../state/app", () => ({
	useApp: {
		getState: () => app.state,
		subscribe: (listener: (state: { tabs: { id: string; title: string }[] }) => void) => {
			app.listeners.add(listener);
			return () => app.listeners.delete(listener);
		},
	},
	controllerFor: (id: string) => app.controllers.get(id),
}));
vi.mock("../../shell/hooks", async importOriginal => ({
	...(await importOriginal<typeof ShellHooks>()),
	chatTitle: (_view: unknown, title: string) => title,
}));

const flush = async () => { for (let index = 0; index < 14; index++) await Promise.resolve(); };

function makeSession(initial: Partial<SessionView>, sessionFile: string | null = "/sessions/source.jsonl") {
	let view = {
		mode: "history",
		readOnly: false,
		working: false,
		host: null,
		guest: null,
		history: { header: { type: "session", id: "source", timestamp: "2026-12-01T10:00:00Z", cwd: "/projects/demo" }, entries: [{ type: "message", id: "u1", parentId: null, timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content: "Hello", timestamp: 1 } }] },
		...initial,
	} as unknown as SessionView;
	const listeners = new Set<() => void>();
	const send = vi.fn().mockResolvedValue(undefined);
	const session = {
		tabId: "source",
		projectPath: "/projects/demo",
		sessionFile,
		getSnapshot: () => view,
		subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); },
		send,
	} as unknown as SessionController;
	const push = (next: Partial<SessionView>) => {
		view = { ...view, ...next } as SessionView;
		for (const fn of [...listeners]) fn();
	};
	return { session, send, push };
}

let invoke: Mock;
let root: Root;
let element: HTMLDivElement;

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	invoke = vi.fn();
	Object.defineProperty(window, "vomp", { configurable: true, value: { invoke } });
	app.controllers.clear();
	app.state.tabs = [{ id: "source", title: "Auth refactor" }];
	app.state.newChat.mockReset().mockImplementation(async () => {
		app.state.tabs.push({ id: "destination", title: "New chat" });
		return "destination";
	});
	useComposerDrafts.setState({ drafts: {}, attachments: {}, previews: {}, modes: {}, sendBlocks: {}, pendingFocus: {}, editorRestores: {} });
	useLargeHandoffs.setState({ pending: {} });
	element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
});

afterEach(async () => {
	await act(async () => root.unmount());
	element.remove();
});

describe("continue in new chat with handoff", () => {
	it("rejects read-only, busy and empty chats", async () => {
		const ro = makeSession({ readOnly: true });
		expect(canHandoffToNewChat(ro.session)).toEqual({ ok: false, reasonKey: "readOnly" });
		await expect(startHandoffToNewChat(ro.session)).rejects.toThrow("read-only");

		const busy = makeSession({ working: true });
		expect(canHandoffToNewChat(busy.session)).toEqual({ ok: false, reasonKey: "busy" });
		await expect(startHandoffToNewChat(busy.session)).rejects.toThrow("Wait for omp");

		const empty = makeSession({ history: { header: { type: "session", id: "e", timestamp: "2026-12-01T10:00:00Z", cwd: "/projects/demo" }, title: null, all: [], entries: [] } }, null);
		expect(canHandoffToNewChat(empty.session)).toEqual({ ok: false, reasonKey: "empty" });
		await expect(startHandoffToNewChat(empty.session)).rejects.toThrow("Send a message first");
	});

	it("stages the handoff mention in a new chat composer for a saved chat without auto-sending", async () => {
		const deferred = Promise.withResolvers<{ file: string }>();
		invoke.mockImplementation((channel: string) => channel === "sessions:handoff" ? deferred.promise : Promise.resolve());
		const { session } = makeSession({ mode: "history", host: null });
		const destSend = vi.fn();
		const holdQueue = vi.fn();
		app.controllers.set("source", session);
		app.controllers.set("destination", { tabId: "destination", sendWithOwnership: destSend, holdQueue });

		await startHandoffToNewChat(session, "Focus on token refresh");
		expect(invoke).toHaveBeenCalledWith("sessions:handoff", expect.any(String), "/sessions/source.jsonl", "/projects/demo", "Focus on token refresh");
		expect(useComposerDrafts.getState().sendBlocks.destination).toBe(true);

		// User starts typing in the new chat while the handoff is being written.
		useComposerDrafts.getState().setDraft("destination", "Now finish the tests.");
		deferred.resolve({ file: "/sessions/source/handoff-2026-12-01.md" });
		await flush();

		expect(destSend).not.toHaveBeenCalled();
		expect(useComposerDrafts.getState().sendBlocks.destination).toBeFalsy();
		expect(useComposerDrafts.getState().drafts.destination).toBe('@"/sessions/source/handoff-2026-12-01.md"\n\nNow finish the tests.');
		expect(useLargeHandoffs.getState().pending.destination).toBeUndefined();
	});

	it("shows Retry and Dismiss when a saved draft handoff fails", async () => {
		invoke.mockRejectedValueOnce(new Error("RPC failed"));
		const { session } = makeSession({ mode: "history", host: null });
		const destController = { tabId: "destination", sendWithOwnership: vi.fn(), holdQueue: vi.fn() } as unknown as SessionController;
		app.controllers.set("source", session);
		app.controllers.set("destination", destController);

		await startHandoffToNewChat(session);
		await flush();

		await act(async () => root.render(createElement(LargeHandoffRow, { session: destController })));
		expect(element.textContent).toContain("RPC failed");
		const buttons = [...element.querySelectorAll("button")].map(button => button.textContent);
		expect(buttons).toEqual(["Try again", "Dismiss"]);

		await act(async () => {
			[...element.querySelectorAll("button")].find(button => button.textContent === "Dismiss")!.click();
		});
		expect(useLargeHandoffs.getState().pending.destination).toBeUndefined();
		expect(useComposerDrafts.getState().sendBlocks.destination).toBeFalsy();
	});

	it("runs /handoff on a live idle chat, exports the committed entry, and opens a fresh chat with its mention", async () => {
		invoke.mockResolvedValue({ file: "/sessions/source/handoff-live.md" });
		const userEntry = { type: "message", id: "u1", parentId: null, timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content: "Hello", timestamp: 1 } };
		const header = { type: "session", id: "source", timestamp: "2026-12-01T10:00:00Z", cwd: "/projects/demo" };
		const { session, send, push } = makeSession({
			mode: "live",
			host: { hostId: "h1", generation: 1, phase: "live", sessionFile: "/sessions/source.jsonl" } as SessionView["host"],
			guest: { phase: "live", header, entries: [userEntry] } as unknown as SessionView["guest"],
		});
		const pending = startHandoffToNewChat(session, "Carry over open bugs");
		await flush();
		expect(send).toHaveBeenCalledWith("/handoff Carry over open bugs");
		// Concurrent call on the same live chat is refused.
		await expect(startHandoffToNewChat(session)).rejects.toThrow("already in progress");

		// omp commits the new handoff compaction entry.
		push({
			guest: {
				phase: "live",
				header,
				entries: [
					userEntry,
					{ type: "compaction", id: "cmp-live-1", parentId: "u1", timestamp: "2026-12-01T10:05:00Z", method: "handoff", summary: "# Handoff" },
				],
			} as unknown as SessionView["guest"],
		});
		await pending;

		expect(invoke).toHaveBeenCalledWith("sessions:exportHandoff", "/sessions/source.jsonl", "/projects/demo", "cmp-live-1");
		expect(app.state.newChat).toHaveBeenCalledWith("/projects/demo");
		expect(useComposerDrafts.getState().drafts.destination).toBe('@"/sessions/source/handoff-live.md"\n\n');
	});

	it("rejects session switches and host replacements even when the new view carries a handoff entry", async () => {
		const userEntry = { type: "message", id: "u1", parentId: null, timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content: "Hello", timestamp: 1 } };
		const sourceHeader = { type: "session", id: "source", timestamp: "2026-12-01T10:00:00Z", cwd: "/projects/demo" };
		const foreignHandoff = { type: "compaction", id: "cmp-other", parentId: "u1", timestamp: "2026-12-01T10:05:00Z", method: "handoff", summary: "# Other chat" };

		// Case 1: guest switches to a different session header carrying a handoff.
		const switched = makeSession({
			mode: "live",
			host: { hostId: "h1", generation: 1, phase: "live", sessionFile: "/sessions/source.jsonl" } as SessionView["host"],
			guest: { phase: "live", header: sourceHeader, entries: [userEntry] } as unknown as SessionView["guest"],
		});
		const p1 = startHandoffToNewChat(switched.session);
		const r1 = expect(p1).rejects.toThrow("chat changed");
		await flush();
		switched.push({
			guest: {
				phase: "live",
				header: { type: "session", id: "other-session", timestamp: "2026-12-01T09:00:00Z", cwd: "/projects/demo" },
				entries: [userEntry, foreignHandoff],
			} as unknown as SessionView["guest"],
		});
		await r1;
		expect(invoke).not.toHaveBeenCalled();
		expect(app.state.newChat).not.toHaveBeenCalled();

		// Case 2: host replacement (new hostId / generation) carries a handoff entry in the same state update.
		const replaced = makeSession({
			mode: "live",
			host: { hostId: "h1", generation: 1, phase: "live", sessionFile: "/sessions/source.jsonl" } as SessionView["host"],
			guest: { phase: "live", header: sourceHeader, entries: [userEntry] } as unknown as SessionView["guest"],
		});
		const p2 = startHandoffToNewChat(replaced.session);
		const r2 = expect(p2).rejects.toThrow("chat changed");
		await flush();
		replaced.push({
			host: { hostId: "h2", generation: 1, phase: "live", sessionFile: "/sessions/source.jsonl" } as SessionView["host"],
			guest: { phase: "live", header: sourceHeader, entries: [userEntry, foreignHandoff] } as unknown as SessionView["guest"],
		});
		await r2;
		expect(invoke).not.toHaveBeenCalled();
		expect(app.state.newChat).not.toHaveBeenCalled();
	});

	it("aborts before opening a new chat if the source scope changes during export", async () => {
		const exportDeferred = Promise.withResolvers<{ file: string }>();
		invoke.mockImplementation(() => exportDeferred.promise);
		const userEntry = { type: "message", id: "u1", parentId: null, timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content: "Hello", timestamp: 1 } };
		const header = { type: "session", id: "source", timestamp: "2026-12-01T10:00:00Z", cwd: "/projects/demo" };
		const { session, push } = makeSession({
			mode: "live",
			host: { hostId: "h1", generation: 1, phase: "live", sessionFile: "/sessions/source.jsonl" } as SessionView["host"],
			guest: { phase: "live", header, entries: [userEntry] } as unknown as SessionView["guest"],
		});
		const pending = startHandoffToNewChat(session);
		const rejection = expect(pending).rejects.toThrow("chat changed");
		await flush();
		push({
			guest: {
				phase: "live",
				header,
				entries: [userEntry, { type: "compaction", id: "cmp-live-2", parentId: "u1", timestamp: "2026-12-01T10:05:00Z", method: "handoff", summary: "# Handoff" }],
			} as unknown as SessionView["guest"],
		});
		await flush();
		// Switch host generation while export is in flight.
		push({ host: { hostId: "h1", generation: 2, phase: "live", sessionFile: "/sessions/other.jsonl" } as SessionView["host"] });
		exportDeferred.resolve({ file: "/sessions/source/handoff-live.md" });
		await rejection;
		expect(app.state.newChat).not.toHaveBeenCalled();
	});

	it("settles cancellation, timeout and send failures while submission is still pending", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
		const nodeProcess = (globalThis as unknown as {
			process?: { on(event: string, listener: (reason: unknown) => void): void; off(event: string, listener: (reason: unknown) => void): void };
		}).process;
		nodeProcess?.on("unhandledRejection", onUnhandled);
		try {
			const userEntry = { type: "message", id: "u1", parentId: null, timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content: "Hello", timestamp: 1 } };
			const header = { type: "session", id: "source", timestamp: "2026-12-01T10:00:00Z", cwd: "/projects/demo" };

			// Delayed send + source tab closed mid-submission.
			const delayedClose = Promise.withResolvers<void>();
			const s1 = makeSession({
				mode: "live",
				host: { hostId: "h1", generation: 1, phase: "live", sessionFile: "/sessions/source.jsonl" } as SessionView["host"],
				guest: { phase: "live", header, entries: [userEntry] } as unknown as SessionView["guest"],
			});
			s1.send.mockReturnValue(delayedClose.promise);
			const p1 = startHandoffToNewChat(s1.session);
			const r1 = expect(p1).rejects.toThrow("source chat closed");
			app.state.tabs = [];
			for (const listener of [...app.listeners]) listener(app.state);
			await r1;
			delayedClose.reject(new Error("late send failure"));
			await flush();

			// Restore tab; stuck send + short timeout settles cleanly and clears active guard.
			app.state.tabs = [{ id: "source", title: "Auth refactor" }];
			const stuckSend = Promise.withResolvers<void>();
			const s2 = makeSession({
				mode: "live",
				host: { hostId: "h1", generation: 1, phase: "live", sessionFile: "/sessions/source.jsonl" } as SessionView["host"],
				guest: { phase: "live", header, entries: [userEntry] } as unknown as SessionView["guest"],
			});
			s2.send.mockReturnValue(stuckSend.promise);
			await expect(startHandoffToNewChat(s2.session, "", 15)).rejects.toThrow("within ten minutes");
			expect(canHandoffToNewChat(s2.session)).toEqual({ ok: true });
			stuckSend.resolve();
			await flush();

			// Delayed rejected send rejects the handoff and clears active guard.
			const rejectedSend = Promise.withResolvers<void>();
			const s3 = makeSession({
				mode: "live",
				host: { hostId: "h1", generation: 1, phase: "live", sessionFile: "/sessions/source.jsonl" } as SessionView["host"],
				guest: { phase: "live", header, entries: [userEntry] } as unknown as SessionView["guest"],
			});
			s3.send.mockReturnValue(rejectedSend.promise);
			const p3 = startHandoffToNewChat(s3.session);
			const r3 = expect(p3).rejects.toThrow("editor busy");
			rejectedSend.reject(new Error("editor busy"));
			await r3;
			expect(canHandoffToNewChat(s3.session)).toEqual({ ok: true });

			expect(unhandled).toEqual([]);
		} finally {
			nodeProcess?.off("unhandledRejection", onUnhandled);
		}
	});

	it("updates TextActionSheet handoff eligibility live when a busy chat becomes idle without input", async () => {
		const { session, push } = makeSession({ mode: "history", working: true, host: null });
		app.controllers.set("source", session);
		const close = vi.fn();

		await act(async () => root.render(createElement(TextActionSheet, { props: { tabId: "source", kind: "handoff-new" }, close })));
		const findStartButton = () => [...document.body.querySelectorAll("button")].find(button => button.textContent === "Start handoff") as HTMLButtonElement | undefined;
		expect(findStartButton()?.disabled).toBe(true);
		expect(document.body.textContent).toContain("Wait for omp to finish");

		await act(async () => { push({ working: false }); });
		expect(findStartButton()?.disabled).toBe(false);
		expect(document.body.textContent).not.toContain("Wait for omp to finish");
	});

	it("fails cleanly when the live host exits before committing a handoff", async () => {
		const userEntry = { type: "message", id: "u1", parentId: null, timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content: "Hello", timestamp: 1 } };
		const header = { type: "session", id: "source", timestamp: "2026-12-01T10:00:00Z", cwd: "/projects/demo" };
		const { session, push } = makeSession({
			mode: "live",
			host: { hostId: "h1", generation: 1, phase: "live", sessionFile: "/sessions/source.jsonl" } as SessionView["host"],
			guest: { phase: "live", header, entries: [userEntry] } as unknown as SessionView["guest"],
		});
		const pending = startHandoffToNewChat(session);
		const rejection = expect(pending).rejects.toThrow("omp stopped");
		await flush();
		push({ mode: "exited", host: { hostId: "h1", generation: 1, phase: "exited", sessionFile: "/sessions/source.jsonl" } as SessionView["host"] });
		await rejection;
		expect(app.state.newChat).not.toHaveBeenCalled();
	});

	it("blocks starting, restarting, or unsynced live hosts and settles promptly when an aborted /handoff finishes without committing", async () => {
		const userEntry = { type: "message", id: "u1", parentId: null, timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content: "Hello", timestamp: 1 } };
		const header = { type: "session", id: "source", timestamp: "2026-12-01T10:00:00Z", cwd: "/projects/demo" };

		const starting = makeSession({ mode: "starting", host: { hostId: "h1", generation: 1, phase: "starting", sessionFile: "/sessions/source.jsonl" } as SessionView["host"] });
		expect(canHandoffToNewChat(starting.session)).toEqual({ ok: false, reasonKey: "busy" });

		const restarting = makeSession({ mode: "live", host: { hostId: "h1", generation: 1, phase: "restarting", sessionFile: "/sessions/source.jsonl" } as SessionView["host"] });
		expect(canHandoffToNewChat(restarting.session)).toEqual({ ok: false, reasonKey: "busy" });

		const syncing = makeSession({
			mode: "live",
			host: { hostId: "h1", generation: 1, phase: "live", sessionFile: "/sessions/source.jsonl" } as SessionView["host"],
			guest: { phase: "connecting", header: null, entries: [] } as unknown as SessionView["guest"],
		});
		expect(canHandoffToNewChat(syncing.session)).toEqual({ ok: false, reasonKey: "busy" });

		// Live host starts working then returns to idle without committing a handoff entry (e.g. aborted or provider error).
		const { session, push } = makeSession({
			mode: "live",
			host: { hostId: "h1", generation: 1, phase: "live", sessionFile: "/sessions/source.jsonl" } as SessionView["host"],
			guest: { phase: "live", header, entries: [userEntry] } as unknown as SessionView["guest"],
		});
		const pending = startHandoffToNewChat(session, "", 60_000, 30);
		const rejection = expect(pending).rejects.toThrow("without writing a handoff");
		await flush();
		push({ working: true });
		push({ working: false });
		await rejection;
		// Active lock cleared promptly so retry is allowed immediately.
		expect(canHandoffToNewChat(session)).toEqual({ ok: true });
	});

	it("waits for a synced live snapshot across reconnects during settling before succeeding, failing idle, or hitting the overall timeout", async () => {
		const userEntry = { type: "message", id: "u1", parentId: null, timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content: "Hello", timestamp: 1 } };
		const header = { type: "session", id: "source", timestamp: "2026-12-01T10:00:00Z", cwd: "/projects/demo" };
		const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

		// Case 1: reconnect during settling followed by a committed handoff entry succeeds cleanly.
		invoke.mockResolvedValueOnce({ file: "/sessions/source/handoff-resync.md" });
		const committed = makeSession({
			mode: "live",
			host: { hostId: "h1", generation: 1, phase: "live", sessionFile: "/sessions/source.jsonl" } as SessionView["host"],
			guest: { phase: "live", header, entries: [userEntry] } as unknown as SessionView["guest"],
		});
		const p1 = startHandoffToNewChat(committed.session, "", 60_000, 25);
		await flush();
		committed.push({ working: true });
		committed.push({ working: false });
		committed.push({ guest: { phase: "connecting", header: null, entries: [] } as unknown as SessionView["guest"] });
		// Stay disconnected well past settleMs; must not prematurely reject while unsynced.
		await sleep(60);
		expect(canHandoffToNewChat(committed.session)).toEqual({ ok: false, reasonKey: "alreadyRunning" });
		committed.push({
			guest: {
				phase: "live",
				header,
				entries: [
					userEntry,
					{ type: "compaction", id: "cmp-resync", parentId: "u1", timestamp: "2026-12-01T10:06:00Z", method: "handoff", summary: "# Resynced handoff" },
				],
			} as unknown as SessionView["guest"],
		});
		await p1;
		expect(invoke).toHaveBeenCalledWith("sessions:exportHandoff", "/sessions/source.jsonl", "/projects/demo", "cmp-resync");
		expect(useComposerDrafts.getState().drafts.destination).toBe('@"/sessions/source/handoff-resync.md"\n\n');

		// Case 2: reconnect during settling followed by synced idle without a commit rejects once confirmed synced.
		const idleAfterResync = makeSession({
			mode: "live",
			host: { hostId: "h1", generation: 1, phase: "live", sessionFile: "/sessions/source.jsonl" } as SessionView["host"],
			guest: { phase: "live", header, entries: [userEntry] } as unknown as SessionView["guest"],
		});
		const p2 = startHandoffToNewChat(idleAfterResync.session, "", 60_000, 25);
		const r2 = expect(p2).rejects.toThrow("without writing a handoff");
		await flush();
		idleAfterResync.push({ working: true });
		idleAfterResync.push({ working: false });
		idleAfterResync.push({ guest: { phase: "connecting", header: null, entries: [] } as unknown as SessionView["guest"] });
		await sleep(60);
		expect(canHandoffToNewChat(idleAfterResync.session)).toEqual({ ok: false, reasonKey: "alreadyRunning" });
		idleAfterResync.push({ guest: { phase: "live", header, entries: [userEntry] } as unknown as SessionView["guest"] });
		await r2;
		expect(canHandoffToNewChat(idleAfterResync.session)).toEqual({ ok: true });

		// Case 3: staying disconnected past the overall timeout still times out cleanly.
		const neverResyncs = makeSession({
			mode: "live",
			host: { hostId: "h1", generation: 1, phase: "live", sessionFile: "/sessions/source.jsonl" } as SessionView["host"],
			guest: { phase: "live", header, entries: [userEntry] } as unknown as SessionView["guest"],
		});
		const p3 = startHandoffToNewChat(neverResyncs.session, "", 55, 15);
		const r3 = expect(p3).rejects.toThrow("within ten minutes");
		await flush();
		neverResyncs.push({ working: true });
		neverResyncs.push({ working: false });
		neverResyncs.push({ guest: { phase: "connecting", header: null, entries: [] } as unknown as SessionView["guest"] });
		await r3;
		expect(isLiveHandoffRunning(neverResyncs.session.tabId)).toBe(false);
		expect(canHandoffToNewChat(neverResyncs.session)).toEqual({ ok: false, reasonKey: "busy" });
	});
});
