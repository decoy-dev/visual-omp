import { describe, expect, it } from "vitest";
import { stripAnsi } from "./ansi";

describe("stripAnsi", () => {
	it("strips CSI SGR and cursor escapes", () => {
		expect(stripAnsi("\x1b[31mred\x1b[0m \x1b[2Ktext\x1b[1;34m!\x1b[0m")).toBe("red text!");
	});

	it("strips BEL-terminated and ST-terminated OSC hyperlinks and titles", () => {
		expect(stripAnsi("\x1b]0;Window Title\x07ok")).toBe("ok");
		expect(stripAnsi("\x1b]8;;https://example.test\x1b\\link\x1b]8;;\x1b\\")).toBe("link");
	});

	it("handles mixed CSI and OSC sequences in multiline output", () => {
		const raw = "\x1b[32mPASS\x1b[0m \x1b]8;;file:///a.ts\x07a.ts\x1b]8;;\x07\n\x1b[33mWARN\x1b[39m \x1b]1337;SetMark\x1b\\done";
		expect(stripAnsi(raw)).toBe("PASS a.ts\nWARN done");
	});
});
