import type { SettingInfo } from "@shared/contracts/config";

export interface SettingsSearchItem {
	id: string;
	sectionId: string;
	label: string;
	description: string;
	keywords: string;
}

export type SettingsSearchHit =
	| { kind: "item"; item: SettingsSearchItem }
	| { kind: "raw"; setting: SettingInfo };

/** Curated index across all 13 Settings sections for instant jump-to-section search. */
export const SETTINGS_SEARCH_ITEMS: readonly SettingsSearchItem[] = [
	{
		id: "general.approvalMode",
		sectionId: "general",
		label: "Permission mode",
		description: "Choose when omp asks before reading, editing, or running commands.",
		keywords: "safety approval ask write yolo auto permissions",
	},
	{
		id: "general.newChatFolder",
		sectionId: "general",
		label: "Folder for new chats",
		description: "Default working folder used by New chat and Home.",
		keywords: "cwd directory workspace folder default",
	},
	{
		id: "general.editor",
		sectionId: "general",
		label: "Code editor",
		description: "External editor used when opening files from Changes or Files.",
		keywords: "vscode cursor zed neovim editor open file",
	},
	{
		id: "general.transcript",
		sectionId: "general",
		label: "Transcript view & live thinking",
		description: "Control Normal, Thinking, and Verbose views plus streaming thoughts and previews.",
		keywords: "normal thinking verbose live preview outputs proofs",
	},
	{
		id: "general.voice",
		sectionId: "general",
		label: "Voice input & idle chat hibernation",
		description: "Enable microphone dictation in the composer and pause idle background sessions.",
		keywords: "mic microphone speech dictation hibernate idle",
	},
	{
		id: "general.compaction",
		sectionId: "general",
		label: "Automatic chat summarization & tone",
		description: "Configure auto-compaction threshold tokens and omp response personality.",
		keywords: "compact compaction summarize thresholdTokens personality friendly pragmatic",
	},
	{
		id: "appearance.theme",
		sectionId: "appearance",
		label: "Theme & color palette",
		description: "Switch between Light, Dark, System modes and accent palettes.",
		keywords: "aqua prism ocean forest plum ember rose cobalt jade terracotta graphite dark mode light palette accent",
	},
	{
		id: "appearance.textAndMotion",
		sectionId: "appearance",
		label: "Interface text size & motion",
		description: "Adjust interface text scale from 90% to 130% and reduced-motion behavior.",
		keywords: "font scale textSize zoom animation reduced motion",
	},
	{
		id: "appearance.statusBar",
		sectionId: "appearance",
		label: "Arrange status bar telemetry",
		description: "Choose which live items show in the left and right status bar.",
		keywords: "footer branch cpu memory ram context model thinking cache",
	},
	{
		id: "alerts.notifications",
		sectionId: "alerts",
		label: "Sounds & background alerts",
		description: "Notify when inactive chats complete turns or wait for input.",
		keywords: "notifications bell chime sound alerts",
	},
	{
		id: "shortcuts.reference",
		sectionId: "shortcuts",
		label: "Keyboard shortcuts",
		description: "Search command palette, split view, pane, and chat switching hotkeys.",
		keywords: "hotkeys keybindings cmd ctrl palette split tabs",
	},
	{
		id: "models.roles",
		sectionId: "models",
		label: "Default thinking level, roles & fallback chains",
		description: "Assign models per role, save presets, and configure fallback retry rules.",
		keywords: "defaultThinkingLevel smol slow plan commit advisor presets fallbackChains",
	},
	{
		id: "permissions.tools",
		sectionId: "permissions",
		label: "Per-tool policies & restricted folders",
		description: "Allow, prompt, or deny bash, edit, write, browser, and sensitive folders.",
		keywords: "bash edit write fetch browser computer restrictedFolders forget approvals",
	},
	{
		id: "providers.accounts",
		sectionId: "providers",
		label: "Providers, OAuth accounts & monogram colors",
		description: "Sign in to model providers, manage API keys, and customize account badge swatches.",
		keywords: "login oauth anthropic openai gemini api key account monogram badge swatch color",
	},
	{
		id: "helpers.agents",
		sectionId: "helpers",
		label: "Helpers & task subagents",
		description: "Enable built-in helpers or create project and user specialist agents.",
		keywords: "subagents specialists task reviewer explore agent",
	},
	{
		id: "mcp.servers",
		sectionId: "mcp",
		label: "Connected tools (MCP servers)",
		description: "Add, test, enable, or scope Model Context Protocol servers.",
		keywords: "mcp server stdio http sse tools",
	},
	{
		id: "skills.plugins",
		sectionId: "skills",
		label: "Skills & plugins",
		description: "Manage installed skills, plugins, and project extension overrides.",
		keywords: "skills plugins extensions marketplace learned",
	},
	{
		id: "memory.entries",
		sectionId: "memory",
		label: "Memory & mental models",
		description: "Inspect stored workspace memories, recall scopes, and mental models.",
		keywords: "mnemopi recall entries mental models forget",
	},
	{
		id: "advanced.raw",
		sectionId: "advanced",
		label: "Advanced omp config & crash reports",
		description: "Inspect and edit raw cfg:// keys or toggle anonymous crash reports.",
		keywords: "cfg config yaml raw crashReports reset all",
	},
	{
		id: "about.updates",
		sectionId: "about",
		label: "About visual-omp, omp engine & updates",
		description: "Check version numbers, install updates, roll back releases, or open logs.",
		keywords: "version update rollback brew package manager logs docs issues",
	},
];

const MAX_RAW_HITS = 24;

/** Search both curated Settings features and live raw cfg:// settings keys. */
export function searchSettings(query: string, rawSettings: readonly SettingInfo[]): SettingsSearchHit[] {
	const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) return [];

	const hits: SettingsSearchHit[] = [];
	for (const item of SETTINGS_SEARCH_ITEMS) {
		const haystack = `${item.label} ${item.description} ${item.keywords} ${item.sectionId}`.toLowerCase();
		if (words.every(word => haystack.includes(word))) {
			hits.push({ kind: "item", item });
		}
	}

	let rawCount = 0;
	for (const setting of rawSettings) {
		if (rawCount >= MAX_RAW_HITS) break;
		const haystack = `${setting.key} ${setting.namespace ?? ""} ${setting.description}`.toLowerCase();
		if (words.every(word => haystack.includes(word))) {
			hits.push({ kind: "raw", setting });
			rawCount += 1;
		}
	}

	return hits;
}
