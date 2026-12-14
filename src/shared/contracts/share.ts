/**
 * Sharing saved sessions through omp and importing foreign or packed sessions.
 */

export interface ShareLinkOptions {
	/** Upload to a secret GitHub gist (needs `gh` auth / GITHUB_TOKEN) instead of the share server. */
	gist?: boolean;
}

export interface ShareLinkResult {
	/** Encrypted share link; the decryption key lives in the URL fragment. */
	url: string;
	/** Gist page when `gist` was used. */
	gistUrl: string | null;
	/** omp trimmed large content to fit the share size limit. */
	truncated: boolean;
}

/** A file or directory confirmed by omp, with its unmodified diagnostic output. */
export interface ShareFileResult {
	path: string;
	/** Warnings and completion details printed by omp. Empty when omp prints only the path. */
	report: string;
}

export interface AnonymizedCopyResult extends ShareFileResult {
	transcriptCount: number;
}

export type ImportSourceId = "claude" | "codex" | "agy";

/**
 * A foreign agent whose sessions omp can import.
 *
 * omp has no non-interactive import: `--from-claude`, `--from-codex`, and `--from-agy` are launch flags
 * that open omp's own session picker in the TUI, then persist the chosen transcript as a new omp session
 * and continue it (switching to the imported session's project directory on its own). To import,
 * start a SessionHost with `extraArgs: launchArgs` (any `cwd`; it is only the fallback when the
 * original project folder no longer exists) and show the terminal sheet for the picker. The new
 * session file then appears in `HostState.sessionFile` and in `sessions:projects`. The flags
 * cannot be combined with `resumeFile`.
 */
export interface ImportSource {
	id: ImportSourceId;
	/** Product name for display ("Claude Code", "Codex", "Antigravity (@agy)"). */
	label: string;
	/** Data directory omp reads (`$CLAUDE_CONFIG_DIR` or `~/.claude`, `~/.codex`, `~/.gemini/antigravity-cli`). */
	dataDir: string;
	/** At least one transcript file was found. */
	available: boolean;
	/** Transcript files found (omp's picker may merge or skip a few, e.g. Codex threads without a cwd). */
	sessionCount: number;
	/** Epoch ms of the newest transcript; null when none. */
	lastModified: number | null;
	/** omp launch flags for `HostStartOptions.extraArgs`. */
	launchArgs: string[];
}

/** A live slash command, or a completed CLI export when whitespace prevents slash parsing. */
export interface DefaultExportResult {
	path: string;
	command: string | null;
	fallback?: "downloads" | "cli";
}

declare module "../ipc" {
	interface IpcInvokeMap {
		/**
		 * Upload a saved session (`.jsonl` path) as an encrypted link, honouring the user's
		 * `share.serverUrl`, `share.store` and `share.redactSecrets` settings. Rejects with omp's error.
		 */
		"share:link": { args: [sessionFile: string, options?: ShareLinkOptions]; result: ShareLinkResult };
		/**
		 * Export a saved session (including its subagent sessions) to a self-contained HTML file.
		 * Without `outputPath` a Save dialog asks where; resolves null when the user cancels.
		 * Resolves the written file path.
		 */
		"share:exportHtml": { args: [sessionFile: string, outputPath?: string]; result: string | null };
		/** Export to omp's default filename in the chat folder, preferring its live slash command. */
		"share:defaultExport": { args: [sessionFile: string, cwd: string, useUserThemes: boolean]; result: DefaultExportResult };
		/** Pack a session, artifacts and image blobs into a tar chosen in a native Save dialog. Null on cancel. */
		"share:pack": { args: [sessionFile: string]; result: ShareFileResult | null };
		/** Choose a tar and its project folder, then let omp unpack it. The returned path is a saved session. Null on cancel. */
		"share:unpack": { args: []; result: ShareFileResult | null };
		/** Choose a new or empty directory and export omp's anonymized transcripts. Null on cancel. */
		"share:anonymize": { args: [sessionFile: string]; result: AnonymizedCopyResult | null };
		/** Claude Code / Codex / Antigravity session stores and the launch flags that import from them. */
		"share:importSources": { args: []; result: ImportSource[] };
	}
}
