import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { encodeTspJson, encodeTspMessage } from "./encode";
import { TSP_ACCEPTED_VERB_SET } from "./session";
import { MAX_TSP_CHUNKED_BYTES, TspStream, type TspMessage } from "./stream";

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

	it("ignores chunked and unchunked disallowed verbs without buffering or erroring", () => {
		const errors: Error[] = [];
		const messages: TspMessage[] = [];
		const data: Buffer[] = [];
		const stream = new TspStream({
			acceptVerbs: TSP_ACCEPTED_VERB_SET,
			onMessage: message => messages.push(message),
			onData: bytes => data.push(bytes),
			onError: error => errors.push(error),
			limits: { maxMessageBytes: 64, maxChunkedBytes: 128 },
		});

		// Chunked blob far larger than maxChunkedBytes.
		for (let i = 0; i < 10; i++) {
			const more = i < 9 ? ";m=1" : "";
			stream.push(Buffer.from(`\x1b_tsp;b;id=img;c=blob1${more};${"A".repeat(40)}\x1b\\`));
		}
		// Unchunked blob larger than maxMessageBytes.
		stream.push(Buffer.from(`\x1b_tsp;b;id=img2;${"B".repeat(200)}\x1b\\`));
		// Subsequent accepted message still arrives cleanly.
		stream.push(Buffer.from(`ok${encodeTspJson("q", { q: "hello" })}`));
		stream.end();

		expect(errors).toEqual([]);
		expect(messages).toEqual([{ verb: "q", params: {}, body: JSON.stringify({ q: "hello" }) }]);
		expect(Buffer.concat(data).toString()).toBe("ok");
	});

	it("preserves empty-verb and missing-semicolon passthrough and 1-byte splits with acceptVerbs", () => {
		const errors: Error[] = [];
		const messages: TspMessage[] = [];
		const data: Buffer[] = [];
		const stream = new TspStream({
			acceptVerbs: TSP_ACCEPTED_VERB_SET,
			onMessage: message => messages.push(message),
			onData: bytes => data.push(bytes),
			onError: error => errors.push(error),
		});

		const raw = Buffer.from(
			`pre\x1b_tsp;;bad\x1b\\\x1b_tsp;nosemi\x1b\\\x1b_tsp;b;id=1;AAAA\x1b\\${encodeTspJson("f", { sf: "s:1", s: 1, ops: [] })}post`,
		);
		for (const byte of raw) stream.push(Buffer.from([byte]));
		stream.end();

		expect(errors).toEqual([]);
		expect(messages).toEqual([{ verb: "f", params: {}, body: JSON.stringify({ sf: "s:1", s: 1, ops: [] }) }]);
		expect(Buffer.concat(data).toString()).toBe("pre\x1b_tsp;;bad\x1b\\\x1b_tsp;nosemi\x1b\\post");
	});

	it("discards trailing chunks of overflowing or rejected streams and allows chunk id reuse after completion or reset", () => {
		const errors: Error[] = [];
		const messages: TspMessage[] = [];
		const stream = new TspStream({
			onMessage: message => messages.push(message),
			onData: () => {},
			onError: error => errors.push(error),
			limits: { maxMessageBytes: 1024, maxChunkedBytes: 20, maxActiveChunks: 2 },
		});

		// Overflow maxChunkedBytes mid-stream; trailing chunks must not re-error or emit truncated tail.
		stream.push(Buffer.from("\x1b_tsp;f;c=1;m=1;0123456789\x1b\\"));
		stream.push(Buffer.from("\x1b_tsp;f;c=1;m=1;012345678901\x1b\\"));
		stream.push(Buffer.from("\x1b_tsp;f;c=1;m=1;tail-middle\x1b\\"));
		stream.push(Buffer.from("\x1b_tsp;f;c=1;tail-end\x1b\\"));
		expect(errors).toHaveLength(1);
		expect(errors[0]!.message).toMatch(/chunked payload exceeded 20 byte limit/);
		expect(messages).toEqual([]);

		// Same chunk id can be reused cleanly after the final discarded chunk cleared the tombstone.
		stream.push(Buffer.from("\x1b_tsp;f;c=1;m=1;{\"ok\":\x1b\\"));
		stream.push(Buffer.from("\x1b_tsp;f;c=1;true}\x1b\\"));
		expect(errors).toHaveLength(1);
		expect(messages).toEqual([{ verb: "f", params: {}, body: '{"ok":true}' }]);

		// Overflow maxActiveChunks; trailing chunks of stream c=3 are silently dropped even after a slot frees.
		stream.push(Buffer.from("\x1b_tsp;f;c=a;m=1;aa\x1b\\"));
		stream.push(Buffer.from("\x1b_tsp;f;c=b;m=1;bb\x1b\\"));
		stream.push(Buffer.from("\x1b_tsp;f;c=3;m=1;part1\x1b\\"));
		stream.push(Buffer.from("\x1b_tsp;f;c=a;AA\x1b\\")); // frees a slot
		stream.push(Buffer.from("\x1b_tsp;f;c=3;part2\x1b\\")); // must still be dropped
		expect(errors).toHaveLength(2);
		expect(errors[1]!.message).toMatch(/chunked stream count exceeded 2 limit/);
		expect(messages).toEqual([
			{ verb: "f", params: {}, body: '{"ok":true}' },
			{ verb: "f", params: {}, body: "aaAA" },
		]);

		// resetChunks clears active chunks and tombstones silently.
		stream.push(Buffer.from("\x1b_tsp;f;c=z;m=1;0123456789012345678901\x1b\\")); // overflows and poisons f;z
		expect(errors).toHaveLength(3);
		stream.resetChunks();
		stream.push(Buffer.from("\x1b_tsp;f;c=z;{\"ok\":1}\x1b\\"));
		expect(errors).toHaveLength(3);
		expect(messages.at(-1)).toEqual({ verb: "f", params: {}, body: '{"ok":1}' });
	});

	it("evicts stale incomplete chunks by idle time, poisons late tails, and keeps actively streaming chunks alive", () => {
		let now = 1_000;
		const errors: Error[] = [];
		const messages: TspMessage[] = [];
		const stream = new TspStream({
			now: () => now,
			onMessage: message => messages.push(message),
			onData: () => {},
			onError: error => errors.push(error),
			limits: { maxMessageBytes: 1024, maxChunkedBytes: 24, maxActiveChunks: 2, chunkTimeoutMs: 1_000, maxDiscardedChunks: 2 },
		});

		// Active stream refreshing updatedAt survives past chunkTimeoutMs total elapsed time.
		stream.push(Buffer.from("\x1b_tsp;f;c=live;m=1;{\"a\":\x1b\\"));
		now += 600;
		stream.push(Buffer.from("\x1b_tsp;f;c=live;m=1;1,\"b\":\x1b\\"));
		now += 600;
		stream.push(Buffer.from("\x1b_tsp;f;c=live;2}\x1b\\"));
		expect(errors).toEqual([]);
		expect(messages).toEqual([{ verb: "f", params: {}, body: '{"a":1,"b":2}' }]);

		// Two stalled streams occupy all slots and budget.
		stream.push(Buffer.from("\x1b_tsp;f;c=stale1;m=1;0123456789\x1b\\"));
		stream.push(Buffer.from("\x1b_tsp;f;c=stale2;m=1;0123456789\x1b\\"));
		now += 1_500;
		// New stream triggers one sweep error for both stale entries, frees capacity, and succeeds.
		stream.push(Buffer.from("\x1b_tsp;f;c=fresh;{\"ok\":true}\x1b\\"));
		expect(errors).toHaveLength(1);
		expect(errors[0]!.message).toMatch(/expired before completion/);
		expect(messages.at(-1)).toEqual({ verb: "f", params: {}, body: '{"ok":true}' });

		// Late-arriving final chunk for evicted stale1 is discarded without emitting half-JSON.
		stream.push(Buffer.from("\x1b_tsp;f;c=stale1;late-tail}\x1b\\"));
		expect(errors).toHaveLength(1);
		expect(messages).toHaveLength(2);
	});

	it("bounds discarded chunk tombstones with LRU eviction", () => {
		let now = 100;
		const errors: Error[] = [];
		const messages: TspMessage[] = [];
		const stream = new TspStream({
			now: () => now,
			onMessage: message => messages.push(message),
			onData: () => {},
			onError: error => errors.push(error),
			limits: { maxChunkedBytes: 5, maxDiscardedChunks: 2, chunkTimeoutMs: 10_000 },
		});

		// Overflow three distinct streams so c=1 is evicted from the 2-entry tombstone map.
		stream.push(Buffer.from("\x1b_tsp;f;c=1;m=1;123456\x1b\\"));
		now += 10;
		stream.push(Buffer.from("\x1b_tsp;f;c=2;m=1;123456\x1b\\"));
		now += 10;
		stream.push(Buffer.from("\x1b_tsp;f;c=3;m=1;123456\x1b\\"));
		expect(errors).toHaveLength(3);
		// c=2 and c=3 remain tombstoned.
		stream.push(Buffer.from("\x1b_tsp;f;c=2;end\x1b\\"));
		stream.push(Buffer.from("\x1b_tsp;f;c=3;end\x1b\\"));
		expect(messages).toEqual([]);
		// c=1 was evicted from tombstones, so a new small message with c=1 is accepted.
		stream.push(Buffer.from("\x1b_tsp;f;c=1;ok\x1b\\"));
		expect(messages).toEqual([{ verb: "f", params: {}, body: "ok" }]);
	});

	it("recovers from dropped ESC \\ terminators on ignored blobs, oversized frames, and accepted frames", () => {
		const errors: Error[] = [];
		const messages: TspMessage[] = [];
		const data: Buffer[] = [];
		const stream = new TspStream({
			acceptVerbs: TSP_ACCEPTED_VERB_SET,
			onMessage: message => messages.push(message),
			onData: bytes => data.push(bytes),
			onError: error => errors.push(error),
			limits: { maxMessageBytes: 64 },
		});

		// Ignored blob chunk drops ESC \ immediately before an f frame: f must arrive intact with 0 errors.
		stream.push(Buffer.from(`\x1b_tsp;b;id=img;c=b1;AAAA${encodeTspJson("f", { sf: "s:1", s: 1, ops: [] })}`));
		expect(errors).toEqual([]);
		expect(messages).toEqual([{ verb: "f", params: {}, body: JSON.stringify({ sf: "s:1", s: 1, ops: [] }) }]);

		// Oversized frame enters discard state and drops ESC \ immediately before q: q must arrive intact after 1 oversized error.
		stream.push(Buffer.from(`\x1b_tsp;f;${"x".repeat(80)}`));
		stream.push(Buffer.from(encodeTspJson("q", { q: "ok" })));
		expect(errors).toHaveLength(1);
		expect(errors[0]!.message).toMatch(/exceeded 64 byte limit/);
		expect(messages).toHaveLength(2);
		expect(messages[1]).toEqual({ verb: "q", params: {}, body: JSON.stringify({ q: "ok" }) });

		// Accepted chunked f frame drops ESC \ mid-stream right before a new f frame:
		// truncated chunk poisons c=bad, reports once, and the next frame arrives intact.
		stream.push(Buffer.from("\x1b_tsp;f;c=bad;m=1;{\"partial\":"));
		stream.push(Buffer.from(`${encodeTspJson("f", { sf: "s:1", s: 2, ops: [] })}\x1b_tsp;f;c=bad;tail}\x1b\\`));
		expect(errors).toHaveLength(2);
		expect(errors[1]!.message).toMatch(/interrupted before terminator/);
		expect(messages).toHaveLength(3);
		expect(messages[2]).toEqual({ verb: "f", params: {}, body: JSON.stringify({ sf: "s:1", s: 2, ops: [] }) });
		expect(MAX_TSP_CHUNKED_BYTES).toBe(16 * 1024 * 1024);
	});
});
