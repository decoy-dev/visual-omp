import type { SlashCommandInfo } from "@shared/contracts/composer";
import { describe, expect, it } from "vitest";
import { builtinCommandsFor, mergeSlashCommands, OMP_BUILTIN_COMMANDS } from "./omp-builtin-commands";

const command = (name: string, source: SlashCommandInfo["source"], extra: Partial<SlashCommandInfo> = {}): SlashCommandInfo => ({
	name,
	aliases: [],
	description: null,
	hint: null,
	subcommands: [],
	source,
	...extra,
});

describe("OMP_BUILTIN_COMMANDS", () => {
	it("lists each builtin once", () => {
		const names = OMP_BUILTIN_COMMANDS.map(entry => entry.name);
		expect(new Set(names).size).toBe(names.length);
		expect(OMP_BUILTIN_COMMANDS.flatMap(entry => entry.aliases).sort()).toEqual(["cd", "force:", "models", "plugin", "providers", "q", "refresh", "rewind", "status", "subagents", "worktree"]);
	});

	it("does not suggest the retired Smithery subcommands", () => {
		// Smithery shut down its API on 2026-10-31 and omp 18.18.9 removed these commands.
		const mcp = OMP_BUILTIN_COMMANDS.find(entry => entry.name === "mcp")?.subcommands.map(sub => sub.name) ?? [];
		expect(mcp.filter(name => name.startsWith("smithery-"))).toEqual([]);
	});

	it("includes the new terminal commands and keeps commands older omp still accepts", () => {
		expect(OMP_BUILTIN_COMMANDS.find(entry => entry.name === "local")).toMatchObject({
			description: "Open a session local:// file in $EDITOR (picker when no name given)", hint: "[name]",
		});
		expect(OMP_BUILTIN_COMMANDS.find(entry => entry.name === "forget-approvals")).toBeDefined();
		expect(OMP_BUILTIN_COMMANDS.find(entry => entry.name === "context")?.description).toBe("Browse context usage and detailed content");
		expect(OMP_BUILTIN_COMMANDS.find(entry => entry.name === "hub")?.aliases).toContain("subagents");
		expect(OMP_BUILTIN_COMMANDS.find(entry => entry.name === "seance")).toBeDefined();
		expect(OMP_BUILTIN_COMMANDS.find(entry => entry.name === "unpin")).toBeDefined();
	});
	it("offers each command only to the omp versions that have it", () => {
		expect(OMP_BUILTIN_COMMANDS.find(entry => entry.name === "commit")).toMatchObject({ description: "Commit only the changes this agent and its subagents made", hint: "[instructions]" });
		const offered = (name: string, version: string | null) => builtinCommandsFor(version).some(entry => entry.name === name);
		// omp 18.17.0 added /unpin, 18.20.1 added /commit, 19.3.0 added /ultrafast, 19.4.0 added /schedule,
		// 19.4.2 added /sampling and /secrets; 18.20.3 removed /seance; 19.7.1 added /reload and /wrapped
		// and removed /refresh and /reload-plugins.
		expect([offered("unpin", "18.16.9"), offered("unpin", "18.17.0")]).toEqual([false, true]);
		expect([offered("commit", "18.15.0"), offered("commit", "18.20.0"), offered("commit", "18.20.1")]).toEqual([false, false, true]);
		expect([offered("ultrafast", "19.2.1"), offered("ultrafast", "19.3.0"), offered("ultrafast", "19.4.0")]).toEqual([false, true, true]);
		expect([offered("schedule", "19.2.1"), offered("schedule", "19.3.0"), offered("schedule", "19.4.0")]).toEqual([false, false, true]);
		expect([offered("sampling", "19.4.0"), offered("sampling", "19.4.1"), offered("sampling", "19.4.2"), offered("sampling", "19.4.4")]).toEqual([false, false, true, true]);
		expect([offered("secrets", "19.4.0"), offered("secrets", "19.4.1"), offered("secrets", "19.4.2"), offered("secrets", "19.4.4")]).toEqual([false, false, true, true]);
		expect([offered("perf", "19.4.8"), offered("perf", "19.4.9"), offered("perf", "19.4.10"), offered("perf", "19.4.11")]).toEqual([false, false, true, true]);
		expect([offered("precise", "19.5.1"), offered("precise", "19.6.0"), offered("precise", "19.6.1")]).toEqual([false, true, true]);
		expect([offered("refresh", "19.6.1"), offered("refresh", "19.7.0"), offered("refresh", "19.7.1")]).toEqual([false, true, false]);
		expect([offered("reload", "19.7.0"), offered("reload", "19.7.1")]).toEqual([false, true]);
		expect([offered("reload-plugins", "19.7.0"), offered("reload-plugins", "19.7.1")]).toEqual([true, false]);
		expect([offered("wrapped", "19.7.0"), offered("wrapped", "19.7.1"), offered("wrapped", "19.8.3"), offered("wrapped", "19.8.4"), offered("wrapped", "19.8.9")]).toEqual([false, true, true, false, false]);
		expect([offered("text-tools", "19.8.11"), offered("text-tools", "19.8.12"), offered("text-tools", "19.9.0"), offered("text-tools", "19.9.1")]).toEqual([false, true, true, true]);
		expect([offered("dose", "19.8.12"), offered("dose", "19.8.13"), offered("dose", "19.9.0"), offered("dose", "19.9.1")]).toEqual([false, true, true, true]);
		expect([offered("seance", "18.15.0"), offered("seance", "18.20.2"), offered("seance", "18.20.3"), offered("seance", "18.22.0")]).toEqual([true, true, false, false]);
		// A version omp did not report keeps the whole catalog.
		expect(OMP_BUILTIN_COMMANDS).toHaveLength(101);
		expect(builtinCommandsFor(null)).toEqual(OMP_BUILTIN_COMMANDS);
		expect(builtinCommandsFor("18.22.0")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 12);
		expect(builtinCommandsFor("19.3.0")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 11);
		expect(builtinCommandsFor("19.4.0")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 10);
		expect(builtinCommandsFor("19.4.1")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 10);
		expect(builtinCommandsFor("19.4.2")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 8);
		expect(builtinCommandsFor("19.4.3")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 8);
		expect(builtinCommandsFor("19.4.4")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 8);
		expect(builtinCommandsFor("19.4.8")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 8);
		expect(builtinCommandsFor("19.4.9")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 8);
		expect(builtinCommandsFor("19.4.10")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 7);
		expect(builtinCommandsFor("19.4.11")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 7);
		expect(builtinCommandsFor("19.5.0")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 7);
		expect(builtinCommandsFor("19.5.1")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 7);
		expect(builtinCommandsFor("19.6.0")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 6);
		expect(builtinCommandsFor("19.6.1")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 6);
		expect(builtinCommandsFor("19.7.0")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 5);
		expect(builtinCommandsFor("19.7.1")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 5);
		expect(builtinCommandsFor("19.8.2")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 5);
		expect(builtinCommandsFor("19.8.3")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 5);
		expect(builtinCommandsFor("19.8.4")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 6);
		expect(builtinCommandsFor("19.8.9")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 6);
		expect(builtinCommandsFor("19.8.10")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 6);
		expect(builtinCommandsFor("19.8.11")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 6);
		expect(builtinCommandsFor("19.8.12")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 5);
		expect(builtinCommandsFor("19.8.13")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 4);
		expect(builtinCommandsFor("19.8.15")).toHaveLength(OMP_BUILTIN_COMMANDS.length - 4);
		expect(builtinCommandsFor("19.9.0")).toHaveLength(97);
		expect(builtinCommandsFor("19.9.1")).toHaveLength(97);
	});
	it("reflects omp 19.4.2-19.4.4 sampling, secrets, switch, model, slow and session specs by version", () => {
		const names = OMP_BUILTIN_COMMANDS.map(entry => entry.name);
		expect(names.indexOf("sampling")).toBe(names.indexOf("modelpreset") + 1);
		expect(names.indexOf("dose")).toBe(names.indexOf("sampling") + 1);
		expect(names.indexOf("effort")).toBe(names.indexOf("dose") + 1);
		expect(names.indexOf("secrets")).toBe(names.indexOf("open") + 1);
		expect(names.indexOf("schedule")).toBe(names.indexOf("secrets") + 1);

		expect(OMP_BUILTIN_COMMANDS.find(entry => entry.name === "sampling")).toMatchObject({
			description: "Show or set sampling overrides for this session (provider support varies)",
			hint: "[parameter] [value|default]",
			subcommands: [
				{ name: "temperature", description: "a finite non-negative number", usage: "[value|default]" },
				{ name: "top_p", description: "a number from 0 to 1", usage: "[value|default]" },
				{ name: "top_k", description: "a non-negative integer", usage: "[value|default]" },
			],
		});
		expect(OMP_BUILTIN_COMMANDS.find(entry => entry.name === "secrets")).toMatchObject({
			description: "Manage saved and session secrets (list, add, rm)",
			hint: "[list|add|rm]",
			subcommands: [
				{ name: "list", description: "List saved and session-only secrets", usage: null },
				{ name: "add", description: "Save a secret using hidden input", usage: null },
				{ name: "rm", description: "Remove a saved secret, or a session-only one by its number", usage: "<name>|#<n>" },
			],
		});
		expect(OMP_BUILTIN_COMMANDS.find(entry => entry.name === "switch")).toMatchObject({
			description: "Switch model for this session (same as Alt+P); accepts fuzzy ids, provider/id, @role, :level, :speed",
			hint: "[model]",
		});

		const findIn = (version: string | null, name: string) => builtinCommandsFor(version).find(entry => entry.name === name)!;

		for (const version of ["18.22.0", "19.3.0", "19.4.0", "19.4.1"]) {
			expect(findIn(version, "model").hint).toBeNull();
			expect(findIn(version, "switch").description).toBe("Switch model for this session (same as Alt+P); accepts fuzzy ids, provider/id, @role, :level");
			expect(findIn(version, "slow").hint).toBe("[on|off|status]");
			expect(findIn(version, "slow").subcommands.map(sub => sub.name)).toEqual(["on", "off", "status"]);
		}
		for (const version of ["19.4.2", "19.4.3", "19.4.4", null]) {
			expect(findIn(version, "model").hint).toBe("[model]");
			expect(findIn(version, "switch").description).toBe("Switch model for this session (same as Alt+P); accepts fuzzy ids, provider/id, @role, :level, :speed");
			expect(findIn(version, "slow").hint).toBe("[on|off]");
			expect(findIn(version, "slow").subcommands.map(sub => sub.name)).toEqual(["on", "off"]);
		}

		for (const version of ["18.22.0", "19.3.0", "19.4.0", "19.4.1", "19.4.2"]) {
			expect(findIn(version, "session").hint).toBe("[info|delete|pin [account]]");
			expect(findIn(version, "session").subcommands.map(sub => sub.name)).toEqual(["info", "delete", "pin"]);
		}
		for (const version of ["19.4.3", "19.4.4", null]) {
			const session = findIn(version, "session");
			expect(session.hint).toBe("[info|delete|pin [account]|unpin]");
			expect(session.subcommands.map(sub => sub.name)).toEqual(["info", "delete", "pin", "unpin"]);
			expect(session.subcommands.find(sub => sub.name === "unpin")).toEqual({
				name: "unpin",
				description: "Unpin the current provider's account so it is selected automatically again",
				usage: null,
			});
		}
	});
	it("reflects omp 19.4.7+ /cd alias on /move and updated /loop description by version", () => {
		const findIn = (version: string | null, name: string) => builtinCommandsFor(version).find(entry => entry.name === name)!;
		const pre1947Loop = "Toggle loop mode. While enabled, the next prompt you send re-submits after every yield. Bound it with a count/duration, or gate it with `--until '<cmd>'` / `--while '<cmd>'`; the command's exit status decides whether the next iteration runs. Esc suspends the ongoing loop; /loop again to disable.";
		const since1947Loop = "Toggle loop mode. While enabled, the next prompt you send re-submits after every yield. Bound it with a count/duration, or gate it with `--until '<cmd>'` / `--while '<cmd>'`; the command's exit status decides whether the next iteration runs. Esc suspends the ongoing loop. While a loop runs, typed messages steer it once; /loop <prompt> replaces its prompt and a bare /loop disables it.";

		expect(findIn("19.4.6", "move").aliases).toEqual([]);
		expect(findIn("19.4.6", "loop").description).toBe(pre1947Loop);

		for (const version of ["19.4.7", "19.4.8", "19.4.11", null] as const) {
			expect(findIn(version, "move").aliases).toEqual(["cd"]);
			expect(findIn(version, "loop").description).toBe(since1947Loop);
		}
	});
	it("reflects omp 19.4.9-19.4.11 debug subcommands, secrets rm #<n>, branch wording, perf, compact modes and resume @agy by version", () => {
		const findIn = (version: string | null, name: string) => builtinCommandsFor(version).find(entry => entry.name === name)!;

		expect(findIn("19.4.8", "debug").subcommands).toEqual([]);
		expect(findIn("19.4.8", "secrets").subcommands.find(sub => sub.name === "rm")).toEqual({
			name: "rm",
			description: "Remove a saved secret",
			usage: null,
		});
		expect(findIn("19.4.8", "branch").description).toBe("Rewind to a previous message in a new session, keeping this one unchanged");
		expect(findIn("19.3.0", "compact").subcommands.map(sub => sub.name)).toEqual(["soft", "remote", "snapcompact"]);
		expect(findIn("19.4.0", "compact").subcommands.map(sub => sub.name)).toEqual(["soft", "remote", "snapcompact", "handoff"]);
		expect(findIn("19.4.8", "compact").hint).toBe("[soft|remote|snapcompact|handoff] [focus]");
		expect(findIn("19.4.8", "compact").subcommands.map(sub => sub.name)).toEqual(["soft", "remote", "snapcompact", "handoff"]);
		expect(findIn("19.4.9", "compact").subcommands.map(sub => sub.name)).toEqual(["soft", "remote", "snapcompact", "handoff"]);
		expect(findIn("19.4.9", "compact").subcommands.find(sub => sub.name === "remote")?.description).toBe(
			"Summarize via OpenAI-compatible server compaction, then fall back to a local summary",
		);
		expect(findIn("19.4.10", "resume").hint).toBe("[session id|@claude|@codex]");

		for (const version of ["19.4.9", "19.4.10", "19.4.11", null] as const) {
			expect(findIn(version, "debug").subcommands.map(sub => sub.name)).toContain("request");
			expect(findIn(version, "debug").subcommands.map(sub => sub.name)).toContain("raw-sse");
			expect(findIn(version, "debug").subcommands).toHaveLength(14);
			expect(findIn(version, "secrets").subcommands.find(sub => sub.name === "rm")).toEqual({
				name: "rm",
				description: "Remove a saved secret, or a session-only one by its number",
				usage: "<name>|#<n>",
			});
			expect(findIn(version, "branch").description).toBe("Rewind to a previous message, keeping the old path as a branch");
		}
		for (const version of ["19.4.10", "19.4.11", null] as const) {
			expect(findIn(version, "perf")).toMatchObject({
				description: "Show the CPU sampling report: top CPU eaters and worst stalls",
				hint: "[days]",
			});
			expect(findIn(version, "compact").hint).toBe("[remote|snapcompact|handoff|shake|smolscan|soft] [focus]");
			expect(findIn(version, "compact").subcommands.map(sub => sub.name)).toEqual([
				"soft", "remote", "snapcompact", "handoff", "shake", "smolscan",
			]);
			expect(findIn(version, "compact").subcommands.some(sub => sub.name === "spotlight")).toBe(false);
			expect(findIn(version, "compact").subcommands.find(sub => sub.name === "remote")?.description).toBe(
				"Summarize via OpenAI-compatible or Anthropic server compaction, then fall back to a local summary",
			);
		}
		for (const version of ["19.4.11", null] as const) {
			expect(findIn(version, "resume").hint).toBe("[session id|@claude|@codex|@agy]");
		}
	});
	it("reflects omp 19.0.0 and 19.5.0 /handoff wording and the 19.5.0 --local hint by version", () => {
		const findIn = (version: string | null, name: string) => builtinCommandsFor(version).find(entry => entry.name === name)!;
		for (const version of ["18.15.0", "18.22.2"] as const) {
			expect(findIn(version, "handoff")).toMatchObject({
				description: "Summarize the session into a handoff document and compact in place",
				hint: "[focus instructions]",
			});
		}
		for (const version of ["19.0.0", "19.4.0", "19.4.11"] as const) {
			expect(findIn(version, "handoff")).toMatchObject({
				description: "Compact in the background with a handoff summary (alias for /compact handoff)",
				hint: "[focus instructions]",
			});
		}
		for (const version of ["19.5.0", "19.5.1", null] as const) {
			expect(findIn(version, "handoff")).toMatchObject({
				description: "Compact with a handoff summary, or export a model-free continuation brief with --local",
				hint: "[--local | focus instructions]",
			});
		}
		// omp 19.5 added and removed no builtins, aliases or subcommands.
		const shape = (version: string) => builtinCommandsFor(version).map(entry => [entry.name, entry.aliases, entry.subcommands.map(sub => sub.name)]);
		expect(shape("19.5.1")).toEqual(shape("19.4.11"));
		expect(findIn("19.5.1", "effort").subcommands.map(sub => sub.name)).not.toContain("persistent");
		expect(findIn("19.6.0", "effort").subcommands.map(sub => sub.name)).toContain("persistent");
		expect(findIn("19.6.0", "modelpreset").hint).toBe("[save|switch|delete|list] [name]");
		expect(findIn("19.6.0", "modelpreset").subcommands.map(sub => sub.name)).not.toContain("clear");
		expect(findIn("19.6.1", "modelpreset").hint).toBe("[save|switch|clear|delete|list] [name]");
		expect(findIn("19.6.1", "modelpreset").subcommands.map(sub => sub.name)).toContain("clear");
		const names1970 = builtinCommandsFor("19.7.0").map(entry => entry.name);
		expect(names1970.indexOf("refresh")).toBe(names1970.indexOf("compact") + 1);
		expect(names1970.indexOf("shake")).toBe(names1970.indexOf("refresh") + 1);
		expect(findIn("19.7.0", "refresh")).toMatchObject({
			description: "Apply held context changes now (tools, MCP, skills, settings); breaks the prompt cache once",
			hint: null,
			aliases: [],
			subcommands: [],
		});
		const names1971 = builtinCommandsFor("19.7.1").map(entry => entry.name);
		expect(names1971.indexOf("reload")).toBe(names1971.indexOf("compact") + 1);
		expect(names1971.indexOf("shake")).toBe(names1971.indexOf("reload") + 1);
		expect(names1971.indexOf("wrapped")).toBe(names1971.indexOf("usage") + 1);
		expect(names1971.indexOf("stats")).toBe(names1971.indexOf("wrapped") + 1);
		expect(findIn("19.7.1", "reload")).toEqual({
			name: "reload",
			aliases: ["refresh"],
			description: "Reload everything that reaches the context (prompt files, rules, skills, agents, commands, MCP) and apply it now; breaks the prompt cache once",
			hint: "[tree] [keep]",
			subcommands: [
				{ name: "tree", description: "Also reload every live subagent below this session", usage: null },
				{ name: "keep", description: "Reload without breaking the prompt cache; changes apply at the next prompt refresh", usage: null },
			],
			source: "builtin",
		});
		expect(findIn("19.7.1", "wrapped")).toEqual({
			name: "wrapped",
			aliases: [],
			description: "Replay your year in omp, Wrapped-style",
			hint: "[year]",
			subcommands: [],
			source: "builtin",
		});
		expect(findIn("19.8.1", "live").description).toBe("Start Codex-backed realtime voice mode");
		expect(findIn("19.8.2", "live").description).toBe("Start realtime voice mode (Codex or Stencil Cloud)");
		expect(findIn("19.8.9", "live").description).toBe("Start realtime voice mode (Codex or Stencil Cloud)");
		expect(builtinCommandsFor(null).find(entry => entry.name === "live")?.description).toBe(
			"Start realtime voice mode (Codex or Stencil Cloud)",
		);
		expect(findIn("19.8.9", "usage").hint).toBe("[show|reset [provider/credential-id|provider/active]]");
		expect(findIn("19.8.9", "usage").subcommands.find(sub => sub.name === "reset")?.usage).toBe(
			"[provider/credential-id|provider/active]",
		);
		for (const version of ["19.8.10", "19.8.11", "19.9.0", "19.9.1", null] as const) {
			expect(findIn(version, "usage").hint).toBe("[show|reset [provider/credential-id|provider/active][:credit-id]]");
			expect(findIn(version, "usage").subcommands.find(sub => sub.name === "reset")?.usage).toBe(
				"[provider/credential-id|provider/active][:credit-id]",
			);
		}
		const names = OMP_BUILTIN_COMMANDS.map(entry => entry.name);
		expect(names.indexOf("text-tools")).toBe(names.indexOf("skillful") + 1);
		expect(names.indexOf("extended-context")).toBe(names.indexOf("text-tools") + 1);
		expect(findIn("19.8.12", "text-tools")).toEqual({
			name: "text-tools",
			aliases: [],
			description: "Dangerously allow the current model to call tools by writing them as text (saved per model)",
			hint: "[on|off|reset|status]",
			subcommands: [
				{ name: "on", description: "Dangerous: run calls this model writes as text, injected ones included", usage: null },
				{ name: "off", description: "Refuse them without notices", usage: null },
				{ name: "reset", description: "Forget what is saved for this model", usage: null },
				{ name: "status", description: "Show whether they run", usage: null },
			],
			source: "builtin",
		});
		expect(findIn("19.8.13", "dose")).toEqual({
			name: "dose",
			aliases: [],
			description: "Dose the model's neurons for this session, by preset or like L43N1087+0.2",
			hint: "[preset[*scale] | L<layer>N<neuron>±<dose> ... | off]",
			subcommands: [],
			source: "builtin",
		});
		expect(findIn("19.8.14", "extended-context").description).toBe("Toggle extended context windows");
		expect(findIn("19.8.14", "reload").description).toBe(
			"Reload everything that reaches the context (prompt files, rules, skills, agents, commands, MCP) and apply it now; breaks the prompt cache once",
		);
		expect(findIn("19.8.14", "reload").subcommands.find(sub => sub.name === "keep")?.description).toBe(
			"Reload without breaking the prompt cache; changes apply at the next prompt refresh",
		);
		for (const version of ["19.8.15", "19.9.0", "19.9.1", null] as const) {
			expect(findIn(version, "extended-context").description).toBe("Toggle extended context windows for this session");
			expect(findIn(version, "reload").description).toBe(
				"Reload extensions and everything that reaches the context (prompt files, rules, skills, agents, commands, MCP) and apply it now; may break the prompt cache once",
			);
			expect(findIn(version, "reload").subcommands.find(sub => sub.name === "keep")?.description).toBe(
				"Reload without breaking the prompt cache; tools update now where possible, the rest at the next prompt refresh",
			);
		}
	});
	it("reflects omp 19.3+ fast/ultrafast/computer/skills/reload-plugins and retains upstream jobs and compact syntax", () => {
		const fast = OMP_BUILTIN_COMMANDS.find(entry => entry.name === "fast")!;
		expect(fast.description).toBe("Toggle fast service (priority tier)");
		expect(fast.hint).toBe("[on|off]");
		expect(fast.subcommands.map(sub => sub.name)).toEqual(["on", "off"]);
		const ultrafast = OMP_BUILTIN_COMMANDS.find(entry => entry.name === "ultrafast")!;
		expect(ultrafast.hint).toBe("[on|off]");
		expect(ultrafast.subcommands.map(sub => sub.name)).toEqual(["on", "off"]);
		const skills = OMP_BUILTIN_COMMANDS.find(entry => entry.name === "skills")!;
		expect(skills.subcommands.map(sub => sub.name)).toEqual(["search", "install", "installed", "update", "learned", "forget"]);
		expect(OMP_BUILTIN_COMMANDS.find(entry => entry.name === "setup")?.subcommands.map(sub => sub.name)).toEqual(["providers"]);
		expect(OMP_BUILTIN_COMMANDS.find(entry => entry.name === "jobs")).toMatchObject({ description: "Show async background jobs status", hint: "[full|kill <id>|kill all]" });
		expect(OMP_BUILTIN_COMMANDS.find(entry => entry.name === "compact")).toMatchObject({ description: "Manually compact the session context", hint: "[remote|snapcompact|handoff|shake|smolscan|soft] [focus]" });
		expect(builtinCommandsFor("18.22.0").find(entry => entry.name === "compact")?.hint).toBe("[soft|remote|snapcompact] [focus]");
		expect(builtinCommandsFor("19.7.0").some(entry => entry.name === "reload-plugins")).toBe(true);
	});
});

