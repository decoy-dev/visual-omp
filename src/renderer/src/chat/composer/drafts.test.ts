// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DRAFT_PERSIST_DEBOUNCE_MS,
	flushComposerDrafts,
	HOME_DRAFT,
	takePendingFocus,
	useComposerDrafts,
} from "./drafts";

const STORAGE_KEY = "vomp.composer.drafts";

describe("useComposerDrafts debounced persistence and draftRevisions (A-09)", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		flushComposerDrafts();
		localStorage.clear();
		useComposerDrafts.setState({
			drafts: {},
			draftRevisions: {},
			previews: {},
			attachments: {},
			sendBlocks: {},
			homeFolder: null,
			pendingFocus: {},
			modes: {},
			editorRestores: {},
		});
		flushComposerDrafts();
		localStorage.clear();
	});

	afterEach(() => {
		flushComposerDrafts();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("debounces rapid setDraft bursts and writes once after DRAFT_PERSIST_DEBOUNCE_MS", () => {
		const setItem = vi.spyOn(localStorage, "setItem");
		const store = useComposerDrafts.getState();

		for (let i = 1; i <= 20; i++) {
			store.setDraft("tab-1", "a".repeat(i));
			vi.advanceTimersByTime(15);
		}
		expect(setItem).not.toHaveBeenCalled();
		expect(localStorage.getItem(STORAGE_KEY)).toBeNull();

		vi.advanceTimersByTime(DRAFT_PERSIST_DEBOUNCE_MS);
		expect(setItem).toHaveBeenCalledTimes(1);
		const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY)!) as { state: Record<string, unknown> };
		expect(parsed.state.drafts).toEqual({ "tab-1": "a".repeat(20) });
		expect("draftRevisions" in parsed.state).toBe(false);
	});

	it("triggers zero storage writes for non-persisted actions and preserves pending debounce timers", () => {
		const setItem = vi.spyOn(localStorage, "setItem");
		const store = useComposerDrafts.getState();

		store.setPreview("tab-1", "recalled");
		store.setPreview("tab-1", null);
		store.setMode("tab-1", "shell");
		store.setMode("tab-1", null);
		store.setSendBlocked("tab-1", true);
		store.setSendBlocked("tab-1", false);
		store.focus("tab-1");
		expect(takePendingFocus("tab-1")).toBe(true);

		vi.advanceTimersByTime(DRAFT_PERSIST_DEBOUNCE_MS * 2);
		expect(setItem).not.toHaveBeenCalled();

		// Non-persisted updates during an active debounce timer do not reset the timer.
		store.setDraft("tab-1", "hello");
		vi.advanceTimersByTime(200);
		store.setSendBlocked("tab-1", true);
		store.setMode("tab-1", "python");
		vi.advanceTimersByTime(100);
		expect(setItem).toHaveBeenCalledTimes(1);
	});

	it("flushes synchronously on visibilitychange hidden, beforeunload, and pagehide without double-writing", () => {
		const setItem = vi.spyOn(localStorage, "setItem");
		let visibility: DocumentVisibilityState = "visible";
		const visSpy = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
		try {
			useComposerDrafts.getState().setDraft("tab-vis", "visibility_flush_now");
			document.dispatchEvent(new Event("visibilitychange"));
			expect(setItem).not.toHaveBeenCalled();

			visibility = "hidden";
			document.dispatchEvent(new Event("visibilitychange"));
			expect(setItem).toHaveBeenCalledTimes(1);
			expect(localStorage.getItem(STORAGE_KEY)).toContain("visibility_flush_now");

			// Advancing past the debounce interval after an immediate flush does not write twice.
			vi.advanceTimersByTime(DRAFT_PERSIST_DEBOUNCE_MS * 2);
			expect(setItem).toHaveBeenCalledTimes(1);

			useComposerDrafts.getState().setDraft("tab-vis", "beforeunload_flush");
			window.dispatchEvent(new Event("beforeunload"));
			expect(setItem).toHaveBeenCalledTimes(2);
			expect(localStorage.getItem(STORAGE_KEY)).toContain("beforeunload_flush");

			useComposerDrafts.getState().setDraft("tab-vis", "pagehide_flush");
			window.dispatchEvent(new Event("pagehide"));
			expect(setItem).toHaveBeenCalledTimes(3);
			expect(localStorage.getItem(STORAGE_KEY)).toContain("pagehide_flush");
		} finally {
			visSpy.mockRestore();
		}
	});

	it("bumps draftRevisions monotonically across all text-mutating actions, cleans up on forget, and skips no-op setDraft", async () => {
		const rev = (tabId: string) => useComposerDrafts.getState().draftRevisions[tabId] ?? 0;

		const r0 = rev("tab-r");
		useComposerDrafts.getState().setDraft("tab-r", "/hel");
		const r1 = rev("tab-r");
		expect(r1).toBeGreaterThan(r0);

		// Identical setDraft with no preview is a no-op.
		useComposerDrafts.getState().setDraft("tab-r", "/hel");
		expect(rev("tab-r")).toBe(r1);

		// Backspace and retyping identical text yields a strictly greater revision.
		useComposerDrafts.getState().setDraft("tab-r", "/he");
		const r2 = rev("tab-r");
		useComposerDrafts.getState().setDraft("tab-r", "/hel");
		const r3 = rev("tab-r");
		expect(r2).toBeGreaterThan(r1);
		expect(r3).toBeGreaterThan(r2);

		// Unmounted insert bumps revision.
		useComposerDrafts.getState().insert("tab-r", "@file.ts");
		const r4 = rev("tab-r");
		expect(r4).toBeGreaterThan(r3);

		// restoreEditor bumps revision once per receipt.
		useComposerDrafts.getState().restoreEditor("tab-r", "receipt-1", "restored");
		const r5 = rev("tab-r");
		expect(r5).toBeGreaterThan(r4);
		useComposerDrafts.getState().restoreEditor("tab-r", "receipt-1", "restored");
		expect(rev("tab-r")).toBe(r5);

		// setPreview changing shown text bumps revision; clearing it bumps revision.
		useComposerDrafts.getState().setPreview("tab-r", "recalled prompt");
		const r6 = rev("tab-r");
		expect(r6).toBeGreaterThan(r5);
		useComposerDrafts.getState().setPreview("tab-r", null);
		const r7 = rev("tab-r");
		expect(r7).toBeGreaterThan(r6);

		// forget cleans up draftRevisions and reusing tabId gets an even higher global revision.
		useComposerDrafts.getState().forget("tab-r");
		expect(useComposerDrafts.getState().draftRevisions["tab-r"]).toBeUndefined();
		useComposerDrafts.getState().setDraft("tab-r", "/hel");
		expect(rev("tab-r")).toBeGreaterThan(r7);

		// sendHome bumps revision for HOME_DRAFT when started.
		useComposerDrafts.getState().setDraft(HOME_DRAFT, "Start task");
		const rHomeBefore = rev(HOME_DRAFT);
		await useComposerDrafts.getState().sendHome("/default", async () => "new-tab");
		expect(rev(HOME_DRAFT)).toBeGreaterThan(rHomeBefore);
		expect(useComposerDrafts.getState().drafts[HOME_DRAFT]).toBe("");
	});

	it("rejects corrupt JSON and JSON arrays on rehydrate and retries after QuotaExceededError without advancing lastPersisted", async () => {
		const storage = useComposerDrafts.persist.getOptions().storage!;
		for (const bad of ["{not-valid-json", "[]", '{"state":[]}']) {
			localStorage.setItem(STORAGE_KEY, bad);
			expect(storage.getItem(STORAGE_KEY)).toBeNull();
			await expect(useComposerDrafts.persist.rehydrate()).resolves.toBeUndefined();
		}
		localStorage.clear();

		const setItem = vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => {
			throw new DOMException("QuotaExceededError", "QuotaExceededError");
		});
		expect(() => {
			useComposerDrafts.getState().setDraft("tab-q", "still typing safely");
			flushComposerDrafts();
		}).not.toThrow();
		expect(setItem).toHaveBeenCalledTimes(1);
		expect(useComposerDrafts.getState().drafts["tab-q"]).toBe("still typing safely");
		expect(localStorage.getItem(STORAGE_KEY)).toBeNull();

		// Once quota clears, the unwritten snapshot is still eligible to persist without another draft edit.
		useComposerDrafts.getState().setMode("tab-q", "shell");
		flushComposerDrafts();
		expect(setItem).toHaveBeenCalledTimes(2);
		expect(localStorage.getItem(STORAGE_KEY)).toContain("still typing safely");
	});
});
