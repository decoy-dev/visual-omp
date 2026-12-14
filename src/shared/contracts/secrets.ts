/**
 * Masked secret summaries for omp `/secrets` UI.
 * Never includes raw secret values over IPC or in renderer state.
 */

export interface SecretSummary {
	id?: number | string;
	name: string;
	handle?: string;
	masked?: string;
	scope?: string;
}

declare module "../ipc" {
	interface IpcInvokeMap {
		/** List masked secret handles for omp 19.4.2+ (never returns raw secret values). */
		"secrets:list": { args: [cwd?: string]; result: SecretSummary[] };
	}
}
