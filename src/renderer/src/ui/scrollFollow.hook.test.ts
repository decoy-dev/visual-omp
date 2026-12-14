// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Expand, releaseScrollFollow, type ScrollFollow, useScrollFollow } from "./motion";

let container: HTMLDivElement;
let root: Root;
let element: HTMLElement;
let pinned: { current: boolean };
let follow: ScrollFollow;
let height: number;
let viewport: number;
let anchorPosition: number;
let frames: Map<number, FrameRequestCallback>;
let frameId: number;
let resized: () => void;

function Probe({ instant = false }: { instant?: boolean }) {
	const ref = useRef<HTMLElement>(null);
	const content = useRef<HTMLDivElement>(null);
	pinned = useRef(true);
	follow = useScrollFollow(ref, pinned, { content, instant });
	useLayoutEffect(() => {
		element = ref.current!;
		// Geometry is supplied because happy-dom has no layout. The hook owns writes, pinning and event ordering.
		Object.defineProperties(element, {
			scrollHeight: { configurable: true, get: () => height },
			clientHeight: { configurable: true, get: () => viewport },
			clientWidth: { configurable: true, value: 300 },
		});
		vi.spyOn(element, "getBoundingClientRect").mockReturnValue({ left: 0, right: 310, top: 0, bottom: 200, width: 310, height: 200, x: 0, y: 0, toJSON() {} });
		vi.spyOn(content.current!.firstElementChild!, "getBoundingClientRect").mockImplementation(() => ({
			left: 0, right: 300, top: anchorPosition - element.scrollTop, bottom: height - element.scrollTop,
			width: 300, height: height - anchorPosition, x: 0, y: anchorPosition - element.scrollTop, toJSON() {},
		}));
	}, []);
	return createElement("section", { ref, onScroll: follow.onScroll }, createElement("div", { ref: content }, createElement("input")));
}

function scroll(top: number) {
	element.scrollTop = top;
	element.dispatchEvent(new Event("scroll", { bubbles: true }));
}

function settle() {
	for (let tick = 1; frames.size && tick < 200; tick++) {
		const batch = [...frames.values()];
		frames.clear();
		for (const callback of batch) callback(tick * 1000 / 60);
	}
	expect(frames.size).toBe(0);
}

