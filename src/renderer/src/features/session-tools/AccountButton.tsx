import { CaretDown, UserCircle } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionAccounts } from "@shared/contracts/native";
import type { ChatSlotProps } from "../../registry/slots";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuTrigger, Spinner, Tooltip, cn } from "@/ui";
import { rowPicker } from "@/ui/styles";
import { ACCOUNT_COLOR_HEX, accountMonogram, resolveAccountColors, useAccountColors } from "../../state/accountColors";
import { openSettings } from "../../state/navigation";
import { pinSessionAccount, useSessionAccounts } from "./accounts";
import { useVisualSelection } from "../../state/visualSnapshot";
import { shallow } from "zustand/shallow";
import { selectAccount } from "./selection";

/** The trigger and menu share this identity contract for accounts whose labels are identical. */
function fullAccountLabel(account: SessionAccounts["accounts"][number], accounts: SessionAccounts["accounts"]): string {
	return accounts.some(other => other.credentialId !== account.credentialId && other.label === account.label)
		? `${account.label} · #${account.credentialId}`
		: account.label;
}

/** This control is lazy-loaded and absent for providers with fewer than two stored OAuth accounts. */
export function AccountButton({ session }: ChatSlotProps) {
	const { t } = useTranslation("session");
	const view = useVisualSelection(session.subscribe, session.getSnapshot, selectAccount, shallow);
	const listing = useSessionAccounts(session, view);
	const savedColors = useAccountColors();
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const pending = useRef(false);
	const identity = JSON.stringify([view.hostId, view.generation, listing?.provider, listing?.sessionId]);
	useEffect(() => { setOpen(false); setError(null); }, [identity, view.readOnly]);
	if (!listing || listing.accounts.length < 2) return null;
	const colors = resolveAccountColors(listing.provider, listing.accounts, savedColors);
	const current = listing.accounts.find(account => account.active);
	const currentColor = current ? colors.get(current.credentialId) ?? "indigo" : null;
	const currentHex = currentColor ? ACCOUNT_COLOR_HEX[currentColor] : null;
	const name = current?.label ?? t("account.unselected");
	const fullName = current ? fullAccountLabel(current, listing.accounts) : name;
	const label = t("account.aria", { name: fullName });
	return (
		<Menu open={open} onOpenChange={next => {
			setOpen(next);
			if (next) {
				setError(null);
				if (view.hostId) void window.vomp.invoke("native:sessionAccounts", view.hostId, view.generation).catch(cause => setError(cause instanceof Error ? cause.message : String(cause)));
			}
		}}>
			<Tooltip content={label}>
				<MenuTrigger asChild disabled={view.readOnly || busy}>
					<button
						type="button"
						aria-label={label}
						style={currentHex ? { background: `color-mix(in srgb, ${currentHex} 13%, transparent)` } : undefined}
						className={cn(rowPicker, "h-7 shrink-0 whitespace-nowrap", current ? "pl-1 pr-1.5" : "px-1.5")}
					>
						{busy ? (
							<Spinner size={14} tone="current" />
						) : current && currentHex && currentColor ? (
							<span
								data-account-monogram
								data-account-color={currentColor}
								style={{ background: currentHex, color: "#ffffff" }}
								className="inline-flex h-5 min-w-[22px] items-center justify-center rounded-[5px] px-1 text-[10px] font-semibold leading-none tracking-tight"
							>
								{accountMonogram(current.label)}
							</span>
						) : (
							<>
								<UserCircle className="size-3.5 shrink-0" aria-hidden />
								<span>{name}</span>
							</>
						)}
						<CaretDown className="size-3 shrink-0" aria-hidden />
					</button>
				</MenuTrigger>
			</Tooltip>
			<MenuContent side="top" align="end" className="w-80 max-w-[calc(100vw-2rem)]">
				<MenuLabel>{t("account.title")}</MenuLabel>
				<p className="px-row pb-1 text-sm text-fg-muted">{t("account.scopeNote")}</p>
				<MenuRadioGroup value={current ? String(current.credentialId) : ""} onValueChange={value => {
					if (pending.current) return;
					pending.current = true; setBusy(true); setError(null);
					void pinSessionAccount(session, listing, Number(value)).then(() => setOpen(false), cause => setError(cause instanceof Error ? cause.message : String(cause))).finally(() => { pending.current = false; setBusy(false); });
				}}>
					{listing.accounts.map(account => {
						const colorName = colors.get(account.credentialId) ?? "indigo";
						const hex = ACCOUNT_COLOR_HEX[colorName];
						return (
							<MenuRadioItem key={account.credentialId} value={String(account.credentialId)} disabled={view.readOnly || view.working || busy} onSelect={event => event.preventDefault()} className="h-auto min-h-8 [&>span:last-child]:flex [&>span:last-child]:min-w-0 [&>span:last-child]:items-center [&>span:last-child]:gap-2 [&>span:last-child]:whitespace-normal">
								<span
									aria-hidden="true"
									data-account-color={colorName}
									data-monogram={accountMonogram(account.label)}
									style={{ background: hex, color: "#ffffff" }}
									className="inline-flex h-5 min-w-[22px] shrink-0 items-center justify-center rounded-[5px] px-1 text-[10px] font-semibold leading-none tracking-tight before:content-[attr(data-monogram)]"
								/>
								<span className="min-w-0 break-words [overflow-wrap:anywhere]">{fullAccountLabel(account, listing.accounts)}</span>
							</MenuRadioItem>
						);
					})}
				</MenuRadioGroup>
				{view.working && <p className="px-row pt-1 text-sm text-fg-muted">{t("account.busy")}</p>}
				{busy && <p role="status" className="px-row pt-1 text-sm text-fg-muted">{t("account.confirming")}</p>}
				{error && <p role="alert" className="px-row pt-1 text-sm text-err">{error}</p>}
				<MenuSeparator />
				<MenuItem onSelect={() => { setOpen(false); openSettings("providers"); }}>
					{t("account.customizeColors")}
				</MenuItem>
			</MenuContent>
		</Menu>
	);
}
