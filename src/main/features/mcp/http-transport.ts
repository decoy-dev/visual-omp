/**
 * Streamable HTTP and legacy SSE transports plus bounded HTTP helpers for `mcp:test`.
 */
import { JsonRecord } from "./config";
import { MAX_HTTP_BODY_BYTES, type SseEvent, SseParser, TestFailure, type Transport, type TransportEvents } from "./rpc";

const MAX_ERROR_BODY_BYTES = 16 * 1024;
const MAX_HTTP_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export async function readBoundedText(response: Response, maxBytes: number, truncateOnLimit = false): Promise<string> {
	if (!truncateOnLimit) {
		const declared = response.headers.get("content-length");
		if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared.trim()) > maxBytes) {
			await response.body?.cancel().catch(() => undefined);
			throw new TestFailure(`Server response exceeded ${maxBytes} bytes`);
		}
	}
	if (!response.body) {
		const text = await response.text();
		if (Buffer.byteLength(text) > maxBytes) {
			if (truncateOnLimit) return text.slice(0, maxBytes);
			throw new TestFailure(`Server response exceeded ${maxBytes} bytes`);
		}
		return text;
	}
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	const chunks: string[] = [];
	let totalBytes = 0;
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			if (totalBytes + value.byteLength > maxBytes) {
				if (truncateOnLimit) {
					chunks.push(decoder.decode(value.subarray(0, Math.max(0, maxBytes - totalBytes)), { stream: false }));
					return chunks.join("");
				}
				throw new TestFailure(`Server response exceeded ${maxBytes} bytes`);
			}
			totalBytes += value.byteLength;
			chunks.push(decoder.decode(value, { stream: true }));
		}
		chunks.push(decoder.decode());
		return chunks.join("");
	} finally {
		await reader.cancel().catch(() => undefined);
	}
}

async function httpFailure(response: Response, what: string): Promise<TestFailure> {
	const body = (await readBoundedText(response, MAX_ERROR_BODY_BYTES, true).catch(() => "")).trim().slice(0, 300);
	const auth = response.status === 401 || response.status === 403;
	return new TestFailure(`${what} failed: HTTP ${response.status} ${response.statusText}${body ? `: ${body}` : ""}`, {
		httpStatus: response.status,
		authChallenge: auth ? response.headers.get("www-authenticate") : null,
	});
}

function networkFailure(url: string, error: unknown): TestFailure {
	if (error instanceof TestFailure) return error;
	const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
	return new TestFailure(`Could not reach ${url}${cause || (error instanceof Error ? `: ${error.message}` : "")}`);
}

/** Pump an SSE body, handing each event to `onEvent`; stops early when it returns true. */
async function readSse(body: ReadableStream<Uint8Array>, onEvent: (event: SseEvent) => boolean): Promise<void> {
	const parser = new SseParser();
	const decoder = new TextDecoder();
	const reader = body.getReader();
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) return;
			for (const event of parser.push(decoder.decode(value, { stream: true }))) if (onEvent(event)) return;
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
}

function parseEventData(event: SseEvent): unknown {
	try {
		return JSON.parse(event.data);
	} catch {
		return undefined;
	}
}

/** Fetch an MCP endpoint while allowing only same-origin redirects (or same-host http to https upgrades). */
export async function fetchMcp(
	url: string,
	init: RequestInit,
	fetchImpl: typeof fetch = fetch,
): Promise<{ response: Response; url: URL }> {
	const initial = new URL(url);
	let current = initial;
	let method = (init.method ?? "GET").toUpperCase();
	const headers = new Headers(init.headers);
	let body = init.body;
	for (let hop = 0; hop <= MAX_HTTP_REDIRECTS; hop++) {
		const response = await fetchImpl(current.href, { ...init, method, headers, body, redirect: "manual" });
		if (!REDIRECT_STATUSES.has(response.status)) return { response, url: current };
		await response.body?.cancel().catch(() => undefined);
		const location = response.headers.get("location");
		let next: URL;
		try {
			if (!location) throw new Error("missing location");
			next = new URL(location, current);
		} catch {
			throw new TestFailure("Server sent a redirect without a valid location");
		}
		if (next.protocol !== "http:" && next.protocol !== "https:") {
			throw new TestFailure(`Server redirected to an unsupported URL scheme: ${next.protocol}`);
		}
		if (next.username || next.password) {
			throw new TestFailure("Server redirected to a URL with embedded credentials");
		}
		if (current.protocol === "https:" && next.protocol === "http:") {
			throw new TestFailure("Server redirected from HTTPS to HTTP");
		}
		const sameOrigin = next.origin === current.origin;
		const httpsUpgrade = current.protocol === "http:"
			&& next.protocol === "https:"
			&& next.hostname === current.hostname
			&& next.hostname === initial.hostname
			&& (current.port === "" || current.port === "80")
			&& (next.port === "" || next.port === "443");
		if (!sameOrigin && !httpsUpgrade) {
			throw new TestFailure(`Server redirected to a different origin (${next.host}). Update the server URL if this redirect is expected.`);
		}
		if (response.status === 303 ? method !== "GET" && method !== "HEAD" : (response.status === 301 || response.status === 302) && method === "POST") {
			method = "GET";
			body = undefined;
			headers.delete("content-type");
			headers.delete("content-length");
		}
		current = next;
	}
	throw new TestFailure("Server redirected too many times");
}

