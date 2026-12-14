/**
 * Import a Claude Code or Codex conversation. omp has no non-interactive import: its
 * `--from-claude` / `--from-codex` launch flags open omp's own session picker, so this starts a
 * chat with those flags and shows omp's screen in the terminal sheet (see `@shared/contracts/share`).
 */
import type { ImportSource } from "@shared/contracts/share";
import { compareSemver } from "@shared/semver";
import { ArrowRight } from "@phosphor-icons/react";
import { type ReactNode, useEffect, useState } from "react";
import { useDeferredTranslation } from "@/i18n";
import type { SheetProps } from "@/registry/slots";
import { shortAgo } from "@/shell/hooks";
import { useApp } from "@/state/app";
import { cn, Dialog, DialogContent, PresenceSwap, Skeleton, toast } from "@/ui";
import { errorText } from "@shared/errors";

export interface ImportProps {
	projectPath?: string | null;
}

const AGY_IMPORT_MIN_VERSION = "19.4.11";

export function ImportDialog({ props, close }: SheetProps<ImportProps | undefined>): ReactNode {
	const { t } = useDeferredTranslation("projectDetails");
	const active = useApp(state => state.activeProject);
	const ompVersion = useApp(state => state.omp?.version ?? null);
	const [sources, setSources] = useState<ImportSource[] | null>(null);
	const [showLoading, setShowLoading] = useState(false);

	useEffect(() => {
		let live = true;
		const timer = setTimeout(() => {
			if (live) setShowLoading(true);
		}, 100);
		window.vomp.invoke("share:importSources").then(
			loaded => {
				if (!live) return;
				clearTimeout(timer);
				setSources(loaded);
			},
			error => {
				if (!live) return;
				clearTimeout(timer);
				toast({ tone: "err", message: t("import.failed"), description: errorText(error) });
				setSources([]);
			},
		);
		return () => {
			live = false;
			clearTimeout(timer);
		};
	}, [t]);

	const visibleSources = sources?.filter(
		source => source.id !== "agy" || (typeof ompVersion === "string" && compareSemver(ompVersion, AGY_IMPORT_MIN_VERSION) >= 0),
	) ?? null;

	if (!visibleSources && !showLoading) return null;

	const start = async (source: ImportSource) => {
		// omp switches to the imported chat's own folder; the cwd is only a fallback for chats whose folder is gone.
		const cwd = props?.projectPath ?? active ?? (await window.vomp.invoke("app:info")).homeDir;
		const tabId = await useApp.getState().newChat(cwd, { extraArgs: source.launchArgs });
		close();
		if (tabId) useApp.getState().openTerminal(tabId);
	};

	const now = Date.now();
	return (
		<Dialog open onOpenChange={open => !open && close()}>
			<DialogContent size="md" title={t("import.title")} description={t("import.body")}>
				<PresenceSwap swapKey={visibleSources ? "ready" : "loading"}>
				{!visibleSources ? (
					<div className="flex flex-col gap-2" aria-busy>
						<Skeleton height={56} />
						<Skeleton height={56} />
					</div>
				) : (
					<ul className="flex flex-col divide-y divide-border overflow-hidden rounded-lg border border-border">
						{visibleSources.map(source => (
							<li key={source.id}>
								<button
									type="button"
									disabled={!source.available}
									onClick={() => void start(source)}
									className={cn(
										"group flex min-h-14 w-full items-center gap-3 px-3 py-3 text-left outline-none",
										"transition-colors duration-(--dur-fast) enabled:hover:bg-hover",
										"focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45",
									)}
								>
									<span className="min-w-0 flex-1">
										<span className="block text-md font-medium text-fg">{t("import.from", { label: source.label })}</span>
										<span className="block truncate text-sm text-fg-muted">
											{source.available
												? t("import.count", {
														count: source.sessionCount,
														ago: source.lastModified ? shortAgo(source.lastModified, now) : "-",
													})
												: t("import.none", { dir: source.dataDir })}
										</span>
									</span>
									<ArrowRight className="size-4 shrink-0 text-fg-faint transition-[color,translate] duration-(--dur) ease-(--ease-out-quart) group-enabled:group-hover:translate-x-0.5 group-enabled:group-hover:text-fg" aria-hidden />
								</button>
							</li>
						))}
					</ul>
				)}
				</PresenceSwap>
				<p className="mt-4 text-sm text-fg-faint">{t("import.note")}</p>
			</DialogContent>
		</Dialog>
	);
}
