/**
 * omp's builtin slash commands, reviewed against omp v19.9.1 (`packages/coding-agent/src/slash-commands/`
 * `builtin-*.ts`, in `builtin-registry.ts` order). omp's RPC `get_available_commands`
 * lists only the builtins that also run outside its terminal UI, so this list fills in the rest
 * (settings, tree, resume and others). Descriptions are omp's own static text. omp builds three of
 * them at runtime from key bindings (`/loop`, `/switch`, `/effort`); those name the default keys
 * here. The `/effort` and `/compact` subcommands are spelled out from omp's thinking levels and
 * compact modes. Smithery's `/mcp` subcommands are omitted: Smithery shut down its API on October 31,
 * 2026, and omp 18.18.9 removed them. `/unpin` arrived in omp 18.17.0, `/commit` in omp 18.20.1,
 * `/ultrafast` in omp 19.3.0, `/schedule` in omp 19.4.0, `/sampling` and `/secrets` in omp 19.4.2,
 * `/session unpin` in omp 19.4.3, `/cd` (alias of `/move`) and `/loop` steer/replace text in omp
 * 19.4.7, `/debug` subcommands, `/secrets rm #<n>` and updated `/branch` wording in omp 19.4.9,
 * `/perf` and expanded `/compact` modes in omp 19.4.10, `/resume @agy` in omp 19.4.11, `/handoff --local`
 * in omp 19.5.0 (`/handoff` wording also changed in omp 19.0.0), `/precise` and `/effort persistent` in omp
 * 19.6.0, `/modelpreset clear` in omp 19.6.1, `/refresh` in omp 19.7.0, `/reload` (replacing
 * `/refresh` and `/reload-plugins` while keeping `/refresh` as an alias and adding `tree` and `keep`)
 * alongside `/wrapped` in omp 19.7.1, `/live` updated its description for Codex or Stencil Cloud
 * in omp 19.8.2, `/usage` added `[:credit-id]` to its reset hint and subcommand usage in omp 19.8.10,
 * `/text-tools` arrived in omp 19.8.12, `/dose` arrived in omp 19.8.13, and `/extended-context` and
 * `/reload` (including its `keep` subcommand) updated their descriptions in omp 19.8.15.
 * omp 18.20.3 removed `/seance`, omp 19.4.2 removed `/slow` `status`, added `[model]` to
 * `/model`, and added `:speed` to `/switch`, omp 19.7.1 removed `/refresh` and `/reload-plugins`, and
 * omp 19.8.4 removed `/wrapped`.
 * `addedIn`, `removedIn`, `hintSince`, `descriptionSince` and `usageSince` keep commands, aliases,
 * subcommands, hints and descriptions matched to the omp version (`builtinCommandsFor`).
 *
 * When omp is asked, known builtins keep this catalog's terminal UI entry while unknown newer
 * builtins and dynamic commands are appended (`mergeSlashCommands`). omp 19.5.0 marks some commands
 * and subcommands `inline` so its own editor can run them without sending the draft; RPC strips that
 * flag (subcommands carry only name, description and usage), and this catalog does not record it.
 */
import type { SlashCommandInfo } from "@shared/contracts/composer";
import { compareSemver } from "@shared/semver";

interface BuiltinSubcommandSpec {
	name: string;
	description?: string;
	/** Versioned description overrides; older omp keeps `description`, and newer omp uses the latest matching entry. */
	descriptionSince?: readonly BuiltinDescriptionVersion[];
	usage?: string;
	/** Versioned usage overrides; older omp keeps `usage` (or null), and newer omp uses the latest matching entry. */
	usageSince?: readonly BuiltinUsageVersion[];
	/** The first omp version with this subcommand; older omp does not offer it. */
	addedIn?: string;
	/** The first omp version without this subcommand; older omp still offers it. */
	removedIn?: string;
}

interface BuiltinHintVersion {
	/** The first omp version using this hint. */
	version: string;
	hint: string | null;
}

interface BuiltinDescriptionVersion {
	/** The first omp version using this description. */
	version: string;
	description: string;
}

interface BuiltinUsageVersion {
	/** The first omp version using this usage hint. */
	version: string;
	usage: string | null;
}

interface BuiltinAliasSpec {
	name: string;
	/** The first omp version with this alias; older omp does not offer it. */
	addedIn?: string;
	/** The first omp version without this alias; older omp still offers it. */
	removedIn?: string;
}

interface BuiltinSpec {
	name: string;
	aliases?: readonly (string | BuiltinAliasSpec)[];
	description: string;
	/** Versioned description overrides; older omp keeps `description`, and newer omp uses the latest matching entry. */
	descriptionSince?: readonly BuiltinDescriptionVersion[];
	hint?: string;
	/** Versioned hint overrides; older omp keeps `hint` (or null), and newer omp uses the latest matching entry. */
	hintSince?: readonly BuiltinHintVersion[];
	subcommands?: BuiltinSubcommandSpec[];
	/** The first omp version with this command; older omp does not offer it. */
	addedIn?: string;
	/** The first omp version without this command; older omp still offers it. */
	removedIn?: string;
}

