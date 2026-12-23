import { z } from "zod";
import type { InvokeChannel, IpcInvokeMap } from "@shared/ipc";
import { AdvisorDocSchema, AdvisorScopeSchema } from "@shared/contracts/advisor";
import {
	ModeRequestSchema,
	NativeCompactOptionsSchema,
	NativeModelTargetSchema,
	NativePlanReviewRequestSchema,
	NativeServiceTierRequestSchema,
	NativeThinkingLevelSchema,
} from "@shared/contracts/native";

const str = z.string();
const nonEmptyStr = z.string().min(1);
const bool = z.boolean();
const finiteNum = z.number().finite();
const int = z.number().int();
const nonNegInt = z.number().int().nonnegative();
const posInt = z.number().int().positive();
const strArr = z.array(str);
const plainObj = z.record(str, z.unknown());
const jsonVal = z.custom<unknown>(value => {
	if (value === undefined) return false;
	if (value === null || typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value);
	return typeof value === "object";
}, "Expected a JSON value");

const emptyArgs = z.tuple([]);

const settingScope = z.enum(["global", "project"]);
const roleThinking = z.enum(["inherit", "off", "minimal", "low", "medium", "high", "xhigh", "max", "persistent", "auto"]);
const approvalMode = z.enum(["always-ask", "always-ask-cached", "write", "yolo"]);
const approvalPolicy = z.enum(["allow", "prompt", "deny"]);

const agentWritableScope = z.enum(["user", "project"]);
const agentThinkingLevel = z.enum(["inherit", "off", "minimal", "low", "medium", "high", "xhigh", "max", "persistent", "auto"]);
const agentDraftFields = {
	name: str.optional(),
	description: str.optional(),
	systemPrompt: str.optional(),
	tools: strArr.nullable().optional(),
	spawns: z.union([strArr, z.literal("*")]).nullable().optional(),
	model: strArr.nullable().optional(),
	thinkingLevel: agentThinkingLevel.nullable().optional(),
	output: jsonVal.nullable().optional(),
	structured: bool.nullable().optional(),
	blocking: bool.nullable().optional(),
	autoloadSkills: strArr.nullable().optional(),
	readSummarize: bool.nullable().optional(),
	prewalk: z.union([bool, str]).nullable().optional(),
	advisor: z.union([bool, str]).nullable().optional(),
};
const agentDraft = z.object(agentDraftFields).passthrough();
const agentCreateDraft = z.object({ ...agentDraftFields, name: str, description: str, systemPrompt: str }).passthrough();

const attentionState = z.object({
	count: nonNegInt,
	alert: bool,
	overlay: z.object({ image: str, description: str }).nullable(),
});

