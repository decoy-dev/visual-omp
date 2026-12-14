/**
 * The `@` file picker: a listbox above the composer's text box, driven from the textarea (combobox
 * pattern — focus never leaves the text; arrows move, Enter/Tab picks, Esc closes).
 */
import { FileText } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../ui";
import { menuContent, menuIcon, menuItem, menuItemActive, menuLabel } from "../../ui/styles";
import type { FuzzyMatch } from "./fuzzy";

const CACHE_MS = 30_000;
const MAX_CACHE_ENTRIES = 64;
const DEBOUNCE_MS = 60;

interface CacheEntry {
	at: number;
	files: Promise<string[]>;
	resolved?: string[];
}

const cache = new Map<string, CacheEntry>();

function sameStringList(a: readonly string[] | null, b: readonly string[]): boolean {
	if (!a || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function getCachedEntry(key: string): CacheEntry | null {
	const entry = cache.get(key);
	if (!entry) return null;
	if (Date.now() - entry.at > CACHE_MS) {
		cache.delete(key);
		return null;
	}
	cache.delete(key);
	cache.set(key, entry);
	return entry;
}

function setCachedEntry(key: string, entry: CacheEntry): void {
	cache.delete(key);
	while (cache.size >= MAX_CACHE_ENTRIES) {
		const oldest = cache.keys().next().value;
		if (oldest === undefined) break;
		cache.delete(oldest);
	}
	cache.set(key, entry);
}

/** Bounded project files for `@` mentions, queried and fuzzy-ranked in main without caching full repo lists. */
export function useProjectFiles(projectPath: string, enabled: boolean, query = "", limit = 40): string[] | null {
	const [files, setFiles] = useState<string[] | null>(null);
	const loadedProjectRef = useRef<string | null>(null);
	const sessionOpenRef = useRef(false);
	const lastCompleteRef = useRef<{ projectPath: string; query: string; files: string[]; at: number } | null>(null);
	const activeRef = useRef({ projectPath, enabled, query: "" });
	activeRef.current = { projectPath, enabled, query: query.trim().toLowerCase() };

	useEffect(() => {
		if (loadedProjectRef.current !== projectPath) {
			loadedProjectRef.current = projectPath;
			lastCompleteRef.current = null;
			setFiles(null);
		}
		if (!enabled) {
			sessionOpenRef.current = false;
			return;
		}
		const isInitialOpen = !sessionOpenRef.current;
		sessionOpenRef.current = true;
		const trimmed = query.trim().toLowerCase();
		const cacheKey = `${projectPath}\0${limit}\0${trimmed}`;
		const applyFiles = (next: string[]) => {
			setFiles(prev => (sameStringList(prev, next) ? prev : next));
		};

		const hit = getCachedEntry(cacheKey);
		if (hit) {
			if (hit.resolved !== undefined) {
				applyFiles(hit.resolved);
				return;
			}
			let cancelled = false;
			void hit.files.then(list => {
				if (!cancelled || (list.length < limit && activeRef.current.enabled && activeRef.current.projectPath === projectPath && activeRef.current.query.startsWith(trimmed))) {
					applyFiles(list);
				}
			});
			return () => {
				cancelled = true;
			};
		}

		// When the previous response had fewer than `limit` matches, narrowing a prefix cannot reveal new files.
		const complete = lastCompleteRef.current;
		if (
			complete &&
			complete.projectPath === projectPath &&
			Date.now() - complete.at <= CACHE_MS &&
			complete.files.length < limit &&
			trimmed.startsWith(complete.query)
		) {
			applyFiles(complete.files);
			return;
		}

		let cancelled = false;
		const startFetch = () => {
			let entry = getCachedEntry(cacheKey);
			if (!entry) {
				const request: CacheEntry = {
					at: Date.now(),
					files: window.vomp
						.invoke("fs:files", projectPath, { query: trimmed, limit, mode: "mention" })
						.then(list => {
							request.resolved = list;
							if (list.length < limit) {
								lastCompleteRef.current = { projectPath, query: trimmed, files: list, at: Date.now() };
							}
							return list;
						})
						.catch(() => {
							if (cache.get(cacheKey) === request) cache.delete(cacheKey);
							return [];
						}),
				};
				setCachedEntry(cacheKey, request);
				entry = request;
			}
			void entry.files.then(list => {
				if (!cancelled || (list.length < limit && activeRef.current.enabled && activeRef.current.projectPath === projectPath && activeRef.current.query.startsWith(trimmed))) {
					applyFiles(list);
				}
			});
		};

		if (isInitialOpen) {
			startFetch();
			return () => {
				cancelled = true;
			};
		}
		const timer = setTimeout(startFetch, DEBOUNCE_MS);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [projectPath, enabled, query, limit]);
	return files;
}

function Highlighted({ match }: { match: FuzzyMatch }) {
	const slash = match.path.lastIndexOf("/");
	const hits = new Set(match.positions);
	const render = (from: number, to: number) =>
		[...match.path.slice(from, to)].map((char, offset) => {
			const index = from + offset;
			return hits.has(index) ? (
				<mark key={index} className="bg-transparent font-semibold text-accent">
					{char}
				</mark>
			) : (
				char
			);
		});
	return (
		<>
			<span className="truncate text-fg">{render(slash + 1, match.path.length)}</span>
			{slash > 0 && <span className="min-w-0 truncate text-sm text-fg-faint">{render(0, slash)}</span>}
		</>
	);
}

interface MentionPickerProps {
	id: string;
	matches: FuzzyMatch[] | null;
	active: number;
	onActive(index: number): void;
	onPick(path: string): void;
}

export function MentionPicker({ id, matches, active, onActive, onPick }: MentionPickerProps) {
	const { t } = useTranslation("composer");
	const list = useRef<HTMLUListElement>(null);
	useEffect(() => {
		list.current?.querySelector(`#${CSS.escape(`${id}-${active}`)}`)?.scrollIntoView({ block: "nearest" });
	}, [id, active]);
	return (
		<div data-mention-picker="" className={cn(menuContent, "absolute inset-x-2 bottom-full mb-1.5")}>
			<p className={menuLabel}>{t("mention.header")}</p>
			{matches === null ? (
				<p className="px-row py-3 text-sm text-fg-muted">{t("mention.loading")}</p>
			) : matches.length === 0 ? (
				<p className="px-row py-3 text-sm text-fg-muted">{t("mention.empty")}</p>
			) : (
				<ul ref={list} id={id} role="listbox" aria-label={t("mention.label")} className="max-h-64 overflow-y-auto">
					{matches.map((match, index) => (
						<li
							key={match.path}
							id={`${id}-${index}`}
							role="option"
							aria-selected={index === active}
							onMouseMove={() => index !== active && onActive(index)}
							onMouseDown={event => {
								// Keep focus (and the caret) in the textarea.
								event.preventDefault();
								onPick(match.path);
							}}
							className={cn(menuItem, index === active && menuItemActive)}
						>
							<span className={menuIcon}>
								<FileText aria-hidden />
							</span>
							<Highlighted match={match} />
						</li>
					))}
				</ul>
			)}
		</div>
	);
}
