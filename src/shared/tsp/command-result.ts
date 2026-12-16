import type { TspNode, TspText } from "../tsp";
import type { TspHostSnapshot } from "../tsp-host";
import { TSP_ROLES } from "./constants";
import { settledCommandPanel } from "./command-panels";

export interface CommandOutcomeSpec {
	/** A controller-owned panel collector survives native questions and retains its settled outcome. */
	panel?: "cleanse";
	success?: RegExp;
	errors?: readonly RegExp[];
	cancelled?: RegExp;
	/** A settled summary section with this completed heading is replicated by collab. */
	compaction?: RegExp;
	/** Status toasts that only restate a successful outcome; they are delivered with it, so no separate notice repeats them. */
	restates?: RegExp;
	/** Treat a new hidden feedback.state node as command completion when omp suppresses the redundant status toast. */
	stateNotice?: boolean;
	quietMs?: number;
	elapsedMs?: number;
}
export interface CommandOutcome {
	status: "success" | "error" | "cancelled";
	lines: string[];
	nodes: { sf: string; id: string; text: string }[];
}

/** BTW starts and submissions are confirmed by their document, never by a quiet editor. */
export const BTW_COMMAND_OUTCOME: CommandOutcomeSpec = {
	errors: [/^(?:Cannot open \/btw history:|Could not save \/btw history:|Cannot inject \/btw prompt:|\/btw prompt not sent|No active model available for \/btw\.|A \/btw (?:question|action) is|This side conversation is unavailable|Wait for the current \/btw)/i],
};
const spans = (value: TspText | undefined): string => typeof value === "string" ? value : value?.filter(span => !span.s?.split(" ").includes("hide")).map(span => span.t).join("") ?? "";
/** Literal omp feedback, excluding icons and presentation properties. */
export function commandNodeText(node: TspNode): string {
	if (node.p?.hidden) return "";
	const own = node.k === "text" ? spans(node.p?.spans ?? node.p?.text)
		: node.k === "md" || node.k === "ansi" || node.k === "toast" ? node.p?.text ?? ""
		: node.k === "section" ? spans(node.p?.head) : "";
	return [own, ...(node.c?.map(commandNodeText) ?? [])].filter(Boolean).join("\n");
}
const matches = (pattern: RegExp, text: string): boolean => new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, "")).test(text);
const isStatusRole = (role?: string): boolean => role === TSP_ROLES.toastStatus || role === TSP_ROLES.noticeInfo || role === TSP_ROLES.noticeSuccess;
function feedback(root: TspNode): TspNode[] {
	if (root.p?.hidden) return [];
	if (isStatusRole(root.p?.role) || root.p?.role === TSP_ROLES.noticeError || root.k === "section" && root.p?.role === TSP_ROLES.compaction) return [root];
	return root.c?.flatMap(feedback) ?? [];
}
function hiddenStateNotices(root: TspNode): TspNode[] {
	if (root.k === "col" && root.p?.role === TSP_ROLES.toastStatus && root.p?.hidden) return [root];
	if (root.p?.hidden) return [];
	return root.c?.flatMap(hiddenStateNotices) ?? [];
}
/** Only semantic output changes or a newly settled summary can complete the pinned command. */
export function commandOutcome(before: TspHostSnapshot, after: TspHostSnapshot, spec: CommandOutcomeSpec): CommandOutcome | null {
	if (before.hostId !== after.hostId || before.epoch !== after.epoch || before.generation !== after.generation || !after.negotiated || after.lifecycle !== "live" || after.closing) return null;
	if (spec.panel) {
		for (const surface of after.surfaces) {
			if (surface.closed || surface.suspended || surface.documentGeneration !== after.generation) continue;
			const previous = before.surfaces.find(item => item.open.id === surface.open.id);
			const visit = (node: TspNode): CommandOutcome | null => {
				if (node.p?.hidden) return null;
				if (node.p?.role === TSP_ROLES.cleanse) {
					const panel = settledCommandPanel(node);
					const old = previous ? findPanel(previous.document, node.id) : null;
					if (panel && (!old || JSON.stringify(old) !== JSON.stringify(node))) return {
						status: panel.status === "error" ? "error" : panel.status === "cancelled" ? "cancelled" : "success",
						lines: panel.lines, nodes: [{ sf: surface.open.id, id: node.id, text: commandNodeText(node) }],
					};
				}
				for (const child of node.c ?? []) { const result = visit(child); if (result) return result; }
				return null;
			};
			const result = visit(surface.document);
			if (result) return result;
		}
		return null;
	}
	const candidates: { node: TspNode; sf: string; text: string; completed: boolean }[] = [];
	for (const surface of after.surfaces) {
		if (surface.closed || surface.suspended || surface.documentGeneration !== after.generation) continue;
		const old = before.surfaces.find(item => item.open.id === surface.open.id);
		if (old && surface.sequence <= old.sequence) continue;
		const previous = new Map(old ? feedback(old.document).map(node => [node.id, JSON.stringify([node.k, node.p?.role, commandNodeText(node), node.k === "section" && old.settled.includes(node.id)])]) : []);
		for (const node of feedback(surface.document)) {
			const text = commandNodeText(node);
			const settled = node.k === "section" && surface.settled.includes(node.id);
			if (previous.get(node.id) === JSON.stringify([node.k, node.p?.role, text, settled])) continue;
			const completed = settled && !!spec.compaction && matches(spec.compaction, spans(node.p?.head))
				&& !!node.c?.some(child => child.k === "md" && child.p?.key === "summary" && !!child.p.text?.trim());
			if (text.trim()) candidates.push({ node, sf: surface.open.id, text, completed });
		}
	}
	const errors = candidates.filter(({ node, text }) => node.k !== "section" && spec.errors?.some(pattern => matches(pattern, text)));
	const cancelled = candidates.filter(({ node, text }) => node.k !== "section" && spec.cancelled && matches(spec.cancelled, text));
	const success = candidates.filter(({ node, text, completed }) => completed || isStatusRole(node.p?.role) && spec.success && matches(spec.success, text));
	const selected = (errors.length ? errors : cancelled.length ? cancelled : success).slice(0, 1);
	const restated = !errors.length && !cancelled.length && selected.length && spec.restates
		? candidates.filter(({ node, text }) => isStatusRole(node.p?.role) && matches(spec.restates!, text)) : [];
	if (selected.length) return {
		status: errors.length ? "error" : cancelled.length ? "cancelled" : "success",
		// Collab draws completed summaries. Their text never becomes a second command row.
		lines: selected.filter(({ completed }) => !completed).flatMap(item => item.text.split("\n")),
		nodes: [...selected, ...restated].map(({ node, sf, text }) => ({ sf, id: node.id, text })),
	};
	if (!errors.length && !cancelled.length && spec.stateNotice) {
		const stateChanged = after.surfaces.some(surface => {
			if (surface.closed || surface.suspended || surface.documentGeneration !== after.generation) return false;
			const old = before.surfaces.find(item => item.open.id === surface.open.id);
			if (old && surface.sequence <= old.sequence) return false;
			const previousHidden = new Set(old ? hiddenStateNotices(old.document).map(node => node.id) : []);
			return hiddenStateNotices(surface.document).some(node => !previousHidden.has(node.id));
		});
		if (stateChanged) return { status: "success", lines: [], nodes: [] };
	}
	return spec.quietMs !== undefined && (spec.elapsedMs ?? 0) >= spec.quietMs && after.availability.available
		? { status: "success", lines: [], nodes: [] } : null;
}

