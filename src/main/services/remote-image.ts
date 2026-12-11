import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import type { Transform } from "node:stream";
import zlib from "node:zlib";

export const MAX_REMOTE_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_URL_LENGTH = 8_192;
const ZLIB_CHUNK_BYTES = 16 * 1024;
const ASCII_CONTROL = /[\u0000-\u001f\u007f]/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Raster image MIME types allowed for remote Markdown images. SVG is excluded. */
export const ALLOWED_REMOTE_IMAGE_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
	"image/avif",
	"image/bmp",
	"image/x-icon",
	"image/vnd.microsoft.icon",
]);

export interface RemoteImageLookupAddress {
	address: string;
	family: 4 | 6;
}

export type RemoteImageDnsLookup = (
	hostname: string,
	options: { family?: number; hints?: number; all: true },
) => Promise<RemoteImageLookupAddress[]>;

export type RemoteImageRequestFn = (
	url: URL,
	options: https.RequestOptions,
	callback: (res: http.IncomingMessage) => void,
) => http.ClientRequest;

export interface FetchRemoteImageOptions {
	maxBytes?: number;
	timeoutMs?: number;
	dnsLookup?: RemoteImageDnsLookup;
	request?: RemoteImageRequestFn;
	ca?: string | Buffer | Array<string | Buffer>;
}

type Ipv4Octets = readonly [number, number, number, number];
type Ipv6Groups = readonly [number, number, number, number, number, number, number, number];
type SafeLookupCallback = (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;

type HopResult =
	| { kind: "redirect"; location: string | null }
	| { kind: "image"; bytes: Uint8Array; mimeType: string };

function normalizeImageMime(headerValue: string | null): string | null {
	const raw = (headerValue ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
	const normalized = raw === "image/jpg" ? "image/jpeg" : raw;
	return ALLOWED_REMOTE_IMAGE_TYPES.has(normalized) ? normalized : null;
}

function singleHeader(value: string | string[] | undefined): string | null {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value[0] ?? null;
	return null;
}

function joinedHeader(value: string | string[] | undefined): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value.join(",");
	return "";
}

function parseIpv4Octets(ip: string): Ipv4Octets | null {
	const parts = ip.split(".");
	if (parts.length !== 4) return null;
	const nums: number[] = [];
	for (const part of parts) {
		if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
		const value = Number(part);
		if (value > 255) return null;
		nums.push(value);
	}
	const [a, b, c, d] = nums;
	if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
	return [a, b, c, d];
}

function isPublicIpv4(octets: Ipv4Octets): boolean {
	const [a, b, c] = octets;
	if (a === 0) return false; // 0.0.0.0/8 ("this" network, routes to loopback on Linux/macOS)
	if (a === 10) return false; // 10.0.0.0/8 (RFC 1918)
	if (a === 100 && (b & 0xc0) === 64) return false; // 100.64.0.0/10 (RFC 6598 CGNAT)
	if (a === 127) return false; // 127.0.0.0/8 (Loopback)
	if (a === 169 && b === 254) return false; // 169.254.0.0/16 (Link-local / Cloud IMDS)
	if (a === 172 && (b & 0xf0) === 16) return false; // 172.16.0.0/12 (RFC 1918)
	if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24 (IETF Protocol Assignments)
	if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24 (TEST-NET-1)
	if (a === 192 && b === 88 && c === 99) return false; // 192.88.99.0/24 (Deprecated 6to4 Relay Anycast)
	if (a === 192 && b === 168) return false; // 192.168.0.0/16 (RFC 1918)
	if (a === 198 && (b & 0xfe) === 18) return false; // 198.18.0.0/15 (Benchmarking)
	if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24 (TEST-NET-2)
	if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24 (TEST-NET-3)
	if (a >= 224) return false; // 224.0.0.0/4 (Multicast), 240.0.0.0/4 (Reserved), 255.255.255.255/32 (Broadcast)
	return true;
}

function parseIpv6SegmentList(segment: string, allowTrailingIpv4: boolean): number[] | null {
	if (segment === "") return [];
	const tokens = segment.split(":");
	const groups: number[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === undefined) return null;
		if (token.includes(".")) {
			if (!allowTrailingIpv4 || i !== tokens.length - 1) return null;
			const octets = parseIpv4Octets(token);
			if (!octets) return null;
			groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
		} else {
			if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
			groups.push(Number.parseInt(token, 16));
		}
	}
	return groups;
}

