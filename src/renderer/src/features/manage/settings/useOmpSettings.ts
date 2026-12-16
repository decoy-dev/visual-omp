import type { ConfigSnapshot, JsonValue, SettingInfo, SettingScope, SettingSource, SettingWriteResult } from "@shared/contracts/config";
import { useCallback, useMemo, useRef } from "react";
import { useDeferredTranslation } from "@/i18n";
import { toast } from "@/ui";
import { ipcErrorMessage, type Resource } from "../shared";
import { beginOmpSync, endOmpSync, prefetchCachedResource, useCachedResource } from "../swrCache";

const SOURCE_RANK: Record<SettingSource, number> = {
	default: 0,
	global: 1,
	project: 2,
	overlay: 3,
	runtime: 4,
	env: 5,
};

/** Compute the immediate optimistic SettingInfo snapshot for a write or reset before IPC resolves. */
export function optimisticSetting(setting: SettingInfo, target: SettingScope, nextValue: JsonValue | null): SettingInfo {
	if (setting.redacted) return setting;
	const globalValue = target === "global" ? nextValue : setting.globalValue;
	const projectValue = target === "project" ? nextValue : setting.projectValue;

	if (nextValue !== null) {
		if (SOURCE_RANK[setting.source] <= SOURCE_RANK[target]) {
			return {
				...setting,
				globalValue,
				projectValue,
				value: nextValue,
				source: target,
				modified: JSON.stringify(nextValue) !== JSON.stringify(setting.defaultValue),
			};
		}
		return { ...setting, globalValue, projectValue };
	}

	if (setting.source === target) {
		const fallback = target === "project" && globalValue !== null ? globalValue : setting.defaultValue;
		const fallbackSource: SettingSource = target === "project" && globalValue !== null ? "global" : "default";
		return {
			...setting,
			globalValue,
			projectValue,
			value: fallback,
			source: fallbackSource,
			modified: JSON.stringify(fallback) !== JSON.stringify(setting.defaultValue),
		};
	}

	return { ...setting, globalValue, projectValue };
}

/** Prewarm both omp config settings and approval policies into the renderer SWR cache. */
export function prefetchOmpSettings(cwd: string | null): void {
	const arg = cwd ?? undefined;
	void prefetchCachedResource(`omp:config:list:${cwd ?? ""}`, () => window.vomp.invoke("config:list", arg));
	void prefetchCachedResource(`omp:config:approval:${cwd ?? ""}`, () => window.vomp.invoke("config:approval", arg));
}

export interface OmpSettings {
	cwd: string | null;
	scope: SettingScope;
	snapshot: Resource<ConfigSnapshot>;
	byKey: ReadonlyMap<string, SettingInfo>;
	/** omp has not reported its settings yet and has not failed to: rows show placeholders until it does. */
	pending: boolean;
	/** Writes into the selected scope; resolves false (after a toast) when omp refused it. */
	write(key: string, value: JsonValue): Promise<boolean>;
	/** Removes the key from the selected scope's file. */
	reset(key: string): Promise<boolean>;
	/** Toast for a write that a higher layer still overrides. */
	reportShadow(shadowedBy: SettingSource | "other" | null): void;
	/** Toast for a failed write, with omp's reason. */
	reportError(error: unknown): void;
}

export function useOmpSettings(cwd: string | null, scope: SettingScope): OmpSettings {
	const { t } = useDeferredTranslation("settings");
	const snapshot = useCachedResource(`omp:config:list:${cwd ?? ""}`, () => window.vomp.invoke("config:list", cwd ?? undefined), [cwd]);
	const byKey = useMemo(() => new Map((snapshot.data?.settings ?? []).map(setting => [setting.key, setting])), [snapshot.data]);
	const writeSeq = useRef(new Map<string, number>());

	const reportShadow = useCallback(
		(shadowedBy: SettingSource | "other" | null) => {
			if (!shadowedBy) return;
			toast({ tone: "warn", message: t("settings.saved"), description: t(`settings.shadowed.${shadowedBy}`) });
		},
		[t],
	);
	const reportError = useCallback(
		(error: unknown) => toast({ tone: "err", message: t("settings.saveFailed", { reason: ipcErrorMessage(error) }) }),
		[t],
	);

	const { setData } = snapshot;
	const target = scope === "project" && cwd ? "project" : "global";

	const apply = useCallback(
		async (key: string, nextValue: JsonValue | null, run: () => Promise<SettingWriteResult>) => {
			const nextSeq = (writeSeq.current.get(key) ?? 0) + 1;
			writeSeq.current.set(key, nextSeq);
			let previous: SettingInfo | null = null;
			setData(prev => {
				if (!prev) return prev;
				const current = prev.settings.find(setting => setting.key === key) ?? null;
				if (!current) return prev;
				previous = current;
				const optimistic = optimisticSetting(current, target, nextValue);
				return {
					...prev,
					settings: prev.settings.map(setting => (setting.key === key ? optimistic : setting)),
				};
			});

			beginOmpSync();
			try {
				const result = await run();
				if (writeSeq.current.get(key) === nextSeq) {
					setData(
						prev =>
							prev && {
								...prev,
								settings: prev.settings.map(setting => (setting.key === result.setting.key ? result.setting : setting)),
							},
					);
				}
				reportShadow(result.shadowedBy);
				endOmpSync(true);
				return true;
			} catch (error) {
				if (previous && writeSeq.current.get(key) === nextSeq) {
					const rollback = previous;
					setData(
						prev =>
							prev && {
								...prev,
								settings: prev.settings.map(setting => (setting.key === key ? rollback : setting)),
							},
					);
				}
				reportError(error);
				endOmpSync(false);
				return false;
			}
		},
		[setData, target, reportShadow, reportError],
	);

	const write = useCallback(
		(key: string, value: JsonValue) => apply(key, value, () => window.vomp.invoke("config:set", key, value, target, cwd ?? undefined)),
		[apply, target, cwd],
	);
	const reset = useCallback(
		(key: string) => apply(key, null, () => window.vomp.invoke("config:reset", key, target, cwd ?? undefined)),
		[apply, target, cwd],
	);

	return { cwd, scope: target, snapshot, byKey, pending: !snapshot.data && !snapshot.error, write, reset, reportShadow, reportError };
}
