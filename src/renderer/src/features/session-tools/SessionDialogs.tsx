import { Copy, FolderOpen, Key, Plus, ShieldCheck, Trash } from "@phosphor-icons/react";
import type { SecretSummary } from "@shared/contracts/secrets";
import { useEffect, useRef, useState } from "react";
import { shallow } from "zustand/shallow";
import { Button, Chip, Dialog, DialogContent, EmptyState, Notice, Skeleton, toast } from "@/ui";
import { useDeferredTranslation } from "../../i18n";
import type { SheetProps } from "../../registry/slots";
import { controllerFor, useApp } from "../../state/app";
import type { SessionController, SessionView } from "../../state/session";
import { useVisualSelection } from "../../state/visualSnapshot";
import type { TabProps } from "./modes";
import { SECRETS_MIN_OMP_VERSION, supportsOmpFeature } from "./versionGate";

export interface SafeSecret {
	id: string;
	name: string;
	handle: string;
	masked: string;
	scope?: string;
}

/**
 * Normalize secrets returned over IPC and strictly drop any raw `value` or unknown fields
 * so raw secrets never enter React state, attributes, or DOM text.
 */
export function sanitizeSecretEntries(raw: unknown): readonly SafeSecret[] {
	if (!Array.isArray(raw)) return [];
	const out: SafeSecret[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < raw.length; i++) {
		const item = raw[i];
		if (!item || typeof item !== "object") continue;
		const rec = item as Partial<SecretSummary> & Record<string, unknown>;
		const name =
			typeof rec.name === "string" && rec.name.trim()
				? rec.name.trim()
				: typeof rec.handle === "string" && rec.handle.trim()
					? rec.handle.trim()
					: "";
		if (!name || seen.has(name)) continue;
		seen.add(name);
		const handle = typeof rec.handle === "string" && rec.handle.trim() ? rec.handle.trim() : name;
		const masked = typeof rec.masked === "string" && rec.masked.trim() ? rec.masked.trim() : "••••••";
		const scope = typeof rec.scope === "string" && rec.scope.trim() ? rec.scope.trim() : undefined;
		const id = rec.id !== undefined ? String(rec.id) : `${name}:${i}`;
		out.push({ id, name, handle, masked, ...(scope ? { scope } : {}) });
	}
	return out;
}

const EMPTY_DIRS: readonly string[] = [];

function selectSessionInfo(view: SessionView) {
	const model = view.guest?.state?.model;
	const usage = view.guest?.state?.contextUsage;
	return {
		hostId: view.host?.hostId ?? null,
		hostPhase: view.host?.phase ?? null,
		generation: view.host?.generation ?? 0,
		sessionId: view.host?.sessionId ?? null,
		ompVersion: view.host?.ompVersion ?? null,
		workspaceDirs: view.host?.workspaceDirs ?? EMPTY_DIRS,
		mode: view.mode,
		working: view.working,
		readOnly: view.readOnly,
		modelName: model ? `${model.provider}/${model.id}` : null,
		thinkingLevel: view.guest?.state?.thinkingLevel ?? null,
		messageCount: view.guest?.entries.length ?? view.history?.entries.length ?? 0,
		tokens: usage?.tokens ?? null,
		contextWindow: usage?.contextWindow ?? null,
		percent: usage?.percent ?? null,
	};
}

export function SessionInfoSheet({ props, close }: SheetProps<TabProps>) {
	const session = controllerFor(props.tabId);
	return session ? <SessionInfoDialog session={session} close={close} /> : null;
}

