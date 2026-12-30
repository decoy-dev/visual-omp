import type { SessionEntry } from "@oh-my-pi/pi-wire";
import type { PaneMadeFile, PaneMadeQuery } from "@shared/contracts/panes";
import { IMAGE_EXT } from "@shared/imageTypes";
import { outputPathInFolder, outputPathKey } from "@shared/outputPaths";
import { extractSavedImagePaths } from "../../../tool-render/toolCommands";
import { isRecord, str } from "../../../tool-render/util";
import { getTranscriptItems, resultText } from "./transcript";

/** Image paths the Files viewer and Outputs pane stream through scoped preview grants. */
export { IMAGE_EXT };
export const PDF_EXT = /\.pdf$/i;
/** Raster/PDF toolbar eligibility. Native thumbnails validate bytes; `app:openFile` confirms other regular files. */
export const OPENABLE_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|ico|pdf)$/i;

/** Image data in a tool result: base64 (the live stream may have cut it short) or a saved session's blob id. */
export type InlineImage = { kind: "data"; mimeType: string; data: string } | { kind: "blob"; hash: string };

/** How omp produced an output, for its "Edited 14:32" label. `created`: an `edit` in patch mode that added the file. */
export type OutputAction = "viewed" | "written" | "edited" | "created" | "generated" | "captured" | "made";

/** Actions that create or change the file; `viewed` and `captured` only look at it. */
const PRODUCES: Record<OutputAction, boolean> = { viewed: false, captured: false, written: true, edited: true, created: true, generated: true, made: true };
/**
 * What a chat knows about an output, from the evidence its history carries.
 * - `created`: new for certain. An `edit` in patch mode that reports the `create` operation, or a `generate_image`
 *   result: omp saves each image to a fresh `omp-image-<id>` file in the temp folder, or keeps it inline with no file.
 * - `written`: omp wrote it, or a command left it modified, and nothing earlier in the chat shows it existed. `write`
 *   reports only the path and the bytes, and main's command scan only the modification time, so it may be new or a
 *   replaced file.
 * - `changed`: omp edited it, or wrote it after the chat had read or shown it, so it existed first.
 * - `viewed`: omp only looked at it.
 * The first producing use decides, so a created file stays created when omp edits or views it later.
 */
export type OutputRelation = "created" | "written" | "changed" | "viewed";

/**
 * The relation a producing action gives a file the chat hasn't seen before. An edit without the `create` operation
 * works on text that is already in the file, so the file existed.
 */
const FIRST_PRODUCED: Record<OutputAction, OutputRelation> = {
	viewed: "viewed",
	captured: "viewed",
	created: "created",
	generated: "created",
	written: "written",
	made: "written",
	edited: "changed",
};

export interface ChatOutput {
	/** The path for files, PDFs and image files, else `<toolCallId>#<n>` (one item per image without a file). */
	key: string;
	kind: "image" | "pdf" | "file";
	/** Absolute path, when the tool named one. */
	path: string | null;
	/** Tool that made or showed it: `read`, `write`, `edit`, `ast_edit`, `generate_image`, `bash`, `eval`… */
	tool: string;
	action: OutputAction;
	/** omp made, wrote, generated or edited it in this chat, at this use or an earlier one (a later look keeps it made). */
	produced: boolean;
	relation: OutputRelation;
	/** Epoch ms of the tool result. */
	time: number;
	/** Image data carried in the result; null for files and for images known only by path. */
	inline: InlineImage | null;
}

export interface OutputContext {
	/** The chat's working directory, for relative paths. */
	cwd: string | null;
	/** The home folder, for `~/` paths. */
	home: string | null;
	/** Host platform, for macOS system-folder aliases. */
	platform?: string;
}

/** How saved sessions store image data: an id in omp's blob store (`<agentDir>/blobs/<hash>`). */
const BLOB_REF = /^blob:sha256:([0-9a-f]{64})$/;
export const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const WINDOWS_ABSOLUTE = /^(?:[a-z]:[\\/]|\\\\)/i;
/** `read` selectors after the path: `:50-100`, `:raw`, `:img`, `:conflicts`, video times like `:1h5m42s`. */
const READ_SELECTOR = /(?::(?:raw|img|conflicts|[\d,+\-hms]+))+$/;

/** Base64 that arrived whole: omp's live stream head-truncates long strings and appends an elision note. */
export function isIntactBase64(data: string): boolean {
	return data.length > 0 && data.length % 4 === 0 && !/[^A-Za-z0-9+/=]/.test(data);
}