const BUILTINS: readonly BuiltinSpec[] = [
	{
		name: "security",
		description: "Plan, run, inspect, import, and compare OMP-native security scans",
		hint: "<plan|scan|status|cancel|scans|show|import|export|validate|compare|disposition>",
		subcommands: [
			{ name: "plan", description: "Create an immutable security scan plan" },
			{ name: "scan", description: "Start a planned or newly planned native scan" },
			{ name: "status", description: "Show native scan operation status" },
			{ name: "cancel", description: "Cancel a running native scan" },
			{ name: "scans", description: "List stored project security scans" },
			{ name: "show", description: "Render a scan or security:// resource" },
			{ name: "import", description: "Import SARIF or a Codex Security bundle" },
			{ name: "export", description: "Export a canonical bundle, SARIF, or report" },
			{ name: "validate", description: "Validate one finding with OMP-native tools" },
			{ name: "compare", description: "Compare finding lineage across two scans" },
			{ name: "disposition", description: "Set a finding disposition with rationale" },
		],
	},
	{ name: "settings", description: "Open settings menu" },
	{
		name: "setup",
		aliases: ["providers"],
		description: "Open provider setup",
		subcommands: [
			{ name: "providers", description: "Configure sign-in and web search providers" },
		],
	},
	{ name: "plan", description: "Toggle plan mode (agent plans before executing)", hint: "[prompt]" },
	{ name: "plan-review", description: "Re-open the plan review for the latest plan (plan mode only)" },
	{ name: "vibe", description: "Toggle vibe mode (direct persistent fast/good worker sessions; read-only toolset)", hint: "[prompt]" },
	{ name: "precise", description: "Toggle precise mode (auto-continues when Jev detects cut corners)", hint: "[prompt]", addedIn: "19.6.0" },
	{
		name: "goal",
		description: "Toggle goal mode (persistent autonomous objective for this session)",
		hint: "[objective]",
		subcommands: [
			{ name: "set", description: "Set or replace the goal", usage: "<objective>" },
			{ name: "show", description: "Show current goal details" },
			{ name: "pause", description: "Pause the current goal" },
			{ name: "resume", description: "Resume a paused goal" },
			{ name: "drop", description: "Drop the current goal" },
			{ name: "budget", description: "Adjust the token budget", usage: "<N|off>" },
		],
	},
	{ name: "guided-goal", description: "Have the agent interview you in chat, then set up goal mode", hint: "[rough objective]" },
	{
		name: "loop",
		description: "Toggle loop mode. While enabled, the next prompt you send re-submits after every yield. Bound it with a count/duration, or gate it with `--until '<cmd>'` / `--while '<cmd>'`; the command's exit status decides whether the next iteration runs. Esc suspends the ongoing loop; /loop again to disable.",
		descriptionSince: [{ version: "19.4.7", description: "Toggle loop mode. While enabled, the next prompt you send re-submits after every yield. Bound it with a count/duration, or gate it with `--until '<cmd>'` / `--while '<cmd>'`; the command's exit status decides whether the next iteration runs. Esc suspends the ongoing loop. While a loop runs, typed messages steer it once; /loop <prompt> replaces its prompt and a bare /loop disables it." }],
		hint: "[count|duration] [--while|--until '<cmd>'] [prompt]",
	},
	{ name: "queue", description: "Queue a message for after the agent yields", hint: "<message>" },
	{ name: "model", aliases: ["models"], description: "Switch model for this session", hintSince: [{ version: "19.4.2", hint: "[model]" }] },
	{
		name: "switch",
		description: "Switch model for this session (same as Alt+P); accepts fuzzy ids, provider/id, @role, :level",
		descriptionSince: [{ version: "19.4.2", description: "Switch model for this session (same as Alt+P); accepts fuzzy ids, provider/id, @role, :level, :speed" }],
		hint: "[model]",
	},
	{
		name: "fast",
		description: "Toggle fast service (priority tier)",
		hint: "[on|off]",
		subcommands: [
			{ name: "on", description: "Enable fast mode (priority tier)" },
			{ name: "off", description: "Disable fast mode" },
		],
	},
	{
		name: "ultrafast",
		description: "Toggle Ultrafast service on supported OpenAI-family models",
		hint: "[on|off]",
		addedIn: "19.3.0",
		subcommands: [
			{ name: "on", description: "Enable Ultrafast mode" },
			{ name: "off", description: "Disable Ultrafast mode" },
		],
	},
	{
		name: "slow",
		description: "Toggle slow mode: flex tier on OpenAI/Google; on Anthropic, continue at low priority after the Claude session limit",
		hint: "[on|off|status]",
		hintSince: [{ version: "19.4.2", hint: "[on|off]" }],
		subcommands: [
			{ name: "on", description: "Flex tier, or Anthropic low priority at the session limit (auto)" },
			{ name: "off", description: "Standard service; stop Anthropic low priority" },
			{ name: "status", description: "Show slow mode status", removedIn: "19.4.2" },
		],
	},
	{
		name: "skillful",
		description: "Toggle listing available skills in the system prompt (session only)",
		hint: "[on|off|status]",
		subcommands: [
			{ name: "on", description: "List skills in the prompt for this session" },
			{ name: "off", description: "Omit the skills listing for this session" },
			{ name: "status", description: "Show skill listing status" },
		],
	},
	{
		name: "text-tools",
		description: "Dangerously allow the current model to call tools by writing them as text (saved per model)",
		hint: "[on|off|reset|status]",
		addedIn: "19.8.12",
		subcommands: [
			{ name: "on", description: "Dangerous: run calls this model writes as text, injected ones included" },
			{ name: "off", description: "Refuse them without notices" },
			{ name: "reset", description: "Forget what is saved for this model" },
			{ name: "status", description: "Show whether they run" },
		],
	},
	{
		name: "extended-context",
		description: "Toggle extended context windows",
		descriptionSince: [{ version: "19.8.15", description: "Toggle extended context windows for this session" }],
		hint: "[on|off|status]",
		subcommands: [
			{ name: "on", description: "Enable larger context windows" },
			{ name: "off", description: "Use default or standard-pricing context windows" },
			{ name: "status", description: "Show extended context status" },
		],
	},
	{
		name: "computer",
		description: "Toggle computer use for this session",
		hint: "[on|off]",
		subcommands: [
			{ name: "on", description: "Enable computer use for this session" },
			{ name: "off", description: "Disable computer use for this session" },
		],
	},
	{ name: "ratchet", description: "Build (or reuse) an eval for an LLM flow, then hillclimb it unattended", hint: "[flow and goal]" },
	{
		name: "prewalk",
		description: "Arm, restart, or cancel a one-shot model handoff",
		hint: "[into] | restart [from] [into] | off",
		subcommands: [
			{ name: "restart", description: "Return to the planning model and re-arm the handoff (default prewalk.from → prewalk.into)", usage: "[from] [into]" },
			{ name: "off", description: "Cancel this session's handoff without changing the active model" },
		],
	},
	{
		name: "modelpreset",
		description: "Save and switch model presets (role models + thinking level)",
		hint: "[save|switch|delete|list] [name]",
		hintSince: [{ version: "19.6.1", hint: "[save|switch|clear|delete|list] [name]" }],
		subcommands: [
			{ name: "list", description: "List saved presets" },
			{ name: "save", description: "Save the current role models and thinking level", usage: "<name>" },
			{ name: "switch", description: "Apply a saved preset", usage: "<name>" },
			{ name: "clear", description: "Leave the current preset for the configured role models", addedIn: "19.6.1" },
			{ name: "delete", description: "Delete a saved preset", usage: "<name>" },
		],
	},
	{
		name: "sampling",
		description: "Show or set sampling overrides for this session (provider support varies)",
		hint: "[parameter] [value|default]",
		addedIn: "19.4.2",
		subcommands: [
			{ name: "temperature", description: "a finite non-negative number", usage: "[value|default]" },
			{ name: "top_p", description: "a number from 0 to 1", usage: "[value|default]" },
			{ name: "top_k", description: "a non-negative integer", usage: "[value|default]" },
		],
	},
	{
		name: "dose",
		description: "Dose the model's neurons for this session, by preset or like L43N1087+0.2",
		hint: "[preset[*scale] | L<layer>N<neuron>±<dose> ... | off]",
		addedIn: "19.8.13",
	},
	{
		name: "effort",
		description: "Set reasoning effort (thinking level, intelligence) for this session; Shift+Tab cycles levels",
		hint: "[level]",
		subcommands: [
			{ name: "off", description: "No reasoning" },
			{ name: "minimal", description: "Very brief reasoning (~1k tokens)" },
			{ name: "low", description: "Light reasoning (~2k tokens)" },
			{ name: "medium", description: "Moderate reasoning (~8k tokens)" },
			{ name: "high", description: "Deep reasoning (~16k tokens)" },
			{ name: "xhigh", description: "Extended reasoning (~32k tokens)" },
			{ name: "max", description: "Maximum reasoning the model supports" },
			{ name: "persistent", description: "Sustained reasoning for long-running tasks", addedIn: "19.6.0" },
			{ name: "auto", description: "Auto-detect per prompt" },
		],
	},
	{
		name: "advisor",
		description: "Toggle the advisor (a second model that reviews each turn and injects notes)",
		hint: "[on|off|status|dump [raw]|configure]",
		subcommands: [
			{ name: "on", description: "Enable the advisor" },
			{ name: "off", description: "Disable the advisor" },
			{ name: "status", description: "Show advisor status" },
			{ name: "dump", description: "Copy the advisor's transcript to clipboard", usage: "[raw]" },
			{ name: "configure", description: "Open the advisor configuration editor (TUI)" },
		],
	},
	{ name: "export", description: "Export session to HTML file", hint: "[--themes] [path]" },
	{ name: "trace", description: "Open this session's trace in the stats dashboard" },
	{
		name: "dump",
		description: "Copy session transcript to clipboard (and write LLM request JSON to tmp)",
		hint: "[all|anon]",
		subcommands: [
			{ name: "all", description: "Write a zip with the main transcript, LLM request JSON, and one file per subagent" },
			{ name: "anon", description: "Write a zip of anonymized session JSONL (contents redacted, metadata kept) plus subagents" },
		],
	},
	{ name: "share", description: "Share session via an encrypted link (share server or secret gist)" },
	{
		name: "collab",
		description: "Share this session live via a relay",
		hint: "[start|view|list|stop|status] [relayUrl]",
		subcommands: [
			{ name: "view", description: "Share a read-only link (guests can watch, not prompt)" },
			{ name: "list", description: "List active local Collab hosts (no links; use `omp collab link`)" },
			{ name: "status", description: "Show link + participants" },
			{ name: "stop", description: "Stop sharing" },
		],
	},
	{ name: "join", description: "Join a shared collab session", hint: "<link>" },
	{ name: "leave", description: "Leave the collab session" },
	{
		name: "browser",
		description: "Toggle browser eval-prelude headless vs visible mode",
		hint: "[headless|visible]",
		subcommands: [
			{ name: "headless", description: "Switch to headless mode" },
			{ name: "visible", description: "Switch to visible mode" },
		],
	},
	{ name: "copy", description: "Pick text or code from the conversation to copy" },
	{ name: "open", description: "Open the last link from the conversation in your browser (or pick one with /copy)" },
	{
		name: "secrets",
		description: "Manage saved and session secrets (list, add, rm)",
		hint: "[list|add|rm]",
		addedIn: "19.4.2",
		subcommands: [
			{ name: "list", description: "List saved and session-only secrets" },
			{ name: "add", description: "Save a secret using hidden input" },
			{
				name: "rm",
				description: "Remove a saved secret",
				descriptionSince: [{ version: "19.4.9", description: "Remove a saved secret, or a session-only one by its number" }],
				usageSince: [{ version: "19.4.9", usage: "<name>|#<n>" }],
			},
		],
	},
	{
		name: "schedule",
		description: "Send a prompt later: after a duration, at a time, or when the rate limit resets",
		hint: "[<when> <prompt>|list|cancel]",
		addedIn: "19.4.0",
		subcommands: [
			{ name: "list", description: "List scheduled prompts" },
			{ name: "cancel", description: "Cancel a scheduled prompt", usage: "<id>|all" },
		],
	},
	{
		name: "todo",
		description: "View or modify the agent's todo list",
		hint: "<subcommand>",
		subcommands: [
			{ name: "edit", description: "Open todos in $EDITOR (Markdown round-trip)" },
			{ name: "copy", description: "Copy todos as Markdown to clipboard" },
			{ name: "expand", description: "Show every phase and task in the HUD" },
			{ name: "collapse", description: "Restore the bounded HUD preview" },
			{ name: "export", description: "Write todos as Markdown to a file (default: TODO.md)", usage: "[<path>]" },
			{ name: "import", description: "Replace todos from a Markdown file (default: TODO.md)", usage: "[<path>]" },
			{ name: "append", description: "Append a task; phase fuzzy-matched or auto-created", usage: "[<phase>] <task...>" },
			{ name: "start", description: "Mark task in_progress (fuzzy-matched)", usage: "<task>" },
			{ name: "done", description: "Mark task/phase/all completed (fuzzy-matched)", usage: "[<task|phase>]" },
			{ name: "drop", description: "Mark task/phase/all abandoned (fuzzy-matched)", usage: "[<task|phase>]" },
			{ name: "rm", description: "Remove task/phase/all (fuzzy-matched)", usage: "[<task|phase>]" },
		],
	},
	{
		name: "session",
		description: "Session management commands",
		hint: "[info|delete|pin [account]]",
		hintSince: [{ version: "19.4.3", hint: "[info|delete|pin [account]|unpin]" }],
		subcommands: [
			{ name: "info", description: "Show session info and stats" },
			{ name: "delete", description: "Delete current session and return to selector" },
			{ name: "pin", description: "Pin a stored OAuth account to the current provider for this session", usage: "[account]" },
			{ name: "unpin", description: "Unpin the current provider's account so it is selected automatically again", addedIn: "19.4.3" },
		],
	},
	{
		name: "jobs",
		description: "Show async background jobs status",
		hint: "[full|kill <id>|kill all]",
		subcommands: [
			{ name: "full", description: "Show full, untruncated command lines" },
			{ name: "kill", description: "Cancel a running background job", usage: "<id>|all" },
		],
	},
	{
		name: "usage",
		description: "Show provider usage and limits",
		hint: "[show|reset [provider/credential-id|provider/active]]",
		hintSince: [{ version: "19.8.10", hint: "[show|reset [provider/credential-id|provider/active][:credit-id]]" }],
		subcommands: [
			{ name: "show", description: "Show provider usage and limits" },
			{
				name: "reset",
				description: "Spend a saved provider rate-limit reset",
				usage: "[provider/credential-id|provider/active]",
				usageSince: [{ version: "19.8.10", usage: "[provider/credential-id|provider/active][:credit-id]" }],
			},
		],
	},
	{ name: "wrapped", description: "Replay your year in omp, Wrapped-style", hint: "[year]", addedIn: "19.7.1", removedIn: "19.8.4" },
	{ name: "stats", description: "Launch the local stats dashboard", hint: "[--port <port>] [--host <host>]" },
	{ name: "perf", description: "Show the CPU sampling report: top CPU eaters and worst stalls", hint: "[days]", addedIn: "19.4.10" },
	{
		name: "changelog",
		description: "Show changelog entries",
		hint: "[full|last [N]]",
		subcommands: [
			{ name: "full", description: "Show complete changelog" },
			{ name: "last", description: "Show the last N releases (default 1)", usage: "[N]" },
		],
	},
	{ name: "hotkeys", description: "Show all keyboard shortcuts" },
	{ name: "tools", description: "Show tools currently visible to the agent" },
	{ name: "context", description: "Browse context usage and detailed content" },
	{ name: "local", description: "Open a session local:// file in $EDITOR (picker when no name given)", hint: "[name]" },
	{ name: "extensions", aliases: ["status"], description: "Open Extension Control Center dashboard" },
	{ name: "agents", description: "Open the agents hub (per-agent model, prewalk, and advisor)" },
	{ name: "git", description: "Open the git UI (split diff viewer, staging, commit composer)", hint: "[revision]" },
	{ name: "hub", aliases: ["subagents"], description: "Open the live Agent Hub (subagents, including finished ones)" },
	{
		name: "branch",
		aliases: ["rewind"],
		description: "Rewind to a previous message in a new session, keeping this one unchanged",
		descriptionSince: [{ version: "19.4.9", description: "Rewind to a previous message, keeping the old path as a branch" }],
	},
	{
		name: "fork",
		description: "Fork this session, or open it in a multiplexer pane or window",
		subcommands: [
			{ name: "pane", description: "Open the fork in a new terminal pane" },
			{ name: "window", description: "Open the fork in a new multiplexer window" },
			{ name: "tab", description: "Alias for window" },
		],
	},
	{ name: "tree", description: "Navigate session tree (switch branches)" },
	{ name: "login", description: "Login with OAuth provider", hint: "[provider|redirect URL]" },
	{ name: "logout", description: "Logout from OAuth provider", hint: "[provider]" },
	{
		name: "mcp",
		description: "Manage MCP servers (add, list, remove, test)",
		hint: "<subcommand>",
		subcommands: [
			{ name: "add", description: "Add a new MCP server", usage: "<name> [--scope project|user] [--url <url>] [-- <command...>]" },
			{ name: "list", description: "List all configured MCP servers" },
			{ name: "remove", description: "Remove an MCP server", usage: "<name> [--scope project|user]" },
			{ name: "test", description: "Test connection to a server", usage: "<name>" },
			{ name: "reauth", description: "Reauthorize OAuth for a server", usage: "<name>" },
			{ name: "unauth", description: "Remove OAuth auth from a server", usage: "<name>" },
			{ name: "enable", description: "Enable an MCP server", usage: "<name>" },
			{ name: "disable", description: "Disable an MCP server", usage: "<name>" },
			{ name: "reconnect", description: "Reconnect to a specific MCP server", usage: "<name>" },
			{ name: "reload", description: "Force reload MCP runtime tools" },
			{ name: "resources", description: "List available resources from connected servers" },
			{ name: "prompts", description: "List available prompts from connected servers" },
			{ name: "notifications", description: "Show notification capabilities and subscriptions" },
			{ name: "help", description: "Show help message" },
		],
	},
	{ name: "commit", description: "Commit only the changes this agent and its subagents made", hint: "[instructions]", addedIn: "18.20.1" },
	{
		name: "ssh",
		description: "Manage SSH hosts (add, list, remove)",
		hint: "<subcommand>",
		subcommands: [
			{ name: "add", description: "Add an SSH host", usage: "<name> --host <host> [--user <user>] [--port <port>] [--key <keyPath>] [--scope project|user]" },
			{ name: "list", description: "List all configured SSH hosts" },
			{ name: "remove", description: "Remove an SSH host", usage: "<name> [--scope project|user]" },
			{ name: "help", description: "Show help message" },
		],
	},
	{ name: "new", description: "Start a new session" },
	{ name: "fresh", description: "Reset provider stream state without changing the local transcript" },
	{ name: "clear", description: "Clear the conversation context in place, keeping the session" },
	{ name: "delete", description: "Delete the current session and start a new one" },
	{
		name: "compact",
		description: "Manually compact the session context",
		hint: "[soft|remote|snapcompact] [focus]",
		// Upstream `offeredCompactModes()` offers `spotlight` only when `session.offersSpotlightCompaction()` is true.
		// The static catalog omits it; live host completions add `spotlight` for eligible sessions, while explicit typing still goes to omp.
		hintSince: [
			{ version: "19.4.0", hint: "[soft|remote|snapcompact|handoff] [focus]" },
			{ version: "19.4.10", hint: "[remote|snapcompact|handoff|shake|smolscan|soft] [focus]" },
		],
		subcommands: [
			{ name: "soft", description: "Summarize locally with the active model (skip server compaction)", usage: "[focus]" },
			{
				name: "remote",
				description: "Summarize via OpenAI-compatible server compaction, then fall back to a local summary",
				descriptionSince: [{ version: "19.4.10", description: "Summarize via OpenAI-compatible or Anthropic server compaction, then fall back to a local summary" }],
				usage: "[focus]",
			},
			{ name: "snapcompact", description: "Archive history onto dense bitmap images the model reads back (no LLM call)" },
			{ name: "handoff", description: "Generate a handoff summary in the background and compact in place", usage: "[focus]", addedIn: "19.4.0" },
			{ name: "shake", description: "Progressively compact and elide heavy tool results, arguments, and blocks in place (no LLM call)", addedIn: "19.4.10" },
			{ name: "smolscan", description: "Use @smol to extract and mark key turns verbatim tailored to a followup query", usage: "[focus]", addedIn: "19.4.10" },
		],
	},
	{
		name: "refresh",
		description: "Apply held context changes now (tools, MCP, skills, settings); breaks the prompt cache once",
		addedIn: "19.7.0",
		removedIn: "19.7.1",
	},
	{
		name: "reload",
		addedIn: "19.7.1",
		aliases: ["refresh"],
		description: "Reload everything that reaches the context (prompt files, rules, skills, agents, commands, MCP) and apply it now; breaks the prompt cache once",
		descriptionSince: [
			{
				version: "19.8.15",
				description: "Reload extensions and everything that reaches the context (prompt files, rules, skills, agents, commands, MCP) and apply it now; may break the prompt cache once",
			},
		],
		hint: "[tree] [keep]",
		subcommands: [
			{ name: "tree", description: "Also reload every live subagent below this session" },
			{
				name: "keep",
				description: "Reload without breaking the prompt cache; changes apply at the next prompt refresh",
				descriptionSince: [
					{
						version: "19.8.15",
						description: "Reload without breaking the prompt cache; tools update now where possible, the rest at the next prompt refresh",
					},
				],
			},
		],
	},
	{
		name: "shake",
		description: "Drop heavy content from context (tool results, large blocks)",
		hint: "[elide|images|thinking]",
		subcommands: [
			{ name: "elide", description: "Strip tool results + large blocks (default)" },
			{ name: "images", description: "Strip image blocks" },
			{ name: "thinking", description: "Drop all thinking blocks" },
		],
	},
	{
		name: "handoff",
		description: "Summarize the session into a handoff document and compact in place",
		descriptionSince: [
			{ version: "19.0.0", description: "Compact in the background with a handoff summary (alias for /compact handoff)" },
			{ version: "19.5.0", description: "Compact with a handoff summary, or export a model-free continuation brief with --local" },
		],
		hint: "[focus instructions]",
		hintSince: [{ version: "19.5.0", hint: "[--local | focus instructions]" }],
	},
	{ name: "seance", description: "Consult a saved session without resuming it", hint: "[session id|path] [--model selector]", removedIn: "18.20.3" },
	{
		name: "resume",
		description: "Resume a different session",
		hint: "[session id|@claude|@codex]",
		hintSince: [{ version: "19.4.11", hint: "[session id|@claude|@codex|@agy]" }],
	},
	{ name: "pin", description: "Pin or unpin a session at the top of the resume list", hint: "[session id]" },
	{ name: "unpin", description: "Unpin a session from the top of the resume list", hint: "[session id]", addedIn: "18.17.0" },
	{ name: "btw", description: "Ask a side question, or browse this session's BTW history", hint: "[question]" },
	{ name: "tan", description: "Run a full background agent on tangential work", hint: "<work>" },
	{ name: "omfg", description: "Forge a TTSR rule from a complaint to stop a recurring behavior", hint: "<complaint>" },
	{ name: "cleanse", description: "Detect and fix project diagnostics with weighted parallel subagents", hint: "[request] [--all]" },
	{ name: "retry", description: "Retry the last failed agent turn" },
	{
		name: "debug",
		description: "Open debug tools selector",
		subcommands: [
			{ name: "open-artifacts", description: "Open session artifacts in file manager", addedIn: "19.4.9" },
			{ name: "performance", description: "Profile CPU, reproduce, then bundle", addedIn: "19.4.9" },
			{ name: "work", description: "Open flamegraph of last 30s", addedIn: "19.4.9" },
			{ name: "dump", description: "Create report bundle immediately", addedIn: "19.4.9" },
			{ name: "memory", description: "Memory statistics + bundle", addedIn: "19.4.9" },
			{ name: "logs", description: "Show last 50 log entries", addedIn: "19.4.9" },
			{ name: "system", description: "Show environment details", addedIn: "19.4.9" },
			{ name: "terminal", description: "Subprotocols, geometry, scrollback strategy", addedIn: "19.4.9" },
			{ name: "protocols", description: "Styling, links, text sizing, graphics, notify", addedIn: "19.4.9" },
			{ name: "request", description: "Every agent's current request: phase, timing, retries and headers", addedIn: "19.4.9" },
			{ name: "raw-sse", description: "Show live provider SSE frames", addedIn: "19.4.9" },
			{ name: "remote-debugger", description: "Expose JavaScriptCore inspector socket (experimental)", addedIn: "19.4.9" },
			{ name: "transcript", description: "Write visible TUI conversation to a temp txt", addedIn: "19.4.9" },
			{ name: "clear-cache", description: "Remove saved tool outputs from sessions unused for 30 days", addedIn: "19.4.9" },
		],
	},
	{
		name: "memory",
		description: "Inspect and operate memory maintenance",
		hint: "<subcommand>",
		subcommands: [
			{ name: "view", description: "Show current memory injection payload" },
			{ name: "stats", description: "Show memory backend statistics" },
			{ name: "diagnose", description: "Run memory backend diagnostics" },
			{ name: "queue", description: "Show pending memory deltas awaiting consolidation" },
			{ name: "sync", description: "Run memory consolidation now" },
			{ name: "clear", description: "Clear persisted memory data and artifacts" },
			{ name: "reset", description: "Alias for clear" },
			{ name: "enqueue", description: "Enqueue memory consolidation maintenance" },
			{ name: "rebuild", description: "Alias for enqueue" },
			{ name: "mm list", description: "List mental models on the active bank" },
			{ name: "mm show", description: "Show one mental model (id required)" },
			{ name: "mm refresh", description: "Refresh auto-refresh models bank-wide, or one model by id" },
			{ name: "mm history", description: "Diff the change history of a mental model" },
			{ name: "mm seed", description: "Create any built-in mental models that are missing" },
			{ name: "mm delete", description: "Delete a mental model from the bank (id required)" },
			{ name: "mm reload", description: "Re-pull the cached <mental_models> block" },
		],
	},
	{ name: "rename", description: "Rename the current session (omit title to generate)", hint: "[title]" },
	{ name: "move", aliases: [{ name: "cd", addedIn: "19.4.7" }], description: "Move the current session to a different directory", hint: "[<path>]" },
	{ name: "wt", aliases: ["worktree"], description: "Move this session into a new worktree, changes included", hint: "[<branch>]" },
	{ name: "add-dir", description: "Add a workspace directory to this session (multi-root)", hint: "<path>" },
	{ name: "remove-dir", description: "Remove a workspace directory from this session", hint: "<path>" },
	{ name: "dirs", description: "List this session's workspace directories" },
	{ name: "exit", description: "Exit the application" },
	{ name: "restart", description: "Restart omp with the same launch flags, resuming this session and its running subagents" },
	{
		name: "marketplace",
		description: "Manage marketplace plugin sources and installed plugins",
		hint: "<subcommand>",
		subcommands: [
			{ name: "add", description: "Add a marketplace source", usage: "<source>" },
			{ name: "remove", description: "Remove a marketplace source", usage: "<name>" },
			{ name: "update", description: "Update marketplace catalog(s)", usage: "[name]" },
			{ name: "list", description: "List configured marketplaces" },
			{ name: "discover", description: "Browse available plugins", usage: "[marketplace]" },
			{ name: "install", description: "Install a plugin (interactive browser if no args)", usage: "[--force] [name@marketplace]" },
			{ name: "uninstall", description: "Uninstall a plugin (selector if no args)", usage: "[name@marketplace]" },
			{ name: "installed", description: "List installed marketplace plugins" },
			{ name: "upgrade", description: "Upgrade outdated plugins", usage: "[name@marketplace]" },
			{ name: "help", description: "Show usage guide" },
		],
	},
	{
		name: "plugins",
		aliases: ["plugin"],
		description: "View and manage installed plugins",
		hint: "[list|enable|disable]",
		subcommands: [
			{ name: "list", description: "List all installed plugins (npm + marketplace)" },
			{ name: "enable", description: "Enable an installed plugin", usage: "<plugin>" },
			{ name: "disable", description: "Disable an installed plugin", usage: "<plugin>" },
		],
	},
	{ name: "reload-plugins", description: "Reload plugin skills, commands, agents, and MCP (restart for extension hooks/tools)", removedIn: "19.7.1" },
	{
		name: "skills",
		description: "Search, install, and update registry skills; review learned skills",
		subcommands: [
			{ name: "search", description: "Search the skill registry", usage: "<query>" },
			{ name: "install", description: "Install registry skills", usage: "<@scope/name[@range]>… [--global]" },
			{ name: "installed", description: "List installed registry skills" },
			{ name: "update", description: "Update registry skills within their ranges", usage: "[@scope/name…] [--global]" },
			{ name: "learned", description: "Review learned (auto-learn) skills and their provenance" },
			{ name: "forget", description: "Delete a learned skill", usage: "<name>" },
		],
	},
	{ name: "force", aliases: ["force:"], description: "Force next turn to use a specific tool", hint: "<tool-name> [prompt]" },
	{
		name: "live",
		description: "Start Codex-backed realtime voice mode",
		descriptionSince: [{ version: "19.8.2", description: "Start realtime voice mode (Codex or Stencil Cloud)" }],
	},
	{ name: "record", description: "Start or stop recording this screen to a replayable file (omp play)" },
	{ name: "pause", description: "Freeze all agents (main, subagents, advisor) until resumed" },
	{ name: "forget-approvals", description: "Forget every file and folder approval Ask and remember has recorded" },
	{ name: "quit", aliases: ["q"], description: "Quit the application" },
];

