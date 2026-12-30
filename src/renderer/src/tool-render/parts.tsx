/**
 * Shared UI primitives for tool renderers. Every renderer composes these
 * instead of inventing new CSS — see tool-render.css for the `tv-` classes.
 */
import type { ReactNode } from "react";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { SYN_CLASS, tokenizeLines } from "../features/panes/highlight";
import { type FileSource, sourceForGrant } from "../features/panes/file-source";
import type { ToolRenderHost, ToolResultImage, ToolResultLike } from "./types";
import { getHljs, replaceTabs, resultImagesOf, resultTextOf, shortenPath, stripAnsi, visibleBidi } from "./util";

export type Tone = "accent" | "ok" | "err" | "warn";

/** Inline chip. Renders nothing for empty content. */
export function Badge({ children, tone }: { children: ReactNode; tone?: Tone }): ReactNode {
	if (children == null || children === "" || children === false) return null;
	return <span className={`tv-badge${tone ? ` tv-badge--${tone}` : ""}`}>{children}</span>;
}

/** Chip row; falsy items are skipped. Usable inline (summaries) and in bodies. */
export function Badges({ items }: { items: ReadonlyArray<ReactNode> }): ReactNode {
	const visible = items.filter(item => item != null && item !== "" && item !== false);
	if (visible.length === 0) return null;
	return (
		<span className="tv-badges">
			{visible.map((item, i) => (
				<Badge key={i}>{item}</Badge>
			))}
		</span>
	);
}

/** File path with optional `:start-end` line range or raw selector suffix. */
export function PathText({
	path,
	from,
	to,
	sel,
	kind,
	literal = false,
}: {
	path: string;
	from?: number | null;
	to?: number | null;
	sel?: string | null;
	kind?: "file" | "folder";
	literal?: boolean;
}): ReactNode {
	let range = "";
	if (from != null || to != null) {
		const start = from ?? 1;
		range = to != null ? `:${start}-${to}` : `:${start}`;
	}
	return (
		<span className="tv-path" data-context-path={literal ? path : undefined} data-context-tool-path={!literal && path !== "…" ? path : undefined} data-context-kind={kind} tabIndex={path === "…" ? undefined : 0}>
			<bdi dir="ltr">{visibleBidi(shortenPath(path))}</bdi>
			{range && <span className="tv-lines">{range}</span>}
			{sel && <span className="tv-lines">:{sel}</span>}
		</span>
	);
}

/** Key/value grid. */
export function KvGrid({ children }: { children: ReactNode }): ReactNode {
	return <div className="tv-kv">{children}</div>;
}

export function Kv({ k, children }: { k: ReactNode; children: ReactNode }): ReactNode {
	if (children == null || children === "" || children === false) return null;
	return (
		<>
			<span className="tv-kv-key">{k}</span>
			<span className="tv-kv-val">{children}</span>
		</>
	);
}

function useHighlight(code: string, lang: string | null | undefined): string | null {
	return useMemo(() => {
		if (!lang) return null;
		const hljs = getHljs();
		if (!hljs) return null;
		try {
			if (!hljs.getLanguage(lang)) return null;
			return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
		} catch {
			return null;
		}
	}, [code, lang]);
}

export interface OutputProps {
	text: string;
	/** Lines shown before collapsing behind a "more" affordance. */
	maxLines?: number;
	/** highlight.js language (only applied when the host exposes hljs). */
	lang?: string | null;
	/** Render in error color. */
	error?: boolean;
	/** "code": horizontal scroll, inset bg. "plain": soft-wrapped. */
	variant?: "code" | "plain";
	/** Mini-title above the block; renderers pass lowercase identifiers, shown in sentence case. */
	title?: string;
	/** Drop the inset background (inline in flow). */
	bare?: boolean;
}

/**
 * Expandable text block — the workhorse for command output, file previews,
 * search results. Tabs are widened, ANSI escapes stripped.
 */
