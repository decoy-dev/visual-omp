const PREFIX = Buffer.from("\x1b_tsp;");
const ST = Buffer.from("\x1b\\");
const PARAM = /^[A-Za-z0-9_-]+=[\x21-\x3a\x3c-\x7e]*$/;

export const MAX_TSP_MESSAGE_BYTES = 2 * 1024 * 1024;
export const MAX_TSP_CHUNKED_BYTES = 4 * 1024 * 1024;
export const MAX_TSP_ACTIVE_CHUNKS = 16;

export interface TspMessage {
	verb: string;
	params: Record<string, string>;
	body: string;
}

export interface TspStreamOptions {
	onMessage: (message: TspMessage) => void;
	onData: (data: Buffer) => void;
	onError?: (error: Error) => void;
	limits?: {
		maxMessageBytes?: number;
		maxChunkedBytes?: number;
		maxActiveChunks?: number;
	};
}

interface ChunkedMessage {
	verb: string;
	params: Record<string, string>;
	bodies: Buffer[];
	bytes: number;
}

/** Splits bytes before decoding, so a PTY read or protocol chunk can bisect UTF-8. */
export class TspStream {
	readonly #onMessage: (message: TspMessage) => void;
	readonly #onData: (data: Buffer) => void;
	readonly #onError?: (error: Error) => void;
	readonly #maxMessageBytes: number;
	readonly #maxChunkedBytes: number;
	readonly #maxActiveChunks: number;
	#carry: Buffer = Buffer.alloc(0);
	#msgParts: Buffer[] = [];
	#msgBytes = 0;
	#inMessage = false;
	#discardingOversized = false;
	#discardPrevEsc = false;
	#chunks = new Map<string, ChunkedMessage>();
	#chunkedBytes = 0;

	constructor(options: TspStreamOptions) {
		this.#onMessage = options.onMessage;
		this.#onData = options.onData;
		this.#onError = options.onError;
		this.#maxMessageBytes = options.limits?.maxMessageBytes ?? MAX_TSP_MESSAGE_BYTES;
		this.#maxChunkedBytes = options.limits?.maxChunkedBytes ?? MAX_TSP_CHUNKED_BYTES;
		this.#maxActiveChunks = options.limits?.maxActiveChunks ?? MAX_TSP_ACTIVE_CHUNKS;
	}

