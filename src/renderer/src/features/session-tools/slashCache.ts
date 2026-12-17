/** Typed lines that can change omp's command list (MCP prompts, skills, plugin commands). */
const CHANGES_COMMANDS: ReadonlySet<string> = new Set(["mcp", "skills", "plugins", "plugin", "marketplace", "reload-plugins", "refresh", "reload"]);

/**
 * When such a line last ran per project. Listings ask omp again for a minute afterwards, because the
 * command may still be installing or reconnecting when the menu opens next.
 */
const changedAt = new Map<string, number>();
const CHANGE_WINDOW_MS = 60_000;

/** Marks a project's slash command list as needing a fresh read from omp for a minute. */
export function markSlashCommandsChanged(projectPath: string | undefined, commandName: string): void {
	if (projectPath && CHANGES_COMMANDS.has(commandName)) changedAt.set(projectPath, Date.now());
}

/** True while a recent command means the next slash-command listing should bypass main's cache. */
export function isSlashCommandsFresh(projectPath: string): boolean {
	const since = changedAt.get(projectPath);
	const fresh = since !== undefined && Date.now() - since < CHANGE_WINDOW_MS;
	if (!fresh) changedAt.delete(projectPath);
	return fresh;
}