/** Configured headers first; transport-generated headers win case-insensitively (MCP-Protocol-Version is ours). */
function buildHeaders(configured: Record<string, string>, generated: Record<string, string>): Headers {
	const headers = new Headers();
	for (const [key, value] of Object.entries(configured)) {
		if (key.toLowerCase() !== "mcp-protocol-version") headers.set(key, value);
	}
	for (const [key, value] of Object.entries(generated)) headers.set(key, value);
	return headers;
}

export class StreamableHttpTransport implements Transport {
	readonly respondsInline = true;
	#sessionId: string | null = null;
	#protocolVersion: string | null = null;
	#controller = new AbortController();

	constructor(
		private readonly url: string,
		private readonly headers: Record<string, string>,
		private readonly events: TransportEvents,
	) {}

	async open(): Promise<void> {}

	#generated(): Record<string, string> {
		const generated: Record<string, string> = {};
		if (this.#sessionId) generated["Mcp-Session-Id"] = this.#sessionId;
		if (this.#protocolVersion) generated["MCP-Protocol-Version"] = this.#protocolVersion;
		return generated;
	}

	async send(message: Record<string, unknown>): Promise<void> {
		const isRequest = message.method !== undefined && message.id !== undefined;
		let response: Response;
		try {
			({ response } = await fetchMcp(this.url, {
				method: "POST",
				headers: buildHeaders(this.headers, {
					...this.#generated(),
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
				}),
				body: JSON.stringify(message),
				signal: this.#controller.signal,
			}));
		} catch (error) {
			throw networkFailure(this.url, error);
		}
		if (!response.ok) throw await httpFailure(response, `POST ${String(message.method ?? "response")}`);
		this.#sessionId = response.headers.get("mcp-session-id") ?? this.#sessionId;
		if (!isRequest || !response.body) {
			await response.body?.cancel().catch(() => undefined);
			return;
		}
		const contentType = response.headers.get("content-type") ?? "";
		if (contentType.includes("text/event-stream")) {
			await readSse(response.body, event => {
				if (event.event !== "message") return false;
				const value = parseEventData(event);
				if (value === undefined) return false;
				this.events.onMessage(value);
				const replies = Array.isArray(value) ? value : [value];
				return replies.some(reply => JsonRecord.safeParse(reply).data?.id === message.id);
			});
			return;
		}
		const text = await readBoundedText(response, MAX_HTTP_BODY_BYTES);
		if (!text.trim()) return;
		try {
			this.events.onMessage(JSON.parse(text));
		} catch {
			throw new TestFailure(`Server sent a non-JSON response (${contentType || "no content type"}): ${text.slice(0, 200)}`);
		}
	}

	setProtocolVersion(version: string): void {
		this.#protocolVersion = version;
	}

	/** Abort in-flight requests and end the session (`DELETE`, best effort). */
	async close(): Promise<void> {
		this.#controller.abort();
		if (!this.#sessionId) return;
		await fetchMcp(this.url, {
			method: "DELETE",
			headers: buildHeaders(this.headers, this.#generated()),
			signal: AbortSignal.timeout(2000),
		}).catch(() => undefined);
	}
}

export class LegacySseTransport implements Transport {
	readonly respondsInline = false;
	#endpoint: string | null = null;
	#controller = new AbortController();

	constructor(
		private readonly url: string,
		private readonly headers: Record<string, string>,
		private readonly events: TransportEvents,
	) {}

	async open(): Promise<void> {
		let response: Response;
		let configured: URL;
		try {
			({ response, url: configured } = await fetchMcp(this.url, {
				headers: buildHeaders(this.headers, { Accept: "text/event-stream" }),
				signal: this.#controller.signal,
			}));
		} catch (error) {
			throw networkFailure(this.url, error);
		}
		if (!response.ok || !response.body) throw await httpFailure(response, "SSE connection");
		const endpoint = Promise.withResolvers<void>();
		void readSse(response.body, event => {
			if (event.event === "endpoint" && !this.#endpoint) {
				const resolved = new URL(event.data, configured);
				if (resolved.origin !== configured.origin) {
					endpoint.reject(new TestFailure(`SSE endpoint origin mismatch: expected ${configured.origin}, got ${resolved.origin}`));
					return true;
				}
				this.#endpoint = resolved.href;
				endpoint.resolve();
			} else if (event.event === "message") {
				const value = parseEventData(event);
				if (value !== undefined) this.events.onMessage(value);
			}
			return false;
		})
			.then(() => {
				const failure = new TestFailure("SSE stream closed by the server");
				endpoint.reject(failure);
				this.events.onClose(failure);
			})
			.catch(error => {
				const failure = networkFailure(this.url, error);
				endpoint.reject(failure);
				this.events.onClose(failure);
			});
		await endpoint.promise;
	}

	async send(message: Record<string, unknown>): Promise<void> {
		if (!this.#endpoint) throw new TestFailure("SSE endpoint not received");
		let response: Response;
		try {
			({ response } = await fetchMcp(this.#endpoint, {
				method: "POST",
				headers: buildHeaders(this.headers, { "Content-Type": "application/json" }),
				body: JSON.stringify(message),
				signal: this.#controller.signal,
			}));
		} catch (error) {
			throw networkFailure(this.#endpoint, error);
		}
		if (!response.ok) throw await httpFailure(response, `POST ${String(message.method ?? "response")}`);
		await response.body?.cancel().catch(() => undefined);
	}

	setProtocolVersion(): void {}

	async close(): Promise<void> {
		this.#controller.abort();
	}
}
