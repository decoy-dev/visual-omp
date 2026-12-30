/**
 * Provider usage limits (`omp usage --json`), usage-limit history (`omp usage --history --json`),
 * per-client token burn (`omp usage clients --json`) and local cost/token statistics
 * (`omp stats --json`).
 *
 * Shapes mirror omp's own types (`@oh-my-pi/pi-ai` usage types, `omp-stats` DashboardStats) with
 * the heavy provider-specific `raw` payload already dropped by omp.
 *
 * omp gaps: `omp stats --json` always reports omp's default dashboard range (the last 24 hours) and
 * has no range flag; the frustration/tools/providers/gain views are available through the separate
 * `omp stats` browser dashboard. `omp stats --summary` prints a text rendering of a
 * subset of the same data, so it has no channel of its own.
 */

/** Unit of a {@link UsageAmount}. */
export type UsageUnit = "percent" | "tokens" | "requests" | "credits" | "usd" | "kwh" | "minutes" | "bytes" | "unknown";

/** Provider-reported health of a limit. */
export type UsageStatus = "ok" | "warning" | "exhausted" | "unknown";

/** Time window of a limit (e.g. 5h, 7d, monthly). */
export interface UsageWindow {
	/** Stable identifier, e.g. `5h`, `7d`, `monthly`. */
	id: string;
	/** Human label, e.g. `5 Hour`, `7 days`. */
	label: string;
	/** Window duration in ms, when known. */
	durationMs?: number;
	/** Epoch ms the window resets. */
	resetsAt?: number;
	/** Verb shown before the reset countdown (`tick`, `regen`); omp defaults to "resets". */
	resetLabel?: string;
}

/** Quantitative usage of one limit. Any subset may be present; see {@link UsageLimit}. */
export interface UsageAmount {
	used?: number;
	limit?: number;
	remaining?: number;
	/** 0..1 (above 1 means overage). */
	usedFraction?: number;
	/** 0..1. */
	remainingFraction?: number;
	unit: UsageUnit;
}

/** `UsageScope.tier` of a budget that meters only media (image, speech, video) requests; it never gates chat. */
export const MEDIA_USAGE_TIER = "media";

/** What a limit applies to. */
export interface UsageScope {
	provider: string;
	accountId?: string;
	projectId?: string;
	orgId?: string;
	modelId?: string;
	tier?: string;
	windowId?: string;
	/** Quota shared across models/accounts. */
	shared?: boolean;
	/** Identity shared by routing-specific copies of one upstream quota. */
	sharedGroup?: string;
}

/** A model's share of usage so far, not a limit or a fraction of the full allowance. */
export interface UsageModelShare {
	modelId: string;
	usedPercentage: number;
}

/**
 * One limit window or quota bucket of an account. omp resolves the used fraction as:
 * `amount.usedFraction` > `used / limit` > `used / 100` for percent units > `1 - remainingFraction`.
 */
export interface UsageLimit {
	/** Stable id, e.g. `anthropic:5h`. */
	id: string;
	label: string;
	scope: UsageScope;
	window?: UsageWindow;
	amount: UsageAmount;
	status?: UsageStatus;
	/** Informational breakdown of this limit's consumption, excluded from quota decisions. */
	modelUsages?: UsageModelShare[];
	notes?: string[];
}

/** One banked rate-limit reset credit (OpenAI Codex credits, Claude reset grants). */
export interface UsageResetCreditDetail {
	id?: string;
	title?: string;
	/** Provider reset program/family. */
	program?: string;
	/** Resets still banked in this credit. */
	remainingCount?: number;
	/** Redeemable now. */
	usable?: boolean;
	/** Redemption requires an exhausted covered limit. */
	requiresLimit?: boolean;
	/** {@link UsageLimit.id}s this credit resets. */
	clears?: string[];
	/** Limit ids currently preventing redemption. */
	blocking?: string[];
	/** Used fraction of each covered limit, keyed by limit id. */
	usedFractions?: Record<string, number>;
	/** ISO timestamp. */
	grantedAt?: string;
	/** ISO timestamp after which the credit can no longer be redeemed. */
	expiresAt?: string;
	/** Backend status, e.g. `available`, `redeemed`. */
	status?: string;
}

/** Saved/banked rate-limit resets of an account (read-only; redeeming happens inside omp). */
export interface UsageResetCredits {
	/** Banked resets, including ones not usable right now. */
	availableCount: number;
	/** Resets redeemable now. */
	redeemableCount?: number;
	/** Credit the provider would redeem next. */
	nextCreditId?: string;
	eligible?: boolean;
	/** Why the program or its credits are unavailable. */
	reason?: string;
	/** ISO timestamp until which redemption is cooling down. */
	cooldownUntil?: string;
	credits?: UsageResetCreditDetail[];
}

