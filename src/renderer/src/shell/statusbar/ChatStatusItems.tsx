import { Brain, Clock, Hourglass, UsersThree } from "@phosphor-icons/react";
import type { OPTIONAL_STATUS_ITEMS } from "@shared/statusBar";
import type { ReactNode } from "react";
import { shallow } from "zustand/shallow";
import { useDeferredTranslation } from "../../i18n";
import { displayedEntries } from "../../chat/branch";
import { composerModel } from "../../collab/lib/modelFallback";
import { runningHelpers } from "../../features/panes/derive";
import { useChatModels } from "../../features/session-tools/model";
import { useThinking } from "../../features/session-tools/pickers";
import { ThinkingLabel, thinkingLabel } from "../../features/session-tools/ThinkingLabel";
import type { PaneProps } from "../../registry/slots";
import { elapsed, useNow, useSessionSelection } from "../hooks";
import type { SessionController, SessionView } from "../../state/session";
import { Tooltip } from "../../ui";
import { promptCacheFact } from "@shared/tsp/prompt-cache";
import { useTsp } from "../../state/tsp/useTsp";
import { PromptCacheStatus } from "./PromptCacheStatus";

function StatusText({ label, children }: { label: string; children: ReactNode }) {
	return <Tooltip content={label}><span tabIndex={0} aria-label={label} className="flex h-6 min-w-0 items-center gap-1.5 rounded-sm px-1.5 tabular-nums">{children}</span></Tooltip>;
}

function selectContextPercent(view: SessionView | null): number | null {
	const percent = view?.guest?.state?.contextUsage?.percent;
	return percent !== null && percent !== undefined && Number.isFinite(percent) ? Math.round(percent) : null;
}

export function ContextStatusItem({ session }: PaneProps) {
	const { t } = useDeferredTranslation("settings");
	const percent = useSessionSelection(session, selectContextPercent);
	if (percent === null) return null;
	const label = t("status.context", { percent });
	return <StatusText label={label}>{label}</StatusText>;
}

function selectServingModel(view: SessionView | null) {
	if (!view) return null;
	const entries = displayedEntries(view);
	const { model } = composerModel(entries, view.guest?.state?.model, view.guest?.stream ?? null);
	return model ? { provider: model.provider, id: model.id, name: model.name } : null;
}

function ModelStatus({ session }: { session: SessionController }) {
	const { t } = useDeferredTranslation("settings");
	const model = useSessionSelection(session, selectServingModel, shallow);
	const { models } = useChatModels(session.projectPath);
	if (!model) return null;
	const name = models?.find(entry => entry.provider === model.provider && entry.id === model.id)?.name ?? model.name;
	return <StatusText label={t("status.model", { name })}><span className="max-w-[18ch] truncate">{name}</span></StatusText>;
}
export function ModelStatusItem({ session }: PaneProps) { return session ? <ModelStatus session={session} /> : null; }

function ThinkingStatus({ session }: { session: SessionController }) {
	const { t } = useDeferredTranslation("settings");
	const thinking = useThinking(session);
	if (!thinking.configured) return null;
	const label = thinkingLabel(thinking, t);
	return <StatusText label={t("status.thinking", { level: label })}><Brain aria-hidden className="size-3.5 shrink-0" /><ThinkingLabel thinking={thinking} /></StatusText>;
}
export function ThinkingStatusItem({ session }: PaneProps) { return session ? <ThinkingStatus session={session} /> : null; }

const selectQueueCount = (view: SessionView | null) => (view ? view.queue.length : null);

export function QueueStatusItem({ session }: PaneProps) {
	const { t } = useDeferredTranslation("settings");
	const count = useSessionSelection(session, selectQueueCount);
	if (count === null) return null;
	const label = t("status.queue", { count });
	return <StatusText label={label}><Hourglass aria-hidden className="size-3.5 shrink-0" />{label}</StatusText>;
}

function WorkingTime({ since }: { since: number | null }) {
	const { t } = useDeferredTranslation("settings");
	const now = useNow(1000);
	const label = since === null ? t("status.workingUntimed") : t("status.working", { elapsed: elapsed(now - since) });
	return <StatusText label={label}><Clock aria-hidden className="size-3.5 shrink-0" />{label}</StatusText>;
}

const selectWorkingStatus = (view: SessionView | null) => ({ working: view?.working ?? false, since: view?.workingSince ?? null });

export function WorkingStatusItem({ session }: PaneProps) {
	const { working, since } = useSessionSelection(session, selectWorkingStatus, shallow);
	return working ? <WorkingTime since={since} /> : null;
}

const selectHelpersCount = (view: SessionView | null) => (view ? runningHelpers(view) : null);

export function HelpersStatusItem({ session }: PaneProps) {
	const { t } = useDeferredTranslation("settings");
	const count = useSessionSelection(session, selectHelpersCount);
	if (count === null) return null;
	const label = t("status.helpers", { count });
	return <StatusText label={label}><UsersThree aria-hidden className="size-3.5 shrink-0" />{label}</StatusText>;
}

function selectCacheHost(view: SessionView | null) {
	return view?.host?.transport === "tsp" && view.mode === "live"
		? { hostId: view.host.hostId, generation: view.host.generation, tspEpoch: view.host.tspEpoch }
		: null;
}

export function CacheStatusItem({ session }: PaneProps) {
	const host = useSessionSelection(session, selectCacheHost, shallow);
	const { snapshot } = useTsp(host?.hostId ?? null);
	return <PromptCacheStatus fact={promptCacheFact(snapshot, host)} />;
}

const COMPONENTS = {
	"chat.context": ContextStatusItem,
	"chat.model": ModelStatusItem,
	"chat.thinking": ThinkingStatusItem,
	"chat.queue": QueueStatusItem,
	"chat.time": WorkingStatusItem,
	"chat.helpers": HelpersStatusItem,
	"chat.cache": CacheStatusItem,
};

/** One lazy boundary serves every optional focused-chat item. */
export function ChatStatusItem({ kind, session, projectPath }: PaneProps & { kind: (typeof OPTIONAL_STATUS_ITEMS)[number] }) {
	const Item = COMPONENTS[kind];
	return <Item session={session} projectPath={projectPath} />;
}
