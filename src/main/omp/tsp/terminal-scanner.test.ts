import { describe, expect, it } from "vitest";
import { DA1_REPLY, DSR_CURSOR_REPLY, DSR_STATUS_REPLY, MAX_OSC_7501_BYTES, TerminalScanner } from "./terminal-scanner";

function createHarness() {
	const osc: string[] = [];
	const replies: string[] = [];
	const scanner = new TerminalScanner({
		onOsc7501: body => osc.push(body),
		onTerminalReply: reply => replies.push(reply),
	});
	return { scanner, osc, replies };
}

describe("TerminalScanner", () => {
	it("parses BEL and ST terminated OSC 7501 frames including multi-chunk splits", () => {
		const { scanner, osc, replies } = createHarness();
		scanner.push(Buffer.from("\x1b]750"));
		scanner.push(Buffer.from("1;app=omp:state=wor"));
		scanner.push(Buffer.from("king:msg=SGVsbG8=\x07"));
		scanner.push(Buffer.from("\x1b]7501;app=omp:state=clear\x1b"));
		scanner.push(Buffer.from("\\"));
		expect(osc).toEqual([
			"app=omp:state=working:msg=SGVsbG8=",
			"app=omp:state=clear",
		]);
		expect(replies).toEqual([]);
	});

	it("handles 1-byte-at-a-time chunk splits for OSC 7501 and CSI probes", () => {
		const { scanner, osc, replies } = createHarness();
		const stream = Buffer.from("noise\x1b]7501;state=idle:app=omp\x1b\\text\x1b[c\x1b[0c\x1b[6n\x1b[5n\x1b]7501;state=clear\x07");
		for (let i = 0; i < stream.length; i++) {
			scanner.push(stream.subarray(i, i + 1));
		}
		expect(osc).toEqual(["state=idle:app=omp", "state=clear"]);
		expect(replies).toEqual([DA1_REPLY, DA1_REPLY, DSR_CURSOR_REPLY, DSR_STATUS_REPLY]);
	});

	it("ignores non-7501 OSC sequences even when they contain CSI-like text", () => {
		const { scanner, osc, replies } = createHarness();
		scanner.push("\x1b]0;title with [c and [6n\x07\x1b]1337;SetUserVar=foo=bar\x1b\\\x1b]11;?\x07\x1b[c");
		expect(osc).toEqual([]);
		expect(replies).toEqual([DA1_REPLY]);
	});

	it("does not emit replies for unrelated or private CSI sequences", () => {
		const { scanner, replies } = createHarness();
		scanner.push("\x1b[?c\x1b[>c\x1b[1c\x1b[?6n\x1b[1;6n\x1b[22;2t\x1b[>4;2m\x1b[?25h");
		expect(replies).toEqual([]);
	});

	it("bounds OSC 7501 buffer growth on oversized payloads and recovers cleanly", () => {
		const { scanner, osc, replies } = createHarness();
		scanner.push("\x1b]7501;");
		scanner.push("a".repeat(MAX_OSC_7501_BYTES + 128));
		scanner.push("\x07");
		scanner.push("\x1b]7501;app=omp:state=working\x07\x1b[6n");
		expect(osc).toEqual(["app=omp:state=working"]);
		expect(replies).toEqual([DSR_CURSOR_REPLY]);
	});

	it("accepts an OSC 7501 body at the exact maximum byte bound", () => {
		const { scanner, osc } = createHarness();
		const body = "a".repeat(MAX_OSC_7501_BYTES);
		scanner.push(`\x1b]7501;${body}\x07`);
		expect(osc).toEqual([body]);
	});

	it("recovers when an incomplete OSC 7501 or CSI sequence is interrupted by a fresh ESC or CAN", () => {
		const { scanner, osc, replies } = createHarness();
		scanner.push("\x1b]7501;app=omp:state=half\x1b[c");
		scanner.push("\x1b[999\x18\x1b]7501;app=omp:state=done\x07");
		scanner.push("\x1b]7501;partial\x1b]7501;app=omp:state=idle\x1b\\");
		expect(replies).toEqual([DA1_REPLY]);
		expect(osc).toEqual(["app=omp:state=done", "app=omp:state=idle"]);
	});

	it("ignores UTF-8 multi-byte sequences around escape frames", () => {
		const { scanner, osc, replies } = createHarness();
		scanner.push(Buffer.from("café 日本語 \x1b]7501;app=omp:state=working\x07 🚀 \x1b[5n"));
		expect(osc).toEqual(["app=omp:state=working"]);
		expect(replies).toEqual([DSR_STATUS_REPLY]);
	});
});
