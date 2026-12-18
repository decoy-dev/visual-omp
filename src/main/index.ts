import "./profile";
import { attachWindowDiagnostics, crashReportingReady, startDiagnostics } from "./services/diagnostics/runtime";
import { userEnv } from "./env";
import { join } from "node:path";
import { app, BrowserWindow, dialog, Menu, nativeTheme, shell } from "electron";
import { attachAttentionWindow, setAppUserModelId } from "./attention";
import { buildTextContextMenu } from "./contextMenu";
import { registerHandlers } from "./handlers";
import { ensureNewUserApproval } from "./features/config";
import { stopShellVisualizations } from "./features/shell-visualization";
import { cancelPendingAppUpdateLaunch } from "./features/updates/app-install";
import { attachWindowHealth } from "./features/window-health";
import { broadcast } from "./ipc";
import { buildMenu } from "./menu";
import { listHosts, setHostsVisible, stopAllHosts } from "./omp/host";
import { followSessions } from "./omp/follow";
import { stopWatchingSessions, watchSessions } from "./omp/sessions";
import { stopSavedSessionHandoffs } from "./omp/session-handoff";
import { setNeutralCwd } from "./omp/config-file";
import { getPrefs } from "./prefs";
import { quitAction } from "./quitFlow";
import { killAllTerminals } from "./terminals";
import { allowsAppPermission, isAppUrl, setAppRendererUrl } from "./services/app-origin";
import { APP_DOCUMENT_URL, registerAppProtocol, registerPrivilegedSchemes } from "./services/app-protocol";
import { parseSafeExternalUrl } from "./services/external-url";
import { previewDocumentUrl, previewNavigationRule, revokeAllPreviews } from "./services/preview-protocol";
import { flushDiagnostics } from "./services/diagnostics/events";
import { startPreviewIsolationInspector } from "./services/preview-isolation-test";
import { stopPreviewOffice } from "./services/preview-office";
import { initMainDataWorker, stopMainDataWorker } from "./workers/main-data-client";

startDiagnostics({
	hosts: () => listHosts().filter(host => host.phase !== "exited").length,
	ompPids: () => listHosts().flatMap(host => (host.phase !== "exited" && typeof host.pid === "number" && host.pid > 0 ? [host.pid] : [])),
});
setNeutralCwd(join(app.getPath("userData"), "neutral-cwd"));
void userEnv();

registerPrivilegedSchemes();
startPreviewIsolationInspector();

let mainWindow: BrowserWindow | null = null;
/** Set once the renderer confirmed (or had nothing running) so the next quit proceeds. */
let quitApproved = false;
let quitting = false;
let shutdownComplete = false;
/** A quit came while no window was open and omp was still running: the reopened window asks once it has loaded. */
let askOnLoad = false;

