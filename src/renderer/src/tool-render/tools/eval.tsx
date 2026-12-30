/**
 * `eval` (aliases: js, python, notebook) — code cells executed in the
 * persistent kernel (py/js/rb/jl). Args arrive either as the modern single-cell
 * flat shape (`language`/`code`/`title`/`timeout`/`reset`), a legacy `cells`
 * array, or a legacy framed `input` string (`*** Cell`, `*** Begin LANG`,
 * `===== info =====`); all render as discrete highlighted cells. When the result
 * carries typed per-cell details, each cell's output is interleaved beneath its code.
 */
import type { ReactNode } from "react";
import { Markdown } from "../../transcript/Markdown";
import { DataTable, FieldTree } from "../structured";
import { evalMcpProgress, McpProgressLine } from "./mcp";
import { Badges, CodeBlock, InvalidArg, Note, Output, ResultImages, ResultText } from "../parts";
import { ResultMediaList } from "../ResultMediaList";
import type { ToolRenderer, ToolRenderProps } from "../types";
import { argsDigest, detailsRecord, isRecord, normalizeWs, num, str, truncate } from "../util";

interface EvalCell {
	lang: string;
	title: string;
	/** Display attributes, e.g. "t=60s", "rst". */
	attrs: string[];
	code: string;
}

const HLJS_LANG: Record<string, string> = {
	py: "python",
	js: "javascript",
	ts: "typescript",
	rb: "ruby",
	jl: "julia",
};

/** Map an eval language token to its canonical short id, or null when unknown. */
function evalLangAlias(token: string | undefined): string | null {
	const t = (token ?? "").toUpperCase();
	if (t === "PY" || t === "PYTHON" || t === "IPY" || t === "IPYTHON") return "py";
	if (t === "JS" || t === "JAVASCRIPT") return "js";
	if (t === "TS" || t === "TYPESCRIPT") return "ts";
	if (t === "RB" || t === "RUBY") return "rb";
	if (t === "JL" || t === "JULIA") return "jl";
	return null;
}

/** Tokenize a `*** Cell` header attribute list, preserving quoted segments. */
function tokenizeCellAttrs(input: string): string[] {
	const tokens: string[] = [];
	let i = 0;
	while (i < input.length) {
		while (i < input.length && /\s/.test(input[i] ?? "")) i++;
		if (i >= input.length) break;
		let tok = "";
		while (i < input.length) {
			const ch = input[i];
			if (ch === undefined || /\s/.test(ch)) break;
			if (ch === '"' || ch === "'") {
				tok += ch;
				i++;
				while (i < input.length && input[i] !== ch) {
					const inner = input[i];
					if (inner !== undefined) tok += inner;
					i++;
				}
				const closing = input[i];
				if (closing !== undefined) {
					tok += closing;
					i++;
				}
			} else {
				tok += ch;
				i++;
			}
		}
		tokens.push(tok);
	}
	return tokens;
}

/** Canonical `*** Cell <attrs>` framing. */
function parseEvalCellsCell(text: string): EvalCell[] {
	const CELL = /^\*{2,}\s*Cell\b\s*(.*)$/i;
	const END = /^\*{2,}\s*End\b.*$/i;
	const ATTR = /^([a-zA-Z][\w-]*)(?::(?:"([^"]*)"|'([^']*)'|(.*)))?$/;
	const DUR = /^\d+(?:ms|s|m)?$/;
	const ID_KEYS = ["id", "title", "name", "cell", "file", "label"];
	const T_KEYS = ["t", "timeout", "duration", "time"];
	const RST_KEYS = ["rst", "reset"];
	const lines = text.split("\n");
	if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	const cells: EvalCell[] = [];
	let i = 0;
	while (i < lines.length && (lines[i] ?? "").trim() === "") i++;
	while (i < lines.length) {
		const headerLine = lines[i] ?? "";
		const m = CELL.exec(headerLine);
		if (!m) {
			i++;
			continue;
		}
		const tokens = tokenizeCellAttrs(m[1] ?? "");
		let lang: string | null = null;
		let title = "";
		const attrs: string[] = [];
		let bareReset = false;
		const titleParts: string[] = [];
		for (const tok of tokens) {
			if (RST_KEYS.includes(tok.toLowerCase())) {
				bareReset = true;
				continue;
			}
			const am = ATTR.exec(tok);
			if (am?.[1] && tok.includes(":")) {
				const key = am[1].toLowerCase();
				const value = am[2] ?? am[3] ?? am[4] ?? "";
				const lc = evalLangAlias(key);
				if (lc) {
					if (!lang) lang = lc;
					if (!title && value) title = value;
					continue;
				}
				if (ID_KEYS.includes(key)) {
					if (!title) title = value;
					continue;
				}
				if (T_KEYS.includes(key)) {
					attrs.push(`t=${value}`);
					continue;
				}
				if (RST_KEYS.includes(key)) attrs.push("rst");
				continue;
			}
			const lc = evalLangAlias(tok);
			if (lc && !lang) {
				lang = lc;
				continue;
			}
			if (DUR.test(tok)) {
				attrs.push(`t=${tok}`);
				continue;
			}
			titleParts.push(tok);
		}
		if (!title && titleParts.length > 0) title = titleParts.join(" ");
		if (bareReset) attrs.push("rst");
		i++;
		const codeLines: string[] = [];
		while (i < lines.length) {
			const line = lines[i];
			if (line === undefined) break;
			if (END.test(line)) {
				i++;
				break;
			}
			if (CELL.test(line)) break;
			codeLines.push(line);
			i++;
		}
		while (true) {
			const last = codeLines.at(-1);
			if (last === undefined || last.trim() !== "") break;
			codeLines.pop();
		}
		cells.push({ lang: lang ?? "py", title, attrs, code: codeLines.join("\n") });
		while (i < lines.length && (lines[i] ?? "").trim() === "") i++;
	}
	return cells;
}

