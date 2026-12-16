import { ChatCircleIcon, PowerIcon, QuestionIcon, RobotIcon, XCircleIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../ui";
import type { ChatStatus } from "./hooks";

/**
 * Chat status for sidebar rows, project overviews, Home and the chat header. Every state is its own distinct
 * silhouette and motion: a continuous orbital ring while omp works, a gently breathing robot while only helpers
 * work, a vivid Solar Gold question pulse while waiting for input, a green ring checkmark on finished unseen
 * inactive chats, a static X for errors, a power glyph when live, and a static hairline circle when idle.
 */
export function ChatStatusMark({
	status,
	label,
	quiet = false,
	unseen,
	id,
	className,
	nativeTitle = true,
}: {
	status: ChatStatus;
	label: string;
	quiet?: boolean;
	unseen?: "finished" | "needsInput";
	id?: string;
	className?: string;
	nativeTitle?: boolean;
}): ReactNode {
	const { t } = useTranslation("shell");
	const unseenLabel = unseen ? t(`sidebar.unseen.${unseen}`) : undefined;
	const active = status === "working" || status === "helpersWorking" || status === "needsInput" || status === "error";
	return (
		<span id={id} title={nativeTitle ? unseenLabel : undefined} className={cn("relative inline-flex size-3.5 shrink-0 items-center justify-center [&>svg]:size-3.5", className)}>
			{unseen && !active ? (
				unseen === "needsInput" ? (
					<QuestionIcon aria-hidden weight="fill" className="vo-status-question text-status-question" />
				) : (
					<svg aria-hidden viewBox="0 0 16 16" fill="none" className="text-status-done">
						<circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.6" />
						<path d="M5.4 8.2L7.2 10L10.6 6.4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
					</svg>
				)
			) : status === "working" ? (
				<svg aria-hidden viewBox="0 0 16 16" fill="none" className="vo-status-spin text-accent">
					<circle cx="8" cy="8" r="5.75" stroke="currentColor" strokeOpacity="0.22" strokeWidth="1.7" />
					<circle cx="8" cy="8" r="5.75" stroke="currentColor" strokeWidth="1.7" strokeDasharray="24 44" strokeLinecap="round" className="vo-status-arc" />
				</svg>
			) : status === "helpersWorking" ? (
				<RobotIcon aria-hidden weight="fill" className="vo-status-breathe text-accent" />
			) : status === "needsInput" ? (
				<QuestionIcon aria-hidden weight="fill" className="vo-status-question text-status-question" />
			) : status === "error" ? (
				<XCircleIcon aria-hidden weight="bold" className="text-err" />
			) : quiet ? (
				<ChatCircleIcon aria-hidden weight="bold" className="size-2.75! text-fg-faint" />
			) : status === "live" ? (
				<PowerIcon aria-hidden weight="bold" className="text-ok" />
			) : (
				<svg aria-hidden viewBox="0 0 16 16" fill="none" className="size-3! text-fg-faint">
					<circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.6" />
				</svg>
			)}
			{unseen && active && (
				<span
					aria-hidden
					className={cn(
						"absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full",
						unseen === "needsInput" ? "bg-status-question" : "bg-status-done",
					)}
					// Ring in the row's own color: its hover or selected overlay (`--mark-overlay`) painted over `--bg`.
					style={{ boxShadow: "0 0 0 1.5px var(--mark-overlay, transparent), 0 0 0 1.5px var(--bg)" }}
				/>
			)}
			<span className="sr-only">{unseenLabel && unseenLabel !== label ? `${label}. ${unseenLabel}` : label}</span>
		</span>
	);
}