/** Where an account's next ordinary request is paid from, as the provider reports it. */
export type UsageCreditFunding = "included" | "credits" | "blocked" | "unknown";

/**
 * Purchased usage credits an account can spend once its included allowance is spent.
 * Provider credit units, not USD, and separate from saved resets ({@link UsageResetCredits}).
 */
export interface UsageCredits {
	/** Provider's exact decimal balance; `null` when absent or non-decimal (unknown, not zero). */
	balance: string | null;
	unit: "credits";
	/** The account holds credits it can spend. */
	hasCredits?: boolean;
	/** Credits never run out for this account. */
	unlimited?: boolean;
	/** The account's credit overage cap is reached; credits cannot fund more requests. */
	overageLimitReached?: boolean;
	/** The workspace spend control is reached; credits cannot fund more requests. */
	spendCapReached?: boolean;
	/** Provider verdict on included plan usage alone, before credits fund any overage. */
	includedUsageAllowed?: boolean;
	/** Where the account's next ordinary request is paid from. */
	funding: UsageCreditFunding;
}

/** Account-wide routing diagnostics supplied by omp, without a model or session context. */
export interface UsagePolicy {
	priority: number;
	reservePct: number;
	reserveSource: "global" | "override";
	reclaimAbovePct?: number;
	state: "eligible" | "inside-reserve" | "exhausted" | "unknown";
	remainingPct?: number;
}

/** Usage report of one provider account. */
export interface UsageReport {
	/** Provider id, e.g. `anthropic`, `openai-codex`. */
	provider: string;
	/** Epoch ms the report was fetched (reports are cached by omp). */
	fetchedAt: number;
	limits: UsageLimit[];
	resetCredits?: UsageResetCredits;
	/** Purchased credit balance and spend state, when the provider reports them. */
	credits?: UsageCredits;
	policy?: UsagePolicy;
	/** Provider-wide disclaimers shown once above the account's limits. */
	notes?: string[];
	/**
	 * Provider-specific account metadata. Common keys: `email`, `accountId`, `orgId`, `orgName`,
	 * `projectId`, `planType`, `endpoint`.
	 */
	metadata?: Record<string, unknown>;
}

/** A stored credential whose provider has a usage endpoint but produced no report. */
export interface UsageAccountIdentity {
	provider: string;
	type: "api_key" | "oauth";
	email?: string;
	accountId?: string;
	projectId?: string;
	enterpriseUrl?: string;
	orgId?: string;
	orgName?: string;
	/** Epoch ms of the interactive login that minted the OAuth grant. */
	authorizedAt?: number;
	policy?: UsagePolicy;
}

/** A credential omp auto-disabled (e.g. revoked or expired grant) that needs the user's attention. */
export interface DisabledCredential {
	/** Auth database row id. */
	id: number;
	provider: string;
	type: "api_key" | "oauth";
	email?: string;
	accountId?: string;
	orgId?: string;
	orgName?: string;
	/** Verbatim disable cause. */
	cause: string;
	/** Epoch ms the credential was disabled. */
	disabledAtMs?: number;
}

/** Pooled capacity of one provider window across all reporting accounts. */
export interface ProviderWindowStat {
	/** Compact window label, e.g. `5h`, `7d`. */
	window: string;
	durationMs?: number;
	/** Meter identity when a provider keeps independent meters in one window. */
	meter?: string;
	/** Accounts reporting a limit in this window. */
	accounts: number;
	/** Sum of each account's used fraction — accounts' worth of quota burned. */
	usedAccounts: number;
	/** Accounts' worth of quota still available. */
	remainingAccounts: number;
}

/** `omp usage --json`. */
export interface UsageLimitsSnapshot {
	/** Epoch ms. */
	generatedAt: number;
	reports: UsageReport[];
	/** Accounts with a usage-capable provider that returned no report. */
	accountsWithoutUsage: UsageAccountIdentity[];
	/** Auto-disabled credentials worth surfacing. */
	disabledCredentials: DisabledCredential[];
	/** Pooled window capacity per provider id. */
	capacity: Record<string, ProviderWindowStat[]>;
}

export interface UsageLimitsOptions {
	/** Only this provider id (e.g. `anthropic`). */
	provider?: string;
	/** Mask emails/account ids/org names with shortest-unique prefixes (for screenshots). */
	redact?: boolean;
	/** Run `omp usage invalidate` first so omp refetches from the providers instead of its cache. */
	refresh?: boolean;
}

