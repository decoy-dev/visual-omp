import type { AssistantMessage, SessionEntry, ToolResultMessage } from "@oh-my-pi/pi-wire";
import type { PreviewChange, PreviewSequencePattern } from "@shared/contracts/preview";
import { outputPathInFolder, outputPathKey } from "@shared/outputPaths";
import { resolveToolCall } from "../../chat/friendly";
import type { ActiveTool } from "../../collab/lib/client";
import { commandLeadsWithTool, toolCommandRecords } from "../../tool-render/toolCommands";
import { isRecord, resultTextOf, str } from "../../tool-render/util";
import { type BackgroundJob, commandPaths, IMAGE_EXT, isIntactBase64, type JobState, resolveOutputPath } from "../panes/derive";
import type { LiveFormat, LiveImage, LiveRequest, LiveSubject, LiveSubjectState } from "./types";
import { type LiveProgress, parseProgress } from "./progress";
import { parseRenderCommand, type RenderCommand } from "./render-command";

export interface SubjectInput {
	stream: AssistantMessage | null;
	streamDone: boolean;
	activeTools: ReadonlyMap<string, ActiveTool>;
	backgroundTools: ReadonlyMap<string, ActiveTool>;
	entries: readonly SessionEntry[];
	changes: readonly PreviewChange[];
	working: boolean;
	folder: string | null;
	platform?: string;
	now: number;
	/** Shell jobs from `backgroundJobs`. A background call stops running once omp reports that the job it started ended. */
	jobs?: readonly BackgroundJob[];
}

interface Call {
	id: string;
	name: string;
	args: Record<string, unknown>;
	intent: string | null;
	start: number;
	end: number | null;
	streaming: boolean;
	aborted: boolean;
	active: boolean;
	result?: ToolResultMessage;
	partial?: unknown;
	/** How the background job a call started ended, once omp reported it. */
	job?: Exclude<JobState, "running">;
}

const ELIDED = /…\[\d+ chars elided for collab session\]/;

function sourceFormat(path: string): LiveFormat | null {
	if (/\.svg$/i.test(path)) return "svg";
	if (/\.(?:mmd|mermaid)$/i.test(path)) return "mermaid";
	if (/\.html?$/i.test(path)) return "html";
	if (/\.(?:md|markdown)$/i.test(path)) return "markdown";
	if (/\.(?:csv|tsv)$/i.test(path)) return "csv";
	return null;
}

function fileFormat(path: string): LiveFormat | null {
	if (/\.svg$/i.test(path)) return "svg";
	if (IMAGE_EXT.test(path)) return "image";
	if (/\.pdf$/i.test(path)) return "pdf";
	if (/\.html?$/i.test(path)) return "html";
	if (/\.(?:mp4|m4v|webm|mov)$/i.test(path)) return "video";
	if (/\.docx$/i.test(path)) return "docx";
	if (/\.xlsx$/i.test(path)) return "xlsx";
	if (/\.pptx$/i.test(path)) return "pptx";
	return null;
}

/** Device calls have the same identity and argument shape as their transcript card. */
export function isVisualCall(toolName: string, args: unknown): boolean {
	const call = resolveToolCall({ name: toolName, args, running: true });
	const command = call.name === "bash" ? str(call.args.command) ?? "" : "";
	return call.name === "generate_image"
		|| call.name === "eval"
		|| (call.name === "bash" && (parseRenderCommand(command, "") !== null || commandLeadsWithTool(command, "generate_image")))
		|| (call.name === "write" && sourceFormat(str(call.args.path ?? call.args.file_path) ?? "") !== null);
}

function turnStart(input: SubjectInput): { index: number; time: number } {
	for (let index = input.entries.length - 1; index >= 0; index--) {
		const entry = input.entries[index];
		if (!entry) continue;
		if ((entry.type === "message" && entry.message.role === "user") || (entry.type === "custom_message" && (entry.customType === "collab-prompt" || entry.customType === "btw-inject"))) {
			return { index: index + 1, time: entry.type === "message" ? entry.message.timestamp : Date.parse(entry.timestamp) };
		}
	}
	return { index: 0, time: 0 };
}

