/** Per-profile account badge colors and 1-to-2 letter email monograms, backed by `--` safe defaults. */
import { ACCOUNT_COLORS, type AccountColor } from "@shared/ipc";
import { useApp } from "./app";

export { ACCOUNT_COLORS, type AccountColor };

export const ACCOUNT_COLOR_HEX: Record<AccountColor, string> = {
	indigo: "#6366f1",
	cyan: "#0891b2",
	emerald: "#10b981",
	orange: "#f97316",
	pink: "#ec4899",
	violet: "#8b5cf6",
	blue: "#3b82f6",
	slate: "#475569",
};

const EMPTY_ACCOUNT_COLORS: Record<string, AccountColor> = {};
const ACCOUNT_COLOR_SET: ReadonlySet<string> = new Set(ACCOUNT_COLORS);

export function accountColorKey(provider: string, credentialId: number): string {
	return `${provider}:${credentialId}`;
}

/** Extract 1 or 2 leading alphanumeric uppercase characters from the email local-part or label. */
export function accountMonogram(label: string): string {
	const email = label.match(/([^\s<>@]+)@[^\s<>@]+/u);
	const raw = (email?.[1] ?? label).trim();
	const clean = raw.replace(/^[^\p{L}\p{N}]+/u, "") || raw;
	const chars = Array.from(clean);
	if (chars.length === 0) return "?";
	if (chars.length === 1) return chars[0]!.toUpperCase();
	return chars.slice(0, 2).join("").toUpperCase();
}

function stableHash(value: string): number {
	let hash = 2166136261;
	for (let i = 0; i < value.length; i++) {
		hash ^= value.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return hash >>> 0;
}

/**
 * Resolve every account's swatch color in `accounts`: explicit user overrides win, and remaining
 * accounts take deterministic collision-free defaults across peers in the same provider list.
 */
export function resolveAccountColors(
	provider: string,
	accounts: readonly { credentialId: number }[],
	saved?: Readonly<Record<string, AccountColor>>,
): Map<number, AccountColor> {
	const resolved = new Map<number, AccountColor>();
	const used = new Set<AccountColor>();

	for (const account of accounts) {
		const override = saved?.[accountColorKey(provider, account.credentialId)];
		if (override && ACCOUNT_COLOR_SET.has(override)) {
			resolved.set(account.credentialId, override);
			used.add(override);
		}
	}

	for (const account of accounts) {
		if (resolved.has(account.credentialId)) continue;
		const base = stableHash(accountColorKey(provider, account.credentialId)) % ACCOUNT_COLORS.length;
		let chosen = ACCOUNT_COLORS[base]!;
		for (let step = 0; step < ACCOUNT_COLORS.length; step++) {
			const candidate = ACCOUNT_COLORS[(base + step) % ACCOUNT_COLORS.length]!;
			if (!used.has(candidate)) {
				chosen = candidate;
				break;
			}
		}
		resolved.set(account.credentialId, chosen);
		used.add(chosen);
	}

	return resolved;
}

/** Read saved account color overrides from store (tolerating unit tests that replace `useApp`). */
export function useAccountColors(): Record<string, AccountColor> {
	if (typeof useApp !== "function") return EMPTY_ACCOUNT_COLORS;
	return useApp(state => state.prefs?.accountColors) ?? EMPTY_ACCOUNT_COLORS;
}

/** Persist a custom swatch color for `${provider}:${credentialId}`, or clear it with `null`. */
export async function setAccountColor(key: string, color: AccountColor | null): Promise<void> {
	const { prefs, setPrefs } = useApp.getState();
	if (!prefs) return;
	const { [key]: _previous, ...others } = prefs.accountColors;
	await setPrefs({ accountColors: color ? { ...others, [key]: color } : others });
}