/** One hourly-ish snapshot of one limit window of one account. */
export interface UsageHistoryEntry {
	/** Epoch ms the report was fetched. */
	recordedAt: number;
	provider: string;
	/** Stable credential identity key. */
	accountKey: string;
	email?: string;
	accountId?: string;
	/** {@link UsageLimit.id}. */
	limitId: string;
	label: string;
	windowLabel?: string;
	/** 0..1 when resolvable. */
	usedFraction?: number;
	status?: UsageStatus;
	/** Epoch ms the window resets. */
	resetsAt?: number;
}

/** `omp usage --history --json`. */
export interface UsageHistory {
	generatedAt: number;
	/** Inclusive lower bound of `entries[].recordedAt` (epoch ms). */
	sinceMs: number;
	/** Oldest first, as recorded. Empty when omp has no snapshots yet. */
	entries: UsageHistoryEntry[];
}

export interface UsageHistoryOptions {
	provider?: string;
	redact?: boolean;
}

/** One client's usage for one provider (and app label). */
export interface ClientProviderUsage {
	/** App label the usage was reported under (e.g. `omp`); absent for legacy rows. */
	app?: string;
	provider: string;
	requests: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	costUsd: number;
}

/** One machine/install that burned tokens through the auth broker. */
export interface ClientUsageSummary {
	/** Stable per-machine install id. */
	installId: string;
	hostname?: string;
	/** Epoch ms. */
	firstSeen: number;
	/** Epoch ms. */
	lastSeen: number;
	providers: ClientProviderUsage[];
}

/**
 * `omp usage clients --json`. Data comes from the auth broker when one is configured
 * (`OMP_AUTH_BROKER_URL`), else from the local agent database, which only has rows on a broker host
 * — so `clients` is commonly empty.
 */
export interface ClientUsage {
	generatedAt: number;
	sinceMs: number;
	clients: ClientUsageSummary[];
}

/** Aggregated request stats for a model, folder, or everything. */
export interface AggregatedStats {
	totalRequests: number;
	successfulRequests: number;
	failedRequests: number;
	/** 0..1. */
	errorRate: number;
	totalInputTokens: number;
	totalOutputTokens: number;
	totalCacheReadTokens: number;
	totalCacheWriteTokens: number;
	/** Share of prompt input tokens served from cache, 0..1. */
	cacheRate: number;
	/** Prompt-input cost saved vs uncached billing, 0..1 (negative when cache writes cost more). */
	cacheSavings: number;
	/** API-equivalent USD estimate. */
	totalCost: number;
	/** Requests with token usage but no public-equivalent price (their cost is excluded). */
	unpricedRequests: number;
	totalPremiumRequests: number;
	/** ms. */
	avgDuration: number | null;
	/** Time to first token, ms. */
	avgTtft: number | null;
	avgTokensPerSecond: number | null;
	/** Epoch ms of the first/last request in range (0 when there are none). */
	firstTimestamp: number;
	lastTimestamp: number;
}

export interface ModelStats extends AggregatedStats {
	model: string;
	provider: string;
}

export interface FolderStats extends AggregatedStats {
	/** Project folder as omp's stats key it (session-directory derived, e.g. `/private-tmp/`). */
	folder: string;
}

/** Which agent produced the usage: `main`, `subagent` (task agents) or `advisor`. */
export type StatsAgentType = "main" | "subagent" | "advisor";

export interface AgentTypeStats {
	agentType: StatsAgentType;
	totalRequests: number;
	totalInputTokens: number;
	totalOutputTokens: number;
	totalCacheReadTokens: number;
	totalCacheWriteTokens: number;
	totalCost: number;
}

/** Request/token/cost bucket (hourly for the 24h range). */
export interface TimeSeriesPoint {
	/** Bucket start, epoch ms. */
	timestamp: number;
	requests: number;
	errors: number;
	tokens: number;
	cost: number;
}

export interface ModelTimeSeriesPoint {
	timestamp: number;
	model: string;
	provider: string;
	requests: number;
}

export interface ModelPerformancePoint {
	timestamp: number;
	model: string;
	provider: string;
	requests: number;
	avgTtft: number | null;
	avgTokensPerSecond: number | null;
}

/** Daily cost bucket per model. */
export interface CostTimeSeriesPoint {
	/** Day start, epoch ms. */
	timestamp: number;
	model: string;
	provider: string;
	cost: number;
	unpricedRequests: number;
	costInput: number;
	costOutput: number;
	costCacheRead: number;
	costCacheWrite: number;
	requests: number;
}

