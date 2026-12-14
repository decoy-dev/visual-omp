import { duration, ease, spring } from "../../ui";

/**
 * Props for a `motion.li`/`motion.div` row inside `<AnimatePresence initial={false}>` with `layout="position"`:
 * rows present when the list mounts stay at rest, inserted rows rise in, removed rows fade out, and the rest slide
 * into their new places. Reduced motion keeps only the fades.
 */
export const listRowMotion = {
	initial: { opacity: 0, y: 4 },
	animate: { opacity: 1, y: 0 },
	exit: { opacity: 0, transition: { duration: duration.fast, ease: "easeIn" } },
	transition: { layout: spring.snappy, y: spring.gentle, opacity: { duration: duration.base, ease: ease.outQuart } },
} as const;
