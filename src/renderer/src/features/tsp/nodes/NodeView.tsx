import type { TspKind, TspMenuItem, TspNode, TspText, TspTone } from "@shared/tsp";
import { shellProps } from "@shared/tsp/shell";
import { readTerminalTheme, type TerminalColors } from "@shared/contracts/native";
import { isHookNode, isKnownAction, menuEntryActions, TSP_ACTIONS, TSP_ROLES } from "@shared/tsp/roles";
import { isKnownRole } from "@shared/tsp/known-roles";
import { HookDialog } from "../interactive/HookDialog";
import { CaretDown, CheckCircle, Circle, Clock, CodeSimple, DotsThree, File, Globe, Image, Info, Minus, Newspaper, Robot, StopCircle, TerminalWindow, Warning, Wrench, X, XCircle } from "@phosphor-icons/react";
import { Fragment, lazy, Suspense, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Markdown } from "../../../transcript/Markdown";
import { DiffBlock } from "../../../tool-render/parts";
import { Button } from "../../../ui/Button";
import { cn } from "../../../ui/cn";
import { Spinner } from "../../../ui/Spinner";
import { toast } from "../../../ui/toast";
import { Menu, MenuCheckboxItem, MenuContent, MenuItem, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuTrigger } from "../../../ui/Menu";
import { ansiRuns } from "../ansi";
import { Choice } from "../interactive/Choice";
import { Forms } from "../interactive/Forms";
import { PushButton } from "../interactive/PushButton";
import { Segmented } from "../../../ui/Segmented";
import { Code } from "./Code";
import { plain } from "../../../state/tsp/labels";
import { rawKey } from "../keys";
import type { NodeContext, NodeProps } from "./context";
import { Live } from "./Live";
import { Table } from "./Table";
import { KeyCombinations } from "../../../ui/KeyCombinations";
import { lazyView, LoadFailedNotice } from "../../../registry/lazy";
import { formatBytes } from "../../projects/format";

