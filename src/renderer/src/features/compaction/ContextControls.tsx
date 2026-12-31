import { ArrowClockwise, ArrowsClockwise, Eraser, Image, Scissors, Sparkle, Trash } from "@phosphor-icons/react";
import { compareSemver } from "@shared/semver";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, toast } from "@/ui";
import { useApp } from "../../state/app";
import type { SessionController } from "../../state/session";
import { markSlashCommandsChanged } from "../session-tools/slashCache";

export type ContextBreakdownCategory =
	| "system"
	| "instruction-files"
	| "skills"
	| "built-in-tools"
	| "custom-tools"
	| "tools"
	| "user-messages"
	| "assistant-messages"
	| "messages"
	| "thinking"
	| "tool-calls"
	| "tool-output"
	| "media"
	| "other";

export interface ContextBreakdownSegment {
	id: ContextBreakdownCategory;
	tokens: number;
	share: number;
}

export interface NormalizedContextBreakdown {
	segments: readonly ContextBreakdownSegment[];
	totalTokens: number;
	contextWindow: number | null;
	freeTokens: number | null;
	autoCompactBufferTokens: number | null;
	thresholdTokens: number | null;
}

const SEGMENT_ORDER: readonly ContextBreakdownCategory[] = [
	"system",
	"instruction-files",
	"skills",
	"built-in-tools",
	"custom-tools",
	"tools",
	"user-messages",
	"assistant-messages",
	"messages",
	"thinking",
	"tool-calls",
	"tool-output",
	"media",
	"other",
];

const SEGMENT_FILLS: Record<ContextBreakdownCategory, string> = {
	system: "var(--accent)",
	"instruction-files": "var(--info)",
	skills: "var(--ok)",
	"built-in-tools": "var(--spectrum-2)",
	"custom-tools": "var(--syn-type)",
	tools: "var(--spectrum-2)",
	"user-messages": "var(--spectrum-3)",
	"assistant-messages": "var(--syn-function)",
	messages: "var(--spectrum-3)",
	thinking: "var(--spectrum-1)",
	"tool-calls": "var(--warn)",
	"tool-output": "var(--syn-operator)",
	media: "var(--fg-muted)",
	other: "var(--border-strong)",
};

/** Breakdown, `/shake`, and `/compact smolscan|spotlight` require omp 19.4.10 or newer. */
export function supportsOmp19410ContextTools(ompVersion: string | null | undefined): boolean {
	return Boolean(ompVersion && compareSemver(ompVersion, "19.4.10") >= 0);
}