beforeEach(() => {
	height = 1400;
	viewport = 200;
	anchorPosition = 1100;
	frames = new Map();
	frameId = 0;
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId; });
	vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
	vi.stubGlobal("ResizeObserver", class {
		constructor(callback: () => void) { resized = callback; }
		observe() {}
		disconnect() {}
	});
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	act(() => root.render(createElement(Probe)));
	expect(element.scrollTop).toBe(1200);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("transcript bottom pin", () => {
	it.each(["scroll-first", "resize-first"])("keeps following helper height changes and appended entries (%s)", order => {
		for (let update = 0; update < 8; update++) {
			// A helper above the view collapses 120px and browser anchoring moves scrollTop up. Entries appended
			// below it grow 240px before the queued scroll event, so the view is no longer at the new bottom.
			const anchored = element.scrollTop - 120;
			height += 120;
			anchorPosition -= 120;
			element.scrollTop = anchored;
			if (order === "resize-first") resized();
			scroll(anchored);
			if (order === "scroll-first") resized();
			follow.follow();
			expect(pinned.current).toBe(true);
			settle();
			expect(element.scrollTop).toBe(height - viewport);
		}
	});

	it("follows in-place question changes synchronously before the next frame", () => {
		act(() => root.render(createElement(Probe, { instant: true })));
		height += 140;
		resized();
		expect(element.scrollTop).toBe(height - viewport);
		expect(frames.size).toBe(0);
		height += 80;
		follow.follow();
		expect(element.scrollTop).toBe(height - viewport);
		expect(frames.size).toBe(0);
	});

	it("cancels a pending eased frame when an in-place question snaps", () => {
		height += 140;
		resized();
		expect(frames.size).toBe(1);
		expect(element.scrollTop).toBe(1200);
		act(() => root.render(createElement(Probe, { instant: true })));
		follow.follow();
		expect(element.scrollTop).toBe(height - viewport);
		expect(frames.size).toBe(0);
		scroll(element.scrollTop); // The synchronous write is still recognized as the follow's own.
		expect(pinned.current).toBe(true);
		expect(frames.size).toBe(0);
	});

	it("preserves an unpinned reader without writes during instant resize, follow and snap", () => {
		act(() => root.render(createElement(Probe, { instant: true })));
		element.dispatchEvent(new WheelEvent("wheel", { deltaY: -30 }));
		scroll(1170);
		let top = element.scrollTop;
		const write = vi.fn((value: number) => { top = value; });
		Object.defineProperty(element, "scrollTop", { configurable: true, get: () => top, set: write });
		height += 140;
		viewport -= 40;
		resized();
		follow.follow();
		follow.snap();
		expect(pinned.current).toBe(false);
		expect(element.scrollTop).toBe(1170);
		expect(write).not.toHaveBeenCalled();
		expect(frames.size).toBe(0);
	});

	it("reconciles clamping before an instant viewport resize follows", () => {
		act(() => root.render(createElement(Probe, { instant: true })));
		viewport += 100;
		element.scrollTop = 1100;
		height += 160;
		resized();
		expect(pinned.current).toBe(true);
		expect(element.scrollTop).toBe(height - viewport);
		expect(frames.size).toBe(0);
		scroll(element.scrollTop);
		expect(pinned.current).toBe(true);
	});

	it("resumes eased following after leaving in-place question mode", () => {
		act(() => root.render(createElement(Probe, { instant: true })));
		height += 100;
		resized();
		expect(element.scrollTop).toBe(1300);
		act(() => root.render(createElement(Probe, { instant: false })));
		height += 100;
		resized();
		expect(element.scrollTop).toBe(1300);
		expect(frames.size).toBe(1);
		settle();
		expect(Math.abs(element.scrollTop - 1400)).toBeLessThanOrEqual(0.5);
	});

	it("keeps following when the helper strip changes the viewport during an eased append", () => {
		// The viewport grows and clamps the old bottom; new entries append before the scroll event is delivered.
		viewport += 100;
		element.scrollTop = 1100;
		height += 300;
		element.dispatchEvent(new Event("scroll", { bubbles: true }));
		resized();
		expect(pinned.current).toBe(true);
		settle();
		expect(height - viewport - element.scrollTop).toBeLessThanOrEqual(0.5);
	});

	it("preserves a wheel scroll-up through helper resizes and appends, then follows again at the bottom", () => {
		element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
		scroll(1000);
		height += 240;
		resized();
		follow.follow();
		settle();
		expect(pinned.current).toBe(false);
		expect(element.scrollTop).toBe(1000);
		element.dispatchEvent(new WheelEvent("wheel", { deltaY: 100 }));
		scroll(height - viewport);
		expect(pinned.current).toBe(true);
	});

	it("keeps a small wheel scroll-up unpinned inside the follow threshold", () => {
		element.dispatchEvent(new WheelEvent("wheel", { deltaY: -12 }));
		scroll(1188);
		resized();
		settle();
		expect(pinned.current).toBe(false);
		expect(element.scrollTop).toBe(1188);
	});

	it.each(["ArrowUp", "PageUp", "Home", " "])("stops following for the reader's %j key", key => {
		height += 240;
		resized();
		element.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey: key === " ", bubbles: true }));
		scroll(1000);
		height += 240;
		resized();
		settle();
		expect(pinned.current).toBe(false);
		expect(element.scrollTop).toBe(1000);
	});

	it("leaves editing and prevented keys alone", () => {
		element.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
		const prevented = new KeyboardEvent("keydown", { key: "PageUp", bubbles: true, cancelable: true });
		prevented.preventDefault();
		element.dispatchEvent(prevented);
		expect(pinned.current).toBe(true);
	});

	it("stops following for an upward scrollbar drag and releases the gesture outside the scroller", () => {
		element.dispatchEvent(new PointerEvent("pointerdown", { clientX: 305, button: 0, pointerType: "mouse", bubbles: true }));
		scroll(1000);
		document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
		height += 240;
		resized();
		settle();
		expect(pinned.current).toBe(false);
		expect(element.scrollTop).toBe(1000);
		follow.jumpToEnd();
		settle();
		anchorPosition -= 100;
		scroll(element.scrollTop - 100); // A later layout shift must not inherit the finished drag.
		resized();
		expect(pinned.current).toBe(true);
	});

	it("stops following when a touch moves the view upward", () => {
		const touch = (type: string, y: number) => {
			const event = new Event(type, { bubbles: true });
			Object.defineProperty(event, "touches", { value: [{ clientY: y }] });
			element.dispatchEvent(event);
		};
		touch("touchstart", 100);
		touch("touchmove", 140);
		scroll(1000);
		touch("touchend", 140);
		height += 240;
		resized();
		settle();
		expect(pinned.current).toBe(false);
		expect(element.scrollTop).toBe(1000);
	});

	it.each(["scroll-event", "before-scroll-event"])("keeps browser find/focus navigation in place (%s)", order => {
		height += 240;
		resized(); // A follow frame is already scheduled when browser navigation moves the view.
		element.querySelector("input")!.focus();
		element.scrollTop = 400;
		if (order === "scroll-event") element.dispatchEvent(new Event("scroll", { bubbles: true }));
		settle();
		expect(pinned.current).toBe(false);
		expect(element.scrollTop).toBe(400);
		resized();
		settle();
		expect(element.scrollTop).toBe(400);
	});

	it("releases following before app navigation starts a smooth scroll", () => {
		height += 240;
		resized();
		releaseScrollFollow(element.querySelector("input")!);
		expect(pinned.current).toBe(false);
		settle();
		scroll(400);
		resized();
		settle();
		expect(element.scrollTop).toBe(400);
	});

	it("reconciles an upward scrollbar drag before a delayed scroll event", () => {
		element.dispatchEvent(new MouseEvent("mousedown", { clientX: 305, button: 0, bubbles: true }));
		element.scrollTop = 900;
		document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
		expect(pinned.current).toBe(false);
		resized();
		element.dispatchEvent(new Event("scroll", { bubbles: true }));
		settle();
		expect(element.scrollTop).toBe(900);
	});

	it("preserves upward drag intent when viewport growth could also explain the final movement", () => {
		element.dispatchEvent(new PointerEvent("pointerdown", { clientX: 305, button: 0, pointerType: "mouse", bubbles: true }));
		viewport = 300;
		height = 1640;
		resized();
		element.scrollTop = 1100;
		document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
		expect(pinned.current).toBe(false);
		element.dispatchEvent(new Event("scroll", { bubbles: true }));
		resized();
		settle();
		expect(pinned.current).toBe(false);
		expect(element.scrollTop).toBe(1100);
	});

	it("suspends follow frames throughout a scrollbar drag despite appends and resizes", () => {
		element.dispatchEvent(new PointerEvent("pointerdown", { clientX: 305, button: 0, pointerType: "mouse", bubbles: true }));
		height += 240;
		resized();
		follow.follow();
		follow.snap();
		settle();
		expect(element.scrollTop).toBe(1200);
		element.scrollTop = 900;
		resized();
		follow.follow();
		settle();
		expect(element.scrollTop).toBe(900);
		document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
		element.dispatchEvent(new Event("scroll", { bubbles: true }));
		settle();
		expect(pinned.current).toBe(false);
		expect(element.scrollTop).toBe(900);
	});
});