/** Older `*** Begin LANG` / `*** Title:` / `*** End` framing. */
function parseEvalCellsBegin(text: string): EvalCell[] {
	const BEGIN = /^\*{2,}\s*Begin\b\s*(\S+)?\s*$/i;
	const END = /^\*{2,}\s*End\b.*$/i;
	const TITLE = /^\*{2,}\s*Title\s*:\s*(.+?)\s*$/i;
	const TIMEOUT = /^\*{2,}\s*Timeout\s*:\s*(\S+)\s*$/i;
	const RESET = /^\*{2,}\s*Reset\s*$/i;
	const lines = text.split("\n");
	if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	const cells: EvalCell[] = [];
	let i = 0;
	while (i < lines.length && (lines[i] ?? "").trim() === "") i++;
	while (i < lines.length) {
		const beginMatch = BEGIN.exec(lines[i] ?? "");
		if (!beginMatch) {
			i++;
			continue;
		}
		const lang = evalLangAlias(beginMatch[1]) ?? "py";
		i++;
		let title = "";
		const attrs: string[] = [];
		while (i < lines.length) {
			const metaLine = lines[i];
			if (metaLine === undefined) break;
			const tm = TITLE.exec(metaLine);
			if (tm?.[1] !== undefined) {
				if (!title) title = tm[1];
				i++;
				continue;
			}
			const to = TIMEOUT.exec(metaLine);
			if (to?.[1] !== undefined) {
				attrs.push(`t=${to[1]}`);
				i++;
				continue;
			}
			if (RESET.test(metaLine)) {
				attrs.push("rst");
				i++;
				continue;
			}
			break;
		}
		const codeLines: string[] = [];
		while (i < lines.length) {
			const codeLine = lines[i];
			if (codeLine === undefined) break;
			if (END.test(codeLine)) {
				i++;
				break;
			}
			if (BEGIN.test(codeLine)) break;
			codeLines.push(codeLine);
			i++;
		}
		while (true) {
			const last = codeLines.at(-1);
			if (last === undefined || last.trim() !== "") break;
			codeLines.pop();
		}
		cells.push({ lang, title, attrs, code: codeLines.join("\n") });
		while (i < lines.length && (lines[i] ?? "").trim() === "") i++;
	}
	return cells;
}

/** Oldest `===== info =====` bar framing; bare code becomes one python cell. */
function parseEvalCellsLegacy(input: string): EvalCell[] {
	const HEADER = /^={5,}\s*(.*?)\s*={5,}\s*$/;
	const lines = input.split("\n");
	const cells: EvalCell[] = [];
	let inheritedLang = "py";
	let current: EvalCell | null = null;
	for (const line of lines) {
		const m = HEADER.exec(line);
		if (m) {
			if (current) cells.push(current);
			const info = m[1] ?? "";
			let lang = inheritedLang;
			let title = "";
			const langMatch = info.match(/^(py|js|ts|rb|jl)(?::"([^"]*)")?/);
			if (langMatch?.[1]) {
				lang = langMatch[1];
				if (langMatch[2]) title = langMatch[2];
			}
			if (!title) {
				const idMatch = info.match(/id:"([^"]*)"/);
				if (idMatch?.[1]) title = idMatch[1];
			}
			inheritedLang = lang;
			const attrs: string[] = [];
			const tMatch = info.match(/(?:^|\s)t:(\S+)/);
			if (tMatch?.[1]) attrs.push(`t=${tMatch[1]}`);
			if (/(?:^|\s)rst(?:\s|$)/.test(info)) attrs.push("rst");
			current = { lang, title, attrs, code: "" };
		} else {
			if (!current) current = { lang: inheritedLang, title: "", attrs: [], code: "" };
			current.code += (current.code ? "\n" : "") + line;
		}
	}
	if (current) cells.push(current);
	return cells.map(c => ({ ...c, code: c.code.replace(/\s+$/, "") }));
}