function versionMatches(entry: { addedIn?: string; removedIn?: string }, version: string): boolean {
	return (!entry.addedIn || compareSemver(version, entry.addedIn) >= 0)
		&& (!entry.removedIn || compareSemver(version, entry.removedIn) < 0);
}

function resolveVersioned<T extends { version: string }>(history: readonly T[] | undefined, version: string | null): T | null {
	if (!history?.length) return null;
	if (version === null) {
		return history.reduce((latest, entry) => (compareSemver(entry.version, latest.version) > 0 ? entry : latest));
	}
	let matched: T | null = null;
	for (const entry of history) {
		if (compareSemver(version, entry.version) >= 0 && (!matched || compareSemver(entry.version, matched.version) > 0)) {
			matched = entry;
		}
	}
	return matched;
}

function resolveHint(spec: BuiltinSpec, version: string | null): string | null {
	const matched = resolveVersioned(spec.hintSince, version);
	return matched ? matched.hint : (spec.hint ?? null);
}

function resolveDescription(spec: BuiltinSpec, version: string | null): string {
	return resolveVersioned(spec.descriptionSince, version)?.description ?? spec.description;
}

function resolveAliases(spec: BuiltinSpec, version: string | null): string[] {
	const aliases: string[] = [];
	for (const alias of spec.aliases ?? []) {
		if (typeof alias === "string") {
			aliases.push(alias);
		} else if (version === null ? !alias.removedIn : versionMatches(alias, version)) {
			aliases.push(alias.name);
		}
	}
	return aliases;
}

