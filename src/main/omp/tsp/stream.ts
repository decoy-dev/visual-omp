const PREFIX = Buffer.from("\x1b_tsp;");
const ST_BYTE = 0x5c;
const ESC_BYTE = 0x1b;
const SEMI_BYTE = 0x3b;
const PARAM = /^[A-Za-z0-9_-]+=[\x21-\x3a\x3c-\x7e]*$/;

export const MAX_TSP_MESSAGE_BYTES = 2 * 1024 * 1024;
export const MAX_TSP_CHUNKED_BYTES = 16 * 1024 * 1024;
export const MAX_TSP_ACTIVE_CHUNKS = 16;
export const DEFAULT_TSP_CHUNK_TIMEOUT_MS = 30_000;
export const MAX_TSP_DISCARDED_CHUNKS = 64;

export interface TspMessage {
	verb: string;
	params: Record<string, string>;
	body: string;
}

export interface TspStreamOptions {
	onMessage: (message: TspMessage) => void;
	onData: (data: Buffer) => void;
	onError?: (error: Error) => void;
	acceptVerbs?: Iterable<string>;
	now?: () => number;
	limits?: {
		maxMessageBytes?: number;
		maxChunkedBytes?: number;
		maxActiveChunks?: number;
		chunkTimeoutMs?: number;
		maxDiscardedChunks?: number;
	};
}

interface ChunkedMessage {
	verb: string;
	params: Record<string, string>;
	bodies: Buffer[];
	bytes: number;
	updatedAt: number;
}

type ParserState = "data" | "verb" | "body" | "discard";

/** Splits bytes before decoding, so a PTY read or protocol chunk can bisect UTF-8. */
export class TspStream {
	readonly #onMessage: (message: TspMessage) => void;
	readonly #onData: (data: Buffer) => void;
	readonly #onError?: (error: Error) => void;
	readonly #acceptVerbs: ReadonlySet<string> | null;
	readonly #now: () => number;
	readonly #maxMessageBytes: number;
	readonly #maxChunkedBytes: number;
	readonly #maxActiveChunks: number;
	readonly #chunkTimeoutMs: number;
	readonly #maxDiscardedChunks: number;
	#carry: Buffer = Buffer.alloc(0);
	#msgParts: Buffer[] = [];
	#msgBytes = 0;
	#state: ParserState = "data";
	#discardPrevEsc = false;
	#chunks = new Map<string, ChunkedMessage>();
	#discardedChunks = new Map<string, number>();
	#chunkedBytes = 0;

	constructor(options: TspStreamOptions) {
		this.#onMessage = options.onMessage;
		this.#onData = options.onData;
		this.#onError = options.onError;
		this.#acceptVerbs = options.acceptVerbs ? new Set(options.acceptVerbs) : null;
		this.#now = options.now ?? Date.now;
		this.#maxMessageBytes = options.limits?.maxMessageBytes ?? MAX_TSP_MESSAGE_BYTES;
		this.#maxChunkedBytes = options.limits?.maxChunkedBytes ?? MAX_TSP_CHUNKED_BYTES;
		this.#maxActiveChunks = options.limits?.maxActiveChunks ?? MAX_TSP_ACTIVE_CHUNKS;
		this.#chunkTimeoutMs = options.limits?.chunkTimeoutMs ?? DEFAULT_TSP_CHUNK_TIMEOUT_MS;
		this.#maxDiscardedChunks = options.limits?.maxDiscardedChunks ?? MAX_TSP_DISCARDED_CHUNKS;
	}

	/** Clears partial chunk buffers and tombstones silently, e.g. on a fresh hello epoch. */
	resetChunks(): void {
		this.#chunks.clear();
		this.#discardedChunks.clear();
		this.#chunkedBytes = 0;
	}

