import type { UsageResetAccount, UsageResetCreditDetail, UsageResetListing, UsageResetOutcome, UsageResetTarget } from "@shared/contracts/usage";
import { errorText } from "../format";
import type { AccountIdentity } from "./planUsage";

const CLAUDE_PROVIDER_ID = "anthropic";
const CREDIT_ID = /^[^\s\u0000-\u001f\u007f]+$/;

export type ResetCreditUnavailableReason =
	| { kind: "notOfferedNext"; nextId: string }
	| { kind: "noneOffered" }
	| { kind: "unavailable"; reason: string | null };

/** True when a banked reset credit is still unspent and unexpired at `nowMs`. */
export function isSpendableResetCredit(credit: UsageResetCreditDetail, nowMs = Date.now()): boolean {
	if (credit.status === "expired" || credit.status === "redeemed" || (credit.remainingCount !== undefined && credit.remainingCount <= 0)) return false;
	const expiresAtMs = credit.expiresAt === undefined ? undefined : Date.parse(credit.expiresAt);
	return expiresAtMs === undefined || !Number.isFinite(expiresAtMs) || expiresAtMs > nowMs;
}

/**
 * Spendable banked credits in listing order when they clear different limits, or null when a bare
 * account target is unambiguous. Matches omp's `resetCreditChoice` rule.
 */
export function resetCreditChoices(entry: UsageResetAccount, nowMs = Date.now()): UsageResetCreditDetail[] | null {
	const credits = entry.credits ?? [];
	const groups = new Set<string>();
	const spendable: UsageResetCreditDetail[] = [];
	for (const credit of credits) {
		if (!isSpendableResetCredit(credit, nowMs)) continue;
		const key = [...new Set(credit.clears ?? [])].sort().join(",");
		groups.add(key);
		spendable.push(credit);
	}
	return groups.size > 1 ? spendable : null;
}

/** Why `credit` cannot be spent right now, or null when it is usable now. */
export function creditUnavailableReason(entry: UsageResetAccount, credit: UsageResetCreditDetail): ResetCreditUnavailableReason | null {
	if (credit.status === "redeemed" || credit.status === "expired") {
		return { kind: "unavailable", reason: credit.status };
	}
	if (!credit.id || !CREDIT_ID.test(credit.id)) {
		return { kind: "unavailable", reason: null };
	}
	if (entry.provider === CLAUDE_PROVIDER_ID && credit.id !== entry.nextCreditId) {
		return entry.nextCreditId ? { kind: "notOfferedNext", nextId: entry.nextCreditId } : { kind: "noneOffered" };
	}
	if (
		(entry.usableCount ?? 0) <= 0
		|| entry.unavailable !== null
		|| credit.usable === false
		|| (credit.status !== undefined && credit.status !== "available")
	) {
		const statusReason = credit.status !== undefined && credit.status !== "available" ? credit.status : null;
		return { kind: "unavailable", reason: entry.unavailable ?? statusReason };
	}
	return null;
}

/**
 * The entry of omp's JSON listing for the account a usage report describes, or null unless exactly
 * one entry has the same structured identity and organization. Display labels never identify a
 * spending target. Nothing is inferred from how many accounts omp lists, because spending a reset
 * cannot be undone and a stale report could describe an account omp no longer holds.
 */
export function matchResetAccount(accounts: readonly UsageResetAccount[], provider: string, identity: AccountIdentity): UsageResetAccount | null {
	if (!identity.email && !identity.accountId) return null;
	const matches = accounts.filter(entry => {
		if (entry.provider !== provider) return false;
		if (entry.accountId && identity.accountId) {
			if (entry.accountId !== identity.accountId) return false;
		} else if (!entry.email || !identity.email || entry.email.toLowerCase() !== identity.email.toLowerCase()) return false;
		if (entry.orgId && identity.orgId) return entry.orgId === identity.orgId;
		const entryOrg = entry.orgName ?? entry.orgId;
		const reportOrg = identity.orgName ?? identity.orgId;
		return entryOrg === reportOrg;
	});
	return matches.length === 1 ? (matches[0] ?? null) : null;
}

/** Whether the limits refresh after a spend is running, finished, or failed and why. */
export type ResetRefresh = { kind: "running" } | { kind: "done" } | { kind: "failed"; error: string };

