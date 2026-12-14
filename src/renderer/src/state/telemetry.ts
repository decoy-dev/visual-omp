import type { RendererErrorKind, RendererErrorReport, RendererErrorType } from "@shared/ipc";
import { useApp } from "./app";

const ERROR_TYPES = new Set<RendererErrorType>([
	"Error",
	"TypeError",
	"RangeError",
	"ReferenceError",
	"SyntaxError",
	"URIError",
	"EvalError",
	"AggregateError",
]);

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Replace any POSIX or Windows home directory path with `~` before telemetry crosses IPC. */
export function redactHomePaths(text: string, homeDir: string | null | undefined): string {
	if (!text) return text;
	let out = text;
	const trimmed = homeDir?.replace(/[\\/]+$/, "");
	if (trimmed) {
		const variants = new Set([trimmed, trimmed.replaceAll("\\", "/"), trimmed.replaceAll("/", "\\")]);
		const ordered = [...variants].filter(Boolean).sort((a, b) => b.length - a.length);
		for (const variant of ordered) {
			out = out.replace(new RegExp(escapeRegExp(variant), "gi"), () => "~");
		}
	}
	// Fallback redaction for common POSIX and Windows user directories if homeDir was unset or different.
	out = out.replace(/(?:^|(?<=[\s("'`=,]))\/(?:Users|home)\/[^/\s)"'`]+/gi, "~");
	out = out.replace(/[A-Za-z]:(?:\\\\|\/|\\)Users(?:\\\\|\/|\\)[^/\\\s)"'`]+/gi, "~");
	return out;
}

export function classifyErrorType(error: unknown): RendererErrorType {
	if (error instanceof Error) {
		return ERROR_TYPES.has(error.name as RendererErrorType) ? (error.name as RendererErrorType) : "Error";
	}
	return "NonError";
}

function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message || error.name || "Error";
	if (typeof error === "string") return error;
	try {
		return String(error);
	} catch {
		return "NonError";
	}
}

export function reportRendererError(
	kind: RendererErrorKind,
	error: unknown,
	extra?: { filename?: string; scope?: "app" | "chat" | "pane"; stack?: string },
): void {
	const state = useApp.getState();
	if (state.prefs?.sendCrashReports !== true) return;
	const bridge = window.vomp;
	if (!bridge) return;
	const home = state.homeDir;
	const rawStack = extra?.stack ?? (error instanceof Error ? error.stack : undefined);
	const report: RendererErrorReport = {
		kind,
		errorType: classifyErrorType(error),
		message: redactHomePaths(errorMessage(error), home).slice(0, 4096),
		...(rawStack ? { stack: redactHomePaths(rawStack, home).slice(0, 16_384) } : {}),
		...(extra?.filename ? { filename: redactHomePaths(extra.filename, home).slice(0, 2048) } : {}),
		...(extra?.scope ? { scope: extra.scope } : {}),
	};
	void bridge.invoke("app:rendererError", report).catch(() => {});
}

let activeTeardown: (() => void) | null = null;

/** Listen for uncaught renderer JS errors and promise rejections; returns a cleanup handle. */
export function installRendererErrorTelemetry(): () => void {
	if (typeof window === "undefined") return () => {};
	activeTeardown?.();
	const onError = (event: ErrorEvent) => {
		reportRendererError("error", event.error ?? event.message, {
			filename: event.filename || undefined,
		});
	};
	const onRejection = (event: PromiseRejectionEvent) => {
		reportRendererError("unhandledrejection", event.reason);
	};
	window.addEventListener("error", onError);
	window.addEventListener("unhandledrejection", onRejection);
	const cleanup = () => {
		window.removeEventListener("error", onError);
		window.removeEventListener("unhandledrejection", onRejection);
		if (activeTeardown === cleanup) activeTeardown = null;
	};
	activeTeardown = cleanup;
	return cleanup;
}
