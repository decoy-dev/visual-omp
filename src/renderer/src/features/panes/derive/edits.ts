import type { SessionEntry } from "@oh-my-pi/pi-wire";
import { isReplyWrite } from "../../../chat/friendly";
import { isRecord, str } from "../../../tool-render/util";
import { astEditPaths, type OutputContext, resolveOutputPath, URL_SCHEME } from "./outputs";
import { getTranscriptItems } from "./transcript";

/** One file one tool call changed. Counts come from omp's own diff for that call; null when the result carries none. */
export interface FileEdit {
	/** Absolute when it could be resolved, else as the tool named it. */
	path: string;
	action: "edited" | "created" | "written";
	added: number | null;
	removed: number | null;
}

function diffLineCounts(diff: string | null): { added: number | null; removed: number | null } {
	if (diff === null) return { added: null, removed: null };
	let added = 0;
	let removed = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("+++") || line.startsWith("---")) continue;
		if (line.startsWith("+")) added++;
		else if (line.startsWith("-")) removed++;
	}
	return { added, removed };
}

interface FileEditsCacheSlot {
	key: string;
	value: Map<string, FileEdit[]>;
}

const fileEditsCache = new WeakMap<readonly SessionEntry[], FileEditsCacheSlot[]>();
const MAX_FILE_EDITS_SLOTS = 4;

/**
 * Files each successful `edit`, local-file `write` and `ast_edit` call changed, by tool call id. Failed calls and failed
 * files are left out; handler writes count only when they report a resolved local path, and file-free writes are
 * excluded. A staged `ast_edit` preview counts only once `resolve` applies it, under the resolve call. `write` reports
 * no diff (it may have replaced a file), and `ast_edit` none that can be counted, so their line counts stay unknown.
 */
export function buildFileEdits(entries: readonly SessionEntry[], context: OutputContext): Map<string, FileEdit[]> {
	const key = `${context.cwd ?? ""}\0${context.home ?? ""}\0${context.platform ?? ""}`;
	const slots = fileEditsCache.get(entries);
	if (slots) {
		for (const slot of slots) {
			if (slot.key === key) return slot.value;
		}
	}
	const edits = new Map<string, FileEdit[]>();
	const resolve = (raw: string, base: OutputContext) => resolveOutputPath(raw, base) ?? raw;
	let staged: { paths: string[]; base: OutputContext } | null = null;
	for (const item of getTranscriptItems(entries)) {
		if (item.kind !== "result" || item.message.isError) continue;
		const { name, args, details } = item;
		if (isReplyWrite(name, args)) continue;
		const id = item.message.toolCallId;
		const files: FileEdit[] = [];
		if (name === "write") {
			// Handler URLs count only when omp identifies the local file it changed.
			// File-backed writes also report resolvedPath; older results may name a plain path.
			const resolvedPath = str(details?.resolvedPath);
			const raw = resolvedPath ?? str(args.path) ?? str(args.file_path);
			if (details?.touchesNoFiles !== true && raw && (resolvedPath !== null || !URL_SCHEME.test(raw))) {
				files.push({ path: resolve(raw, context), action: "written", added: null, removed: null });
			}
		} else if (name === "edit" || name === "apply_patch") {
			const perFile = Array.isArray(details?.perFileResults) ? details.perFileResults.filter(isRecord) : [];
			const sources = perFile.length > 0 ? perFile : details ? [{ ...details, path: str(details.path) ?? str(args.path) ?? str(args.file_path) }] : [];
			for (const file of sources) {
				const raw = file.isError === true ? null : str(file.path);
				if (raw) files.push({ path: resolve(raw, context), action: file.op === "create" ? "created" : "edited", ...diffLineCounts(str(file.diff)) });
			}
		} else if (name === "ast_edit") {
			const base = { ...context, cwd: str(details?.cwd) ?? context.cwd };
			if (details?.applied === false) staged = { paths: astEditPaths(details), base };
			else for (const raw of astEditPaths(details)) files.push({ path: resolve(raw, base), action: "edited", added: null, removed: null });
		} else if (name === "resolve" || name === "reject") {
			const action = str(details?.action) ?? str(args.action) ?? (name === "reject" ? "discard" : "apply");
			const source = str(details?.sourceToolName) ?? "ast_edit";
			if (staged && action === "apply" && source === "ast_edit") {
				for (const raw of staged.paths) files.push({ path: resolve(raw, staged.base), action: "edited", added: null, removed: null });
			}
			staged = null;
		}
		if (files.length > 0) {
			const prior = edits.get(id);
			edits.set(id, prior ? [...prior, ...files] : files);
		}
	}
	const nextSlots = slots ?? [];
	if (nextSlots.length >= MAX_FILE_EDITS_SLOTS) nextSlots.shift();
	nextSlots.push({ key, value: edits });
	if (!slots) fileEditsCache.set(entries, nextSlots);
	return edits;
}

/** A file's edit totals over several calls. Counts are null when any of its calls reported none. */
export interface FileEditTotal {
	path: string;
	/** `created` or `written` when the first change made or wrote the file, else `edited`. */
	action: FileEdit["action"];
	added: number | null;
	removed: number | null;
}

export interface EditTotals {
	files: FileEditTotal[];
	/** Sums over the files whose counts are known. Repeated edits to one file all count: this is not a net diff. */
	added: number;
	removed: number;
	/** Some file's counts are unknown, so the sums leave it out. */
	partial: boolean;
}

/** Edit totals for a set of calls, one row per file in first-change order. */
export function editTotals(edits: ReadonlyMap<string, readonly FileEdit[]>, callIds: Iterable<string>): EditTotals {
	const files = new Map<string, FileEditTotal>();
	const seen = new Set<string>();
	for (const id of callIds) {
		if (seen.has(id)) continue;
		seen.add(id);
		for (const edit of edits.get(id) ?? []) {
			const total = files.get(edit.path);
			if (!total) {
				files.set(edit.path, { ...edit });
				continue;
			}
			total.added = total.added === null || edit.added === null ? null : total.added + edit.added;
			total.removed = total.removed === null || edit.removed === null ? null : total.removed + edit.removed;
		}
	}
	let added = 0;
	let removed = 0;
	let partial = false;
	for (const file of files.values()) {
		if (file.added === null || file.removed === null) partial = true;
		else {
			added += file.added;
			removed += file.removed;
		}
	}
	return { files: [...files.values()], added, removed, partial };
}
