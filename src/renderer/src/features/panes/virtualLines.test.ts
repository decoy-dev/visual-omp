import { describe, expect, it } from "vitest";
import { computeVirtualLineRange, DEFAULT_LINE_HEIGHT } from "./virtualLines";

describe("computeVirtualLineRange", () => {
	it("bypasses virtualization below the line threshold or with zero viewport height", () => {
		expect(
			computeVirtualLineRange({ count: 150, scrollTop: 500, viewportHeight: 400, contentOffsetTop: 0, threshold: 200 }),
		).toEqual({ virtualized: false, start: 0, end: 150, topPx: 0, bottomPx: 0 });

		expect(
			computeVirtualLineRange({ count: 1000, scrollTop: 0, viewportHeight: 0, contentOffsetTop: 0, threshold: 200 }),
		).toEqual({ virtualized: false, start: 0, end: 1000, topPx: 0, bottomPx: 0 });

		expect(
			computeVirtualLineRange({ count: 1000, scrollTop: 5000, viewportHeight: 400, contentOffsetTop: 0, threshold: 200, disabled: true }),
		).toEqual({ virtualized: false, start: 0, end: 1000, topPx: 0, bottomPx: 0 });
	});

	it("computes clamped start/end and exact top/bottom spacer heights across scroll positions", () => {
		const count = 2000;
		const viewportHeight = 400; // 20 lines
		const top = computeVirtualLineRange({
			count,
			scrollTop: 0,
			viewportHeight,
			contentOffsetTop: 0,
			lineHeight: DEFAULT_LINE_HEIGHT,
			overscan: 40,
			threshold: 200,
		});
		expect(top).toEqual({
			virtualized: true,
			start: 0,
			end: 60,
			topPx: 0,
			bottomPx: (2000 - 60) * 20,
		});

		const mid = computeVirtualLineRange({
			count,
			scrollTop: 20_000, // line 1000
			viewportHeight,
			contentOffsetTop: 1000, // section starts 1000px down
			lineHeight: DEFAULT_LINE_HEIGHT,
			overscan: 40,
			threshold: 200,
		});
		// relativeTop = 19_000 -> line 950; relativeBottom = 19_400 -> line 970
		expect(mid).toEqual({
			virtualized: true,
			start: 910,
			end: 1010,
			topPx: 910 * 20,
			bottomPx: (2000 - 1010) * 20,
		});

		const bottom = computeVirtualLineRange({
			count,
			scrollTop: 2000 * 20 - viewportHeight,
			viewportHeight,
			contentOffsetTop: 0,
			lineHeight: DEFAULT_LINE_HEIGHT,
			overscan: 40,
			threshold: 200,
		});
		expect(bottom).toEqual({
			virtualized: true,
			start: 1940,
			end: 2000,
			topPx: 1940 * 20,
			bottomPx: 0,
		});
	});
});
