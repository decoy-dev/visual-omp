/**
 * Settings → Providers: what the installed omp reports about model providers (models, signed-in
 * accounts, credentials that need a new sign-in) and omp's own `omp login` for everything else.
 * Read-only discovery runs outside projects without extensions. Explicit terminal sign-in retains
 * the selected project folder.
 */
import { ArrowClockwise, DotsThree, DownloadSimple, SignIn, SignOut, UploadSimple, UserPlus } from "@phosphor-icons/react";
import type { ConnectedProvider, LoginMethod, StoredProviderAccount } from "@shared/contracts/providers";
import type { TFunction } from "i18next";
import { AnimatePresence, motion } from "motion/react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useDeferredTranslation } from "@/i18n";
import type { SettingsSectionProps } from "@/registry/slots";
import { controllerFor, useApp } from "@/state/app";
import type { SessionController } from "@/state/session";
import {
	Button,
	Chip,
	type ChipTone,
	Dialog,
	DialogContent,
	IconButton,
	Menu,
	MenuContent,
	MenuItem,
	MenuTrigger,
	Notice,
	PageHeader,
	SearchInput,
	Spinner,
	toast,
} from "@/ui";
import { ProviderMark } from "@/ui/ProviderMark";
import {
	ACCOUNT_COLORS,
	ACCOUNT_COLOR_HEX,
	accountColorKey,
	accountMonogram,
	resolveAccountColors,
	setAccountColor,
	useAccountColors,
} from "@/state/accountColors";
import { listRowMotion } from "../listMotion";
import { ipcErrorMessage, useResource } from "../shared";
import { type OmpLoginTarget, OmpLoginDialog } from "./OmpLoginDialog";
import { SettingsSection } from "./parts";

/**
 * Chats where `/restart` interrupts nothing: omp is running, not working, has no question waiting
 * and no queued messages, and the chat is not open read-only.
 */
function idleChats(): SessionController[] {
	return useApp.getState().tabs.flatMap(tab => {
		const controller = controllerFor(tab.id);
		const view = controller?.getSnapshot();
		const idle =
			view?.mode === "live" && !view.working && !view.readOnly && view.queue.length === 0 && !view.guest?.uiRequest;
		return controller && idle ? [controller] : [];
	});
}