	push(data: Uint8Array): void {
		if (data.length === 0) return;
		let buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
		let offset = 0;

		while (offset < buf.length) {
			if (this.#discardingOversized) {
				if (this.#discardPrevEsc && buf[offset] === 0x5c) {
					offset += 1;
					this.#discardingOversized = false;
					this.#discardPrevEsc = false;
					continue;
				}
				this.#discardPrevEsc = false;
				const stIndex = buf.indexOf(ST, offset);
				if (stIndex !== -1) {
					offset = stIndex + ST.length;
					this.#discardingOversized = false;
					continue;
				}
				this.#discardPrevEsc = buf[buf.length - 1] === 0x1b;
				return;
			}

			if (this.#inMessage) {
				const prevPart = this.#msgParts.length > 0 ? this.#msgParts[this.#msgParts.length - 1]! : null;
				if (prevPart !== null && prevPart[prevPart.length - 1] === 0x1b && buf[offset] === 0x5c) {
					const totalBytes = this.#msgBytes + 1;
					if (totalBytes > this.#maxMessageBytes) {
						this.#msgParts = [];
						this.#msgBytes = 0;
						this.#inMessage = false;
						offset += 1;
						this.#onError?.(new Error(`TSP frame exceeded ${this.#maxMessageBytes} byte limit`));
						continue;
					}
					this.#msgParts.push(buf.subarray(offset, offset + 1));
					this.#msgBytes = totalBytes;
					const sequence = Buffer.concat(this.#msgParts, this.#msgBytes);
					this.#msgParts = [];
					this.#msgBytes = 0;
					this.#inMessage = false;
					offset += 1;
					this.#message(sequence);
					continue;
				}

				const stIndex = buf.indexOf(ST, offset);
				if (stIndex !== -1) {
					const pieceLen = stIndex + ST.length - offset;
					if (this.#msgBytes + pieceLen > this.#maxMessageBytes) {
						this.#msgParts = [];
						this.#msgBytes = 0;
						this.#inMessage = false;
						offset = stIndex + ST.length;
						this.#onError?.(new Error(`TSP frame exceeded ${this.#maxMessageBytes} byte limit`));
						continue;
					}
					this.#msgParts.push(buf.subarray(offset, stIndex + ST.length));
					this.#msgBytes += pieceLen;
					const sequence = Buffer.concat(this.#msgParts, this.#msgBytes);
					this.#msgParts = [];
					this.#msgBytes = 0;
					this.#inMessage = false;
					offset = stIndex + ST.length;
					this.#message(sequence);
					continue;
				}

				const restLen = buf.length - offset;
				if (this.#msgBytes + restLen > this.#maxMessageBytes) {
					this.#msgParts = [];
					this.#msgBytes = 0;
					this.#inMessage = false;
					this.#discardingOversized = true;
					this.#discardPrevEsc = buf[buf.length - 1] === 0x1b;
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
				this.#inMessage = true;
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
		if (!this.#discardingOversized) {
			if (this.#inMessage && this.#msgBytes > 0) {
				this.#onData(this.#msgParts.length === 1 ? this.#msgParts[0]! : Buffer.concat(this.#msgParts, this.#msgBytes));
			} else if (this.#carry.length > 0) {
				this.#onData(this.#carry);
			}
		}
		this.#carry = Buffer.alloc(0);
		this.#msgParts = [];
		this.#msgBytes = 0;
		this.#inMessage = false;
		this.#discardingOversized = false;
		this.#discardPrevEsc = false;
		this.#chunks.clear();
		this.#chunkedBytes = 0;
	}

	#message(sequence: Buffer): void {
		const inner = sequence.subarray(PREFIX.length, -ST.length);
		const semi = inner.indexOf(0x3b);
		if (semi <= 0) {
			this.#onData(sequence);
			return;
		}
		const verb = inner.toString("ascii", 0, semi);
		const params: Record<string, string> = {};
		let pos = semi + 1;
		for (;;) {
			const next = inner.indexOf(0x3b, pos);
			if (next === -1) break;
			const segment = inner.toString("latin1", pos, next);
			if (!PARAM.test(segment)) break;
			const equal = segment.indexOf("=");
			params[segment.slice(0, equal)] = segment.slice(equal + 1);
			pos = next + 1;
		}
		const body = inner.subarray(pos);
		if (params.c === undefined) {
			this.#onMessage({ verb, params, body: body.toString("utf8") });
			return;
		}
		const key = `${verb};${params.c}`;
		let chunk = this.#chunks.get(key);
		if (!chunk && this.#chunks.size >= this.#maxActiveChunks) {
			this.#onError?.(new Error(`TSP chunked stream count exceeded ${this.#maxActiveChunks} limit`));
			return;
		}
		if (this.#chunkedBytes + body.length > this.#maxChunkedBytes) {
			if (chunk) {
				this.#chunkedBytes -= chunk.bytes;
				this.#chunks.delete(key);
			}
			this.#onError?.(new Error(`TSP chunked payload exceeded ${this.#maxChunkedBytes} byte limit`));
			return;
		}
		if (!chunk) {
			const { c: _chunkId, m: _more, ...original } = params;
			chunk = { verb, params: original, bodies: [], bytes: 0 };
		}
		chunk.bodies.push(body);
		chunk.bytes += body.length;
		this.#chunkedBytes += body.length;
		if (params.m === "1") {
			this.#chunks.set(key, chunk);
			return;
		}
		this.#chunks.delete(key);
		this.#chunkedBytes -= chunk.bytes;
		this.#onMessage({ verb, params: chunk.params, body: Buffer.concat(chunk.bodies).toString("utf8") });
	}
}