function SessionInfoDialog({ session, close }: { session: SessionController; close(): void }) {
	const { t } = useDeferredTranslation("sessionDialogs");
	const appOmpVersion = useApp(state => state.omp?.version ?? null);
	const info = useVisualSelection(session.subscribe, session.getSnapshot, selectSessionInfo, shallow);
	const [liveUsage, setLiveUsage] = useState<{ tokens?: number | null; contextWindow?: number; percent?: number | null } | null>(null);

	useEffect(() => {
		if (!info.hostId || info.hostPhase !== "live" || typeof window.vomp?.invoke !== "function") return;
		let active = true;
		void window.vomp
			.invoke("native:contextUsage", info.hostId, info.generation)
			.then(res => {
				if (active && res.ok && res.usage) setLiveUsage(res.usage);
			})
			.catch(() => undefined);
		return () => {
			active = false;
		};
	}, [info.hostId, info.hostPhase, info.generation]);

	const sessionFile = session.sessionFile;
	const fileBase = sessionFile ? sessionFile.split(/[\\/]/).pop()?.replace(/\.jsonl$/, "") ?? sessionFile : null;
	const displaySessionId = info.sessionId ?? fileBase;
	const tokens = liveUsage?.tokens ?? info.tokens;
	const contextWindow = liveUsage?.contextWindow ?? info.contextWindow;
	const percent = liveUsage?.percent ?? info.percent;
	const contextText =
		tokens !== null && contextWindow
			? `${tokens.toLocaleString()} / ${contextWindow.toLocaleString()}${percent !== null ? ` (${Math.round(percent)}%)` : ""}`
			: t("sessionInfo.none");

	const copySessionId = () => {
		if (!displaySessionId || !navigator.clipboard?.writeText) return;
		void navigator.clipboard.writeText(displaySessionId).then(
			() => toast({ tone: "ok", message: t("sessionInfo.copied") }),
			() => undefined,
		);
	};

	return (
		<Dialog open onOpenChange={open => !open && close()}>
			<DialogContent
				size="md"
				title={t("sessionInfo.title")}
				description={t("sessionInfo.description")}
				footer={
					<>
						{sessionFile && (
							<Button
								variant="secondary"
								icon={<FolderOpen />}
								className="mr-auto"
								onClick={() => void window.vomp.invoke("app:showItem", sessionFile)}
							>
								{t("sessionInfo.showFile")}
							</Button>
						)}
						<Button variant="primary" onClick={close}>
							{t("common.close")}
						</Button>
					</>
				}
			>
				<dl className="grid grid-cols-[max-content_1fr] items-baseline gap-x-4 gap-y-2.5 text-sm">
					<dt className="text-fg-muted">{t("sessionInfo.sessionId")}</dt>
					<dd className="flex min-w-0 items-center gap-2 font-mono text-xs text-fg">
						<span className="truncate">{displaySessionId ?? t("sessionInfo.unsaved")}</span>
						{displaySessionId && (
							<Button size="sm" variant="ghost" icon={<Copy />} onClick={copySessionId}>
								{t("sessionInfo.copyId")}
							</Button>
						)}
					</dd>

					<dt className="text-fg-muted">{t("sessionInfo.project")}</dt>
					<dd className="truncate font-mono text-xs text-fg" title={session.projectPath}>
						{session.projectPath}
					</dd>

					{info.workspaceDirs.length > 1 && (
						<>
							<dt className="text-fg-muted">{t("sessionInfo.folders")}</dt>
							<dd className="font-mono text-xs text-fg">{info.workspaceDirs.join(", ")}</dd>
						</>
					)}

					<dt className="text-fg-muted">{t("sessionInfo.model")}</dt>
					<dd className="truncate font-mono text-xs text-fg">
						{info.modelName ?? t("sessionInfo.none")}
						{info.thinkingLevel ? ` (${info.thinkingLevel})` : ""}
					</dd>

					<dt className="text-fg-muted">{t("sessionInfo.context")}</dt>
					<dd className="font-mono text-xs tabular-nums text-fg">{contextText}</dd>

					<dt className="text-fg-muted">{t("sessionInfo.messages")}</dt>
					<dd className="font-mono text-xs tabular-nums text-fg">{String(info.messageCount)}</dd>

					<dt className="text-fg-muted">{t("sessionInfo.ompVersion")}</dt>
					<dd className="font-mono text-xs text-fg">{info.ompVersion ?? appOmpVersion ?? t("common.unknown")}</dd>

					<dt className="text-fg-muted">{t("sessionInfo.sessionFile")}</dt>
					<dd className="truncate font-mono text-xs text-fg-muted" title={sessionFile ?? undefined}>
						{sessionFile ?? t("sessionInfo.unsaved")}
					</dd>
				</dl>
			</DialogContent>
		</Dialog>
	);
}

