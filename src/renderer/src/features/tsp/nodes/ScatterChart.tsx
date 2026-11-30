import type { TspChartPoint, TspProps, TspTone } from "@shared/tsp";
import type { KeyboardEvent, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { plain } from "../../../state/tsp/labels";
import "../../../ui/rich-content.css";
import type { NodeContext } from "./context";

const SVG_WIDTH = 720;
const PAD = 12;
const LABEL_FONT = 11;
const CHAR_WIDTH = 6.5;
const R_MIN = 4.5;
const R_MAX = 11;
const GROUP_PALETTE = ["var(--c1)", "var(--c2)", "var(--c3)", "var(--c4)", "var(--c5)", "var(--c6)"] as const;
const TONE_FILL: Record<TspTone, string> = {
	neutral: "var(--fg)",
	accent: "var(--accent)",
	info: "var(--accent)",
	success: "var(--ok)",
	warning: "var(--warn)",
	error: "var(--err)",
	pending: "var(--warn)",
	muted: "var(--muted)",
	user: "var(--fg)",
};
const FRONTIER_DIRS = {
	"up-left": { xSign: -1, ySign: 1 },
	"up-right": { xSign: 1, ySign: 1 },
	"down-left": { xSign: -1, ySign: -1 },
	"down-right": { xSign: 1, ySign: -1 },
} as const;
const PLOT_HEIGHTS = { sm: 160, md: 220, lg: 300 } as const;
const PREFIX_UNITS = new Set(["$", "€", "£", "¥"]);
const ATTACHED_UNITS = new Set(["%", "×", "°"]);

interface AxisScale {
	ticks: number[];
	at(value: number): number;
}
interface Box { x0: number; y0: number; x1: number; y1: number }
interface PlacedPoint {
	index: number;
	point: TspChartPoint;
	cx: number;
	cy: number;
	r: number;
	color: string;
	selected: boolean;
	frontier: boolean;
	dimmed: boolean;
}
interface LabelPlacement {
	index: number;
	x: number;
	y: number;
	anchor: "start" | "end" | "middle";
	label?: string;
	tag?: string;
	tone?: TspTone;
	strong: boolean;
	selected: boolean;
}

/** Formats axis and tooltip figures with currency prefixes and attached or spaced suffixes. */
export function formatChartValue(value: number, unit?: string): string {
	const rounded = Math.abs(value) >= 1000 ? Math.round(value) : Number(value.toPrecision(4));
	const numText = rounded.toLocaleString("en-US", { maximumFractionDigits: 4 });
	if (!unit) return numText;
	if (PREFIX_UNITS.has(unit)) return `${unit}${numText}`;
	if (ATTACHED_UNITS.has(unit)) return `${numText}${unit}`;
	return `${numText} ${unit}`;
}

function niceStep(rawStep: number): number {
	const magnitude = 10 ** Math.floor(Math.log10(Math.max(rawStep, 1e-12)));
	const fraction = rawStep / magnitude;
	const factor = fraction <= 1.5 ? 1 : fraction <= 3 ? 2 : fraction <= 7 ? 5 : 10;
	return factor * magnitude;
}

function linearScale(values: readonly number[], from: number, to: number): AxisScale {
	let min = Math.min(...values);
	let max = Math.max(...values);
	if (min === max) {
		const pad = min === 0 ? 0.5 : Math.abs(min) * 0.2 || 0.5;
		min = min === 0 ? 0 : min - pad;
		max = min === 0 ? 1 : max + pad;
	}
	const step = niceStep((max - min) / 4);
	const low = Math.floor(min / step) * step;
	const high = Math.ceil(max / step) * step;
	const ticks: number[] = [];
	for (let tick = low; tick <= high + step * 0.5; tick += step) ticks.push(Number(tick.toPrecision(12)));
	const span = high - low || 1;
	return { ticks, at: value => from + ((value - low) / span) * (to - from) };
}

function logXScale(values: readonly number[], from: number, to: number): AxisScale {
	const logs = values.map(value => Math.log10(value));
	const rawMin = Math.min(...logs);
	const rawMax = Math.max(...logs);
	const lowDecade = Math.floor(rawMin);
	const highDecade = Math.ceil(rawMax);
	let lowLog = rawMin;
	let highLog = rawMax;
	const ticks: number[] = [];
	if (highLog - lowLog < 1) {
		if (lowLog === highLog) {
			lowLog -= 0.5;
			highLog += 0.5;
		}
		for (let power = lowDecade - 1; power <= highDecade + 1; power++) {
			for (const mult of [1, 2, 5]) {
				const candidate = mult * 10 ** power;
				const candidateLog = Math.log10(candidate);
				if (candidateLog >= lowLog - 1e-9 && candidateLog <= highLog + 1e-9) ticks.push(candidate);
			}
		}
	} else {
		lowLog = lowDecade;
		highLog = highDecade;
		const stride = Math.max(1, Math.ceil((highDecade - lowDecade) / 6));
		for (let power = lowDecade; power <= highDecade; power += stride) ticks.push(10 ** power);
	}
	const span = highLog - lowLog || 1;
	return {
		ticks,
		at: value => from + ((Math.log10(value) - lowLog) / span) * (to - from),
	};
}

/** Returns indices of non-dominated points for `frontier` in ascending x order. */
function paretoFrontier(points: readonly TspChartPoint[], frontier: keyof typeof FRONTIER_DIRS): number[] {
	const { xSign, ySign } = FRONTIER_DIRS[frontier];
	const nonDominated: number[] = [];
	for (let i = 0; i < points.length; i++) {
		const candidate = points[i]!;
		let dominated = false;
		for (let j = 0; j < points.length; j++) {
			if (i === j) continue;
			const other = points[j]!;
			const dx = (other.x - candidate.x) * xSign;
			const dy = (other.y - candidate.y) * ySign;
			if (dx >= 0 && dy >= 0 && (dx > 0 || dy > 0)) {
				dominated = true;
				break;
			}
		}
		if (!dominated) nonDominated.push(i);
	}
	return nonDominated.sort((a, b) => points[a]!.x - points[b]!.x || (points[a]!.y - points[b]!.y) * ySign);
}

function pointRadius(point: TspChartPoint, maxSize: number): number {
	if (point.size === undefined || !Number.isFinite(point.size) || point.size < 0 || maxSize <= 0) return R_MIN;
	return Math.sqrt(R_MIN * R_MIN + (R_MAX * R_MAX - R_MIN * R_MIN) * (point.size / maxSize));
}

function overlaps(a: Box, b: Box): boolean {
	return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
}

function placeLabels(placed: readonly PlacedPoint[], bounds: Box, limit = 40): LabelPlacement[] {
	const labeled = placed.filter(item => item.point.label || item.point.tag);
	if (labeled.length === 0 || placed.length > limit) return [];
	const taken: Box[] = placed.map(item => ({
		x0: item.cx - item.r - 2,
		y0: item.cy - item.r - 2,
		x1: item.cx + item.r + 2,
		y1: item.cy + item.r + 2,
	}));
	const priority = (item: PlacedPoint) => Number(item.selected) * 4 + Number(Boolean(item.point.tag)) * 2 + Number(item.frontier);
	const ordered = labeled.slice().sort((a, b) => priority(b) - priority(a) || a.index - b.index);
	const placements: LabelPlacement[] = [];
	for (const item of ordered) {
		const textLength = Math.max(item.point.label?.length ?? 0, item.point.tag?.length ?? 0);
		const width = Math.max(16, textLength * CHAR_WIDTH);
		const height = item.point.tag && item.point.label ? 24 : 13;
		const gap = item.r + (item.selected ? 7 : 5);
		const spots: Array<[number, number, "start" | "end" | "middle"]> = [
			[item.cx + gap, item.cy, "start"],
			[item.cx - gap, item.cy, "end"],
			[item.cx, item.cy - gap - height * 0.5, "middle"],
			[item.cx, item.cy + gap + height * 0.5, "middle"],
		];
		for (const [x, y, anchor] of spots) {
			const x0 = anchor === "start" ? x : anchor === "end" ? x - width : x - width / 2;
			const box: Box = { x0: x0 - 2, y0: y - height / 2 - 1, x1: x0 + width + 2, y1: y + height / 2 + 1 };
			if (box.x0 < bounds.x0 || box.x1 > bounds.x1 || box.y0 < bounds.y0 || box.y1 > bounds.y1) continue;
			if (taken.some(other => overlaps(box, other))) continue;
			taken.push(box);
			placements.push({
				index: item.index,
				x,
				y,
				anchor,
				label: item.point.label,
				tag: item.point.tag,
				tone: item.point.tone,
				strong: item.selected || item.frontier || Boolean(item.point.tag),
				selected: item.selected,
			});
			break;
		}
	}
	return placements;
}

/** Interactive SVG scatter plot honoring log X axes, Pareto frontiers, point sizing, groups and point selection. */
export function ScatterChart({ id, p, context }: { id: string; p: TspProps<"chart">; context: NodeContext }): ReactNode {
	const { t } = useTranslation("palette");
	const validPoints = (p.points ?? []).filter(point =>
		Number.isFinite(point.x) && Number.isFinite(point.y) && (!p.xLog || point.x > 0),
	);
	const chartLabel = p.aria ?? t("tsp.chart");
	if (validPoints.length === 0) {
		return <p className="text-sm text-fg-muted">{plain(p.summary) || chartLabel}</p>;
	}

	const plotHeight = PLOT_HEIGHTS[p.size ?? "md"];
	const yAxisProbe = linearScale(validPoints.map(pt => pt.y), 0, 1);
	const yLabelWidth = Math.max(...yAxisProbe.ticks.map(tick => formatChartValue(tick, p.yUnit).length * CHAR_WIDTH));
	const left = Math.max(44, PAD + yLabelWidth + 10);
	const right = SVG_WIDTH - PAD - 20;
	const top = 22;
	const bottom = top + plotHeight;
	const height = bottom + 40;

	const xScale = p.xLog
		? logXScale(validPoints.map(pt => pt.x), left + 10, right - 10)
		: linearScale(validPoints.map(pt => pt.x), left + 10, right - 10);
	const yScale = linearScale(validPoints.map(pt => pt.y), bottom - 8, top + 8);

	const groupColors = new Map<string, string>();
	const groups: string[] = [];
	for (const point of validPoints) {
		if (point.group && !groupColors.has(point.group)) {
			groupColors.set(point.group, GROUP_PALETTE[groups.length % GROUP_PALETTE.length]!);
			groups.push(point.group);
		}
	}

	const frontierIndices = p.frontier ? paretoFrontier(validPoints, p.frontier) : [];
	const frontierSet = new Set(frontierIndices);
	const maxSize = Math.max(0, ...validPoints.map(point => (point.size !== undefined && Number.isFinite(point.size) && point.size >= 0 ? point.size : 0)));

	const placed: PlacedPoint[] = validPoints.map((point, index) => {
		const selected = point.id !== undefined && point.id === p.selected;
		const frontier = frontierSet.has(index);
		const color = point.group
			? groupColors.get(point.group)!
			: point.tone
				? TONE_FILL[point.tone]
				: "var(--c1)";
		return {
			index,
			point,
			cx: xScale.at(point.x),
			cy: yScale.at(point.y),
			r: pointRadius(point, maxSize),
			color,
			selected,
			frontier,
			dimmed: Boolean(p.frontier && !frontier && !selected && !point.tag),
		};
	});

	const frontierCoords = frontierIndices
		.map(index => `${placed[index]!.cx.toFixed(2)},${placed[index]!.cy.toFixed(2)}`)
		.join(" ");
	const labels = placeLabels(placed, { x0: left, y0: 4, x1: right + 12, y1: bottom + 6 });
	const xAxisName = p.xLabel ? `${p.xLabel}${p.xLog ? " (log)" : ""}` : p.xLog ? "x (log)" : "";

	const activatePoint = (pointId: string) => {
		if (!context.readOnly) context.send({ ev: "select", sf: context.sf, id, item: pointId });
	};
	const onPointKeyDown = (pointId: string) => (event: KeyboardEvent<SVGGElement>) => {
		if (context.readOnly) return;
		if (event.key === "Enter" || event.key === " ") {
			event.preventDefault();
			activatePoint(pointId);
		}
	};

	const summary = plain(p.summary);
	return (
		<div className="vomp-chart-scope space-y-2">
			{summary && <p className="text-sm font-medium text-fg">{summary}</p>}
			<div className="vomp-chart">
				<svg viewBox={`0 0 ${SVG_WIDTH} ${height}`} role="img" aria-label={chartLabel}>
					{p.yLabel && <text x={left} y={12} fontSize={LABEL_FONT} fill="var(--fg)">{p.yLabel}</text>}
					{yScale.ticks.map(tick => {
						const y = yScale.at(tick);
						return (
							<g key={`y-${tick}`}>
								<line x1={left} y1={y} x2={right} y2={y} stroke="var(--border)" strokeWidth={1} />
								<text x={left - 8} y={y + 4} fontSize={LABEL_FONT} fill="var(--muted)" textAnchor="end">
									{formatChartValue(tick, p.yUnit)}
								</text>
							</g>
						);
					})}
					{xScale.ticks.map(tick => {
						const x = xScale.at(tick);
						return (
							<g key={`x-${tick}`}>
								<line x1={x} y1={top} x2={x} y2={bottom} stroke="var(--border)" strokeWidth={0.5} strokeOpacity={0.5} />
								<text x={x} y={bottom + 16} fontSize={LABEL_FONT} fill="var(--muted)" textAnchor="middle">
									{formatChartValue(tick, p.xUnit)}
								</text>
							</g>
						);
					})}
					{xAxisName && <text x={right} y={bottom + 33} fontSize={LABEL_FONT} fill="var(--fg)" textAnchor="end">{xAxisName}</text>}
					{frontierIndices.length > 1 && (
						<polyline
							data-scatter-frontier=""
							points={frontierCoords}
							fill="none"
							stroke="var(--accent)"
							strokeWidth={1.5}
							strokeDasharray="4 3"
						/>
					)}
					{placed.map(item => {
						const { point, index, cx, cy, r, color, selected, dimmed } = item;
						const xText = formatChartValue(point.x, p.xUnit);
						const yText = formatChartValue(point.y, p.yUnit);
						const tooltip = point.title ?? [point.label ?? `Point ${index + 1}`, xText, yText].join(" · ");
						const interactive = point.id !== undefined;
						const body = (
							<>
								<title>{tooltip}</title>
								{selected && (
									<circle
										data-scatter-selected={point.id}
										cx={cx}
										cy={cy}
										r={r + 4}
										fill="none"
										stroke="var(--accent)"
										strokeWidth={1.75}
									/>
								)}
								<circle cx={cx} cy={cy} r={r} fill={color} fillOpacity={dimmed ? 0.35 : 0.92} />
							</>
						);
						if (!interactive) return <g key={index}>{body}</g>;
						return (
							<g
								key={point.id}
								role="button"
								data-scatter-point={point.id}
								aria-label={tooltip}
								aria-pressed={selected}
								aria-disabled={context.readOnly || undefined}
								tabIndex={context.readOnly ? undefined : 0}
								style={{ cursor: context.readOnly ? "default" : "pointer" }}
								onClick={() => activatePoint(point.id!)}
								onKeyDown={onPointKeyDown(point.id!)}
							>
								{body}
							</g>
						);
					})}
					{labels.map(item => (
						<g key={`label-${item.index}`} style={{ pointerEvents: "none" }}>
							{item.tag && (
								<text
									x={item.x}
									y={item.label ? item.y - 6 : item.y + 3}
									fontSize={10}
									fontWeight={600}
									fill={item.tone ? TONE_FILL[item.tone] : "var(--accent)"}
									textAnchor={item.anchor}
								>
									{item.tag}
								</text>
							)}
							{item.label && (
								<text
									x={item.x}
									y={item.tag ? item.y + 6 : item.y + 4}
									fontSize={LABEL_FONT}
									fontWeight={item.strong ? 600 : undefined}
									fill={item.selected ? "var(--accent)" : item.strong ? "var(--fg)" : "var(--muted)"}
									textAnchor={item.anchor}
								>
									{item.label}
								</text>
							)}
						</g>
					))}
				</svg>
			</div>
			{groups.length > 0 && (
				<div data-scatter-legend="" className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-fg-muted">
					{groups.map(group => (
						<span key={group} className="inline-flex items-center gap-1.5">
							<span className="inline-block size-2.5 rounded-full" style={{ backgroundColor: groupColors.get(group) }} aria-hidden="true" />
							<span>{group}</span>
						</span>
					))}
				</div>
			)}
			<table className="sr-only" aria-label={chartLabel}>
				<thead>
					<tr>
						<th>{chartLabel}</th>
						<th>{xAxisName || "x"}</th>
						<th>{p.yLabel || "y"}</th>
					</tr>
				</thead>
				<tbody>
					{validPoints.map((point, index) => (
						<tr key={point.id ?? index}>
							<th>{point.label ?? String(index + 1)}</th>
							<td>{formatChartValue(point.x, p.xUnit)}</td>
							<td>{formatChartValue(point.y, p.yUnit)}</td>
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}
