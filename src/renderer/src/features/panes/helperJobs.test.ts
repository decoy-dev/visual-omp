import { afterEach, describe, expect, it, vi } from "vitest";
import type { TranscriptFetchOptions, TranscriptResult } from "../../collab/lib/client";
import { fetchHelperTranscript, type HelperJobsSnapshot, watchHelperJobs } from "./helperJobs";

const transcript = [
	{ type: "session", id: "helper", cwd: "/helper/project" },
	{ type: "message", id: "call", parentId: null, timestamp: "2026-10-29T12:00:00Z", message: { role: "assistant", timestamp: 1, content: [{ type: "toolCall", id: "bash", name: "bash", arguments: { command: "make", async: true } }] } },
	{ type: "message", id: "result", parentId: "call", timestamp: "2026-10-29T12:00:01Z", message: { role: "toolResult", toolCallId: "bash", toolName: "bash", timestamp: 2, content: [{ type: "text", text: "Started" }], details: { async: { jobId: "bg_1", state: "running" } } } },
].map(entry => JSON.stringify(entry)).join("\n") + "\n";

afterEach(() => vi.useRealTimers());

describe("helper job readers", () => {
	it("publishes terminal errors once and stops polling that helper", async () => {
		vi.useFakeTimers();
		const client = { fetchTranscript: vi.fn(async (): Promise<TranscriptResult | null> => ({ kind: "error", message: "no transcript available" })) };
		const updates: HelperJobsSnapshot[] = [];
		const stop = watchHelperJobs(client, "Atlas", "/project", true, update => updates.push(update));
		await vi.advanceTimersByTimeAsync(10_000);
		expect(client.fetchTranscript).toHaveBeenCalledTimes(1);
		expect(updates).toEqual([{ jobs: [], error: "no transcript available" }]);
		stop();
	});

	it("retries transient null responses and retains complete rows before a terminal chunk error", async () => {
		vi.useFakeTimers();
		const client = { fetchTranscript: vi.fn<(_: string, offset: number) => Promise<TranscriptResult | null>>()
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce({ kind: "rows", text: transcript, newSize: transcript.length })
			.mockResolvedValue({ kind: "error", message: "transcript entry exceeds transcript fetch cap" }) };
		const updates: HelperJobsSnapshot[] = [];
		const stop = watchHelperJobs(client, "Atlas", "/project", true, update => updates.push(update));
		await vi.advanceTimersByTimeAsync(0);
		expect(client.fetchTranscript).toHaveBeenCalledTimes(1);
		expect(updates).toEqual([]);
		await vi.advanceTimersByTimeAsync(2000);
		expect(updates).toMatchObject([{ error: "transcript entry exceeds transcript fetch cap", jobs: [{ jobId: "bg_1", state: "running", cwd: "/helper/project" }] }]);
		expect(client.fetchTranscript.mock.calls.map(([, offset]) => offset)).toEqual([0, 0, transcript.length]);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(client.fetchTranscript).toHaveBeenCalledTimes(3);
		stop();
	});

	it("ignores an in-flight response after its reader stops", async () => {
		vi.useFakeTimers();
		const response = Promise.withResolvers<TranscriptResult | null>();
		const client = { fetchTranscript: vi.fn(() => response.promise) };
		const update = vi.fn();
		const stop = watchHelperJobs(client, "Atlas", "/project", true, update);
		await vi.advanceTimersByTimeAsync(0);
		stop();
		response.resolve({ kind: "error", message: "Unavailable" });
		await vi.advanceTimersByTimeAsync(10_000);
		expect(update).not.toHaveBeenCalled();
		expect(client.fetchTranscript).toHaveBeenCalledTimes(1);
	});

	it("keeps one transcript request in flight per connection, so omp never queues several large replies", async () => {
		const pending: { resolve(result: TranscriptResult | null): void }[] = [];
		const client = { fetchTranscript: vi.fn((_: string, _offset: number) => {
			const { promise, resolve } = Promise.withResolvers<TranscriptResult | null>();
			pending.push({ resolve });
			return promise;
		}) };
		const first = fetchHelperTranscript(client, "Atlas", 0);
		const second = fetchHelperTranscript(client, "Boreas", 0);
		await Promise.resolve(); await Promise.resolve();
		expect(client.fetchTranscript.mock.calls.map(([id]) => id)).toEqual(["Atlas"]);
		pending[0]!.resolve({ kind: "rows", text: "", newSize: 0 });
		await first;
		await Promise.resolve(); await Promise.resolve();
		expect(client.fetchTranscript.mock.calls.map(([id]) => id)).toEqual(["Atlas", "Boreas"]);
		pending[1]!.resolve(null);
		await expect(second).resolves.toBeNull();
	});

	it("sends nothing for a reader cancelled while it waits in the queue", async () => {
		const blocker = Promise.withResolvers<TranscriptResult | null>();
		const client = { fetchTranscript: vi.fn((id: string) => (id === "Atlas" ? blocker.promise : Promise.resolve(null))) };
		let cancelled = false;
		void fetchHelperTranscript(client, "Atlas", 0);
		const waiting = fetchHelperTranscript(client, "Boreas", 0, () => cancelled);
		cancelled = true;
		blocker.resolve(null);
		await expect(waiting).resolves.toBeNull();
		expect(client.fetchTranscript.mock.calls.map(([id]) => id)).toEqual(["Atlas"]);
	});

	it("reads a finished helper to the end once and does not poll it again", async () => {
		vi.useFakeTimers();
		const client = { fetchTranscript: vi.fn(async (_: string, offset: number): Promise<TranscriptResult | null> =>
			offset === 0 ? { kind: "rows", text: transcript, newSize: transcript.length } : { kind: "rows", text: "", newSize: transcript.length }) };
		const updates: HelperJobsSnapshot[] = [];
		const stop = watchHelperJobs(client, "Atlas", "/project", false, update => updates.push(update));
		await vi.advanceTimersByTimeAsync(10_000);
		expect(client.fetchTranscript.mock.calls.map(([, offset]) => offset)).toEqual([0, transcript.length]);
		expect(updates).toMatchObject([{ error: null, jobs: [{ jobId: "bg_1" }] }]);
		stop();
	});

	it("sends atRecordStart and file identity after a newline-terminated chunk and preserves atRecordStart across EOF", async () => {
		vi.useFakeTimers();
		const file = { dev: "1", ino: "2", birthtimeNs: "3" };
		const client = {
			fetchTranscript: vi.fn<(_: string, offset: number, options?: TranscriptFetchOptions) => Promise<TranscriptResult | null>>()
				.mockResolvedValueOnce({ kind: "rows", text: transcript, newSize: transcript.length, file })
				.mockResolvedValue({ kind: "rows", text: "", newSize: transcript.length, file }),
		};
		const stop = watchHelperJobs(client, "Atlas", "/project", true, () => undefined);
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(2000);
		expect(client.fetchTranscript.mock.calls).toEqual([
			["Atlas", 0],
			["Atlas", transcript.length, { atRecordStart: true, file }],
			["Atlas", transcript.length, { atRecordStart: true, file }],
		]);
		stop();
	});

	it("omits atRecordStart after a partial non-newline chunk until the line completes", async () => {
		vi.useFakeTimers();
		const file = { dev: "1", ino: "2", birthtimeNs: "3" };
		const split = Math.floor(transcript.length / 2);
		const firstPart = transcript.slice(0, split);
		const restPart = transcript.slice(split);
		expect(firstPart.endsWith("\n")).toBe(false);
		expect(restPart.endsWith("\n")).toBe(true);
		const client = {
			fetchTranscript: vi.fn<(_: string, offset: number, options?: TranscriptFetchOptions) => Promise<TranscriptResult | null>>()
				.mockResolvedValueOnce({ kind: "rows", text: firstPart, newSize: firstPart.length, file })
				.mockResolvedValueOnce({ kind: "rows", text: "", newSize: firstPart.length, file })
				.mockResolvedValueOnce({ kind: "rows", text: restPart, newSize: transcript.length, file })
				.mockResolvedValue({ kind: "rows", text: "", newSize: transcript.length, file }),
		};
		const updates: HelperJobsSnapshot[] = [];
		const stop = watchHelperJobs(client, "Atlas", "/project", true, update => updates.push(update));
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(2000);
		expect(client.fetchTranscript.mock.calls).toEqual([
			["Atlas", 0],
			["Atlas", firstPart.length, { file }],
			["Atlas", firstPart.length, { file }],
			["Atlas", transcript.length, { atRecordStart: true, file }],
		]);
		expect(updates.at(-1)).toMatchObject({ error: null, jobs: [{ jobId: "bg_1" }] });
		stop();
	});

	it("resets cursor, text, file identity and atRecordStart on a rewrite start-over and publishes the updated jobs", async () => {
		vi.useFakeTimers();
		const firstFile = { dev: "1", ino: "2", birthtimeNs: "3" };
		const nextFile = { dev: "1", ino: "9", birthtimeNs: "10" };
		const rewritten = [
			{ type: "session", id: "helper-rewritten", cwd: "/helper/rewritten" },
			{ type: "message", id: "call-2", parentId: null, timestamp: "2026-10-29T12:05:00Z", message: { role: "assistant", timestamp: 10, content: [{ type: "toolCall", id: "bash-2", name: "bash", arguments: { command: "npm test", async: true } }] } },
			{ type: "message", id: "result-2", parentId: "call-2", timestamp: "2026-10-29T12:05:01Z", message: { role: "toolResult", toolCallId: "bash-2", toolName: "bash", timestamp: 11, content: [{ type: "text", text: "Started" }], details: { async: { jobId: "bg_2", state: "running" } } } },
		].map(entry => JSON.stringify(entry)).join("\n") + "\n";
		const client = {
			fetchTranscript: vi.fn<(_: string, offset: number, options?: TranscriptFetchOptions) => Promise<TranscriptResult | null>>()
				.mockResolvedValueOnce({ kind: "rows", text: transcript, newSize: transcript.length, file: firstFile })
				.mockResolvedValueOnce({ kind: "rows", text: "", newSize: transcript.length, file: firstFile })
				.mockResolvedValueOnce({ kind: "rows", text: "", newSize: 0 })
				.mockResolvedValueOnce({ kind: "rows", text: rewritten, newSize: rewritten.length, file: nextFile })
				.mockResolvedValue({ kind: "rows", text: "", newSize: rewritten.length, file: nextFile }),
		};
		const updates: HelperJobsSnapshot[] = [];
		const stop = watchHelperJobs(client, "Atlas", "/project", true, update => updates.push(update));
		await vi.advanceTimersByTimeAsync(0);
		expect(updates).toMatchObject([{ error: null, jobs: [{ jobId: "bg_1", cwd: "/helper/project" }] }]);
		await vi.advanceTimersByTimeAsync(2000);
		expect(client.fetchTranscript.mock.calls).toEqual([
			["Atlas", 0],
			["Atlas", transcript.length, { atRecordStart: true, file: firstFile }],
			["Atlas", transcript.length, { atRecordStart: true, file: firstFile }],
			["Atlas", 0],
			["Atlas", rewritten.length, { atRecordStart: true, file: nextFile }],
		]);
		expect(updates).toHaveLength(2);
		expect(updates[1]).toMatchObject({ error: null, jobs: [{ jobId: "bg_2", cwd: "/helper/rewritten" }] });
		stop();
	});

	it("clears jobs when a rewrite truncates the transcript to empty and breaks out of repeated start-overs in one poll", async () => {
		vi.useFakeTimers();
		const firstFile = { dev: "1", ino: "2", birthtimeNs: "3" };
		const emptyFile = { dev: "1", ino: "4", birthtimeNs: "5" };
		const emptyClient = {
			fetchTranscript: vi.fn<(_: string, offset: number, options?: TranscriptFetchOptions) => Promise<TranscriptResult | null>>()
				.mockResolvedValueOnce({ kind: "rows", text: transcript, newSize: transcript.length, file: firstFile })
				.mockResolvedValueOnce({ kind: "rows", text: "", newSize: transcript.length, file: firstFile })
				.mockResolvedValueOnce({ kind: "rows", text: "", newSize: 0 })
				.mockResolvedValue({ kind: "rows", text: "", newSize: 0, file: emptyFile }),
		};
		const updates: HelperJobsSnapshot[] = [];
		const stopEmpty = watchHelperJobs(emptyClient, "Atlas", "/project", true, update => updates.push(update));
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(2000);
		expect(updates).toMatchObject([{ error: null, jobs: [{ jobId: "bg_1" }] }, { error: null, jobs: [] }]);
		await vi.advanceTimersByTimeAsync(2000);
		expect(emptyClient.fetchTranscript.mock.calls.at(-1)).toEqual(["Atlas", 0]);
		stopEmpty();

		const loopingClient = {
			fetchTranscript: vi.fn(async (_: string, offset: number): Promise<TranscriptResult | null> =>
				offset === 0 ? { kind: "rows", text: transcript, newSize: transcript.length } : { kind: "rows", text: "", newSize: 0 }),
		};
		const loopUpdates: HelperJobsSnapshot[] = [];
		const stopLoop = watchHelperJobs(loopingClient, "Boreas", "/project", false, update => loopUpdates.push(update));
		await vi.advanceTimersByTimeAsync(0);
		expect(loopingClient.fetchTranscript).toHaveBeenCalledTimes(4);
		expect(loopUpdates).toEqual([]);
		stopLoop();
	});

	it("preserves pending reset clear across transient retry failure and double-reset until empty file settles", async () => {
		vi.useFakeTimers();
		const firstFile = { dev: "1", ino: "2", birthtimeNs: "3" };
		const transientClient = {
			fetchTranscript: vi.fn<(_: string, offset: number, options?: TranscriptFetchOptions) => Promise<TranscriptResult | null>>()
				.mockResolvedValueOnce({ kind: "rows", text: transcript, newSize: transcript.length, file: firstFile })
				.mockResolvedValueOnce({ kind: "rows", text: "", newSize: transcript.length, file: firstFile })
				// Poll 2: rewrite detected, retry at offset 0 times out (null).
				.mockResolvedValueOnce({ kind: "rows", text: "", newSize: 0 })
				.mockResolvedValueOnce(null)
				// Poll 3: byte-0 read sees the truncated empty file.
				.mockResolvedValue({ kind: "rows", text: "", newSize: 0 }),
		};
		const updates: HelperJobsSnapshot[] = [];
		const stop = watchHelperJobs(transientClient, "Atlas", "/project", true, update => updates.push(update));
		await vi.advanceTimersByTimeAsync(0);
		expect(updates).toMatchObject([{ error: null, jobs: [{ jobId: "bg_1" }] }]);
		await vi.advanceTimersByTimeAsync(2000);
		expect(updates).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(2000);
		expect(updates).toMatchObject([{ error: null, jobs: [{ jobId: "bg_1" }] }, { error: null, jobs: [] }]);
		expect(transientClient.fetchTranscript.mock.calls.at(-1)).toEqual(["Atlas", 0]);
		stop();

		const doubleResetClient = {
			fetchTranscript: vi.fn<(_: string, offset: number, options?: TranscriptFetchOptions) => Promise<TranscriptResult | null>>()
				.mockResolvedValueOnce({ kind: "rows", text: transcript, newSize: transcript.length, file: firstFile })
				.mockResolvedValueOnce({ kind: "rows", text: "", newSize: transcript.length, file: firstFile })
				// Poll 2: first rewrite resets to 0, reads new bytes, second rewrite breaks the poll loop.
				.mockResolvedValueOnce({ kind: "rows", text: "", newSize: 0 })
				.mockResolvedValueOnce({ kind: "rows", text: transcript, newSize: transcript.length })
				.mockResolvedValueOnce({ kind: "rows", text: "", newSize: 0 })
				// Poll 3: rewritten transcript is now empty.
				.mockResolvedValue({ kind: "rows", text: "", newSize: 0 }),
		};
		const doubleUpdates: HelperJobsSnapshot[] = [];
		const stopDouble = watchHelperJobs(doubleResetClient, "Boreas", "/project", true, update => doubleUpdates.push(update));
		await vi.advanceTimersByTimeAsync(0);
		expect(doubleUpdates).toMatchObject([{ error: null, jobs: [{ jobId: "bg_1" }] }]);
		await vi.advanceTimersByTimeAsync(2000);
		expect(doubleUpdates).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(2000);
		expect(doubleUpdates).toMatchObject([{ error: null, jobs: [{ jobId: "bg_1" }] }, { error: null, jobs: [] }]);
		stopDouble();
	});

	it("preserves tracked file identity when EOF replies omit file and never sends file at offset 0", async () => {
		vi.useFakeTimers();
		const emptyFile = { dev: "1", ino: "1", birthtimeNs: "1" };
		const liveFile = { dev: "1", ino: "2", birthtimeNs: "3" };
		const client = {
			fetchTranscript: vi.fn<(_: string, offset: number, options?: TranscriptFetchOptions) => Promise<TranscriptResult | null>>()
				// Initial empty file returns file identity; next poll at offset 0 must omit options.
				.mockResolvedValueOnce({ kind: "rows", text: "", newSize: 0, file: emptyFile })
				.mockResolvedValueOnce({ kind: "rows", text: transcript, newSize: transcript.length, file: liveFile })
				// EOF reply omits file; subsequent poll must retain liveFile.
				.mockResolvedValueOnce({ kind: "rows", text: "", newSize: transcript.length })
				.mockResolvedValue({ kind: "rows", text: "", newSize: transcript.length }),
		};
		const stop = watchHelperJobs(client, "Atlas", "/project", true, () => {});
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(2000);
		await vi.advanceTimersByTimeAsync(2000);
		expect(client.fetchTranscript.mock.calls).toEqual([
			["Atlas", 0],
			["Atlas", 0],
			["Atlas", transcript.length, { atRecordStart: true, file: liveFile }],
			["Atlas", transcript.length, { atRecordStart: true, file: liveFile }],
		]);
		stop();
	});
});