describe("instant disclosure geometry", () => {
	it("renders both structural boxes at rest and removes them in the closing commit", () => {
		act(() => root.render(createElement(Expand, { open: true, instant: true, id: "question-status", className: "status-content", children: "Question status" })));
		const box = container.querySelector<HTMLElement>("#question-status")!;
		expect(box.style.height).toBe("");
		expect(box.style.opacity).toBe("");
		expect(box.children).toHaveLength(1);
		expect(box.firstElementChild?.className).toBe("status-content");
		expect(box.textContent).toBe("Question status");
		act(() => root.render(createElement(Expand, { open: false, instant: true, children: "Question status" })));
		expect(container.childElementCount).toBe(0);
		expect(box.isConnected).toBe(false);
	});

	it("drops an already animated disclosure synchronously when instant closing is requested", () => {
		act(() => root.render(createElement(Expand, { open: true, children: "Working" })));
		expect(container.textContent).toBe("Working");
		act(() => root.render(createElement(Expand, { open: false, instant: true, children: "Working" })));
		expect(container.childElementCount).toBe(0);
	});
});

function rectAt(top: number, bottom: number, left = 0, right = 300): DOMRect {
	return {
		left,
		right,
		top,
		bottom,
		width: right - left,
		height: bottom - top,
		x: left,
		y: top,
		toJSON() {},
	};
}

