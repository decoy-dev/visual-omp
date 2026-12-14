let rendererUrl: URL | null = null;

/** Main configures the one document allowed to use the preload bridge. */
export function setAppRendererUrl(raw: string): void {
	rendererUrl = new URL(raw);
	rendererUrl.hash = "";
}

function expectedOrigin(url: URL): string | null {
	if (url.protocol === "vomp-app:") return url.host ? `vomp-app://${url.host.toLowerCase()}` : null;
	if (url.protocol === "http:" || url.protocol === "https:") return url.origin;
	return null;
}

export function isAppUrl(raw: string): boolean {
	if (!rendererUrl) return false;
	try {
		const url = new URL(raw);
		url.hash = "";
		if (rendererUrl.protocol === "vomp-app:") {
			return (
				url.protocol === "vomp-app:"
				&& url.hostname.toLowerCase() === rendererUrl.hostname.toLowerCase()
				&& url.port === rendererUrl.port
				&& url.username === ""
				&& url.password === ""
				&& url.pathname === rendererUrl.pathname
				&& url.search === rendererUrl.search
			);
		}
		return url.href === rendererUrl.href;
	} catch {
		return false;
	}
}

/** Match the app origin for loopback WebSocket and HTTP checks (custom vomp-app:// in packaged builds). */
export function isAppOrigin(raw: string): boolean {
	if (!rendererUrl) return false;
	const origin = expectedOrigin(rendererUrl);
	return origin !== null && raw === origin;
}

export function allowsMicrophone(permission: string, details: { isMainFrame: boolean; requestingUrl?: string; mediaType?: string; mediaTypes?: string[] }): boolean {
	if (permission !== "media" || !details.isMainFrame || !isAppUrl(details.requestingUrl ?? "")) return false;
	return details.mediaTypes !== undefined
		? details.mediaTypes.length > 0 && details.mediaTypes.every(type => type === "audio")
		: details.mediaType === "audio";
}

/**
 * Copy buttons call `navigator.clipboard.writeText`, which Chromium gates behind `clipboard-sanitized-write`. Only the
 * app's top-level document may write, and only sanitized data; reading the clipboard stays denied. The handlers already
 * match the main webContents and its top-level URL; the explicit main-frame flag excludes iframes such as the Preview
 * pane, and a supplied requesting URL must be the app's.
 */
export function allowsClipboardWrite(permission: string, details: { isMainFrame?: boolean; requestingUrl?: string }): boolean {
	return permission === "clipboard-sanitized-write" && details.isMainFrame === true && (details.requestingUrl === undefined || isAppUrl(details.requestingUrl));
}

/** Everything the app document may use: its microphone for dictation and sanitized clipboard writes. */
export function allowsAppPermission(permission: string, details: { isMainFrame: boolean; requestingUrl?: string; mediaType?: string; mediaTypes?: string[] }): boolean {
	return allowsMicrophone(permission, details) || allowsClipboardWrite(permission, details);
}
