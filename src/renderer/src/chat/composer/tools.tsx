/**
 * The composer's own contribution to the row under its card, through `chatSlots` like any feature's: the
 * context ring (order 90, right of the model and thinking buttons). The mic lives in the card itself
 * (Composer.tsx renders VoiceTool beside the send button).
 */
import { useApp } from "../../state/app";
import type { SessionView } from "../../state/session";
import { useVisualSelection } from "../../state/visualSnapshot";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { shallow } from "zustand/shallow";
import { prefetchCompactionSettings } from "../../features/compaction/settingsCache";
import { evaluateHandoffEligibility, handoffViewInputs, isLiveHandoffRunning, subscribeLiveHandoffs } from "../../features/session-tools/handoffState";
import { isResumeDeclined } from "../../registry/guards";
import { lazyView } from "../../registry/lazy";
import { type ChatSlotProps, chatSlots } from "../../registry/slots";
import { Button, cn, ContextRing, contextZone, Popover, PopoverContent, PopoverTrigger, Progress, toast, Tooltip } from "../../ui";
import type { ComposerMode } from "./drafts";
// Imported synchronously so Radix PopoverContent mounts breakdown and trim controls on the opening frame.
import { ContextControls } from "../../features/compaction/ContextControls";
import { SuggestionsTool } from "./SuggestionsTool";

function ChatCompactionFallback({ session }: ChatSlotProps) {
	if (!session.getSnapshot().guest?.state?.contextUsage?.contextWindow) return null;
	return <div data-compaction-placeholder="" className="mt-3 min-h-[188px] border-t border-border pt-3" aria-hidden="true" />;
}

// Loaded when the popover first opens; the omp settings it previews are read as soon as the ring appears.
const ChatCompaction = lazyView(
	() => import("../../features/compaction/ChatCompaction").then(m => m.ChatCompaction),
	ChatCompactionFallback,
);

/** The quick modes and the glyph that enters each one at the start of an empty box; the ＋ menu lists them. */
export const QUICK_MODES: ReadonlyArray<{ mode: ComposerMode; glyph: string }> = [
	{ mode: "shell", glyph: "!" },
	{ mode: "python", glyph: "$" },
];

const formatTokens = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });

