import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { cn } from "../../ui/cn";
import type { ThinkingLevel } from "./screen";
import type { ThinkingState } from "./thinking";

const LEVEL_BARS: Record<Exclude<ThinkingLevel, "auto">, readonly [number, number, number, number]> = {
	off: [0, 0, 0, 0],
	minimal: [4, 0, 0, 0],
	low: [4, 7, 0, 0],
	medium: [4, 7, 10, 0],
	high: [4, 8, 12, 0],
	xhigh: [4, 7, 10, 13],
	max: [4, 7, 10, 13],
	persistent: [4, 7, 10, 13],
};

/** Four-bar thinking depth icon, with an accent indicator dot for Auto. */
export function ThinkingGlyph({
	level,
	resolved,
	size = 14,
	className,
}: {
	level: ThinkingLevel | null;
	resolved?: ThinkingLevel | null;
	size?: number;
	className?: string;
}) {
	const auto = level === "auto";
	const effective = auto ? (resolved && resolved !== "auto" ? LEVEL_BARS[resolved] : [4, 7, 10, 0]) : level ? LEVEL_BARS[level] : [0, 0, 0, 0];
	return (
		<svg width={size} height={size} viewBox="0 0 18 16" fill="none" aria-hidden="true" className={cn("shrink-0", className)}>
			{effective.map((h, i) =>
				h > 0 ? (
					<rect key={i} x={1.5 + i * 4} y={14 - h} width="2.6" height={h} rx="1.1" fill="currentColor" />
				) : (
					<rect key={i} x={1.5 + i * 4} y="11" width="2.6" height="3" rx="1.1" fill="currentColor" fillOpacity="0.22" />
				),
			)}
			{auto && <circle cx="15" cy="2.6" r="1.7" fill="var(--accent)" />}
		</svg>
	);
}

/** The same wording serves the toolbar, menu and status bar, including their accessible names. */
export function thinkingLabel(thinking: ThinkingState, t: TFunction): string {
	const label = t(thinking.configured ? `session:thinking.levels.${thinking.configured}.label` : "session:thinking.title");
	if (thinking.configured !== "auto") return label;
	const effort = thinking.resolved ? t(`session:thinking.levels.${thinking.resolved}.label`) : null;
	const detail = effort ? thinking.provisional ? t("session:thinking.provisional", { level: effort }) : effort : thinking.provisional ? t("session:thinking.pending") : null;
	return detail ? `${label} · ${detail}` : label;
}

export function ThinkingLabel({ thinking }: { thinking: ThinkingState }) {
	const { t } = useTranslation("session");
	const label = thinkingLabel(thinking, t);
	const separator = label.indexOf(" · ");
	if (separator < 0) return <span>{label}</span>;
	return <span>{label.slice(0, separator)}<span className={thinking.resolved === "low" ? "font-medium text-fg" : "text-fg-muted"}>{label.slice(separator)}</span></span>;
}
