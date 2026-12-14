/**
 * Minimal MCP client for `mcp:test`: one short-lived connection over stdio (newline-delimited JSON-RPC),
 * Streamable HTTP (POST with JSON or SSE responses, `Mcp-Session-Id`, `MCP-Protocol-Version`) or legacy SSE
 * (GET event stream + `endpoint` event + POSTs). Mirrors omp's handshake (packages/coding-agent/src/mcp/client.ts)
 * and its pre-connect `env`/`headers` resolution (mcp/manager.ts + config/resolve-config-value.ts).
 */
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { z } from "zod";
import type {
	McpPromptInfo,
	McpResourceInfo,
	McpServerConfig,
	McpTestResult,
	McpToolInfo,
	McpTransport,
} from "@shared/contracts/mcp";
import { resolveExecutable } from "../../services/executable";
import { expandEnvVarsDeep, JsonRecord, normalizeEntry, transportOf, validateServerConfig } from "./config";
import { LegacySseTransport, StreamableHttpTransport } from "./http-transport";
import { MCP_PROTOCOL_VERSION, RpcSession, TestFailure } from "./rpc";
import { StdioTransport } from "./stdio-transport";

export { fetchMcp, readBoundedText } from "./http-transport";
export {
	MAX_HTTP_BODY_BYTES,
	MAX_SSE_EVENT_BYTES,
	MCP_PROTOCOL_VERSION,
	type SseEvent,
	SseParser,
	splitLines,
} from "./rpc";
export { formatWindowsBatchCommand, resolveWindowsStdioTarget } from "./stdio-transport";

const COMMAND_VALUE_TIMEOUT_MS = 10_000;
const MAX_PAGES = 50;

export interface TestRequest {
	config: McpServerConfig;
	/** Project directory (stdio default cwd, `!command` cwd, advertised root). */
	cwd?: string;
	timeoutMs: number;
	/** Base environment (the user's login-shell env). */
	env: NodeJS.ProcessEnv;
	clientInfo: { name: string; version: string };
}

// ---------------------------------------------------------------------------------------------------------------
// Value resolution
// ---------------------------------------------------------------------------------------------------------------

/** Run a `!command` value: trimmed stdout, or undefined on failure/timeout/blank output. */
async function runCommandValue(command: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
	const windows = process.platform === "win32";
	const shell = windows
		? (await resolveExecutable(env.ComSpec ?? env.COMSPEC ?? "", env)) ?? await resolveExecutable("cmd.exe", env)
		: "/bin/sh";
	if (!shell) return undefined;
	const { promise, resolve } = Promise.withResolvers<string | undefined>();
	execFile(
		shell,
		windows ? ["/d", "/s", "/c", command] : ["-c", command],
		{ cwd, env, timeout: COMMAND_VALUE_TIMEOUT_MS, windowsHide: true },
		(error, stdout) => {
			const value = String(stdout).trim();
			resolve(error || !value ? undefined : value);
		},
	);
	return promise;
}

/** omp's `resolveConfigValue`: `!cmd` -> stdout; a set env var name -> its value; otherwise the literal. */
async function resolveValues(
	values: Record<string, string>,
	literalKeys: ReadonlySet<string>,
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<Record<string, string>> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(values)) {
		if (literalKeys.has(key)) {
			out[key] = value;
			continue;
		}
		const resolved = value.startsWith("!")
			? await runCommandValue(value.slice(1).trim(), cwd, env)
			: env[value] || value;
		if (resolved) out[key] = resolved;
	}
	return out;
}

const StringArray = z.array(z.string());

// ---------------------------------------------------------------------------------------------------------------
// Result parsing
// ---------------------------------------------------------------------------------------------------------------

