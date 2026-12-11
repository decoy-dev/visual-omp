/** Whether omp waits for a decision on the plan. The Plan pane and its tab badge share it; the badge is always mounted. */
import type { SessionController } from "../../state/session";
import { useTspPlanReview } from "../session-tools/planReviewTsp";

/** Plan availability follows semantic documents from the hosted omp screen. */
export function usePlanReviewPending(session: SessionController | null): boolean {
	return useTspPlanReview(session).review !== null;
}