/** Absolute form of a path a tool named; null for URLs, omp's internal addresses, or a base that is not known yet. */
export function resolveOutputPath(raw: string, context: OutputContext): string | null {
	const path = raw.trim();
	if (!path || URL_SCHEME.test(path)) return null;
	const resolved = path === "~" || path.startsWith("~/")
		? context.home ? context.home.replace(/[\\/]+$/, "") + path.slice(1) : null
		: path.startsWith("/") || WINDOWS_ABSOLUTE.test(path)
			? path
			: context.cwd ? `${context.cwd.replace(/[\\/]+$/, "")}/${path.replace(/^\.\//, "")}` : null;
	return resolved ? outputPathInFolder(resolved, context.cwd, context.platform) : null;
}

function inlineImage(value: unknown): InlineImage | null {
	if (!isRecord(value)) return null;
	const data = str(value.data);
	const mimeType = str(value.mimeType);
	if (!data || !mimeType) return null;
	const blob = BLOB_REF.exec(data);
	return blob?.[1] !== undefined ? { kind: "blob", hash: blob[1] } : { kind: "data", mimeType, data };
}

/** The file a `read` showed: omp's resolved source, else the argument without its selector. */
function readPath(details: Record<string, unknown> | null, args: Record<string, unknown>): string | null {
	const source = details && isRecord(details.meta) && isRecord(details.meta.source) ? details.meta.source : null;
	return (source?.type === "path" ? str(source.value) : null) ?? str(details?.resolvedPath) ?? str(args.path)?.replace(READ_SELECTOR, "") ?? null;
}

/**
 * Files an `edit` changed: each successful `perFileResults` entry, else the single `path`. `created` is set when patch
 * mode reports the `create` operation, the one place omp says a file is new.
 */
function editPaths(details: Record<string, unknown> | null, args: Record<string, unknown>): { path: string; created: boolean }[] {
	const perFile = Array.isArray(details?.perFileResults) ? details.perFileResults.filter(isRecord) : [];
	if (perFile.length > 0) {
		return perFile.flatMap(file => {
			const path = file.isError === true ? null : str(file.path);
			return path ? [{ path, created: file.op === "create" }] : [];
		});
	}
	const single = str(details?.path) ?? str(args.path) ?? str(args.file_path);
	return single ? [{ path: single, created: details?.op === "create" }] : [];
}

export function astEditPaths(details: Record<string, unknown> | null): string[] {
	const files = Array.isArray(details?.fileReplacements) ? details.fileReplacements : [];
	return files.flatMap(file => (isRecord(file) ? (str(file.path) ?? []) : []));
}

function kindOf(path: string): ChatOutput["kind"] {
	return IMAGE_EXT.test(path) ? "image" : PDF_EXT.test(path) ? "pdf" : "file";
}

/** Tools that can make files without naming them as outputs: shells, notebooks and the browser. */
const COMMAND_TOOLS: Record<string, true> = { bash: true, eval: true, browser: true };
const PATHS_PER_CALL = 32;
/** Text read from each source (head and tail); longer outputs rarely name new paths in the middle. */
const TEXT_HEAD = 48_000;
const TEXT_TAIL = 16_000;

const UNQUOTED = String.raw`(?:\\.|[^\s"'\`<>|;&()\\])+`;
const ABSOLUTE = String.raw`(?:~|\.{1,2}|\$\{?[A-Za-z_]\w*\}?)?\/${UNQUOTED}`;
/** `C:\x`, `C:/x` and `\\server\share\x`, matched before shell escapes since backslashes are separators there. */
const WINDOWS = String.raw`[A-Za-z]:[\\/][^\s"'\`<>|;&()]*|\\\\[\w.$-]+\\[^\s"'\`<>|;&()]*`;
const RELATIVE = String.raw`[\w@+-][\w.@+-]*(?:\/[\w.@+-]+)+|[\w@+-][\w.@+-]*\.(?:pdf|png|jpe?g|gif|webp|avif|bmp|ico|svg)\b`;
const BEFORE = String.raw`(?<![\w.~$/@+\\-])`;
/**
 * Not the `//host/page` that follows a URL's scheme (`https://host/page`), which would otherwise read as a rooted path.
 * A `file:` URL keeps its path, and `//` without a scheme stays a path.
 */