	push(data: Uint8Array): void {
		if (data.length === 0) return;
		let buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
		let offset = 0;

		while (offset < buf.length) {
			if (this.#state === "discard") {
				if (this.#discardPrevEsc) {
					this.#discardPrevEsc = false;
					if (buf[offset] === ST_BYTE) {
						offset += 1;
						this.#state = "data";
						continue;
					}
					this.#state = "data";
					this.#carry = Buffer.from([ESC_BYTE]);
					continue;
				}
				const escIndex = buf.indexOf(ESC_BYTE, offset);
				if (escIndex === -1) return;
				if (escIndex === buf.length - 1) {
					this.#discardPrevEsc = true;
					return;
				}
				if (buf[escIndex + 1] === ST_BYTE) {
					offset = escIndex + 2;
					this.#state = "data";
					continue;
				}
				offset = escIndex;
				this.#state = "data";
				continue;
			}

			if (this.#state === "verb") {
				const prevPart = this.#msgParts.length > 0 ? this.#msgParts[this.#msgParts.length - 1]! : null;
				if (prevPart !== null && prevPart[prevPart.length - 1] === ESC_BYTE) {
					if (buf[offset] === ST_BYTE) {
						const totalBytes = this.#msgBytes + 1;
						if (totalBytes > this.#maxMessageBytes) {
							this.#resetMessage("data");
							offset += 1;
							this.#onError?.(new Error(`TSP frame exceeded ${this.#maxMessageBytes} byte limit`));
							continue;
						}
						this.#msgParts.push(buf.subarray(offset, offset + 1));
						const sequence = Buffer.concat(this.#msgParts, totalBytes);
						this.#resetMessage("data");
						offset += 1;
						this.#onData(sequence);
						continue;
					}
					const prefixBytes = this.#concatMessageParts(true);
					this.#resetMessage("data");
					if (prefixBytes.length > 0) this.#onData(prefixBytes);
					this.#carry = Buffer.from([ESC_BYTE]);
					continue;
				}

				const semiIndex = buf.indexOf(SEMI_BYTE, offset);
				const escIndex = buf.indexOf(ESC_BYTE, offset);
				if (escIndex !== -1 && (semiIndex === -1 || escIndex < semiIndex)) {
					if (escIndex === buf.length - 1) {
						const restLen = buf.length - offset;
						if (this.#msgBytes + restLen > this.#maxMessageBytes) {
							this.#resetMessage("discard");
							this.#discardPrevEsc = true;
							this.#onError?.(new Error(`TSP frame exceeded ${this.#maxMessageBytes} byte limit`));
							return;
						}
						this.#msgParts.push(Buffer.from(buf.subarray(offset)));
						this.#msgBytes += restLen;
						return;
					}
					if (buf[escIndex + 1] === ST_BYTE) {
						const pieceLen = escIndex + 2 - offset;
						if (this.#msgBytes + pieceLen > this.#maxMessageBytes) {
							this.#resetMessage("data");
							offset = escIndex + 2;
							this.#onError?.(new Error(`TSP frame exceeded ${this.#maxMessageBytes} byte limit`));
							continue;
						}
						this.#msgParts.push(buf.subarray(offset, escIndex + 2));
						const sequence = Buffer.concat(this.#msgParts, this.#msgBytes + pieceLen);
						this.#resetMessage("data");
						offset = escIndex + 2;
						this.#onData(sequence);
						continue;
					}
					const piece = buf.subarray(offset, escIndex);
					const prefixBytes = this.#concatMessageParts(false, piece);
					this.#resetMessage("data");
					if (prefixBytes.length > 0) this.#onData(prefixBytes);
					offset = escIndex;
					continue;
				}

				if (semiIndex !== -1) {
					const verb = this.#decodeVerb(buf, offset, semiIndex);
					if (verb.length > 0 && !this.#acceptVerbs!.has(verb)) {
						this.#resetMessage("discard");
						this.#discardPrevEsc = false;
						offset = semiIndex + 1;
						continue;
					}
					const pieceLen = semiIndex + 1 - offset;
					if (this.#msgBytes + pieceLen > this.#maxMessageBytes) {
						this.#resetMessage("discard");
						this.#discardPrevEsc = false;
						offset = semiIndex + 1;
						this.#onError?.(new Error(`TSP frame exceeded ${this.#maxMessageBytes} byte limit`));
						continue;
					}
					this.#msgParts.push(Buffer.from(buf.subarray(offset, semiIndex + 1)));
					this.#msgBytes += pieceLen;
					this.#state = "body";
					offset = semiIndex + 1;
					continue;
				}

				const restLen = buf.length - offset;
				if (this.#msgBytes + restLen > this.#maxMessageBytes) {
					this.#resetMessage("discard");
					this.#discardPrevEsc = false;
					this.#onError?.(new Error(`TSP frame exceeded ${this.#maxMessageBytes} byte limit`));
					return;
				}
				this.#msgParts.push(Buffer.from(buf.subarray(offset)));
				this.#msgBytes += restLen;
				return;
			}

			if (this.#state === "body") {
				const prevPart = this.#msgParts.length > 0 ? this.#msgParts[this.#msgParts.length - 1]! : null;
				if (prevPart !== null && prevPart[prevPart.length - 1] === ESC_BYTE) {
					if (buf[offset] === ST_BYTE) {
						const totalBytes = this.#msgBytes + 1;
						if (totalBytes > this.#maxMessageBytes) {
							this.#cleanupPartialBody(false);
							this.#resetMessage("data");
							offset += 1;
							this.#onError?.(new Error(`TSP frame exceeded ${this.#maxMessageBytes} byte limit`));
							continue;
						}
						this.#msgParts.push(buf.subarray(offset, offset + 1));
						const sequence = Buffer.concat(this.#msgParts, totalBytes);
						this.#resetMessage("data");
						offset += 1;
						this.#message(sequence);
						continue;
					}
					const verb = this.#cleanupPartialBody(true);
					this.#resetMessage("data");
					this.#carry = Buffer.from([ESC_BYTE]);
					if (verb !== null && (this.#acceptVerbs === null || this.#acceptVerbs.has(verb))) {
						this.#onError?.(new Error("TSP frame interrupted before terminator"));
					}
					continue;
				}

				const escIndex = buf.indexOf(ESC_BYTE, offset);
				if (escIndex !== -1) {
					if (escIndex === buf.length - 1) {
						const restLen = buf.length - offset;
						if (this.#msgBytes + restLen > this.#maxMessageBytes) {
							this.#cleanupPartialBody(false, buf.subarray(offset));
							this.#resetMessage("discard");
							this.#discardPrevEsc = true;
							this.#onError?.(new Error(`TSP frame exceeded ${this.#maxMessageBytes} byte limit`));
							return;
						}
						this.#msgParts.push(Buffer.from(buf.subarray(offset)));
						this.#msgBytes += restLen;
						return;
					}
					if (buf[escIndex + 1] === ST_BYTE) {
						const pieceLen = escIndex + 2 - offset;
						if (this.#msgBytes + pieceLen > this.#maxMessageBytes) {
							this.#cleanupPartialBody(false, buf.subarray(offset, escIndex));
							this.#resetMessage("data");
							offset = escIndex + 2;
							this.#onError?.(new Error(`TSP frame exceeded ${this.#maxMessageBytes} byte limit`));
							continue;
						}
						this.#msgParts.push(buf.subarray(offset, escIndex + 2));
						const sequence = Buffer.concat(this.#msgParts, this.#msgBytes + pieceLen);
						this.#resetMessage("data");
						offset = escIndex + 2;
						this.#message(sequence);
						continue;
					}
					const verb = this.#cleanupPartialBody(false, buf.subarray(offset, escIndex));
					this.#resetMessage("data");
					offset = escIndex;
					if (verb !== null && (this.#acceptVerbs === null || this.#acceptVerbs.has(verb))) {
						this.#onError?.(new Error("TSP frame interrupted before terminator"));
					}
					continue;
				}

				const restLen = buf.length - offset;
				if (this.#msgBytes + restLen > this.#maxMessageBytes) {
					this.#cleanupPartialBody(false, buf.subarray(offset));
					this.#resetMessage("discard");
					this.#discardPrevEsc = false;
					this.#onError?.(new Error(`TSP frame exceeded ${this.#maxMessageBytes} byte limit`));
					return;
				}
				this.#msgParts.push(Buffer.from(buf.subarray(offset)));
				this.#msgBytes += restLen;
				return;
			}

			if (this.#carry.length > 0) {
				buf = Buffer.concat([this.#carry, buf.subarray(offset)]);
				this.#carry = Buffer.alloc(0);
				offset = 0;
			}
			const start = buf.indexOf(PREFIX, offset);
			if (start !== -1) {
				if (start > offset) this.#onData(buf.subarray(offset, start));
				this.#msgParts = [PREFIX];
				this.#msgBytes = PREFIX.length;
				this.#state = this.#acceptVerbs ? "verb" : "body";
				offset = start + PREFIX.length;
				continue;
			}
			const remLen = buf.length - offset;
			let keep = Math.min(remLen, PREFIX.length - 1);
			while (keep > 0) {
				let match = true;
				const tailStart = buf.length - keep;
				for (let i = 0; i < keep; i++) {
					if (buf[tailStart + i] !== PREFIX[i]) {
						match = false;
						break;
					}
				}
				if (match) break;
				keep--;
			}
			const emitEnd = buf.length - keep;
			if (emitEnd > offset) this.#onData(buf.subarray(offset, emitEnd));
			this.#carry = keep > 0 ? Buffer.from(buf.subarray(emitEnd)) : Buffer.alloc(0);
			return;
		}
	}

	/** An unfinished escape sequence is still ordinary terminal output on process exit. */
	end(): void {
		if (this.#state === "verb" || this.#state === "body") {
			if (this.#msgBytes > 0) {
				this.#onData(this.#msgParts.length === 1 ? Buffer.from(this.#msgParts[0]!) : Buffer.concat(this.#msgParts, this.#msgBytes));
			}
		} else if (this.#state === "data" && this.#carry.length > 0) {
			this.#onData(this.#carry);
		}
		this.#carry = Buffer.alloc(0);
		this.#resetMessage("data");
		this.#discardPrevEsc = false;
		this.resetChunks();
	}

	#resetMessage(nextState: ParserState): void {
		this.#msgParts = [];
		this.#msgBytes = 0;
		this.#state = nextState;
	}

	#concatMessageParts(trimTrailingEsc: boolean, extra?: Buffer): Buffer {
		const parts = extra && extra.length > 0 ? [...this.#msgParts, extra] : this.#msgParts;
		const total = this.#msgBytes + (extra?.length ?? 0);
		if (total === 0) return Buffer.alloc(0);
		const joined = parts.length === 1 ? parts[0]! : Buffer.concat(parts, total);
		return trimTrailingEsc && joined.length > 0 ? joined.subarray(0, joined.length - 1) : joined;
	}

	#decodeVerb(buf: Buffer, offset: number, semiIndex: number): string {
		if (this.#msgBytes === PREFIX.length) {
			return buf.toString("latin1", offset, semiIndex);
		}
		const verbParts = this.#msgParts.slice(1);
		if (semiIndex > offset) verbParts.push(buf.subarray(offset, semiIndex));
		return Buffer.concat(verbParts).toString("latin1");
	}

	#parseHeader(inner: Buffer): { verb: string; params: Record<string, string>; bodyOffset: number } | null {
		const semi = inner.indexOf(SEMI_BYTE);
		if (semi <= 0) return null;
		const verb = inner.toString("latin1", 0, semi);
		const params: Record<string, string> = {};
		let pos = semi + 1;
		for (;;) {
			const next = inner.indexOf(SEMI_BYTE, pos);
			if (next === -1) break;
			const segment = inner.toString("latin1", pos, next);
			if (!PARAM.test(segment)) break;
			const equal = segment.indexOf("=");
			params[segment.slice(0, equal)] = segment.slice(equal + 1);
			pos = next + 1;
		}
		return { verb, params, bodyOffset: pos };
	}

	#cleanupPartialBody(trimTrailingEsc: boolean, extra?: Buffer): string | null {
		const raw = this.#concatMessageParts(trimTrailingEsc, extra);
		if (raw.length <= PREFIX.length) return null;
		const inner = raw.subarray(PREFIX.length);
		const parsed = this.#parseHeader(inner);
		if (!parsed) return null;
		if (parsed.params.c !== undefined) {
			const key = `${parsed.verb};${parsed.params.c}`;
			const existing = this.#chunks.get(key);
			if (existing) {
				this.#chunkedBytes -= existing.bytes;
				this.#chunks.delete(key);
			}
			// Only tombstone when more chunks follow (m=1) or header was truncated before body bytes.
			if (parsed.params.m === "1" || parsed.bodyOffset >= inner.length) {
				this.#markDiscarded(key, this.#now());
			}
		}
		return parsed.verb;
	}

	#markDiscarded(key: string, now: number): void {
		if (this.#maxDiscardedChunks <= 0) return;
		this.#discardedChunks.delete(key);
		while (this.#discardedChunks.size >= this.#maxDiscardedChunks) {
			const oldest = this.#discardedChunks.keys().next().value;
			if (oldest === undefined) break;
			this.#discardedChunks.delete(oldest);
		}
		this.#discardedChunks.set(key, now);
	}

	#evictStaleChunks(now: number): number {
		for (const [key, updatedAt] of this.#discardedChunks) {
			if (now - updatedAt > this.#chunkTimeoutMs) {
				this.#discardedChunks.delete(key);
			}
		}
		let evicted = 0;
		for (const [key, chunk] of this.#chunks) {
			if (now - chunk.updatedAt > this.#chunkTimeoutMs) {
				this.#chunkedBytes -= chunk.bytes;
				this.#chunks.delete(key);
				this.#markDiscarded(key, now);
				evicted++;
			}
		}
		return evicted;
	}

	#message(sequence: Buffer): void {
		const inner = sequence.subarray(PREFIX.length, -2);
		const parsed = this.#parseHeader(inner);
		if (!parsed) {
			this.#onData(sequence);
			return;
		}
		const { verb, params, bodyOffset } = parsed;
		if (this.#acceptVerbs && !this.#acceptVerbs.has(verb)) return;

		let now: number | undefined;
		if (this.#chunks.size > 0 || this.#discardedChunks.size > 0) {
			now = this.#now();
			const evicted = this.#evictStaleChunks(now);
			if (evicted > 0) {
				this.#onError?.(new Error("TSP chunked message expired before completion"));
			}
		}

		const body = inner.subarray(bodyOffset);
		if (params.c === undefined) {
			this.#onMessage({ verb, params, body: body.toString("utf8") });
			return;
		}

		now ??= this.#now();
		const key = `${verb};${params.c}`;
		if (this.#discardedChunks.has(key)) {
			if (params.m === "1") this.#markDiscarded(key, now);
			else this.#discardedChunks.delete(key);
			return;
		}

		let chunk = this.#chunks.get(key);
		if (!chunk && this.#chunks.size >= this.#maxActiveChunks) {
			if (params.m === "1") this.#markDiscarded(key, now);
			this.#onError?.(new Error(`TSP chunked stream count exceeded ${this.#maxActiveChunks} limit`));
			return;
		}
		if (this.#chunkedBytes + body.length > this.#maxChunkedBytes) {
			if (chunk) {
				this.#chunkedBytes -= chunk.bytes;
				this.#chunks.delete(key);
			}
			if (params.m === "1") this.#markDiscarded(key, now);
			this.#onError?.(new Error(`TSP chunked payload exceeded ${this.#maxChunkedBytes} byte limit`));
			return;
		}
		if (!chunk) {
			const { c: _chunkId, m: _more, ...original } = params;
			chunk = { verb, params: original, bodies: [], bytes: 0, updatedAt: now };
		}
		chunk.bodies.push(body);
		chunk.bytes += body.length;
		chunk.updatedAt = now;
		this.#chunkedBytes += body.length;
		if (params.m === "1") {
			this.#chunks.set(key, chunk);
			return;
		}
		this.#chunks.delete(key);
		this.#chunkedBytes -= chunk.bytes;
		this.#onMessage({ verb, params: chunk.params, body: Buffer.concat(chunk.bodies, chunk.bytes).toString("utf8") });
	}
}