const FieldTree = lazy(() => import("../../../tool-render/structured").then(module => ({ default: module.FieldTree })));
function ShellLoading() {
	const { t } = useTranslation("session");
	return <p className="max-h-24 overflow-auto rounded-sm bg-inset p-card text-sm text-fg-muted">{t("common.loading")}</p>;
}
const ShellView = lazyView(() => import("../../shell-visualization/ShellView").then(module => module.ShellView), ShellLoading, LoadFailedNotice);
export const KIND_GROUPS = {
	col: "container", row: "container", card: "container", section: "container", rule: "container", spacer: "container", overlay: "container",
	text: "text", md: "text", doc: "text", code: "text", diff: "text", math: "text", kbd: "text", badge: "text", icon: "text", status: "text", seg: "text",
	list: "choice", item: "choice", picker: "choice", tabs: "choice", checklist: "choice", tree: "choice", table: "choice", kv: "choice", menu: "choice",
	prefs: "form", input: "form", editor: "form", effort: "form", button: "form", buttons: "form",
	spinner: "live", shimmer: "live", elapsed: "live", progress: "live", meter: "live", rate: "live", chart: "live",
	tool: "work", agent: "work", json: "work", shell: "work", image: "media", media: "media", web: "media", attachment: "media", toast: "notice", rows: "fallback", ansi: "fallback", el: "fallback",
} as const satisfies Record<TspKind, string>;
const warned = new Set<string>();
function copyText(node: TspNode): string {
	if (node.k === "text" || node.k === "shimmer") return plain(node.p?.spans ?? node.p?.text);
	if (node.k === "md" || node.k === "doc" || node.k === "code" || node.k === "ansi" || node.k === "math" || node.k === "input" || node.k === "editor") return node.p?.text ?? "";
	return node.c?.map(copyText).filter(Boolean).join(" ") ?? "";
}
function warnOnce(key: string) { if (!warned.has(key)) { warned.add(key); console.warn(`TSP screen fallback: ${key}`); } }
function isMenuSeparator(item: TspMenuItem): boolean {
	return item === "-" || item === "---";
}
function warnMenuActions(items: readonly TspMenuItem[] | undefined): void {
	if (!items) return;
	for (const item of items) {
		if (typeof item === "string") {
			if (!isMenuSeparator(item) && !isKnownAction(item)) warnOnce(`action:${item}`);
			continue;
		}
		if ("header" in item || item.hidden) continue;
		if (item.items?.length) { warnMenuActions(item.items); continue; }
		if (!isKnownAction(item.id)) warnOnce(`action:${item.id}`);
	}
}
const toneClasses: Readonly<Partial<Record<TspTone, string>>> = {
	accent: "text-accent",
	success: "text-ok",
	warning: "text-warn",
	error: "text-err",
	info: "text-info",
	pending: "text-accent",
	muted: "text-fg-muted",
};
function tabIcon(icon: string | undefined, toneClass: string | undefined) {
	if (!icon) return null;
	if (/spin|running|progress|load/i.test(icon)) return <Spinner size={12} tone={toneClass ? "current" : "accent"} className={toneClass} />;
	const Icon = /check|done|success|completed/i.test(icon) ? CheckCircle
		: /fail|error/i.test(icon) ? XCircle
		: /stop|cancel|abort/i.test(icon) ? StopCircle
		: /warn|alert/i.test(icon) ? Warning
		: /agent|robot|task/i.test(icon) ? Robot
		: /term|bash|shell/i.test(icon) ? TerminalWindow
		: /code|eval|python|js/i.test(icon) ? CodeSimple
		: null;
	return Icon ? <Icon className={cn("size-3.5 shrink-0", toneClass)} aria-hidden /> : null;
}
function warnUnsupportedActions(node: TspNode): void {
	const actions = node.p?.actions;
	const declared = Array.isArray(actions)
		? actions.map(action => ("id" in action ? action.id : action.act))
		: [actions?.click, actions?.dblclick, ...menuEntryActions(actions?.menu), ...(actions?.swipe ? Object.values(actions.swipe) : [])];
	for (const action of declared) if (action && !isKnownAction(action)) warnOnce(`action:${action}`);
	if (node.k === "prefs") for (const section of node.p?.sections ?? []) for (const row of section.rows) {
		if (row.control.k === "action" && !isKnownAction(row.control.act)) warnOnce(`action:${row.control.act}`);
	}
	if (node.k === "menu") warnMenuActions(node.p?.items);
	// List items are drawn by Choice rather than recursively mounted as NodeView.
	if (node.k === "list") for (const child of node.c ?? []) if (child.k === "item") {
		if (!isKnownRole(child.p?.role)) warnOnce(`role:${child.p?.role}`);
		warnUnsupportedActions(child);
	}
}
/** Whether a descendant takes its own clicks, such as the option pills inside a folded question of omp 19's ask card. */
function hasOwnControls(node: TspNode): boolean {
	return node.c?.some(child => child.k === "button" || child.k === "menu" || (!Array.isArray(child.p?.actions) && !!child.p?.actions?.click) || hasOwnControls(child)) ?? false;
}
function Fallback({ node, context }: NodeProps) {
	const { t } = useTranslation("palette");
	const [palette, setPalette] = useState<TerminalColors | null>(null);
	useEffect(() => {
		if (!context.hostId) return;
		let live = true;
		let revision = 0;
		const request = ++revision;
		void window.vomp.invoke("native:snapshot", context.hostId).then(snapshot => {
			if (live && revision === request) setPalette(readTerminalTheme(snapshot));
		}).catch(() => undefined);
		const off = window.vomp.on("native:changed", event => {
			if (event.hostId !== context.hostId) return;
			revision++;
			if (live) setPalette(readTerminalTheme(event.snapshot));
		});
		return () => { live = false; off(); };
	}, [context.hostId]);
	const props = node.p as Record<string, unknown> | undefined;
	const content = props?.text ?? props?.spans ?? props?.label ?? props?.title ?? props?.head;
	const readable = typeof content === "string" ? content : Array.isArray(content) ? content.flatMap(span => span && typeof span === "object" && "t" in span && typeof span.t === "string" ? [span.t] : []).join("") : "";
	const text = node.k === "rows" ? node.p?.lines.join("\n") ?? "" : node.k === "ansi" ? node.p?.text ?? "" : readable || t("tsp.unsupportedKind", { kind: node.k });
	// Raw rows/ANSI already belong to omp's key target; browser focus must not add a semantic write.
	const onFocus = node.k === "rows" || node.k === "ansi" ? undefined : () => { if (!context.readOnly) context.send({ ev: "focus", sf: context.sf, id: node.id }); };
	return <div className="space-y-2"><pre tabIndex={0} aria-label={node.p?.aria ?? t("tsp.rawOutput")} style={{ color: palette?.foreground, backgroundColor: palette?.background }} className="overflow-auto whitespace-pre-wrap break-words rounded-sm bg-inset p-card font-mono text-code" onFocus={onFocus} onKeyDown={event => { if (context.readOnly) return; const key = rawKey(event); if (key) { event.preventDefault(); event.stopPropagation(); context.keys(key); } }} onPaste={event => { if (!context.readOnly) { event.preventDefault(); context.keys(event.clipboardData.getData("text")); } }}>{ansiRuns(text, palette?.ansi).map((run, i) => <span key={i} style={run.style}>{run.text}</span>)}</pre>{node.c?.map(child => context.render(child))}</div>;
}
// Swipe-deck z-stack helpers belong only to Tern's drag canvas, not linear screen layout.
const hiddenSwipeRoles: ReadonlySet<string | undefined> = new Set([TSP_ROLES.swipeNext, TSP_ROLES.swipeGone, TSP_ROLES.swipeStamp]);
const colRoleClasses: Readonly<Record<string, string>> = {
	[TSP_ROLES.askCard]: "tsp-ask-card",
	[TSP_ROLES.askOpen]: "tsp-ask-open",
	[TSP_ROLES.swipeDeckContainer]: "tsp-swipe-deck",
	[TSP_ROLES.swipeCard]: "tsp-swipe-card",
	[TSP_ROLES.swipeMedia]: "tsp-swipe-media",
	[TSP_ROLES.swipeCopy]: "tsp-swipe-copy",
	[TSP_ROLES.swipeDone]: "tsp-swipe-done",
	[TSP_ROLES.swipeDoneKeys]: "tsp-swipe-done-keys",
	[TSP_ROLES.btwAside]: "tsp-btw-aside",
	[TSP_ROLES.setupChangedDefault]: "tsp-changed-default",
	[TSP_ROLES.setupChangedDefaultIntro]: "tsp-changed-default-intro",
	[TSP_ROLES.setupChangedDefaultCard]: "tsp-changed-default-card",
};
const rowRoleClasses: Readonly<Record<string, string>> = {
	[TSP_ROLES.askCardHead]: "tsp-ask-head",
	[TSP_ROLES.swipeButtons]: "tsp-swipe-buttons",
	[TSP_ROLES.actions]: "tsp-actions",
	[TSP_ROLES.setupChangedDefaultCards]: "tsp-changed-default-cards",
	[TSP_ROLES.setupChangedDefaultFoot]: "tsp-changed-default-foot",
};
const textRoleClasses: Readonly<Record<string, string>> = {
	[TSP_ROLES.askLegend]: "whitespace-pre-wrap break-words font-semibold",
	[TSP_ROLES.swipeTitle]: "tsp-swipe-title whitespace-pre-wrap break-words",
	[TSP_ROLES.swipePips]: "tsp-swipe-pips",
	[TSP_ROLES.swipeDoneTitle]: "tsp-swipe-done-title whitespace-pre-wrap break-words",
	[TSP_ROLES.swipeDoneTally]: "tsp-swipe-done-tally whitespace-pre-wrap break-words",
	[TSP_ROLES.title]: "text-xl font-semibold tracking-tight text-fg whitespace-pre-wrap break-words",
	[TSP_ROLES.setupChangedDefaultTitle]: "tsp-changed-default-title whitespace-pre-wrap break-words",
	[TSP_ROLES.setupChangedDefaultWhy]: "tsp-changed-default-why whitespace-pre-wrap break-words",
	[TSP_ROLES.setupChangedDefaultTag]: "tsp-changed-default-tag whitespace-pre-wrap break-words",
	[TSP_ROLES.setupChangedDefaultValue]: "tsp-changed-default-value whitespace-pre-wrap break-words",
};
const spanClasses: Readonly<Record<string, string>> = {
	strong: "font-semibold",
	bold: "font-semibold",
	em: "italic",
	italic: "italic",
	underline: "underline",
	strike: "line-through",
	accent: "text-accent",
	muted: "text-fg-muted",
	dim: "text-fg-faint",
	success: "text-ok",
	warning: "text-warn",
	error: "text-err",
	info: "text-info",
	mono: "font-mono",
};
function StyledText({ value }: { value: TspText | undefined }) {
	if (value === undefined) return null;
	if (typeof value === "string") return <>{plain(value)}</>;
	return <>{value.map((span, index) => {
		const tokens = span.s?.split(/\s+/).filter(Boolean) ?? [];
		if (tokens.includes("hide")) return null;
		const text = plain(span.t);
		if (!text) return null;
		const classes = tokens.map(token => spanClasses[token]).filter((cls): cls is string => !!cls);
		if (tokens.includes("code")) return <code key={index} className={cn("tr-inline-code", ...classes)}>{text}</code>;
		if (tokens.includes("mark")) return <mark key={index} className={cn("rounded-sm bg-accent/15 px-1 text-fg", ...classes)}>{text}</mark>;
		if (classes.length === 0) return <Fragment key={index}>{text}</Fragment>;
		return <span key={index} className={classes.join(" ")}>{text}</span>;
	})}</>;
}
function Body({ node, context }: NodeProps) {
	const { t } = useTranslation("palette");
	const role = node.p?.role;
	if (node.k === "overlay") {
		const head = plain(node.p?.head);
		const meta = plain(node.p?.meta);
		const endChild = node.p?.end ? node.c?.find(child => child.id === node.p?.end && !child.p?.hidden) : undefined;
		const bodyChildren = (endChild ? node.c?.filter(child => child.id !== endChild.id) : node.c)?.map(child => context.render(child));
		return (
			<section role="dialog" aria-label={head || node.p?.aria || t("tsp.title")} className="space-y-stack">
				{(meta || endChild) && (
					<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
						{head && <h3 className="m-0 text-md font-semibold">{head}</h3>}
						{meta && <span className="text-sm text-fg-muted">{meta}</span>}
						{endChild && <div className="ml-auto flex shrink-0 items-center">{context.render(endChild)}</div>}
					</div>
				)}
				{bodyChildren}
			</section>
		);
	}
	const children = node.c?.map(child => context.render(child));
	switch (node.k) {
		case "col":
			if (role === TSP_ROLES.setupChangedDefault) {
				return (
					<div
						className="tsp-changed-default"
						onKeyDown={event => {
							if (context.readOnly || event.defaultPrevented || event.repeat || event.key !== "Escape" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
							if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]")) return;
							event.preventDefault();
							event.stopPropagation();
							context.keys("\x1b");
						}}
					>
						{children}
					</div>
				);
			}
			if (role === TSP_ROLES.setupChangedDefaultCard) {
				return <div className="tsp-changed-default-card" data-tone={node.p?.tone}>{children}</div>;
			}
			return <div className={(role && colRoleClasses[role]) ?? "space-y-stack"}>{children}</div>;
		case "row": return <div className={(role && rowRoleClasses[role]) ?? "flex flex-wrap items-center gap-3"}>{children}</div>;
		case "card": case "section": {
			const p = node.p;
			const head = plain(p?.head);
			const meta = node.k === "card" ? plain(node.p?.meta) : "";
			const CardIcon = node.k === "card" && node.p?.icon === "newspaper" ? Newspaper : undefined;
			const iconEl = CardIcon ? <CardIcon className="size-4 shrink-0 text-fg-muted" aria-hidden="true" /> : null;
			if (p?.collapsible) {
				return <details open={!p.collapsed} onToggle={event => { const collapsed = !event.currentTarget.open; if (!context.readOnly && collapsed !== !!p.collapsed) context.send({ ev: "toggle", sf: context.sf, id: node.id, collapsed }); }}><summary className="cursor-pointer py-2 font-semibold">{iconEl ? <span className="inline-flex items-center gap-1.5 align-middle">{iconEl}{head}</span> : head}{meta && <span className={cn("text-sm font-normal text-fg-muted", (head || iconEl) && "ml-2")}>{meta}</span>}</summary><div className="space-y-stack">{children}</div></details>;
			}
			return <section className="tsp-section">{head ? (iconEl || meta ? <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">{iconEl}<h3 className="m-0 text-md font-semibold">{head}</h3>{meta && <span className="text-sm text-fg-muted">{meta}</span>}</div> : <h3 className="font-semibold">{head}</h3>) : meta ? <p className={cn("text-sm text-fg-muted", iconEl && "flex items-center gap-1.5")}>{iconEl}{meta}</p> : iconEl}{children}</section>;
		}
		case "rule": return <div className="flex items-center gap-3 py-2 text-sm text-fg-muted"><hr className="flex-1 border-border" />{plain(node.p?.label)}{node.p?.label && <hr className="flex-1 border-border" />}</div>;
		case "spacer": return <div className={node.p?.size === "lg" ? "h-section" : "h-stack"} />;
		case "text": return <p className={(role && textRoleClasses[role]) ?? "whitespace-pre-wrap break-words"}><StyledText value={node.p?.spans ?? node.p?.text} /></p>;
		case "seg": return <span className="whitespace-pre-wrap"><StyledText value={node.p?.spans} /></span>;
		case "md": case "doc": return <Markdown text={node.p?.text ?? ""} />;
		case "code": return <Code p={node.p} />;
		case "shell": {
			const props = shellProps(node.p);
			if (!props) return <p className="max-h-24 overflow-auto rounded-sm bg-inset p-card text-sm text-fg-muted">{t("tsp.shellUnavailable")}</p>;
			const jobsStep = props.steps === true && (node.p?.role === "omp.jobs.command" || context.role === "omp.overlay.jobs");
			return <ShellView key={`${context.sf}:${node.id}`} props={props} allowReplay={!jobsStep} disabled={context.readOnly} onAction={value => { if (!context.readOnly) context.send({ ev: "action", sf: context.sf, id: node.id, act: "shell-viz", value }); }} />;
		}
		// omp wraps a diff's long lines unless the node says `wrap: false` (omp 18.22.1's git app toggles it).
		case "diff": return <DiffBlock wrap={node.p?.wrap !== false} diff={node.p?.text ?? node.p?.hunks?.flatMap(hunk => [`@@ -${hunk.oldStart} +${hunk.newStart} @@`, ...hunk.lines]).join("\n") ?? ""} />;
		case "math": return <Markdown text={`$$\n${node.p?.text ?? ""}\n$$`} />;
		case "kbd": return node.p?.keys.length ? <KeyCombinations value={[{ t: node.p.keys.join("+"), s: "key" }]} /> : null;
		case "badge": return <span className="rounded-sm bg-inset px-2 py-1 text-xs">{node.p?.text}</span>;
		case "icon": { const name = node.p?.name ?? ""; const Icon = /warn|error/.test(name) ? Warning : /check|done|success/.test(name) ? CheckCircle : /file/.test(name) ? File : /term|console/.test(name) ? TerminalWindow : /minus|minimize/.test(name) ? Minus : Info; return <Icon className="size-4 shrink-0" aria-label={node.p?.aria ?? name} />; }
		case "status": return <div role="status" className="flex flex-wrap items-center gap-3 text-sm text-fg-muted">{children}</div>;
		case "list": case "picker": case "tree": return <Choice node={node} context={context} />;
		case "item": return <div className="py-2"><p>{plain(node.p?.label)}</p>{node.p?.detail && <p className="text-sm text-fg-muted">{plain(node.p.detail)}</p>}{children}</div>;
		case "button": return <PushButton node={node} context={context} />;
		case "buttons": return <div role="group" aria-label={node.p?.label} className="flex flex-wrap items-center gap-2">{children}</div>;
		case "menu": {
			const items = node.p?.items ?? [];
			const disabled = context.readOnly || !!node.p?.disabled;
			const variant = node.p?.trigger === "primary" ? "primary" : node.p?.trigger === "quiet" ? "ghost" : "secondary";
			const renderItems = (list: readonly TspMenuItem[]) => {
				const rendered = [];
				for (let index = 0; index < list.length; index++) {
					const item = list[index]!;
					if (typeof item === "string") {
						if (isMenuSeparator(item)) { rendered.push(<MenuSeparator key={`sep-${index}`} />); continue; }
						const known = isKnownAction(item);
						rendered.push(<MenuItem key={`${index}:${item}`} disabled={context.readOnly || !known} onSelect={() => context.send({ ev: "action", sf: context.sf, id: node.id, act: item })}>{item}</MenuItem>);
						continue;
					}
					if ("header" in item) { rendered.push(<MenuLabel key={`hdr-${index}`}>{item.header}</MenuLabel>); continue; }
					if (item.hidden) continue;
					if (item.radio) {
						const groupName = item.radio;
						const groupItems = [item];
						while (index + 1 < list.length) {
							const next = list[index + 1]!;
							if (typeof next === "string" || "header" in next || next.radio !== groupName) break;
							if (!next.hidden) groupItems.push(next);
							index++;
						}
						if (groupItems.length === 0) continue;
						const activeValue = groupItems.find(entry => entry.checked)?.id ?? "";
						rendered.push(
							<MenuRadioGroup key={`radio-${groupName}-${index}`} value={activeValue}>
								{groupItems.map(entry => {
									const known = isKnownAction(entry.id);
									const itemDisabled = context.readOnly || !!entry.disabled || !known;
									const shortcut = typeof entry.keys === "string" ? entry.keys : entry.keys?.join("+");
									// A radio row's action carries its new checked state, which is always true once chosen (wire `tsp.ts`, `ev: "action"`).
									return <MenuRadioItem key={entry.id} value={entry.id} disabled={itemDisabled} shortcut={shortcut} description={entry.detail} onSelect={() => context.send({ ev: "action", sf: context.sf, id: node.id, act: entry.id, checked: true })}>{entry.label ?? entry.id}</MenuRadioItem>;
								})}
							</MenuRadioGroup>,
						);
						continue;
					}
					const known = isKnownAction(item.id);
					const itemDisabled = context.readOnly || !!item.disabled || !known;
					const shortcut = typeof item.keys === "string" ? item.keys : item.keys?.join("+");
					if (typeof item.checked === "boolean") {
						rendered.push(<MenuCheckboxItem key={item.id} checked={item.checked} disabled={itemDisabled} shortcut={shortcut} onCheckedChange={() => context.send({ ev: "action", sf: context.sf, id: node.id, act: item.id, checked: !item.checked })}>{item.label ?? item.id}</MenuCheckboxItem>);
						continue;
					}
					rendered.push(<MenuItem key={item.id} danger={item.danger} disabled={itemDisabled} shortcut={shortcut} onSelect={() => context.send({ ev: "action", sf: context.sf, id: node.id, act: item.id })}>{item.label ?? item.id}</MenuItem>);
				}
				return rendered;
			};
			return (
				<Menu>
					<MenuTrigger asChild>
						<Button size="sm" variant={variant} disabled={disabled} aria-label={node.p?.aria ?? node.p?.text ?? t("tsp.choices")} title={typeof node.p?.disabled === "string" ? node.p.disabled : undefined}>
							{node.p?.text ?? <DotsThree aria-hidden className="size-4" />}
							{node.p?.caret && <CaretDown aria-hidden className="size-3.5" />}
						</Button>
					</MenuTrigger>
					<MenuContent align={node.p?.align === "end" ? "end" : "start"}>{renderItems(items)}</MenuContent>
				</Menu>
			);
		}
		case "tabs": {
			const items = node.p?.items ?? [];
			const hasClose = items.some(item => typeof item.close === "string" && item.close.length > 0);
			if (node.p?.variant === "segmented" && !hasClose) return <Segmented aria-label={node.p.aria ?? t("tsp.choices")} value={node.p.active ?? ""} options={items.map(item => ({ value: item.id, label: plain(item.label) }))} disabled={context.readOnly} onValueChange={item => context.send({ ev: "select", sf: context.sf, id: node.id, item })} className="max-w-full flex-wrap" />;
			return <div role="tablist" aria-label={node.p?.aria ?? t("tsp.choices")} className="flex flex-wrap gap-2">{items.map(item => {
				const active = node.p?.active === item.id;
				const toneClass = item.tone ? toneClasses[item.tone] : undefined;
				const icon = tabIcon(item.icon, toneClass);
				const tabContent = <>
					{icon}
					<span>{plain(item.label)}</span>
					{item.badge && <span className="text-xs text-fg-muted">{item.badge}</span>}
				</>;
				if (!item.close) {
					return <button type="button" className={cn("tsp-tab inline-flex items-center gap-1.5", !active && toneClass)} key={item.id} role="tab" aria-selected={active} aria-label={item.aria} title={item.title} disabled={context.readOnly} onClick={() => context.send({ ev: "select", sf: context.sf, id: node.id, item: item.id })}>{tabContent}</button>;
				}
				return <span key={item.id} className="tsp-tab-wrap inline-flex items-center" data-tab-active={active ? "true" : undefined}>
					<button type="button" className={cn("tsp-tab tsp-tab-main inline-flex items-center gap-1.5", !active && toneClass)} role="tab" aria-selected={active} aria-label={item.aria} title={item.title} disabled={context.readOnly} onClick={() => context.send({ ev: "select", sf: context.sf, id: node.id, item: item.id })}>{tabContent}</button>
					<button type="button" aria-label={item.close} title={item.close} disabled={context.readOnly} onClick={() => context.send({ ev: "action", sf: context.sf, id: node.id, act: TSP_ACTIONS.closeTab, value: item.id })} className="inline-flex size-5 items-center justify-center rounded-sm text-fg-muted transition-colors duration-(--dur-fast) hover:bg-hover hover:text-fg disabled:opacity-50"><X className="size-3" aria-hidden /></button>
				</span>;
			})}</div>;
		}
		case "kv": return <dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-x-4 gap-y-2">{node.p?.items.map((item, index) => <div key={index} className="contents"><dt className="text-fg-muted">{plain(item.k)}</dt><dd className="break-words">{plain(item.v)}</dd></div>)}</dl>;
		case "table": return <Table p={node.p} />;
		case "checklist": return <div className="space-y-stack">{node.p?.phases.map(phase => <section key={phase.id}><h4 className="font-semibold">{plain(phase.title)}</h4><ul>{phase.items.map(item => <li className="flex items-start gap-2 py-1" key={item.id}>{item.status === "done" ? <CheckCircle aria-label={item.status} className="mt-0.5 size-4 text-ok" /> : <Circle aria-label={item.status} className="mt-0.5 size-4 text-fg-muted" />}<span>{plain(item.text)}{item.note && <span className="block text-sm text-fg-muted">{plain(item.note)}</span>}</span></li>)}</ul></section>)}</div>;
		case "prefs": case "input": case "editor": case "effort": return <Forms node={node} context={context} />;
		case "spinner": case "shimmer": case "elapsed": case "progress": case "meter": case "rate": case "chart": return <Live node={node} context={context} />;
		case "tool": {
			const expired = node.p?.expired === true;
			const ToolGlyph = node.p?.name === "wait" ? Clock : Wrench;
			return <section className="space-y-2 py-2"><h4 className={cn("font-semibold", expired && "flex items-center gap-1.5 line-through text-fg-muted opacity-75")}>{expired && <span data-tsp-tool-expired="" className="relative inline-flex size-4 shrink-0 items-center justify-center" aria-hidden><ToolGlyph className="size-4" /><svg viewBox="0 0 16 16" aria-hidden="true" className="pointer-events-none absolute inset-0 size-4"><line x1="2" y1="14" x2="14" y2="2" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" /></svg></span>}{plain(node.p?.title) || node.p?.name}</h4>{node.p?.target && <p className="break-words font-mono text-code">{plain(node.p.target)}</p>}{node.p?.status && <p className="text-sm text-fg-muted">{node.p.status}</p>}{children}</section>;
		}
		case "agent": return <section className="space-y-2 py-2"><h4 className="font-semibold">{node.p?.name}</h4><p>{plain(node.p?.task)}</p><p className="text-sm text-fg-muted">{node.p?.status}{node.p?.model && ` · ${node.p.model}`}</p>{children}</section>;
		case "json": return <Suspense fallback={<pre className="font-mono text-code">{JSON.stringify(node.p?.value, null, 2)}</pre>}><FieldTree value={node.p?.value} /></Suspense>;
		case "image": case "media": return <div className="flex items-center gap-3 rounded-sm bg-inset p-card text-fg-muted"><Image aria-hidden className="size-5 shrink-0" /><span>{node.k === "image" ? node.p?.alt ?? t("tsp.image") : node.p?.path}<span className="block text-sm">{t("tsp.mediaUnavailable")}</span></span></div>;
		case "attachment": {
			const p = node.p;
			const name = p?.name ?? "";
			const dot = name.lastIndexOf(".");
			const derivedExt = dot > 0 && dot < name.length - 1 ? name.slice(dot + 1) : p?.mime?.split("/")[1];
			const ext = (p?.ext ?? derivedExt)?.trim().toUpperCase() || null;
			const size = typeof p?.size === "number" && Number.isFinite(p.size) && p.size >= 0 ? formatBytes(p.size) : null;
			const busy = p?.state === "uploading" || p?.state === "processing";
			const detail = p?.state === "error" && p.error ? p.error : p?.meta ?? [ext, size].filter(Boolean).join(" · ");
			const progress = busy && typeof p?.progress === "number" && Number.isFinite(p.progress) ? Math.max(0, Math.min(1, p.progress)) : null;
			const safeHref = (() => {
				if (!p?.href) return null;
				try {
					const parsed = new URL(p.href);
					return parsed.protocol === "https:" || parsed.protocol === "http:" ? p.href : null;
				} catch {
					return null;
				}
			})();
			const openTarget = safeHref ?? (p?.path ? p.path : null);
			const openAttachment = () => {
				if (safeHref) {
					void window.vomp.invoke("app:openExternal", safeHref).catch((error: unknown) => toast({ tone: "err", message: t("tsp.openAction"), description: error instanceof Error ? error.message : String(error) }));
					return;
				}
				if (p?.path) {
					void window.vomp.invoke("app:openFile", p.path).catch((error: unknown) => toast({ tone: "err", message: t("tsp.openAction"), description: error instanceof Error ? error.message : String(error) }));
				}
			};
			const body = (
				<>
					<File aria-hidden className="size-4 shrink-0 text-fg-muted" />
					<div className="min-w-0 flex-1">
						<span className="block truncate font-medium text-fg">{name}</span>
						{detail && <span className={cn("block truncate text-xs tabular-nums", p?.state === "error" ? "text-err" : "text-fg-muted")}>{detail}</span>}
						{progress !== null && (
							<div className="mt-1 h-0.5 w-full overflow-hidden rounded-full bg-border">
								<div className="h-full bg-accent" style={{ width: `${Math.round(progress * 100)}%` }} />
							</div>
						)}
					</div>
				</>
			);
			return (
				<div
					data-context-path={p?.path}
					data-context-url={safeHref ?? undefined}
					title={p?.path ?? safeHref ?? name}
					className={cn(
						"flex min-w-0 max-w-full items-center gap-2 rounded-md border bg-inset px-2 py-1.5 text-sm",
						p?.state === "error" ? "border-err" : "border-border",
					)}
				>
					{openTarget ? (
						<button
							type="button"
							aria-label={t("tsp.openAttachment", { name: name || openTarget })}
							onClick={openAttachment}
							className="flex min-w-0 flex-1 items-center gap-2.5 rounded-sm px-0.5 text-left outline-none transition-colors duration-(--dur-fast) hover:text-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
						>
							{body}
						</button>
					) : (
						<div className="flex min-w-0 flex-1 items-center gap-2.5 px-0.5">{body}</div>
					)}
					{((Array.isArray(p?.actions) && p.actions.length > 0) || p?.removable) && (
						<div className="flex shrink-0 items-center gap-1">
							{Array.isArray(p?.actions) && p.actions.map(action => {
								const known = isKnownAction(action.act);
								const label = action.title ?? (action.act ? `${action.act[0]!.toUpperCase()}${action.act.slice(1)}` : t("tsp.unavailableAction"));
								return (
									<Button
										key={action.act}
										size="sm"
										variant="ghost"
										disabled={context.readOnly || !known}
										title={known ? label : t("tsp.unsupportedAction", { action: action.act })}
										onClick={() => context.send({ ev: "action", sf: context.sf, id: node.id, act: action.act })}
									>
										{label}
									</Button>
								);
							})}
							{p?.removable && (
								<Button
									size="sm"
									variant="ghost"
									aria-label={t("tsp.removeAction")}
									title={t("tsp.removeAction")}
									className="size-6 px-0"
									disabled={context.readOnly}
									onClick={() => context.send({ ev: "action", sf: context.sf, id: node.id, act: TSP_ACTIONS.remove })}
								>
									<X aria-hidden className="size-3.5" />
								</Button>
							)}
						</div>
					)}
				</div>
			);
		}
		case "web": return <div className="flex items-center gap-3 rounded-sm bg-inset p-card text-fg-muted"><Globe aria-hidden className="size-5 shrink-0" /><span>{node.p?.title ?? node.p?.url}<span className="block text-sm">{t("tsp.mediaUnavailable")}</span></span></div>;
		case "toast": return <p role="status" className="flex items-start gap-2 text-sm"><Info aria-hidden className="mt-0.5 size-4 shrink-0" /><span>{node.p?.text}{node.p?.sub && <span className="block text-fg-muted">{node.p.sub}</span>}</span></p>;
		case "rows": case "ansi": case "el": return <Fallback node={node} context={context} />;
		default: warnOnce(`kind:${(node as TspNode).k}`); return <Fallback node={node} context={context} />;
	}
}
function ChangedDefaultCard({
	node,
	context,
	readOnly,
	activate,
	dblclick,
}: {
	node: TspNode;
	context: NodeContext;
	readOnly: boolean;
	activate: () => void;
	dblclick?: string;
}) {
	const spacePressedRef = useRef(false);
	const picked = node.p?.tone === "accent";
	const canDblClick = !!dblclick && isKnownAction(dblclick);
	return (
		<div
			role="button"
			tabIndex={readOnly ? -1 : 0}
			aria-pressed={picked}
			aria-disabled={readOnly || undefined}
			data-tsp-kind={node.k}
			data-tsp-id={node.id}
			data-tsp-role={node.p?.role}
			data-tone={node.p?.tone}
			className={cn("tsp-changed-default-card min-w-0", readOnly && "tsp-changed-default-card-disabled")}
			onClick={() => {
				if (!readOnly) activate();
			}}
			onDoubleClick={() => {
				if (!readOnly && canDblClick && dblclick) {
					context.send({ ev: "action", sf: context.sf, id: node.id, act: dblclick });
				}
			}}
			onBlur={() => {
				spacePressedRef.current = false;
			}}
			onKeyDown={event => {
				if (readOnly || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
				if (event.key === "Escape" && !event.repeat && !event.shiftKey) {
					if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]")) return;
					event.preventDefault();
					event.stopPropagation();
					context.keys("\x1b");
					return;
				}
				if (event.target !== event.currentTarget || event.shiftKey) return;
				if (event.key === "Enter" && !event.repeat) {
					event.preventDefault();
					event.stopPropagation();
					if (picked && canDblClick && dblclick) {
						context.send({ ev: "action", sf: context.sf, id: node.id, act: dblclick });
					} else {
						activate();
					}
					return;
				}
				if (event.key === " " || event.key === "Spacebar") {
					event.preventDefault();
					event.stopPropagation();
					if (!event.repeat) spacePressedRef.current = true;
				}
			}}
			onKeyUp={event => {
				if (readOnly || event.defaultPrevented || event.target !== event.currentTarget || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
				if (event.key === " " || event.key === "Spacebar") {
					if (!spacePressedRef.current) return;
					spacePressedRef.current = false;
					event.preventDefault();
					event.stopPropagation();
					activate();
				}
			}}
		>
			{node.c?.map(child => context.render(child))}
		</div>
	);
}
export function NodeView({ node, context }: NodeProps) {
	const { t } = useTranslation("palette");
	// HookDialog supplies a scoped context on the recursive render.
	if (node.p?.hidden || hiddenSwipeRoles.has(node.p?.role)) return null;
	if (!isKnownRole(node.p?.role)) warnOnce(`role:${node.p?.role}`);
	const hook = isHookNode(node);
	if (hook && context.hook?.id !== node.id) return <HookDialog node={node} context={context} renderNode={NodeView} />;
	const role = node.p?.role ?? context.role;
	const inSwipeButtons = node.p?.role === TSP_ROLES.swipeButtons || context.inSwipeButtons;
	const actions = node.p?.actions;
	warnUnsupportedActions(node);
	const readOnly = context.readOnly;
	const childContext: NodeContext = { ...context, role, inSwipeButtons, readOnly, render: (child, ro = readOnly) => <NodeView key={child.id} node={child} context={{ ...context, role, inSwipeButtons, readOnly: ro }} /> };
	const click = !Array.isArray(actions) ? actions?.click : undefined;
	const dblclick = !Array.isArray(actions) ? actions?.dblclick : undefined;
	const unsupportedClick = !!click && !isKnownAction(click);
	const content = <Body node={node} context={childContext} />;
	const actionable = click && !["button", "buttons", "menu", "list", "picker", "tree", "item", "tool", "agent", "json", "shell", "attachment"].includes(node.k);
	// omp's working row repeats its Esc hint as a click that interrupts the reply; the app's Stop button does that, so
	// the hint stays text instead of gaining an unavailable button.
	if (actionable && unsupportedClick && role === TSP_ROLES.workingStop) return <div data-tsp-kind={node.k} data-tsp-id={node.id} data-tsp-role={node.p?.role} className="min-w-0">{content}</div>;
	if (actionable && unsupportedClick) return <div data-tsp-kind={node.k} data-tsp-id={node.id} data-tsp-role={node.p?.role} className="min-w-0 space-y-stack">{content}<Button variant="secondary" disabled title={t("tsp.unsupportedAction", { action: click })}>{t("tsp.unavailableAction")}</Button></div>;
	const activate = () => {
		if (click === TSP_ACTIONS.copy) void navigator.clipboard.writeText(copyText(node));
		else if (click === "toggle") context.send({ ev: "toggle", sf: context.sf, id: node.id, collapsed: node.k === "card" || node.k === "section" ? !node.p?.collapsed : true });
		else if (click) context.send({ ev: "action", sf: context.sf, id: node.id, act: click });
	};
	// omp 19's folded question: its head and the button that opens it share one line, and its summary (option pills or
	// the answer) follows, so the fold's click never wraps the pills or the answer text.
	if (actionable && role === TSP_ROLES.askFold) {
		const [head, ...summary] = node.c ?? [];
		return <div data-tsp-kind={node.k} data-tsp-id={node.id} data-tsp-role={node.p?.role} className="tsp-ask-fold min-w-0">
			<div className="tsp-ask-fold-head"><div className="min-w-0">{head && childContext.render(head)}</div><Button size="sm" variant="ghost" disabled={readOnly} onClick={activate}>{node.p?.title ?? t("tsp.openAction")}</Button></div>
			{summary.map(child => childContext.render(child))}
		</div>;
	}
	const isChangedDefaultCard = node.p?.role === TSP_ROLES.setupChangedDefaultCard;
	if (actionable && isChangedDefaultCard && !hasOwnControls(node)) {
		return <ChangedDefaultCard node={node} context={childContext} readOnly={readOnly} activate={activate} dblclick={dblclick} />;
	}
	// A button inside a button would send both clicks and hide the inner one from assistive technology, so a container
	// with its own controls keeps them and offers its click as a separate button named by omp's title.
	if (actionable && hasOwnControls(node)) return <div data-tsp-kind={node.k} data-tsp-id={node.id} data-tsp-role={node.p?.role} className="min-w-0 space-y-stack">{content}<Button size="sm" variant="secondary" disabled={readOnly} onClick={activate}>{node.p?.title ?? t("tsp.openAction")}</Button></div>;
	return <div data-tsp-kind={node.k} data-tsp-id={node.id} data-tsp-role={node.p?.role} className="min-w-0">{actionable ? <Button variant="secondary" disabled={readOnly} onClick={activate}>{content}</Button> : content}</div>;
}