/**
 * Tracker hands one input object to every export in a pass, so the pass builds its calls once and works out each call's
 * render and paths once. Inputs are snapshots: a caller that changes one must pass a new object.
 */
const passCalls = new WeakMap<SubjectInput, Call[]>();
const passRenders = new WeakMap<Call, Render | null>();
const passPaths = new WeakMap<Call, string[]>();

function callsOf(input: SubjectInput): Call[] {
	let calls = passCalls.get(input);
	if (!calls) passCalls.set(input, calls = buildCalls(input));
	return calls;
}

/** How a settled background job shows on the subject of the call that started it. */
const SETTLED_STATE: Record<Exclude<JobState, "running">, LiveSubjectState> = { completed: "saved", failed: "failed", cancelled: "stopped" };

function buildCalls(input: SubjectInput): Call[] {
	const turn = turnStart(input);
	const calls = new Map<string, Call>();
	const starts = new Map<string, number>();
	const add = (message: AssistantMessage, streaming: boolean) => {
		for (const block of message.content) {
			if (block.type !== "toolCall") continue;
			const old = calls.get(block.id);
			const view = resolveToolCall({ name: block.name, args: block.arguments, intent: block.intent, running: true });
			calls.set(block.id, { ...old, id: block.id, name: view.name, args: view.args, intent: view.intent ?? null, start: old?.start ?? message.timestamp, end: old?.end ?? null, streaming, aborted: message.stopReason === "aborted" || message.stopReason === "error", active: old?.active ?? false });
		}
	};
	for (const entry of input.entries.slice(turn.index)) {
		if (entry.type === "custom") {
			if (entry.customType === "tool_execution_start" && isRecord(entry.data) && typeof entry.data.toolCallId === "string") {
				const rawStart = typeof entry.data.startedAt === "string" && entry.data.startedAt.trim().length > 0 ? entry.data.startedAt : null;
				const parsedStart = rawStart !== null ? Date.parse(rawStart) : Number.NaN;
				const started = Number.isFinite(parsedStart) ? parsedStart : Date.parse(entry.timestamp);
				if (Number.isFinite(started)) starts.set(entry.data.toolCallId, started);
			}
		} else if (entry.type === "message" && entry.message.role === "assistant") add(entry.message, false);
	}
	if (input.stream && input.stream.timestamp >= turn.time) add(input.stream, !input.streamDone);
	for (const live of [...input.backgroundTools.values(), ...input.activeTools.values()]) {
		const old = calls.get(live.toolCallId);
		if (!old && live.startedAt < turn.time) continue;
		const view = resolveToolCall({ name: live.toolName, args: live.args, intent: live.intent, running: true });
		calls.set(live.toolCallId, { ...old, id: live.toolCallId, name: view.name, args: view.args, intent: view.intent ?? old?.intent ?? null, start: live.startedAt, end: null, streaming: false, aborted: false, active: true, partial: live.partialResult });
	}
	for (const entry of input.entries.slice(turn.index)) {
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		const call = calls.get(entry.message.toolCallId);
		if (!call) continue;
		call.result = entry.message;
		call.end = entry.message.timestamp;
		call.start = starts.get(call.id) ?? call.start;
		// Background updates can continue after the initial tool result.
		if (!input.backgroundTools.has(call.id)) call.active = false;
	}
	// A background shell call keeps running until omp reports that its job ended. Jobs match by the call that started
	// them, because omp reuses job ids across processes; a call without a known job keeps running.
	for (const job of input.jobs ?? []) {
		const call = job.toolCallId ? calls.get(job.toolCallId) : undefined;
		if (call && (call.name === "bash" || call.name === "eval") && job.state !== "running" && input.backgroundTools.has(call.id)) {
			call.active = false;
			call.job = job.state;
		}
	}
	return [...calls.values()];
}

function outputOf(call: Call): string {
	const partial = isRecord(call.partial) && Array.isArray(call.partial.content) ? call.partial.content.filter(isRecord).map(block => block.type === "text" ? str(block.text) ?? "" : "").join("\n") : "";
	return `${partial}\n${resultTextOf(call.result)}`;
}

/** A recognized render with its output and frame folders resolved against the call's working folder. */
interface Render extends RenderCommand {
	progress: LiveProgress | null;
}