export function ProvidersSection({ projectPath: cwd }: SettingsSectionProps) {
	const { t } = useDeferredTranslation("settings");
	const state = useResource(() => window.vomp.invoke("providers:list"), []);
	const [refreshing, setRefreshing] = useState(false);
	const [login, setLogin] = useState<OmpLoginTarget | null>(null);
	const [signOut, setSignOut] = useState<{ providerName: string; account: StoredProviderAccount } | null>(null);
	const [signingOut, setSigningOut] = useState(false);
	const [query, setQuery] = useState("");
	const [transfer, setTransfer] = useState<"export" | "import" | null>(null);
	const [transferring, setTransferring] = useState(false);

	useEffect(() => window.vomp.on("providers:changed", () => void state.reload()), [state.reload]);

	const refresh = async () => {
		setRefreshing(true);
		try {
			state.setData(await window.vomp.invoke("providers:list", true));
		} catch (error) {
			toast({ tone: "err", message: ipcErrorMessage(error) });
		} finally {
			setRefreshing(false);
		}
	};

	const restartIdle = useCallback(async () => {
		const chats = idleChats();
		const results = await Promise.allSettled(chats.map(controller => controller.restart()));
		const failed = results.filter(result => result.status === "rejected");
		const requested = results.length - failed.length;
		if (requested > 0) toast({ tone: "ok", message: t("providers.restart.requested", { count: requested }) });
		if (failed.length > 0) {
			const reason = failed[0]?.status === "rejected" ? ipcErrorMessage(failed[0].reason) : undefined;
			toast({ tone: "err", message: t("providers.restart.failed", { count: failed.length }), description: reason });
		}
	}, [t]);

	const loginFinished = useCallback(
		(code: number) => {
			if (code !== 0) return;
			const openChats = useApp.getState().tabs.some(tab => controllerFor(tab.id)?.getSnapshot().mode === "live");
			const idle = idleChats().length;
			toast({
				tone: "ok",
				message: t("providers.login.finished"),
				description: openChats ? t("providers.restart.note") : undefined,
				sticky: openChats,
				action: idle > 0 ? { label: t("providers.restart.action", { count: idle }), onClick: () => void restartIdle() } : undefined,
			});
		},
		[t, restartIdle],
	);

	const confirmSignOut = async () => {
		if (!signOut || signingOut) return;
		setSigningOut(true);
		try {
			await window.vomp.invoke("providers:logout", signOut.account);
			toast({ tone: "ok", message: t("providers.signOut.done", { name: signOut.account.label }) });
			setSignOut(null);
		} catch (error) {
			toast({ tone: "err", message: t("providers.signOut.failed", { name: signOut.account.label }), description: ipcErrorMessage(error) });
		} finally {
			setSigningOut(false);
		}
	};

	const confirmTransfer = async () => {
		if (!transfer) return;
		setTransferring(true);
		try {
			const changed = await window.vomp.invoke(transfer === "export" ? "providers:export" : "providers:import");
			if (changed) {
				toast({
					tone: "ok",
					message: t(`providers.transfer.${transfer}Done`),
					description: transfer === "import" ? t("providers.restart.note") : undefined,
				});
			}
			setTransfer(null);
		} catch (error) {
			toast({ tone: "err", message: t(`providers.transfer.${transfer}Failed`), description: ipcErrorMessage(error) });
		} finally {
			setTransferring(false);
		}
	};

	const data = state.data;
	const available = useMemo(() => {
		const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
		return (data?.available ?? []).filter(method => {
			const haystack = `${method.name} ${method.id}`.toLowerCase();
			return tokens.every(token => haystack.includes(token));
		});
	}, [data, query]);

	return (
		<>
			<PageHeader
				title={t("settings.sections.providers")}
				description={t("providers.description")}
				actions={
					<>
						<Button icon={<ArrowClockwise />} loading={refreshing} disabled={!data} onClick={() => void refresh()}>
							{t("providers.refresh")}
						</Button>
						<Button variant="primary" icon={<SignIn />} onClick={() => setLogin({ methodId: null, name: null })}>
							{t("providers.signInAny")}
						</Button>
					</>
				}
			/>
			<div className="mb-6 flex flex-col gap-2 text-fg-muted">
				<p className="text-md">{t("providers.signInNote")}</p>
				<p className="text-sm">{t("providers.discoveryNote")}</p>
			</div>

			{state.error && (
				<Notice tone="err" className="mb-4" actions={<Button size="sm" onClick={() => void state.reload()}>{t("settings.retry")}</Button>}>
					{state.error}
				</Notice>
			)}
			{!data && !state.error && (
				<p role="status" className="flex items-center gap-2 text-sm text-fg-muted">
					<Spinner size={12} />
					{t("providers.loading")}
				</p>
			)}

			{data && (
				<>
					<SettingsSection title={t("providers.connected.title")}>
						{data.connected.length === 0 ? (
							<p className="py-3 text-md text-fg-muted">{t("providers.connected.empty")}</p>
						) : (
							<AnimatePresence initial={false} mode="popLayout">
								{data.connected.map(provider => (
									<motion.div key={provider.id} {...listRowMotion}>
										<ConnectedRow
											provider={provider}
											onSignIn={() => provider.login && setLogin({ methodId: provider.login.id, name: provider.name })}
											onSignOut={account => setSignOut({ providerName: provider.name, account })}
										/>
									</motion.div>
								))}
							</AnimatePresence>
						)}
					</SettingsSection>

					<section className="mb-6">
						<h2 className="text-md font-semibold text-fg">{t("providers.add.title")}</h2>
						<p className="mt-1 text-sm text-fg-muted">{t("providers.add.description")}</p>
						<SearchInput
							className="mt-3"
							size="sm"
							value={query}
							onValueChange={setQuery}
							placeholder={t("providers.add.search")}
							aria-label={t("providers.add.search")}
						/>
						{available.length === 0 && <p className="py-3 text-md text-fg-muted">{t("providers.add.noMatch")}</p>}
						<LoginList methods={available} onSignIn={setLogin} />
						<p className="mt-4 text-sm text-fg-muted">{t("providers.add.envNote")}</p>
					</section>
				</>
			)}

			<SettingsSection title={t("providers.transfer.title")}>
				<p className="py-3 text-sm text-fg-muted">{t("providers.transfer.description")}</p>
				<div className="flex flex-wrap gap-2 pb-3">
					<Button icon={<UploadSimple />} onClick={() => setTransfer("export")}>{t("providers.transfer.export")}</Button>
					<Button icon={<DownloadSimple />} onClick={() => setTransfer("import")}>{t("providers.transfer.import")}</Button>
				</div>
			</SettingsSection>

			<Dialog open={transfer !== null} onOpenChange={open => !open && !transferring && setTransfer(null)}>
				{transfer && (
					<DialogContent
						size="sm"
						title={t(`providers.transfer.${transfer}Title`)}
						description={t(`providers.transfer.${transfer}Description`)}
						footer={
							<>
								<Button disabled={transferring} onClick={() => setTransfer(null)}>{t("common.cancel")}</Button>
								<Button variant="primary" loading={transferring} onClick={() => void confirmTransfer()}>{t(`providers.transfer.${transfer}`)}</Button>
							</>
						}
					>
						<Notice tone="warn">{t("providers.transfer.rotationWarning")}</Notice>
					</DialogContent>
				)}
			</Dialog>

			{login && <OmpLoginDialog target={login} cwd={cwd} onClose={() => setLogin(null)} onFinished={loginFinished} />}

			<Dialog open={signOut !== null} onOpenChange={open => !open && !signingOut && setSignOut(null)}>
				{signOut && (
					<DialogContent
						destructive
						size="sm"
						title={t("providers.signOut.title", { name: signOut.account.label })}
						description={t("providers.signOut.description", { provider: signOut.providerName })}
						footer={
							<>
								<Button onClick={() => setSignOut(null)} disabled={signingOut}>
									{t("common.cancel")}
								</Button>
								<Button variant="danger" loading={signingOut} onClick={() => void confirmSignOut()}>
									{t("providers.signOut.confirm")}
								</Button>
							</>
						}
					>
						<p className="break-words text-sm text-fg-muted">{signOut.account.detail}</p>
					</DialogContent>
				)}
			</Dialog>
		</>
	);
}

