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

	it("tracks cumulative variable rowHeights for wrapped lines and inline diff comments", () => {
		const count = 400;
		const rowHeights = Array.from({ length: count }, (_, i) => (i === 50 ? 120 : i % 10 === 0 ? 60 : 20));
		// Row 0..49 sum: 5 wrapped rows at 60px (0,10,20,30,40) + 45 rows at 20px = 300 + 900 = 1200px.
		// Row 50 is an inline comment block of 120px, spanning [1200, 1320).
		const mid = computeVirtualLineRange({
			count,
			scrollTop: 1250,
			viewportHeight: 200,
			contentOffsetTop: 0,
			lineHeight: DEFAULT_LINE_HEIGHT,
			overscan: 5,
			threshold: 200,
			rowHeights,
		});
		// Visible range covers [1250, 1450): row 50 [1200..1320) through row 56 [1420..1440) and row 57 [1440..1460) -> firstVisible = 50, lastVisible = 58.
		expect(mid.virtualized).toBe(true);
		expect(mid.start).toBe(45);
		expect(mid.end).toBe(63);
		// Exact sum of rowHeights[0..44] = 5*60 + 40*20 = 1100.
		const expectedTop = rowHeights.slice(0, mid.start).reduce((a, b) => a + b, 0);
		const expectedBottom = rowHeights.slice(mid.end).reduce((a, b) => a + b, 0);
		expect(mid.topPx).toBe(expectedTop);
		expect(mid.bottomPx).toBe(expectedBottom);
	});
});