function renderOf(call: Call, input: SubjectInput): Render | null {
	let render = passRenders.get(call);
	if (render === undefined) passRenders.set(call, render = parseRender(call, input));
	return render;
}

function parseRender(call: Call, input: SubjectInput): Render | null {
	if (call.name !== "bash" && call.name !== "eval") return null;
	const command = str(call.args.command ?? call.args.code) ?? "";
	const output = outputOf(call);
	const parsed = parseRenderCommand(command, output);
	if (!parsed) return null;
	const context = { cwd: input.folder, home: null, platform: input.platform };
	const cwd = str(call.args.cwd);
	const base = { ...context, cwd: (cwd && resolveOutputPath(cwd, context)) || context.cwd };
	const inputFolder = parsed.inputSequence ? resolveOutputPath(parsed.inputSequence.folder, base) : null;
	return {
		...parsed,
		path: parsed.path ? resolveOutputPath(parsed.path, base) : null,
		inputSequence: parsed.inputSequence && inputFolder ? { ...parsed.inputSequence, folder: inputFolder } : undefined,
		sequences: parsed.sequences.flatMap(pattern => {
			const folder = resolveOutputPath(pattern.folder, base);
			return folder ? [{ ...pattern, folder }] : [];
		}),
		progress: parseProgress(command, output),
	};
}

/** Only recognized render commands declare frame sequences. Numbered files alone never form a sequence. */
export function sequencePatterns(input: SubjectInput): PreviewSequencePattern[] {
	const patterns = callsOf(input).filter(call => call.active).flatMap(call => {
		const render = renderOf(call, input);
		return render ? [...render.sequences, ...(render.inputSequence ? [render.inputSequence] : [])] : [];
	});
	return [...new Map(patterns.map(pattern => [JSON.stringify(pattern), pattern])).values()];
}

/** Only active recognized movie renders can keep unchanged existing outputs polling. */
export function activeVideoPaths(input: SubjectInput): string[] {
	return uniquePaths(callsOf(input).filter(call => call.active).flatMap(call => {
		const path = renderOf(call, input)?.path;
		return path && /\.(?:mp4|m4v|webm|mov)$/i.test(path) ? [path] : [];
	}), input);
}

function pathsOf(call: Call, input: SubjectInput): string[] {
	let paths = passPaths.get(call);
	if (!paths) passPaths.set(call, paths = parsePaths(call, input));
	return paths;
}

function parsePaths(call: Call, input: SubjectInput): string[] {
	const context = { cwd: input.folder, home: null, platform: input.platform };
	const paths = commandPaths(call.args, outputOf(call), context);
	const render = renderOf(call, input);
	if (render?.path) paths.push(render.path);
	if (render) paths.push(...render.sequences.map(pattern => pattern.folder));
	if (render?.inputSequence) paths.push(render.inputSequence.folder);
	const detailSources = [call.result?.details, isRecord(call.partial) ? call.partial.details : null];
	for (const details of detailSources) {
		if (!isRecord(details)) continue;
		const mediaPath = str(details.mediaPath);
		if (mediaPath) {
			const resolved = resolveOutputPath(mediaPath, context);
			if (resolved) paths.push(resolved);
		}
		if (Array.isArray(details.mediaPaths)) {
			for (const raw of details.mediaPaths) {
				const entry = str(raw);
				const resolved = entry ? resolveOutputPath(entry, context) : null;
				if (resolved) paths.push(resolved);
			}
		}
	}
	const direct = str(call.args.path ?? call.args.file_path);
	const path = direct ? resolveOutputPath(direct, context) : null;
	return uniquePaths(path ? [path, ...paths] : paths, input);
}

function uniquePaths(paths: readonly string[], input: SubjectInput): string[] {
	return [...new Map(paths.map(path => [outputPathKey(path, input.platform), path])).values()];
}

/** Paths the turn named, including completed calls, for narrow grants in broad folders. */
export function relatedPaths(input: SubjectInput): string[] {
	return uniquePaths(callsOf(input).flatMap(call => pathsOf(call, input)), input);
}

/** Only running calls extend the watcher's named scope. */
export function namedPaths(input: SubjectInput): string[] {
	return uniquePaths(callsOf(input).filter(call => call.active).flatMap(call => pathsOf(call, input)), input);
}

