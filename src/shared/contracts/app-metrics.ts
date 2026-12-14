export interface AppMetrics {
	/** Percentage of total logical CPU capacity, measured between two native snapshots. */
	cpuPercent: number | null;
	/** Sum of Electron process working sets in bytes. Shared pages can be counted more than once. */
	memoryBytes: number | null;
	/** Resident memory in bytes summed across live child omp processes managed by this app, or null if unavailable. */
	ompMemoryBytes?: number | null;
	/** Number of live child omp processes included in the measurement. */
	ompProcessCount?: number;
}

declare module "../ipc" {
	interface IpcInvokeMap {
		"app:metrics": { args: [reset: boolean]; result: AppMetrics };
	}
}