function parseIpv6Groups(raw: string): Ipv6Groups | null {
	if (!raw || raw.includes("%")) return null;
	const lower = raw.toLowerCase();
	const halves = lower.split("::");
	if (halves.length > 2) return null;
	let groups: number[];
	if (halves.length === 1) {
		const parsed = parseIpv6SegmentList(halves[0] ?? "", true);
		if (!parsed || parsed.length !== 8) return null;
		groups = parsed;
	} else {
		const left = parseIpv6SegmentList(halves[0] ?? "", false);
		const right = parseIpv6SegmentList(halves[1] ?? "", true);
		if (!left || !right) return null;
		const missing = 8 - (left.length + right.length);
		if (missing < 1) return null;
		groups = [...left, ...new Array<number>(missing).fill(0), ...right];
	}
	const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
	if (
		g0 === undefined || g1 === undefined || g2 === undefined || g3 === undefined ||
		g4 === undefined || g5 === undefined || g6 === undefined || g7 === undefined
	) {
		return null;
	}
	return [g0, g1, g2, g3, g4, g5, g6, g7];
}

function isPublicIpv6(groups: Ipv6Groups): boolean {
	const [g0, g1] = groups;
	// Only Global Unicast space (2000::/3) is publicly routable on the Internet.
	// This rejects ::/128, ::1/128, ::/96, ::ffff:0:0/96, ::ffff:0:0:0/96, 64:ff9b::/96,
	// 64:ff9b:1::/48, 100::/64, fc00::/7, fe80::/10, fec0::/10, ff00::/8, and reserved ranges.
	if ((g0 & 0xe000) !== 0x2000) return false;
	if (g0 === 0x2001 && (g1 & 0xfe00) === 0x0000) return false; // 2001::/23 (Teredo, Benchmarking, AMT, ORCHID, IETF protocol assignments)
	if (g0 === 0x2001 && g1 === 0x0db8) return false; // 2001:db8::/32 (Documentation, RFC 3849)
	if (g0 === 0x2002) return false; // 2002::/16 (6to4 tunneling, RFC 3056)
	if (g0 === 0x3ffe) return false; // 3ffe::/16 (Deprecated 6bone, RFC 3701)
	if (g0 === 0x3fff && (g1 & 0xf000) === 0x0000) return false; // 3fff::/20 (Documentation, RFC 9637)
	return true;
}

/** Return true only for globally routable public IPv4 or IPv6 literals, failing closed on any ambiguity or zone ID. */
export function isPublicIp(rawIp: string): boolean {
	if (typeof rawIp !== "string" || rawIp.length === 0 || rawIp.includes("%")) return false;
	const unbracketed = rawIp.startsWith("[") && rawIp.endsWith("]") ? rawIp.slice(1, -1) : rawIp;
	if (unbracketed.length === 0 || unbracketed.includes("%")) return false;
	const version = isIP(unbracketed);
	if (version === 4) {
		const octets = parseIpv4Octets(unbracketed);
		return octets !== null && isPublicIpv4(octets);
	}
	if (version === 6) {
		const groups = parseIpv6Groups(unbracketed);
		return groups !== null && isPublicIpv6(groups);
	}
	return false;
}

function normalizeAndCheckHostname(rawHost: string): string {
	if (!rawHost) throw new Error("The remote image URL has an empty host.");
	const unbracketed =
		rawHost.startsWith("[") && rawHost.endsWith("]")
			? rawHost.slice(1, -1)
			: rawHost;
	if (unbracketed.includes("%")) {
		throw new Error("Remote image URLs cannot contain IPv6 zone identifiers.");
	}
	const normalized = unbracketed.toLowerCase().replace(/\.+$/, "");
	if (!normalized) throw new Error("The remote image URL has an empty host.");
	if (normalized === "localhost" || normalized.endsWith(".localhost")) {
		throw new Error("Remote image requests to local hosts are not allowed.");
	}
	if (isIP(normalized) !== 0 && !isPublicIp(normalized)) {
		throw new Error("Remote image requests to private or reserved IP addresses are not allowed.");
	}
	return normalized;
}

