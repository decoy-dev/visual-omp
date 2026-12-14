import type { TspAvailability, TspComposerFacts, TspEditorRestore } from "../tsp-host";
import type { ScheduledPrompt } from "./native";

/** Editor recovery must request SDK shutdown without submitting the contaminated draft. */
export type HostStopMode = "normal" | "editor-recovery";

export type HostPhase = "starting" | "connecting" | "live" | "restarting" | "exited";

export interface ProgramStatus {
	state: "idle" | "working" | "blocked" | "done" | "error";
	kind?: "permission" | "question";
	msg?: string;
}

export interface HostNotice {
	id: string;
	kind: "startup" | "recap";
	text: string;
	timestamp: number;
}

/** A correlated prompt that omp rejected before starting a turn. Main retains it until acknowledged. */
export interface PromptSubmissionFailure {
	id: string;
	generation: number;
	diagnostic: string;
	/** False keeps application input blocked until omp is restarted through editor recovery. */
	cleared: boolean;
}

export interface HostState {
	hostId: string;
	cwd: string;
	phase: HostPhase;
	/** Active host transport (always `"tsp"` for app-hosted chats; absent for terminal-follow views). */
	transport?: "tsp";
	/** Semantic startup failed; the existing chat restart action remains available. */
	tspFailed?: boolean;
	tspAvailability?: TspAvailability;
	tspComposer?: TspComposerFacts;
	tspEpoch?: number;
	tspEditorRestore?: TspEditorRestore | null;
	promptFailures?: readonly PromptSubmissionFailure[];
	/** Active `/schedule` prompts reported by omp's native extension for the current generation (bounded preview). */
	scheduledPrompts?: readonly ScheduledPrompt[];
	/** Full count of active `/schedule` prompts in omp before snapshot bounding. */
	scheduledPromptsTotal?: number;
	/** Active multi-root workspace folders reported by omp for this session. */
	workspaceDirs?: readonly string[];
	/** Collab control link for the renderer guest client; null until resolved. */
	link: string | null;
	/** Increments every time omp opens a new collab room (restart, new, resume, branch). */
	generation: number;
	/**
	 * The omp version this host runs, as omp's own native extension reports it for the current generation.
	 * Absent until the extension first reports and for terminal-follow views; a restarted omp keeps the
	 * earlier value until it reports again.
	 */
	ompVersion?: string;
	/** Epoch ms when the omp instance behind the current collab link registered; jobs started earlier ran in an omp process that has ended. */
	processStartedAt?: number | null;
	sessionId: string | null;
	sessionFile: string | null;
	pid: number | null;
	exitCode: number | null;
	/** Bounded startup diagnostic, before omp connected or accepted input; never a live terminal dump. */
	exitReason?: string | null;
	/** A startup diagnostic reported that the requested resume file does not exist. */
	resumeFileMissing?: boolean;
	/** A nonzero exit without this launch's durable session_exit marker. */
	restoreAvailable?: boolean;
	/** omp's OSC 7501 root record; null when disabled or cleared. */
	programStatus?: ProgramStatus | null;
	/** Startup warnings and journaled idle recaps, outside model context. */
	notices?: readonly HostNotice[];
	error: string | null;
	/** Current PTY size. */
	cols: number;
	rows: number;
	/** The compaction point saved for this chat's session, in tokens; null or absent leaves it to omp's settings. */
	compactAt?: number | null;
}

export interface HostStartOptions {
	cwd: string;
	/** Resume this session file instead of starting fresh. */
	resumeFile?: string;
	/** Continue interrupted work using omp --restore rather than an ordinary resume. */
	restore?: boolean;
	/** Extra omp launch flags (e.g. ["--plan-yolo"]). */
	extraArgs?: string[];
	cols?: number;
	rows?: number;
}
