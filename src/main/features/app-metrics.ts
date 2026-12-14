import "@shared/contracts/app-metrics";
import { cpus } from "node:os";
import { app, BrowserWindow } from "electron";
import { handle } from "../ipc";
import { AppMetricsSampler, ChildMemoryTracker, getOmpPids } from "../services/app-metrics";

export function register(): void {
	const sampler = new AppMetricsSampler(() => app.getAppMetrics(), cpus().length);
	const childMemory = new ChildMemoryTracker(getOmpPids);
	handle("app:metrics", reset => {
		if (typeof reset !== "boolean") throw new Error("Invalid app metrics request");
		// Electron also updates document.visibilityState on hide/minimize. Refuse native
		// sampling here as well, including the brief interval before that DOM event arrives.
		if (!BrowserWindow.getAllWindows().some(window => !window.isDestroyed() && window.isVisible() && !window.isMinimized())) {
			sampler.reset();
			childMemory.reset();
			return { cpuPercent: null, memoryBytes: null };
		}
		const base = sampler.sample(reset);
		const child = childMemory.peek();
		if (child.ompProcessCount === 0) return base;
		return {
			...base,
			ompMemoryBytes: child.ompMemoryBytes,
			ompProcessCount: child.ompProcessCount,
		};
	});
}
