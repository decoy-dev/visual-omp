/**
 * Shared types and constants for session modes, thinking levels, and plan review state.
 */

export type PlanState = "off" | "on" | "paused";
export type GoalState = "off" | "active" | "paused";

/** Thinking levels in omp's Shift+Tab cycle order (`model-controls.ts cycleThinkingLevel`). */
export const THINKING_LEVELS = ["off", "auto", "minimal", "low", "medium", "high", "xhigh", "max", "persistent"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface StatusLine {
	model: string | null;
	thinking: ThinkingLevel | null;
	plan: PlanState;
	goal: GoalState;
	vibe: boolean;
	precise?: boolean;
	loop: boolean;
}

export interface PlanReviewScreen {
	options: { label: string; selected: boolean }[];
	/** "Continue with" role switcher when more than one role is offered; null otherwise. */
	slider: { roles: string[]; selected: number; model: string | null } | null;
}