function resolveSubcommandDescription(sub: BuiltinSubcommandSpec, version: string | null): string | null {
	return resolveVersioned(sub.descriptionSince, version)?.description ?? sub.description ?? null;
}

function resolveSubcommandUsage(sub: BuiltinSubcommandSpec, version: string | null): string | null {
	const matched = resolveVersioned(sub.usageSince, version);
	return matched ? matched.usage : (sub.usage ?? null);
}

function toSlashCommand(spec: BuiltinSpec, version: string | null): SlashCommandInfo {
	const subcommands = (spec.subcommands ?? [])
		.filter(sub => (version === null ? !sub.removedIn : versionMatches(sub, version)))
		.map(sub => ({
			name: sub.name,
			description: resolveSubcommandDescription(sub, version),
			usage: resolveSubcommandUsage(sub, version),
		}));
	return {
		name: spec.name,
		aliases: resolveAliases(spec, version),
		description: resolveDescription(spec, version),
		hint: resolveHint(spec, version),
		subcommands,
		source: "builtin",
	};
}

export const OMP_BUILTIN_COMMANDS: readonly SlashCommandInfo[] = BUILTINS.map(spec => toSlashCommand(spec, null));

/**
 * The catalog for the installed omp: commands, aliases, subcommands, hints and descriptions are
 * filtered to the installed version. An unknown version returns the full catalog with the current
 * aliases, hints, descriptions and active subcommands.
 */
