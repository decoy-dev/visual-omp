const IPC_ERROR_PREFIX_RE = /^Error invoking remote method '[^']*':\s*(?:[A-Za-z]*Error:\s*)*/;

/** Preserve an Error's message and stringify non-Error failures consistently. */
export const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** Strip Electron's IPC remote-method wrapper prefix while preserving the underlying cause message. */
export function stripIpcError(error: unknown): string {
	return errorText(error).replace(IPC_ERROR_PREFIX_RE, "");
}