const NOT_URL = String.raw`(?!(?<=\b(?!file:)[A-Za-z][A-Za-z0-9+.-]*:)\/\/)`;
/** In arguments (commands, code): quoted strings, Windows paths, `/abs`, `~/x`, `./x`, `$VAR/x`, `a/b` and bare `name.pdf`. */
const ARGUMENT_TOKEN = new RegExp(String.raw`"([^"\n]{1,1024})"|'([^'\n]{1,1024})'|${BEFORE}${NOT_URL}(${WINDOWS}|${ABSOLUTE}|${RELATIVE})`, "g");
/** In printed output, where quotes are often apostrophes: rooted paths only. */
const OUTPUT_TOKEN = new RegExp(String.raw`${BEFORE}${NOT_URL}(${WINDOWS}|${ABSOLUTE})`, "g");
const WINDOWS_ROOTED = /^(?:[A-Za-z]:[\\/]|\\\\)/;
/** Shell assignments (`OUT="/x"`, `export OUT=/x`), so `$OUT/previews` resolves. */
const ASSIGNMENT = /(?:^|[\s;&|(])(?:export\s+|local\s+)?([A-Za-z_]\w*)=(?:"([^"\n]*)"|'([^'\n]*)'|([^\s;&|)'"]+))/g;
const SYSTEM_PATH = /^\/(?:dev|proc|sys)(?:\/|$)/;

function clip(text: string): string {
	return text.length > TEXT_HEAD + TEXT_TAIL ? `${text.slice(0, TEXT_HEAD)}\n${text.slice(-TEXT_TAIL)}` : text;
}

/** Quoted text that names a path: rooted, or one word with a slash or a file extension (so quoted prose is not). */
function quotedLooksLikePath(text: string): boolean {
	if (WINDOWS_ROOTED.test(text) || /^(?:\/|~\/|\.{1,2}\/|\$)/.test(text)) return true;
	return !/\s/.test(text) && (text.includes("/") || /\.[A-Za-z][A-Za-z0-9]{0,4}$/.test(text));
}

/**
 * A token as a path, or null: known `$VARS` resolved, shell escapes removed (POSIX paths only; in Windows paths a
 * backslash is a separator, and doubled ones from printed string literals collapse), a trailing `:12:3` or
 * punctuation dropped, and cut before the first segment that still holds a variable or a glob (`$OUT/*.pdf` names
 * the folder `$OUT`).
 */
