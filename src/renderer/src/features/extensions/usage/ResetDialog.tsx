/**
 * Usage & limits → Spend a saved reset (DESIGN §4.18). Opening the dialog asks omp for its live
 * `omp usage reset --json` listing and finds this account in it, so the dialog states which stored sign-in omp
 * would spend from and whether it can spend one now. Confirming runs `omp usage reset <provider>/<credential id>`
 * (`usage:spendReset`), shows what omp printed with its exit status and refreshes the limits. The steps
 * live in {@link ResetFlow}, which keeps the confirmed target fixed while omp works.
 */
import { useEffect, useId, useMemo, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Button, cn, Dialog, DialogContent, Notice, Spinner } from "@/ui";
import { focusRing } from "@/ui/styles";
import { checkUsageLimits } from "./limitsStore";
import type { AccountLimits } from "./planUsage";
import { creditUnavailableReason, resetCreditChoices, ResetFlow } from "./resets";

export interface ResetDialogProps {
	open: boolean;
	onOpenChange(open: boolean): void;
	/** Provider id (`openai-codex`, `anthropic`, `stencil`). */
	provider: string;
	/** Product name ("Codex"). */
	providerName: string;
	account: AccountLimits;
	/** How the account is named on the page, with its organization. */
	accountName: string;
	/** Names of the account's limits omp's last report says the next reset clears; empty when it doesn't say. */
	clears: string[];
	/** Labels for limit ids on this account, used to describe per-credit coverage. */
	limitLabels?: ReadonlyMap<string, string>;
}

