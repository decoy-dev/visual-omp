/**
 * Read-only file header recognition for `sloppy` and `apply_patch` edit inputs, for previews and saved transcripts.
 * Mirrors upstream `packages/utils/src/edit-input-paths.ts` (omp 19.5.0). It never validates operations.
 *
 * omp 19.5.0 made `sloppy` the default edit mode. Its payload opens each file with a column-zero `@@:open <path>`
 * header (JSON-quoted when needed) and may end with `@@:end`. Sessions from earlier omp use the historical form,
 * `*** Edit File: <path>`, optionally inside `*** Begin Patch`.
 */

export type PatchInputDialect = "sloppy" | "historical_sloppy" | "apply_patch";

// Only the first section selects a dialect. Later markers of other dialects can be literal source.
const COLON_START = /^(?:[ \t]*\r?\n)*@@:(?:begin(?=\r?\n|$)|open(?= |\r?\n|$))/;
const STARRED_START =
	/^(?:[ \t]*\r?\n)*(?:\*{3}[ \t]+Begin Patch[ \t]*\r?\n(?:[ \t]*\r?\n)*)?\*{3}[ \t]+(Edit|Add|Update|Delete)[ \t]+File:/i;

/** The patch dialect the first file header selects, or undefined for hashline, magic and other inputs. */
export function patchInputDialect(input: string): PatchInputDialect | undefined {
	const stripped = input.startsWith("\uFEFF") ? input.slice(1) : input;
	if (COLON_START.test(stripped)) return "sloppy";
	const header = STARRED_START.exec(stripped);
	return header ? (header[1]!.toLowerCase() === "edit" ? "historical_sloppy" : "apply_patch") : undefined;
}

function decodePath(raw: string): string | undefined {
	if (!raw.startsWith('"')) return raw || undefined;
	try {
		const path: unknown = JSON.parse(raw);
		return typeof path === "string" && path !== "" ? path : undefined;
	} catch {
		return undefined;
	}
}

/** An unescaped column-zero `@@:open` header, including JSON-quoted paths. */
function sloppyOpenPath(line: string): string | undefined {
	if (!line.startsWith("@@:open ")) return undefined;
	const raw = line.slice(8).trim();
	return /(?:^|\s)all$/i.test(raw) ? undefined : decodePath(raw);
}

/** File references of a patch input in order, not similarly spelled payload rows from another dialect. */
export function patchInputPaths(input: string, dialect = patchInputDialect(input)): string[] {
	const stripped = input.startsWith("\uFEFF") ? input.slice(1) : input;
	const paths: string[] = [];
	if (dialect === "sloppy") {
		// JavaScript multiline anchors also match bare CR, U+2028 and U+2029. Only LF separates edit rows.
		for (const match of stripped.matchAll(/(?:^|\n)(@@:open [^\n]*|@@:end\r?(?=\n|$))/g)) {
			if (match[1]!.startsWith("@@:end")) break;
			const path = sloppyOpenPath(match[1]!.replace(/\r$/, ""));
			if (path !== undefined) paths.push(path);
		}
	} else if (dialect === "historical_sloppy") {
		for (const match of stripped.matchAll(/(?:^|\n)\*{3}[ \t]+Edit[ \t]+File:[ \t]*([^\n]+)/gi)) {
			const path = decodePath(match[1]!.trim().replace(/\s+all$/i, ""));
			if (path !== undefined) paths.push(path);
		}
	} else if (dialect === "apply_patch") {
		for (const match of stripped.matchAll(/(?:^|\n)\*\*\* (?:(?:Add|Update|Delete) File:|Move to:) ([^\n]+)/g)) {
			const path = match[1]!.trim();
			if (path) paths.push(path);
		}
	}
	return paths;
}

/** File paths of a `sloppy` input in either form, deduplicated in order, or null when the input is another format. */
export function sloppyInputPaths(input: string): string[] | null {
	const dialect = patchInputDialect(input);
	if (dialect !== "sloppy" && dialect !== "historical_sloppy") return null;
	return [...new Set(patchInputPaths(input, dialect))];
}
