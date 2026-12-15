import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { app, BrowserWindow, clipboard, ClipboardItem, dialog, nativeImage, shell } from "electron";
import { z } from "zod";
import type { Platform } from "@shared/ipc";
import { defaultChatFolder } from "@shared/chatFolder";
import { compactAtValue } from "@shared/compaction";
import fileLabels from "../shared/i18n/en/fileActions.json";
import { registerAttention } from "./attention";
import { listDir, pathExists, projectFiles, usableDirectory } from "./files";
import { handle, handleLazy, handleWithEvent } from "./ipc";
import { getHost, listHosts, setHostsVisible, startHost, stopHost } from "./omp/host";
import { ompStatus } from "./omp/locate";
import { findSessionFile, listProjects, listSessions, readPlanFile, readSessionFile, recentSessions, sessionsSnapshot } from "./omp/sessions";
import { sessionOwnership } from "./omp/elsewhere";
import { followSessions } from "./omp/follow";
import { trashSessionConversation } from "./omp/session-trash";
import { flushPrefs, getPrefs, setRendererPrefs } from "./prefs";
import { gateHostStart } from "./services/approval-default";
import { ensureNewUserApproval } from "./features/config";
import { visualProofsReady } from "./features/skills";
import { killTerminal, resizeTerminal, startTerminal, writeTerminal } from "./terminals";
import { contextImageBytes } from "./services/contextImages";
import { openFile, showItem } from "./fileActions";
import { detectEditors, openInEditor } from "./services/editors";
import { parseSafeExternalUrl } from "./services/external-url";
import { fetchRemoteImage } from "./services/remote-image";
import { readCustomGreeting } from "./services/greeting";
import { writeDiagnostic } from "./services/diagnostics/events";
import { rendererExceptionFingerprint } from "./services/diagnostics/log";
import { runDiagnosticTest } from "./services/diagnostics/testing";
import { readReleaseTour } from "./services/release-tour";

const BtwScope = z.object({ generation: z.number().int(), epoch: z.number().int() }).strict();
const BtwTopic = z.object({ id: z.string().min(1), scope: z.string().min(1).optional() }).strict();

interface FeatureModule {
	register(): void;
}

/** Eager feature modules with startup hooks, listeners, or hot paths. */
const features = import.meta.glob<FeatureModule>(
	[
		"./features/*.ts",
		"!./features/*.test.ts",
		"!./features/advisor.ts",
		"!./features/agents.ts",
		"!./features/mcp.ts",
		"!./features/memory.ts",
		"!./features/plugins.ts",
		"!./features/secrets.ts",
		"!./features/share.ts",
		"!./features/usage.ts",
		"!./features/workspace.ts",
	],
	{ eager: true },
);

const lazyFeatureModules: Array<{ channels: Parameters<typeof handleLazy>[0]; load: Parameters<typeof handleLazy>[1] }> = [
	{ channels: ["advisor:read", "advisor:save", "advisor:beginApply", "advisor:finishApply"], load: () => import("./features/advisor") },
	{
		channels: ["agents:list", "agents:read", "agents:validate", "agents:create", "agents:update", "agents:writeRaw", "agents:delete", "agents:customize", "agents:setEnabled", "agents:setModelOverride"],
		load: () => import("./features/agents"),
	},
	{
		channels: ["mcp:list", "mcp:file:read", "mcp:file:write", "mcp:add", "mcp:update", "mcp:remove", "mcp:enable", "mcp:disable", "mcp:reauth", "mcp:test", "mcp:presets", "mcp:preset:build"],
		load: () => import("./features/mcp"),
	},
	{ channels: ["memory:status", "memory:scopes", "memory:forProject", "memory:list", "memory:mentalModels", "memory:read", "memory:delete"], load: () => import("./features/memory") },
	{
		channels: ["plugins:list", "plugins:install", "plugins:uninstall", "plugins:upgrade", "plugins:setEnabled", "plugins:features:get", "plugins:features:set", "plugins:config:get", "plugins:config:set", "plugins:config:delete", "plugins:config:validate", "plugins:doctor", "plugins:marketplace:list", "plugins:marketplace:add", "plugins:marketplace:remove", "plugins:marketplace:update", "plugins:discover", "plugins:cancel"],
		load: () => import("./features/plugins"),
	},
	{ channels: ["secrets:list"], load: () => import("./features/secrets") },
	{ channels: ["share:link", "share:exportHtml", "share:defaultExport", "share:pack", "share:unpack", "share:anonymize", "share:importSources"], load: () => import("./features/share") },
	{ channels: ["usage:limits", "usage:history", "usage:clients", "usage:stats", "usage:resetAccounts", "usage:spendReset"], load: () => import("./features/usage") },
	{ channels: ["workspace:checkRemote"], load: () => import("./features/workspace") },
];

