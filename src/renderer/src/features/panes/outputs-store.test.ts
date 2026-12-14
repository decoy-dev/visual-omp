// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionEntry } from "@oh-my-pi/pi-wire";
import type { PaneMadeFile } from "@shared/contracts/panes";
import type { SessionController, SessionView } from "../../state/session";
import { sameChatOutputsInput, selectChatOutputs, useChatOutputs, type Derived } from "./outputs-store";

vi.mock("../projects/folders/homeDir", () => ({ useHomeDir: () => "/home/me" }));
const requests: { queries: unknown; resolve: (value: PaneMadeFile[][]) => void }[] = [];
const snapshots = new Map<string, Derived | null>();
let root: Root; let element: HTMLDivElement; let sequence = 0;
function chat(id: string, cwd: string, generation = 1, start = 1000) {
	const entries: SessionEntry[] = [
		{ id: "call", parentId: null, timestamp: "2026-11-09T20:00:00Z", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "same-id", name: "bash", arguments: { command: `touch ${cwd}/output.mp4` } }], model: "fixture", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } }, stopReason: "toolUse", timestamp: start } },
		{ id: "result", parentId: null, timestamp: "2026-11-09T20:00:01Z", type: "message", message: { role: "toolResult", toolCallId: "same-id", toolName: "bash", content: [{ type: "text", text: "Done." }], isError: false, timestamp: start + 500 } },
	];
	return { session: { tabId: id, projectPath: cwd, sessionFile: `${cwd}/chat.jsonl` } as SessionController,
		view: { guest: null, carryover: null, host: { hostId: `host-${id}`, generation, sessionId: `room-${id}` }, history: { header: { id: `room-${id}`, cwd }, entries } } as unknown as SessionView };
}
function Probe({ session, view }: { session: SessionController; view: SessionView }) {
	snapshots.set(session.tabId, useChatOutputs(session, view));
	return null;
}
const file = (path: string): PaneMadeFile => ({ path, mtime: 1200, size: 10 });
async function flush() { await act(async () => { for (let n = 0; n < 8; n++) await Promise.resolve(); }); }
beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); requests.length = 0; snapshots.clear(); sequence++;
	Object.assign(window, { vomp: { platform: "darwin", on: () => () => {}, invoke: (channel: string, queries: unknown) => {
		if (channel !== "panes:scanMade") return Promise.resolve(undefined);
		const { promise, resolve } = Promise.withResolvers<PaneMadeFile[][]>(); requests.push({ queries, resolve }); return promise;
	} } });
	element = document.createElement("div"); document.body.append(element); root = createRoot(element);
});
afterEach(async () => {
	await act(async () => root.unmount());
	for (let n = 0; n < 4; n++) { for (const request of requests) request.resolve([]); await flush(); }
	element.remove();
});
it("keeps identical tool-call IDs in different chats attached to their own scan results", async () => {
	const a = chat(`a-${sequence}`, "/chat-a"); const b = chat(`b-${sequence}`, "/chat-b");
	await act(async () => root.render(createElement(Fragment, null, createElement(Probe, a), createElement(Probe, b))));
	await flush(); expect(requests).toHaveLength(1);
	requests[0]!.resolve([[file("/chat-a/output.mp4")]]); await flush();
	expect(requests).toHaveLength(2);
	expect(snapshots.get(a.session.tabId)?.made["same-id"]?.[0]?.path).toBe("/chat-a/output.mp4");
	expect(snapshots.get(b.session.tabId)?.made["same-id"]).toBeUndefined();
	requests[1]!.resolve([[file("/chat-b/output.mp4")]]); await flush();
	expect(snapshots.get(a.session.tabId)?.made["same-id"]?.[0]?.path).toBe("/chat-a/output.mp4");
	expect(snapshots.get(b.session.tabId)?.made["same-id"]?.[0]?.path).toBe("/chat-b/output.mp4");
});
it.each(["generation", "candidate"])("ignores a late scan after its %s identity changes", async changed => {
	const id = `rotate-${sequence}-${changed}`; const before = chat(id, "/old");
	await act(async () => root.render(createElement(Probe, before))); await flush();
	const after = changed === "generation" ? chat(id, "/old", 2) : chat(id, "/new", 1, 2000);
	await act(async () => root.render(createElement(Probe, after)));
	requests[0]!.resolve([[file("/old/previous.mp4")]]); await flush();
	expect(snapshots.get(id)?.made["same-id"]).toBeUndefined();
	expect(requests).toHaveLength(2);
	requests[1]!.resolve([[file("/new/current.mp4")]]); await flush();
	expect(snapshots.get(id)?.made["same-id"]?.[0]?.path).toBe("/new/current.mp4");
});

function liveView(entries: readonly SessionEntry[], displayLeaf: string | null = null): SessionView {
	return {
		mode: "live",
		displayLeaf,
		guest: { phase: "live", entries },
		carryover: null,
		host: { hostId: "host-branch", generation: 1, sessionId: "room-branch" },
		history: null,
	} as unknown as SessionView;
}