const rendererErrorReport = z.object({
	kind: z.enum(["error", "unhandledrejection", "boundary"]),
	errorType: z.enum(["Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "URIError", "EvalError", "AggregateError", "NonError"]),
	message: z.string().max(4096),
	stack: z.string().max(16_384).optional(),
	filename: z.string().max(2048).optional(),
	scope: z.enum(["app", "chat", "pane"]).optional(),
});

const btwTopic = z.object({ id: nonEmptyStr, scope: nonEmptyStr.optional() }).strict();
const btwScope = z.object({ generation: int, epoch: int }).strict();

const mcpTarget = z.union([
	z.object({ scope: z.literal("user") }),
	z.object({ scope: z.literal("project"), cwd: str }),
]);
const mcpServerConfig = z.object({
	type: z.enum(["stdio", "http", "sse"]).optional(),
	command: str.optional(),
	args: strArr.optional(),
	env: z.record(str, str).optional(),
	cwd: str.optional(),
	url: str.optional(),
	headers: z.record(str, str).optional(),
	enabled: bool.optional(),
	timeout: z.number().finite().nonnegative().optional(),
	requestIdFormat: z.enum(["number", "string"]).optional(),
	instructions: bool.optional(),
	auth: plainObj.optional(),
	oauth: plainObj.optional(),
}).passthrough();
const mcpToggleOptions = z.object({ cwd: str.nullable().optional(), sourcePath: str.optional() });
const mcpReauthOptions = z.object({ scope: z.enum(["user", "project"]), cwd: str.optional() });
const mcpTestOptions = z.object({
	cwd: str.optional(),
	timeoutMs: posInt.optional(),
	automatic: bool.optional(),
	serverId: str.optional(),
	serverName: str.optional(),
});

const previewSequencePattern = z.object({
	folder: str,
	prefix: str,
	digits: int.nullable(),
	suffix: str,
});

const skillRegistryFields = {
	cwd: str,
	global: bool.optional(),
	opId: str.optional(),
};

const hostStartOptions = z.object({
	cwd: nonEmptyStr,
	resumeFile: str.optional(),
	restore: bool.optional(),
	extraArgs: strArr.optional(),
	cols: posInt.optional(),
	rows: posInt.optional(),
});

const terminalStartOptions = z.object({
	cwd: nonEmptyStr,
	command: str.optional(),
	cols: posInt.optional(),
	rows: posInt.optional(),
});

/** Exact argument tuple schemas for every invoke IPC channel declared across shared contracts. */
export const IPC_INVOKE_SCHEMAS = {
	"advisor:beginApply": z.tuple([str, AdvisorScopeSchema]),
	"advisor:finishApply": z.tuple([str]),
	"advisor:read": z.tuple([str, AdvisorScopeSchema]),
	"advisor:save": z.tuple([str, AdvisorScopeSchema, str, AdvisorDocSchema]),

	"agents:create": z.tuple([agentCreateDraft, agentWritableScope, str.nullable().optional()]),
	"agents:customize": z.tuple([str, agentWritableScope, str.nullable().optional(), bool.optional()]),
	"agents:delete": z.tuple([str]),
	"agents:list": z.tuple([str.nullable().optional(), bool.optional()]),
	"agents:read": z.tuple([str]),
	"agents:setEnabled": z.tuple([str, bool, str.nullable().optional()]),
	"agents:setModelOverride": z.tuple([str, strArr.nullable(), str.nullable().optional()]),
	"agents:update": z.tuple([str, agentDraft]),
	"agents:validate": z.tuple([str]),
	"agents:writeRaw": z.tuple([str, str]),

	"app:attention": z.tuple([attentionState]),
	"app:completionDiagnostic": z.tuple([z.unknown()]),
	"app:confirmQuit": z.tuple([bool]),
	"app:copyImage": z.tuple([str]),
	"app:diagnosticsTest": z.tuple([z.enum(["event", "renderer-crash"])]),
	"app:editors": emptyArgs,
	"app:emojiPanelSupported": emptyArgs,
	"app:fetchRemoteImage": z.tuple([str]),
	"app:greeting": emptyArgs,
	"app:info": emptyArgs,
	"app:metrics": z.tuple([z.boolean({ error: "Invalid app metrics request" })]),
	"app:notify": z.tuple([str, str, str.optional()]),
	"app:openExternal": z.tuple([str]),
	"app:openFile": z.tuple([str, z.literal("browser").optional()]),
	"app:openInEditor": z.tuple([str, posInt.optional(), str.nullable().optional()]),
	"app:openLogs": emptyArgs,
	"app:pickFolder": z.tuple([str.optional()]),
	"app:prefs:get": emptyArgs,
	"app:prefs:set": z.tuple([plainObj]),
	"app:rendererError": z.tuple([rendererErrorReport]),
	"app:saveImage": z.tuple([z.object({ dataUrl: str, name: str, title: str })]),
	"app:showEmojiPanel": emptyArgs,
	"app:showItem": z.tuple([str]),
	"app:visibility": z.tuple([z.enum(["hidden", "visible"])]),

	"btw:ask": z.tuple([str, str, btwScope]),
	"btw:close": z.tuple([str, btwTopic.nullable(), btwScope]),
	"btw:followUp": z.tuple([str, btwTopic, nonEmptyStr, btwScope]),
	"btw:inject": z.tuple([str, btwTopic, btwScope]),
	"btw:list": z.tuple([str]),
	"btw:select": z.tuple([str, btwTopic, btwScope]),
	"btw:stop": z.tuple([str, btwTopic, btwScope]),

	"collab:publish": z.tuple([str]),
	"collab:shared": z.tuple([str]),
	"collab:unpublish": z.tuple([str]),

	"composer:ackPrediction": z.tuple([str]),
	"composer:assist": z.tuple([str, int, z.object({ id: str.optional(), keywords: bool.optional(), text: str, cursor: nonNegInt, complete: bool })]),
	"composer:cancelAssist": z.tuple([str, int, str]),
	"composer:commands": z.tuple([str]),
	"composer:pickFiles": z.tuple([str]),
	"composer:predictFeedback": z.tuple([str, str, nonNegInt, str, bool]),
	"composer:predictWord": z.tuple([str, str, nonNegInt]),
	"composer:predictionCaptures": emptyArgs,
	"composer:releasePredictions": z.tuple([str, str]),
	"composer:retainPredictions": z.tuple([str, str]),
	"composer:retryPrediction": z.tuple([str]),
	"composer:saveTemp": z.tuple([z.instanceof(Uint8Array), str]),
	"composer:slashCommands": z.tuple([str, bool.optional()]),
	"composer:takePrediction": z.tuple([z.object({ hostId: str, generation: int, tabId: str, nativeDraft: str, expectedGhost: str })]),
	"composer:thumbnail": z.tuple([str]),
	"composer:voiceStart": z.tuple([str, str]),
	"composer:voiceStop": z.tuple([str]),

	"config:approval": z.tuple([str.optional()]),
	"config:approval:forget": emptyArgs,
	"config:approval:setMode": z.tuple([approvalMode, settingScope, str.optional()]),
	"config:approval:setPolicy": z.tuple([str, approvalPolicy.nullable(), settingScope, str.optional()]),
	"config:get": z.tuple([str, str.optional()]),
	"config:list": z.tuple([str.optional()]),
	"config:models": z.tuple([str.optional(), bool.optional()]),
	"config:models:refresh": z.tuple([str.optional(), bool.optional()]),
	"config:presets": z.tuple([str.optional()]),
	"config:presets:apply": z.tuple([str, str.optional()]),
	"config:presets:delete": z.tuple([str, str.optional()]),
	"config:presets:save": z.tuple([str, str.optional()]),
	"config:reset": z.tuple([str, settingScope, str.optional()]),
	"config:roles": z.tuple([str.optional()]),
	"config:roles:fallbacks": z.tuple([str, strArr.nullable(), z.object({ cwd: str.optional(), scope: settingScope.optional() }).optional()]),
	"config:roles:set": z.tuple([
		str,
		z.object({ model: str, thinking: roleThinking.nullable().optional() }).nullable(),
		z.object({ cwd: str.optional(), scope: settingScope.optional() }).optional(),
	]),
	"config:set": z.tuple([str, jsonVal, settingScope, str.optional()]),
	"config:unwatch": z.tuple([str.optional()]),
	"config:watch": z.tuple([str.optional()]),

	"extensions:saveText": z.tuple([
		z.object({
			title: str,
			defaultName: str,
			content: str,
			filters: z.array(z.object({ name: str, extensions: strArr })).optional(),
		}),
	]),
	"extensions:spend": z.tuple([posInt.optional()]),
	"extensions:statsDashboard": emptyArgs,

	"fs:exists": z.tuple([str]),
	"fs:files": z.tuple([
		str,
		z
			.union([
				str,
				z.object({
					query: str.optional(),
					limit: posInt.optional(),
					mode: z.enum(["mention", "palette"]).optional(),
				}),
			])
			.optional(),
	]),
	"fs:list": z.tuple([str]),
	"fs:resolveRefs": z.tuple([
		z.object({
			refs: strArr,
			bases: strArr,
			toolBases: strArr.optional(),
			files: strArr.optional(),
		}),
	]),
	"fs:usableDirectory": z.tuple([str]),

	"gh:auth": emptyArgs,
	"gh:ciFailures": z.tuple([str, z.object({ maxLines: posInt.optional() }).optional()]),
	"gh:prCreate": z.tuple([str, z.object({ title: str, body: str, draft: bool.optional(), base: str.optional() })]),
	"gh:prStatus": z.tuple([str]),

	"git:branchCommits": z.tuple([str, str.nullable()]),
	"git:branchCreate": z.tuple([str, str]),
	"git:branches": z.tuple([str]),
	"git:clone": z.tuple([z.object({ id: str, url: str, parentDir: str, name: str.optional(), branch: str.optional(), depth: posInt.optional() })]),
	"git:cloneCancel": z.tuple([str]),
	"git:commit": z.tuple([str, z.object({ message: str, stage: z.union([z.literal("all"), z.literal("staged"), strArr]).optional(), amend: bool.optional(), push: bool.optional() })]),
	"git:commitAi": z.tuple([str, z.object({ context: str.optional(), model: str.optional(), push: bool.optional(), changelog: bool.optional() }).optional()]),
	"git:commitCancel": z.tuple([str]),
	"git:commitMessage": z.tuple([str, z.object({ context: str.optional(), model: str.optional() }).optional()]),
	"git:diff": z.tuple([str, z.object({ commit: str.optional(), paths: strArr.optional(), context: nonNegInt.optional(), ignoreWhitespace: bool.optional(), untracked: bool.optional() }).optional()]),
	"git:discard": z.tuple([str, strArr]),
	"git:init": z.tuple([str, z.object({ initialBranch: str.optional() }).optional()]),
	"git:log": z.tuple([str, z.object({ limit: posInt.optional(), skip: nonNegInt.optional(), head: str.optional() }).optional()]),
	"git:prContext": z.tuple([str]),
	"git:prWrite": z.tuple([str, str.nullable()]),
	"git:push": z.tuple([str]),
	"git:repo": z.tuple([str]),
	"git:stageOnly": z.tuple([str, strArr]),
	"git:status": z.tuple([str]),
	"git:switch": z.tuple([str, str]),
	"git:unwatch": z.tuple([str]),
	"git:watch": z.tuple([str]),
	"git:worktreeAdd": z.tuple([str, z.object({ path: str, branch: str.optional(), base: str.optional(), detach: bool.optional() })]),
	"git:worktreeRemove": z.tuple([str, str, bool.optional()]),
	"git:worktrees": z.tuple([str, z.object({ status: bool.optional() }).optional()]),

	"host:ack-editor-restore": z.tuple([str, str]),
	"host:ack-submission": z.tuple([str, str]),
	"host:keys": z.tuple([str, str, int.optional(), int.optional()]),
	"host:list": emptyArgs,
	"host:prepare-restart": z.tuple([str, int, int.optional()]),
	"host:retry-editor-restore": z.tuple([str, str]),
	"host:setCompactAt": z.tuple([str, int, str, finiteNum.nullable()]),
	"host:start": z.tuple([hostStartOptions]),
	"host:stop": z.tuple([str, z.enum(["normal", "editor-recovery"]).optional()]),
	"host:submit": z.tuple([str, str, z.enum(["steer", "followUp"]).optional(), str.optional(), str.optional()]),
	"host:take-editor-restore": z.tuple([str, int, int, str, str, str]),
	"host:tsp-advisor": z.tuple([str, int, plainObj, int]),
	"host:tsp-answer": z.tuple([str, int, plainObj, int]),
	"host:tsp-event": z.tuple([str, int, plainObj, int]),
	"host:tsp-questions": z.tuple([str, plainObj]),
	"host:tsp-resize": z.tuple([str, posInt]),
	"host:tsp-snapshot": z.tuple([str]),
	"host:tsp-tree-activate": z.tuple([str, int, int, str, str, str]),

	"mcp:add": z.tuple([mcpTarget, str, mcpServerConfig]),
	"mcp:disable": z.tuple([str, mcpToggleOptions.optional()]),
	"mcp:enable": z.tuple([str, mcpToggleOptions.optional()]),
	"mcp:file:read": z.tuple([mcpTarget]),
	"mcp:file:write": z.tuple([mcpTarget, str]),
	"mcp:list": z.tuple([str.nullable()]),
	"mcp:preset:build": z.tuple([str, z.record(str, z.union([str, strArr]))]),
	"mcp:presets": emptyArgs,
	"mcp:reauth": z.tuple([str, mcpReauthOptions]),
	"mcp:remove": z.tuple([mcpTarget, str]),
	"mcp:test": z.tuple([mcpServerConfig, mcpTestOptions.optional()]),
	"mcp:update": z.tuple([mcpTarget, str, mcpServerConfig, str.optional()]),

	"memory:delete": z.tuple([str]),
	"memory:forProject": z.tuple([str]),
	"memory:list": z.tuple([str, z.object({ query: str.optional(), limit: posInt.optional(), offset: nonNegInt.optional() }).optional()]),
	"memory:mentalModels": z.tuple([str.optional()]),
	"memory:read": z.tuple([str]),
	"memory:scopes": z.tuple([z.enum(["local", "mnemopi", "sharpshooter"]).optional()]),
	"memory:status": emptyArgs,

	"native:asyncWork": z.tuple([str, int]),
	"native:compact": z.tuple([str, int, NativeCompactOptionsSchema.optional()]),
	"native:contextBreakdown": z.tuple([str, int]),
	"native:contextUsage": z.tuple([str, int]),
	"native:resolvePlanReview": z.tuple([str, int, NativePlanReviewRequestSchema]),
	"native:sessionAccounts": z.tuple([str, int]),
	"native:setMode": z.tuple([str, ModeRequestSchema]),
	"native:setModel": z.tuple([str, int, NativeModelTargetSchema]),
	"native:setServiceTier": z.tuple([str, int, NativeServiceTierRequestSchema]),
	"native:setSessionName": z.tuple([str, int, str]),
	"native:setThinkingLevel": z.tuple([str, int, NativeThinkingLevelSchema]),
	"native:snapshot": z.tuple([str]),

	"omp:status": z.tuple([bool.optional()]),

	"panes:inspect": z.tuple([str]),
	"panes:planFile": z.tuple([str]),
	"panes:readBlob": z.tuple([str]),
	"panes:readFile": z.tuple([str]),
	"panes:readPdf": z.tuple([str]),
	"panes:scanMade": z.tuple([z.array(z.object({ paths: strArr, start: finiteNum, end: finiteNum }))]),
	"panes:thumbnail": z.tuple([str]),

	"plan:read": z.tuple([str]),

	"plugins:cancel": z.tuple([str]),
	"plugins:config:delete": z.tuple([str, str, str.optional()]),
	"plugins:config:get": z.tuple([str, str.optional()]),
	"plugins:config:set": z.tuple([str, str, str, str.optional()]),
	"plugins:config:validate": z.tuple([str.optional()]),
	"plugins:discover": z.tuple([str.optional(), str.optional()]),
	"plugins:doctor": z.tuple([z.object({ fix: bool.optional(), cwd: str.optional() }).optional()]),
	"plugins:features:get": z.tuple([str, str.optional()]),
	"plugins:features:set": z.tuple([str, strArr, str.optional()]),
	"plugins:install": z.tuple([z.object({ spec: str, scope: z.enum(["user", "project"]).optional(), force: bool.optional(), cwd: str.optional(), opId: str.optional() })]),
	"plugins:list": z.tuple([str.optional()]),
	"plugins:marketplace:add": z.tuple([str, str.optional()]),
	"plugins:marketplace:list": emptyArgs,
	"plugins:marketplace:remove": z.tuple([str, str.optional()]),
	"plugins:marketplace:update": z.tuple([str.optional(), str.optional()]),
	"plugins:setEnabled": z.tuple([str, bool, z.object({ scope: z.enum(["user", "project"]).optional(), cwd: str.optional() }).optional()]),
	"plugins:uninstall": z.tuple([z.object({ name: str, scope: z.enum(["user", "project"]).optional(), cwd: str.optional(), opId: str.optional() })]),
	"plugins:upgrade": z.tuple([z.object({ id: str.optional(), scope: z.enum(["user", "project"]).optional(), cwd: str.optional(), opId: str.optional() })]),

	"preview:grant": z.tuple([z.object({ path: str, root: str.nullable(), related: strArr, fileOnly: bool.optional() })]),
	"preview:live": z.tuple([str, nonNegInt, str]),
	"preview:officeTools": emptyArgs,
	"preview:prepare": z.tuple([str, nonNegInt, bool.optional()]),
	"preview:readBinary": z.tuple([str]),
	"preview:revoke": z.tuple([str]),
	"preview:saved": z.tuple([str]),
	"preview:slides": z.tuple([str, nonNegInt]),
	"preview:unwatch": z.tuple([str]),
	"preview:watch": z.tuple([z.object({ folder: str, named: strArr, sequences: z.array(previewSequencePattern), rendering: strArr.optional() })]),
	"preview:watchNamed": z.tuple([str, strArr, z.array(previewSequencePattern), strArr.optional()]),

	"project:add": z.tuple([str]),
	"project:checkName": z.tuple([str, str.optional()]),
	"project:create": z.tuple([z.object({ name: str, parentDir: str.optional() })]),
	"project:defaults": emptyArgs,
	"project:instructions": z.tuple([str]),
	"project:instructions:write": z.tuple([str, str, str]),
	"project:listDir": z.tuple([str]),
	"project:mkdir": z.tuple([str, str]),
	"project:paths": z.tuple([strArr]),
	"project:places": emptyArgs,
	"project:recent": z.tuple([posInt.optional()]),
	"project:remove": z.tuple([str]),
	"project:rules": z.tuple([str]),
	"project:rules:delete": z.tuple([str, str]),
	"project:rules:write": z.tuple([str, z.object({ name: str, description: str.nullable().optional(), globs: strArr.optional(), alwaysApply: bool.optional(), enabled: bool.optional(), body: str })]),

	"proofs:set": z.tuple([bool]),
	"proofs:status": emptyArgs,

	"providers:export": emptyArgs,
	"providers:import": emptyArgs,
	"providers:invalidate": emptyArgs,
	"providers:list": z.tuple([bool.optional()]),
	"providers:loginCommand": z.tuple([str.optional(), str.optional()]),
	"providers:logout": z.tuple([z.object({ credentialId: nonNegInt, provider: str, label: str, detail: str, type: z.enum(["api_key", "oauth"]), active: bool })]),

	"secrets:list": z.tuple([str.optional()]),

	"sessions:cancelHandoff": z.tuple([str]),
	"sessions:exportHandoff": z.tuple([str, str, str]),
	"sessions:find": z.tuple([str]),
	"sessions:follow": z.tuple([strArr]),
	"sessions:fork": z.tuple([str, str, str.optional()]),
	"sessions:handoff": z.tuple([str, str, str, str]),
	"sessions:helperFile": z.tuple([str, str]),
	"sessions:list": z.tuple([str]),
	"sessions:ownership": z.tuple([str]),
	"sessions:pin": z.tuple([str]),
	"sessions:projects": emptyArgs,
	"sessions:promptHistory": z.tuple([str]),
	"sessions:read": z.tuple([str]),
	"sessions:recent": z.tuple([nonNegInt]),
	"sessions:rename": z.tuple([str, str]),
	"sessions:resolve": z.tuple([str]),
	"sessions:size": z.tuple([str]),
	"sessions:snapshot": z.tuple([strArr.optional(), nonNegInt.optional()]),
	"sessions:summary": z.tuple([str]),
	"sessions:toolOutput": z.tuple([str, str, bool.optional()]),
	"sessions:trash": z.tuple([str]),

	"share:anonymize": z.tuple([str]),
	"share:defaultExport": z.tuple([str, str, bool]),
	"share:exportHtml": z.tuple([str, str.optional()]),
	"share:importSources": emptyArgs,
	"share:link": z.tuple([str, z.object({ gist: bool.optional() }).optional()]),
	"share:pack": z.tuple([str]),
	"share:unpack": emptyArgs,

	"shellviz:action": z.tuple([str, str]),
	"shellviz:cancel": z.tuple([str]),
	"shellviz:open": z.tuple([z.object({ requestId: str, file: str, toolCallId: str })]),
	"shellviz:openSnapshot": z.tuple([z.object({ requestId: str, toolCallId: str, sourceId: str, cwd: str, executionCwd: str.optional(), cdSeparator: z.literal(";").optional(), json: str, sourceRevision: int })]),
	"shellviz:release": z.tuple([str]),
	"shellviz:updateSnapshot": z.tuple([z.object({ handle: str, sourceId: str, sourceRevision: int, json: str, executionCwd: str.optional(), cdSeparator: z.literal(";").optional() })]),

	"skills:cancel": z.tuple([str]),
	"skills:forget": z.tuple([str, str.optional()]),
	"skills:list": z.tuple([str]),
	"skills:read": z.tuple([str]),
	"skills:registry:info": z.tuple([str]),
	"skills:registry:install": z.tuple([z.object({ ...skillRegistryFields, specs: strArr, yes: bool.optional() })]),
	"skills:registry:installed": z.tuple([str]),
	"skills:registry:search": z.tuple([str, z.enum(["relevance", "downloads", "recent"]).optional()]),
	"skills:registry:uninstall": z.tuple([z.object({ ...skillRegistryFields, names: strArr })]),
	"skills:registry:update": z.tuple([z.object({ ...skillRegistryFields, names: strArr, yes: bool.optional() })]),
	"skills:registry:version": z.tuple([str, str]),
	"skills:setEnabled": z.tuple([str, bool]),
	"skills:settings:get": emptyArgs,
	"skills:settings:set": z.tuple([plainObj]),

	"term:kill": z.tuple([str]),
	"term:resize": z.tuple([str, posInt, posInt]),
	"term:start": z.tuple([terminalStartOptions]),
	"term:write": z.tuple([str, str]),

	"updates:app:beginBrew": emptyArgs,
	"updates:app:brewSettled": emptyArgs,
	"updates:app:cancelDownload": emptyArgs,
	"updates:app:check": z.tuple([bool.optional(), bool.optional()]),
	"updates:app:download": z.tuple([str.optional(), bool.optional()]),
	"updates:app:install": emptyArgs,
	"updates:app:installedVersion": emptyArgs,
	"updates:app:operation": emptyArgs,
	"updates:app:outcome": emptyArgs,
	"updates:app:quit": z.tuple([bool]),
	"updates:app:reinstallInfo": emptyArgs,
	"updates:app:resume": emptyArgs,
	"updates:app:runInstaller": emptyArgs,
	"updates:app:switchComplete": z.tuple([bool]),
	"updates:app:switchInfo": emptyArgs,
	"updates:app:switchSettled": emptyArgs,
	"updates:app:switchStart": emptyArgs,
	"updates:omp:acknowledge": z.tuple([str]),
	"updates:omp:check": z.tuple([bool.optional()]),
	"updates:omp:installed": emptyArgs,
	"updates:omp:lastRun": emptyArgs,
	"updates:omp:notes": emptyArgs,
	"updates:omp:notice": z.tuple([str.optional()]),
	"updates:omp:run": z.tuple([z.object({ force: bool.optional(), plugins: bool.optional() }).optional()]),

	"usage:clients": z.tuple([posInt.optional()]),
	"usage:history": z.tuple([posInt.optional(), z.object({ provider: str.optional(), redact: bool.optional() }).optional()]),
	"usage:limits": z.tuple([z.object({ provider: str.optional(), redact: bool.optional(), refresh: bool.optional() }).optional()]),
	"usage:resetAccounts": emptyArgs,
	"usage:spendReset": z.tuple([z.object({ provider: nonEmptyStr, credentialId: nonNegInt, creditId: nonEmptyStr.optional() })]),
	"usage:stats": emptyArgs,

	"window:healthActed": emptyArgs,
	"window:heartbeat": z.tuple([nonNegInt]),
	"window:ready": emptyArgs,
	"window:reload": emptyArgs,

	"workspace:checkRemote": z.tuple([str]),
} as const satisfies Record<InvokeChannel, z.ZodType>;

/** Validate raw renderer IPC arguments against the channel's schema before running any handler. */
export function validateInvokeArgs<C extends InvokeChannel>(channel: C, args: readonly unknown[]): IpcInvokeMap[C]["args"] {
	const schema = Object.hasOwn(IPC_INVOKE_SCHEMAS, channel) ? IPC_INVOKE_SCHEMAS[channel] : undefined;
	if (!schema) throw new Error(`No argument schema registered for ${channel}.`);
	const result = schema.safeParse(args);
	if (!result.success) {
		throw new Error(`Invalid IPC arguments for ${channel}: ${result.error.issues[0]?.message ?? "validation failed"}`);
	}
	return args as IpcInvokeMap[C]["args"];
}
