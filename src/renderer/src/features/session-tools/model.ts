/**
 * Model and thinking changes for one chat over TSP.
 * Activates omp's session model picker and sends thinking.cycle actions without keys or
 * painted-screen reads. Auto displays its latest resolved effort, so the configured selector
 * comes from collab thinking events or branch entries.
 */
import { useEffect, useState } from "react";
import type { ModelInfo } from "@shared/contracts/config";
import type { NativeContextBreakdown, NativeContextUsage, NativeServiceTierRequest } from "@shared/contracts/native";
import { toast } from "@/ui";
import { i18n } from "../../i18n";
import type { SessionController } from "../../state/session";
import { reportFailure } from "./drive";
import { THINKING_LEVELS, type ThinkingLevel } from "./screen";
import { refuseApproval, setThinkingSemantic, switchModelSemantic } from "./modelTsp";

const modelCache = new Map<string, Promise<ModelInfo[]>>();
const modelListeners = new Set<() => void>();
function refreshModels(): void {
	modelCache.clear();
	for (const listener of modelListeners) listener();
}
window.vomp.on("providers:changed", refreshModels);
window.vomp.on("omp:status", refreshModels);

/** Usable chat models for a project, refreshed for mounted readers after credentials or omp change. */
export function useChatModels(cwd: string): { models: ModelInfo[] | null; error: string | null } {
	const [state, setState] = useState<{ models: ModelInfo[] | null; error: string | null }>({ models: null, error: null });
	useEffect(() => {
		let live = true;
		let request = 0;
		const load = () => {
			const mine = ++request;
			let pending = modelCache.get(cwd);
			if (!pending) {
				pending = window.vomp.invoke("config:models", cwd);
				modelCache.set(cwd, pending);
				pending.catch(() => {
					if (modelCache.get(cwd) === pending) modelCache.delete(cwd);
				});
			}
			pending.then(
				all => live && mine === request && setState({ models: all.filter(model => model.kind === "chat"), error: null }),
				error => live && mine === request && setState({ models: null, error: error instanceof Error ? error.message : String(error) }),
			);
		};
		modelListeners.add(load);
		load();
		return () => {
			live = false;
			modelListeners.delete(load);
		};
	}, [cwd]);
	return state;
}

/** Levels omp offers for a model, in cycle order; empty when thinking is not controllable. */
export function thinkingChoices(model: ModelInfo | undefined): ThinkingLevel[] {
	if (!model?.reasoning) return [];
	return ["off", "auto", ...THINKING_LEVELS.filter(level => model.thinkingLevels.some(effort => effort === level))];
}

/** Switch this chat's model; uses ExtensionAPI pi.setModel directly, keeping /switch for over-context and TSP fallback when unavailable. */
export async function switchModel(session: SessionController, model: ModelInfo): Promise<boolean> {
	try {
		await session.whenLive();
		refuseApproval(session);
		const view = session.getSnapshot();
		const tokens = view.guest?.state?.contextUsage?.tokens ?? 0;
		const overContext = model.contextWindow !== null && model.contextWindow > 0 && tokens > model.contextWindow;
		if (overContext) {
			if (await switchModelSemantic(session, model, { skipPicker: true })) return true;
			toast({ tone: "warn", message: i18n.t("session:model.notConfirmedLong", { name: model.name }) });
			return false;
		}
		const host = view.host;
		if (host && view.mode === "live" && !view.readOnly) {
			const nativeResult = await window.vomp.invoke("native:setModel", host.hostId, host.generation, { provider: model.provider, id: model.id });
			if (nativeResult && typeof nativeResult === "object" && "ok" in nativeResult) {
				if (nativeResult.ok) return true;
				if (nativeResult.reason === "over_context") {
					if (await switchModelSemantic(session, model, { skipPicker: true })) return true;
					toast({ tone: "warn", message: i18n.t("session:model.notConfirmedLong", { name: model.name }) });
					return false;
				}
				if (nativeResult.reason !== "unavailable") {
					toast({ tone: "warn", message: nativeResult.message || i18n.t("session:model.notConfirmedTsp", { name: model.name }) });
					return false;
				}
			}
		}
		if (await switchModelSemantic(session, model)) return true;
		toast({ tone: "warn", message: i18n.t("session:model.notConfirmedTsp", { name: model.name }) });
		return false;
	} catch (error) {
		reportFailure(error);
		return false;
	}
}

/** Set the configured thinking selector directly via ExtensionAPI pi.setThinkingLevel, falling back to TSP when unavailable. */
export async function setThinking(session: SessionController, target: ThinkingLevel, _choices?: readonly ThinkingLevel[]): Promise<boolean> {
	try {
		await session.whenLive();
		refuseApproval(session);
		const view = session.getSnapshot();
		const host = view.host;
		if (host && view.mode === "live" && !view.readOnly) {
			const nativeResult = await window.vomp.invoke("native:setThinkingLevel", host.hostId, host.generation, target);
			if (nativeResult && typeof nativeResult === "object" && "ok" in nativeResult) {
				if (nativeResult.ok) return true;
				if (nativeResult.reason !== "unavailable") {
					toast({ tone: "warn", message: nativeResult.message || i18n.t("session:thinking.failed") });
					return false;
				}
			}
		}
		return await setThinkingSemantic(session, target);
	} catch (error) {
		reportFailure(error);
		return false;
	}
}

/** Set a session's provider service tier directly through ExtensionAPI pi.setServiceTier. */
export async function setServiceTier(session: SessionController, request: NativeServiceTierRequest): Promise<boolean> {
	await session.whenLive();
	refuseApproval(session);
	const view = session.getSnapshot();
	const host = view.host;
	if (!host || view.mode !== "live" || view.readOnly) return false;
	const result = await window.vomp.invoke("native:setServiceTier", host.hostId, host.generation, request);
	if (!result || typeof result !== "object" || !("ok" in result)) return false;
	if (result.ok) return true;
	if (result.reason !== "unavailable" && result.message) throw new Error(result.message);
	return false;
}

/** Rename a live hosted session directly through ExtensionAPI pi.setSessionName. */
export async function setSessionName(session: SessionController, name: string): Promise<boolean> {
	const trimmed = name.trim();
	if (!trimmed) return false;
	await session.whenLive();
	const view = session.getSnapshot();
	const host = view.host;
	if (!host || view.mode !== "live" || view.readOnly) return false;
	const result = await window.vomp.invoke("native:setSessionName", host.hostId, host.generation, trimmed);
	if (!result || typeof result !== "object" || !("ok" in result)) return false;
	if (result.ok) return true;
	if (result.reason !== "unavailable" && result.message) throw new Error(result.message);
	return false;
}

/** Read live context usage directly from ExtensionContext ctx.getContextUsage(). */
export async function readContextUsage(session: SessionController): Promise<NativeContextUsage | null> {
	const view = session.getSnapshot();
	const host = view.host;
	if (!host || view.mode !== "live") return null;
	const result = await window.vomp.invoke("native:contextUsage", host.hostId, host.generation);
	return result?.ok ? result.usage : null;
}

/** Read live `/context` breakdown directly from ExtensionContext ctx.getContextBreakdown(). */
export async function readContextBreakdown(session: SessionController): Promise<NativeContextBreakdown | null> {
	const view = session.getSnapshot();
	const host = view.host;
	if (!host || view.mode !== "live") return null;
	const result = await window.vomp.invoke("native:contextBreakdown", host.hostId, host.generation);
	return result?.ok ? result.breakdown : null;
}
