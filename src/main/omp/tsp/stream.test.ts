import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { encodeTspJson, encodeTspMessage } from "./encode";
import { TspStream, type TspMessage } from "./stream";

function collect() {
	const messages: TspMessage[] = [];
	const data: Buffer[] = [];
	const stream = new TspStream({ onMessage: message => messages.push(message), onData: bytes => data.push(bytes) });
	return { stream, messages, passthrough: () => Buffer.concat(data) };
}

describe("TSP input framing", () => {
	it.each(["win32", "darwin", "linux"] as const)("keeps APC input bytes on %s pending Windows CI evidence", async platform => {
		vi.resetModules();
		vi.stubGlobal("process", new Proxy(process, { get: (target, key) => key === "platform" ? platform : Reflect.get(target, key) }));
		try {
			// This tests module initialization after stubbing the platform; a static import runs before the stub.
			const encoder = await import("./encode");
			expect(encoder.TSP_INPUT_FRAMING).toEqual({ win32: "apc", default: "apc" });
			expect(encoder.TSP_PREFIX).toBe("\x1b_tsp;");
			const event = { ev: "send", sf: "s:1", id: "editor", text: "café 🐢" };
			expect(encoder.encodeTspJson("e", event)).toBe(`\x1b_tsp;e;${JSON.stringify(event)}\x1b\\`);
			const edit = { ev: "edit", sf: "s:1", id: "editor", from: 0, to: 0, text: "é🐢".repeat(8), cursor: 24, len: 0 };
			const encoded = encoder.encodeTspJson("e", edit, { sf: "s:1" }, 13);
			const frames = encoded.split("\x1b\\").slice(0, -1);
			expect(frames.length).toBeGreaterThan(1);
			expect(frames.every(frame => frame.startsWith("\x1b_tsp;e;"))).toBe(true);
			expect(encoded).not.toContain("\x1b]877;");
			const { stream, messages, passthrough } = collect();
			for (const byte of Buffer.from(encoded)) stream.push(Buffer.from([byte]));
			stream.end();
			expect(messages).toEqual([{ verb: "e", params: { sf: "s:1" }, body: JSON.stringify(edit) }]);
			expect(passthrough()).toHaveLength(0);
		} finally {
			vi.unstubAllGlobals();
			vi.resetModules();
		}
	});
});

