/**
 * Allowlisted code editors supported for "Open in editor" actions.
 * Main resolves binaries and app bundles from this fixed catalog and never runs arbitrary commands from preferences.
 */

export const EDITOR_CATALOG = [
	{ id: "vscode", name: "Visual Studio Code" },
	{ id: "vscode-insiders", name: "Visual Studio Code Insiders" },
	{ id: "cursor", name: "Cursor" },
	{ id: "zed", name: "Zed" },
	{ id: "windsurf", name: "Windsurf" },
	{ id: "sublime", name: "Sublime Text" },
	{ id: "webstorm", name: "WebStorm" },
] as const;

export type EditorId = (typeof EDITOR_CATALOG)[number]["id"];

export interface DetectedEditor {
	id: EditorId;
	name: string;
}

const BY_ID = new Map<string, (typeof EDITOR_CATALOG)[number]>(EDITOR_CATALOG.map(entry => [entry.id, entry]));

export function isEditorId(value: unknown): value is EditorId {
	return typeof value === "string" && BY_ID.has(value);
}

export function editorName(id: EditorId): string {
	return BY_ID.get(id)?.name ?? id;
}
