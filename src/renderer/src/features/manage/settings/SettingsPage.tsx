/**
 * Settings modal: centered frosted sheet with a grouped section rail, global cross-section + raw
 * cfg:// search, live SWR sync indicator, and explicit X / backdrop / Esc close gestures. Deep links
 * (`openSettings`) choose the section, project and scope (`seq`).
 */
import type { SettingScope } from "@shared/contracts/config";
import { ArrowRight, CaretRight, MagnifyingGlass, X } from "@phosphor-icons/react";
import { motion } from "motion/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type PageProps, type SettingsGroup, type SettingsSectionSpec, settingsSections } from "@/registry/slots";
import { whenLeaving } from "@/state/leaveGuard";
import { type SettingsPageProps } from "@/state/navigation";
import { Button, Chip, cn, duration, EmptyState, SearchInput, Spinner, Switch, useMotionReduced } from "@/ui";
import { focusRing, focusRingInset } from "@/ui/styles";
import { useOmpSyncStatus } from "../swrCache";
import { SectionScope, SourceChip } from "./parts";
import { searchSettings } from "./settingsSearch";
import { useOmpSettings } from "./useOmpSettings";

const GROUPS: readonly SettingsGroup[] = ["app", "agent", "context", "advanced"];

/** Sections that manage a list get the wider content column; the rest are forms. */
const LIST_SECTIONS: Partial<Record<string, true>> = { helpers: true, mcp: true, skills: true, memory: true };

function nestedLayerOpen(): boolean {
	return document.querySelector("[data-radix-popper-content-wrapper], [role=dialog][data-state=open]:not([data-settings-modal])") !== null;
}

function focusableElements(container: HTMLElement): HTMLElement[] {
	const nodes = container.querySelectorAll<HTMLElement>(
		'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
	);
	return [...nodes].filter(
		element =>
			!element.closest("[inert], [hidden], .hidden, [aria-hidden='true']") &&
			element.style.display !== "none" &&
			element.style.visibility !== "hidden" &&
			!element.hasAttribute("disabled") &&
			element.tabIndex >= 0,
	);
}

interface PageState {
	section: string;
	projectPath: string | null;
	/** "project" only while there is a project to edit. */
	scope: SettingScope;
	sectionProps: unknown;
	/** `seq` of the deep link these values came from. */
	link: number;
}

function fromLink(props: Partial<SettingsPageProps> | undefined, link: number): PageState {
	const projectPath = props?.projectPath ?? null;
	return {
		section: props?.section ?? "general",
		projectPath,
		scope: projectPath && props?.scope === "project" ? "project" : "global",
		sectionProps: props?.sectionProps,
		link,
	};
}