const InitializeResult = z.looseObject({
	protocolVersion: z.string(),
	capabilities: JsonRecord.catch({}),
	serverInfo: z
		.looseObject({ name: z.string(), version: z.string().catch(""), title: z.string().optional() })
		.optional()
		.catch(undefined),
	instructions: z.string().optional().catch(undefined),
});
const Cursor = z.string().optional().catch(undefined);
const Text = z.string().optional().catch(undefined);
const ToolsPage = z.looseObject({
	tools: z.array(z.looseObject({ name: z.string(), title: Text, description: Text, inputSchema: z.unknown() })),
	nextCursor: Cursor,
});
const PromptsPage = z.looseObject({
	prompts: z.array(
		z.looseObject({
			name: z.string(),
			title: Text,
			description: Text,
			arguments: z
				.array(z.looseObject({ name: z.string(), description: Text, required: z.boolean().optional().catch(undefined) }))
				.optional()
				.catch(undefined),
		}),
	),
	nextCursor: Cursor,
});
const ResourcesPage = z.looseObject({
	resources: z.array(
		z.looseObject({ uri: z.string(), name: z.string().catch(""), title: Text, description: Text, mimeType: Text }),
	),
	nextCursor: Cursor,
});

async function paginate<T, P extends { nextCursor?: string }>(
	session: RpcSession,
	method: string,
	schema: z.ZodType<P>,
	pick: (page: P) => T[],
): Promise<T[]> {
	const items: T[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < MAX_PAGES; page++) {
		const result = schema.safeParse(await session.request(method, cursor ? { cursor } : {}));
		if (!result.success) throw new TestFailure(`Malformed ${method} result: ${result.error.issues[0]?.message ?? "invalid"}`);
		items.push(...pick(result.data));
		cursor = result.data.nextCursor;
		if (!cursor) break;
	}
	return items;
}

// ---------------------------------------------------------------------------------------------------------------
// Test driver
// ---------------------------------------------------------------------------------------------------------------

