// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/ui", () => ({
	cn: (...parts: Array<string | undefined | false>) => parts.filter(Boolean).join(" "),
	useMotionReduced: () => false,
}));

import { PingField } from "./PingField";

describe("PingField idle rAF pause (A-45)", () => {
	let root: Root;
	let container: HTMLDivElement;
	let clearRectCount = 0;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
		Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
		clearRectCount = 0;

		vi.spyOn(document, "hasFocus").mockReturnValue(true);
		vi.spyOn(window, "getComputedStyle").mockImplementation(
			() => ({ getPropertyValue: () => "#445566" }) as unknown as CSSStyleDeclaration,
		);
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
			return {
				canvas: this,
				clearRect: () => {
					if (this.width > 1 && this.height > 1) clearRectCount++;
				},
				fillRect: vi.fn(),
				beginPath: vi.fn(),
				arc: vi.fn(),
				fill: vi.fn(),
				setTransform: vi.fn(),
				getImageData: () => ({ data: new Uint8ClampedArray([68, 85, 102, 255]) }),
				fillStyle: "#000",
				globalAlpha: 1,
			} as unknown as CanvasRenderingContext2D;
		});

		class ResizeObserverMock {
			observe() {}
			disconnect() {}
		}
		class IntersectionObserverMock {
			observe() {}
			disconnect() {}
		}
		vi.stubGlobal("ResizeObserver", ResizeObserverMock);
		vi.stubGlobal("IntersectionObserver", IntersectionObserverMock);

		let nextRafId = 1;
		const rafTimers = new Map<number, ReturnType<typeof setTimeout>>();
		vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
			const id = nextRafId++;
			rafTimers.set(
				id,
				setTimeout(() => {
					rafTimers.delete(id);
					cb(performance.now());
				}, 16),
			);
			return id;
		});
		vi.stubGlobal("cancelAnimationFrame", (id: number) => {
			const timer = rafTimers.get(id);
			if (timer) {
				clearTimeout(timer);
				rafTimers.delete(id);
			}
		});

		container = document.createElement("div");
		Object.defineProperty(container, "clientWidth", { value: 800, configurable: true });
		Object.defineProperty(container, "clientHeight", { value: 600, configurable: true });
		document.body.append(container);
		root = createRoot(container);
	});

	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it("pauses rAF redraws during the inter-ping gap, wakes for the next ping, and cleans up on unmount", async () => {
		// Suppress random echo ping and pick a deterministic 6 s gap so timing is exact.
		vi.spyOn(Math, "random").mockReturnValue(0.9);

		await act(async () => {
			root.render(createElement(PingField));
		});

		// One initial still frame at t = 0, then 0 extra frames during the 1.1 s delay before the first ping.
		expect(clearRectCount).toBe(1);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1_100);
		});
		expect(clearRectCount).toBe(1);

		// First ping fires at 1.2 s and sweeps out across ~2.5 s; advance to 4.2 s so it has settled.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(3_100);
		});
		const drawsAfterFirstPing = clearRectCount;
		expect(drawsAfterFirstPing).toBeGreaterThan(20);

		// Idle gap (1.5 s well before next ping at 1.2 + 9.6 = 10.8 s): zero redraws.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1_500);
		});
		expect(clearRectCount).toBe(drawsAfterFirstPing);

		// Advance past nextPingAt (around 10.8 s total; currently at 5.7 s -> +6 s): wakes and sweeps again.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(6_000);
		});
		expect(clearRectCount).toBeGreaterThan(drawsAfterFirstPing + 10);

		// Unmounting stops all timers and rAF callbacks cleanly.
		await act(async () => {
			root.unmount();
		});
		const drawsAtUnmount = clearRectCount;
		await act(async () => {
			await vi.advanceTimersByTimeAsync(15_000);
		});
		expect(clearRectCount).toBe(drawsAtUnmount);
	});
});
