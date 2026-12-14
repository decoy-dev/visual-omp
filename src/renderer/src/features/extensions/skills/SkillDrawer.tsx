import { FolderOpen, Trash } from "@phosphor-icons/react";
import { useDeferredTranslation } from "@/i18n";
import type { SkillEntry } from "@shared/contracts/skills";
import { Markdown } from "@/transcript/Markdown";
import { Button, Chip, Notice, SectionLabel, Sheet, SheetContent, Skeleton, Switch } from "@/ui";
import { LetterTile, useLoad } from "../shared";
import { isLearnedSkill, lockedReason, providerLabel } from "./model";

interface SkillDrawerProps {
	skill: SkillEntry | null;
	onClose(): void;
	onToggle(skill: SkillEntry, enabled: boolean): void;
	onRemove(skill: SkillEntry): void;
	onForget?(skill: SkillEntry): void;
}

/** Detail drawer over the browser: what the skill does, when omp uses it, where it comes from. */
export function SkillDrawer({ skill, onClose, onToggle, onRemove, onForget }: SkillDrawerProps) {
	return (
		<Sheet open={skill !== null} onOpenChange={open => !open && onClose()}>
			{skill && <DrawerBody skill={skill} onToggle={onToggle} onRemove={onRemove} onForget={onForget} />}
		</Sheet>
	);
}

function DrawerBody({ skill, onToggle, onRemove, onForget }: Omit<SkillDrawerProps, "skill" | "onClose"> & { skill: SkillEntry }) {
	const { t } = useDeferredTranslation("context");
	const doc = useLoad(() => window.vomp.invoke("skills:read", skill.filePath), [skill.filePath]);
	const locked = lockedReason(skill);
	const learned = isLearnedSkill(skill);
	const issues = [...skill.issues.map(issue => issue.message), ...skill.warnings];
	return (
		<SheetContent
			width={460}
			noScrim
			title={
				<span className="flex items-center gap-2">
					<LetterTile name={skill.name} className="size-6 text-xs" />
					<span className="truncate">{skill.name}</span>
				</span>
			}
			description={t(skill.level === "project" ? "scope.project" : "scope.user")}
			bodyClassName="flex flex-col gap-5"
			footer={
				<>
					<Button icon={<FolderOpen />} className="mr-auto" onClick={() => void window.vomp.invoke("app:showItem", skill.filePath)}>
						{t("skills.drawer.showFile")}
					</Button>
					{learned && onForget && (
						<Button variant="danger-ghost" icon={<Trash />} onClick={() => onForget(skill)}>
							{t("skills.forget.action")}
						</Button>
					)}
					{skill.registry && (
						<Button variant="danger-ghost" icon={<Trash />} onClick={() => onRemove(skill)}>
							{t("skills.remove")}
						</Button>
					)}
				</>
			}
		>
			<Switch
				label={t("skills.drawer.enabled")}
				description={locked ? t(`skills.reason.${locked}`) : t("skills.drawer.enabledHint")}
				checked={skill.enabled}
				disabled={Boolean(locked)}
				onCheckedChange={enabled => onToggle(skill, enabled)}
			/>

			<section className="flex flex-col gap-2">
				<SectionLabel as="h3">{t("skills.drawer.what")}</SectionLabel>
				<p className="text-md text-fg">{skill.description || t("skills.noDescription")}</p>
			</section>

			<section className="flex flex-col gap-2">
				<SectionLabel as="h3">{t("skills.drawer.when")}</SectionLabel>
				<p className="text-md text-fg-muted">{t(skill.hidden ? "skills.drawer.whenHidden" : "skills.drawer.whenAuto")}</p>
				<code className="self-start rounded-sm bg-inset px-1.5 py-0.5 font-mono text-sm text-fg">/skill:{skill.name}</code>
			</section>

			<section className="flex flex-col gap-2">
				<SectionLabel as="h3">{t("skills.drawer.source")}</SectionLabel>
				<div className="flex flex-wrap items-center gap-1.5">
					<Chip tone="neutral">{providerLabel(skill.provider)}</Chip>
					{learned && <Chip tone="accent">{t("skills.filter.learned")}</Chip>}
					{skill.registry && <Chip tone="neutral" className="font-mono">{`${skill.registry.id}@${skill.registry.version}`}</Chip>}
				</div>
				<span className="break-all font-mono text-xs text-fg-faint">{skill.filePath}</span>
			</section>

			{issues.length > 0 && (
				<Notice tone="warn">
					<ul className="flex flex-col gap-1">
						{issues.map(issue => (
							<li key={issue}>{issue}</li>
						))}
					</ul>
				</Notice>
			)}

			<section className="flex flex-col gap-2">
				<SectionLabel as="h3">{t("skills.drawer.instructions")}</SectionLabel>
				{doc.error ? (
					<Notice tone="err">{doc.error}</Notice>
				) : doc.data ? (
					<div className="rounded-md border border-border bg-inset p-3 text-sm">
						<Markdown text={doc.data.body} />
					</div>
				) : (
					<Skeleton height={160} />
				)}
			</section>
		</SheetContent>
	);
}