describe("TSP byte stream", () => {
	it("handles every two-piece boundary, including split ESC, terminator and UTF-8", () => {
		const bytes = Buffer.from(`before${encodeTspJson("q", { q: "hello", text: "café 🐢" })}after`);
		for (let cut = 0; cut <= bytes.length; cut++) {
			const { stream, messages, passthrough } = collect();
			stream.push(bytes.subarray(0, cut));
			stream.push(bytes.subarray(cut));
			stream.end();
			expect(messages).toEqual([{ verb: "q", params: {}, body: JSON.stringify({ q: "hello", text: "café 🐢" }) }]);
			expect(passthrough().toString()).toBe("beforeafter");
		}
	});

	it("passes interleaved OSC, unrelated APC and all non-TSP bytes in order", () => {
		const osc = "\x1b]7501;{\"state\":\"working\"}\x07";
		const other = "\x1b_other;payload\x1b\\";
		const bytes = Buffer.from(`é${osc}${encodeTspJson("o", { id: "s:1", mode: "inline" })}${other}🐢\x1b[c`);
		const { stream, messages, passthrough } = collect();
		for (const byte of bytes) stream.push(Buffer.from([byte]));
		stream.end();
		expect(messages.map(message => message.verb)).toEqual(["o"]);
		expect(passthrough()).toEqual(Buffer.from(`é${osc}${other}🐢\x1b[c`));
	});

	it("retains first-chunk parameters, supports interleaved chunks and decodes only after joining", () => {
		const { stream, messages, passthrough } = collect();
		const turtle = Buffer.from("🐢");
		stream.push(Buffer.concat([Buffer.from('\x1b_tsp;f;sf=s:1;c=a;m=1;{"text":"'), turtle.subarray(0, 2), Buffer.from("\x1b\\")]));
		stream.push(Buffer.from("ordinary\x1b_tsp;b;id=image;c=b;m=1;YW\x1b\\"));
		stream.push(Buffer.concat([Buffer.from("\x1b_tsp;f;c=a;"), turtle.subarray(2), Buffer.from('"}\x1b\\')]));
		stream.push(Buffer.from("\x1b_tsp;b;c=b;Jj\x1b\\"));
		expect(messages).toEqual([
			{ verb: "f", params: { sf: "s:1" }, body: '{"text":"🐢"}' },
			{ verb: "b", params: { id: "image" }, body: "YWJj" },
		]);
		expect(passthrough().toString()).toBe("ordinary");
	});

	it("reassembles the upstream encoder's safe chunks, including parameter-shaped text", () => {
		const body = JSON.stringify({ text: "é🐢 key=value; ".repeat(20) });
		const encoded = Buffer.from(encodeTspMessage("f", body, { sf: "s:1" }, 13));
		const { stream, messages } = collect();
		for (let i = 0; i < encoded.length; i += 3) stream.push(encoded.subarray(i, i + 3));
		expect(messages).toEqual([{ verb: "f", params: { sf: "s:1" }, body }]);
	});

	it("flushes unfinished prefixes and APC messages unchanged at exit", () => {
		for (const text of ["output\x1b", "output\x1b_t", "output\x1b_tsp;f;unfinished", "\x1b_tsp;;bad\x1b\\"]) {
			const { stream, messages, passthrough } = collect();
			stream.push(Buffer.from(text));
			stream.end();
			expect(passthrough().toString()).toBe(text);
			expect(messages).toEqual([]);
		}
	});

	it("replays the omp 18.15 capture identically at arbitrary read sizes", () => {
		const raw = readFileSync(new URL("./fixtures/18.15.0/btw-history.raw.bin", import.meta.url));
		const whole = collect();
		whole.stream.push(raw);
		whole.stream.end();
		expect(whole.messages).toHaveLength(8);
		expect(whole.messages[0]).toMatchObject({ verb: "q" });
		expect(whole.messages.some(message => message.body.includes("omp.overlay.btwHistory"))).toBe(true);
		for (const size of [1, 2, 7, 31, 1024]) {
			const replay = collect();
			for (let i = 0; i < raw.length; i += size) replay.stream.push(raw.subarray(i, i + size));
			replay.stream.end();
			expect(replay.messages).toEqual(whole.messages);
			expect(replay.passthrough()).toEqual(whole.passthrough());
		}
	});

	it("caps oversized APC messages, reports once via onError, and recovers after terminator", () => {
		const messages: TspMessage[] = [];
		const data: Buffer[] = [];
		const errors: Error[] = [];
		const stream = new TspStream({
			onMessage: message => messages.push(message),
			onData: bytes => data.push(bytes),
			onError: error => errors.push(error),
			limits: { maxMessageBytes: 64 },
		});

		stream.push(Buffer.from("before\x1b_tsp;f;"));
		stream.push(Buffer.from("a".repeat(80)));
		stream.push(Buffer.from("more-oversized-bytes\x1b"));
		stream.push(Buffer.from(`\\after${encodeTspJson("q", { q: "ok" })}`));
		stream.end();

		expect(errors).toHaveLength(1);
		expect(errors[0]!.message).toMatch(/exceeded 64 byte limit/);
		expect(Buffer.concat(data).toString()).toBe("beforeafter");
		expect(messages).toEqual([{ verb: "q", params: {}, body: JSON.stringify({ q: "ok" }) }]);
	});

	it("caps chunked message total bytes and active chunk count", () => {
		const errors: Error[] = [];
		const messages: TspMessage[] = [];
		const stream = new TspStream({
			onMessage: message => messages.push(message),
			onData: () => {},
			onError: error => errors.push(error),
			limits: { maxMessageBytes: 1024, maxChunkedBytes: 20, maxActiveChunks: 2 },
		});

		stream.push(Buffer.from("\x1b_tsp;f;c=1;m=1;0123456789\x1b\\"));
		stream.push(Buffer.from("\x1b_tsp;f;c=1;012345678901\x1b\\")); // pushes over 20 bytes
		expect(errors).toHaveLength(1);
		expect(errors[0]!.message).toMatch(/chunked payload exceeded 20 byte limit/);
		expect(messages).toEqual([]);

		stream.push(Buffer.from("\x1b_tsp;f;c=a;m=1;aa\x1b\\"));
		stream.push(Buffer.from("\x1b_tsp;f;c=b;m=1;bb\x1b\\"));
		stream.push(Buffer.from("\x1b_tsp;f;c=c;m=1;cc\x1b\\")); // 3rd active stream exceeds limit 2
		expect(errors).toHaveLength(2);
		expect(errors[1]!.message).toMatch(/chunked stream count exceeded 2 limit/);
	});
});
