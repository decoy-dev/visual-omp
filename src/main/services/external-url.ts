const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MAX_EXTERNAL_URL_LENGTH = 32_768;

export interface SafeExternalUrlOptions {
	/** Permit `mailto:` links in addition to `http:` and `https:`. Default: `false`. */
	allowMailto?: boolean;
}

/**
 * Parse and validate an external URL before passing it to `shell.openExternal`.
 * Rejects non-strings, empty or oversized strings, ASCII control characters (checked before `new URL()`
 * can strip tabs/newlines or percent-encode NUL bytes), malformed syntax, and disallowed schemes.
 */
export function parseSafeExternalUrl(raw: unknown, options: SafeExternalUrlOptions = {}): URL | null {
	if (typeof raw !== "string") return null;
	if (raw.length === 0 || raw.length > MAX_EXTERNAL_URL_LENGTH) return null;
	if (CONTROL_CHAR_RE.test(raw)) return null;
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		return null;
	}
	if (parsed.protocol === "http:" || parsed.protocol === "https:") {
		return parsed.hostname.length > 0 ? parsed : null;
	}
	if (options.allowMailto && parsed.protocol === "mailto:") {
		return parsed.pathname.length > 0 || parsed.search.length > 0 ? parsed : null;
	}
	return null;
}
