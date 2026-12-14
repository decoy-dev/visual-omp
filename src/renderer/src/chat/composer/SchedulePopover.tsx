import { Clock } from "@phosphor-icons/react";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Checkbox, Input, Segmented, Textarea, toast } from "@/ui";
import type { SessionController } from "../../state/session";

export type ScheduleWhenKind = "delay" | "at" | "idle" | "reset";

export interface ScheduleCommandInput {
	kind: ScheduleWhenKind;
	prompt: string;
	delay?: string;
	atTime?: string;
	every?: boolean;
}

const VALID_DELAY_RE = /^(?:\d+[smhd])+$/i;
const VALID_TIME_RE = /^(?:[01]?\d|2[0-3]):[0-5]\d$/;

/** Build an `/schedule ...` command line for omp, or null when required arguments are empty or invalid. */
export function buildScheduleCommand({ kind, prompt, delay, atTime, every }: ScheduleCommandInput): string | null {
	const text = prompt.trim().replace(/\s+/g, " ");
	if (kind === "reset") {
		return text ? `/schedule reset ${text}` : "/schedule reset";
	}
	if (!text) return null;
	if (kind === "idle") {
		return `/schedule ${every ? "every" : "idle"} ${text}`;
	}
	if (kind === "delay") {
		const when = (delay ?? "").trim();
		return VALID_DELAY_RE.test(when) ? `/schedule ${when} ${text}` : null;
	}
	const when = (atTime ?? "").trim();
	return VALID_TIME_RE.test(when) ? `/schedule ${when} ${text}` : null;
}

export interface SchedulePopoverContentProps {
	session: SessionController;
	initialDraft: string;
	onDone(): void;
}

export function SchedulePopoverContent({ session, initialDraft, onDone }: SchedulePopoverContentProps) {
	const { t } = useTranslation("composer");
	const [prompt, setPrompt] = useState(initialDraft);
	const [kind, setKind] = useState<ScheduleWhenKind>("delay");
	const [delay, setDelay] = useState("15m");
	const [atTime, setAtTime] = useState("14:30");
	const [every, setEvery] = useState(false);
	const [submitting, setSubmitting] = useState(false);
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => { mountedRef.current = false; };
	}, []);
	const promptId = useId();
	const delayId = useId();
	const timeId = useId();
	const everyId = useId();

	const cmd = buildScheduleCommand({ kind, prompt, delay, atTime, every });

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (!cmd || submitting) return;
		setSubmitting(true);
		try {
			await session.command(cmd, () => {});
			onDone();
		} catch (error) {
			toast({
				tone: "err",
				message: t("schedule.failed"),
				description: error instanceof Error ? error.message : String(error),
			});
		} finally {
			if (mountedRef.current) setSubmitting(false);
		}
	};

	return (
		<form onSubmit={(event) => { void submit(event); }} className="space-y-3">
			<div className="space-y-1">
				<label htmlFor={promptId} className="block text-sm font-medium text-fg">
					{t("schedule.promptLabel")}
				</label>
				<Textarea
					id={promptId}
					rows={2}
					value={prompt}
					onChange={(event) => setPrompt(event.target.value)}
					placeholder={t("schedule.promptPlaceholder")}
				/>
			</div>

			<div className="space-y-1.5">
				<p className="text-sm font-medium text-fg">{t("schedule.whenLabel")}</p>
				<Segmented
					aria-label={t("schedule.whenLabel")}
					value={kind}
					onValueChange={(value) => setKind(value as ScheduleWhenKind)}
					className="w-full flex-wrap"
					options={[
						{ value: "delay", label: t("schedule.modes.delay") },
						{ value: "at", label: t("schedule.modes.at") },
						{ value: "idle", label: t("schedule.modes.idle") },
						{ value: "reset", label: t("schedule.modes.reset") },
					]}
				/>
			</div>

			{kind === "delay" && (
				<div className="space-y-1">
					<label htmlFor={delayId} className="block text-xs font-medium text-fg-muted">
						{t("schedule.delayLabel")}
					</label>
					<Input
						id={delayId}
						value={delay}
						onChange={(event) => setDelay(event.target.value)}
						placeholder={t("schedule.delayPlaceholder")}
					/>
				</div>
			)}

			{kind === "at" && (
				<div className="space-y-1">
					<label htmlFor={timeId} className="block text-xs font-medium text-fg-muted">
						{t("schedule.timeLabel")}
					</label>
					<Input
						id={timeId}
						value={atTime}
						onChange={(event) => setAtTime(event.target.value)}
						placeholder={t("schedule.timePlaceholder")}
					/>
				</div>
			)}

			{kind === "idle" && (
				<div className="flex items-center gap-2">
					<Checkbox
						id={everyId}
						checked={every}
						onCheckedChange={(checked) => setEvery(checked === true)}
					/>
					<label htmlFor={everyId} className="text-sm text-fg">
						{t("schedule.everyIdle")}
					</label>
				</div>
			)}

			<div className="flex items-center justify-end gap-2 pt-1">
				<Button
					type="submit"
					size="sm"
					variant="primary"
					disabled={!cmd || submitting}
					loading={submitting}
					icon={<Clock aria-hidden />}
				>
					{t("schedule.submit")}
				</Button>
			</div>
		</form>
	);
}
