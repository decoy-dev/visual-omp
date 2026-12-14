import { currentDock, useApp, useDockVisible } from "../../state/app";

/** The pane is on screen (polling and heavy work only run while visible): not while a page or the chat covers the dock. */
export function usePaneVisible(id: string): boolean {
	const visible = useDockVisible();
	return useApp(state => currentDock(state).pane === id) && visible;
}
