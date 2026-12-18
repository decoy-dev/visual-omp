import type { AssistantMessage, SessionEntry } from "@oh-my-pi/pi-wire";
import { describe, expect, it } from "vitest";
import { liveLayoutEntries, STREAM_ENTRY, TAIL_ENTRY, transcriptLayout, turnFiles, unsavedToolsMessage } from "./turns";

let seq = 0;
const base = () => ({ id: `e${++seq}`, parentId: null, timestamp: "2026-01-01T00:00:00Z" });
const context = { cwd: "/repo", home: "/home/me" };

function user(text: string): SessionEntry {
	return { ...base(), type: "message", message: { role: "user", content: text, timestamp: 0 } };
}

function assistant(content: AssistantMessage["content"], timestamp = 0, id?: string): SessionEntry {
	return {
		...base(),
		...(id ? { id } : {}),
		type: "message",
		message: {
			role: "assistant",
			content,
			model: "m",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
			stopReason: "toolUse",
			timestamp,
		},
	};
}

const tool = (id: string, name: string, args: Record<string, unknown> = {}) => ({ type: "toolCall" as const, id, name, arguments: args });
const text = (value: string) => ({ type: "text" as const, text: value });
const thinking = (value: string) => ({ type: "thinking" as const, thinking: value });

function result(toolCallId: string, toolName: string, details?: unknown, isError = false, timestamp = 0): SessionEntry {
	return { ...base(), type: "message", message: { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text: "" }], details, isError, timestamp } };
}

describe("turnFiles", () => {
	it("keeps known files with their own reply turn when later turns use the same bare name", () => {
		const first = [user("first"), assistant([tool("write-first", "write", { path: "One Folder/Shared video.mp4" })], 10), result("write-first", "write", undefined, false, 11), assistant([text("Done")], 12)];
		const second = [user("second"), assistant([tool("write-second", "write", { path: "Other Folder/Shared video.mp4" })], 20), result("write-second", "write", undefined, false, 21), assistant([text("Done")], 22)];
		const before = turnFiles(first, context);
		const after = turnFiles([...first, ...second], context);
		expect(before.get(12)).toBe("/repo/One Folder/Shared video.mp4");
		expect(after.get(12)).toBe(before.get(12));
		expect(after.get(22)).toBe("/repo/Other Folder/Shared video.mp4");
	});

	it("includes only this turn's command-made files and gives a saved stream the same candidates", () => {
		const entries = [user("render"), assistant([tool("render-video", "bash", { command: "render" })], 10), result("render-video", "bash", undefined, false, 11)];
		const made = { "render-video": [{ path: "/media/Spaced video.mp4", size: 4, mtime: 11 }], unrelated: [{ path: "/other/Spaced video.mp4", size: 4, mtime: 11 }] };
		expect(turnFiles(entries, context, made, { timestamp: 12 }).get(12)).toBe("/media/Spaced video.mp4");
		expect(turnFiles([...entries, user("new turn")], context, made, { timestamp: 20 }).get(20)).toBe("");
	});
});

const board = (status: string) => ({ phases: [{ name: "P", tasks: [{ content: "a", status }] }] });