export function SettingsPage({ props, seq, close }: PageProps<SettingsPageProps | undefined>) {
	const { t } = useTranslation("manage");
	const { t: tAny } = useTranslation();
	const sections = settingsSections.use();
	const [state, setState] = useState(() => fromLink(props, seq));
	const [query, setQuery] = useState("");
	const searchRef = useRef<HTMLInputElement>(null);
	const scrollerRef = useRef<HTMLDivElement>(null);
	const modalRef = useRef<HTMLDivElement>(null);
	const reduced = useMotionReduced();

	const omp = useOmpSettings(state.projectPath, state.scope);
	const syncStatus = useOmpSyncStatus();

	// Restore focus to the triggering element when the modal closes, if focus stayed in the modal or dropped to body.
	useEffect(() => {
		const prior = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		return () => {
			if (!prior) return;
			queueMicrotask(() => {
				const active = document.activeElement;
				const lost = active === null || active === document.body || active === document.documentElement;
				if (lost && prior.isConnected && !prior.closest("[inert]")) {
					prior.focus();
				}
			});
		};
	}, []);

	// Close on Escape even when focus temporarily dropped to document.body outside the modal container.
	useEffect(() => {
		const onWindowKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || nestedLayerOpen()) return;
			if (modalRef.current && event.target instanceof Node && modalRef.current.contains(event.target)) return;
			event.preventDefault();
			close();
		};
		window.addEventListener("keydown", onWindowKeyDown);
		return () => window.removeEventListener("keydown", onWindowKeyDown);
	}, [close]);

	// A new deep link (`seq`) replaces everything; opening it already asked about unsaved edits.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `seq` changes with every link; `props` belongs to it.
	useEffect(() => {
		setState(fromLink(props, seq));
		setQuery("");
	}, [seq]);

	const current = sections.find(spec => spec.id === state.section) ?? sections[0];
	const sectionMap = useMemo(() => new Map<string, SettingsSectionSpec>(sections.map(spec => [spec.id, spec])), [sections]);

	const groups = useMemo(
		() =>
			GROUPS.map(group => ({
				id: group,
				label: t(`settings.groups.${group}`),
				items: sections.filter(spec => spec.group === group),
			})).filter(group => group.items.length > 0),
		[sections, t],
	);

	const jumpToSection = (section: string, sectionProps?: unknown) => {
		const alreadyThere = section === current?.id && sectionProps === undefined;
		if (alreadyThere) {
			setQuery("");
			return;
		}
		void whenLeaving(() => {
			setQuery("");
			setState(prev => ({ ...prev, section, sectionProps }));
		});
	};

	const setScope = (scope: SettingScope) => {
		if (scope === state.scope) return;
		void whenLeaving(() => setState(prev => ({ ...prev, scope: prev.projectPath ? scope : "global" })));
	};

	const widthClass = current && LIST_SECTIONS[current.id] ? "max-w-230" : "max-w-170";
	const Section = current?.component;
	const sectionKey = `${current?.id ?? ""}:${state.link}:${state.projectPath ?? ""}`;
	const trimmedQuery = query.trim();
	const searching = trimmedQuery.length > 0;
	const rawSettings = omp.snapshot.data?.settings ?? [];
	const searchHits = useMemo(() => (searching ? searchSettings(trimmedQuery, rawSettings) : []), [searching, trimmedQuery, rawSettings]);

	useEffect(() => {
		if (searching) return;
		const scroller = scrollerRef.current;
		if (!scroller) return;
		scroller.scrollTop = 0;
		const active = document.activeElement;
		if (active === searchRef.current) return;
		const title = () => scroller.querySelector<HTMLElement>("[data-page-title]");
		const now = title();
		if (now) {
			now.focus({ preventScroll: true });
			return;
		}
		if (modalRef.current && !modalRef.current.contains(document.activeElement)) {
			modalRef.current.focus({ preventScroll: true });
		}
		const before = document.activeElement;
		const observer = new MutationObserver(() => {
			const late = title();
			if (!late && document.activeElement === before) return;
			observer.disconnect();
			if (late && document.activeElement === before) late.focus({ preventScroll: true });
		});
		observer.observe(scroller, { childList: true, subtree: true });
		return () => observer.disconnect();
	}, [sectionKey, searching]);

	const modalLabel = t("settings.title");
	const currentTitle = current ? tAny(current.title) : modalLabel;

	return (
		<div
			data-close-settings-backdrop
			onClick={event => {
				if (event.target === event.currentTarget) close();
			}}
			className="vo-frost-modal flex h-full w-full items-center justify-center bg-backdrop p-4 sm:p-5"
		>
			<motion.div
				ref={modalRef}
				data-settings-modal
				data-state="open"
				role="dialog"
				aria-modal="true"
				aria-label={modalLabel}
				tabIndex={-1}
				initial={reduced ? false : { opacity: 0, scale: 0.97, y: 6 }}
				animate={{ opacity: 1, scale: 1, y: 0 }}
				transition={{ duration: reduced ? 0.01 : duration.base, ease: [0.22, 1, 0.36, 1] }}
				onKeyDown={event => {
					if (event.key === "Tab" && !event.defaultPrevented && !nestedLayerOpen() && modalRef.current) {
						const items = focusableElements(modalRef.current);
						const first = items[0];
						const last = items[items.length - 1];
						if (!first || !last) {
							event.preventDefault();
							modalRef.current.focus();
							return;
						}
						const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
						const index = active ? items.indexOf(active) : -1;
						if (index === -1) {
							if (!active || active === modalRef.current || !modalRef.current.contains(active)) {
								event.preventDefault();
								(event.shiftKey ? last : first).focus();
							} else if (event.shiftKey) {
								const hasPrevious = items.some(item => Boolean(item.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING));
								if (!hasPrevious) {
									event.preventDefault();
									last.focus();
								}
							} else {
								const hasNext = items.some(item => Boolean(active.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING));
								if (!hasNext) {
									event.preventDefault();
									first.focus();
								}
							}
						} else if (event.shiftKey) {
							if (index === 0) {
								event.preventDefault();
								last.focus();
							}
						} else if (index >= items.length - 1) {
							event.preventDefault();
							first.focus();
						}
						return;
					}
					if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
					if (nestedLayerOpen()) return;
					const target = event.target instanceof HTMLElement ? event.target : null;
					if (target && target !== searchRef.current && (target.isContentEditable || target.closest("input, textarea, select") !== null)) {
						return;
					}
					if (target === searchRef.current && query) return;
					event.preventDefault();
					event.stopPropagation();
					close();
				}}
				className="flex h-[min(86vh,720px)] w-full max-w-[960px] overflow-hidden rounded-frame border border-border-strong bg-canvas text-fg shadow-(--shadow-overlay) outline-none"
			>
				<aside className="flex w-[min(15rem,256px)] shrink-0 flex-col gap-3 border-r border-border bg-panel p-3.5">
					<SearchInput
						ref={searchRef}
						size="md"
						value={query}
						onValueChange={setQuery}
						placeholder={t("settings.searchPlaceholder")}
						aria-label={t("settings.searchLabel")}
					/>
					<nav aria-label={t("settings.railLabel")} className="min-h-0 flex-1 space-y-3.5 overflow-y-auto pr-0.5">
						{groups.map(group => (
							<div key={group.id}>
								<div className="px-2 pb-1 text-xs font-semibold text-fg-faint">{group.label}</div>
								<div className="space-y-0.5">
									{group.items.map(spec => {
										const Icon = spec.icon;
										const active = !searching && current?.id === spec.id;
										return (
											<button
												key={spec.id}
												type="button"
												data-settings-section={spec.id}
												aria-current={active ? "page" : undefined}
												onClick={() => jumpToSection(spec.id)}
												className={cn(
													"flex h-9 w-full items-center gap-2.5 rounded-md px-2 text-left text-md transition-colors duration-(--dur-fast)",
													active ? "bg-accent-muted font-medium text-fg" : "text-fg-muted hover:bg-hover hover:text-fg",
													focusRingInset,
												)}
											>
												<span
													className={cn(
														"inline-flex size-6 shrink-0 items-center justify-center rounded-sm transition-colors duration-(--dur-fast)",
														active ? "bg-accent text-accent-fg" : "bg-inset text-fg-muted",
													)}
												>
													<Icon className="size-3.5" aria-hidden />
												</span>
												<span className="min-w-0 flex-1 truncate">{tAny(spec.title)}</span>
											</button>
										);
									})}
								</div>
							</div>
						))}
					</nav>
				</aside>

				<div className="flex min-w-0 flex-1 flex-col bg-canvas">
					<header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border bg-sheet/95 px-5">
						<div className="flex min-w-0 items-center gap-1.5 text-sm">
							<span className="font-medium text-fg-muted">{modalLabel}</span>
							<CaretRight className="size-3.5 shrink-0 text-fg-faint" aria-hidden />
							<span className="truncate font-semibold text-fg">{searching ? t("settings.searchTitle") : currentTitle}</span>
						</div>
						<div className="flex shrink-0 items-center gap-2">
							{syncStatus === "syncing" ? (
								<span role="status" className="inline-flex items-center gap-1.5 rounded-sm bg-inset px-2 py-0.5 text-xs font-medium text-fg-muted">
									<Spinner size={11} />
									{t("settings.sync.syncing")}
								</span>
							) : syncStatus === "error" ? (
								<span role="status" className="inline-flex items-center rounded-sm bg-err-bg px-2 py-0.5 text-xs font-medium text-err">
									{t("settings.sync.error")}
								</span>
							) : (syncStatus === "synced" || omp.snapshot.data !== null) && (
								<span role="status" className="inline-flex items-center rounded-sm bg-ok-bg px-2 py-0.5 text-xs font-medium text-ok">
									{t("settings.sync.synced")}
								</span>
							)}
							<span aria-hidden className="mx-0.5 h-4 w-px bg-border" />
							<button
								type="button"
								data-close-settings
								aria-label={t("common.close")}
								title={`${t("common.close")} (Esc)`}
								onClick={close}
								className={cn(
									"inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-inset text-fg-muted transition-colors duration-(--dur-fast) hover:bg-hover hover:text-fg",
									focusRing,
								)}
							>
								<X className="size-3.5" aria-hidden />
							</button>
						</div>
					</header>

					<div ref={scrollerRef} data-surface="canvas" className="@container/content min-h-0 flex-1 overflow-y-auto">
						<div className={cn("mx-auto w-full px-6 pb-10 pt-5", widthClass)}>
							{searching && (
								<div className="space-y-4">
									<div className="flex flex-wrap items-center justify-between gap-3">
										<div className="flex flex-wrap items-center gap-3">
											<p className="text-sm font-medium text-fg-muted">{t("settings.searchCount", { count: searchHits.length })}</p>
											{state.projectPath && <SectionScope projectPath={state.projectPath} scope={state.scope} setScope={setScope} />}
										</div>
										<Button size="sm" variant="ghost" onClick={() => setQuery("")}>
											{t("settings.clearSearch")}
										</Button>
									</div>
									{searchHits.length === 0 ? (
										<EmptyState icon={<MagnifyingGlass />} title={t("settings.searchEmpty")} />
									) : (
										<div className="divide-y divide-border rounded-lg border border-border bg-panel">
											{searchHits.map(hit => {
												if (hit.kind === "item") {
													const targetSpec = sectionMap.get(hit.item.sectionId);
													const sectionTitle = targetSpec ? tAny(targetSpec.title) : hit.item.sectionId;
													return (
														<div key={hit.item.id} className="flex items-start justify-between gap-4 px-4 py-3">
															<div className="min-w-0 flex-1">
																<div className="flex flex-wrap items-center gap-2">
																	<span className="text-md font-medium text-fg">{hit.item.label}</span>
																	<Chip tone="neutral">{sectionTitle}</Chip>
																</div>
																<p className="mt-1 text-sm text-fg-muted">{hit.item.description}</p>
															</div>
															<Button
																size="sm"
																variant="secondary"
																icon={<ArrowRight />}
																onClick={() => jumpToSection(hit.item.sectionId)}
															>
																{t("settings.openSection", { section: sectionTitle })}
															</Button>
														</div>
													);
												}
												const { setting } = hit;
												return (
													<div key={`raw:${setting.key}`} className="flex items-start justify-between gap-4 px-4 py-3">
														<div className="min-w-0 flex-1">
															<div className="flex flex-wrap items-center gap-2">
																<code className="rounded-sm bg-inset px-1.5 py-0.5 font-mono text-code text-fg">{setting.key}</code>
																<SourceChip source={setting.source} />
															</div>
															{setting.description && <p className="mt-1 text-sm text-fg-muted">{setting.description}</p>}
														</div>
														<div className="flex shrink-0 items-center gap-2">
															{setting.type === "boolean" && !setting.redacted && (
																<Switch
																	aria-label={setting.key}
																	checked={setting.value === true}
																	onCheckedChange={checked => void omp.write(setting.key, checked)}
																/>
															)}
															<Button
																size="sm"
																variant="ghost"
																onClick={() => jumpToSection("advanced", { query: setting.key })}
															>
																{t("settings.openInAdvanced")}
															</Button>
														</div>
													</div>
												);
											})}
										</div>
									)}
								</div>
							)}
							{Section && (
								<div className={cn(searching && "hidden")} inert={searching} aria-hidden={searching || undefined}>
									<Section
										key={sectionKey}
										projectPath={state.projectPath}
										scope={state.scope}
										setScope={setScope}
										props={state.sectionProps}
									/>
								</div>
							)}
						</div>
					</div>
				</div>
			</motion.div>
		</div>
	);
}