function statusChip(provider: ConnectedProvider, t: TFunction<"manage">): { tone: ChipTone; label: string } {
	if (provider.disabledAccounts.length > 0) {
		return provider.accounts.length === 0
			? { tone: "err", label: t("providers.status.needsSignIn") }
			: { tone: "warn", label: t("providers.status.someNeedSignIn", { count: provider.disabledAccounts.length }) };
	}
	if (provider.accounts.length > 0) return { tone: "ok", label: t("providers.status.accounts") };
	if (provider.authenticated) return { tone: "ok", label: t("providers.status.authenticated") };
	return { tone: "neutral", label: t("providers.status.models") };
}

function ConnectedRow({ provider, onSignIn, onSignOut }: { provider: ConnectedProvider; onSignIn(): void; onSignOut(account: StoredProviderAccount): void }) {
	const { t } = useDeferredTranslation("settings");
	const savedColors = useAccountColors();
	const accountColors = resolveAccountColors(provider.id, provider.storedAccounts, savedColors);
	const chip = statusChip(provider, t);
	const needsSignIn = provider.disabledAccounts.length > 0 && provider.login !== null;
	const details = [
		provider.modelCount > 0 ? t("providers.models", { count: provider.modelCount }) : t("providers.noModels"),
		...(provider.storedAccounts.length === 0 ? provider.accounts.map(account => [account.email, account.orgName].filter(Boolean).join(" · ") || t("providers.account.unnamed")) : []),
	];
	const hasMenu = provider.login !== null;

	return (
		<div className="flex items-start justify-between gap-6 py-3">
			<div className="min-w-0 flex-1">
				<div className="flex flex-wrap items-center gap-2">
					<ProviderMark provider={provider.id} size={18} />
					<span className="min-w-0 break-words text-md font-medium text-fg">{provider.name}</span>
					<Chip tone={chip.tone} dot>
						{chip.label}
					</Chip>
				</div>
				<p className="mt-1 break-words text-sm text-fg-muted">{details.join(" · ")}</p>
				{provider.storedAccounts.length > 0 && (
					<ul className="mt-2 divide-y divide-border" aria-label={t("providers.account.stored", { name: provider.name })}>
						{provider.storedAccounts.map(account => {
							const key = accountColorKey(provider.id, account.credentialId);
							const activeColor = accountColors.get(account.credentialId) ?? "indigo";
							const hex = ACCOUNT_COLOR_HEX[activeColor];
							return (
								<li key={account.credentialId} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2">
									<div className="flex min-w-0 flex-1 items-start gap-2.5">
										<span
											aria-hidden="true"
											data-account-monogram
											data-account-color={activeColor}
											style={{ background: hex, color: "#ffffff" }}
											className="mt-0.5 inline-flex h-5 min-w-[22px] shrink-0 items-center justify-center rounded-[5px] px-1 text-[10px] font-semibold leading-none tracking-tight"
										>
											{accountMonogram(account.label)}
										</span>
										<div className="min-w-0 flex-1">
											<p className="break-words text-sm font-medium text-fg">{account.label}</p>
											<p className="mt-1 break-words text-sm text-fg-muted">{account.detail}</p>
											<div
												role="group"
												aria-label={t("providers.account.colorLabel", { name: account.label })}
												className="mt-1.5 flex flex-wrap items-center gap-1.5"
											>
												{ACCOUNT_COLORS.map(swatch => {
													const selected = activeColor === swatch;
													return (
														<button
															key={swatch}
															type="button"
															aria-label={t("providers.account.colorSwatch", { name: account.label, color: swatch })}
															aria-pressed={selected}
															onClick={() => void setAccountColor(key, swatch)}
															style={{ background: ACCOUNT_COLOR_HEX[swatch] }}
															className={`size-4 rounded-full transition-transform duration-(--dur-fast) hover:scale-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${selected ? "ring-2 ring-fg ring-offset-2 ring-offset-panel" : "opacity-80 hover:opacity-100"}`}
														/>
													);
												})}
											</div>
										</div>
									</div>
									<Button size="sm" icon={<SignOut />} aria-label={t("providers.actions.signOut", { name: `${account.label} · ${account.detail}` })} onClick={() => onSignOut(account)}>
										{t("providers.signOut.confirm")}
									</Button>
								</li>
							);
						})}
					</ul>
				)}
				{provider.disabledAccounts.map((account, index) => {
					const name = account.email ?? account.accountId;
					return (
						<p key={`${account.accountId ?? account.email ?? ""}-${index}`} className="mt-1 break-words text-sm text-err">
							{name
								? t("providers.account.disabled", { account: name, cause: account.cause })
								: t("providers.account.disabledUnnamed", { cause: account.cause })}
						</p>
					);
				})}
			</div>
			<div className="flex shrink-0 items-center gap-2">
				{needsSignIn && (
					<Button size="sm" variant="primary" icon={<SignIn />} onClick={onSignIn}>
						{t("providers.actions.signInAgain")}
					</Button>
				)}
				{hasMenu && (
					<Menu>
						<MenuTrigger asChild>
							<IconButton size="md" label={t("providers.actions.more", { name: provider.name })} icon={<DotsThree weight="bold" />} />
						</MenuTrigger>
						<MenuContent align="end">
							{provider.login && (
								<MenuItem icon={<SignIn />} onSelect={onSignIn}>
									{t("providers.actions.signInAgain")}
								</MenuItem>
							)}
							{provider.login && (provider.accounts.length > 0 || provider.storedAccounts.length > 0) && (
								<MenuItem icon={<UserPlus />} onSelect={onSignIn}>
									{t("providers.actions.addAccount")}
								</MenuItem>
							)}
						</MenuContent>
					</Menu>
				)}
			</div>
		</div>
	);
}

function LoginList({ methods, onSignIn }: { methods: LoginMethod[]; onSignIn(target: OmpLoginTarget): void }) {
	const { t } = useDeferredTranslation("settings");
	if (methods.length === 0) return null;
	return (
		<div className="relative mt-2 divide-y divide-border">
			<AnimatePresence initial={false} mode="popLayout">
				{methods.map(method => (
					<motion.div key={method.id} {...listRowMotion} className="flex items-center justify-between gap-4 py-2">
						<span className="flex min-w-0 flex-1 items-center gap-2 break-words text-md text-fg">
							<ProviderMark provider={method.id} size={16} />
							<span className="min-w-0 break-words">{method.name}</span>
						</span>
						<Button size="sm" icon={<SignIn />} onClick={() => onSignIn({ methodId: method.id, name: method.name })}>
							{t("providers.add.action")}
						</Button>
					</motion.div>
				))}
			</AnimatePresence>
		</div>
	);
}
