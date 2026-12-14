import { homedir } from "node:os";
import type { SecretSummary } from "@shared/contracts/secrets";
import { compareSemver } from "@shared/semver";
import { handle } from "../ipc";
import { runOmp } from "../omp/cli";
import { ompStatus } from "../omp/locate";

const SECRETS_MIN_VERSION = "19.4.2";
const SECRETS_TIMEOUT_MS = 10_000;

function toSecretSummary(entry: unknown): SecretSummary | null {
	if (typeof entry === "string") {
		const name = entry.trim();
		return name ? { name, handle: name, masked: "••••••" } : null;
	}
	if (!entry || typeof entry !== "object") return null;
	const record = entry as Record<string, unknown>;
	const rawName = typeof record.name === "string" ? record.name : typeof record.handle === "string" ? record.handle : typeof record.key === "string" ? record.key : "";
	const name = rawName.trim();
	if (!name) return null;
	const handle = typeof record.handle === "string" && record.handle.trim() ? record.handle.trim() : name;
	// Strictly never read or forward record.value; only accept an explicitly masked display string.
	const rawMasked = typeof record.masked === "string" ? record.masked.trim() : "";
	const masked = rawMasked || "••••••";
	const scope = typeof record.scope === "string" && record.scope.trim() ? record.scope.trim() : undefined;
	const id = typeof record.id === "number" || typeof record.id === "string" ? record.id : undefined;
	return {
		...(id !== undefined ? { id } : {}),
		name,
		handle,
		masked,
		...(scope ? { scope } : {}),
	};
}

/** Parse omp secrets list output without ever returning raw secret values. */
export function parseSecretListOutput(stdout: string): SecretSummary[] {
	const trimmed = stdout.trim();
	if (!trimmed) return [];
	if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
		try {
			const parsed: unknown = JSON.parse(trimmed);
			const items = Array.isArray(parsed)
				? parsed
				: parsed && typeof parsed === "object" && Array.isArray((parsed as { secrets?: unknown[] }).secrets)
					? (parsed as { secrets: unknown[] }).secrets
					: [];
			return items.map(toSecretSummary).filter((item): item is SecretSummary => item !== null);
		} catch {
			return [];
		}
	}
	const summaries: SecretSummary[] = [];
	for (const line of trimmed.split(/\r?\n/)) {
		const clean = line.trim();
		if (!clean || /^no secrets/i.test(clean)) continue;
		const match = /^([A-Za-z0-9_.:-]+)(?:\s+\((global|project|session)\))?(?:\s+([•*]{2,}\S*))?/.exec(clean);
		if (!match?.[1]) continue;
		summaries.push({
			name: match[1],
			handle: match[1],
			masked: match[3] || "••••••",
			...(match[2] ? { scope: match[2] } : {}),
		});
	}
	return summaries;
}

export function register(): void {
	handle("secrets:list", async cwd => {
		const status = await ompStatus().catch(() => null);
		if (typeof status?.version === "string" && compareSemver(status.version, SECRETS_MIN_VERSION) < 0) {
			return [];
		}
		const runDir = cwd || homedir();
		const jsonResult = await runOmp(["secrets", "list", "--json"], { cwd: runDir, timeoutMs: SECRETS_TIMEOUT_MS }).catch(() => null);
		if (jsonResult?.code === 0 && jsonResult.stdout.trim()) {
			return parseSecretListOutput(jsonResult.stdout);
		}
		const textResult = await runOmp(["secrets", "list"], { cwd: runDir, timeoutMs: SECRETS_TIMEOUT_MS }).catch(() => null);
		if (textResult?.code === 0 && textResult.stdout.trim()) {
			return parseSecretListOutput(textResult.stdout);
		}
		return [];
	});
}