function parseHttpUrl(raw: string, base?: URL): URL {
	if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_URL_LENGTH || ASCII_CONTROL.test(raw)) {
		throw new Error("The remote image URL is invalid.");
	}
	let parsed: URL;
	try {
		parsed = new URL(raw, base);
	} catch {
		throw new Error("The remote image URL is invalid.");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error(`Unsupported remote image protocol: ${parsed.protocol}`);
	}
	if (parsed.username || parsed.password) {
		throw new Error("Remote image URLs cannot contain embedded credentials.");
	}
	normalizeAndCheckHostname(parsed.hostname);
	return parsed;
}

function defaultDnsLookup(
	hostname: string,
	options: { family?: number; hints?: number; all: true },
): Promise<RemoteImageLookupAddress[]> {
	return new Promise((resolve, reject) => {
		const lookupOpts: dns.LookupAllOptions = {
			all: true,
			...(options.family === 4 || options.family === 6 ? { family: options.family } : {}),
			...(typeof options.hints === "number" ? { hints: options.hints } : {}),
		};
		// Call through the dns namespace at invocation time so OS lookup and test harnesses remain intact.
		dns.lookup(hostname, lookupOpts, (err, addresses) => {
			if (err) {
				reject(err);
				return;
			}
			const normalized: RemoteImageLookupAddress[] = [];
			for (const entry of addresses) {
				if (entry.family === 4 || entry.family === 6) {
					normalized.push({ address: entry.address, family: entry.family });
				}
			}
			resolve(normalized);
		});
	});
}

function defaultRequest(
	url: URL,
	options: https.RequestOptions,
	callback: (res: http.IncomingMessage) => void,
): http.ClientRequest {
	return url.protocol === "https:"
		? https.request(url, options, callback)
		: http.request(url, options, callback);
}

/**
 * Create a Node `net`/`http`/`https` `lookup` callback that resolves DNS once per connection and
 * rejects if any returned address is non-public or malformed, eliminating DNS-rebinding TOCTOU windows.
 */
export function createSafeLookup(dnsLookup: RemoteImageDnsLookup = defaultDnsLookup): LookupFunction {
	const safeLookup = (
		hostname: string,
		optionsOrCallback: dns.LookupOptions | number | SafeLookupCallback,
		maybeCallback?: SafeLookupCallback,
	): void => {
		const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
		if (!callback) return;
		const opts: dns.LookupOptions =
			typeof optionsOrCallback === "number"
				? { family: optionsOrCallback }
				: typeof optionsOrCallback === "object" && optionsOrCallback !== null
					? optionsOrCallback
					: {};
		const returnAll = opts.all === true;
		const failLookup = (error: unknown): void => {
			const err: NodeJS.ErrnoException = error instanceof Error ? error : new Error(String(error));
			if (returnAll) callback(err, []);
			else callback(err, "");
		};

		let normalized: string;
		try {
			normalized = normalizeAndCheckHostname(hostname);
		} catch (error) {
			queueMicrotask(() => failLookup(error));
			return;
		}

		const literalFamily = isIP(normalized);
		if (literalFamily === 4 || literalFamily === 6) {
			queueMicrotask(() => {
				if (returnAll) callback(null, [{ address: normalized, family: literalFamily }]);
				else callback(null, normalized, literalFamily);
			});
			return;
		}

		const family = opts.family === 4 || opts.family === 6 ? opts.family : undefined;
		const hints = typeof opts.hints === "number" ? opts.hints : undefined;
		void dnsLookup(normalized, {
			all: true,
			...(family ? { family } : {}),
			...(hints !== undefined ? { hints } : {}),
		}).then(
			addresses => {
				if (!Array.isArray(addresses) || addresses.length === 0) {
					failLookup(new Error("Could not resolve a public IP address for the remote image host."));
					return;
				}
				const validated: dns.LookupAddress[] = [];
				for (const entry of addresses) {
					if (
						!entry ||
						typeof entry.address !== "string" ||
						(entry.family !== 4 && entry.family !== 6) ||
						isIP(entry.address) !== entry.family ||
						!isPublicIp(entry.address)
					) {
						failLookup(new Error("Remote image requests to private or reserved IP addresses are not allowed."));
						return;
					}
					validated.push({ address: entry.address, family: entry.family });
				}
				const first = validated[0];
				if (!first) {
					failLookup(new Error("Could not resolve a public IP address for the remote image host."));
					return;
				}
				if (returnAll) callback(null, validated);
				else callback(null, first.address, first.family);
			},
			error => failLookup(error),
		);
	};
	return safeLookup as LookupFunction;
}