function parseEvalCells(input: string): EvalCell[] {
	if (/^\*{2,}\s*Cell\b/im.test(input)) return parseEvalCellsCell(input);
	if (/^\*{2,}\s*Begin\b/im.test(input)) return parseEvalCellsBegin(input);
	return parseEvalCellsLegacy(input);
}

/** Cells from either arg shape; `name` disambiguates legacy alias tools. */
function cellsFromArgs(args: Record<string, unknown>, name: string): EvalCell[] {
	const raw = args.cells;
	if (Array.isArray(raw)) {
		const out: EvalCell[] = [];
		for (const item of raw) {
			if (!isRecord(item)) continue;
			const attrs: string[] = [];
			const timeout = num(item.timeout);
			if (timeout !== null) attrs.push(`t=${timeout}s`);
			if (item.reset === true) attrs.push("rst");
			out.push({
				lang: evalLangAlias(str(item.language) ?? undefined) ?? "py",
				title: str(item.title) ?? "",
				attrs,
				code: str(item.code) ?? "",
			});
		}
		return out;
	}
	const input = str(args.input);
	if (input !== null) return parseEvalCells(input).filter(c => c.code !== "" || c.title !== "");
	const code = str(args.code);
	if (code !== null) {
		const attrs: string[] = [];
		const timeout = num(args.timeout);
		if (timeout !== null) attrs.push(`t=${timeout}s`);
		if (args.reset === true) attrs.push("rst");
		const lang = evalLangAlias(str(args.language) ?? undefined) ?? (name === "js" ? "js" : "py");
		return [{ lang, title: str(args.title) ?? "", attrs, code }];
	}
	return [];
}

/** Per-cell execution result from `result.details.cells` (typed by the tool). */
interface DetailCell {
	index: number;
	title: string;
	code: string;
	lang: string | null;
	output: string;
	status: string;
	durationMs: number | null;
	exitCode: number | null;
	views: unknown;
	statusEvents: unknown;
}

function detailCellsOf(details: Record<string, unknown> | null): DetailCell[] {
	const raw = details?.cells;
	if (!Array.isArray(raw)) return [];
	const out: DetailCell[] = [];
	for (let i = 0; i < raw.length; i++) {
		const item: unknown = raw[i];
		if (!isRecord(item)) continue;
		const language = str(item.language);
		out.push({
			index: num(item.index) ?? i,
			title: str(item.title) ?? "",
			code: str(item.code) ?? "",
			lang: language !== null ? (evalLangAlias(language) ?? "py") : null,
			output: str(item.output) ?? "",
			status: str(item.status) ?? "",
			durationMs: num(item.durationMs),
			exitCode: num(item.exitCode),
			views: item.views,
			statusEvents: item.statusEvents,
		});
	}
	return out;
}

type EvalView =
	| { kind: "table"; columns: Array<{ head: string; numeric: boolean }>; rows: string[][] }
	| { kind: "json"; value: unknown }
	| { kind: "markdown"; text: string };

function evalViewOf(raw: unknown): EvalView | null {
	if (!isRecord(raw)) return null;
	if (raw.kind === "json" && "value" in raw) return { kind: "json", value: raw.value };
	if (raw.kind === "markdown" && typeof raw.text === "string") return { kind: "markdown", text: raw.text };
	if (raw.kind !== "table" || !Array.isArray(raw.columns) || !Array.isArray(raw.rows)) return null;
	if (!raw.columns.every(column => isRecord(column) && typeof column.head === "string")) return null;
	const columnCount = raw.columns.length;
	if (!raw.rows.every(row => Array.isArray(row) && row.length === columnCount && row.every(cell => typeof cell === "string"))) return null;
	return {
		kind: "table",
		columns: raw.columns.map(column => ({ head: column.head as string, numeric: column.numeric === true })),
		rows: raw.rows as string[][],
	};
}

export type EvalOutputPart = { text: string } | { view: EvalView };

