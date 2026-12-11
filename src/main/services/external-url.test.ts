import { describe, expect, it } from "vitest";
import { parseSafeExternalUrl } from "./external-url";

describe("parseSafeExternalUrl", () => {
	it("accepts valid http and https URLs and returns canonical hrefs", () => {
		expect(parseSafeExternalUrl("https://example.com/docs")?.href).toBe("https://example.com/docs");
		expect(parseSafeExternalUrl("http://localhost:3000/page?a=1#top")?.href).toBe("http://localhost:3000/page?a=1#top");
		expect(parseSafeExternalUrl("HTTPS://EXAMPLE.COM/Path")?.href).toBe("https://example.com/Path");
	});

	it("accepts mailto URLs only when allowMailto is enabled and non-empty", () => {
		expect(parseSafeExternalUrl("mailto:user@example.com")).toBeNull();
		expect(parseSafeExternalUrl("mailto:user@example.com", { allowMailto: false })).toBeNull();
		expect(parseSafeExternalUrl("mailto:user@example.com", { allowMailto: true })?.href).toBe("mailto:user@example.com");
		expect(parseSafeExternalUrl("mailto:user@example.com?subject=Hi", { allowMailto: true })?.href).toBe(
			"mailto:user@example.com?subject=Hi",
		);
		expect(parseSafeExternalUrl("mailto:?subject=Hi", { allowMailto: true })?.href).toBe("mailto:?subject=Hi");
		expect(parseSafeExternalUrl("mailto:", { allowMailto: true })).toBeNull();
		expect(parseSafeExternalUrl("mailto:?", { allowMailto: true })).toBeNull();
	});

	it.each([
		"javascript:alert(1)",
		"JAVASCRIPT:alert(1)",
		"data:text/html,<script>alert(1)</script>",
		"vbscript:msgbox(1)",
		"file:///etc/passwd",
		"smb://10.0.0.1/share",
		"ftp://example.com/file.zip",
		"ms-msdt:/id",
		"search-ms:query=calc",
		"chrome://settings",
		"vomp-preview://tok/index.html",
		"about:blank",
	])("rejects disallowed scheme %s in both modes", url => {
		expect(parseSafeExternalUrl(url)).toBeNull();
		expect(parseSafeExternalUrl(url, { allowMailto: true })).toBeNull();
	});

	it.each([
		"https://example.com/\r\nX-Inject: 1",
		"https://example.com/\nfoo",
		"https://example.com/\rfoo",
		"https://example.com/\tfoo",
		"https://example.com/\u0000foo",
		"https://example.com/\u001ffoo",
		"https://example.com/\u007ffoo",
		"\nhttps://example.com/",
		"mailto:user@example.com\r\nBcc:evil@example.com",
	])("rejects ASCII control characters before URL parsing for %j", url => {
		expect(parseSafeExternalUrl(url)).toBeNull();
		expect(parseSafeExternalUrl(url, { allowMailto: true })).toBeNull();
	});

	it.each([
		"http://[bad",
		"https://",
		"http:",
		"",
		"   ",
		"missing%20card.png",
		"://example.com",
	])("rejects malformed URL syntax %j", url => {
		expect(parseSafeExternalUrl(url)).toBeNull();
		expect(parseSafeExternalUrl(url, { allowMailto: true })).toBeNull();
	});

	it("rejects non-strings and oversized URLs", () => {
		for (const bad of [null, undefined, 12345, {}, [], true]) {
			expect(parseSafeExternalUrl(bad)).toBeNull();
			expect(parseSafeExternalUrl(bad, { allowMailto: true })).toBeNull();
		}
		const oversized = `https://example.com/${"a".repeat(33_000)}`;
		expect(parseSafeExternalUrl(oversized)).toBeNull();
		expect(parseSafeExternalUrl(oversized, { allowMailto: true })).toBeNull();
	});
});