function ContextTool({ session }: ChatSlotProps) {
	const { t } = useTranslation("composer");
	const handoffRunning = useSyncExternalStore(subscribeLiveHandoffs, () => isLiveHandoffRunning(session.tabId));
	const selectContext = useCallback((view: SessionView) => {
		const usage = view.guest?.state?.contextUsage;
		return {
			percent: usage?.percent ?? null,
			tokens: usage?.tokens ?? null,
			contextWindow: usage?.contextWindow ?? null,
			working: view.working,
			mode: view.mode,
			hostId: view.host?.hostId ?? null,
			generation: view.host?.generation ?? null,
			ompVersion: view.host?.ompVersion ?? null,
			...handoffViewInputs(session, view),
		};
	}, [session]);
	const state = useVisualSelection(session.subscribe, session.getSnapshot, selectContext, shallow);
	const shown = state.percent !== null;
	useEffect(() => {
		if (!shown) return;
		prefetchCompactionSettings(session.projectPath);
		void ChatCompaction.preload();
	}, [shown, session.projectPath]);
	if (state.percent === null) return null;
	const percent = Math.round(state.percent);
	const zone = contextZone(state.percent);
	const handoff = evaluateHandoffEligibility(state, handoffRunning);
	const handoffDisabled = !handoff.ok;
	const reason = handoff.reasonKey ?? null;
	const handoffTip = reason === "readOnly"
		? t("context.handoffNewReadOnly")
		: reason === "alreadyRunning"
			? t("context.handoffNewRunning")
			: reason === "busy"
				? t("context.handoffNewBusy")
				: reason === "empty"
					? t("context.handoffNewEmpty")
					: t("context.handoffNewTip");
	const compactNow = async () => {
		try {
			if (!state.working && state.mode === "live" && state.hostId !== null && state.generation !== null && typeof window.vomp?.invoke === "function") {
				const nativeResult = await window.vomp.invoke("native:compact", state.hostId, state.generation);
				if (nativeResult && typeof nativeResult === "object" && "ok" in nativeResult) {
					if (nativeResult.ok) return;
					if (nativeResult.reason !== "unavailable") {
						toast({ tone: "err", message: t("context.compactFailed"), description: nativeResult.message ?? "" });
						return;
					}
				}
			}
			await session.send("/compact");
		} catch (error: unknown) {
			if (!isResumeDeclined(error)) toast({ tone: "err", message: t("context.compactFailed"), description: String(error) });
		}
	};
	return (
		<Popover>
			<Tooltip content={t("context.tip", { percent })}>
				<PopoverTrigger asChild>
					<button
						type="button"
						aria-label={t("context.label", { percent })}
						className="inline-flex h-7 min-w-7 shrink-0 items-center justify-center rounded-md px-1 outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
					>
						<ContextRing size={17} value={state.percent} showLabel={zone !== "normal"} labelClassName="@max-[27rem]/composer:hidden" />
					</button>
				</PopoverTrigger>
			</Tooltip>
			<PopoverContent
				width={344}
				side="top"
				align="end"
				aria-label={t("context.title")}
				className="max-h-[var(--radix-popover-content-available-height)] overflow-y-auto"
			>
				<p className="text-md font-semibold text-fg">{t("context.title")}</p>
				<p className="mt-1 text-sm text-fg-muted">{t("context.body")}</p>
				<div className="mt-2.5 flex items-baseline justify-between text-sm">
					<span className="font-mono tabular-nums text-fg">
						{state.tokens !== null ? formatTokens.format(state.tokens) : t("context.unknown")}
						<span className="text-fg-faint"> / {state.contextWindow !== null ? formatTokens.format(state.contextWindow) : t("context.unknown")}</span>
					</span>
					<span className={cn("font-mono tabular-nums", zone === "err" ? "text-err" : zone === "warn" ? "text-warn" : "text-fg-muted")}>
						{percent}%
					</span>
				</div>
				<Progress
					value={Math.min(100, state.percent)}
					aria-label={t("context.title")}
					tone={zone === "normal" ? "accent" : zone}
					className="mt-2"
				/>
				<div className="mt-2.5 grid grid-cols-2 gap-1.5">
					<Button
						size="sm"
						variant={zone === "normal" ? "secondary" : "primary"}
						className="w-full"
						disabled={state.readOnly}
						title={t(state.working ? "context.compactBusy" : "context.compactTip")}
						onClick={() => void compactNow()}
					>
						{t(state.working ? "context.queueCompact" : "context.compact")}
					</Button>
					<Button
						size="sm"
						variant="secondary"
						className="w-full"
						disabled={handoffDisabled}
						title={handoffTip}
						onClick={() => useApp.getState().openSheet("session-text-action", { tabId: session.tabId, kind: "handoff-new" })}
					>
						{t("context.handoffNew")}
					</Button>
				</div>
				{state.working && <p className="mt-2 text-xs text-fg-faint">{t("context.compactBusy")}</p>}
				<ChatCompaction session={session} />
				<ContextControls
					session={session}
					hostId={state.hostId}
					generation={state.generation}
					ompVersion={state.ompVersion}
					contextTokens={state.tokens}
					contextWindow={state.contextWindow}
					readOnly={state.readOnly}
					working={state.working}
				/>
			</PopoverContent>
		</Popover>
	);
}

chatSlots.register({ id: "composer.context", placement: "composerTools", order: 80, component: ContextTool });
chatSlots.register({ id: "composer.suggestions", placement: "composerTools", order: 60, component: SuggestionsTool });
