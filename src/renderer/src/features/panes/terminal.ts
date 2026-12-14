/**
 * Plain project shells for the Terminal pane (not the omp TUI; that is the terminal sheet).
 *
 * Output is buffered here from the moment a shell starts, so an xterm view that mounts later (tab
 * switch, dock reopened) replays everything, and other features can start a command in a new tab
 * with {@link runInTerminal}.
 */
import { create } from "zustand";
import { dockKey, useApp } from "../../state/app";

export interface TerminalTab {
	termId: string;
	cwd: string;
	/** Command line for one-off runs; null for an interactive shell. */
	command: string | null;
	/** 1-based shell number for the label ("Shell 2"). */
	seq: number;
	/** Exit code once the process ended. */
	exitCode: number | null;
}

interface TerminalState {
	tabs: TerminalTab[];
	activeByProject: Record<string, string | null>;
	activate(termId: string): void;
	close(termId: string): void;
}

/** Replay cap per terminal (older output is dropped from the replay buffer). */
const BUFFER_LIMIT = 2 * 1024 * 1024;
const COMPACT_HEAD_THRESHOLD = 256;

interface RingBuffer {
	chunks: string[];
	head: number;
	size: number;
}

const buffers = new Map<string, RingBuffer>();
const dataListeners = new Map<string, Set<(data: string) => void>>();
const closeListeners = new Map<string, Set<() => void>>();
const seqByProject = new Map<string, number>();

export const useTerminals = create<TerminalState>((set, get) => ({
	tabs: [],
	activeByProject: {},
	activate(termId) {
		const tab = get().tabs.find(entry => entry.termId === termId);
		if (!tab) return;
		set(state => ({ activeByProject: { ...state.activeByProject, [tab.cwd]: termId } }));
	},
	close(termId) {
		const { tabs, activeByProject } = get();
		const index = tabs.findIndex(tab => tab.termId === termId);
		if (index < 0) return;
		const tab = tabs[index]!;
		if (tab.exitCode === null) void window.vomp.invoke("term:kill", termId).catch(() => {});
		buffers.delete(termId);
		dataListeners.delete(termId);
		const onClosed = closeListeners.get(termId);
		if (onClosed) {
			closeListeners.delete(termId);
			for (const listener of [...onClosed]) listener();
		}
		const sameProjectBefore = tabs.filter(entry => entry.cwd === tab.cwd);
		const projectIndex = sameProjectBefore.findIndex(entry => entry.termId === termId);
		const next = tabs.filter(entry => entry.termId !== termId);
		const remainingProject = next.filter(entry => entry.cwd === tab.cwd);
		const nextActive =
			activeByProject[tab.cwd] === termId
				? (remainingProject[projectIndex] ?? remainingProject[projectIndex - 1] ?? null)?.termId ?? null
				: activeByProject[tab.cwd] ?? null;
		const nextByProject = { ...activeByProject };
		if (nextActive) nextByProject[tab.cwd] = nextActive;
		else delete nextByProject[tab.cwd];
		set({ tabs: next, activeByProject: nextByProject });
	},
}));

function append(termId: string, data: string): void {
	const buffer = buffers.get(termId);
	if (!buffer) return;
	buffer.chunks.push(data);
	buffer.size += data.length;
	while (buffer.size > BUFFER_LIMIT && buffer.chunks.length - buffer.head > 1) {
		const dropped = buffer.chunks[buffer.head] ?? "";
		buffer.chunks[buffer.head] = "";
		buffer.head++;
		buffer.size -= dropped.length;
	}
	if (buffer.head >= COMPACT_HEAD_THRESHOLD && buffer.head * 2 >= buffer.chunks.length) {
		buffer.chunks = buffer.chunks.slice(buffer.head);
		buffer.head = 0;
	}
	for (const listener of dataListeners.get(termId) ?? []) listener(data);
}

let wired = false;
function wire(): void {
	if (wired) return;
	wired = true;
	window.vomp.on("term:data", ({ termId, data }) => append(termId, data));
	window.vomp.on("term:exit", ({ termId, code }) => {
		if (!buffers.has(termId)) return;
		useTerminals.setState(state => ({ tabs: state.tabs.map(tab => (tab.termId === termId ? { ...tab, exitCode: code } : tab)) }));
	});
}