export function Output({ text, maxLines = 10, lang, error, variant = "plain", title, bare }: OutputProps): ReactNode {
	const [expanded, setExpanded] = useState(false);
	const clean = useMemo(() => replaceTabs(stripAnsi(text)).replace(/\n+$/, ""), [text]);
	const lines = useMemo(() => clean.split("\n"), [clean]);
	const collapsible = lines.length > maxLines + 1;
	const shown = collapsible && !expanded ? lines.slice(0, maxLines).join("\n") : clean;
	const html = useHighlight(shown, error ? null : lang);
	const jsonTokens = useMemo(() => html === null && lang === "json" && !error ? tokenizeLines(shown.split("\n"), "json") : null, [html, lang, error, shown]);
	const classes = ["tv-pre"];
	if (variant === "plain") classes.push("tv-pre--wrap");
	if (error) classes.push("tv-pre--error");
	if (bare) classes.push("tv-pre--bare");
	return (
		<div className="tv-out">
			{title && <div className="tv-out-title">{title.charAt(0).toUpperCase() + title.slice(1)}</div>}
			{html !== null ? (
				<pre className={classes.join(" ")} dangerouslySetInnerHTML={{ __html: html }} />
			) : jsonTokens ? (
				<pre className={classes.join(" ")}>{jsonTokens.map((tokens, line) => <span key={line}>{line > 0 ? "\n" : ""}{tokens.map((token, index) => <span key={index} className={SYN_CLASS[token.role]}>{token.text}</span>)}</span>)}</pre>
			) : (
				<pre className={classes.join(" ")}>{shown}</pre>
			)}
			{collapsible && (
				<button type="button" className="tv-expand" onClick={() => setExpanded(v => !v)}>
					{expanded ? "Collapse output" : `Show ${lines.length - maxLines} more lines`}
				</button>
			)}
		</div>
	);
}

/** Source-code block: inset background, no soft wrap, optional title chip. */
export function CodeBlock({
	code,
	lang,
	title,
	maxLines = 14,
}: {
	code: string;
	lang?: string | null;
	title?: string;
	maxLines?: number;
}): ReactNode {
	if (!code) return null;
	return <Output text={code} lang={lang} maxLines={maxLines} variant="code" title={title} />;
}

/**
 * Result text of a tool result, styled for success or error automatically.
 * Renders nothing when the result is absent or has no text.
 */
export function ResultText({
	result,
	maxLines = 10,
	lang,
	variant,
	title,
}: {
	result: ToolResultLike | undefined;
	maxLines?: number;
	lang?: string | null;
	variant?: "code" | "plain";
	title?: string;
}): ReactNode {
	const text = resultTextOf(result).trim();
	if (!text) return null;
	return (
		<Output
			text={text}
			maxLines={maxLines}
			lang={result?.isError ? null : lang}
			error={result?.isError === true}
			variant={variant ?? (lang ? "code" : "plain")}
			title={title}
		/>
	);
}

const BLOB_REF = /^blob:sha256:([0-9a-f]{64})$/;

/** Lazy-loaded on click so importing `parts.tsx` never pulls pane/store modules into lightweight callers. */
export const ResultImageViewer = lazy(() =>
	import("../features/panes/media").then(({ ExpandPreview, ZoomImage }) => ({
		default: function ToolResultImageViewer({ src, alt, name, path, onClose }: { src: string; alt: string; name: string; path: string | null; onClose(): void }) {
			return (
				<ExpandPreview
					open
					onOpenChange={next => { if (!next) onClose(); }}
					hideTrigger
					name={name}
					path={path}
					image
					render={zoom => <ZoomImage src={src} alt={alt} control={zoom} />}
				/>
			);
		},
	})),
);

export function imageDisplayName(path: string | null | undefined, index: number): string {
	const base = path ? path.split(/[\\/]/).filter(Boolean).pop() : null;
	return base || `Tool result image ${index + 1}`;
}

/**
 * Resolves a tool-result image block: inline base64 builds a data URL synchronously, while omp's saved
 * `blob:sha256:<hash>` reference loads through `panes:readBlob` and revokes its preview grant on unmount.
 */
function useToolResultImageSrc(img: ToolResultImage): string | null {
	const blobHash = BLOB_REF.exec(img.data)?.[1] ?? null;
	const inlineSrc = !img.data.startsWith("blob:") && img.data ? `data:${img.mimeType};base64,${img.data}` : null;
	const [loaded, setLoaded] = useState<{ hash: string; src: string | null } | null>(null);
	useEffect(() => {
		if (!blobHash || typeof window === "undefined" || typeof window.vomp?.invoke !== "function") return;
		let live = true;
		let source: FileSource | null = null;
		void window.vomp
			.invoke("panes:readBlob", blobHash)
			.then(grant => {
				if (!grant) {
					if (live) setLoaded({ hash: blobHash, src: null });
					return;
				}
				const next = sourceForGrant(grant);
				if (!live) {
					next.release();
					return;
				}
				source = next;
				setLoaded({ hash: blobHash, src: next.src });
			})
			.catch(() => {
				if (live) setLoaded({ hash: blobHash, src: null });
			});
		return () => {
			live = false;
			source?.release();
		};
	}, [blobHash]);
	if (!blobHash) return inlineSrc;
	return loaded?.hash === blobHash ? loaded.src : null;
}