/** `omp stats --json` — the last 24 hours. */
export interface UsageStats {
	overall: AggregatedStats;
	/** Busiest first. */
	byModel: ModelStats[];
	/** Busiest first. */
	byFolder: FolderStats[];
	byAgentType: AgentTypeStats[];
	timeSeries: TimeSeriesPoint[];
	modelSeries: ModelTimeSeriesPoint[];
	modelPerformanceSeries: ModelPerformancePoint[];
	costSeries: CostTimeSeriesPoint[];
}

/**
 * One stored account in `omp usage reset --json`, which reads each Codex and Claude sign-in's
 * saved resets live from the provider. omp spends a reset through `omp usage reset <target>`.
 */
export interface UsageResetAccount {
	/** Provider id, e.g. `openai-codex`, `anthropic`. */
	provider: string;
	/** omp's stored credential id; `<provider>/<credentialId>` is the `omp usage reset` target. */
	credentialId: number;
	/** omp's label: the email (else the account id), then ` · ` and the organization when it has one. */
	label: string;
	/** Structured identity from omp's JSON listing; labels are display text only. */
	email?: string;
	accountId?: string;
	orgId?: string;
	orgName?: string;
	/** Saved resets, including ones not usable now; null when omp couldn't read them. */
	savedCount: number | null;
	/** Resets omp could spend now; null when omp couldn't read them. */
	usableCount: number | null;
	/** ISO timestamp of the soonest expiry, as omp prints it. */
	expiresAt: string | null;
	/** omp's reason none can be spent now (`0 usable now (…)`), or why it couldn't read them (`unavailable (…)`). */
	unavailable: string | null;
	/** Credit id omp says the provider offers next, when reported. */
	nextCreditId?: string;
	/** Banked credits listed by `omp usage reset --json` (omp 19.8.10+). */
	credits?: UsageResetCreditDetail[];
}

/** omp's `omp usage reset --json` listing as visual-omp read it. */
export interface UsageResetListing {
	/**
	 * Whether every account passed the JSON schema. False for malformed data; nothing may be spent
	 * from a partly understood listing.
	 */
	readable: boolean;
	/** The accounts read; empty when omp reports none or the listing is unreadable. */
	accounts: UsageResetAccount[];
}

/** `provider/credentialId[:creditId]`, the `omp usage reset` target. */
export interface UsageResetTarget {
	provider: string;
	credentialId: number;
	creditId?: string;
}

/** What omp printed after `omp usage reset <target>`. */
export interface UsageResetOutcome {
	/** omp's printed message, verbatim; empty when it printed nothing. */
	output: string;
	/** CLI exit code; absent only when execution could not produce an exit status. */
	exitCode?: number;
	/**
	 * True only when omp exited successfully. A failed or interrupted command is never retried
	 * automatically, because a reset may already have been spent before interruption.
	 */
	confirmed: boolean;
}

declare module "../ipc" {
	interface IpcInvokeMap {
		/**
		 * Live provider limits for every authenticated account (`omp usage --json`). omp serves cached
		 * reports when fresh; `refresh` invalidates the cache first (`omp usage invalidate`), which
		 * makes omp hit the provider APIs (network; can take several seconds).
		 */
		"usage:limits": { args: [options?: UsageLimitsOptions]; result: UsageLimitsSnapshot };
		/** Recorded usage-limit snapshots over the last `days` (default 7). Local, fast. */
		"usage:history": { args: [days?: number, options?: UsageHistoryOptions]; result: UsageHistory };
		/** Per-client token burn over the last `days` (default 7); see {@link ClientUsage}. */
		"usage:clients": { args: [days?: number]; result: ClientUsage };
		/**
		 * Cost/token statistics for the last 24 hours (`omp stats --json`). omp first ingests new
		 * session files into its stats database, so the first call can take tens of seconds;
		 * concurrent calls share one run.
		 */
		"usage:stats": { args: []; result: UsageStats };
		/**
		 * omp's live saved-reset listing (`omp usage reset --json`).
		 * Read-only; the provider calls take a second or more.
		 */
		"usage:resetAccounts": { args: []; result: UsageResetListing };
		/**
		 * Spends one saved reset through `omp usage reset <provider>/<credentialId>` and returns what
		 * omp printed plus its exit code. Irreversible; omp decides whether to spend.
		 * Rejects without sending anything while a spend for the same target is running.
		 */
		"usage:spendReset": { args: [target: UsageResetTarget]; result: UsageResetOutcome };
	}
}
