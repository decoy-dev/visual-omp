import { isKnownAction } from "@shared/tsp/roles";
import type { TspMeterPart, TspNode, TspProps } from "@shared/tsp";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Chart, type ChartSpec } from "../../../ui/Chart";
import { cn } from "../../../ui/cn";
import { Spinner } from "../../../ui/Spinner";
import { Progress } from "../../../ui/Progress";
import { FadeIn } from "../../../ui/motion";
import { plain } from "../../../state/tsp/labels";
import type { NodeContext } from "./context";
import { ScatterChart } from "./ScatterChart";

function Elapsed({ age, stopped }: { age: number; stopped?: number }) {
	const [now, setNow] = useState(0);
	useEffect(() => {
		setNow(0);
		if (stopped !== undefined) return;
		const start = Date.now();
		const timer = setInterval(() => setNow(Date.now() - start), 1000);
		return () => clearInterval(timer);
	}, [age, stopped]);
	return <span className="font-mono tabular-nums">{((stopped ?? age + now) / 1000).toFixed(0)}s</span>;
}
function clamp01(value: number): number {
	return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}
function meterColor(token: string | undefined): string {
	switch (token) {
		case "accent": return "var(--accent)";
		case "success": case "ok": case "good": return "var(--ok)";
		case "warning": case "warn": return "var(--warn)";
		case "error": case "err": case "bad": case "danger": return "var(--err)";
		case "info": return "var(--info)";
		case "neutral":
		case "muted": case "dim": return "var(--fg-faint)";
		case "user": return "var(--fg-muted)";
		default: return token && /^--[a-z0-9-]+$/i.test(token) ? `var(${token})` : "var(--accent)";
	}
}
function MeterNode({ node, p, context }: { node: TspNode; p?: TspProps<"meter">; context: NodeContext }) {
	const { t } = useTranslation("palette");
	const label = plain(p?.label);
	const total = plain(p?.total);
	const parts = p?.parts ?? [];
	const marks = p?.marks ?? [];
	const value = p?.value == null ? null : clamp01(p.value);
	const thresholdTone = value == null ? undefined
		: p?.thresholds?.bad !== undefined && value >= p.thresholds.bad ? "error"
		: p?.thresholds?.warn !== undefined && value >= p.thresholds.warn ? "warning"
		: "accent";
	if (parts.length === 0 && marks.length === 0) {
		return <Progress aria-label={label || p?.aria || t("tsp.progress")} value={value == null ? undefined : value * 100} tone={thresholdTone === "error" ? "err" : thresholdTone === "warning" ? "warn" : "accent"} showValue />;
	}
	const segments: readonly TspMeterPart[] = parts.length > 0 ? parts : value !== null ? [{ value, token: thresholdTone }] : [];
	return (
		<div className="min-w-0 space-y-1.5">
			{(label || total) && (
				<div className="flex items-baseline justify-between gap-2 text-xs">
					<span className="truncate text-fg-muted">{label || p?.aria}</span>
					{total && <span className="shrink-0 font-mono tabular-nums text-fg-faint">{total}</span>}
				</div>
			)}
			<div className="relative h-2 w-full">
				<div
					role="meter"
					aria-label={label || p?.aria || t("tsp.progress")}
					aria-valuemin={0}
					aria-valuemax={100}
					aria-valuenow={value == null ? undefined : Math.round(value * 100)}
					className="flex h-full w-full overflow-hidden rounded-full bg-border-strong"
				>
					{segments.map((part, index) => (
						<div
							key={index}
							title={part.label}
							data-meter-hatch={part.hatch ? "true" : undefined}
							className={cn("h-full shrink-0 transition-[width] duration-(--dur-fast)", part.hatch && "tsp-meter-hatch")}
							style={{ width: `${clamp01(part.value) * 100}%`, backgroundColor: meterColor(part.token ?? thresholdTone) }}
						/>
					))}
				</div>
				{marks.map((mark, index) => {
					const left = `${clamp01(mark.at) * 100}%`;
					const act = mark.act && isKnownAction(mark.act) ? mark.act : null;
					const tickColor = meterColor(mark.tone);
					if (act) {
						return (
							<button
								key={index}
								type="button"
								data-meter-mark-act={act}
								aria-label={mark.title ?? act}
								title={mark.title}
								disabled={context.readOnly}
								style={{ left, color: tickColor }}
								onClick={() => context.send({ ev: "action", sf: context.sf, id: node.id, act })}
								className="tsp-meter-mark tsp-meter-mark-btn"
							>
								<span className="tsp-meter-tick" aria-hidden="true" />
							</button>
						);
					}
					return (
						<span key={index} className="tsp-meter-mark" style={{ left, color: tickColor }} title={mark.title} aria-hidden="true">
							<span className="tsp-meter-tick" />
						</span>
					);
				})}
			</div>
		</div>
	);
}
function ChartNode({ id, p, context }: { id: string; p?: TspProps<"chart">; context: NodeContext }) {
	const { t } = useTranslation("palette");
	if (!p) return null;
	if (p.kind === "scatter") return <ScatterChart id={id} p={p} context={context} />;
	const points = p.series ?? [];
	const cells = p.cells ?? [];
	const columns = cells.reduce((width, row) => Math.max(width, row.length), 0);
	const spec: ChartSpec = p.kind === "heatmap" ? {
		kind: "heatmap", axis: "", caption: plain(p.summary),
		categories: cells.map((_, index) => p.rows?.[index] ?? String(index + 1)),
		series: Array.from({ length: columns }, (_, column) => ({
			name: p.cols?.find(label => label.at === column)?.label ?? String(column + 1), dim: "count", unit: "",
			points: cells.map(row => row[column] == null ? null : { value: row[column]!, text: String(row[column]), emphasis: false }),
			notes: cells.map((_, row) => p.tips?.[row]?.[column] ?? undefined),
		})),
	} : {
		kind: p.kind === "spark" ? "line" : "bar", axis: "", caption: plain(p.summary),
		categories: points.map((point, index) => point.label ?? String(index + 1)),
		series: [{ name: plain(p.summary), dim: "count", unit: "", points: points.map(point => ({ value: point.value, text: String(point.value), emphasis: false })), notes: points.map(point => point.title) }],
	};
	return <div className="space-y-2">
		<Chart label={p.aria ?? t("tsp.chart")} spec={spec} />
		<table className="sr-only" aria-label={p.aria ?? t("tsp.chart")}>
			<thead><tr><th>{p.aria ?? t("tsp.chart")}</th>{spec.series.map((series, index) => <th key={index}>{series.name}</th>)}</tr></thead>
			<tbody>{spec.categories.map((category, row) => <tr key={row}><th>{category}</th>{spec.series.map((series, column) => <td key={column}>{series.points[row]?.text ?? ""}</td>)}</tr>)}</tbody>
		</table>
	</div>;
}
export function Live({ node, context }: { node: TspNode; context: NodeContext }) {
	const { t } = useTranslation("palette");
	switch (node.k) {
		case "spinner": return <FadeIn className="flex items-center gap-2"><Spinner size={14} /><span>{plain(node.p?.label)}</span></FadeIn>;
		case "shimmer": return <FadeIn><p className="whitespace-pre-wrap break-words">{plain(node.p?.spans ?? node.p?.text)}</p></FadeIn>;
		case "elapsed": return <Elapsed age={node.p?.age ?? 0} stopped={node.p?.stopped} />;
		case "progress": return <Progress aria-label={plain(node.p?.label) || node.p?.aria || t("tsp.progress")} value={node.p?.value == null ? undefined : node.p.value * 100} showValue />;
		case "meter": return <MeterNode node={node} p={node.p} context={context} />;
		case "rate": return <span className="font-mono tabular-nums">{node.p?.value} {node.p?.unit}</span>;
		case "chart": return <ChartNode id={node.id} p={node.p} context={context} />;
		default: return null;
	}
}