/** Where the Spend a reset dialog is. */
export type ResetPhase =
	| { kind: "idle" }
	| { kind: "checking" }
	| { kind: "failed"; error: string }
	/** omp printed a listing visual-omp could not read in full. */
	| { kind: "unreadable" }
	| { kind: "unmatched" }
	| { kind: "ready"; entry: UsageResetAccount }
	| { kind: "spending"; entry: UsageResetAccount }
	/** `outcome` is null when main refused the spend (`error`), so nothing was sent to omp. */
	| { kind: "spent"; entry: UsageResetAccount; outcome: UsageResetOutcome | null; error: string | null; refresh: ResetRefresh };

export interface ResetFlowDeps {
	list(): Promise<UsageResetListing>;
	spend(target: UsageResetTarget): Promise<UsageResetOutcome>;
	/** Refreshes the limits; resolves with why that failed, or null. */
	refresh(): Promise<string | null>;
}

/**
 * The Spend a reset dialog's steps, kept apart from React so a spend's target and state stay fixed
 * however often the page rebuilds the account while omp works: once a spend starts, re-checks are
 * ignored and a listing still running can no longer replace the confirmed entry.
 */
export class ResetFlow {
	#phase: ResetPhase = { kind: "idle" };
	/** Bumped by every check, spend and close, so a late listing answer is dropped. */
	#generation = 0;
	readonly #listeners = new Set<() => void>();

	readonly #deps: ResetFlowDeps;

	constructor(deps: ResetFlowDeps) {
		this.#deps = deps;
	}

	readonly snapshot = (): ResetPhase => this.#phase;

	readonly subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	#set(phase: ResetPhase): void {
		this.#phase = phase;
		for (const listener of this.#listeners) listener();
	}

	/** Reads omp's listing and finds this account in it; ignored while a spend runs or shows its answer. */
	check(provider: string, identity: AccountIdentity): void {
		if (this.#phase.kind === "spending" || this.#phase.kind === "spent") return;
		const generation = ++this.#generation;
		this.#set({ kind: "checking" });
		this.#deps.list().then(
			listing => {
				if (generation !== this.#generation) return;
				if (!listing.readable) return this.#set({ kind: "unreadable" });
				const entry = matchResetAccount(listing.accounts, provider, identity);
				this.#set(entry ? { kind: "ready", entry } : { kind: "unmatched" });
			},
			error => {
				if (generation === this.#generation) this.#set({ kind: "failed", error: errorText(error) });
			},
		);
	}

	/** Spends one reset of the entry the dialog confirmed, then refreshes the limits. Never retries. */
	async spend(creditId?: string): Promise<void> {
		const phase = this.#phase;
		if (phase.kind !== "ready") return;
		const { entry } = phase;
		const choices = resetCreditChoices(entry);
		if (choices !== null) {
			const chosen = creditId ? choices.find(credit => credit.id === creditId) : undefined;
			if (!chosen || creditUnavailableReason(entry, chosen) !== null) return;
		}
		this.#generation++;
		this.#set({ kind: "spending", entry });
		let outcome: UsageResetOutcome | null = null;
		let error: string | null = null;
		try {
			const target: UsageResetTarget = {
				provider: entry.provider,
				credentialId: entry.credentialId,
				...(creditId ? { creditId } : {}),
			};
			outcome = await this.#deps.spend(target);
		} catch (err) {
			error = errorText(err);
		}
		this.#set({ kind: "spent", entry, outcome, error, refresh: { kind: "running" } });
		await this.refreshLimits();
	}

	/** Refreshes the limits after a spend ("Refresh limits" retries a failed refresh). */
	async refreshLimits(): Promise<void> {
		const phase = this.#phase;
		if (phase.kind !== "spent") return;
		this.#set({ ...phase, refresh: { kind: "running" } });
		const error = await this.#deps.refresh();
		const current = this.#phase;
		if (current.kind !== "spent" || current.entry !== phase.entry) return;
		this.#set({ ...current, refresh: error === null ? { kind: "done" } : { kind: "failed", error } });
	}

	/** The dialog closed. A spend still running keeps going and its answer shows when the dialog reopens. */
	close(): void {
		if (this.#phase.kind === "spending") return;
		this.#generation++;
		this.#set({ kind: "idle" });
	}
}