function findPanel(node: TspNode, id: string): TspNode | null {
	if (node.id === id) return node;
	for (const child of node.c ?? []) { const found = findPanel(child, id); if (found) return found; }
	return null;
}

// omp 19.5 names compactions by method ("Soft compaction failed", "Snapcompacted") where 19.4 said
// "Compaction failed" and "Snap-compacted". Its themes may put a glyph before the name: toasts add a
// space after it, and summary headings send it as a separate icon span with no space.
const GLYPH = String.raw`(?:[^\s\p{L}\p{N}]+\s*)?`;
const COMPACTION_PENDING = String.raw`(?:Compaction|Server compaction|Snapcompact|Handoff|Soft compaction|Spotlight|Shake|Smolscan)`;
const COMPACTION_DONE = String.raw`(?:(?:Remote|Soft|Snap|Server)-compacted|Handed-off|Server compacted|Snapcompacted|Handed off|Soft compacted|Spotlighted|Spotlit|Shaken|Smolscanned|Compacted)`;
const label = (pattern: string): RegExp => new RegExp(`^${GLYPH}${pattern}`, "iu");
const COMPACT_SPEC: CommandOutcomeSpec = {
	errors: [label(String.raw`${COMPACTION_PENDING} failed:\s*\S`)],
	cancelled: label(String.raw`${COMPACTION_PENDING} cancelled(?:\.|:\s*\S[\s\S]*)?$`),
	compaction: label(String.raw`${COMPACTION_DONE}\b`),
	// omp 19.5 also confirms a finished compaction with a toast of the settled heading.
	restates: label(String.raw`${COMPACTION_DONE}\.?$`),
};
const HANDOFF_SPEC: CommandOutcomeSpec = {
	errors: [label(String.raw`Handoff failed:\s*\S`)],
	cancelled: label(String.raw`Handoff cancelled(?:\.|:\s*\S[\s\S]*)?$`),
	compaction: label(String.raw`Handed[- ]off\b`),
	restates: new RegExp(String.raw`^(?:Session compacted \d+ times?|${GLYPH}Handed[- ]off\.?)$`, "iu"),
};
/** omp 19.5 `/handoff --local` writes a brief to a file and leaves the session as it was. */
const LOCAL_HANDOFF_SPEC: CommandOutcomeSpec = { success: /^Local handoff:\s+\S/, errors: [/^No recorded task to hand off\.?$/] };

/** Pinned command messages are contracts; unrelated failures and cancellations remain notices. */
export function commandOutcomeSpec(line: string): CommandOutcomeSpec | null {
	const command = line.trim().split(/\s+/, 1)[0]?.toLowerCase();
	switch (command) {
		case "/rename": return { success: /^Session renamed to .+\.$/, errors: [/^Rename failed:\s*\S/i, /^Session name cannot be empty\.$/i, /^Could not generate a session title\b/i], stateNotice: true };
		case "/export": return { success: /^Session exported to:\s+\S/, errors: [/^Failed to export session:\s*\S/i] };
		case "/compact": return { ...COMPACT_SPEC };
		case "/handoff": return line.trim().slice("/handoff".length).trim() === "--local" ? { ...LOCAL_HANDOFF_SPEC } : { ...HANDOFF_SPEC };
		case "/cleanse": return { panel: "cleanse" };
		case "/jobs": {
			const target = /^\/jobs\s+kill\s+(\S+)\s*$/i.exec(line.trim())?.[1];
			if (!target) return null;
			const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			return target === "all"
				? { success: /^(?:Cancelled \d+ background jobs?|No running background jobs to cancel)\.$/, quietMs: 1500 }
				: { success: new RegExp(`^Cancelled background job ${escaped}\\.$`), errors: [new RegExp(`^No running background job with id "${escaped}"\\.$`), new RegExp(`^Could not cancel background job ${escaped}\\.$`)], quietMs: 1500 };
		}
		default: return null;
	}
}
