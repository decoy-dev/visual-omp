import { readFile } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { app, protocol } from "electron";
import { PREVIEW_SCHEME_PRIVILEGES } from "./preview-protocol";

export const APP_SCHEME = "vomp-app";
export const APP_HOST = "app";
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
export const APP_DOCUMENT_URL = `${APP_ORIGIN}/index.html`;

export const APP_SCHEME_PRIVILEGES = {
	scheme: APP_SCHEME,
	privileges: {
		standard: true,
		secure: true,
		supportFetchAPI: true,
		corsEnabled: true,
		stream: true,
	},
} as const;

const MIME_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".cjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".ico": "image/x-icon",
	".woff2": "font/woff2",
	".woff": "font/woff",
	".ttf": "font/ttf",
	".otf": "font/otf",
	".wasm": "application/wasm",
	".txt": "text/plain; charset=utf-8",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".ogg": "audio/ogg",
};

const BLOCKED_ROOT_FILES = new Set(["renderer-chunks.json", "renderer-bundle-size.json"]);
let registered = false;

/** Register all custom schemes before app.whenReady() in a single Electron call. */
export function registerPrivilegedSchemes(): void {
	protocol.registerSchemesAsPrivileged([APP_SCHEME_PRIVILEGES, PREVIEW_SCHEME_PRIVILEGES]);
}

function rawPathnameHasTraversal(rawUrl: string): boolean {
	const withoutQueryOrHash = rawUrl.split(/[?#]/, 1)[0] ?? "";
	const schemeIdx = withoutQueryOrHash.indexOf("://");
	const pathStart = schemeIdx >= 0 ? withoutQueryOrHash.indexOf("/", schemeIdx + 3) : -1;
	if (pathStart < 0) return false;
	const rawPath = withoutQueryOrHash.slice(pathStart);
	for (const part of rawPath.split("/")) {
		if (!part) continue;
		let decoded: string;
		try {
			decoded = decodeURIComponent(part);
		} catch {
			return true;
		}
		if (decoded === "." || decoded === ".." || decoded.includes("\\") || decoded.includes("/") || decoded.includes("\0")) {
			return true;
		}
	}
	return false;
}

export async function handleAppRequest(request: Request, rendererDir: string): Promise<Response> {
	if (request.method !== "GET" && request.method !== "HEAD") {
		return new Response("Method Not Allowed", { status: 405 });
	}
	if (rawPathnameHasTraversal(request.url)) {
		return new Response("Forbidden", { status: 403 });
	}

	let url: URL;
	try {
		url = new URL(request.url);
	} catch {
		return new Response("Forbidden", { status: 403 });
	}

	if (
		url.protocol !== `${APP_SCHEME}:`
		|| url.hostname.toLowerCase() !== APP_HOST
		|| url.username !== ""
		|| url.password !== ""
		|| url.port !== ""
	) {
		return new Response("Forbidden", { status: 403 });
	}

	const rawSegments = url.pathname.split("/").filter(Boolean);
	const segments: string[] = [];
	for (const segment of rawSegments) {
		let decoded: string;
		try {
			decoded = decodeURIComponent(segment);
		} catch {
			return new Response("Forbidden", { status: 403 });
		}
		if (!decoded || decoded === "." || decoded === ".." || decoded.includes("\0") || decoded.includes("/") || decoded.includes("\\")) {
			return new Response("Forbidden", { status: 403 });
		}
		segments.push(decoded);
	}
	if (segments.length === 0) segments.push("index.html");

	const fileName = segments[segments.length - 1] ?? "";
	const lowerName = fileName.toLowerCase();
	if (lowerName.endsWith(".map") || (segments.length === 1 && BLOCKED_ROOT_FILES.has(lowerName))) {
		return new Response("Not Found", { status: 404 });
	}

	const root = resolve(rendererDir);
	const target = resolve(root, ...segments);
	const rel = relative(root, target);
	if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
		return new Response("Forbidden", { status: 403 });
	}

	try {
		const bytes = await readFile(target);
		const contentType = MIME_TYPES[extname(fileName).toLowerCase()] ?? "application/octet-stream";
		const headers = new Headers({
			"Content-Type": contentType,
			"X-Content-Type-Options": "nosniff",
		});
		return new Response(request.method === "HEAD" ? null : new Uint8Array(bytes), { status: 200, headers });
	} catch {
		return new Response("Not Found", { status: 404 });
	}
}

export function registerAppProtocol(rendererDir: string): void {
	if (registered) return;
	registered = true;
	const handler = (request: Request) => handleAppRequest(request, rendererDir);
	if (app.isReady()) protocol.handle(APP_SCHEME, handler);
	else void app.whenReady().then(() => protocol.handle(APP_SCHEME, handler));
}