export function SecretsSheet({ props, close }: SheetProps<TabProps>) {
	const { t } = useDeferredTranslation("sessionDialogs");
	const session = controllerFor(props.tabId);
	const readOnly = session ? Boolean(session.getSnapshot().readOnly) : true;
	const allowed = supportsOmpFeature(SECRETS_MIN_OMP_VERSION, session);
	const [entries, setEntries] = useState<readonly SafeSecret[] | null>(null);
	const [showLoading, setShowLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const closeRef = useRef(close);
	closeRef.current = close;

	useEffect(() => {
		if (!allowed) {
			closeRef.current();
			return;
		}
		let active = true;
		setLoadError(null);
		const timer = setTimeout(() => {
			if (active) setShowLoading(true);
		}, 100);
		void window.vomp
			.invoke("secrets:list", session?.projectPath)
			.then(raw => {
				if (!active) return;
				clearTimeout(timer);
				setLoadError(null);
				setEntries(sanitizeSecretEntries(raw));
			})
			.catch(error => {
				if (!active) return;
				clearTimeout(timer);
				setLoadError(error instanceof Error ? error.message : String(error));
				setEntries([]);
			});
		return () => {
			active = false;
			clearTimeout(timer);
		};
	}, [allowed, session?.projectPath]);

	if (!allowed || (entries === null && !showLoading)) return null;

	const refresh = async () => {
		try {
			const raw = await window.vomp.invoke("secrets:list", session?.projectPath);
			setLoadError(null);
			setEntries(sanitizeSecretEntries(raw));
		} catch (error) {
			setLoadError(error instanceof Error ? error.message : String(error));
			setEntries([]);
		}
	};

	const removeSecret = async (name: string) => {
		if (!session || readOnly || busy) return;
		setBusy(true);
		try {
			if (session.getSnapshot().mode !== "live") await session.whenLive();
			await session.command(`/secrets rm ${name}`);
			toast({ tone: "info", message: t("secrets.removedToast", { name }) });
			await refresh();
		} catch (error) {
			toast({ tone: "err", message: t("secrets.failed"), description: error instanceof Error ? error.message : String(error) });
		} finally {
			setBusy(false);
		}
	};

	const addSecret = async () => {
		if (!session || readOnly || busy) return;
		setBusy(true);
		try {
			if (session.getSnapshot().mode !== "live") await session.whenLive();
			await session.command("/secrets add");
			toast({ tone: "info", message: t("secrets.addLaunched") });
			useApp.getState().openTerminal(session.tabId);
			closeRef.current();
		} catch (error) {
			toast({ tone: "err", message: t("secrets.failed"), description: error instanceof Error ? error.message : String(error) });
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog open onOpenChange={open => !open && close()}>
			<DialogContent
				size="md"
				title={t("secrets.title")}
				description={t("secrets.description")}
				footer={
					<Button variant="primary" onClick={close}>
						{t("common.close")}
					</Button>
				}
			>
				<div className="flex flex-col gap-4">
					<Notice tone="info">
						<span className="inline-flex items-center gap-1.5">
							<ShieldCheck aria-hidden className="size-4 shrink-0" />
							{t("secrets.notice")}
						</span>
					</Notice>

					{loadError ? (
						<Notice tone="err">{loadError}</Notice>
					) : entries === null ? (
						<Skeleton height={88} />
					) : entries.length === 0 ? (
						<EmptyState icon={<Key />} title={t("secrets.empty")} body={t("secrets.emptyBody")} />
					) : (
						<ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-panel">
							{entries.map(entry => (
								<li key={entry.id} className="flex items-center gap-3 px-3 py-2.5">
									<div className="min-w-0 flex-1">
										<div className="flex flex-wrap items-center gap-2">
											<span className="truncate font-mono text-sm font-medium text-fg">{entry.handle}</span>
											{entry.scope && <Chip tone="neutral">{entry.scope}</Chip>}
										</div>
										<span className="font-mono text-xs text-fg-muted">{entry.masked}</span>
									</div>
									{!readOnly && session && (
										<Button
											size="sm"
											variant="danger-ghost"
											icon={<Trash />}
											disabled={busy}
											aria-label={t("secrets.removeLabel", { name: entry.handle })}
											onClick={() => void removeSecret(entry.name)}
										>
											{t("secrets.remove")}
										</Button>
									)}
								</li>
							))}
						</ul>
					)}

					{!readOnly && session && (
						<div className="flex justify-end">
							<Button size="sm" variant="secondary" icon={<Plus />} disabled={busy} onClick={() => void addSecret()}>
								{t("secrets.addAction")}
							</Button>
						</div>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}
