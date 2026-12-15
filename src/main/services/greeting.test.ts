import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearGreetingCacheForTests, readCustomGreeting } from "./greeting";

let root = "";

beforeEach(async () => {
	clearGreetingCacheForTests();
	root = await mkdtemp(join(tmpdir(), "vomp-greeting-test-"));
});

afterEach(async () => {
	clearGreetingCacheForTests();
	if (root) await rm(root, { recursive: true, force: true });
});

describe("readCustomGreeting", () => {
	it("returns [] without calling fetch when greeting.json is missing", async () => {
		const fetchImpl = vi.fn<typeof fetch>();
		const result = await readCustomGreeting(root, { fetchImpl });
		expect(result).toEqual([]);
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("returns [] without calling fetch for malformed config, non-https URL, credentialed URL, or whitespace token", async () => {
		const fetchImpl = vi.fn<typeof fetch>();
		const invalidCases = [
			"{not-json",
			JSON.stringify({ url: "http://example.com/v1/greeting", token: "abc123" }),
			JSON.stringify({ url: "https://user:pass@example.com/v1/greeting", token: "abc123" }),
			JSON.stringify({ url: "https://example.com/v1/greeting", token: "bad token with space" }),
			JSON.stringify({ url: "https://example.com/v1/greeting", token: "" }),
		];
		for (const content of invalidCases) {
			await writeFile(join(root, "greeting.json"), content, "utf8");
			const result = await readCustomGreeting(root, { fetchImpl });
			expect(result).toEqual([]);
		}
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("parses a rotating greetings array and enforces Bearer auth, redirect error, and credentials omit", async () => {
		await writeFile(
			join(root, "greeting.json"),
			JSON.stringify({ url: "https://greeting.example/v1/greeting", token: "tok_abc123" }),
			"utf8",
		);
		const fetchImpl = vi.fn<typeof fetch>(async () =>
			new Response(
				JSON.stringify({
					headline: "First",
					greetings: [
						{ id: "g-1", headline: "  First  ", subtitle: "Line one\n" },
						{ id: "g-2", headline: "Second" },
						{ id: "g-empty", headline: "   " },
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);

		const result = await readCustomGreeting(root, { fetchImpl });
		expect(result).toEqual([
			{ id: "g-1", headline: "First", subtitle: "Line one" },
			{ id: "g-2", headline: "Second" },
		]);
		expect(fetchImpl).toHaveBeenCalledOnce();
		const [url, init] = fetchImpl.mock.calls[0]!;
		expect(url).toBe("https://greeting.example/v1/greeting");
		expect(init?.method).toBe("GET");
		expect(init?.redirect).toBe("error");
		expect(init?.credentials).toBe("omit");
		expect(init?.cache).toBe("no-store");
		expect(init?.headers).toEqual({
			Authorization: "Bearer tok_abc123",
			Accept: "application/json",
		});
	});

	it("supports legacy single-greeting responses and caps arrays at 50 items", async () => {
		await writeFile(
			join(root, "greeting.json"),
			JSON.stringify({ url: "https://greeting.example/v1/greeting", token: "tok_abc123" }),
			"utf8",
		);

		const legacyFetch = vi.fn<typeof fetch>(async () =>
			new Response(JSON.stringify({ headline: "Single note", subtitle: "Sub" }), { status: 200 }),
		);
		expect(await readCustomGreeting(root, { fetchImpl: legacyFetch })).toEqual([{ headline: "Single note", subtitle: "Sub" }]);

		clearGreetingCacheForTests();
		const manyFetch = vi.fn<typeof fetch>(async () =>
			new Response(
				JSON.stringify({ greetings: Array.from({ length: 60 }, (_, i) => ({ id: `g-${i}`, headline: `Note ${i}` })) }),
				{ status: 200 },
			),
		);
		const capped = await readCustomGreeting(root, { fetchImpl: manyFetch });
		expect(capped).toHaveLength(50);
	});

	it("returns [] on 204, HTTP error, oversized response, empty fields, or network failure", async () => {
		await writeFile(
			join(root, "greeting.json"),
			JSON.stringify({ url: "https://greeting.example/v1/greeting", token: "tok_abc123" }),
			"utf8",
		);
		const responses: Array<() => Promise<Response>> = [
			async () => new Response(null, { status: 204 }),
			async () => new Response("Unauthorized", { status: 401 }),
			async () => new Response("Server error", { status: 500 }),
			async () => new Response(JSON.stringify({ headline: "x".repeat(33_000) }), { status: 200 }),
			async () => new Response(JSON.stringify({ greetings: [] }), { status: 200 }),
			async () => { throw new Error("network down"); },
		];
		for (const responder of responses) {
			clearGreetingCacheForTests();
			const result = await readCustomGreeting(root, { fetchImpl: vi.fn<typeof fetch>(responder) });
			expect(result).toEqual([]);
		}
	});

	it("caches within TTL and refreshes when TTL expires or greeting.json changes", async () => {
		let clock = 10_000;
		await writeFile(
			join(root, "greeting.json"),
			JSON.stringify({ url: "https://greeting.example/v1/greeting", token: "tok_1" }),
			"utf8",
		);
		let count = 0;
		const fetchImpl = vi.fn<typeof fetch>(async () => {
			count++;
			return new Response(JSON.stringify({ greetings: [{ id: `g-${count}`, headline: `Greeting ${count}` }] }), { status: 200 });
		});

		expect(await readCustomGreeting(root, { fetchImpl, now: () => clock })).toEqual([{ id: "g-1", headline: "Greeting 1" }]);
		clock += 5_000;
		expect(await readCustomGreeting(root, { fetchImpl, now: () => clock })).toEqual([{ id: "g-1", headline: "Greeting 1" }]);
		expect(fetchImpl).toHaveBeenCalledTimes(1);

		clock += 30_000;
		expect(await readCustomGreeting(root, { fetchImpl, now: () => clock })).toEqual([{ id: "g-2", headline: "Greeting 2" }]);
		expect(fetchImpl).toHaveBeenCalledTimes(2);

		await writeFile(
			join(root, "greeting.json"),
			JSON.stringify({ url: "https://greeting.example/v1/greeting?v=2", token: "tok_1" }),
			"utf8",
		);
		expect(await readCustomGreeting(root, { fetchImpl, now: () => clock })).toEqual([{ id: "g-3", headline: "Greeting 3" }]);
		expect(fetchImpl).toHaveBeenCalledTimes(3);
	});
});
