import { motion, useAnimationControls } from "motion/react";
import { useEffect, useId, useRef } from "react";
import { MARK_VIEWBOX, MarkShapes } from "./BrandMark";
import { cn } from "./cn";
import { ease, spring, useMotionReduced } from "./motion";
import "./PeriscopeMark.css";

export type PeriscopeMood = "still" | "enter" | "celebrate";

export interface PeriscopeMarkProps {
	size: number;
	mood?: PeriscopeMood;
	/** Each change pulses the aperture once, without restarting the mark's current mood. */
	flash?: number;
	inverse?: boolean;
	title?: string;
	className?: string;
}

/** Setup-only character animation for Prism Aperture. BrandMark remains the single source of the mark's shapes. */
export function PeriscopeMark({ size, mood = "still", flash, inverse = false, title, className }: PeriscopeMarkProps) {
	const reduced = useMotionReduced();
	const id = useId();
	const lensClip = `${id}-lens`;
	const gradId = `${id}-prism`;
	const entering = mood === "enter" && !reduced;
	const celebrating = mood === "celebrate" && !reduced;
	const ink = "var(--fg)";
	const lens = mood === "still" ? "var(--accent)" : `url(#${gradId})`;
	const { x, y, width, height } = MARK_VIEWBOX;
	const flashControls = useAnimationControls();
	const previousFlash = useRef(flash);

	useEffect(() => {
		if (reduced) {
			flashControls.stop();
			flashControls.set({ opacity: 1 });
		} else if (previousFlash.current !== flash) {
			void flashControls.start({ opacity: [1, 0.35, 1], transition: { duration: 0.14, ease: ease.outQuart } });
		}
		previousFlash.current = flash;
	}, [flash, reduced, flashControls]);

	return (
		<svg
			width={size}
			height={size}
			viewBox={`${x} ${y} ${width} ${height}`}
			fill="none"
			role={title ? "img" : undefined}
			aria-label={title}
			aria-hidden={title ? undefined : true}
			data-region={inverse ? "chrome" : undefined}
			className={cn("shrink-0 overflow-visible", className)}
		>
			<defs>
				<clipPath id={lensClip}><MarkShapes part="lens" ink={ink} lens={lens} /></clipPath>
				<linearGradient id={gradId} x1="28" y1="16" x2="48" y2="48" gradientUnits="userSpaceOnUse">
					<stop offset="0%" stopColor="var(--spectrum-1)" />
					<stop offset="55%" stopColor="var(--spectrum-2)" />
					<stop offset="100%" stopColor="var(--spectrum-3)" />
				</linearGradient>
			</defs>
			<g key={`${mood}-${reduced}`}>
				<motion.g
					initial={entering ? { opacity: 0, scale: 0.92 } : false}
					animate={{ opacity: 1, scale: 1 }}
					style={{ transformBox: "view-box", originX: "32px", originY: "32px" }}
					transition={{ duration: 0.34, ease: ease.outExpo }}
				>
					<MarkShapes part="frame" ink={ink} lens={lens} />
				</motion.g>
				<motion.g
					initial={entering ? { opacity: 0, x: -4 } : false}
					animate={{ opacity: 1, x: 0 }}
					transition={{ duration: 0.28, delay: entering ? 0.14 : 0, ease: ease.outQuart }}
				>
					<MarkShapes part="chevron" ink={ink} lens={lens} />
				</motion.g>
				<motion.g
					initial={celebrating ? { y: 0 } : false}
					animate={celebrating ? { y: [0, -height * 0.08, 0] } : { y: 0 }}
					transition={{ duration: 0.64, times: [0, 0.4, 1], ease: ease.outQuart }}
				>
					<motion.g
						initial={entering ? { scaleY: 0, opacity: 0 } : false}
						animate={{ scaleY: 1, opacity: 1 }}
						style={{ transformBox: "view-box", originX: "39.25px", originY: "32px" }}
						transition={{ ...spring.gentle, visualDuration: 0.44, delay: entering ? 0.24 : 0 }}
					>
						<g className={entering ? "prism-aperture-orb" : undefined}>
							<motion.g initial={false} animate={flashControls}>
								<MarkShapes part="lens" ink={ink} lens={lens} />
								{mood !== "still" && <circle cx="39.25" cy="27" r="5.5" fill="var(--spectrum-4)" fillOpacity="0.72" />}
							</motion.g>
							{celebrating && (
								<g clipPath={`url(#${lensClip})`}>
									<motion.rect
										x="28" y="14" width="24" height="8" fill="var(--spectrum-4)" fillOpacity="0.7"
										initial={{ y: 12, opacity: 0 }}
										animate={{ y: 46, opacity: [0, 0.85, 0] }}
										transition={{ duration: 0.44, delay: 0.18, ease: ease.outQuart }}
									/>
								</g>
							)}
						</g>
					</motion.g>
				</motion.g>
			</g>
		</svg>
	);
}