function stateOf(call: Call, working: boolean): LiveSubjectState {
	const details = call.result?.details;
	if (isRecord(details) && details.source === "interrupt_skipped" && (details.__synthetic === true || details.__interrupted === true)) return "skipped";
	if (call.active) return "running";
	if (call.job) return SETTLED_STATE[call.job];
	if (call.result) return call.result.isError ? "failed" : "saved";
	if (call.aborted || !working) return "stopped";
	return call.streaming ? "writing" : "running";
}

function imagesOf(result: unknown): LiveImage[] {
	if (!isRecord(result)) return [];
	const details = isRecord(result.details) ? result.details : null;
	const blocks: unknown[] = Array.isArray(result.content) ? [...result.content] : [];
	if (Array.isArray(details?.images)) blocks.push(...details.images);
	else if (Array.isArray(details?.cells)) for (const cell of details.cells) {
		if (isRecord(cell) && Array.isArray(cell.displayOutputs)) blocks.push(...cell.displayOutputs);
	}
	const images: LiveImage[] = [];
	for (const block of blocks) {
		if (isRecord(block) && block.type === "image" && typeof block.mimeType === "string" && typeof block.data === "string" && isIntactBase64(block.data) && !images.some(image => image.data === block.data && image.mimeType === block.mimeType)) images.push({ mimeType: block.mimeType, data: block.data });
	}
	return images;
}

function requestOf(args: Record<string, unknown>): LiveRequest {
	const subject = [args.subject, args.action, args.scene].filter(value => typeof value === "string" && value).join(", ");
	const parts = [subject, args.composition, args.lighting, args.style].filter(value => typeof value === "string" && value) as string[];
	let prompt = str(args.prompt) ?? (parts.length ? `${parts.map(part => part.replace(/[.!,;:]+$/, "")).join(". ")}.` : null);
	if (typeof args.text === "string") prompt = `${prompt ?? ""}\n\nText: ${args.text}`;
	if (Array.isArray(args.changes)) prompt = `${prompt ?? ""}\n\nChanges:\n${args.changes.filter(value => typeof value === "string").map(value => `- ${value}`).join("\n")}`;
	return { prompt, model: str(args.model ?? args.provider), size: str(args.image_size ?? args.size), aspectRatio: str(args.aspect_ratio), count: typeof (args.count ?? args.n) === "number" ? (args.count ?? args.n) as number : null };
}

function sameContent(a: LiveSubject, b: LiveSubject, platform?: string): boolean {
	return a.kind === b.kind && a.format === b.format && (a.path === b.path || (a.path !== null && b.path !== null && outputPathKey(a.path, platform) === outputPathKey(b.path, platform))) && a.text === b.text && a.elided === b.elided && a.size === b.size && (a.kind !== "file" || a.updatedAt === b.updatedAt) && JSON.stringify(a.request) === JSON.stringify(b.request) && JSON.stringify(a.images) === JSON.stringify(b.images) && (a.kind === "file" || JSON.stringify(a.progress) === JSON.stringify(b.progress)) && JSON.stringify(a.sequence) === JSON.stringify(b.sequence);
}

