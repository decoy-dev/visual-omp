import { describe, expect, it, vi } from "vitest";
import type { Attachment } from "../chat/composer/drafts";
import {
	createQueuedMessage,
	editQueuedMessageText,
	insertQueuedMessage,
	moveQueuedMessageById,
	normalizeTspQueuedText,
	removeQueuedMessageById,
	sameQueuedMessages,
	SessionQueueManager,
	tspQueuedMatches,
	type QueuedMessage,
	type SessionQueueHost,
} from "./sessionQueue";

const img = (name: string): Attachment => ({ name, path: `/tmp/${name}` });

describe("queue pure helpers", () => {
	it("edits, moves, inserts, and removes queued items immutably", () => {
		const a = createQueuedMessage("first", []);
		const b = createQueuedMessage("second", [img("pic.png")], { error: "failed" });
		const edited = editQueuedMessageText([a, b], a.id, "updated");
		expect(edited.map(m => m.text)).toEqual(["updated", "second"]);

		const moved = moveQueuedMessageById(edited, b.id, 0);
		expect(moved.map(m => m.id)).toEqual([b.id, a.id]);

		const dup = insertQueuedMessage(moved, a, 0);
		expect(dup).toHaveLength(2);

		const removed = removeQueuedMessageById(moved, b.id);
		expect(removed.removedFailure).toBe(true);
		expect(removed.queue.map(m => m.id)).toEqual([a.id]);
	});

	it("compares queued message arrays stably and matches TSP steer variants", () => {
		const a: QueuedMessage = { id: "1", text: "hi\nthere\tok", images: [img("a.png")] };
		const b: QueuedMessage = { id: "1", text: "hi\nthere\tok", images: [img("a.png")] };
		expect(sameQueuedMessages([a], [b])).toBe(true);
		expect(sameQueuedMessages([a], [{ ...b, images: [] }])).toBe(false);
		expect(normalizeTspQueuedText("a\r\nb\tc")).toBe("a ↵ b   c");
		expect(tspQueuedMatches("[Image #1] hi ↵ there   ok", a)).toBe(true);
		expect(tspQueuedMatches("other text", a)).toBe(false);
	});
});

describe("SessionQueueManager", () => {
	function makeHarness() {
		let queue: readonly QueuedMessage[] = [];
		let sendingNow: readonly QueuedMessage[] = [];
		const delivered: string[] = [];
		let rejectNext = false;
		const host: SessionQueueHost<string> = {
			isDisposed: () => false,
			getRoom: () => 1,
			getState: () => ({
				mode: "live",
				working: false,
				strandedImages: false,
				continuing: false,
				hasUiRequest: false,
				host: null,
				queue,
				sendingNow,
				isAwaitingAck: false,
			}),
			setQueue: next => { queue = next; },
			setSendingNow: next => { sendingNow = next; },
			hasSubmission: () => true,
			isAcknowledged: () => true,
			asShortcut: item => item,
			hasSlashDelivery: () => true,
			runSlashDelivery: async () => {},
			deliverMessage: async item => {
				if (rejectNext) {
					rejectNext = false;
					throw new Error("boom");
				}
				delivered.push(item.text);
			},
			onDrainFailure: (_item, error) => (error instanceof Error ? error.message : String(error)),
		};
		return {
			manager: new SessionQueueManager<string>(host),
			getQueue: () => queue,
			getSendingNow: () => sendingNow,
			delivered,
			failNext: () => { rejectNext = true; },
		};
	}

	it("holds queue drain until hold settles then drains next item", async () => {
		const harness = makeHarness();
		const hold = Promise.withResolvers<void>();
		harness.manager.holdQueue(hold.promise);
		harness.manager.append(createQueuedMessage("hello", []));
		harness.manager.resume();
		expect(harness.delivered).toEqual([]);
		expect(harness.getQueue()).toHaveLength(1);

		hold.resolve();
		await vi.waitFor(() => expect(harness.delivered).toEqual(["hello"]));
		expect(harness.getQueue()).toHaveLength(0);
	});

	it("supports edit, move, remove, and requeues at front with failure error", async () => {
		const harness = makeHarness();
		const first = createQueuedMessage("one", []);
		const second = createQueuedMessage("two", []);
		harness.manager.append(first);
		harness.manager.append(second);
		harness.manager.edit(first.id, "one-edited");
		harness.manager.move(second.id, 0);
		expect(harness.getQueue().map(item => item.text)).toEqual(["two", "one-edited"]);

		harness.failNext();
		harness.manager.resume();
		await vi.waitFor(() => expect(harness.getQueue()[0]?.error).toBe("boom"));
		expect(harness.getQueue().map(item => item.id)).toEqual([second.id, first.id]);

		harness.manager.remove(second.id);
		await vi.waitFor(() => expect(harness.delivered).toEqual(["one-edited"]));
	});
});