function ResultImageTile({ img, index, path, literalPaths }: { img: ToolResultImage; index: number; path: string | null; literalPaths: boolean }): ReactNode {
	const src = useToolResultImageSrc(img);
	const [open, setOpen] = useState(false);
	const alt = `tool result ${index + 1}`;
	const title = imageDisplayName(path, index);
	return (
		<>
			<button
				type="button"
				className="tv-img-btn"
				data-context-path={literalPaths ? path ?? undefined : undefined}
				data-context-tool-path={!literalPaths ? path ?? undefined : undefined}
				disabled={!src}
				onClick={() => { if (src) setOpen(true); }}
				aria-label={`Open tool result image ${index + 1}`}
			>
				{src ? (
					<img className="tv-img" src={src} crossOrigin={src.startsWith("data:") ? undefined : "anonymous"} alt={alt} />
				) : (
					<span className="tv-muted">{title}</span>
				)}
			</button>
			{open && src && (
				<Suspense fallback={null}>
					<ResultImageViewer src={src} alt={alt} name={title} path={literalPaths ? path : null} onClose={() => setOpen(false)} />
				</Suspense>
			)}
		</>
	);
}

/** Thumbnails for every image block in a result; click opens full size in the app image viewer. */
export function ResultImages({ result, paths, literalPaths = false }: { result: ToolResultLike | undefined; paths?: readonly (string | null)[]; literalPaths?: boolean }): ReactNode {
	const images = resultImagesOf(result);
	if (images.length === 0) return null;
	return (
		<div className="tv-imgs">
			{images.map((img, i) => (
				<ResultImageTile key={`${i}:${img.data.slice(0, 76)}`} img={img} index={i} path={paths?.[i] ?? null} literalPaths={literalPaths} />
			))}
		</div>
	);
}

/** Callout block. */
export function Note({ tone, children }: { tone?: "err" | "warn" | "ok"; children: ReactNode }): ReactNode {
	if (children == null || children === "" || children === false) return null;
	return <div className={`tv-note${tone ? ` tv-note--${tone}` : ""}`}>{children}</div>;
}

/** Labeled row inside a `.tv-list`. */
export function Row({ k, children }: { k?: ReactNode; children: ReactNode }): ReactNode {
	return (
		<div className="tv-row">
			{k != null && k !== "" && <span className="tv-row-key">{k}</span>}
			<span className="tv-row-val">{children}</span>
		</div>
	);
}

/** Marker for arguments that arrived with the wrong JSON type. */
export function InvalidArg({ what }: { what?: string }): ReactNode {
	return <span className="tv-err-text">[invalid {what ?? "arg"}]</span>;
}

/**
 * Unified-diff-ish block: `+` rows added, `-` rows removed, `@@` hunk headers
 * faint, blank rows render as `…` gaps (non-contiguous regions). Rows keep one
 * line each and scroll sideways together unless `wrap` is set.
 */
export function DiffBlock({ diff, maxLines = 80, wrap = false }: { diff: string; maxLines?: number; wrap?: boolean }): ReactNode {
	const [expanded, setExpanded] = useState(false);
	const lines = useMemo(() => replaceTabs(stripAnsi(diff)).replace(/\n+$/, "").split("\n"), [diff]);
	const collapsible = lines.length > maxLines + 1;
	const shown = collapsible && !expanded ? lines.slice(0, maxLines) : lines;
	return (
		<div className="tv-out">
			<div className={wrap ? "tv-diff tv-diff--wrap" : "tv-diff"}>
				{shown.map((line, i) => {
					let cls = "";
					if (line.trim().length === 0) cls = "--gap";
					else if (line.startsWith("+")) cls = "--add";
					else if (line.startsWith("-")) cls = "--del";
					else if (line.startsWith("@@")) cls = "--hunk";
					return (
						<div key={i} className={`tv-diff-row${cls ? ` tv-diff-row${cls}` : ""}`}>
							{line.trim().length === 0 ? "…" : line}
						</div>
					);
				})}
			</div>
			{collapsible && (
				<button type="button" className="tv-expand" onClick={() => setExpanded(v => !v)}>
					{expanded ? "Collapse output" : `Show ${lines.length - maxLines} more lines`}
				</button>
			)}
		</div>
	);
}

/**
 * Agent id chip. Becomes a drill-down button when the host can open that
 * agent's sub-session; otherwise renders as a plain accent badge.
 */
export function AgentLink({
	id,
	host,
	children,
}: {
	id: string;
	host?: ToolRenderHost;
	children?: ReactNode;
}): ReactNode {
	const clickable = host?.openAgent !== undefined && (host.hasAgent === undefined || host.hasAgent(id));
	if (!clickable) return <Badge tone="accent">{children ?? id}</Badge>;
	return (
		<button type="button" className="tv-badge tv-badge--accent tv-agent-link" onClick={() => host.openAgent?.(id)}>
			{children ?? id}
			<span className="tv-agent-link-arrow" aria-hidden="true">
				{" ↗"}
			</span>
		</button>
	);
}
