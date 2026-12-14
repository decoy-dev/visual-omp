/**
 * Shared MCP test client framing, error types, transport contract, and JSON-RPC 2.0 session.
 */
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { McpTestStage } from "@shared/contracts/mcp";

/** Latest MCP revision omp negotiates (`MCP_PROTOCOL_VERSION`). */
export const MCP_PROTOCOL_VERSION = "2025-11-25";

export const MAX_HTTP_BODY_BYTES = 16 * 1024 * 1024;
export const MAX_SSE_EVENT_BYTES = 16 * 1024 * 1024;

export interface FailureDetails {
	stage?: McpTestStage;
	timedOut?: boolean;
	httpStatus?: number;
	authChallenge?: string | null;
	exitCode?: number | null;
	exitSignal?: string | null;
}

export class TestFailure extends Error {
	constructor(
		message: string,
		readonly details: FailureDetails = {},
	) {
		super(message);
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Framing (pure)
// ---------------------------------------------------------------------------------------------------------------

/** Split newline-delimited text; `rest` is the trailing partial line. */
export function splitLines(buffer: string): { lines: string[]; rest: string } {
	const parts = buffer.split("\n");
	const rest = parts.pop() ?? "";
	return { lines: parts.map(line => line.replace(/\r$/, "")), rest };
}

export interface SseEvent {
	event: string;
	data: string;
	id: string | null;
}

/** Incremental `text/event-stream` parser (WHATWG rules: `event`/`data`/`id` fields, comments, blank-line dispatch). */
export class SseParser {
	#buffer = "";
	#event = "";
	#data: string[] = [];
	#dataBytes = 0;
	#id: string | null = null;

	constructor(private readonly maxBytes = MAX_SSE_EVENT_BYTES) {}

	push(chunk: string): SseEvent[] {
		this.#buffer += chunk;
		if (Buffer.byteLength(this.#buffer) + this.#dataBytes > this.maxBytes) {
			throw new TestFailure(`SSE stream exceeded ${this.maxBytes} bytes`);
		}
		const events: SseEvent[] = [];
		for (;;) {
			const match = /\r\n|\n|\r/.exec(this.#buffer);
			if (!match) break;
			// A lone trailing CR may be the first half of CRLF: wait for the next chunk.
			if (match[0] === "\r" && match.index === this.#buffer.length - 1) break;
			const line = this.#buffer.slice(0, match.index);
			this.#buffer = this.#buffer.slice(match.index + match[0].length);
			if (line === "") {
				if (this.#data.length > 0) events.push({ event: this.#event || "message", data: this.#data.join("\n"), id: this.#id });
				this.#event = "";
				this.#data = [];
				this.#dataBytes = 0;
				continue;
			}
			if (line.startsWith(":")) continue;
			const colon = line.indexOf(":");
			const field = colon === -1 ? line : line.slice(0, colon);
			const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
			if (field === "event") this.#event = value;
			else if (field === "data") {
				this.#data.push(value);
				this.#dataBytes += Buffer.byteLength(value) + 1;
				if (Buffer.byteLength(this.#buffer) + this.#dataBytes > this.maxBytes) {
					throw new TestFailure(`SSE event exceeded ${this.maxBytes} bytes`);
				}
			} else if (field === "id") this.#id = value;
		}
		return events;
	}
}

// ---------------------------------------------------------------------------------------------------------------
// JSON-RPC session
// ---------------------------------------------------------------------------------------------------------------

const RpcId = z.union([z.string(), z.number()]);
const RpcMessage = z.looseObject({
	id: RpcId.nullable().optional(),
	method: z.string().optional(),
	params: z.unknown().optional(),
	result: z.unknown().optional(),
	error: z.looseObject({ code: z.number(), message: z.string(), data: z.unknown().optional() }).optional(),
});

export interface Transport {
	/** HTTP delivers a request's response within `send`; the others deliver it asynchronously. */
	readonly respondsInline: boolean;
	open(): Promise<void>;
	send(message: Record<string, unknown>): Promise<void>;
	setProtocolVersion(version: string): void;
	close(): Promise<void>;
}

export interface TransportEvents {
	onMessage(value: unknown): void;
	onClose(error: TestFailure): void;
}

export class RpcSession implements TransportEvents {
	#transport: Transport | null = null;

	get hasTransport(): boolean {
		return this.#transport !== null;
	}

	get transport(): Transport {
		if (!this.#transport) throw new TestFailure("Transport not initialized");
		return this.#transport;
	}

	set transport(transport: Transport) {
		this.#transport = transport;
	}
	#nextId = 1;
	#pending = new Map<string | number, PromiseWithResolvers<unknown>>();
	#closed: TestFailure | null = null;

	constructor(private readonly rootDir: string) {}

	onMessage(value: unknown): void {
		const messages = Array.isArray(value) ? value : [value];
		for (const item of messages) {
			const parsed = RpcMessage.safeParse(item);
			if (!parsed.success) continue;
			const message = parsed.data;
			if (message.method !== undefined) {
				if (message.id !== undefined && message.id !== null) void this.#answer(message.id, message.method);
				continue;
			}
			if (message.id === undefined || message.id === null) continue;
			const pending = this.#pending.get(message.id);
			if (!pending) continue;
			this.#pending.delete(message.id);
			if (message.error) pending.reject(new TestFailure(`${message.error.message} (JSON-RPC ${message.error.code})`));
			else pending.resolve(message.result);
		}
	}

	onClose(error: TestFailure): void {
		this.#closed ??= error;
		for (const pending of this.#pending.values()) pending.reject(error);
		this.#pending.clear();
	}

	/** Standard server->client requests omp answers: `ping` and `roots/list`. */
	async #answer(id: string | number, method: string): Promise<void> {
		const reply =
			method === "ping"
				? { jsonrpc: "2.0", id, result: {} }
				: method === "roots/list"
					? { jsonrpc: "2.0", id, result: { roots: [{ uri: pathToFileURL(this.rootDir).href, name: basename(this.rootDir) }] } }
					: { jsonrpc: "2.0", id, error: { code: -32601, message: `Unsupported server request: ${method}` } };
		await this.transport.send(reply).catch(() => undefined);
	}

	async request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
		if (this.#closed) throw this.#closed;
		const id = this.#nextId++;
		const pending = Promise.withResolvers<unknown>();
		this.#pending.set(id, pending);
		try {
			await this.transport.send({ jsonrpc: "2.0", id, method, params });
		} catch (error) {
			this.#pending.delete(id);
			throw error;
		}
		if (this.transport.respondsInline && this.#pending.has(id)) {
			this.#pending.delete(id);
			throw new TestFailure(`Server returned no response to ${method}`);
		}
		return pending.promise;
	}

	notify(method: string): Promise<void> {
		return this.transport.send({ jsonrpc: "2.0", method });
	}
}
