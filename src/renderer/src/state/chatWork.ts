import { runningHelpers } from "../features/panes/derive";
import { activeScheduledCount } from "./scheduledPrompts";
import type { SessionView } from "./session";

/** What closing a chat or quitting the app would stop in it: omp's reply in progress, helpers at work, and scheduled prompts. */
export interface ChatWork {
	/** omp's own turn is running (`SessionView.working`). */
	replying: boolean;
	/** Helpers working now, by the Tasks badge's rule (`runningHelpers`): none without a running omp. */
	helpers: number;
	/** Pending `/schedule` prompts owned by this chat's running omp process. Omitted when zero. */
	scheduled?: number;
}

/** Reply or helper work currently executing, excluding idle scheduled prompts (which survive omp restarts). */
export function activeTurnWork(view: SessionView | null): ChatWork | null {
	if (!view) return null;
	const work: ChatWork = { replying: view.working, helpers: runningHelpers(view) };
	return work.replying || work.helpers > 0 ? work : null;
}

/** The work in flight in a chat, or null when closing it stops nothing that runs. */
export function workInFlight(view: SessionView | null): ChatWork | null {
	if (!view) return null;
	const scheduled = activeScheduledCount(view);
	const work: ChatWork = { replying: view.working, helpers: runningHelpers(view), ...(scheduled > 0 ? { scheduled } : {}) };
	return work.replying || work.helpers > 0 || scheduled > 0 ? work : null;
}