describe("transcriptLayout", () => {
	it("advances a long collapsed group's interval without changing its start or key", () => {
		const start = 1_000_000;
		const entries = [user("go"), assistant([tool("first", "read")], start, "first"), result("first", "read", undefined, false, start + 1000), assistant([tool("later", "read")], start + 30 * 60_000, "later")];
		const options = { live: true, group: true, context };
		const before = transcriptLayout(entries, options).entries.get("first")!;
		expect(before.groups.get(0)).toMatchObject({ key: "first", startedAt: start, latestAt: start + 30 * 60_000, running: true });
		const finished = [...entries, result("later", "read", undefined, false, start + 31 * 60_000)];
		const after = transcriptLayout(finished, options).entries.get("first")!;
		expect(after.groups.get(0)).toMatchObject({ key: "first", startedAt: start, latestAt: start + 31 * 60_000, running: false });
		expect(after.sig).not.toBe(before.sig);
		expect(transcriptLayout(finished, { ...options, live: false }).entries.get("first")!.groups.get(0)?.latestAt).toBe(start + 31 * 60_000);
	});

	it("uses known activity without inventing a current time when a group has missing timestamps", () => {
		const entries = [assistant([tool("unknown", "read")], 0, "unknown"), result("unknown", "read", undefined, false, 7000)];
		expect(transcriptLayout(entries, { live: false, group: true, context }).entries.get("unknown")?.groups.get(0)).toMatchObject({ startedAt: null, latestAt: 7000, elapsedMs: null });
		const invalid = [assistant([tool("invalid", "read")], Number.NaN, "invalid"), result("invalid", "read", undefined, false, Number.POSITIVE_INFINITY)];
		expect(transcriptLayout(invalid, { live: false, group: true, context }).entries.get("invalid")?.groups.get(0)?.latestAt).toBeNull();
	});

	it("keeps narration visible between separate tool groups", () => {
		const entries = [
			user("go"),
			assistant([tool("before", "read")], 1000, "before"),
			assistant([{ ...thinking("The first check passed."), narration: true }, tool("after", "read")], 2000, "after"),
		];
		const layout = transcriptLayout(entries, { live: true, group: true, context });
		expect(layout.entries.get("before")?.groups.get(0)?.calls).toBe(1);
		expect(layout.entries.get("after")?.groups.get(1)?.calls).toBe(1);
		expect(layout.entries.get("after")?.hidden.has(0)).toBe(false);
		expect([...layout.entries.values()].flatMap(entry => [...entry.groups.values()].flatMap(group => group.items)).some(item => item.block.type === "thinking")).toBe(false);
	});

	it("keeps tools on either side of a model switch in separate groups", () => {
		const entries = [
			user("go"),
			assistant([tool("before", "read")], 1000, "before"),
			{ ...base(), type: "model_change" as const, model: "other/model", resolvedModelIsFallback: true },
			assistant([], 1500, "failed"),
			assistant([tool("after", "read")], 2000, "after"),
		];
		const layout = transcriptLayout(entries, { live: true, group: true, context });
		expect(layout.entries.get("before")?.groups.get(0)?.calls).toBe(1);
		expect(layout.entries.get("after")?.groups.get(0)?.calls).toBe(1);
		expect(layout.entries.get("after")?.hidden.size).toBe(0);
	});

	it("never folds provider fallback content into a tool group", () => {
		const entries = [
			user("go"),
			assistant([tool("before", "read"), { type: "fallback", from: { model: "first" }, to: { model: "second" } }, tool("after", "read")], 1000, "reply"),
		];
		const layout = transcriptLayout(entries, { live: true, group: true, context }).entries.get("reply");
		expect(layout?.groups.size).toBe(2);
		expect(layout?.hidden.has(1)).toBe(false);
	});

	it("folds a finished turn's run of tool steps, thoughts between them included, into one group", () => {
		const entries = [
			user("go"),
			assistant([text("Looking"), tool("r1", "read", { path: "a.ts" })], 1000, "a1"),
			result("r1", "read", undefined, false, 2000),
			assistant([thinking("hm"), tool("r2", "grep")], 2500, "a2"),
			result("r2", "grep", undefined, true, 3000),
			assistant([tool("e1", "edit", { path: "a.ts" })], 3500, "a3"),
			result("e1", "edit", { diff: "+x\n-y\n+z" }, false, 4000),
			assistant([text("Done")], 4500, "a4"),
		];
		const layout = transcriptLayout(entries, { live: false, group: true, context });
		const plan = layout.entries.get("a1")?.groups.get(1);
		expect(plan).toMatchObject({ key: "r1", calls: 3, failed: 1, elapsedMs: 3000 });
		expect(plan?.items.map(item => `${item.entryId}:${item.index}`)).toEqual(["a1:1", "a2:0", "a2:1", "a3:0"]);
		expect([...(layout.entries.get("a2")?.hidden ?? [])]).toEqual([0, 1]);
		expect([...(layout.entries.get("a3")?.hidden ?? [])]).toEqual([0]);
		expect(layout.entries.has("a4")).toBe(false);
	});

	it("groups a lone call too, in a finished turn, and leaves other views alone", () => {
		const entries = [user("go"), assistant([tool("r1", "read"), tool("r2", "read")], 0, "a1"), result("r1", "read"), result("r2", "read")];
		expect(transcriptLayout(entries, { live: false, group: false, context }).entries.size).toBe(0);
		// Text ends a run, so each call is a group of one, and nothing changes shape when the turn ends.
		const single = [user("go"), assistant([tool("r1", "read"), text("ok"), tool("r2", "read")], 0, "a1"), result("r1", "read"), result("r2", "read")];
		const groups = transcriptLayout(single, { live: false, group: true, context }).entries.get("a1")?.groups;
		expect([...(groups?.values() ?? [])].map(plan => [plan.key, plan.calls, plan.running])).toEqual([
			["r1", 1, false],
			["r2", 1, false],
		]);
		expect(transcriptLayout(single, { live: true, group: true, context }).entries.get("a1")?.groups.size).toBe(2);
	});

	it("groups a live turn's calls from the first one, running calls included, and reports them running", () => {
		// Only the first call has started: it is already a group of one.
		const first = [user("go"), assistant([tool("r1", "read")], 5000, "a1")];
		expect(transcriptLayout(first, { live: true, group: true, context }).entries.get("a1")?.groups.get(0)).toMatchObject({
			key: "r1",
			calls: 1,
			running: true,
			startedAt: 5000,
			elapsedMs: null,
		});

		const entries = [
			user("go"),
			assistant([tool("r1", "read"), thinking("hm"), tool("r2", "grep")], 0, "a1"),
			result("r1", "read"),
			result("r2", "grep"),
			assistant([thinking("next"), tool("b1", "bash"), tool("r3", "read")], 0, "a2"),
			result("r3", "read"),
		];
		// b1 has no result yet: it and everything around it join the group led by r1, which runs.
		const layout = transcriptLayout(entries, { live: true, group: true, context });
		expect(layout.entries.get("a1")?.groups.get(0)).toMatchObject({ key: "r1", calls: 4, running: true });
		expect([...(layout.entries.get("a2")?.hidden ?? [])]).toEqual([0, 1, 2]);

		// Once b1 finishes, the same group stops running and nothing else changes.
		const later = transcriptLayout([...entries, result("b1", "bash")], { live: true, group: true, context });
		expect(later.entries.get("a1")?.groups.get(0)).toMatchObject({ key: "r1", calls: 4, running: false });
		expect([...(later.entries.get("a2")?.hidden ?? [])]).toEqual([0, 1, 2]);

		// A thought after the last call stays outside until a call follows it.
		const trailing = transcriptLayout([...entries, result("b1", "bash"), assistant([thinking("then")], 0, "a3")], { live: true, group: true, context });
		expect(trailing.entries.has("a3")).toBe(false);
	});

	it("never reports a finished turn's call without a result as running", () => {
		const entries = [user("go"), assistant([tool("r1", "read"), tool("b1", "bash")], 0, "a1"), result("r1", "read"), user("next")];
		expect(transcriptLayout(entries, { live: true, group: true, context }).entries.get("a1")?.groups.get(0)).toMatchObject({ calls: 2, running: false });
		expect(transcriptLayout(entries.slice(0, 3), { live: false, group: true, context }).entries.get("a1")?.groups.get(0)?.running).toBe(false);
	});

	it("keeps a step the reader is using as its own row when its run finishes around it, folding the steps either side", () => {
		// The reader is using b1 as a row (it was left out of the run); then the steps around it finished.
		const entries = [
			user("go"),
			assistant([tool("r1", "read"), tool("r2", "read"), tool("b1", "bash"), tool("r3", "read"), tool("r4", "read")], 0, "a1"),
			result("r1", "read"),
			result("r2", "read"),
			result("b1", "bash"),
			result("r3", "read"),
			result("r4", "read"),
		];
		const held = transcriptLayout(entries, { live: true, group: true, context, hold: new Set(["b1"]) }).entries.get("a1");
		expect([...(held?.groups.keys() ?? [])]).toEqual([0, 3]);
		expect(held?.hidden.has(2)).toBe(false);
		// The same holds as the turn finishes; once the reader lets go, the run folds into the first group again.
		expect(transcriptLayout(entries, { live: false, group: true, context, hold: new Set(["b1"]) }).entries.get("a1")?.hidden.has(2)).toBe(false);
		const released = transcriptLayout(entries, { live: true, group: true, context }).entries.get("a1");
		expect(released?.groups.get(0)).toMatchObject({ key: "r1", calls: 5 });
	});

	it("keeps a group the reader is using as its own group when the row before it lets go", () => {
		const entries = [
			user("go"),
			assistant([tool("r1", "read"), tool("r2", "read"), tool("b1", "bash"), tool("r3", "read"), tool("r4", "read")], 0, "a1"),
			result("r1", "read"),
			result("r2", "read"),
			result("b1", "bash"),
			result("r3", "read"),
			result("r4", "read"),
		];
		// b1 held split the run into groups r1 and r3; the reader moved on into the r3 group, releasing b1.
		const kept = transcriptLayout(entries, { live: true, group: true, context, holdGroups: new Set(["r3"]) }).entries.get("a1");
		expect([...(kept?.groups.values() ?? [])].map(plan => [plan.key, plan.calls])).toEqual([
			["r1", 3],
			["r3", 2],
		]);
		// Once the reader leaves that group too, the whole run folds into one.
		const merged = transcriptLayout(entries, { live: true, group: true, context }).entries.get("a1");
		expect([...(merged?.groups.values() ?? [])].map(plan => [plan.key, plan.calls])).toEqual([["r1", 5]]);
	});

	it("splits runs at text, helper runs and the turn's latest board", () => {
		const entries = [
			user("go"),
			assistant([tool("r1", "read"), tool("t1", "todo"), tool("r2", "read"), tool("k1", "task"), tool("r3", "read"), tool("r4", "read"), tool("t2", "todo")], 0, "a1"),
			result("r1", "read"),
			result("t1", "todo", board("in_progress")),
			result("r2", "read"),
			result("k1", "task"),
			result("r3", "read"),
			result("r4", "read"),
			result("t2", "todo", board("completed")),
		];
		const layout = transcriptLayout(entries, { live: false, group: true, context });
		// The earlier board update folds in as a change; the task call and the latest board break the runs.
		expect([...(layout.entries.get("a1")?.groups.keys() ?? [])]).toEqual([0, 4]);
		expect(layout.entries.get("a1")?.groups.get(0)?.calls).toBe(3);
		expect(layout.todos.get("t1")?.role).toBe("change");
		expect(layout.todos.get("t2")?.role).toBe("board");
		expect(layout.todos.get("t2")?.update.previous?.[0]?.tasks[0]?.status).toBe("in_progress");
	});

	it("splits a live turn's runs at text, questions and helper runs while their calls still run", () => {
		const entries = [user("go"), assistant([tool("r1", "read"), tool("q1", "ask"), tool("r2", "read"), text("Now the helpers."), tool("r3", "read"), tool("k1", "task"), tool("r4", "read")], 0, "a1")];
		const layout = transcriptLayout(entries, { live: true, group: true, context }).entries.get("a1");
		expect([...(layout?.groups.entries() ?? [])].map(([index, plan]) => [index, plan.calls, plan.running])).toEqual([
			[0, 1, true],
			[2, 1, true],
			[4, 1, true],
			[6, 1, true],
		]);
		expect(layout?.hidden.size).toBe(0);
	});

	it("never starts a group above the first drawn entry", () => {
		const entries = [
			user("go"),
			assistant([tool("r1", "read")], 0, "a1"),
			result("r1", "read"),
			assistant([tool("r2", "read")], 0, "a2"),
			result("r2", "read"),
			assistant([tool("r3", "read")], 0, "a3"),
			result("r3", "read"),
		];
		// The window starts at a2: a1's step is not drawn, so the group starts at a2 and nothing in view hides under a1.
		const layout = transcriptLayout(entries, { live: false, group: true, context, from: 3 });
		expect(layout.entries.get("a1")).toBeUndefined();
		expect(layout.entries.get("a2")?.groups.get(0)?.calls).toBe(2);
		expect([...(layout.entries.get("a3")?.hidden ?? [])]).toEqual([0]);
	});

	it("marks one board per turn as the latest, live turns included", () => {
		const entries = [
			user("one"),
			assistant([tool("t1", "todo")]),
			result("t1", "todo", board("pending")),
			user("two"),
			assistant([tool("t2", "todo"), tool("t3", "todo"), tool("t4", "todo")]),
			result("t2", "todo", board("in_progress")),
			result("t3", "todo", board("completed")),
			result("t4", "todo", undefined, true),
		];
		const { todos } = transcriptLayout(entries, { live: true, group: true, context });
		expect(todos.get("t1")?.role).toBe("board");
		expect(todos.get("t2")?.role).toBe("change");
		expect(todos.get("t3")?.role).toBe("board");
		expect(todos.has("t4")).toBe(false);
	});

	it("gives elapsed time only when every timestamp is known and in order", () => {
		const entries = [user("go"), assistant([tool("r1", "read"), tool("r2", "read")], 5000, "a1"), result("r1", "read", undefined, false, 6000), result("r2", "read")];
		expect(transcriptLayout(entries, { live: false, group: true, context }).entries.get("a1")?.groups.get(0)?.elapsedMs).toBeNull();
	});

	it("sums each finished turn's file changes at its last reply", () => {
		const entries = [
			user("go"),
			assistant([tool("e1", "edit", { path: "a.ts" }), tool("w1", "write", { path: "b.ts" })], 0, "a1"),
			result("e1", "edit", { diff: "+1\n+2\n-3" }),
			result("w1", "write", {}),
			assistant([text("done")], 0, "a2"),
			user("again"),
			assistant([tool("e2", "edit", { path: "c.ts" })], 0, "a3"),
			result("e2", "edit", { diff: "+1" }),
		];
		const { summaries } = transcriptLayout(entries, { live: true, group: true, context });
		expect(summaries.get("a2")).toEqual({
			files: [
				{ path: "/repo/a.ts", action: "edited", added: 2, removed: 1 },
				{ path: "/repo/b.ts", action: "written", added: null, removed: null },
			],
			added: 2,
			removed: 1,
			partial: true,
		});
		// The live turn has no summary yet.
		expect(summaries.has("a3")).toBe(false);
		// A turn the reader has already answered keeps its summary while omp starts on the new prompt.
		const answered = [user("go"), assistant([tool("e1", "edit", { path: "a.ts" })], 0, "a1"), result("e1", "edit", { diff: "+1" }), user("again")];
		expect(transcriptLayout(answered, { live: true, group: true, context }).summaries.has("a1")).toBe(true);
	});
});