function concatToExactUint8Array(chunks: readonly Buffer[], total: number): Uint8Array {
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

function createDecompressor(encoding: string): Transform | null {
	switch (encoding) {
		case "gzip":
		case "x-gzip":
			return zlib.createGunzip({ chunkSize: ZLIB_CHUNK_BYTES });
		case "deflate":
			return zlib.createInflate({ chunkSize: ZLIB_CHUNK_BYTES });
		case "br":
			return zlib.createBrotliDecompress({ chunkSize: ZLIB_CHUNK_BYTES });
		default:
			return null;
	}
}

interface HopContext {
	signal: AbortSignal;
	safeLookup: LookupFunction;
	requestImpl: RemoteImageRequestFn;
	maxBytes: number;
	ca?: string | Buffer | Array<string | Buffer>;
}

function performHop(url: URL, ctx: HopContext): Promise<HopResult> {
	return new Promise((resolve, reject) => {
		if (ctx.signal.aborted) {
			reject(ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error("The image request timed out."));
			return;
		}
		let settled = false;
		let responseStream: http.IncomingMessage | null = null;
		let decoder: Transform | null = null;
		let request: http.ClientRequest | null = null;

		const cleanup = (): void => {
			if (responseStream && decoder) {
				responseStream.unpipe(decoder);
			}
			if (decoder && !decoder.destroyed) decoder.destroy();
			if (responseStream && !responseStream.destroyed) responseStream.destroy();
			if (request && !request.destroyed) request.destroy();
		};

		const fail = (error: unknown): void => {
			if (settled) return;
			settled = true;
			cleanup();
			if (ctx.signal.aborted && ctx.signal.reason instanceof Error) {
				reject(ctx.signal.reason);
				return;
			}
			reject(error instanceof Error ? error : new Error(String(error)));
		};

		const succeed = (result: HopResult): void => {
			if (settled) return;
			settled = true;
			resolve(result);
		};

		const reqOptions: https.RequestOptions = {
			method: "GET",
			agent: false,
			lookup: ctx.safeLookup,
			signal: ctx.signal,
			headers: {
				Accept: "image/*",
				"Accept-Encoding": "identity",
				"User-Agent": "visual-omp",
			},
			...(url.protocol === "https:" && ctx.ca !== undefined ? { ca: ctx.ca } : {}),
		};

		try {
			request = ctx.requestImpl(url, reqOptions, res => {
				responseStream = res;
				res.on("error", fail);
				const status = res.statusCode ?? 0;

				if (REDIRECT_STATUSES.has(status)) {
					const location = singleHeader(res.headers.location);
					succeed({ kind: "redirect", location });
					if (!res.destroyed) res.destroy();
					if (request && !request.destroyed) request.destroy();
					return;
				}

				if (status < 200 || status >= 300) {
					fail(new Error(`Image request failed with HTTP ${status}.`));
					return;
				}

				const mimeType = normalizeImageMime(singleHeader(res.headers["content-type"]));
				if (!mimeType) {
					fail(new Error("The remote server did not return a supported image type."));
					return;
				}

				const declared = singleHeader(res.headers["content-length"]);
				if (declared !== null) {
					const trimmed = declared.trim();
					if (/^\d+$/.test(trimmed) && Number(trimmed) > ctx.maxBytes) {
						fail(new Error(`Image exceeded ${ctx.maxBytes} bytes.`));
						return;
					}
				}

				const encoding = joinedHeader(res.headers["content-encoding"]).trim().toLowerCase();
				const chunks: Buffer[] = [];
				let decodedBytes = 0;

				if (encoding === "" || encoding === "identity") {
					res.on("data", (chunk: Buffer | string) => {
						if (settled) return;
						const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
						if (buf.byteLength === 0) return;
						if (decodedBytes + buf.byteLength > ctx.maxBytes) {
							fail(new Error(`Image exceeded ${ctx.maxBytes} bytes.`));
							return;
						}
						chunks.push(buf);
						decodedBytes += buf.byteLength;
					});
					res.on("end", () => {
						if (settled) return;
						if (!res.complete) {
							fail(new Error("The image response ended before finishing."));
							return;
						}
						if (decodedBytes === 0) {
							fail(new Error("The image response was empty."));
							return;
						}
						succeed({ kind: "image", bytes: concatToExactUint8Array(chunks, decodedBytes), mimeType });
					});
					res.on("close", () => {
						if (!settled) fail(new Error("The image response ended before finishing."));
					});
					return;
				}

				decoder = createDecompressor(encoding);
				if (!decoder) {
					fail(new Error("The remote server returned an unsupported content encoding."));
					return;
				}

				let rawBytes = 0;
				decoder.on("error", fail);
				res.on("data", (chunk: Buffer | string) => {
					if (settled) return;
					const size = typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
					rawBytes += size;
					if (rawBytes > ctx.maxBytes) {
						fail(new Error(`Image exceeded ${ctx.maxBytes} bytes.`));
					}
				});
				res.on("close", () => {
					if (!settled && !res.complete) {
						fail(new Error("The image response ended before finishing."));
					}
				});
				decoder.on("data", (chunk: Buffer | string) => {
					if (settled) return;
					const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
					if (buf.byteLength === 0) return;
					if (decodedBytes + buf.byteLength > ctx.maxBytes) {
						fail(new Error(`Image exceeded ${ctx.maxBytes} bytes.`));
						return;
					}
					chunks.push(buf);
					decodedBytes += buf.byteLength;
				});
				decoder.on("end", () => {
					if (settled) return;
					if (!res.complete) {
						fail(new Error("The image response ended before finishing."));
						return;
					}
					if (decodedBytes === 0) {
						fail(new Error("The image response was empty."));
						return;
					}
					succeed({ kind: "image", bytes: concatToExactUint8Array(chunks, decodedBytes), mimeType });
				});
				decoder.on("close", () => {
					if (!settled) fail(new Error("The image response ended before finishing."));
				});
				res.pipe(decoder);
			});
		} catch (error) {
			fail(error);
			return;
		}

		request.on("error", fail);
		request.on("close", () => {
			if (!settled && !responseStream) {
				fail(new Error("The image request closed before receiving a response."));
			}
		});
		request.end();
	});
}

/**
 * Fetches an explicitly requested remote Markdown image in main without renderer cookies or referer,
 * validating every hostname, DNS answer, and redirect hop against private or reserved IP ranges.
 */
export async function fetchRemoteImage(
	rawUrl: string,
	options: FetchRemoteImageOptions = {},
): Promise<{ bytes: Uint8Array; mimeType: string }> {
	const maxBytes = options.maxBytes ?? MAX_REMOTE_IMAGE_BYTES;
	const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
	if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
		throw new Error("Invalid remote image byte limit.");
	}
	if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new Error("Invalid remote image timeout.");
	}

	let current = parseHttpUrl(rawUrl);
	const controller = new AbortController();
	const timer = setTimeout(() => {
		controller.abort(new Error("The image request timed out."));
	}, timeoutMs);
	const safeLookup = createSafeLookup(options.dnsLookup);
	const requestImpl = options.request ?? defaultRequest;

	try {
		for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
			const result = await performHop(current, {
				signal: controller.signal,
				safeLookup,
				requestImpl,
				maxBytes,
				ca: options.ca,
			});
			if (result.kind === "image") {
				return { bytes: result.bytes, mimeType: result.mimeType };
			}
			if (hop === MAX_REDIRECTS) {
				throw new Error("The image request redirected too many times.");
			}
			if (!result.location) {
				throw new Error("The image server sent a redirect without a location.");
			}
			const next = parseHttpUrl(result.location, current);
			if (current.protocol === "https:" && next.protocol === "http:") {
				throw new Error("The image server redirected from HTTPS to HTTP.");
			}
			current = next;
		}
		throw new Error("The image request redirected too many times.");
	} finally {
		clearTimeout(timer);
	}
}
