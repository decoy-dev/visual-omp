import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { isMainFrameCrossDocumentNavigation, onSenderReset, senderResetGeneration } from "./sender-reset";

describe("sender-reset lifecycle helper", () => {
	it("recognizes modern details and legacy multi-argument did-start-navigation payloads", () => {
		expect(isMainFrameCrossDocumentNavigation({ isMainFrame: true, isSameDocument: false, url: "http://127.0.0.1/" })).toBe(true);
		expect(isMainFrameCrossDocumentNavigation({ isMainFrame: true, isSameDocument: true, url: "http://127.0.0.1/#hash" })).toBe(false);
		expect(isMainFrameCrossDocumentNavigation({ isMainFrame: false, isSameDocument: false, url: "http://127.0.0.1/frame" })).toBe(false);
		expect(isMainFrameCrossDocumentNavigation({}, "http://127.0.0.1/", false, true)).toBe(true);
		expect(isMainFrameCrossDocumentNavigation({}, "http://127.0.0.1/", true, true)).toBe(false);
		expect(isMainFrameCrossDocumentNavigation({}, "http://127.0.0.1/", false, false)).toBe(false);
	});

	it("fires callbacks, bumps generation, and removes all listeners on cross-document reload", () => {
		const sender = Object.assign(new EventEmitter(), { id: 1 });
		const first = vi.fn();
		const second = vi.fn();
		onSenderReset(sender, first);
		onSenderReset(sender, second);

		expect(senderResetGeneration(sender)).toBe(0);
		sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true, url: "http://127.0.0.1/#same" });
		sender.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false, url: "http://127.0.0.1/sub" });
		expect(first).not.toHaveBeenCalled();
		expect(senderResetGeneration(sender)).toBe(0);

		sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, url: "http://127.0.0.1/" });
		expect(first).toHaveBeenCalledOnce();
		expect(second).toHaveBeenCalledOnce();
		expect(senderResetGeneration(sender)).toBe(1);
		expect(sender.listenerCount("did-start-navigation")).toBe(0);
		expect(sender.listenerCount("render-process-gone")).toBe(0);
		expect(sender.listenerCount("destroyed")).toBe(0);
	});

	it("handles render-process-gone, destroyed, and full unsubscribe listener removal", () => {
		const goneSender = Object.assign(new EventEmitter(), { id: 2 });
		const goneCb = vi.fn();
		onSenderReset(goneSender, goneCb);
		goneSender.emit("render-process-gone", { reason: "crashed", exitCode: 1 });
		expect(goneCb).toHaveBeenCalledOnce();
		expect(senderResetGeneration(goneSender)).toBe(1);
		expect(goneSender.listenerCount("destroyed")).toBe(0);

		const destroyedSender = Object.assign(new EventEmitter(), { id: 3 });
		const destroyedCb = vi.fn();
		onSenderReset(destroyedSender, destroyedCb);
		destroyedSender.emit("destroyed");
		expect(destroyedCb).toHaveBeenCalledOnce();
		expect(senderResetGeneration(destroyedSender)).toBe(1);

		const manualSender = Object.assign(new EventEmitter(), { id: 4 });
		const cb = vi.fn();
		const off = onSenderReset(manualSender, cb);
		expect(manualSender.listenerCount("did-start-navigation")).toBe(1);
		off();
		expect(manualSender.listenerCount("did-start-navigation")).toBe(0);
		expect(manualSender.listenerCount("render-process-gone")).toBe(0);
		expect(manualSender.listenerCount("destroyed")).toBe(0);
		manualSender.emit("destroyed");
		expect(cb).not.toHaveBeenCalled();
	});
});