/** Replace exact stdout spans in print order. Truncated, malformed and overlapping views keep their plain text. */
export function evalOutputParts(output: string, views: unknown): EvalOutputPart[] {
	const parts: EvalOutputPart[] = [];
	let cursor = 0;
	if (Array.isArray(views)) {
		for (const entry of views) {
			if (!isRecord(entry) || typeof entry.text !== "string" || entry.text === "") continue;
			const view = evalViewOf(entry.view);
			if (!view) continue;
			const start = output.indexOf(entry.text, cursor);
			if (start < 0) continue;
			if (start > cursor) parts.push({ text: output.slice(cursor, start) });
			parts.push({ view });
			cursor = start + entry.text.length;
		}
	}
	if (cursor < output.length) parts.push({ text: output.slice(cursor) });
	return parts;
}

function EvalOutput({ cell }: { cell: DetailCell }): ReactNode {
	return <>{evalOutputParts(cell.output, cell.views).map((part, index) => {
		if ("text" in part) return part.text.trim() ? <Output key={index} text={part.text} maxLines={12} error={cell.status === "error"} /> : null;
		const view = part.view;
		if (view.kind === "json") return <FieldTree key={index} value={view.value} />;
		if (view.kind === "markdown") return <Markdown key={index} text={view.text} />;
		return <DataTable key={index} columns={view.columns} rows={view.rows} />;
	})}</>;
}

function renderCells(args: Record<string, unknown>, name: string, detailCells: DetailCell[]): EvalCell[] {
	const cells = cellsFromArgs(args, name);
	if (cells.length > 0) return cells;
	return detailCells.map(c => ({ lang: c.lang ?? "py", title: c.title, attrs: [], code: c.code }));
}

function Summary({ name, args, result }: ToolRenderProps): ReactNode {
	const cells = renderCells(args, name, detailCellsOf(detailsRecord(result)));
	const first = cells[0];
	if (!first) return <span className="tv-muted">{argsDigest(args)}</span>;
	const label = first.title || normalizeWs(first.code.split("\n").find(l => l.trim() !== "") ?? "");
	const langs = [...new Set(cells.map(c => c.lang))];
	return (
		<>
			{label && <span>{truncate(label, 72)}</span>}
			<Badges items={[cells.length > 1 ? `${cells.length} cells` : null, ...langs]} />
		</>
	);
}

function Body({ name, args, result, running }: ToolRenderProps): ReactNode {
	const details = detailsRecord(result);
	const detailCells = detailCellsOf(details);
	const cells = renderCells(args, name, detailCells);
	const mediaPaths = Array.isArray(details?.mediaPaths) ? details.mediaPaths.filter((p): p is string => typeof p === "string") : [];

	if (cells.length === 0) {
		const badArgs = !Array.isArray(args.cells) && str(args.input) === null && str(args.code) === null;
		return (
			<>
				{badArgs && <InvalidArg what="cells" />}
				<ResultImages result={result} />
				<ResultMediaList paths={mediaPaths} />
				<ResultText result={result} maxLines={12} />
			</>
		);
	}

	const notice = str(details?.notice);

	return (
		<>
			<div className="tv-cells">
				{cells.map((cell, i) => {
					const dc = detailCells.find(c => c.index === i) ?? detailCells[i];
					const titleParts: string[] = [];
					if (cell.title) titleParts.push(cell.title);
					titleParts.push(cell.lang);
					titleParts.push(...cell.attrs);
					if (dc) {
						if (dc.durationMs !== null) {
							const ms = dc.durationMs;
							titleParts.push(ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`);
						}
						if (dc.status === "error")
							titleParts.push(dc.exitCode !== null ? `error (exit ${dc.exitCode})` : "error");
					}
					return (
						<div className="tv-cell" key={`c${i}`}>
							<CodeBlock code={cell.code} lang={HLJS_LANG[cell.lang] ?? null} title={titleParts.join(" · ")} />
							{dc && <EvalOutput cell={dc} />}
							{running && dc && evalMcpProgress(dc.statusEvents).map(event => <McpProgressLine key={event.id} value={event.value} tool={event.tool} />)}
						</div>
					);
				})}
			</div>
			{running && detailCells.every(cell => evalMcpProgress(cell.statusEvents).length === 0) && evalMcpProgress(details?.statusEvents).map(event => <McpProgressLine key={event.id} value={event.value} tool={event.tool} />)}
			{notice && <Note>{notice}</Note>}
			<ResultImages result={result} />
			<ResultMediaList paths={mediaPaths} />
			{detailCells.length === 0 && <ResultText result={result} maxLines={12} />}
		</>
	);
}

export const evalRenderer: ToolRenderer = { Summary, Body };
