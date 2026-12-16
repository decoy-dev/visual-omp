import type { SettingSource } from "@shared/contracts/config";
import { ArrowsClockwise } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { useDeferredTranslation } from "@/i18n";
import type { SettingsSectionProps } from "@/registry/slots";
import { Button, Chip, Expand, Notice, ScopeSwitch, Spinner } from "@/ui";
import { whenLeaving } from "@/state/leaveGuard";
import { folderName, useExternalConfigChange } from "../shared";

/**
 * One settings row: label + help text on the left, control on the right. Controls carry their own
 * `aria-label` (the same text as the visible label), so the row needs no id plumbing.
 */
export function SettingRow({
	label,
	description,
	control,
	meta,
}: {
	label: ReactNode;
	description?: ReactNode;
	control: ReactNode;
	/** Chips after the label (source, edited). */
	meta?: ReactNode;
}) {
	return (
		<div className="flex items-start justify-between gap-6 py-3">
			<div className="min-w-0 flex-1">
				<div className="flex flex-wrap items-center gap-2">
					<span className="text-md font-medium text-fg">{label}</span>
					{meta}
				</div>
				{description && <p className="mt-1 text-sm text-fg-muted">{description}</p>}
			</div>
			<div className="flex shrink-0 items-center gap-2">{control}</div>
		</div>
	);
}

/**
 * Group of rows inside a Settings section, with an optional heading. `busy` while some of its values are still
 * loading: the heading then says the section is waiting for omp, so its placeholders do not look broken.
 */
export function SettingsSection({ title, description, busy = false, children }: { title?: ReactNode; description?: ReactNode; busy?: boolean; children: ReactNode }) {
	return (
		<section className="mb-8" aria-busy={busy || undefined}>
			{title && (
				<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
					<h2 className="text-md font-semibold text-fg">{title}</h2>
					{busy && <OmpWaiting />}
				</div>
			)}
			{description && <p className="mt-1 text-sm text-fg-muted">{description}</p>}
			<div className="relative mt-2 divide-y divide-border rounded-lg border border-border bg-panel px-4">{children}</div>
		</section>
	);
}

/** Beside a heading whose values omp has not reported yet. The page's `OmpReading` notice is the announced status. */
export function OmpWaiting() {
	const { t } = useDeferredTranslation("settings");
	return (
		<span className="inline-flex items-center gap-1.5 text-sm text-fg-muted">
			<Spinner size={12} />
			{t("settings.waiting")}
		</span>
	);
}

/**
 * Top of a section while omp reports its settings: says why rows show placeholders and that they will turn on.
 * It folds away when omp answers, so the rows below move up smoothly instead of jumping.
 */
export function OmpReading({ open }: { open: boolean }) {
	const { t } = useDeferredTranslation("settings");
	return (
		<Expand open={open}>
			<div className="pb-6">
				<Notice icon={<Spinner size={14} />}>{t("settings.reading")}</Notice>
			</div>
		</Expand>
	);
}

/** Where a value comes from, when that is not simply "your settings". */
export function SourceChip({ source }: { source: SettingSource }) {
	const { t } = useDeferredTranslation("settings");
	if (source === "global" || source === "default") return null;
	return <Chip tone={source === "project" ? "neutral" : "warn"}>{t(`settings.source.${source}`)}</Chip>;
}

/** The scope switch for a scoped section's `PageHeader` meta line. */
export function SectionScope({ projectPath, scope, setScope }: Pick<SettingsSectionProps, "projectPath" | "scope" | "setScope">) {
	const { t } = useDeferredTranslation("settings");
	return (
		<ScopeSwitch
			value={scope}
			onValueChange={setScope}
			label={t("settings.scope.label")}
			allLabel={t("settings.scope.global")}
			projectLabel={projectPath ? t("settings.scope.project", { name: folderName(projectPath) }) : t("settings.scope.noProject")}
			projectDisabled={!projectPath}
		/>
	);
}

/**
 * Notices above a section that reads omp's config: edits made outside the app since it loaded, and a
 * failed load. `onReload` reads everything again and may drop pending edits, so it runs only after
 * the user agrees to discard them (`whenLeaving`).
 */
export function ConfigNotices({ cwd, error, onReload }: { cwd: string | null; error: string | null; onReload(): void }) {
	const { t } = useDeferredTranslation("settings");
	const [externalChange, clearExternalChange] = useExternalConfigChange(cwd);
	if (!externalChange && !error) return null;
	const reload = () =>
		void whenLeaving(() => {
			clearExternalChange();
			onReload();
		});
	return (
		<div className="mb-6 flex flex-col gap-2">
			{externalChange && (
				<Notice
					tone="info"
					actions={
						<Button
							size="sm"
							icon={<ArrowsClockwise />}
							onClick={reload}
						>
							{t("settings.reload")}
						</Button>
					}
				>
					{t("settings.externalChange")}
				</Notice>
			)}
			{error && (
				<Notice
					tone="err"
					actions={
						<Button size="sm" onClick={reload}>
							{t("settings.retry")}
						</Button>
					}
				>
					{t("settings.loadFailed", { reason: error })}
				</Notice>
			)}
		</div>
	);
}