describe("binary-search scroll anchor without elementFromPoint", () => {
	it("never invokes document.elementFromPoint across snap, streaming growth, wheel up, collapse, jumpToEnd, and shift", () => {
		const hitSpy = vi.spyOn(document, "elementFromPoint");

		follow.snap();
		height += 180;
		resized();
		settle();

		element.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
		scroll(600);
		expect(pinned.current).toBe(false);

		follow.jumpToEnd();
		settle();
		expect(pinned.current).toBe(true);

		const anchored = element.scrollTop - 100;
		anchorPosition -= 100;
		height += 80;
		element.scrollTop = anchored;
		resized();
		scroll(anchored);
		settle();

		follow.shift(-40);
		expect(hitSpy).not.toHaveBeenCalled();
	});

	it.each(["scroll-first", "resize-first"])("handles multi-row collapse after write() moves past a stale top anchor (%s)", order => {
		const hitSpy = vi.spyOn(document, "elementFromPoint");
		const rowHeights = Array.from({ length: 12 }, () => 120);
		let scrollerEl!: HTMLElement;
		let contentEl!: HTMLDivElement;
		let localPinned!: { current: boolean };
		let localFollow!: ScrollFollow;
		let localViewport = 200;

		function totalHeight(): number {
			return rowHeights.reduce((sum, h) => sum + h, 0);
		}
		function rowOffset(index: number): number {
			let y = 0;
			for (let i = 0; i < index; i++) y += rowHeights[i]!;
			return y;
		}

		function MultiRowProbe() {
			const ref = useRef<HTMLElement>(null);
			const content = useRef<HTMLDivElement>(null);
			localPinned = useRef(true);
			localFollow = useScrollFollow(ref, localPinned, { content });
			useLayoutEffect(() => {
				scrollerEl = ref.current!;
				contentEl = content.current!;
				Object.defineProperties(scrollerEl, {
					scrollHeight: { configurable: true, get: () => totalHeight() },
					clientHeight: { configurable: true, get: () => localViewport },
					clientWidth: { configurable: true, value: 300 },
				});
				vi.spyOn(scrollerEl, "getBoundingClientRect").mockImplementation(() => rectAt(0, localViewport, 0, 310));
				Array.from(contentEl.children).forEach((child, index) => {
					vi.spyOn(child, "getBoundingClientRect").mockImplementation(() => {
						const top = rowOffset(index) - scrollerEl.scrollTop;
						return rectAt(top, top + rowHeights[index]!);
					});
				});
			}, []);
			return createElement(
				"section",
				{ ref, onScroll: localFollow.onScroll },
				createElement(
					"div",
					{ ref: content },
					...rowHeights.map((_, i) => createElement("div", { key: i, "data-row": "" }, createElement("span", null, `Row ${i}`))),
				),
			);
		}

		act(() => root.render(createElement(MultiRowProbe)));
		// Move down to the bottom (around Row 10-11), moving well past Row 0.
		localFollow.snap();
		expect(scrollerEl.scrollTop).toBe(totalHeight() - localViewport);

		// Collapse Row 5 (below Row 0, above Row 10) by 120px while appending 240px below.
		const collapse = 100;
		const append = 240;
		const anchored = scrollerEl.scrollTop - collapse;
		rowHeights[5]! -= collapse;
		rowHeights[11]! += append;
		scrollerEl.scrollTop = anchored;
		if (order === "resize-first") resized();
		scrollerEl.dispatchEvent(new Event("scroll", { bubbles: true }));
		if (order === "scroll-first") resized();
		localFollow.follow();

		expect(localPinned.current).toBe(true);
		settle();
		expect(scrollerEl.scrollTop).toBe(totalHeight() - localViewport);
		expect(hitSpy).not.toHaveBeenCalled();
	});

	it("reuses a still-spanning anchor across eased write() steps and updates when crossing anchor.bottom", () => {
		const rowHeights = Array.from({ length: 20 }, () => 100);
		const rowSpies: ReturnType<typeof vi.spyOn>[] = [];
		let scrollerEl!: HTMLElement;
		let localPinned!: { current: boolean };
		let localFollow!: ScrollFollow;
		const localViewport = 200;

		function totalHeight(): number {
			return rowHeights.reduce((sum, h) => sum + h, 0);
		}
		function rowOffset(index: number): number {
			let y = 0;
			for (let i = 0; i < index; i++) y += rowHeights[i]!;
			return y;
		}

		function FastPathProbe() {
			const ref = useRef<HTMLElement>(null);
			const content = useRef<HTMLDivElement>(null);
			localPinned = useRef(true);
			localFollow = useScrollFollow(ref, localPinned, { content });
			useLayoutEffect(() => {
				scrollerEl = ref.current!;
				Object.defineProperties(scrollerEl, {
					scrollHeight: { configurable: true, get: () => totalHeight() },
					clientHeight: { configurable: true, get: () => localViewport },
					clientWidth: { configurable: true, value: 300 },
				});
				vi.spyOn(scrollerEl, "getBoundingClientRect").mockImplementation(() => rectAt(0, localViewport, 0, 310));
				Array.from(content.current!.children).forEach((child, index) => {
					rowSpies.push(
						vi.spyOn(child, "getBoundingClientRect").mockImplementation(() => {
							const top = rowOffset(index) - scrollerEl.scrollTop;
							return rectAt(top, top + rowHeights[index]!);
						}),
					);
				});
			}, []);
			return createElement(
				"section",
				{ ref, onScroll: localFollow.onScroll },
				createElement("div", { ref: content }, ...rowHeights.map((_, i) => createElement("p", { key: i }, `Row ${i}`))),
			);
		}

		act(() => root.render(createElement(FastPathProbe)));
		// Snap to bottom (1800 -> Row 18 spans [1800, 1900], remaining pinned).
		localFollow.snap();
		expect(scrollerEl.scrollTop).toBe(1800);
		rowSpies.forEach(spy => { spy.mockClear(); });

		// Small growth (30px -> target 1830, eased step stays inside Row 18 [1800, 1900]).
		rowHeights[19]! += 30;
		resized();
		const firstBatch = [...frames.values()];
		frames.clear();
		for (const cb of firstBatch) cb(16);
		// Non-spanning siblings (e.g. rows 0..15) were not re-measured during anchor reuse.
		expect(rowSpies[0]).not.toHaveBeenCalled();
		expect(rowSpies[5]).not.toHaveBeenCalled();

		// Large growth crosses Row 18's bottom; snap updates the anchor to a lower row.
		rowHeights[19]! += 400;
		localFollow.snap();
		expect(scrollerEl.scrollTop).toBe(totalHeight() - localViewport);

		// Collapse Row 18 (now above the new anchor) by 80px and verify pin holds.
		const anchored = scrollerEl.scrollTop - 80;
		rowHeights[18]! -= 80;
		rowHeights[19]! += 160;
		scrollerEl.scrollTop = anchored;
		resized();
		scrollerEl.dispatchEvent(new Event("scroll", { bubbles: true }));
		expect(localPinned.current).toBe(true);
		settle();
		expect(Math.abs(scrollerEl.scrollTop - (totalHeight() - localViewport))).toBeLessThanOrEqual(0.5);
	});

	it.each(["pinned", "unpinned"] as const)("tracks intra-row collapse inside a tall multi-block assistant turn (%s)", mode => {
		const hitSpy = vi.spyOn(document, "elementFromPoint");
		let thinkingHeight = 500;
		let extraBottom = 0;
		const headerHeight = 28;
		const paraCount = 10;
		const paraHeight = 60;
		const localViewport = 300;
		let scrollerEl!: HTMLElement;
		let localPinned!: { current: boolean };
		let localFollow!: ScrollFollow;

		function replyHeight(): number {
			return paraCount * paraHeight + extraBottom;
		}
		function blocksHeight(): number {
			return thinkingHeight + replyHeight();
		}
		function totalHeight(): number {
			return headerHeight + blocksHeight();
		}

		function TallAssistantProbe() {
			const ref = useRef<HTMLElement>(null);
			const content = useRef<HTMLDivElement>(null);
			localPinned = useRef(true);
			localFollow = useScrollFollow(ref, localPinned, { content });
			useLayoutEffect(() => {
				scrollerEl = ref.current!;
				const rootDiv = content.current!;
				const row = rootDiv.firstElementChild!;
				const col = row.firstElementChild!;
				const header = col.children[0]!;
				const headerSpanA = header.children[0]!;
				const headerSpanB = header.children[1]!;
				const blocks = col.children[1]!;
				const thinking = blocks.children[0]!;
				const reply = blocks.children[1]!;
				const trMd = reply.firstElementChild!;

				Object.defineProperties(scrollerEl, {
					scrollHeight: { configurable: true, get: () => totalHeight() },
					clientHeight: { configurable: true, get: () => localViewport },
					clientWidth: { configurable: true, value: 400 },
				});
				vi.spyOn(scrollerEl, "getBoundingClientRect").mockImplementation(() => rectAt(0, localViewport, 0, 410));
				vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => rectAt(-scrollerEl.scrollTop, totalHeight() - scrollerEl.scrollTop));
				vi.spyOn(col, "getBoundingClientRect").mockImplementation(() => rectAt(-scrollerEl.scrollTop, totalHeight() - scrollerEl.scrollTop));
				vi.spyOn(header, "getBoundingClientRect").mockImplementation(() => rectAt(-scrollerEl.scrollTop, headerHeight - scrollerEl.scrollTop));
				vi.spyOn(headerSpanA, "getBoundingClientRect").mockImplementation(() => rectAt(-scrollerEl.scrollTop, headerHeight - scrollerEl.scrollTop, 0, 80));
				vi.spyOn(headerSpanB, "getBoundingClientRect").mockImplementation(() => rectAt(-scrollerEl.scrollTop, headerHeight - scrollerEl.scrollTop, 90, 180));
				vi.spyOn(blocks, "getBoundingClientRect").mockImplementation(() => rectAt(headerHeight - scrollerEl.scrollTop, totalHeight() - scrollerEl.scrollTop));
				vi.spyOn(thinking, "getBoundingClientRect").mockImplementation(() => rectAt(headerHeight - scrollerEl.scrollTop, headerHeight + thinkingHeight - scrollerEl.scrollTop));
				vi.spyOn(reply, "getBoundingClientRect").mockImplementation(() => rectAt(headerHeight + thinkingHeight - scrollerEl.scrollTop, totalHeight() - scrollerEl.scrollTop));
				vi.spyOn(trMd, "getBoundingClientRect").mockImplementation(() => rectAt(headerHeight + thinkingHeight - scrollerEl.scrollTop, totalHeight() - scrollerEl.scrollTop));
				Array.from(trMd.children).forEach((p, idx) => {
					vi.spyOn(p, "getBoundingClientRect").mockImplementation(() => {
						const start = headerHeight + thinkingHeight + idx * paraHeight;
						const end = start + paraHeight + (idx === paraCount - 1 ? extraBottom : 0);
						return rectAt(start - scrollerEl.scrollTop, end - scrollerEl.scrollTop);
					});
				});
			}, []);
			return createElement(
				"section",
				{ ref, onScroll: localFollow.onScroll },
				createElement(
					"div",
					{ ref: content },
					createElement(
						"div",
						{ "data-row": "" },
						createElement(
							"div",
							{ className: "flex flex-col gap-2" },
							createElement("div", { className: "flex items-center gap-2" }, createElement("span", null, "Model"), createElement("span", null, "12:00")),
							createElement(
								"div",
								{ className: "flex flex-col" },
								createElement("div", { className: "thinking" }, createElement("button", null, "Thinking")),
								createElement(
									"div",
									{ className: "reply" },
									createElement("div", { className: "tr-md" }, ...Array.from({ length: paraCount }, (_, i) => createElement("p", { key: i }, `Paragraph ${i}`))),
								),
							),
						),
					),
				),
			);
		}

		act(() => root.render(createElement(TallAssistantProbe)));
		if (mode === "unpinned") {
			// Place bounds.top inside Paragraph 4 (528 + 240 = 768) while unpinned.
			scrollerEl.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
			scrollerEl.scrollTop = 780;
			scrollerEl.dispatchEvent(new Event("scroll", { bubbles: true }));
			expect(localPinned.current).toBe(false);
		} else {
			// Bottom is 1128 - 300 = 828, placing bounds.top inside Paragraph 5 (528 + 300 = 828).
			localFollow.snap();
			expect(scrollerEl.scrollTop).toBe(totalHeight() - localViewport);
		}

		// Collapse thinking by 450px (row.top and blocks.top stay identical; reply + paragraphs shift -450px).
		const collapse = 450;
		const anchored = scrollerEl.scrollTop - collapse;
		thinkingHeight -= collapse;
		if (mode === "pinned") extraBottom += 180;
		scrollerEl.scrollTop = anchored;
		resized();
		scrollerEl.dispatchEvent(new Event("scroll", { bubbles: true }));
		localFollow.follow();

		if (mode === "pinned") {
			expect(localPinned.current).toBe(true);
			settle();
			expect(Math.abs(scrollerEl.scrollTop - (totalHeight() - localViewport))).toBeLessThanOrEqual(0.5);
		} else {
			expect(localPinned.current).toBe(false);
			settle();
			expect(scrollerEl.scrollTop).toBe(anchored);
		}
		expect(hitSpy).not.toHaveBeenCalled();
	});

	it("skips display:none / zero-height children and handles non-data-row siblings without breaking binary search", () => {
		const hitSpy = vi.spyOn(document, "elementFromPoint");
		let rowTops = [0, 0, 40, 240, 0, 440, 640, 0];
		const rowHeights = [40, 0, 200, 200, 0, 200, 200, 0];
		let total = 840;
		const localViewport = 200;
		let scrollerEl!: HTMLElement;
		let localPinned!: { current: boolean };
		let localFollow!: ScrollFollow;

		function MixedChildrenProbe() {
			const ref = useRef<HTMLElement>(null);
			const content = useRef<HTMLDivElement>(null);
			localPinned = useRef(true);
			localFollow = useScrollFollow(ref, localPinned, { content });
			useLayoutEffect(() => {
				scrollerEl = ref.current!;
				Object.defineProperties(scrollerEl, {
					scrollHeight: { configurable: true, get: () => total },
					clientHeight: { configurable: true, get: () => localViewport },
					clientWidth: { configurable: true, value: 300 },
				});
				vi.spyOn(scrollerEl, "getBoundingClientRect").mockImplementation(() => rectAt(48, 48 + localViewport, 0, 310));
				Array.from(content.current!.children).forEach((child, index) => {
					vi.spyOn(child, "getBoundingClientRect").mockImplementation(() => {
						const h = rowHeights[index]!;
						if (h === 0) return rectAt(0, 0, 0, 0);
						const top = 48 + rowTops[index]! - scrollerEl.scrollTop;
						return rectAt(top, top + h);
					});
				});
			}, []);
			return createElement(
				"section",
				{ ref, onScroll: localFollow.onScroll },
				createElement(
					"div",
					{ ref: content },
					createElement("button", { type: "button" }, "Show earlier"),
					createElement("div", { style: { display: "none" } }),
					createElement("div", { className: "notice-run" }, "Notice"),
					createElement("div", { "data-row": "" }, "Row 1"),
					createElement("div", { style: { display: "none" } }),
					createElement("div", { "data-row": "" }, "Row 2"),
					createElement("div", { "data-row": "" }, "Row 3"),
					createElement("div", { style: { display: "none" } }),
				),
			);
		}

		act(() => root.render(createElement(MixedChildrenProbe)));
		localFollow.snap();
		expect(scrollerEl.scrollTop).toBe(640);

		// Collapse Notice above view by 80px and grow Row 3 below by 140px.
		rowTops = [0, 0, 40, 160, 0, 360, 560, 0];
		rowHeights[2] = 120;
		rowHeights[6] = 340;
		total = 900;
		scrollerEl.scrollTop = 560;
		resized();
		scrollerEl.dispatchEvent(new Event("scroll", { bubbles: true }));
		localFollow.follow();

		expect(localPinned.current).toBe(true);
		settle();
		expect(scrollerEl.scrollTop).toBe(total - localViewport);
		expect(hitSpy).not.toHaveBeenCalled();
	});

	it("stops descent on horizontal flex containers and overlapping absolute overlays", () => {
		let scrollerEl!: HTMLElement;
		let localPinned!: { current: boolean };
		let localFollow!: ScrollFollow;
		let total = 500;
		const localViewport = 200;

		function OverlayProbe() {
			const ref = useRef<HTMLElement>(null);
			const content = useRef<HTMLDivElement>(null);
			localPinned = useRef(true);
			localFollow = useScrollFollow(ref, localPinned, { content });
			useLayoutEffect(() => {
				scrollerEl = ref.current!;
				const rootDiv = content.current!;
				const horizontalRow = rootDiv.children[0]!;
				const overlayRow = rootDiv.children[1]!;

				Object.defineProperties(scrollerEl, {
					scrollHeight: { configurable: true, get: () => total },
					clientHeight: { configurable: true, get: () => localViewport },
					clientWidth: { configurable: true, value: 300 },
				});
				vi.spyOn(scrollerEl, "getBoundingClientRect").mockImplementation(() => rectAt(0, localViewport, 0, 310));
				vi.spyOn(horizontalRow, "getBoundingClientRect").mockImplementation(() => rectAt(-scrollerEl.scrollTop, 200 - scrollerEl.scrollTop));
				vi.spyOn(horizontalRow.children[0]!, "getBoundingClientRect").mockImplementation(() => rectAt(-scrollerEl.scrollTop, 28 - scrollerEl.scrollTop, 0, 100));
				vi.spyOn(horizontalRow.children[1]!, "getBoundingClientRect").mockImplementation(() => rectAt(-scrollerEl.scrollTop, 28 - scrollerEl.scrollTop, 110, 220));

				vi.spyOn(overlayRow, "getBoundingClientRect").mockImplementation(() => rectAt(200 - scrollerEl.scrollTop, total - scrollerEl.scrollTop));
				// Absolute overlay child overlaps normal child vertically.
				vi.spyOn(overlayRow.children[0]!, "getBoundingClientRect").mockImplementation(() => rectAt(216 - scrollerEl.scrollTop, 240 - scrollerEl.scrollTop, 250, 290));
				vi.spyOn(overlayRow.children[1]!, "getBoundingClientRect").mockImplementation(() => rectAt(200 - scrollerEl.scrollTop, total - scrollerEl.scrollTop, 0, 300));
			}, []);
			return createElement(
				"section",
				{ ref, onScroll: localFollow.onScroll },
				createElement(
					"div",
					{ ref: content },
					createElement("div", null, createElement("div", null, "Left"), createElement("div", null, "Right")),
					createElement("div", null, createElement("div", { className: "absolute" }, "Close"), createElement("div", null, "Body")),
				),
			);
		}

		act(() => root.render(createElement(OverlayProbe)));
		localFollow.snap();
		expect(scrollerEl.scrollTop).toBe(300);

		total = 620;
		resized();
		settle();
		expect(localPinned.current).toBe(true);
		expect(scrollerEl.scrollTop).toBe(420);
	});

	it("handles empty content, disconnected anchors, and omitted content refs without throwing", () => {
		let scrollerEl!: HTMLElement;
		let contentEl!: HTMLDivElement;
		let localPinned!: { current: boolean };
		let localFollow!: ScrollFollow;
		let total = 400;

		function DisconnectedProbe({ withContent = true }: { withContent?: boolean }) {
			const ref = useRef<HTMLElement>(null);
			const content = useRef<HTMLDivElement>(null);
			localPinned = useRef(true);
			localFollow = useScrollFollow(ref, localPinned, withContent ? { content } : {});
			useLayoutEffect(() => {
				scrollerEl = ref.current!;
				contentEl = content.current!;
				Object.defineProperties(scrollerEl, {
					scrollHeight: { configurable: true, get: () => total },
					clientHeight: { configurable: true, value: 200 },
					clientWidth: { configurable: true, value: 300 },
				});
				vi.spyOn(scrollerEl, "getBoundingClientRect").mockReturnValue(rectAt(0, 200, 0, 310));
				if (contentEl.firstElementChild) {
					vi.spyOn(contentEl.firstElementChild, "getBoundingClientRect").mockImplementation(() => rectAt(-scrollerEl.scrollTop, total - scrollerEl.scrollTop));
				}
			}, []);
			return createElement(
				"section",
				{ ref, onScroll: localFollow.onScroll },
				createElement("div", { ref: content }),
			);
		}

		act(() => root.render(createElement(DisconnectedProbe, { withContent: true })));
		const transient = document.createElement("div");
		transient.textContent = "Transient row";
		vi.spyOn(transient, "getBoundingClientRect").mockImplementation(() => rectAt(-scrollerEl.scrollTop, total - scrollerEl.scrollTop));
		contentEl.append(transient);
		expect(() => localFollow.snap()).not.toThrow();
		// Disconnect the anchored row before reconcile runs.
		transient.remove();
		total = 500;
		expect(() => {
			resized();
			scrollerEl.dispatchEvent(new Event("scroll", { bubbles: true }));
			settle();
		}).not.toThrow();
		expect(Math.abs(scrollerEl.scrollTop - 300)).toBeLessThanOrEqual(0.5);

		act(() => root.render(createElement(DisconnectedProbe, { withContent: false })));
		total = 600;
		expect(() => {
			localFollow.snap();
			resized();
			settle();
		}).not.toThrow();
	});

	it("refreshes a grown container anchor on snap() after paused tab return so intra-row collapse keeps pinned true", () => {
		let thinkingHeight = 500;
		let extraBottom = 0;
		let expanded = false;
		const paraCount = 10;
		const paraHeight = 60;
		const localViewport = 250;
		let scrollerEl!: HTMLElement;
		let trMdEl!: HTMLDivElement;
		let localPinned!: { current: boolean };
		let localFollow!: ScrollFollow;

		function totalHeight(): number {
			return expanded ? thinkingHeight + paraCount * paraHeight + extraBottom : 300;
		}

		function TabReturnProbe({ paused }: { paused: boolean }) {
			const ref = useRef<HTMLElement>(null);
			const content = useRef<HTMLDivElement>(null);
			localPinned = useRef(true);
			localFollow = useScrollFollow(ref, localPinned, { content, paused });
			useLayoutEffect(() => {
				scrollerEl = ref.current!;
				trMdEl = content.current!.firstElementChild as HTMLDivElement;
				Object.defineProperties(scrollerEl, {
					scrollHeight: { configurable: true, get: () => totalHeight() },
					clientHeight: { configurable: true, get: () => localViewport },
					clientWidth: { configurable: true, value: 400 },
				});
				vi.spyOn(scrollerEl, "getBoundingClientRect").mockImplementation(() => rectAt(0, localViewport, 0, 410));
				vi.spyOn(trMdEl, "getBoundingClientRect").mockImplementation(() => rectAt(-scrollerEl.scrollTop, totalHeight() - scrollerEl.scrollTop));
			}, []);
			return createElement(
				"section",
				{ ref, onScroll: localFollow.onScroll },
				createElement("div", { ref: content }, createElement("div", { className: "tr-md" })),
			);
		}

		// Step 1: Mount unpaused with empty <div class="tr-md"> (height 300); snap captures tr-md as anchor.
		act(() => root.render(createElement(TabReturnProbe, { paused: false })));
		expect(scrollerEl.scrollTop).toBe(50);

		// Step 2: Pause tab (backgrounded).
		act(() => root.render(createElement(TabReturnProbe, { paused: true })));

		// Step 3: Append Thinking (500px) + 10 <p> blocks (60px each) inside tr-md.
		expanded = true;
		const thinking = document.createElement("div");
		vi.spyOn(thinking, "getBoundingClientRect").mockImplementation(() => rectAt(-scrollerEl.scrollTop, thinkingHeight - scrollerEl.scrollTop));
		trMdEl.append(thinking);
		for (let i = 0; i < paraCount; i++) {
			const p = document.createElement("p");
			p.textContent = `Paragraph ${i}`;
			vi.spyOn(p, "getBoundingClientRect").mockImplementation(() => {
				const start = thinkingHeight + i * paraHeight;
				const end = start + paraHeight + (i === paraCount - 1 ? extraBottom : 0);
				return rectAt(start - scrollerEl.scrollTop, end - scrollerEl.scrollTop);
			});
			trMdEl.append(p);
		}

		// Step 4: Return to tab (paused: false triggers api.snap() -> scrollTop 850 inside P5).
		act(() => root.render(createElement(TabReturnProbe, { paused: false })));
		expect(scrollerEl.scrollTop).toBe(850);

		// Step 5: Collapse Thinking by 400px while appending 200px below (new bottom 650); browser shifts scrollTop 850 -> 450.
		thinkingHeight -= 400;
		extraBottom += 200;
		scrollerEl.scrollTop = 450;
		resized();
		scrollerEl.dispatchEvent(new Event("scroll", { bubbles: true }));
		localFollow.follow();
		settle();

		expect(localPinned.current).toBe(true);
		expect(Math.abs(scrollerEl.scrollTop - (totalHeight() - localViewport))).toBeLessThanOrEqual(0.5);
	});

	it("refreshes a grown container anchor on jumpToEnd() so a subsequent intra-row collapse stays pinned", () => {
		let thinkingHeight = 500;
		let expanded = false;
		const paraCount = 10;
		const paraHeight = 60;
		const localViewport = 250;
		let scrollerEl!: HTMLElement;
		let trMdEl!: HTMLDivElement;
		let localPinned!: { current: boolean };
		let localFollow!: ScrollFollow;

		function totalHeight(): number {
			return expanded ? thinkingHeight + paraCount * paraHeight : 300;
		}

		function JumpProbe() {
			const ref = useRef<HTMLElement>(null);
			const content = useRef<HTMLDivElement>(null);
			localPinned = useRef(true);
			localFollow = useScrollFollow(ref, localPinned, { content });
			useLayoutEffect(() => {
				scrollerEl = ref.current!;
				trMdEl = content.current!.firstElementChild as HTMLDivElement;
				Object.defineProperties(scrollerEl, {
					scrollHeight: { configurable: true, get: () => totalHeight() },
					clientHeight: { configurable: true, get: () => localViewport },
					clientWidth: { configurable: true, value: 400 },
				});
				vi.spyOn(scrollerEl, "getBoundingClientRect").mockImplementation(() => rectAt(0, localViewport, 0, 410));
				vi.spyOn(trMdEl, "getBoundingClientRect").mockImplementation(() => rectAt(-scrollerEl.scrollTop, totalHeight() - scrollerEl.scrollTop));
			}, []);
			return createElement(
				"section",
				{ ref, onScroll: localFollow.onScroll },
				createElement("div", { ref: content }, createElement("div", { className: "tr-md" })),
			);
		}

		act(() => root.render(createElement(JumpProbe)));
		localFollow.snap();
		// Unpin at top while container is empty (anchor is tr-md).
		scrollerEl.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
		scrollerEl.scrollTop = 0;
		scrollerEl.dispatchEvent(new Event("scroll", { bubbles: true }));
		expect(localPinned.current).toBe(false);

		// Grow tr-md with Thinking + 10 paragraphs while unpinned.
		expanded = true;
		const thinking = document.createElement("div");
		vi.spyOn(thinking, "getBoundingClientRect").mockImplementation(() => rectAt(-scrollerEl.scrollTop, thinkingHeight - scrollerEl.scrollTop));
		trMdEl.append(thinking);
		for (let i = 0; i < paraCount; i++) {
			const p = document.createElement("p");
			p.textContent = `Paragraph ${i}`;
			vi.spyOn(p, "getBoundingClientRect").mockImplementation(() => {
				const start = thinkingHeight + i * paraHeight;
				return rectAt(start - scrollerEl.scrollTop, start + paraHeight - scrollerEl.scrollTop);
			});
			trMdEl.append(p);
		}

		// jumpToEnd() jumps down past JUMP_GLIDE_PX and must refresh the anchor into the leaf paragraph.
		localFollow.jumpToEnd();
		settle();
		expect(localPinned.current).toBe(true);
		expect(scrollerEl.scrollTop).toBe(850);

		// Collapse Thinking by 400px; browser shifts scrollTop 850 -> 450.
		thinkingHeight -= 400;
		scrollerEl.scrollTop = 450;
		resized();
		scrollerEl.dispatchEvent(new Event("scroll", { bubbles: true }));
		localFollow.follow();
		settle();

		expect(localPinned.current).toBe(true);
		expect(scrollerEl.scrollTop).toBe(450);
	});

	it("does not select an absolute top-corner overlay inside a 3-child card as the scroll anchor", () => {
		let scrollerEl!: HTMLElement;
		let localPinned!: { current: boolean };
		let localFollow!: ScrollFollow;
		let overlayOffset = 16;
		const localViewport = 200;
		const total = 224;

		function CardOverlayProbe() {
			const ref = useRef<HTMLElement>(null);
			const content = useRef<HTMLDivElement>(null);
			localPinned = useRef(true);
			localFollow = useScrollFollow(ref, localPinned, { content });
			useLayoutEffect(() => {
				scrollerEl = ref.current!;
				const card = content.current!.firstElementChild!;
				const cornerMenu = card.children[0]!;
				const heading = card.children[1]!;
				const footer = card.children[2]!;

				Object.defineProperties(scrollerEl, {
					scrollHeight: { configurable: true, value: total },
					clientHeight: { configurable: true, value: localViewport },
					clientWidth: { configurable: true, value: 300 },
				});
				vi.spyOn(scrollerEl, "getBoundingClientRect").mockImplementation(() => rectAt(0, localViewport, 0, 310));
				vi.spyOn(card, "getBoundingClientRect").mockImplementation(() => rectAt(-scrollerEl.scrollTop, total - scrollerEl.scrollTop));
				// Child 0: absolute top-right menu (16..48) overlapping Child 1 vertically.
				vi.spyOn(cornerMenu, "getBoundingClientRect").mockImplementation(() => rectAt(overlayOffset - scrollerEl.scrollTop, overlayOffset + 32 - scrollerEl.scrollTop, 250, 290));
				// Child 1: heading (0..150).
				vi.spyOn(heading, "getBoundingClientRect").mockImplementation(() => rectAt(-scrollerEl.scrollTop, 150 - scrollerEl.scrollTop, 0, 300));
				// Child 2: footer (150..224).
				vi.spyOn(footer, "getBoundingClientRect").mockImplementation(() => rectAt(150 - scrollerEl.scrollTop, total - scrollerEl.scrollTop, 0, 300));
			}, []);
			return createElement(
				"section",
				{ ref, onScroll: localFollow.onScroll },
				createElement(
					"div",
					{ ref: content },
					createElement(
						"div",
						{ className: "relative" },
						createElement("div", { className: "absolute top-4 right-3" }, "Menu"),
						createElement("div", null, "Question heading"),
						createElement("div", null, "Question footer"),
					),
				),
			);
		}

		act(() => root.render(createElement(CardOverlayProbe)));
		// Snap lands at scrollTop = 24, where cornerMenu (16..48) spans bounds.top (0) while overlapping heading (0..150).
		localFollow.snap();
		expect(scrollerEl.scrollTop).toBe(24);
		expect(localPinned.current).toBe(true);

		// Reposition ONLY the corner menu upward while the user scrolls up to 0 (card itself did not move).
		// If the corner menu had been chosen as anchor, reconcile would attribute scrollTop 24 -> 0 to layout
		// and falsely stay pinned. Because descent stopped on the card, the upward scroll unpins cleanly.
		overlayOffset = -100;
		scrollerEl.scrollTop = 0;
		scrollerEl.dispatchEvent(new Event("scroll", { bubbles: true }));
		expect(localPinned.current).toBe(false);
	});
});