function cleanToken(raw: string, vars: ReadonlyMap<string, string>): string | null {
	const windows = WINDOWS_ROOTED.test(raw);
	const unescaped = windows ? raw.replace(/(?<!^)\\{2,}/g, "\\") : raw.replace(/\\(.)/g, "$1");
	const expanded = unescaped.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (match, name: string) => vars.get(name) ?? match);
	const trimmed = expanded.replace(/(?::\d+){1,2}$/, "").replace(windows ? /[.,:;)\]}'"/\\]+$/ : /[.,:;)\]}'"/]+$/, "");
	const open = trimmed.search(/[$`{}*?[\]]/);
	const separator = open === -1 ? -1 : windows ? Math.max(trimmed.lastIndexOf("/", open), trimmed.lastIndexOf("\\", open)) : trimmed.lastIndexOf("/", open);
	const path = open === -1 ? trimmed : separator > 0 ? trimmed.slice(0, separator) : "";
	if (windows && !WINDOWS_ROOTED.test(path)) return null;
	return path && path !== "~" && path !== "." && path !== ".." ? path : null;
}

function argumentStrings(value: unknown, out: string[], depth = 0): void {
	if (typeof value === "string") out.push(value);
	else if (depth < 3 && Array.isArray(value)) for (const item of value) argumentStrings(item, out, depth + 1);
	else if (depth < 3 && isRecord(value)) for (const key in value) argumentStrings(value[key], out, depth + 1);
}

/** Absolute paths a command call names in its arguments and its printed output, in order, without duplicates. */
export function commandPaths(args: Record<string, unknown>, output: string, context: OutputContext): string[] {
	const texts: string[] = [];
	argumentStrings(args, texts);
	const vars = new Map<string, string>();
	for (const text of texts) {
		for (const match of clip(text).matchAll(ASSIGNMENT)) {
			if (match[1] !== undefined) vars.set(match[1], cleanToken(match[2] ?? match[3] ?? match[4] ?? "", vars) ?? "");
		}
	}
	const cwd = str(args.cwd);
	const base = { ...context, cwd: (cwd && resolveOutputPath(cwd, context)) || context.cwd };
	const paths = new Map<string, string>();
	const take = (raw: string) => {
		const token = cleanToken(raw, vars);
		const path = token ? resolveOutputPath(token, base) : null;
		if (path && path !== "/" && !SYSTEM_PATH.test(path) && paths.size < PATHS_PER_CALL) paths.set(outputPathKey(path, context.platform), path);
	};
	const scanOutput = (text: string) => {
		for (const match of text.matchAll(OUTPUT_TOKEN)) {
			if (match[1] !== undefined) take(match[1]);
		}
	};
	for (const text of texts) {
		for (const match of clip(text).matchAll(ARGUMENT_TOKEN)) {
			const quoted = match[1] ?? match[2];
			if (quoted === undefined) {
				if (match[3] !== undefined) take(match[3]);
			} else if (quotedLooksLikePath(quoted)) take(quoted);
			// A quoted span that isn't a path may be prose between apostrophes; rooted paths inside it still count.
			else scanOutput(quoted);
		}
	}
	scanOutput(clip(output));
	return [...paths.values()];
}

export interface MadeCandidate extends PaneMadeQuery {
	/** The tool call's id. */
	id: string;
}

/**
 * Finished `bash`, `eval` and `browser` calls that name paths, with the window they ran in: from the call's start
 * to its result, or for a background `bash` job to the delivery of its result. Main checks these paths for files
 * modified inside the window (`panes:scanMade`).
 */
export function madeCandidates(entries: readonly SessionEntry[], context: OutputContext): MadeCandidate[] {
	const candidates: MadeCandidate[] = [];
	const byJob = new Map<string, MadeCandidate>();
	for (const item of getTranscriptItems(entries)) {
		if (item.kind === "custom") {
			if (item.customType !== "async-result" || !isRecord(item.details) || !Number.isFinite(item.time)) continue;
			const jobs = Array.isArray(item.details.jobs) ? item.details.jobs : [item.details];
			for (const job of jobs) {
				const candidate = isRecord(job) ? byJob.get(str(job.jobId) ?? "") : undefined;
				if (candidate) candidate.end = Math.max(candidate.end, item.time);
			}
			continue;
		}
		if (item.kind !== "result" || item.fromToolCommand || !Object.hasOwn(COMMAND_TOOLS, item.name)) continue;
		// A bash call whose images moved to its `generate_image` item lists them under the generator's own paths, so
		// bash's `Image saved:` copies are not candidates.
		const rawText = resultText(item.message);
		const scanText = item.imagesMoved ? rawText.replace(/^Image saved: .+$/gm, "") : rawText;
		const paths = commandPaths(item.args, scanText, context);
		if (paths.length === 0) continue;
		const candidate = { id: item.message.toolCallId, paths, start: item.start, end: item.message.timestamp };
		candidates.push(candidate);
		const jobId = item.name === "bash" && isRecord(item.details?.async) ? str(item.details.async.jobId) : null;
		if (jobId) byJob.set(jobId, candidate);
	}
	return candidates;
}

/** Files main found for each candidate (`panes:scanMade`), by tool call id. */
export type MadeFiles = Readonly<Record<string, readonly PaneMadeFile[]>>;

/**
 * Images, PDFs and files omp made or showed in a chat, newest first: image blocks in tool results (with the `read`
 * path when there is one), PDFs omp read, `generate_image` results paired with their saved paths, files written or
 * changed by `write`, `edit` and `ast_edit` (a staged `ast_edit` preview counts once `resolve` applies it), and the
 * files main found that a command made (`made`). A path appears once, at its newest use; images without a path are
 * separate items.
 */
export function buildChatOutputs(entries: readonly SessionEntry[], context: OutputContext, made: MadeFiles = {}): ChatOutput[] {
	const outputs = new Map<string, ChatOutput>();
	/** Paths the chat read successfully, which shows they existed then (text reads leave no output of their own). */
	const read = new Set<string>();
	const add = (output: Omit<ChatOutput, "produced" | "relation">) => {
		const key = outputPathKey(output.key, context.platform);
		const previous = outputs.get(key);
		const produced = PRODUCES[output.action] || previous?.produced === true;
		// The first producing use decides; a file seen earlier in the chat existed, so producing it changes it.
		const relation: OutputRelation = previous?.produced
			? previous.relation
			: !PRODUCES[output.action]
				? "viewed"
				: previous || read.has(key)
					? "changed"
					: FIRST_PRODUCED[output.action];
		outputs.delete(key);
		outputs.set(key, { ...output, produced, relation });
	};
	const addFile = (raw: string, tool: string, action: OutputAction, time: number, base: OutputContext) => {
		const path = resolveOutputPath(raw, base);
		if (path) add({ key: path, kind: kindOf(path), path, tool, action, time, inline: null });
	};
	let staged: { paths: string[]; base: OutputContext } | null = null;
	for (const item of getTranscriptItems(entries)) {
		if (item.kind !== "result") continue;
		const { name, args, details, message } = item;
		const time = message.timestamp;
		// Null keeps a details image whose data is unreadable aligned with its saved path.
		const images: (InlineImage | null)[] = [];
		let paths: (string | null)[] = [];
		if ((name === "generate_image" || name === "generate_media") && details) {
			// Generated images travel in details (out of model context); `imagePaths[i]` is where image i was saved.
			if (Array.isArray(details.images)) for (const image of details.images) images.push(inlineImage(image));
			if (Array.isArray(details.imagePaths)) paths = details.imagePaths.map(path => (typeof path === "string" ? resolveOutputPath(path, context) : null));
		}
		for (const block of message.content) if (block.type === "image") images.push(inlineImage(block));
		if (name === "read") {
			const raw = readPath(details, args);
			const path = raw ? resolveOutputPath(raw, context) : null;
			const rawMedia = str(details?.mediaPath);
			const mediaPath = rawMedia ? resolveOutputPath(rawMedia, context) : null;
			if (path && !message.isError) read.add(outputPathKey(path, context.platform));
			if (path && PDF_EXT.test(path)) {
				// Rendered pages belong to the PDF, which the pane previews itself.
				images.length = 0;
				if (!message.isError) add({ key: path, kind: "pdf", path, tool: name, action: "viewed", time, inline: null });
			} else if (images.length === 1) paths = [path];
			if (mediaPath && !message.isError && !PDF_EXT.test(mediaPath) && !(images.length === 1 && paths[0] && outputPathKey(paths[0], context.platform) === outputPathKey(mediaPath, context.platform))) {
				addFile(mediaPath, name, "viewed", time, context);
			}
		} else if (name === "bash" && !item.fromToolCommand && images.length > 0) {
			// Pair bash kitty/sixel image blocks with omp 19.1's `Image saved: <path>` lines so Outputs does not duplicate them.
			// Only pair when counts match 1:1 (so a call mixing `generate_image` with another terminal image cannot mislabel it).
			const saved = extractSavedImagePaths(resultText(message)).map(raw => resolveOutputPath(raw, context));
			if (saved.length === images.length) paths = saved;
		}
		const imageAction: OutputAction = name === "read" ? "viewed" : name === "generate_image" || name === "generate_media" ? "generated" : "captured";
		for (let n = 0; n < Math.max(images.length, paths.length); n++) {
			const inline = images[n] ?? null;
			const path = paths[n] ?? null;
			if (!inline && !path) continue;
			// A video frame shares its file's path, so only image files merge by path.
			const key = path && IMAGE_EXT.test(path) ? path : `${message.toolCallId}#${n}`;
			add({ key, kind: "image", path, tool: name, action: imageAction, time, inline });
		}
		if (name === "eval" && !message.isError && Array.isArray(details?.mediaPaths)) {
			for (const raw of details.mediaPaths) {
				if (typeof raw === "string") addFile(raw, name, "made", time, context);
			}
		}
		// Main returns a call's files newest first; adding them oldest first keeps that order in the result.
		if (!item.fromToolCommand) {
			const ignoredSaved = item.imagesMoved
				? new Set(
					extractSavedImagePaths(resultText(message))
						.map(raw => resolveOutputPath(raw, context))
						.filter((path): path is string => path !== null)
						.map(path => outputPathKey(path, context.platform)),
				)
				: null;
			for (const file of [...(made[message.toolCallId] ?? [])].reverse()) {
				if (ignoredSaved) {
					const resolved = resolveOutputPath(file.path, context);
					if (resolved && ignoredSaved.has(outputPathKey(resolved, context.platform))) continue;
				}
				addFile(file.path, name, "made", time, context);
			}
		}
		if (message.isError) continue;
		if (name === "write" && details?.touchesNoFiles !== true) {
			const raw = str(details?.resolvedPath) ?? str(args.path);
			if (raw) addFile(raw, "write", "written", time, context);
		} else if (name === "edit") {
			for (const file of editPaths(details, args)) addFile(file.path, "edit", file.created ? "created" : "edited", time, context);
		} else if (name === "ast_edit") {
			const base = { ...context, cwd: str(details?.cwd) ?? context.cwd };
			if (details?.applied === false) staged = { paths: astEditPaths(details), base };
			else for (const raw of astEditPaths(details)) addFile(raw, "ast_edit", "edited", time, base);
		} else if (name === "resolve" || name === "reject") {
			const action = str(details?.action) ?? str(args.action) ?? (name === "reject" ? "discard" : "apply");
			const source = str(details?.sourceToolName) ?? "ast_edit";
			if (staged && action === "apply" && source === "ast_edit") for (const raw of staged.paths) addFile(raw, "ast_edit", "edited", time, staged.base);
			staged = null;
		}
	}
	return [...outputs.values()].reverse();
}
