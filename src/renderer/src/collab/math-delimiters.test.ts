import { describe, expect, it } from "vitest";
import { MathBlockScan, MathSpans, mathBlockAt, mathCloserEnd, mathSpanAt } from "./math-delimiters";

describe("v19.4.11 MathSpans and MathBlockScan", () => {
	it("matches mathSpanAt on normal math and currency text", () => {
		const src = "Inline $x^2 + y^2$ and \\(a+b\\) and $5 or $10.";
		const spans = new MathSpans(src);
		for (let at = 0; at < src.length; at++) {
			expect(spans.spanAt(at)).toEqual(mathSpanAt(src, at));
		}
	});

	it("scans 50 KB adversarial repeated-$ and unclosed backslash-paren strings in linear time", () => {
		const adversarial = ["$1".repeat(25_500), "", "\\(x ".repeat(13_000)].join("\n");
		const start = performance.now();
		const spans = new MathSpans(adversarial);
		let found = 0;
		for (let at = 0; at < adversarial.length; at++) {
			const c = adversarial.charCodeAt(at);
			if ((c === 0x24 || c === 0x5c) && spans.spanAt(at)) found++;
		}
		const blockScan = new MathBlockScan(adversarial);
		expect(blockScan.at(0)).toBeUndefined();
		const elapsedMs = performance.now() - start;
		expect(found).toBe(0);
		expect(elapsedMs).toBeLessThan(500);
	});

	it("matches mathBlockAt on own-line blocks and unclosed adversarial openers", () => {
		const src = "$$\nx^2\n$$\n\n$$\nunclosed";
		const scan = new MathBlockScan(src);
		expect(scan.at(0)).toEqual(mathBlockAt(src));
		expect(scan.at(12)).toBeUndefined();
	});

	it("supports v19.6.1 mathCloserEnd, rejects wordy dollar pairs, and ignores ${a}-${b} interpolations", () => {
		expect(mathCloserEnd("$x+1$ trailing", 0)).toBe(5);
		expect(mathCloserEnd("$unclosed", 0)).toBeUndefined();
		expect(mathSpanAt("$$ig, and on$$", 0)).toBeUndefined();
		expect(mathSpanAt("${a}-${b}", 0)).toBeUndefined();
	});
});