async function start(cwd: string, command: string | null): Promise<string> {
	wire();
	const termId = await window.vomp.invoke("term:start", { cwd, ...(command ? { command } : {}) });
	// Main replies to `term:start` before the PTY emits anything and IPC keeps message order, so the
	// buffer exists before the first `term:data` for this id arrives.
	buffers.set(termId, { chunks: [], head: 0, size: 0 });
	const nextSeq = (seqByProject.get(cwd) ?? 0) + 1;
	seqByProject.set(cwd, nextSeq);
	const tab: TerminalTab = { termId, cwd, command, seq: nextSeq, exitCode: null };
	useTerminals.setState(state => ({
		tabs: [...state.tabs, tab],
		activeByProject: { ...state.activeByProject, [cwd]: termId },
	}));
	return termId;
}

/**
 * Open a new interactive shell tab in `cwd` and show the Terminal pane in the side panel of `scope` (a chat's
 * open-chat id or the overview's key, as `showPane` takes it). Without it, the panel on show when this is called:
 * the scope is fixed before the shell starts, so switching chats meanwhile does not move the request, and the panel
 * opens there without taking focus from where the user went (`keepFocus`).
 */
export async function newShell(cwd: string, scope?: string | null): Promise<string> {
	const target = scope ?? dockKey(useApp.getState());
	const termId = await start(cwd, null);
	useApp.getState().showPane("terminal", target, { keepFocus: true });
	return termId;
}

/**
 * Run `command` in a new Terminal tab (login shell, so the user's PATH applies), show the pane in the side panel of
 * `scope` (as for `newShell`), and resolve the terminal id. The tab stays open after the command exits so its output
 * can be read.
 */
export async function runInTerminal(cwd: string, command: string, scope?: string | null): Promise<string> {
	const target = scope ?? dockKey(useApp.getState());
	const termId = await start(cwd, command);
	useApp.getState().showPane("terminal", target, { keepFocus: true });
	return termId;
}

/** Everything the terminal printed so far (capped), for replay into a new xterm view. */
export function terminalBuffer(termId: string): string {
	const buffer = buffers.get(termId);
	if (!buffer || buffer.head >= buffer.chunks.length) return "";
	return (buffer.head === 0 ? buffer.chunks : buffer.chunks.slice(buffer.head)).join("");
}

/** Live output after the replay point. */
export function onTerminalData(termId: string, listener: (data: string) => void): () => void {
	let set = dataListeners.get(termId);
	if (!set) {
		set = new Set();
		dataListeners.set(termId, set);
	}
	set.add(listener);
	return () => set.delete(listener);
}

/** Fires once when `useTerminals.close(termId)` permanently closes the terminal. */
export function onTerminalClosed(termId: string, listener: () => void): () => void {
	let set = closeListeners.get(termId);
	if (!set) {
		set = new Set();
		closeListeners.set(termId, set);
	}
	set.add(listener);
	return () => {
		const listeners = closeListeners.get(termId);
		if (!listeners) return;
		listeners.delete(listener);
		if (listeners.size === 0) closeListeners.delete(termId);
	};
}

const APP_MOD_ALT_CODES = new Set(["Backslash", "Digit1", "Digit2", "Digit3", "Digit4", "KeyB"]);

/**
 * Let xterm process printable keys (including Windows/Linux AltGr characters) while reserving Cmd
 * shortcuts on macOS and non-AltGr Ctrl+Alt app chords for the shell window.
 */
export function shouldPassTerminalKeyToXterm(
	event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"> & { getModifierState?: (key: string) => boolean },
	platform: string = window.vomp.platform,
): boolean {
	if (event.metaKey && !["c", "v", "a"].includes(event.key.toLowerCase())) return false;
	if (platform !== "darwin" && event.ctrlKey && event.altKey && !event.metaKey && !event.shiftKey) {
		const altGraph = typeof event.getModifierState === "function" && event.getModifierState("AltGraph");
		if (!altGraph && APP_MOD_ALT_CODES.has(event.code)) return false;
	}
	return true;
}
