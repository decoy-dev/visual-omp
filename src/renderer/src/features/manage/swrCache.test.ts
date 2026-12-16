// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	beginOmpSync,
	clearSwrCache,
	endOmpSync,
	prefetchCachedResource,
	useCachedResource,
	useOmpSyncStatus,
} from "./swrCache";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	window.vomp = {
		platform: "darwin",
		invoke: vi.fn(),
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

describe("swrCache", () => {
	it("returns prefetched data on frame 0 and silently revalidates in the background", async () => {
		await prefetchCachedResource("omp:demo", async () => ({ count: 1 }));
		const deferred = Promise.withResolvers<{ count: number }>();
		const snapshots: Array<{ loading: boolean; data: { count: number } | null }> = [];

		function Probe() {
			const res = useCachedResource("omp:demo", () => deferred.promise, []);
			snapshots.push({ loading: res.loading, data: res.data });
			return createElement("div", { "data-count": String(res.data?.count ?? "none"), "data-loading": String(res.loading) });
		}

		await act(async () => {
			root.render(createElement(Probe));
		});
		expect(snapshots[0]).toEqual({ loading: false, data: { count: 1 } });
		expect(container.querySelector("[data-count]")?.getAttribute("data-loading")).toBe("false");

		await act(async () => {
			deferred.resolve({ count: 2 });
		});
		expect(container.querySelector("[data-count]")?.getAttribute("data-count")).toBe("2");
	});

	it("isolates cache spaces across window.vomp replacements", async () => {
		await prefetchCachedResource("omp:key", async () => "scope-a");
		window.vomp = { platform: "linux", invoke: vi.fn(), on: () => () => {} } as unknown as typeof window.vomp;
		const seen: Array<string | null> = [];
		const pending = Promise.withResolvers<string>();

		function Probe() {
			const res = useCachedResource("omp:key", () => pending.promise, []);
			seen.push(res.data);
			return null;
		}

		await act(async () => {
			root.render(createElement(Probe));
		});
		expect(seen[0]).toBeNull();
		await act(async () => pending.resolve("scope-b"));
		expect(seen.at(-1)).toBe("scope-b");
	});

	it("synchronizes setData across mounted hooks sharing the same cache key", async () => {
		const loadA = async () => "initial";
		let triggerUpdate!: () => void;

		function Consumer({ id, writer = false }: { id: string; writer?: boolean }) {
			const res = useCachedResource("omp:shared", loadA, []);
			if (writer) {
				triggerUpdate = () => res.setData("updated");
			}
			return createElement("span", { "data-consumer": id }, res.data ?? "");
		}

		await act(async () => {
			root.render(
				createElement("div", null, createElement(Consumer, { id: "a", writer: true }), createElement(Consumer, { id: "b" })),
			);
		});
		expect(container.querySelector('[data-consumer="b"]')?.textContent).toBe("initial");

		await act(async () => {
			triggerUpdate();
		});
		expect(container.querySelector('[data-consumer="a"]')?.textContent).toBe("updated");
		expect(container.querySelector('[data-consumer="b"]')?.textContent).toBe("updated");
	});

	it("tracks concurrent sync operations via useOmpSyncStatus", async () => {
		function SyncProbe() {
			const status = useOmpSyncStatus();
			return createElement("output", { "data-sync": status }, status);
		}

		await act(async () => {
			root.render(createElement(SyncProbe));
		});
		expect(container.querySelector("[data-sync]")?.textContent).toBe("idle");

		await act(async () => beginOmpSync());
		await act(async () => beginOmpSync());
		expect(container.querySelector("[data-sync]")?.textContent).toBe("syncing");

		await act(async () => endOmpSync(true));
		expect(container.querySelector("[data-sync]")?.textContent).toBe("syncing");

		await act(async () => endOmpSync(false));
		expect(container.querySelector("[data-sync]")?.textContent).toBe("error");

		await act(async () => {
			beginOmpSync();
			endOmpSync(true);
		});
		expect(container.querySelector("[data-sync]")?.textContent).toBe("synced");
	});
});