describe("mergeSlashCommands", () => {
	const builtins = [
		command("settings", "builtin", { description: "Open settings menu" }),
		command("model", "builtin", { aliases: ["models"], description: "Open the model hub", subcommands: [] }),
	];

	it("keeps the static builtins omp's RPC leaves out, in catalog order", () => {
		const merged = mergeSlashCommands(builtins, [command("model", "builtin", { aliases: ["models"] })]);
		expect(merged.map(entry => entry.name)).toEqual(["settings", "model"]);
	});

	it("keeps the terminal UI entry for a builtin omp also lists with its ACP text and syntax", () => {
		const fromOmp = command("model", "builtin", {
			aliases: ["models"],
			description: "Show current model selection",
			hint: "[selector]",
			subcommands: [{ name: "x", description: null, usage: null }],
		});
		const model = mergeSlashCommands(builtins, [fromOmp]).find(entry => entry.name === "model");
		expect(model).toEqual(builtins[1]);
	});

	it("adds builtins a newer omp lists after the known ones, then dynamic commands in omp's order", () => {
		const merged = mergeSlashCommands(builtins, [command("skill:pdf", "skill"), command("newthing", "builtin"), command("review", "custom")]);
		expect(merged.map(entry => `${entry.source}:${entry.name}`)).toEqual(["builtin:settings", "builtin:model", "builtin:newthing", "skill:skill:pdf", "custom:review"]);
	});

	it("drops dynamic commands that a builtin name or alias would shadow", () => {
		const merged = mergeSlashCommands(builtins, [command("settings", "file"), command("models", "custom"), command("init", "file"), command("init", "custom")]);
		expect(merged.map(entry => `${entry.source}:${entry.name}`)).toEqual(["builtin:settings", "builtin:model", "file:init"]);
	});

	it("returns the static catalog when omp lists nothing", () => {
		expect(mergeSlashCommands(builtins, [])).toEqual(builtins);
	});
});