export function ResetDialog({ open, onOpenChange, provider, providerName, account, accountName, clears, limitLabels }: ResetDialogProps) {
	const { t, i18n } = useTranslation("extensions");
	const radioGroupName = useId();
	const flow = useMemo(
		() =>
			new ResetFlow({
				list: () => window.vomp.invoke("usage:resetAccounts"),
				spend: target => window.vomp.invoke("usage:spendReset", target),
				refresh: checkUsageLimits,
			}),
		[],
	);
	const phase = useSyncExternalStore(flow.subscribe, flow.snapshot);
	const [attempt, setAttempt] = useState(0);
	const [selectedCreditId, setSelectedCreditId] = useState<string | null>(null);
	// The snapshot is rebuilt on every poll, so the effect keys on the identity's values; the flow
	// itself ignores checks while a spend runs.
	const { accountId, email, orgId, orgName } = account.identity;
	useEffect(() => {
		if (open) flow.check(provider, { accountId, email, orgId, orgName });
		else {
			setSelectedCreditId(null);
			flow.close();
		}
	}, [flow, open, attempt, provider, accountId, email, orgId, orgName]);

	const spending = phase.kind === "spending";
	const entry = phase.kind === "ready" || phase.kind === "spending" ? phase.entry : null;
	useEffect(() => {
		setSelectedCreditId(null);
	}, [entry]);
	const choices = useMemo(() => (entry ? resetCreditChoices(entry) : null), [entry]);
	const selectedCredit = useMemo(() => {
		if (!entry || !choices || !selectedCreditId) return null;
		const match = choices.find(credit => credit.id === selectedCreditId);
		return match && creditUnavailableReason(entry, match) === null ? match : null;
	}, [entry, choices, selectedCreditId]);
	const usable = entry !== null && entry.unavailable === null && (entry.usableCount ?? 0) > 0;
	const canSpend = choices !== null ? selectedCredit !== null : usable;
	const expires = entry?.expiresAt ? Date.parse(entry.expiresAt) : Number.NaN;
	const list = new Intl.ListFormat(i18n.language, { type: "conjunction" });
	const dateFormat = new Intl.DateTimeFormat(i18n.language, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
	const resolvedClears = useMemo(() => {
		if (clears.length > 0) return clears;
		if (!entry?.nextCreditId) return [];
		const next = entry.credits?.find(credit => credit.id === entry.nextCreditId);
		return (next?.clears ?? []).map(id => limitLabels?.get(id) ?? id);
	}, [clears, entry, limitLabels]);
	const displayTarget = entry
		? `${entry.provider}/${entry.credentialId}${selectedCredit?.id ? `:${selectedCredit.id}` : ""}`
		: "";
	const spent = phase.kind === "spent" ? phase : null;

	const footer = spent ? (
		<>
			{spent.refresh.kind === "failed" && <Button onClick={() => void flow.refreshLimits()}>{t("usage.limits.resets.refreshAction")}</Button>}
			<Button variant="primary" onClick={() => onOpenChange(false)}>
				{t("common.done")}
			</Button>
		</>
	) : (
		<>
			<Button variant="ghost" onClick={() => onOpenChange(false)} disabled={spending}>
				{t("common.cancel")}
			</Button>
			{phase.kind === "failed" ? (
				<Button variant="primary" onClick={() => setAttempt(value => value + 1)}>
					{t("common.retry")}
				</Button>
			) : (
				<Button
					variant="primary"
					disabled={!canSpend}
					loading={spending}
					onClick={() => void flow.spend(choices !== null ? (selectedCredit?.id ?? undefined) : undefined)}
				>
					{t("usage.limits.resets.spend")}
				</Button>
			)}
		</>
	);

	return (
		<Dialog open={open} onOpenChange={next => !spending && onOpenChange(next)}>
			<DialogContent
				title={t(spent ? "usage.limits.resets.spentTitle" : "usage.limits.resets.dialogTitle", { provider: providerName })}
				description={t(spent ? "usage.limits.resets.spentAccount" : "usage.limits.resets.dialogAccount", { account: accountName })}
				footer={footer}
			>
				<div className="flex flex-col gap-3" aria-live="polite">
					{(phase.kind === "checking" || phase.kind === "idle") && (
						<p className="flex items-center gap-2 text-fg-muted">
							<Spinner size={14} />
							{t("usage.limits.resets.checking")}
						</p>
					)}
					{phase.kind === "failed" && (
						<Notice tone="err">
							{t("usage.limits.resets.listFailed")} {phase.error}
						</Notice>
					)}
					{phase.kind === "unreadable" && <Notice tone="warn">{t("usage.limits.resets.unreadable")}</Notice>}
					{phase.kind === "unmatched" && <Notice tone="warn">{t("usage.limits.resets.unmatched")}</Notice>}
					{entry && (
						<>
							<p className="[overflow-wrap:anywhere]">{t("usage.limits.resets.target", { label: entry.label, target: displayTarget })}</p>
							{choices !== null ? (
								<fieldset className="flex flex-col gap-2" disabled={spending}>
									<legend className="text-sm font-medium text-fg">{t("usage.limits.resets.chooseCredit")}</legend>
									<div className="divide-y divide-border overflow-hidden rounded-lg border border-border">
										{choices.map((credit, index) => {
											const unavailable = creditUnavailableReason(entry, credit);
											const selectable = Boolean(credit.id) && unavailable === null;
											const checked = selectable && selectedCreditId === credit.id;
											const creditClears = (credit.clears ?? []).map(id => limitLabels?.get(id) ?? id);
											const creditExpires = credit.expiresAt ? Date.parse(credit.expiresAt) : Number.NaN;
											const offeredNext = entry.provider === "anthropic" && credit.id !== undefined && credit.id === entry.nextCreditId;
											const heading = credit.title
												? `${credit.title}${credit.id ? ` (${credit.id})` : ""}`
												: (credit.id ?? "");
											const unavailableText = unavailable === null
												? null
												: unavailable.kind === "notOfferedNext"
													? t("usage.limits.resets.creditNotOfferedNext", { next: unavailable.nextId })
													: unavailable.kind === "noneOffered"
														? t("usage.limits.resets.creditNoneOffered")
														: unavailable.reason
															? t("usage.limits.resets.creditUnavailable", { reason: unavailable.reason })
															: t("usage.limits.resets.creditUnavailableGeneric");
											const details = [
												creditClears.length > 0 ? t("usage.limits.resets.creditClears", { limits: list.format(creditClears) }) : null,
												credit.remainingCount !== undefined && credit.remainingCount !== 1
													? t("usage.limits.resets.creditRemaining", { count: credit.remainingCount })
													: null,
												Number.isFinite(creditExpires)
													? t("usage.limits.resets.creditExpires", { date: dateFormat.format(creditExpires) })
													: null,
											].filter((part): part is string => part !== null);
											return (
												<label
													key={credit.id || `credit-${index}`}
													className={cn(
														"flex items-start gap-2.5 px-3 py-2.5 text-sm transition-colors duration-(--dur-fast)",
														selectable ? "cursor-pointer hover:bg-hover" : "cursor-not-allowed opacity-70",
														checked && "bg-inset",
													)}
												>
													<input
														type="radio"
														name={radioGroupName}
														value={credit.id ?? ""}
														checked={checked}
														disabled={!selectable || spending}
														onChange={() => {
															if (credit.id) setSelectedCreditId(credit.id);
														}}
														className={cn("mt-0.5 shrink-0 accent-accent", focusRing)}
													/>
													<span className="flex min-w-0 flex-1 flex-col gap-0.5">
														<span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
															<span className="font-medium text-fg [overflow-wrap:anywhere]">{heading}</span>
															{offeredNext && selectable && (
																<span className="text-xs font-medium text-ok">{t("usage.limits.resets.offeredNext")}</span>
															)}
														</span>
														{details.length > 0 && (
															<span className="text-xs text-fg-muted [overflow-wrap:anywhere]">{details.join(" · ")}</span>
														)}
														{unavailableText && (
															<span className="text-xs text-warn [overflow-wrap:anywhere]">{unavailableText}</span>
														)}
													</span>
												</label>
											);
										})}
									</div>
								</fieldset>
							) : (
								<p className="text-fg-muted">
									{resolvedClears.length > 0
										? t("usage.limits.resets.clears", { limits: list.format(resolvedClears) })
										: t("usage.limits.resets.clearsUnknown", { provider: providerName })}
								</p>
							)}
							{entry.savedCount !== null && entry.usableCount !== null && (
								<p className="text-fg-muted">
									{t("usage.limits.resets.ompCounts", { count: entry.savedCount, usable: entry.usableCount })}
									{Number.isFinite(expires) &&
										` ${t("usage.limits.resets.ompExpiry", {
											date: dateFormat.format(expires),
										})}`}
								</p>
							)}
							{choices !== null ? (
								selectedCredit !== null ? (
									<p className="text-fg-muted">{t("usage.limits.resets.final")}</p>
								) : usable ? (
									<p className="text-fg-muted">{t("usage.limits.resets.selectCreditPrompt")}</p>
								) : (
									<Notice tone="warn">{t("usage.limits.resets.notUsable", { reason: entry.unavailable ?? t("usage.limits.resets.noneUsable") })}</Notice>
								)
							) : usable ? (
								<p className="text-fg-muted">{t("usage.limits.resets.final")}</p>
							) : (
								<Notice tone="warn">{t("usage.limits.resets.notUsable", { reason: entry.unavailable ?? t("usage.limits.resets.noneUsable") })}</Notice>
							)}
						</>
					)}
					{spent && (
						<>
							{spent.outcome && spent.outcome.output !== "" && <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{spent.outcome.output}</p>}
							{spent.outcome && !spent.outcome.confirmed && (
								<Notice tone={spent.outcome.exitCode === undefined ? "warn" : "err"}>
									{spent.outcome.exitCode === undefined ? t("usage.limits.resets.unconfirmed") : t("usage.limits.resets.failedExit", { code: spent.outcome.exitCode })}
								</Notice>
							)}
							{spent.error !== null && (
								<Notice tone="err">
									{t("usage.limits.resets.notSent")} {spent.error}
								</Notice>
							)}
							{spent.refresh.kind === "failed" ? (
								<Notice tone="err">
									{t("usage.limits.resets.refreshFailed")} {spent.refresh.error}
								</Notice>
							) : (
								<p className="flex items-center gap-2 text-sm text-fg-muted">
									{spent.refresh.kind === "running" && <Spinner size={12} />}
									{t(spent.refresh.kind === "running" ? "usage.limits.resets.refreshing" : "usage.limits.resets.refreshed")}
								</p>
							)}
						</>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}