/** `/refresh` requires omp 19.7.0 or newer. */
export function supportsOmp1970Refresh(ompVersion: string | null | undefined): boolean {
	return Boolean(ompVersion && compareSemver(ompVersion, "19.7.0") >= 0);
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function finiteNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function firstNumber(record: Record<string, unknown>, keys: readonly string[]): number | null {
	for (const key of keys) {
		const candidate = finiteNumber(record[key]);
		if (candidate !== null) return candidate;
	}
	return null;
}

const EXACT_CATEGORY_MAP = new Map<string, ContextBreakdownCategory>([
	["system-prompt", "system"],
	["systemprompt", "system"],
	["systemcontext", "system"],
	["system-context", "system"],
	["system", "system"],
	["instruction-files", "instruction-files"],
	["instructionfiles", "instruction-files"],
	["skills", "skills"],
	["skill", "skills"],
	["built-in-tools", "built-in-tools"],
	["builtintools", "built-in-tools"],
	["custom-tools", "custom-tools"],
	["customtools", "custom-tools"],
	["systemtools", "tools"],
	["system-tools", "tools"],
	["tools", "tools"],
	["tooldefinitions", "tools"],
	["user-messages", "user-messages"],
	["usermessages", "user-messages"],
	["assistant-messages", "assistant-messages"],
	["assistantmessages", "assistant-messages"],
	["messages", "messages"],
	["conversation", "messages"],
	["history", "messages"],
	["assistant-thinking", "thinking"],
	["assistantthinking", "thinking"],
	["thinking", "thinking"],
	["reasoning", "thinking"],
	["tool-calls", "tool-calls"],
	["toolcalls", "tool-calls"],
	["tool-output", "tool-output"],
	["tooloutput", "tool-output"],
	["media", "media"],
	["images", "media"],
	["attachments", "media"],
	["other", "other"],
]);

function categoryForName(name: string): ContextBreakdownCategory {
	const trimmed = name.trim().toLowerCase();
	const exact = EXACT_CATEGORY_MAP.get(trimmed) ?? EXACT_CATEGORY_MAP.get(trimmed.replace(/[\s_/-]+/g, ""));
	if (exact) return exact;
	if (trimmed.includes("instruction")) return "instruction-files";
	if (trimmed.includes("skill")) return "skills";
	// Check tool before system so legacy `systemTools` maps to tools rather than system.
	if (trimmed.includes("tool")) {
		if (trimmed.includes("call")) return "tool-calls";
		if (trimmed.includes("output") || trimmed.includes("result")) return "tool-output";
		if (trimmed.includes("built")) return "built-in-tools";
		if (trimmed.includes("custom")) return "custom-tools";
		return "tools";
	}
	if (trimmed.includes("think") || trimmed.includes("reason")) return "thinking";
	if (trimmed.includes("media") || trimmed.includes("image") || trimmed.includes("attach")) return "media";
	if (trimmed.includes("user") && (trimmed.includes("message") || trimmed.includes("developer"))) return "user-messages";
	if (trimmed.includes("assistant") && trimmed.includes("message")) return "assistant-messages";
	if (trimmed.includes("system") || trimmed.includes("prompt")) return "system";
	if (trimmed.includes("message") || trimmed.includes("conversation") || trimmed.includes("history")) return "messages";
	return "other";
}

function emptyCounts(): Record<ContextBreakdownCategory, number> {
	return {
		system: 0,
		"instruction-files": 0,
		skills: 0,
		"built-in-tools": 0,
		"custom-tools": 0,
		tools: 0,
		"user-messages": 0,
		"assistant-messages": 0,
		messages: 0,
		thinking: 0,
		"tool-calls": 0,
		"tool-output": 0,
		media: 0,
		other: 0,
	};
}

/** Normalize omp's `getContextBreakdown()` payload into ordered segments, totals, and compaction metadata. */
export function normalizeContextBreakdown(raw: unknown, fallbackWindow: number | null = null): NormalizedContextBreakdown | null {
	const root = asRecord(raw);
	if (!root) return null;
	if ("ok" in root) {
		if (root.ok !== true) return null;
		return normalizeContextBreakdown(root.breakdown, fallbackWindow);
	}
	const counts = emptyCounts();
	const arraySource = Array.isArray(root.segments)
		? root.segments
		: Array.isArray(root.categories)
			? root.categories
			: Array.isArray(root.items)
				? root.items
				: null;
	if (arraySource) {
		for (const item of arraySource) {
			const entry = asRecord(item);
			if (!entry) continue;
			const label = typeof entry.id === "string"
				? entry.id
				: typeof entry.category === "string"
					? entry.category
					: typeof entry.key === "string"
						? entry.key
						: typeof entry.name === "string"
							? entry.name
							: typeof entry.label === "string"
								? entry.label
								: "other";
			const tokens = firstNumber(entry, ["tokens", "count", "value", "totalTokens"]);
			if (tokens !== null && tokens > 0) counts[categoryForName(label)] += tokens;
		}
	} else {
		const nested = asRecord(root.categories) ?? asRecord(root.breakdown) ?? root;
		const pairs: readonly [ContextBreakdownCategory, readonly string[]][] = [
			["system", ["system", "systemTokens", "systemPrompt", "systemPromptTokens", "system-prompt"]],
			["system", ["systemContext", "systemContextTokens", "system-context"]],
			["instruction-files", ["instructionFiles", "instructionFilesTokens", "instruction-files"]],
			["skills", ["skills", "skillTokens", "skillsTokens"]],
			["built-in-tools", ["builtInTools", "builtInToolsTokens", "built-in-tools"]],
			["custom-tools", ["customTools", "customToolsTokens", "custom-tools"]],
			["tools", ["tools", "toolTokens", "toolsTokens", "systemTools", "systemToolsTokens", "toolDefinitions", "toolDefinitionsTokens"]],
			["user-messages", ["userMessages", "userMessagesTokens", "user-messages"]],
			["assistant-messages", ["assistantMessages", "assistantMessagesTokens", "assistant-messages"]],
			["messages", ["messages", "messageTokens", "conversation", "conversationTokens", "history", "historyTokens"]],
			["thinking", ["thinking", "thinkingTokens", "assistantThinking", "assistant-thinking", "reasoning", "reasoningTokens"]],
			["tool-calls", ["toolCalls", "toolCallsTokens", "tool-calls"]],
			["tool-output", ["toolOutput", "toolOutputTokens", "tool-output"]],
			["media", ["media", "mediaTokens", "images", "imageTokens", "attachments"]],
			["other", ["other", "otherTokens", "overhead"]],
		];
		for (const [category, keys] of pairs) {
			const n = firstNumber(nested, keys);
			if (n !== null && n > 0) counts[category] += n;
		}
	}
	const sum = SEGMENT_ORDER.reduce((acc, id) => acc + counts[id], 0);
	const reportedTotal = firstNumber(root, ["totalTokens", "total", "usedTokens", "tokens"]);
	const totalTokens = Math.max(sum, reportedTotal ?? 0);
	if (reportedTotal !== null && reportedTotal > sum && counts.other === 0 && sum > 0) {
		counts.other = reportedTotal - sum;
	}
	const denominator = totalTokens > 0 ? totalTokens : sum;
	const segments: ContextBreakdownSegment[] = [];
	for (const id of SEGMENT_ORDER) {
		const tokens = counts[id];
		if (tokens <= 0 && denominator > 0) continue;
		if (tokens <= 0) continue;
		segments.push({
			id,
			tokens,
			share: denominator > 0 ? (tokens / denominator) * 100 : 0,
		});
	}
	const contextWindow = firstNumber(root, ["contextWindow", "window", "limit", "maxTokens"]) ?? fallbackWindow;
	const freeTokens = firstNumber(root, ["freeTokens"]);
	const autoCompactBufferTokens = firstNumber(root, ["autoCompactBufferTokens"]);
	const thresholdTokens = firstNumber(root, ["thresholdTokens"]);
	if (segments.length === 0 && totalTokens <= 0) return null;
	return { segments, totalTokens, contextWindow, freeTokens, autoCompactBufferTokens, thresholdTokens };
}

function formatTokens(tokens: number): string {
	return tokens >= 10_000 ? `${Math.round(tokens / 1000)}k` : tokens.toLocaleString();
}

export interface ContextControlsProps {
	session: SessionController;
	hostId: string | null;
	generation: number | null;
	ompVersion: string | null;
	contextTokens: number | null;
	contextWindow: number | null;
	readOnly: boolean;
	working: boolean;
}

type ShakeKind = "elide" | "images" | "thinking";
type CompactMode = "smolscan" | "spotlight";

type BreakdownStatus = "idle" | "ready" | "unavailable" | "failed";

export function ContextControls({
	session,
	hostId,
	generation,
	ompVersion,
	contextTokens,
	contextWindow,
	readOnly,
	working,
}: ContextControlsProps) {
	const { t } = useTranslation("composer");
	const installedOmpVersion = useApp(state => state.omp?.version ?? null);
	const resolvedVersion = ompVersion ?? installedOmpVersion;
	const supported = supportsOmp19410ContextTools(resolvedVersion);
	const refreshSupported = supportsOmp1970Refresh(resolvedVersion);
	const [breakdown, setBreakdown] = useState<NormalizedContextBreakdown | null>(null);
	const [breakdownStatus, setBreakdownStatus] = useState<BreakdownStatus>("idle");
	const [loading, setLoading] = useState(() => Boolean(supported && hostId && generation !== null));
	const [shaking, setShaking] = useState<ShakeKind | null>(null);
	const [compactingMode, setCompactingMode] = useState<CompactMode | null>(null);
	const [refreshing, setRefreshing] = useState(false);

	const loadBreakdown = useCallback(async (signal?: { cancelled: boolean }) => {
		if (!supported) {
			setBreakdown(null);
			setBreakdownStatus(resolvedVersion ? "unavailable" : "idle");
			setLoading(false);
			return null;
		}
		if (!hostId || generation === null) {
			setBreakdown(null);
			setBreakdownStatus("idle");
			setLoading(false);
			return null;
		}
		setLoading(true);
		try {
			const raw = await window.vomp.invoke("native:contextBreakdown", hostId, generation);
			if (signal?.cancelled) return null;
			const rawRecord = asRecord(raw);
			if (rawRecord && rawRecord.ok === false) {
				setBreakdown(null);
				setBreakdownStatus(rawRecord.reason === "unavailable" ? "unavailable" : "failed");
				return null;
			}
			const normalized = normalizeContextBreakdown(raw, contextWindow);
			setBreakdown(normalized);
			setBreakdownStatus(normalized ? "ready" : "failed");
			return normalized;
		} catch {
			if (!signal?.cancelled) {
				setBreakdown(null);
				setBreakdownStatus("failed");
			}
			return null;
		} finally {
			if (!signal?.cancelled) setLoading(false);
		}
	}, [supported, resolvedVersion, hostId, generation, contextWindow]);

	useEffect(() => {
		const signal = { cancelled: false };
		void loadBreakdown(signal);
		return () => { signal.cancelled = true; };
	}, [loadBreakdown]);

	if (!supported) {
		return resolvedVersion ? (
			<p className="mt-3 border-t border-border pt-3 text-xs text-fg-muted">{t("context.breakdown.unavailable")}</p>
		) : null;
	}

	const actionBusy = shaking !== null || compactingMode !== null || refreshing;
	const canControl = !readOnly && hostId !== null;
	const runShake = async (kind: ShakeKind) => {
		if (!canControl || actionBusy) return;
		const before = session.getSnapshot().guest?.state?.contextUsage?.tokens ?? breakdown?.totalTokens ?? contextTokens;
		setShaking(kind);
		try {
			await session.command(`/shake ${kind}`, () => {});
			const refreshed = await loadBreakdown();
			const after = session.getSnapshot().guest?.state?.contextUsage?.tokens ?? refreshed?.totalTokens ?? null;
			if (before !== null && after !== null) {
				const saved = Math.max(0, before - after);
				toast({
					message: saved > 0
						? t("context.shake.saved", { count: saved, formatted: saved.toLocaleString() })
						: t("context.shake.nothingSaved"),
				});
			}
		} catch (error) {
			toast({
				tone: "err",
				message: t("context.shake.failed"),
				description: error instanceof Error ? error.message : String(error),
			});
		} finally {
			setShaking(null);
		}
	};

	const runCompactMode = async (mode: CompactMode) => {
		if (!canControl || actionBusy) return;
		setCompactingMode(mode);
		try {
			if (working || generation === null) {
				await session.send(`/compact ${mode}`);
				return;
			}
			const result = await window.vomp.invoke("native:compact", hostId, generation, { mode });
			if (!result.ok) {
				if (result.reason === "unavailable") {
					await session.command(`/compact ${mode}`, () => {});
				} else {
					throw new Error(result.message ?? t("context.compactFailed"));
				}
			}
			await loadBreakdown();
		} catch (error) {
			toast({
				tone: "err",
				message: t("context.compactFailed"),
				description: error instanceof Error ? error.message : String(error),
			});
		} finally {
			setCompactingMode(null);
		}
	};

	const runRefresh = async () => {
		if (!canControl || actionBusy || working || !refreshSupported) return;
		setRefreshing(true);
		try {
			const command = resolvedVersion && compareSemver(resolvedVersion, "19.7.1") >= 0 ? "reload" : "refresh";
			await session.command(`/${command}`, () => {});
			markSlashCommandsChanged(session.projectPath, command);
			await loadBreakdown();
			toast({ message: t("context.refresh.done") });
		} catch (error) {
			toast({
				tone: "err",
				message: t("context.refresh.failed"),
				description: error instanceof Error ? error.message : String(error),
			});
		} finally {
			setRefreshing(false);
		}
	};

	const circumference = 2 * Math.PI * 32;
	const fillRatio = breakdown && breakdown.contextWindow && breakdown.contextWindow > 0
		? Math.min(1, breakdown.totalTokens / breakdown.contextWindow)
		: 1;
	const centerLabel = breakdown?.contextWindow && breakdown.contextWindow > 0
		? `${Math.min(100, Math.round((breakdown.totalTokens / breakdown.contextWindow) * 100))}%`
		: breakdown
			? formatTokens(breakdown.totalTokens)
			: "";

	let arcOffset = 0;
	const donutArcs = breakdown
		? breakdown.segments.map(segment => {
			const arcLength = Math.max(0, (segment.share / 100) * fillRatio * circumference);
			const arc = { segment, arcLength, offset: arcOffset };
			arcOffset += arcLength;
			return arc;
		})
		: [];

	return (
		<section aria-label={t("context.title")} className="mt-2.5 space-y-2.5 border-t border-border pt-2.5">
			{readOnly && <p className="text-xs text-fg-muted">{t("context.breakdown.readOnly")}</p>}
			<section data-context-breakdown="" aria-label={t("context.breakdown.title")}>
				<div className="flex items-center justify-between gap-2">
					<p className="text-sm font-medium text-fg">{t("context.breakdown.title")}</p>
					{loading && <span className="text-xs text-fg-muted">{t("context.breakdown.loading")}</span>}
				</div>
				{loading && !breakdown && (
					<div data-breakdown-placeholder="" className="mt-2 min-h-[72px] rounded-sm bg-inset/50" aria-hidden="true" />
				)}
				{!loading && breakdownStatus === "unavailable" && (
					<p className="mt-1 text-xs text-fg-muted">{t("context.breakdown.unavailable")}</p>
				)}
				{!loading && breakdownStatus === "failed" && (
					<p className="mt-1 text-xs text-fg-muted">{t("context.breakdown.failed")}</p>
				)}
				{breakdown && breakdown.segments.length > 0 && (
					<div className="mt-2 grid grid-cols-[84px_1fr] items-center gap-3">
						<svg width={84} height={84} viewBox="0 0 84 84" className="shrink-0" aria-hidden="true">
							<circle cx={42} cy={42} r={32} fill="none" stroke="var(--bg-inset)" strokeWidth={9} />
							{donutArcs.map(({ segment, arcLength, offset }) => (
								<circle
									key={segment.id}
									cx={42}
									cy={42}
									r={32}
									fill="none"
									stroke={SEGMENT_FILLS[segment.id]}
									strokeWidth={9}
									strokeDasharray={`${arcLength} ${circumference}`}
									strokeDashoffset={-offset}
									transform="rotate(-90 42 42)"
								/>
							))}
							<text
								x={42}
								y={46}
								textAnchor="middle"
								fill="var(--fg)"
								fontSize={13}
								fontWeight={600}
								className="tabular-nums"
							>
								{centerLabel}
							</text>
						</svg>
						<ul className="min-w-0 space-y-1 text-xs">
							{breakdown.segments.map(segment => (
								<li key={segment.id} className="flex items-center justify-between gap-2 text-fg-muted">
									<span className="flex min-w-0 items-center gap-1.5">
										<span
											className="size-2 shrink-0 rounded-full"
											style={{ background: SEGMENT_FILLS[segment.id] }}
											aria-hidden
										/>
										<span className="truncate">{t(`context.breakdown.categories.${segment.id}`)}</span>
									</span>
									<span className="font-mono tabular-nums text-fg">{formatTokens(segment.tokens)}</span>
								</li>
							))}
						</ul>
					</div>
				)}
				{breakdown && (breakdown.freeTokens !== null || breakdown.autoCompactBufferTokens !== null || breakdown.thresholdTokens !== null) && (
					<dl data-breakdown-meta="" className="mt-2 flex flex-wrap gap-x-4 gap-y-1.5 border-t border-border pt-2 text-xs">
						{breakdown.freeTokens !== null && (
							<div className="min-w-0">
								<dt className="text-fg-faint">{t("context.breakdown.meta.free")}</dt>
								<dd className="font-mono tabular-nums text-fg">{formatTokens(breakdown.freeTokens)}</dd>
							</div>
						)}
						{breakdown.autoCompactBufferTokens !== null && (
							<div className="min-w-0">
								<dt className="text-fg-faint">{t("context.breakdown.meta.buffer")}</dt>
								<dd className="font-mono tabular-nums text-fg">{formatTokens(breakdown.autoCompactBufferTokens)}</dd>
							</div>
						)}
						{breakdown.thresholdTokens !== null && (
							<div className="min-w-0">
								<dt className="text-fg-faint">{t("context.breakdown.meta.threshold")}</dt>
								<dd className="font-mono tabular-nums text-fg">{formatTokens(breakdown.thresholdTokens)}</dd>
							</div>
						)}
					</dl>
				)}
			</section>

			<section data-context-shake="" aria-label={t("context.shake.title")} className="space-y-1">
				<div className="flex items-center justify-between gap-2">
					<p className="text-sm font-medium text-fg">{t("context.shake.title")}</p>
					{shaking !== null && <span className="text-xs text-fg-muted">{t("context.shake.running")}</span>}
				</div>
				<p className="text-xs text-fg-muted">{t("context.shake.hint")}</p>
				<fieldset aria-label={t("context.shake.title")} className="m-0 flex flex-wrap gap-1.5 border-0 p-0 pt-0.5">
					<Button
						size="sm"
						variant="secondary"
						disabled={!canControl || actionBusy}
						loading={shaking === "elide"}
						icon={<Scissors aria-hidden />}
						onClick={() => { void runShake("elide"); }}
					>
						{t("context.shake.elide")}
					</Button>
					<Button
						size="sm"
						variant="secondary"
						disabled={!canControl || actionBusy}
						loading={shaking === "images"}
						icon={<Image aria-hidden />}
						onClick={() => { void runShake("images"); }}
					>
						{t("context.shake.images")}
					</Button>
					<Button
						size="sm"
						variant="secondary"
						disabled={!canControl || actionBusy}
						loading={shaking === "thinking"}
						icon={<Trash aria-hidden />}
						onClick={() => { void runShake("thinking"); }}
					>
						{t("context.shake.thinking")}
					</Button>
				</fieldset>
			</section>

			<section data-context-modes="" aria-label={t("context.compactionModes.title")} className="space-y-1">
				<p className="text-sm font-medium text-fg">{t("context.compactionModes.title")}</p>
				<fieldset aria-label={t("context.compactionModes.title")} className="m-0 flex flex-wrap gap-1.5 border-0 p-0">
					<Button
						size="sm"
						variant="ghost"
						disabled={!canControl || actionBusy}
						loading={compactingMode === "smolscan"}
						icon={<Eraser aria-hidden />}
						onClick={() => { void runCompactMode("smolscan"); }}
					>
						{t("context.compactionModes.smolscan")}
					</Button>
					<Button
						size="sm"
						variant="ghost"
						disabled={!canControl || actionBusy}
						loading={compactingMode === "spotlight"}
						icon={working ? <ArrowClockwise aria-hidden /> : <Sparkle aria-hidden />}
						onClick={() => { void runCompactMode("spotlight"); }}
					>
						{t("context.compactionModes.spotlight")}
					</Button>
				</fieldset>
			</section>
			{refreshSupported ? (
				<section data-context-refresh="" aria-label={t("context.refresh.title")} className="space-y-1">
					<p className="text-sm font-medium text-fg">{t("context.refresh.title")}</p>
					<p className="text-xs text-fg-muted">{t("context.refresh.hint")}</p>
					<Button
						size="sm"
						variant="ghost"
						disabled={!canControl || actionBusy || working}
						loading={refreshing}
						icon={<ArrowsClockwise aria-hidden />}
						onClick={() => { void runRefresh(); }}
					>
						{t("context.refresh.action")}
					</Button>
				</section>
			) : null}
		</section>
	);
}
