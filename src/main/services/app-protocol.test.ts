import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PREVIEW_SCHEME } from "@shared/contracts/preview";

const electron = vi.hoisted(() => ({
	isReady: vi.fn(() => false),
	whenReady: vi.fn(async () => undefined),
	schemes: vi.fn(),
	handle: vi.fn(),
}));

vi.mock("electron", () => ({
	app: { isReady: electron.isReady, whenReady: electron.whenReady },
	protocol: { registerSchemesAsPrivileged: electron.schemes, handle: electron.handle },
}));

import { APP_DOCUMENT_URL, APP_SCHEME, handleAppRequest, registerAppProtocol, registerPrivilegedSchemes } from "./app-protocol";

let rendererDir: string;

beforeEach(() => {
	rendererDir = mkdtempSync(join(tmpdir(), "vomp-app-proto-"));
	mkdirSync(join(rendererDir, "assets"), { recursive: true });
	writeFileSync(join(rendererDir, "index.html"), "<!doctype html><html><body>ok</body></html>", "utf8");
	writeFileSync(join(rendererDir, "assets", "app.js"), "console.log('ok');\n", "utf8");
	writeFileSync(join(rendererDir, "assets", "styles.css"), "body{}\n", "utf8");
	writeFileSync(join(rendererDir, "assets", "icon.svg"), "<svg></svg>\n", "utf8");
	writeFileSync(join(rendererDir, "assets", "app.js.map"), "{}\n", "utf8");
	writeFileSync(join(rendererDir, "renderer-chunks.json"), "{}\n", "utf8");
	writeFileSync(join(rendererDir, "renderer-bundle-size.json"), "{}\n", "utf8");
});

afterEach(() => {
	rmSync(rendererDir, { recursive: true, force: true });
	vi.clearAllMocks();
});

describe("app-protocol", () => {
	it("registers vomp-app and vomp-preview together in a single registerSchemesAsPrivileged call", () => {
		registerPrivilegedSchemes();
		expect(electron.schemes).toHaveBeenCalledOnce();
		const firstCall = electron.schemes.mock.calls[0];
		expect(firstCall).toBeDefined();
		expect(firstCall?.[0]).toEqual([
			{ scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
			{ scheme: PREVIEW_SCHEME, privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true } },
		]);
	});

	it("serves index.html and static assets with MIME headers and X-Content-Type-Options: nosniff", async () => {
		for (const url of [APP_DOCUMENT_URL, "vomp-app://app/", "vomp-app://app/index.html#settings"]) {
			const res = await handleAppRequest(new Request(url), rendererDir);
			expect(res.status, url).toBe(200);
			expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
			expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
			expect(await res.text()).toContain("<body>ok</body>");
		}

		const js = await handleAppRequest(new Request("vomp-app://app/assets/app.js"), rendererDir);
		expect(js.status).toBe(200);
		expect(js.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
		expect(js.headers.get("X-Content-Type-Options")).toBe("nosniff");

		const css = await handleAppRequest(new Request("vomp-app://app/assets/styles.css"), rendererDir);
		expect(css.status).toBe(200);
		expect(css.headers.get("Content-Type")).toBe("text/css; charset=utf-8");

		const svg = await handleAppRequest(new Request("vomp-app://app/assets/icon.svg"), rendererDir);
		expect(svg.status).toBe(200);
		expect(svg.headers.get("Content-Type")).toBe("image/svg+xml");

		const head = await handleAppRequest(new Request(APP_DOCUMENT_URL, { method: "HEAD" }), rendererDir);
		expect(head.status).toBe(200);
		expect(await head.text()).toBe("");
	});

	it("rejects unsafe methods, foreign hosts, credentials, traversal, and blocks maps or missing files", async () => {
		const post = await handleAppRequest(new Request(APP_DOCUMENT_URL, { method: "POST" }), rendererDir);
		expect(post.status).toBe(405);

		for (const badUrl of [
			"vomp-app://evil/index.html",
			"vomp-app://app:8080/index.html",
			"https://app.example/index.html",
			"file:///etc/passwd",
			"vomp-app://app/assets/%00index.html",
			"vomp-app://app/assets/foo\\bar",
			"vomp-app://app/assets/foo%5cbar",
		]) {
			const res = await handleAppRequest(new Request(badUrl), rendererDir);
			expect(res.status, badUrl).toBe(403);
		}
		for (const rawBadUrl of [
			"vomp-app://app/../secret",
			"vomp-app://app/%2e%2e/secret",
			"vomp-app://app/%2e/index.html",
			"vomp-app://user:pass@app/index.html",
		]) {
			const res = await handleAppRequest({ method: "GET", url: rawBadUrl } as unknown as Request, rendererDir);
			expect(res.status, rawBadUrl).toBe(403);
		}

		writeFileSync(join(rendererDir, "assets", "INDEX.JS.MAP"), "{}\n", "utf8");
		writeFileSync(join(rendererDir, "Renderer-Chunks.json"), "{}\n", "utf8");
		for (const notFoundUrl of [
			"vomp-app://app/assets/app.js.map",
			"vomp-app://app/assets/INDEX.JS.MAP",
			"vomp-app://app/renderer-chunks.json",
			"vomp-app://app/Renderer-Chunks.json",
			"vomp-app://app/renderer-bundle-size.json",
			"vomp-app://app/missing.js",
		]) {
			const res = await handleAppRequest(new Request(notFoundUrl), rendererDir);
			expect(res.status, notFoundUrl).toBe(404);
		}
	});

	it("registers the protocol handler at most once", () => {
		electron.isReady.mockReturnValue(true);
		registerAppProtocol(rendererDir);
		registerAppProtocol(rendererDir);
		expect(electron.handle).toHaveBeenCalledExactlyOnceWith(APP_SCHEME, expect.any(Function));
	});
});