export function registerHandlers(onQuitDecision: (allow: boolean) => void): void {
	for (const feature of Object.values(features)) feature.register();
	for (const entry of lazyFeatureModules) handleLazy(entry.channels, entry.load);
	handle("app:info", () => ({
		version: app.getVersion(),
		platform: process.platform as Platform,
		arch: process.arch,
		homeDir: homedir(),
		defaultChatFolder: defaultChatFolder(process.platform as Platform, tmpdir()),
		...(app.isPackaged ? {} : { tourLayout: readReleaseTour(false, app.getPath("userData")) }),
	}));
	handle("app:prefs:get", () => getPrefs());
	handle("app:prefs:set", async patch => {
		const prefs = setRendererPrefs(patch);
		await flushPrefs();
		return prefs;
	});
	handle("app:openExternal", async url => {
		if (typeof url !== "string") throw new Error("A URL string is required.");
		const parsed = parseSafeExternalUrl(url, { allowMailto: true });
		if (parsed) await shell.openExternal(parsed.href);
	});
	handle("app:showItem", showItem);
	handle("app:openFile", openFile);
	handle("app:editors", () => detectEditors());
	handle("app:openInEditor", (path, line, editorId) => openInEditor(path, line, editorId === undefined ? getPrefs().preferredEditor : editorId));
	handle("app:fetchRemoteImage", url => fetchRemoteImage(url));
	handle("app:greeting", () => readCustomGreeting(app.getPath("userData"), { allowLoopbackHttp: !app.isPackaged }));
	handle("app:openLogs", async () => {
		const folder = join(app.getPath("userData"), "logs");
		await mkdir(folder, { recursive: true });
		const error = await shell.openPath(folder);
		if (error) throw new Error("The logs folder could not be opened.");
	});
	const visibility = new Map<Electron.WebContents, "hidden" | "visible">();
	const syncHostsVisibility = () => {
		if (visibility.size === 0) {
			const anyOpenVisible = BrowserWindow.getAllWindows().some(win => !win.isDestroyed() && win.isVisible() && !win.isMinimized());
			setHostsVisible(anyOpenVisible);
			return;
		}
		setHostsVisible([...visibility.values()].some(value => value === "visible"));
	};
	handleWithEvent("app:visibility", (event, state) => {
		if (state !== "hidden" && state !== "visible") return;
		if (visibility.get(event.sender) === state) return;
		if (!visibility.has(event.sender)) {
			event.sender.once("destroyed", () => {
				visibility.delete(event.sender);
				syncHostsVisibility();
			});
		}
		visibility.set(event.sender, state);
		syncHostsVisibility();
		const window = BrowserWindow.fromWebContents(event.sender);
		if (window) writeDiagnostic({ event: "renderer-visibility", windowId: window.id, state });
	});
	handleWithEvent("app:diagnosticsTest", (event, kind) => runDiagnosticTest(kind, {
		packaged: app.isPackaged, explicitTest: process.env.VOMP_DIAGNOSTICS_TEST === "1",
		dsn: process.env.VOMP_SENTRY_DSN, enabled: getPrefs().sendCrashReports,
		crashRenderer: () => event.sender.forcefullyCrashRenderer(),
	}));
	handle("app:rendererError", report => {
		if (getPrefs().sendCrashReports === false) return;
		writeDiagnostic({
			event: "renderer-exception",
			kind: report.kind,
			errorType: report.errorType,
			fingerprint: rendererExceptionFingerprint(report),
		});
	});
	handle("app:copyImage", async dataUrl => {
		const image = nativeImage.createFromBuffer(contextImageBytes(dataUrl));
		if (image.isEmpty()) throw new Error("Couldn't decode the image");
		await clipboard.write([new ClipboardItem({ "image/png": new Blob([new Uint8Array(image.toPNG())], { type: "image/png" }) })]);
	});
	handle("app:saveImage", async options => {
		if (!options || typeof options.name !== "string" || typeof options.title !== "string") throw new Error("Invalid image save options");
		const image = nativeImage.createFromBuffer(contextImageBytes(options.dataUrl));
		if (image.isEmpty()) throw new Error("Couldn't decode the image");
		const win = BrowserWindow.getFocusedWindow();
		const save: Electron.SaveDialogOptions = {
			title: options.title.slice(0, 200), defaultPath: basename(options.name).replace(/[\\/:]/g, "_").slice(0, 200) || "image.png",
			filters: [{ name: fileLabels.png, extensions: ["png"] }],
		};
		const result = win ? await dialog.showSaveDialog(win, save) : await dialog.showSaveDialog(save);
		if (result.canceled || !result.filePath) return null;
		await writeFile(result.filePath, image.toPNG());
		return result.filePath;
	});
	handle("app:pickFolder", async title => {
		const win = BrowserWindow.getFocusedWindow();
		const options: Electron.OpenDialogOptions = { title, properties: ["openDirectory", "createDirectory"] };
		const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
		return result.canceled ? null : (result.filePaths[0] ?? null);
	});
	registerAttention();
	handle("app:confirmQuit", allow => onQuitDecision(allow));

	handle("omp:status", refresh => ompStatus(refresh));

	handle("sessions:projects", () => listProjects());
	handle("sessions:list", cwd => listSessions(cwd));
	handle("sessions:recent", limit => recentSessions(limit));
	handle("sessions:snapshot", (expandedProjects, recentLimit) => sessionsSnapshot(expandedProjects, recentLimit));
	handle("sessions:read", file => readSessionFile(file));
	handle("sessions:find", sessionId => findSessionFile(sessionId));
	handle("sessions:trash", trashSessionConversation);
	handle("sessions:ownership", async file => (await sessionOwnership([file])).get(file) ?? "unknown");
	handle("sessions:follow", files => followSessions(files));

	// Chats wait for startup skill repair and, on fresh profiles, the default permission level.
	handle("host:start", gateHostStart(ensureNewUserApproval, startHost, visualProofsReady));
	handle("host:stop", (hostId, mode) => stopHost(hostId, mode));
	handle("host:setCompactAt", (hostId, generation, sessionId, tokens) => {
		if (tokens !== null && compactAtValue(tokens) === null) throw new Error("A compaction point is a whole number of tokens.");
		return getHost(hostId).setCompactAt(generation, sessionId, tokens);
	});
	handle("host:submit", (hostId, text, mode, imagePaths, submissionId) => getHost(hostId).submit(text, mode, imagePaths, submissionId));
	handle("host:ack-submission", (hostId, submissionId) => getHost(hostId).acknowledgeSubmission(submissionId));
	handle("host:prepare-restart", (hostId, generation, epoch) => getHost(hostId).prepareRestart(generation, epoch));
	handle("host:keys", (hostId, keys, generation, epoch) => getHost(hostId).keys(keys, generation, epoch));
	handle("host:retry-editor-restore", (hostId, id) => getHost(hostId).retryEditorRestore(id));
	handle("host:ack-editor-restore", (hostId, id) => getHost(hostId).ackEditorRestore(id));
	handle("host:take-editor-restore", (hostId, generation, epoch, sf, id, text) => getHost(hostId).takeEditorRestore(generation, epoch, sf, id, text));
	handle("host:tsp-tree-activate", (hostId, generation, epoch, sf, id, entryId) => getHost(hostId).tspTreeActivate(generation, epoch, sf, id, entryId));
	handle("host:tsp-snapshot", hostId => getHost(hostId).publishedTspSnapshot());
	handle("host:tsp-event", (hostId, generation, event, epoch) => {
		if (!Number.isInteger(epoch)) throw new Error("omp screen: A current protocol epoch is required.");
		return getHost(hostId).tspEvent(generation, event, epoch);
	});
	handle("host:tsp-answer", (hostId, generation, answer, epoch) => {
		if (!Number.isInteger(epoch)) throw new Error("omp screen: A current protocol epoch is required.");
		return getHost(hostId).tspAnswer(generation, answer, epoch);
	});
	handle("host:tsp-advisor", (hostId, generation, action, epoch) => {
		if (!Number.isInteger(epoch)) throw new Error("omp screen: A current protocol epoch is required.");
		return getHost(hostId).tspAdvisor(generation, action, epoch);
	});
	handle("host:tsp-resize", (hostId, cols) => getHost(hostId).tspResize(cols));
	handle("host:tsp-questions", (hostId, state) => getHost(hostId).tspQuestions(state));
	handle("host:list", () => listHosts());
	handle("btw:list", hostId => getHost(hostId).btwList());
	handle("btw:select", (hostId, topic, scope) => getHost(hostId).btwAction("select", "", BtwTopic.parse(topic), BtwScope.parse(scope)));
	handle("btw:ask", (hostId, question, scope) => getHost(hostId).btwAction("ask", z.string().parse(question), undefined, BtwScope.parse(scope)));
	handle("btw:followUp", (hostId, topic, text, scope) => getHost(hostId).btwAction("followUp", z.string().min(1).parse(text), BtwTopic.parse(topic), BtwScope.parse(scope)));
	handle("btw:stop", (hostId, topic, scope) => getHost(hostId).btwAction("stop", "", BtwTopic.parse(topic), BtwScope.parse(scope)));
	handle("btw:close", (hostId, topic, scope) => getHost(hostId).btwAction("close", "", BtwTopic.nullable().parse(topic), BtwScope.parse(scope)));
	handle("btw:inject", (hostId, topic, scope) => getHost(hostId).btwAction("inject", "", BtwTopic.parse(topic), BtwScope.parse(scope)));

	handleWithEvent("term:start", (event, options) => startTerminal(options, event.sender));
	handle("term:write", (termId, data) => writeTerminal(termId, data));
	handle("term:resize", (termId, cols, rows) => resizeTerminal(termId, cols, rows));
	handle("term:kill", termId => killTerminal(termId));

	handle("fs:list", dir => listDir(dir));
	handle("plan:read", file => readPlanFile(file));
	handle("fs:exists", path => pathExists(path));
	handle("fs:usableDirectory", path => usableDirectory(path));
	handle("fs:files", (cwd, search) => projectFiles(cwd, search));
}
