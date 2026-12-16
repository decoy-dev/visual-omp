/**
 * The brand mark: the only place its geometry lives in the app. The mark is Prism Aperture:
 * an outer rounded frame enclosing a command chevron and an elongated vertical aperture pill
 * that stays flat accent at rest and illuminates with spectral stops when active.
 * The packaged app icons (assets/icon.svg, assets/icon-macos.svg) and the README lockup
 * (assets/readme/lockup-*.svg) carry copies of the same shapes.
 */
import { useId } from "react";
import { cn } from "./cn";

/** Square 64x64 grid matching assets/icon*.svg and the title-bar lockup. */
export const MARK_VIEWBOX = { x: 0, y: 0, width: 64, height: 64 };

export type MarkPart = "frame" | "chevron" | "lens";

/** Prism Aperture on its 64x64 grid. Setup animates these same shapes without copying their geometry. */
export function MarkShapes({ ink, lens, part }: { ink: string; lens: string; part?: MarkPart }) {
	return (
		<>
			{(!part || part === "frame") && <rect x="8" y="10" width="48" height="44" rx="14" fill="none" stroke={ink} strokeWidth="5" />}
			{(!part || part === "chevron") && <path d="M19.5 25.5L27 32L19.5 38.5" fill="none" stroke={ink} strokeWidth="4.8" strokeLinecap="round" strokeLinejoin="round" />}
			{(!part || part === "lens") && <rect x="33" y="21" width="12.5" height="22" rx="6.25" fill={lens} />}
		</>
	);
}

export interface BrandMarkProps {
	/** Rendered height in px; the mark is square. */
	size?: number;
	/** Accessible name; omit when decorative (next to visible text). */
	title?: string;
	/**
	 * `accent` (default): ink in `--fg` and the aperture pill in `--accent` (or spectral stops when `active`).
	 * `current`: every shape in the surrounding text color (the one-color mark).
	 */
	tone?: "accent" | "current";
	/** Illuminates the aperture pill with the four-stop live spectral stops during active streaming. */
	active?: boolean;
	className?: string;
}

/** The brand mark. Exported from ui/ as both `BrandMark` and `Mark`. */
export function BrandMark({ size = 20, title, tone = "accent", active = false, className }: BrandMarkProps) {
	const { x, y, width, height } = MARK_VIEWBOX;
	const uid = useId();
	const mono = tone === "current";
	const useSpectrum = active && !mono;
	const gradId = `${uid}-prism`;
	return (
		<svg
			width={(size * width) / height}
			height={size}
			viewBox={`${x} ${y} ${width} ${height}`}
			fill="none"
			role={title ? "img" : undefined}
			aria-label={title}
			aria-hidden={title ? undefined : true}
			className={cn("shrink-0", className)}
		>
			{useSpectrum && (
				<defs>
					<linearGradient id={gradId} x1="28" y1="16" x2="48" y2="48" gradientUnits="userSpaceOnUse">
						<stop offset="0%" stopColor="var(--spectrum-1)" />
						<stop offset="55%" stopColor="var(--spectrum-2)" />
						<stop offset="100%" stopColor="var(--spectrum-3)" />
					</linearGradient>
				</defs>
			)}
			<MarkShapes
				ink={mono ? "currentColor" : "var(--fg)"}
				lens={mono ? "currentColor" : useSpectrum ? `url(#${gradId})` : "var(--accent)"}
			/>
			{useSpectrum && <circle cx="39.25" cy="27" r="5.5" fill="var(--spectrum-4)" fillOpacity="0.72" />}
		</svg>
	);
}