/** The reply inside an assistant entry, as the live mirror streams it. */
function streamed(content: AssistantMessage["content"], timestamp: number): AssistantMessage {
	const entry = assistant(content, timestamp);
	if (entry.type !== "message" || entry.message.role !== "assistant") throw new Error("not a reply");
	return entry.message;
}

const running = (toolCallId: string, toolName = "read") => ({ toolCallId, toolName, args: { path: "a.ts" }, startedAt: 7000 });

describe("live layout entries", () => {
	it("retains fallback group keys and held rows as the stream becomes a saved reply", () => {
		for (const source of ["entry", "provider"] as const) {
			const before: SessionEntry[] = [user("go"), assistant([tool("before", "read")], 1000, "before")];
			const content: AssistantMessage["content"] = [];
			if (source === "entry") {
				before.push({ ...base(), type: "model_change", model: "other/model", resolvedModelIsFallback: true });
				before.push(assistant([], 2000, "failed"));
			} else {
				content.push({ type: "fallback", from: { model: "primary" }, to: { model: "backup" } });
			}
			content.push(tool("after", "read"), tool("focused", "read"));
			const options = { live: true, group: true, context, holdGroups: new Set(["before", "after"]), hold: new Set(["focused"]) };
			const stream = transcriptLayout(liveLayoutEntries(before, streamed(content, 3000), null, true), options);
			const saved = transcriptLayout([...before, assistant(content, 3000, "saved")], options);
			const index = source === "provider" ? 1 : 0;
			for (const [layout, id] of [[stream, STREAM_ENTRY], [saved, "saved"]] as const) {
				expect(layout.entries.get("before")?.groups.get(0)).toMatchObject({ key: "before", calls: 1 });
				expect(layout.entries.get(id)?.groups.get(index)).toMatchObject({ key: "after", calls: 1 });
				expect(layout.entries.get(id)?.hidden.has(index + 1)).toBe(false);
				expect(layout.entries.get(id)?.groups.has(index + 1)).toBe(false);
			}
			expect(stream.entries.get(STREAM_ENTRY)?.sig).toBe(saved.entries.get("saved")?.sig);
		}
	});

	it("keeps ordinary model switches in the existing group across stream-to-saved updates", () => {
		const before: SessionEntry[] = [
			user("go"),
			assistant([tool("before", "read")], 1000, "before"),
			{ ...base(), type: "model_change", model: "other/model", resolvedModelIsFallback: false },
		];
		const content = [tool("after", "read")];
		const options = { live: true, group: true, context, holdGroups: new Set(["before"]) };
		const stream = transcriptLayout(liveLayoutEntries(before, streamed(content, 3000), null, true), options);
		const saved = transcriptLayout([...before, assistant(content, 3000, "saved")], options);
		for (const [layout, id] of [[stream, STREAM_ENTRY], [saved, "saved"]] as const) {
			expect(layout.entries.get("before")?.groups.get(0)).toMatchObject({ key: "before", calls: 2 });
			expect(layout.entries.get(id)?.hidden.has(0)).toBe(true);
		}
	});

	it("groups a tool omp started before its call was saved, and keeps the group's key as the call streams and saves", () => {
		const before = [user("go")];
		const unsaved = unsavedToolsMessage([running("t1")], new Set(), null);
		expect(unsaved?.content).toEqual([{ type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" }, intent: undefined }]);
		const alone = transcriptLayout(liveLayoutEntries(before, null, unsaved, true), { live: true, group: true, context });
		expect(alone.entries.get(TAIL_ENTRY)?.groups.get(0)).toMatchObject({ key: "t1", calls: 1, running: true });

		// The call turns up in the reply streaming in: it is no longer unsaved, and leads the same group from there.
		const stream = streamed([tool("t1", "read")], 7000);
		expect(unsavedToolsMessage([running("t1")], new Set(), stream)).toBeNull();
		const streaming = transcriptLayout(liveLayoutEntries(before, stream, null, true), { live: true, group: true, context });
		expect(streaming.entries.get(STREAM_ENTRY)?.groups.get(0)).toMatchObject({ key: "t1", calls: 1 });

		// Saved, it leads the same group from its entry.
		expect(unsavedToolsMessage([running("t1")], new Set(["t1"]), null)).toBeNull();
		const saved = transcriptLayout([...before, assistant([tool("t1", "read")], 7000, "a1")], { live: true, group: true, context });
		expect(saved.entries.get("a1")?.groups.get(0)).toMatchObject({ key: "t1", calls: 1 });
	});

	it("adds an unsaved tool to the group of the call before it, which keeps its key", () => {
		const before = [user("go"), assistant([tool("r0", "grep")], 1000, "a0"), result("r0", "grep")];
		const unsaved = unsavedToolsMessage([running("t1")], new Set(["r0"]), null);
		const live = transcriptLayout(liveLayoutEntries(before, null, unsaved, true), { live: true, group: true, context });
		expect(live.entries.get("a0")?.groups.get(0)).toMatchObject({ key: "r0", calls: 2, running: true });
		expect([...(live.entries.get(TAIL_ENTRY)?.hidden ?? [])]).toEqual([0]);

		const saved = transcriptLayout([...before, assistant([tool("t1", "read")], 7000, "a1")], { live: true, group: true, context });
		expect(saved.entries.get("a0")?.groups.get(0)).toMatchObject({ key: "r0", calls: 2 });
		expect([...(saved.entries.get("a1")?.hidden ?? [])]).toEqual([0]);
	});

	it("leaves the saved entries as they are outside Normal view and while the reply holds no call", () => {
		const before = [user("go"), assistant([tool("r0", "grep")], 1000, "a0")];
		const unsaved = unsavedToolsMessage([running("t1")], new Set(["r0"]), null);
		expect(liveLayoutEntries(before, streamed([tool("t1", "read")], 1), unsaved, false)).toBe(before);
		expect(liveLayoutEntries(before, streamed([thinking("hm"), text("Looking")], 1), null, true)).toBe(before);
		expect(liveLayoutEntries(before, streamed([tool("t1", "read")], 1), null, true).map(entry => entry.id)).toEqual([...before.map(entry => entry.id), STREAM_ENTRY]);
	});
});

describe("interim reply layout", () => {
	it("keeps out writes out of step counts and ends the groups on both sides", () => {
		const entries = [
			user("go"),
			assistant([tool("before", "read"), tool("out", "write", { path: "out://progress", content: "A report." }), tool("after", "read")], 1000, "reply"),
			result("out", "write"),
		];
		const layout = transcriptLayout(entries, { live: true, group: true, context }).entries.get("reply");
		expect([...(layout?.groups.values() ?? [])].map(group => group.calls)).toEqual([1, 1]);
		expect(layout?.hidden.has(1)).toBe(false);
	});

	it("keeps bash replies outside groups for both saved results and foreground frames", () => {
		const entries = [user("go"), assistant([tool("before", "read"), tool("bash", "bash"), tool("after", "read")], 1000, "reply")];
		const active = new Map([["bash", { toolCallId: "bash", toolName: "bash", args: {}, partialResult: { details: { replies: ["Report."] } }, startedAt: 1000 }]]);
		for (const [saved, frames] of [[true, undefined], [false, active]] as const) {
			const layout = transcriptLayout(saved ? [...entries, result("bash", "bash", { replies: ["Report."] })] : entries, { live: true, group: true, context, active: frames }).entries.get("reply");
			expect([...(layout?.groups.values() ?? [])].map(group => group.key)).toEqual(["before", "after"]);
			expect(layout?.hidden.has(1)).toBe(false);
		}
	});
});

it("waits for a streamed write destination without hiding a completed file named out", () => {
	const stream = assistant([tool("partial", "write", { path: "out:/" })], 1000, STREAM_ENTRY);
	expect(transcriptLayout([stream], { live: true, group: true, context }).entries.size).toBe(0);
	const saved = assistant([tool("file", "write", { path: "out", content: "File contents." })], 1000, "saved");
	expect(transcriptLayout([saved], { live: false, group: true, context }).entries.get("saved")?.groups.get(0)?.calls).toBe(1);
});

describe("interim reply file summaries", () => {
	it.each(["path", "file_path"])("omits a completed out-only turn using %s", destination => {
		const entries = [
			user("report"),
			assistant([tool("out", "write", { [destination]: "out://report", content: "The check passed." })], 1000, "reply"),
			result("out", "write"),
			assistant([text("Continuing.")], 2000, "last"),
		];
		expect(transcriptLayout(entries, { live: false, group: true, context }).summaries.size).toBe(0);
	});

	it.each(["path", "file_path"])("lists only an ordinary file in a completed mixed turn using %s", destination => {
		const entries = [
			user("write and report"),
			assistant([
				tool("file", "write", { path: "report.md", content: "Saved report." }),
				tool("out", "write", { [destination]: "out://report", content: "The check passed." }),
			], 1000, "reply"),
			result("file", "write"),
			result("out", "write"),
			assistant([text("Continuing.")], 2000, "last"),
		];
		const { summaries } = transcriptLayout(entries, { live: false, group: true, context });
		expect([...summaries.keys()]).toEqual(["last"]);
		expect(summaries.get("last")?.files).toEqual([{ path: "/repo/report.md", action: "written", added: null, removed: null }]);
	});
});

it("starts each unsaved tool group at its own active call time", () => {
	const active = new Map([
		["first", { toolCallId: "first", toolName: "read", args: { path: "first.ts" }, startedAt: 1000 }],
		["helper", { toolCallId: "helper", toolName: "task", args: {}, startedAt: 2000 }],
		["later", { toolCallId: "later", toolName: "read", args: { path: "later.ts" }, startedAt: 9000 }],
	]);
	const unsaved = unsavedToolsMessage(active.values(), new Set(), null)!;
	const entries = liveLayoutEntries([user("go")], null, unsaved, true);
	const layout = transcriptLayout(entries, { live: true, group: true, context, active });
	const groups = layout.entries.get(TAIL_ENTRY)!.groups;
	expect(groups.get(0)).toMatchObject({ key: "first", startedAt: 1000 });
	expect(groups.get(2)).toMatchObject({ key: "later", startedAt: 9000 });
});

describe("A-08 caching in liveLayoutEntries and turnFiles", () => {
	it("reuses committed prefix caches for todoUpdates and fileEdits across streaming tool-call ticks", () => {
		const committed: SessionEntry[] = [
			user("start"),
			assistant([tool("todo-1", "todo", { op: "init" }), tool("write-1", "write", { path: "a.ts", content: "one" })], 1000, "a1"),
			result("todo-1", "todo", board("in_progress"), false, 1100),
			result("write-1", "write", { resolvedPath: "/repo/a.ts" }, false, 1200),
			user("next"),
		];
		let zeroReads = 0;
		const proxy = new Proxy(committed, {
			get(target, prop, receiver) {
				if (prop === "0") zeroReads++;
				return Reflect.get(target, prop, receiver);
			},
		});
		const stream1: AssistantMessage = {
			role: "assistant",
			content: [tool("s1", "write", { path: "b.ts", content: "part" })],
			model: "m",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
			stopReason: "toolUse",
			timestamp: 2000,
		};
		const stream2: AssistantMessage = {
			...stream1,
			content: [tool("s1", "write", { path: "b.ts", content: "part two" })],
		};

		const laidOut1 = liveLayoutEntries(proxy, stream1, null, true);
		expect(zeroReads).toBe(1);
		const layout1 = transcriptLayout(laidOut1, { live: true, group: true, context });
		// First call reads proxy[0] once in transcriptItems (shared by todoUpdates and fileEdits).
		expect(zeroReads).toBe(2);
		expect(layout1.todos.get("todo-1")?.role).toBe("board");
		expect(layout1.summaries.get("a1")?.files).toEqual([{ path: "/repo/a.ts", action: "written", added: null, removed: null }]);

		const laidOut2 = liveLayoutEntries(proxy, stream2, null, true);
		// Spreading proxy into laidOut2 reads proxy[0] once; transcriptLayout adds 0 reads because todoUpdates/fileEdits hit cache.
		expect(zeroReads).toBe(3);
		const layout2 = transcriptLayout(laidOut2, { live: true, group: true, context });
		expect(zeroReads).toBe(3);
		expect(layout2.todos.get("todo-1")?.role).toBe("board");
		expect(layout2.summaries.get("a1")?.files).toEqual([{ path: "/repo/a.ts", action: "written", added: null, removed: null }]);
	});

	it("incrementally caches closed turns in turnFiles, normalizes empty made, handles empty entries, and never mutates cached maps", () => {
		expect([...turnFiles([], context)]).toEqual([]);
		expect([...turnFiles([], context, undefined, { timestamp: 99 })]).toEqual([[99, ""]]);

		const turn1 = [
			user("first"),
			assistant([tool("w1", "write", { path: "one.ts" })], 10),
			result("w1", "write", { resolvedPath: "/repo/one.ts" }, false, 11),
		];
		const turn2Plain = [user("plain"), assistant([text("no tools here")], 20)];
		const initial = [...turn1, ...turn2Plain];

		const baseUndefined = turnFiles(initial, context, undefined);
		const baseEmptyObj = turnFiles(initial, context, {});
		expect(baseEmptyObj).toBe(baseUndefined);
		expect(baseUndefined.get(10)).toBe("/repo/one.ts");
		expect(baseUndefined.get(20)).toBe("");

		const withStreamA = turnFiles(initial, context, {}, { timestamp: 30 });
		const withStreamB = turnFiles(initial, context, {}, { timestamp: 31 });
		expect(baseUndefined.has(30)).toBe(false);
		expect(withStreamA.get(30)).toBe("");
		expect(withStreamB.get(31)).toBe("");
		expect(withStreamB.has(30)).toBe(false);

		// Growing the active final turn with a write + toolResult preserves turn 1 and updates turn 2.
		const grown = [
			...initial,
			assistant([tool("w2", "write", { path: "two.ts" })], 25),
			result("w2", "write", { resolvedPath: "/repo/two.ts" }, false, 26),
		];
		const afterGrow = turnFiles(grown, context);
		expect(afterGrow.get(10)).toBe("/repo/one.ts");
		expect(afterGrow.get(20)).toBe("/repo/two.ts");
		expect(afterGrow.get(25)).toBe("/repo/two.ts");

		// Appending a third turn preserves turns 1 and 2 cleanly.
		const withTurn3 = [
			...grown,
			user("third"),
			assistant([tool("w3", "write", { path: "three.ts" })], 40),
			result("w3", "write", { resolvedPath: "/repo/three.ts" }, false, 41),
		];
		const afterTurn3 = turnFiles(withTurn3, context, undefined, { timestamp: 45 });
		expect(afterTurn3.get(10)).toBe("/repo/one.ts");
		expect(afterTurn3.get(25)).toBe("/repo/two.ts");
		expect(afterTurn3.get(40)).toBe("/repo/three.ts");
		expect(afterTurn3.get(45)).toBe("/repo/three.ts");
	});

	it("marks a tool group as running and clears its stale error count when an aborted toolCallId is retried", () => {
		const entries = [
			user("fixture helper-work"),
			assistant([tool("retry-bash", "bash", { command: "sleep 1" })], 1000, "a1"),
			result("retry-bash", "bash", {}, true, 1200),
		];
		const idle = transcriptLayout(entries, { live: false, group: true, context });
		expect(idle.entries.get("a1")?.groups.get(0)).toMatchObject({ calls: 1, failed: 1, running: false });

		const active = new Map([["retry-bash", { ...running("retry-bash", "bash"), startedAt: 2000, restarted: true }]]);
		const retrying = transcriptLayout(entries, { live: true, group: true, context, active });
		expect(retrying.entries.get("a1")?.groups.get(0)).toMatchObject({ calls: 1, failed: 0, running: true });
	});

	it("splits tool groups, todo boards, summaries, and turnFiles across btw-inject boundaries", () => {
		const inject: SessionEntry = {
			...base(),
			type: "custom_message",
			customType: "btw-inject",
			content: "Also update b.ts",
			display: true,
		};
		const entries: SessionEntry[] = [
			user("first"),
			assistant([tool("t1", "todo"), tool("w1", "write", { path: "one.ts" })], 10, "a1"),
			result("t1", "todo", board("in_progress"), false, 11),
			result("w1", "write", { resolvedPath: "/repo/one.ts" }, false, 12),
			inject,
			assistant([tool("t2", "todo"), tool("w2", "write", { path: "two.ts" })], 20, "a2"),
			result("t2", "todo", board("completed"), false, 21),
			result("w2", "write", { resolvedPath: "/repo/two.ts" }, false, 22),
		];
		const layout = transcriptLayout(entries, { live: false, group: true, context });
		expect(layout.entries.get("a1")?.groups.get(1)?.calls).toBe(1);
		expect(layout.entries.get("a2")?.groups.get(1)?.calls).toBe(1);
		expect(layout.todos.get("t1")?.role).toBe("board");
		expect(layout.todos.get("t2")?.role).toBe("board");
		expect(layout.summaries.get("a1")?.files).toEqual([{ path: "/repo/one.ts", action: "written", added: null, removed: null }]);
		expect(layout.summaries.get("a2")?.files).toEqual([{ path: "/repo/two.ts", action: "written", added: null, removed: null }]);

		const files = turnFiles(entries, context);
		expect(files.get(10)).toBe("/repo/one.ts");
		expect(files.get(20)).toBe("/repo/two.ts");
	});
});