/** Current-turn subjects, newest first. State-only changes preserve the rendered revision. */
export function deriveSubjects(input: SubjectInput, previous: readonly LiveSubject[]): LiveSubject[] {
	const calls = callsOf(input);
	const old = new Map(previous.map(subject => [subject.id, subject]));
	const subjects = new Map<string, LiveSubject>();
	for (const call of calls) {
		const id = `call:${call.id}`;
		const prior = old.get(id);
		const render = renderOf(call, input);
		if (render) {
			const sequence = render.sequences[0];
			const state = stateOf(call, input.working);
			const savedFile = prior?.kind === "file" && !(render.tool === "manim" && render.path && render.path !== prior.path);
			subjects.set(id, {
				id, kind: savedFile ? "file" : "render", format: savedFile ? prior.format : sequence ? "sequence" : render.path ? fileFormat(render.path) ?? "video" : render.tool === "latex" ? "pdf" : "video",
				toolCallId: call.id, toolName: call.name, path: savedFile ? prior.path : render.path, text: null,
				revision: 1, state, elided: false, intent: call.intent, request: null, images: null,
				progress: render.progress ?? prior?.progress ?? null,
				videoFrame: prior?.videoFrame,
				sequence: savedFile ? prior.sequence : sequence ? { pattern: sequence, count: 0 } : null,
				size: savedFile ? prior.size : null, startedAt: prior?.startedAt ?? call.start,
				updatedAt: savedFile ? prior.updatedAt : input.now,
			});
			continue;
		}
		const pathArg = str(call.args.path ?? call.args.file_path);
		const path = pathArg ? resolveOutputPath(pathArg, { cwd: input.folder, home: null, platform: input.platform }) : null;
		const format = call.name === "write" ? sourceFormat(pathArg ?? "") : null;
		const bashImageCommand = call.name === "bash"
			? toolCommandRecords(call.result).find(record => record.mode === "execute" && record.tool === "generate_image")
				?? (isRecord(call.partial) ? toolCommandRecords(call.partial).find(record => record.mode === "execute" && record.tool === "generate_image") : undefined)
			: undefined;
		const isBashImageGen = call.name === "bash" && (bashImageCommand !== undefined || commandLeadsWithTool(str(call.args.command) ?? "", "generate_image"));
		const partialImages = imagesOf(call.partial);
		const images = partialImages.length ? partialImages : prior?.kind === "images" || call.name === "eval" || call.name === "generate_image" || call.name === "bash" ? imagesOf(call.result) : [];
		const retainedImages = !images.length && prior?.kind === "images" ? prior.images : null;
		if (!format && call.name !== "generate_image" && !isBashImageGen && !images.length && !retainedImages) continue;
		const text = format ? str(call.args.content) ?? "" : null;
		const kind = format ? "source" : images.length || retainedImages ? "images" : "request";
		subjects.set(id, { id, kind, format: format ?? (kind === "images" ? "result-images" : "generate-image"), toolCallId: call.id, toolName: isBashImageGen ? "generate_image" : call.name, path, text, revision: 1, state: stateOf(call, input.working), elided: text !== null && ELIDED.test(text), intent: call.intent, request: kind === "request" ? requestOf(bashImageCommand?.args ?? call.args) : null, images: kind === "images" ? (images.length ? images : retainedImages) : null, progress: null, sequence: null, size: text === null ? null : prior?.text === text ? prior.size : new TextEncoder().encode(text).length, startedAt: prior?.startedAt ?? call.start, updatedAt: input.now });
		const subject = subjects.get(id);
		if (subject?.elided && subject.state === "saved" && subject.path) {
			subjects.set(id, { ...subject, kind: "file", text: null, elided: false, size: null, updatedAt: call.end ?? input.now });
		}
	}
	const turn = turnStart(input);
	// Changes add only file and sequence subjects, and only call subjects can claim a change.
	const callSubjects = [...subjects.keys()];
	const claimant = (claims: (subject: LiveSubject) => unknown): LiveSubject | undefined => {
		for (const id of callSubjects) {
			const subject = subjects.get(id)!;
			if (claims(subject)) return subject;
		}
		return undefined;
	};
	// Newest first. The sort is stable, so calls that started together keep transcript order.
	const byStart = [...calls].sort((a, b) => b.start - a.start);
	// Each running call's watched paths, worked out once for all changes instead of once per change.
	let scopes: { call: Call; paths: { key: string; folder: string }[] }[] | undefined;
	for (const change of input.changes) {
		const path = outputPathInFolder(change.path, input.folder, input.platform);
		const key = outputPathKey(path, input.platform);
		const format = fileFormat(change.path);
		if (!format) continue;
		// A completed Manim clip belongs to its render subject. Older clips must not become separate output chips.
		if (/[\\/]partial_movie_files[\\/]/.test(path) && calls.some(call => {
			const current = renderOf(call, input);
			return current?.tool === "manim" && current.path !== path;
		})) continue;
		const sequence = change.sequence ? {
			pattern: { ...change.sequence.pattern, folder: outputPathInFolder(change.sequence.pattern.folder, input.folder, input.platform) },
			count: change.sequence.count,
		} : null;
		const sequenceKey = sequence ? JSON.stringify({ ...sequence.pattern, folder: outputPathKey(sequence.pattern.folder, input.platform) }) : null;
		if (sequenceKey) {
			const encoding = calls.find(call => {
				const pattern = renderOf(call, input)?.inputSequence;
				return pattern && JSON.stringify({ ...pattern, folder: outputPathKey(pattern.folder, input.platform) }) === sequenceKey;
			});
			const movie = encoding && subjects.get(`call:${encoding.id}`);
			if (movie) {
				subjects.set(movie.id, { ...movie, videoFrame: { path, mtimeMs: change.mtimeMs } });
				continue;
			}
		}
		if (change.mtimeMs < turn.time) continue;
		const render = claimant(subject => subject.kind === "render" || (subject.kind === "file" && subject.id.startsWith("call:"))
			? sequenceKey && subject.sequence
				? JSON.stringify({ ...subject.sequence.pattern, folder: outputPathKey(subject.sequence.pattern.folder, input.platform) }) === sequenceKey
				: subject.path !== null && outputPathKey(subject.path, input.platform) === key
			: false);
		if (render && (render.kind === "render" || render.sequence)) {
			// Sequence events describe the folder now, including an older remaining frame after deletion.
			if (!sequence && render.kind === "file" && render.updatedAt > change.mtimeMs) continue;
			subjects.set(render.id, { ...render, kind: "file", format: sequence ? "sequence" : format, path, sequence, size: change.size, updatedAt: change.mtimeMs });
			continue;
		}
		scopes ??= byStart.filter(call => call.active).map(call => ({ call, paths: pathsOf(call, input).map(named => {
			const namedKey = outputPathKey(named, input.platform);
			return { key: namedKey, folder: `${namedKey.replace(/[\\/]+$/, "")}/` };
		}) }));
		const owner = scopes.find(scope => scope.paths.some(named => key === named.key || key.startsWith(named.folder)))?.call
			?? byStart.find(call => change.mtimeMs >= call.start && change.mtimeMs <= (call.end ?? input.now));
		// The write that streamed this file already shows it, so its save is not a second output. The guest stamps a
		// call's start when collab delivers it, which can be after the file's mtime, so match the write by path.
		const source = claimant(subject => subject.path !== null && outputPathKey(subject.path, input.platform) === key && (subject.kind === "source" || (subject.kind === "file" && subject.id.startsWith("call:"))));
		if (source && (!owner || owner.id === source.toolCallId)) {
			if (source.kind === "source" && !source.elided) continue;
			subjects.set(source.id, { ...source, kind: "file", text: null, elided: false, size: change.size, updatedAt: source.kind === "file" ? Math.max(source.updatedAt, change.mtimeMs) : change.mtimeMs });
			continue;
		}
		const id = sequenceKey ? `sequence:${sequenceKey}` : `file:${key}`;
		const existing = subjects.get(id);
		if (!sequence && existing && existing.updatedAt > change.mtimeMs) continue;
		const prior = old.get(id);
		subjects.set(id, { id, kind: "file", format: sequence ? "sequence" : format, toolCallId: owner?.id ?? null, toolName: owner?.name ?? null, path, text: null, revision: 1, state: owner ? stateOf(owner, input.working) : input.working ? "running" : "saved", elided: false, intent: owner?.intent ?? null, request: null, images: null, progress: null, sequence, size: change.size, startedAt: prior?.startedAt ?? change.mtimeMs, updatedAt: change.mtimeMs });
	}
	// An aborted stream can disappear before its committed entry arrives.
	for (const prior of previous) if (!subjects.has(prior.id) && prior.startedAt >= turn.time && !calls.some(call => call.id === prior.toolCallId) && prior.kind !== "file") subjects.set(prior.id, { ...prior, state: "stopped" });
	return [...subjects.values()].map(subject => {
		const prior = old.get(subject.id);
		if (!prior) return subject;
		if (subject.videoFrame?.path !== prior.videoFrame?.path || subject.videoFrame?.mtimeMs !== prior.videoFrame?.mtimeMs) {
			return { ...subject, revision: prior.revision + 1 };
		}
		const same = sameContent(prior, subject, input.platform);
		return { ...subject, revision: prior.revision + (same ? 0 : 1), updatedAt: same ? prior.updatedAt : subject.updatedAt };
	}).sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id));
}
