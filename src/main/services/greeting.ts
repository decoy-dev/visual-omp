import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { CustomGreeting } from "@shared/ipc";
import { z } from "zod";

const CONFIG_FILE = "greeting.json";
const MAX_CONFIG_BYTES = 4096;
const MAX_RESPONSE_BYTES = 32_768;
const MAX_GREETINGS = 50;
const MAX_ID_LENGTH = 64;
const MAX_HEADLINE_LENGTH = 160;
const MAX_SUBTITLE_LENGTH = 280;
const FETCH_TIMEOUT_MS = 4_000;
const CACHE_TTL_MS = 30_000;
const TOKEN_PATTERN = /^[\x21-\x7e]{1,512}$/;

const ConfigSchema = z.object({
	url: z.string().min(1).max(2048),
	token: z.string().regex(TOKEN_PATTERN),
});

const GreetingItemSchema = z.object({
	id: z.string().optional(),
	headline: z.string().optional(),
	subtitle: z.string().optional(),
});

const ResponseSchema = z.object({
	headline: z.string().optional(),
	subtitle: z.string().optional(),
	greetings: z.array(GreetingItemSchema).optional(),
});

interface CacheEntry {
	key: string;
	expiresAt: number;
	value: CustomGreeting[];
}

const cache = new Map<string, CacheEntry>();

export interface ReadGreetingOptions {
	allowLoopbackHttp?: boolean;
	fetchImpl?: typeof fetch;
	now?: () => number;
}

/** Clear the in-memory greeting cache (for unit tests). */
export function clearGreetingCacheForTests(): void {
	cache.clear();
}

function sanitizeLine(value: string | undefined, maxLength: number): string | undefined {
	if (value === undefined) return undefined;
	const cleaned = value
		.replace(/[\u0000-\u001f\u007f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned || cleaned.length > maxLength) return undefined;
	return cleaned;
}

function sanitizeId(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > MAX_ID_LENGTH || /[\u0000-\u001f\u007f\s]/.test(trimmed)) return undefined;
	return trimmed;
}

function sanitizeItem(raw: z.infer<typeof GreetingItemSchema>): CustomGreeting | null {
	const id = sanitizeId(raw.id);
	const headline = sanitizeLine(raw.headline, MAX_HEADLINE_LENGTH);
	const subtitle = sanitizeLine(raw.subtitle, MAX_SUBTITLE_LENGTH);
	if (!headline && !subtitle) return null;
	return {
		...(id ? { id } : {}),
		...(headline ? { headline } : {}),
		...(subtitle ? { subtitle } : {}),
	};
}

function parseEndpointUrl(raw: string, allowLoopbackHttp: boolean): string | null {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		return null;
	}
	if (parsed.username || parsed.password) return null;
	if (parsed.protocol === "https:") return parsed.href;
	if (allowLoopbackHttp && parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")) {
		return parsed.href;
	}
	return null;
}

async function readBoundedJson(response: Response): Promise<unknown> {
	const declaredLength = response.headers.get("content-length");
	if (declaredLength !== null && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_RESPONSE_BYTES)) {
		return null;
	}
	if (!response.body) return null;
	const reader = response.body.getReader();
	const bytes = new Uint8Array(MAX_RESPONSE_BYTES);
	let size = 0;
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			if (size + value.byteLength > MAX_RESPONSE_BYTES) {
				void reader.cancel().catch(() => {});
				return null;
			}
			bytes.set(value, size);
			size += value.byteLength;
		}
		return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes.subarray(0, size)));
	} catch {
		return null;
	} finally {
		reader.releaseLock();
	}
}

/**
 * Fetch optional custom empty-chat greetings configured by `<userData>/greeting.json`.
 * Returns `[]` immediately with no network traffic when the file is absent or invalid.
 */
export async function readCustomGreeting(userData: string, options: ReadGreetingOptions = {}): Promise<CustomGreeting[]> {
	const allowLoopbackHttp = options.allowLoopbackHttp === true;
	const fetchImpl = options.fetchImpl ?? fetch;
	const now = options.now ?? Date.now;
	const configPath = join(userData, CONFIG_FILE);

	let fileStat: Awaited<ReturnType<typeof stat>>;
	try {
		fileStat = await stat(configPath);
	} catch {
		cache.delete(userData);
		return [];
	}
	if (!fileStat.isFile() || fileStat.size <= 0 || fileStat.size > MAX_CONFIG_BYTES) {
		cache.delete(userData);
		return [];
	}

	let rawConfig: unknown;
	try {
		rawConfig = JSON.parse(await readFile(configPath, "utf8"));
	} catch {
		cache.delete(userData);
		return [];
	}
	const parsedConfig = ConfigSchema.safeParse(rawConfig);
	if (!parsedConfig.success) {
		cache.delete(userData);
		return [];
	}
	const endpoint = parseEndpointUrl(parsedConfig.data.url, allowLoopbackHttp);
	if (!endpoint) {
		cache.delete(userData);
		return [];
	}

	const cacheKey = `${fileStat.mtimeMs}:${fileStat.size}:${endpoint}`;
	const cached = cache.get(userData);
	const currentTime = now();
	if (cached && cached.key === cacheKey && currentTime < cached.expiresAt) {
		return cached.value;
	}

	const greetings: CustomGreeting[] = [];
	try {
		const response = await fetchImpl(endpoint, {
			method: "GET",
			headers: {
				Authorization: `Bearer ${parsedConfig.data.token}`,
				Accept: "application/json",
			},
			redirect: "error",
			credentials: "omit",
			cache: "no-store",
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
		if (response.status === 200) {
			const body = await readBoundedJson(response);
			const parsedBody = ResponseSchema.safeParse(body);
			if (parsedBody.success) {
				if (parsedBody.data.greetings) {
					for (const rawItem of parsedBody.data.greetings) {
						if (greetings.length >= MAX_GREETINGS) break;
						const item = sanitizeItem(rawItem);
						if (item) greetings.push(item);
					}
				} else {
					const single = sanitizeItem(parsedBody.data);
					if (single) greetings.push(single);
				}
			}
		}
	} catch {
		// Network and parse failures stay silent so empty chats always render normally.
	}

	cache.set(userData, { key: cacheKey, expiresAt: currentTime + CACHE_TTL_MS, value: greetings });
	return greetings;
}