/** Connect to `request.config`, handshake, list capabilities, always tear down. Never rejects. */
export async function testServer(request: TestRequest): Promise<McpTestResult> {
	const started = performance.now();
	const rootDir = request.cwd ?? homedir();
	const errors: string[] = [];
	const unresolved = new Set<string>();
	const expanded = JsonRecord.parse(expandEnvVarsDeep(request.config, request.env, unresolved));
	const config = normalizeEntry(expanded, "native", errors);
	const transport: McpTransport = transportOf(config);
	const result: McpTestResult = {
		ok: false,
		transport,
		stage: "config",
		error: null,
		timedOut: false,
		authRequired: false,
		authChallenge: null,
		httpStatus: null,
		exitCode: null,
		exitSignal: null,
		durationMs: 0,
		command: transport === "stdio" && config.command ? [config.command, ...(config.args ?? [])] : null,
		url: transport === "stdio" ? null : (config.url ?? null),
		unresolvedVars: [...unresolved].sort(),
		serverInfo: null,
		protocolVersion: null,
		capabilities: null,
		instructions: null,
		tools: [],
		prompts: [],
		resources: [],
		listErrors: [],
		stderr: "",
	};

	const session = new RpcSession(rootDir);
	let stdio: StdioTransport | null = null;
	const deadline = Promise.withResolvers<never>();
	// The deadline may fire outside any race (e.g. during teardown); never let it surface as unhandled.
	deadline.promise.catch(() => undefined);
	const timer = setTimeout(
		() => deadline.reject(new TestFailure(`Timed out after ${request.timeoutMs} ms`, { timedOut: true })),
		request.timeoutMs,
	);
	const bounded = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, deadline.promise]);

	try {
		const invalid = validateServerConfig("test", config);
		if (invalid.length > 0) throw new TestFailure(invalid.map(message => message.replace('Server "test": ', "")).join("; "));
		if (errors.length > 0) throw new TestFailure(errors.join("; "));

		if (transport === "stdio") {
			const cwd = config.cwd ?? rootDir;
			const cwdStat = await stat(cwd).catch(() => null);
			if (!cwdStat?.isDirectory()) throw new TestFailure(`Working directory does not exist: ${cwd}`, { stage: "spawn" });
			const literal = new Set(
				config.envPolicy === "literal" ? Object.keys(config.env ?? {}) : StringArray.catch([]).parse(config.envLiteralKeys),
			);
			const extraEnv = await bounded(resolveValues(config.env ?? {}, literal, rootDir, request.env));
			result.stage = "spawn";
			stdio = new StdioTransport(config.command ?? "", config.args ?? [], cwd, { ...request.env, ...extraEnv }, session);
			session.transport = stdio;
		} else {
			const url = config.url ?? "";
			let parsedUrl: URL;
			try {
				parsedUrl = new URL(url);
			} catch {
				throw new TestFailure(`Invalid URL: ${url}`);
			}
			if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
				throw new TestFailure(`Unsupported server URL scheme: ${parsedUrl.protocol}`);
			}
			const headers =
				config.headerPolicy === "origin-locked"
					? (config.headers ?? {})
					: await bounded(resolveValues(config.headers ?? {}, new Set(), rootDir, request.env));
			result.stage = "connect";
			session.transport =
				transport === "http" ? new StreamableHttpTransport(url, headers, session) : new LegacySseTransport(url, headers, session);
		}

		await bounded(session.transport.open());
		result.stage = "initialize";
		const init = InitializeResult.safeParse(
			await bounded(
				session.request("initialize", {
					protocolVersion: MCP_PROTOCOL_VERSION,
					capabilities: { roots: { listChanged: false } },
					clientInfo: request.clientInfo,
				}),
			),
		);
		if (!init.success) throw new TestFailure(`Malformed initialize result: ${init.error.issues[0]?.message ?? "invalid"}`);
		result.protocolVersion = init.data.protocolVersion;
		result.capabilities = init.data.capabilities;
		result.instructions = init.data.instructions ?? null;
		const info = init.data.serverInfo;
		result.serverInfo = info ? { name: info.name, version: info.version, title: info.title ?? null } : null;
		session.transport.setProtocolVersion(init.data.protocolVersion);
		await bounded(session.notify("notifications/initialized"));

		result.stage = "list";
		const capabilities = init.data.capabilities;
		if (capabilities.tools !== undefined) {
			result.tools = await bounded(
				paginate(session, "tools/list", ToolsPage, page =>
					page.tools.map(
						(tool): McpToolInfo => ({
							name: tool.name,
							title: tool.title ?? null,
							description: tool.description ?? null,
							inputSchema: tool.inputSchema ?? null,
						}),
					),
				),
			);
		}
		if (capabilities.prompts !== undefined) {
			try {
				result.prompts = await bounded(
					paginate(session, "prompts/list", PromptsPage, page =>
						page.prompts.map(
							(prompt): McpPromptInfo => ({
								name: prompt.name,
								title: prompt.title ?? null,
								description: prompt.description ?? null,
								arguments: (prompt.arguments ?? []).map(arg => ({
									name: arg.name,
									description: arg.description ?? null,
									required: arg.required ?? false,
								})),
							}),
						),
					),
				);
			} catch (error) {
				if (error instanceof TestFailure && error.details.timedOut) throw error;
				result.listErrors.push(`prompts/list: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		if (capabilities.resources !== undefined) {
			try {
				result.resources = await bounded(
					paginate(session, "resources/list", ResourcesPage, page =>
						page.resources.map(
							(resource): McpResourceInfo => ({
								uri: resource.uri,
								name: resource.name,
								title: resource.title ?? null,
								description: resource.description ?? null,
								mimeType: resource.mimeType ?? null,
							}),
						),
					),
				);
			} catch (error) {
				if (error instanceof TestFailure && error.details.timedOut) throw error;
				result.listErrors.push(`resources/list: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		result.stage = "done";
		result.ok = true;
	} catch (error) {
		const failure = error instanceof TestFailure ? error : new TestFailure(error instanceof Error ? error.message : String(error));
		const details = failure.details;
		result.error = failure.message;
		result.stage = details.stage ?? result.stage;
		result.timedOut = details.timedOut ?? false;
		result.httpStatus = details.httpStatus ?? null;
		result.authRequired = details.httpStatus === 401 || details.httpStatus === 403;
		result.authChallenge = details.authChallenge ?? null;
		result.exitCode = details.exitCode ?? null;
		result.exitSignal = details.exitSignal ?? null;
	} finally {
		clearTimeout(timer);
		// Always tear down: close stdin/streams, kill the child process tree, end the HTTP session.
		await (session.hasTransport ? session.transport.close() : Promise.resolve()).catch(() => undefined);
	}
	result.stderr = stdio?.stderr ?? "";
	result.durationMs = Math.round(performance.now() - started);
	return result;
}