export function builtinCommandsFor(version: string | null): SlashCommandInfo[] {
	if (version === null) return [...OMP_BUILTIN_COMMANDS];
	return BUILTINS
		.filter(spec => versionMatches(spec, version))
		.map(spec => toSlashCommand(spec, version));
}

/**
 * The project's command list: the static builtins first, in omp's order, then builtins omp lists that
 * this catalog lacks (a newer omp), then omp's skill, extension, custom, MCP prompt and file commands.
 * A builtin the catalog knows keeps the catalog's entry: RPC sends the description, hint and
 * subcommands written for ACP clients ("Show current model selection" and `[selector]` for `/model`),
 * while chats here run omp's terminal UI, so the catalog carries the terminal UI description and
 * versioned `[model]` hint on omp 19.4.2+. A dynamic command that shares a builtin's name or alias
 * is dropped, because omp's terminal UI runs the builtin first and the dynamic one can't be reached.
 */
export function mergeSlashCommands(builtins: readonly SlashCommandInfo[], rpc: readonly SlashCommandInfo[]): SlashCommandInfo[] {
	const known = new Set(builtins.map(command => command.name));
	const merged = [...builtins, ...rpc.filter(command => command.source === "builtin" && !known.has(command.name))];
	const reserved = new Set(merged.flatMap(command => [command.name, ...command.aliases]));
	for (const command of rpc) {
		if (command.source === "builtin" || reserved.has(command.name)) continue;
		reserved.add(command.name);
		merged.push(command);
	}
	return merged;
}
