/**
 * Model and thinking changes for one chat over TSP.
 * Activates omp's session model picker and sends thinking.cycle actions without keys or
 * painted-screen reads. Auto displays its latest resolved effort, so the configured selector
 * comes from collab thinking events or branch entries.
 */
import { useEffect, useState } from "react";
import type { ModelInfo } from "@shared/contracts/config";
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

/** Switch this chat's model; resolves true once omp confirmed it, false after telling the user why not. */
export async function switchModel(session: SessionController, model: ModelInfo): Promise<boolean> {
	try {
		await session.whenLive();
		refuseApproval(session);
		const tokens = session.getSnapshot().guest?.state?.contextUsage?.tokens ?? 0;
		const overContext = model.contextWindow !== null && model.contextWindow > 0 && tokens > model.contextWindow;
		if (await switchModelSemantic(session, model)) return true;
		toast({ tone: "warn", message: i18n.t(overContext ? "session:model.notConfirmedLong" : "session:model.notConfirmedTsp", { name: model.name }) });
		return false;
	} catch (error) {
		reportFailure(error);
		return false;
	}
}

/** Set the configured thinking selector, using collab to distinguish Auto from its resolved effort. */
export async function setThinking(session: SessionController, target: ThinkingLevel, _choices?: readonly ThinkingLevel[]): Promise<boolean> {
	try {
		await session.whenLive();
		return await setThinkingSemantic(session, target);
	} catch (error) {
		reportFailure(error);
		return false;
	}
}