function createWindow(): void {
	const isMac = process.platform === "darwin";
	nativeTheme.themeSource = getPrefs().theme;
	mainWindow = new BrowserWindow({
		width: 1440,
		height: 920,
		minWidth: 1040,
		minHeight: 660,
		show: false,
		title: "visual-omp",
		// The ink chrome (--chrome-bg in theme/tokens.css), which frames the window
		// in both themes, so the first frame matches the frame instead of flashing.
		backgroundColor: nativeTheme.shouldUseDarkColors ? "#0a0d0e" : "#111516",
		titleBarStyle: isMac ? "hiddenInset" : "hidden",
		trafficLightPosition: isMac ? { x: 16, y: 16 } : undefined,
		titleBarOverlay: isMac ? undefined : { height: 44, color: "#00000000", symbolColor: "#6c6c74" },
		webPreferences: {
			preload: join(__dirname, "../preload/index.js"),
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			spellcheck: true,
		},
	});
	const rendererUrl = !app.isPackaged && process.env.ELECTRON_RENDERER_URL
		? process.env.ELECTRON_RENDERER_URL
		: APP_DOCUMENT_URL;
	setAppRendererUrl(rendererUrl);
	const contents = mainWindow.webContents;
	contents.session.setPermissionCheckHandler((requester, permission, _origin, details) =>
		requester === contents && isAppUrl(requester.getURL()) && allowsAppPermission(permission, details),
	);
	contents.session.setPermissionRequestHandler((requester, permission, callback, details) => {
		callback(requester === contents && isAppUrl(requester.getURL()) && allowsAppPermission(permission, details));
	});
	attachAttentionWindow(mainWindow);
	// Radix target menus prevent the DOM event, so only unhandled text reaches this native menu.
	const window = mainWindow;
	window.webContents.on("context-menu", (_event, params) => {
		const template = buildTextContextMenu(params, process.platform);
		if (!template.length) return;
		Menu.buildFromTemplate(template.map(({ action, ...item }) => ({
			...item,
			...(action ? { click: () => {
				if (window.isDestroyed() || window.webContents.isDestroyed()) return;
				switch (action.kind) {
					case "replaceMisspelling":
						window.webContents.replaceMisspelling(action.word);
						break;
					case "addToDictionary":
						window.webContents.session.addWordToSpellCheckerDictionary(action.word);
						break;
					case "lookUp":
						window.webContents.showDefinitionForSelection();
						break;
				}
			} } : {}),
		}))).popup({ window });
	});
	mainWindow.once("ready-to-show", () => mainWindow?.show());
	// Never navigate the app window away; open web links in the user's browser instead.
	mainWindow.webContents.setWindowOpenHandler(({ url }) => {
		const parsed = parseSafeExternalUrl(url);
		if (parsed) void Promise.resolve(shell.openExternal(parsed.href)).catch(() => {});
		return { action: "deny" };
	});
	mainWindow.webContents.on("will-navigate", (event, url) => {
		if (url !== mainWindow?.webContents.getURL()) event.preventDefault();
	});
	contents.on("will-frame-navigate", details => {
		const decision = previewNavigationRule({
			url: details.url,
			currentUrl: details.frame?.url ?? "",
			isMainFrame: details.isMainFrame,
			// Compare frame identities by id: Electron does not promise one WebFrameMain object per frame.
			initiatedByMainFrame: details.initiator != null && details.initiator.frameTreeNodeId === contents.mainFrame.frameTreeNodeId,
			documentUrl: previewDocumentUrl(details.url),
		});
		if (decision.cancel) details.preventDefault();
		if (decision.blocked) broadcast("preview:blockedNavigation", decision.blocked);
	});
	// Followed files belong to the renderer's read-only tabs; a reload, crash or closed window drops them.
	mainWindow.webContents.on("did-start-navigation", details => {
		if (details.isMainFrame && !details.isSameDocument) {
			followSessions([]);
			revokeAllPreviews();
		}
	});
	mainWindow.webContents.on("render-process-gone", () => {
		followSessions([]);
		revokeAllPreviews();
	});
	attachWindowDiagnostics(mainWindow);
	attachWindowHealth(mainWindow);
	mainWindow.webContents.on("did-finish-load", () => {
		if (!askOnLoad) return;
		askOnLoad = false;
		broadcast("app:quitRequested", { reason: "quit" });
	});
	mainWindow.on("show", () => setHostsVisible(true));
	mainWindow.on("focus", () => setHostsVisible(true));
	mainWindow.on("restore", () => setHostsVisible(true));
	mainWindow.on("hide", () => setHostsVisible(false));
	mainWindow.on("minimize", () => setHostsVisible(false));
	mainWindow.on("close", event => {
		if (quitApproved || process.platform === "darwin") return;
		event.preventDefault();
		broadcast("app:quitRequested", { reason: "close" });
	});
	mainWindow.on("closed", () => {
		mainWindow = null;
		setHostsVisible(false);
		// A window reopened to ask that closes before it loaded asks nothing; the next quit reopens it again.
		askOnLoad = false;
		followSessions([]);
		void revokeAllPreviews();
	});
	void mainWindow.loadURL(rendererUrl);
}

async function shutdown(): Promise<void> {
	if (quitting) return;
	quitting = true;
	try {
		const visualizationsStopped = stopShellVisualizations();
		await stopSavedSessionHandoffs();
		await stopAllHosts();
		await stopPreviewOffice();
		stopWatchingSessions();
		await stopMainDataWorker();
		followSessions([]);
		await revokeAllPreviews();
		await killAllTerminals();
		if (!await visualizationsStopped) console.warn("[visual-omp] Bash visualization cleanup could not be confirmed before quitting.");
		await flushDiagnostics();
		shutdownComplete = true;
		app.quit();
	} catch (error) {
		quitting = false;
		quitApproved = false;
		await cancelPendingAppUpdateLaunch().catch(() => {});
		dialog.showErrorBox("Could not quit visual-omp", `omp cleanup could not be confirmed. Try Quit again to stop the remaining process.\n\n${error instanceof Error ? error.message : String(error)}`);
	}
}

setAppUserModelId();
if (!app.requestSingleInstanceLock()) app.quit();

app.on("second-instance", () => {
	if (!mainWindow) return;
	if (mainWindow.isMinimized()) mainWindow.restore();
	mainWindow.focus();
});

app.whenReady().then(async () => {
	// Crashpad must start before renderer creation; after 1.5 seconds preparation is abandoned for this launch.
	await crashReportingReady;
	initMainDataWorker();
	registerAppProtocol(join(__dirname, "../renderer"));
	registerHandlers(allow => {
		if (!allow) {
			void cancelPendingAppUpdateLaunch().catch(() => {});
			return;
		}
		quitApproved = true;
		void shutdown();
	});
	buildMenu();
	createWindow();
	// Starts the check early; host:start and config:approval wait for it on a fresh profile.
	void ensureNewUserApproval();
	void watchSessions();
	app.once("will-quit", () => {
		void stopMainDataWorker();
	});
	app.on("activate", () => {
		if (BrowserWindow.getAllWindows().length === 0) createWindow();
	});
});

/** Ask the renderer first: it knows whether any chat is still working and shows the warning (`quitAction`). */
app.on("before-quit", event => {
	const action = quitAction({
		approved: quitApproved,
		hasWindow: mainWindow !== null,
		ompRunning: listHosts().some(host => host.phase !== "exited"),
		reopening: askOnLoad,
	});
	if (action === "proceed") {
		if (shutdownComplete) return;
		event.preventDefault();
		quitApproved = true;
		void shutdown();
		return;
	}
	event.preventDefault();
	if (action === "ask") broadcast("app:quitRequested", { reason: "quit" });
	else if (action === "reopen") {
		askOnLoad = true;
		createWindow();
	}
});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") void shutdown();
});