function makeBranchFixture(): { u1: SessionEntry; writeCall: SessionEntry; writeResult: SessionEntry } {
	const u1: SessionEntry = {
		id: "u1",
		parentId: null,
		timestamp: "2026-12-01T10:00:00Z",
		type: "message",
		message: { role: "user", content: "Create demo", timestamp: 1000 },
	};
	const writeCall: SessionEntry = {
		id: "a1",
		parentId: "u1",
		timestamp: "2026-12-01T10:00:01Z",
		type: "message",
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: "write-1", name: "write", arguments: { path: "/repo/demo.html", content: "<p>hi</p>" } }],
			model: "fixture",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
			stopReason: "toolUse",
			timestamp: 1001,
		},
	};
	const writeResult: SessionEntry = {
		id: "tr1",
		parentId: "a1",
		timestamp: "2026-12-01T10:00:02Z",
		type: "message",
		message: {
			role: "toolResult",
			toolCallId: "write-1",
			toolName: "write",
			content: [{ type: "text", text: "Wrote /repo/demo.html" }],
			isError: false,
			timestamp: 1002,
		},
	};
	return { u1, writeCall, writeResult };
}

it("invalidates sameChatOutputsInput and clears abandoned outputs when branching to a plain-text entry with displayLeaf === null", async () => {
	const { u1, writeCall, writeResult } = makeBranchFixture();
	const beforeEntries: SessionEntry[] = [u1, writeCall, writeResult];
	const branchedPlainText: SessionEntry = {
		id: "u2-branch",
		parentId: "u1",
		timestamp: "2026-12-01T10:00:03Z",
		type: "message",
		message: { role: "user", content: "Different branch, plain text", timestamp: 1003 },
	};
	const afterEntries: SessionEntry[] = [...beforeEntries, branchedPlainText];

	const beforeInput = selectChatOutputs(liveView(beforeEntries, null));
	const afterInput = selectChatOutputs(liveView(afterEntries, null));
	expect(sameChatOutputsInput(beforeInput, afterInput)).toBe(false);

	const session = { tabId: `branch-${sequence}`, projectPath: "/repo", sessionFile: "/repo/chat.jsonl" } as SessionController;
	await act(async () => root.render(createElement(Probe, { session, view: liveView(beforeEntries, null) })));
	await flush();
	expect(snapshots.get(session.tabId)?.outputs.map(output => output.path)).toEqual(["/repo/demo.html"]);

	await act(async () => root.render(createElement(Probe, { session, view: liveView(afterEntries, null) })));
	await flush();
	expect(snapshots.get(session.tabId)?.outputs).toEqual([]);
});

it("invalidates sameChatOutputsInput when an off-branch entry carries activeLeafId with displayLeaf === null", () => {
	const { u1, writeCall, writeResult } = makeBranchFixture();
	const beforeEntries: SessionEntry[] = [u1, writeCall, writeResult];
	const offBranch = {
		id: "meta-1",
		parentId: "tr1",
		activeLeafId: "u1",
		timestamp: "2026-12-01T10:00:03Z",
		type: "custom",
		customType: "bookmark",
	} as unknown as SessionEntry;
	const afterEntries: SessionEntry[] = [...beforeEntries, offBranch];

	expect(sameChatOutputsInput(selectChatOutputs(liveView(beforeEntries, null)), selectChatOutputs(liveView(afterEntries, null)))).toBe(false);
});

it("keeps sameChatOutputsInput equal across same-branch plain-text appends", () => {
	const { u1, writeCall, writeResult } = makeBranchFixture();
	const beforeEntries: SessionEntry[] = [u1, writeCall, writeResult];
	const sameBranchPlainText: SessionEntry = {
		id: "u2-same",
		parentId: "tr1",
		timestamp: "2026-12-01T10:00:03Z",
		type: "message",
		message: { role: "user", content: "Follow-up question", timestamp: 1003 },
	};
	const afterEntries: SessionEntry[] = [...beforeEntries, sameBranchPlainText];

	expect(sameChatOutputsInput(selectChatOutputs(liveView(beforeEntries, null)), selectChatOutputs(liveView(afterEntries, null)))).toBe(true);
});

it("does not re-render unrelated chats when another chat finishes scanning", async () => {
	const renders = { a: 0, b: 0 };
	function CountingProbe({ idKey, session, view }: { idKey: "a" | "b"; session: SessionController; view: SessionView }) {
		renders[idKey]++;
		snapshots.set(session.tabId, useChatOutputs(session, view));
		return null;
	}
	const a = chat(`iso-a-${sequence}`, "/iso-a");
	const b = chat(`iso-b-${sequence}`, "/iso-b");
	await act(async () =>
		root.render(
			createElement(
				Fragment,
				null,
				createElement(CountingProbe, { idKey: "a", ...a }),
				createElement(CountingProbe, { idKey: "b", ...b }),
			),
		),
	);
	await flush();
	expect(requests).toHaveLength(1);
	const rendersBeforeB = renders.b;
	requests[0]!.resolve([[file("/iso-a/out.mp4")]]);
	await flush();
	expect(snapshots.get(a.session.tabId)?.made["same-id"]?.[0]?.path).toBe("/iso-a/out.mp4");
	expect(renders.b).toBe(rendersBeforeB);
});
