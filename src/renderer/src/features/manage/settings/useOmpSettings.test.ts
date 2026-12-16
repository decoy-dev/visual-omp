// @vitest-environment happy-dom
import type { ConfigSnapshot, SettingInfo, SettingWriteResult } from "@shared/contracts/config";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as UiModule from "@/ui";
import { i18n } from "../../../i18n";
import { clearSwrCache } from "../swrCache";
import { type OmpSettings, useOmpSettings } from "./useOmpSettings";

const fake = vi.hoisted(() => ({
	invoke: vi.fn(),
	toast: vi.fn(),
}));

vi.mock("@/ui", async importOriginal => ({
	...(await importOriginal<typeof UiModule>()),
	toast: fake.toast,
}));

function makeSetting(overrides: Partial<SettingInfo> = {}): SettingInfo {
	return {
		key: "compaction.enabled",
		namespace: "compaction",
		type: "boolean",
		description: "Auto compact",
		enumValues: null,
		defaultValue: true,
		value: true,
		redacted: false,
		modified: false,
		source: "default",
		globalValue: null,
		projectValue: null,
		...overrides,
	};
}

function makeSnapshot(settings: SettingInfo[]): ConfigSnapshot {
	return {
		cwd: "/proj",
		agentDir: "/agent",
		globalFile: "/agent/config.yml",
		projectFile: "/proj/.omp/config.yml",
		settings,
	};
}

let container: HTMLDivElement;
let root: Root;
let latest: OmpSettings;

function Probe({ cwd = "/proj", scope = "global" as const }: { cwd?: string | null; scope?: "global" | "project" }) {
	latest = useOmpSettings(cwd, scope);
	return createElement("div", {
		"data-val": String(latest.byKey.get("compaction.enabled")?.value ?? ""),
		"data-source": latest.byKey.get("compaction.enabled")?.source ?? "",
	});
}

beforeAll(async () => {
	await i18n.loadNamespaces("settings");
});

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	fake.invoke.mockReset();
	fake.toast.mockReset();
	window.vomp = {
		platform: "darwin",
		invoke: fake.invoke,
		on: () => () => {},
	} as unknown as typeof window.vomp;
	clearSwrCache();
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
});

describe("useOmpSettings optimistic SWR writes", () => {
	it("updates the value optimistically before IPC resolves and reconciles afterward", async () => {
		const initial = makeSetting({ value: true, source: "default", globalValue: null });
		const pendingSet = Promise.withResolvers<SettingWriteResult>();
		fake.invoke.mockImplementation((channel: string) => {
			if (channel === "config:list") return Promise.resolve(makeSnapshot([initial]));
			if (channel === "config:set") return pendingSet.promise;
			return Promise.resolve(undefined);
		});

		await act(async () => root.render(createElement(Probe)));
		expect(latest.byKey.get("compaction.enabled")?.value).toBe(true);

		let writeDone!: Promise<boolean>;
		await act(async () => {
			writeDone = latest.write("compaction.enabled", false);
		});
		expect(latest.byKey.get("compaction.enabled")?.value).toBe(false);
		expect(latest.byKey.get("compaction.enabled")?.source).toBe("global");

		const reconciled = makeSetting({ value: false, source: "global", globalValue: false, modified: true });
		let ok = false;
		await act(async () => {
			pendingSet.resolve({ setting: reconciled, shadowedBy: null });
			ok = await writeDone;
		});
		expect(ok).toBe(true);
		expect(latest.byKey.get("compaction.enabled")).toEqual(reconciled);
	});

	it("rolls back optimistic writes cleanly and shows an error toast when omp rejects", async () => {
		const initial = makeSetting({ value: true, source: "global", globalValue: true, modified: false });
		fake.invoke.mockImplementation((channel: string) => {
			if (channel === "config:list") return Promise.resolve(makeSnapshot([initial]));
			if (channel === "config:set") return Promise.reject(new Error("Read-only config"));
			return Promise.resolve(undefined);
		});

		await act(async () => root.render(createElement(Probe)));
		let ok = true;
		await act(async () => {
			ok = await latest.write("compaction.enabled", false);
		});
		expect(ok).toBe(false);
		expect(latest.byKey.get("compaction.enabled")?.value).toBe(true);
		expect(fake.toast).toHaveBeenCalledWith(expect.objectContaining({ tone: "err" }));
	});

	it("optimistically resets project overrides back to global and avoids stale rollback races", async () => {
		const initial = makeSetting({
			value: false,
			source: "project",
			globalValue: true,
			projectValue: false,
			modified: true,
		});
		const firstWrite = Promise.withResolvers<SettingWriteResult>();
		const secondWrite = Promise.withResolvers<SettingWriteResult>();
		let setCalls = 0;

		fake.invoke.mockImplementation((channel: string) => {
			if (channel === "config:list") return Promise.resolve(makeSnapshot([initial]));
			if (channel === "config:reset") return Promise.reject(new Error("Reset refused"));
			if (channel === "config:set") {
				setCalls += 1;
				return setCalls === 1 ? firstWrite.promise : secondWrite.promise;
			}
			return Promise.resolve(undefined);
		});

		await act(async () => root.render(createElement(Probe, { scope: "project" })));
		expect(latest.byKey.get("compaction.enabled")?.value).toBe(false);

		let resetOk = true;
		await act(async () => {
			resetOk = await latest.reset("compaction.enabled");
		});
		expect(resetOk).toBe(false);
		expect(latest.byKey.get("compaction.enabled")?.value).toBe(false);
		expect(latest.byKey.get("compaction.enabled")?.source).toBe("project");

		let p1!: Promise<boolean>;
		let p2!: Promise<boolean>;
		await act(async () => {
			p1 = latest.write("compaction.enabled", true);
			p2 = latest.write("compaction.enabled", false);
		});

		const newerSetting = makeSetting({ value: false, source: "project", globalValue: true, projectValue: false, modified: true });
		await act(async () => {
			secondWrite.resolve({ setting: newerSetting, shadowedBy: null });
			await p2;
		});
		expect(latest.byKey.get("compaction.enabled")?.value).toBe(false);

		// A slower first failure must not roll back the newer value already written on the same key.
		await act(async () => {
			firstWrite.reject(new Error("Superseded timeout"));
			await p1;
		});
		expect(latest.byKey.get("compaction.enabled")).toEqual(newerSetting);
	});
});
