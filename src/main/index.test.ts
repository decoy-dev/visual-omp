import { beforeEach, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
	events: new Map<string, (event: { preventDefault(): void }) => void>(),
	windowEvents: new Map<string, (event: { preventDefault(): void }) => void>(),
	windowOpenHandler: null as ((details: { url: string }) => { action: string }) | null,
	approve: null as ((allow: boolean) => void) | null,
	openExternal: vi.fn(),
	quit: vi.fn(), stopHosts: vi.fn(), stopOffice: vi.fn(), stopHandoffs: vi.fn(), quitError: vi.fn(), flush: vi.fn(), broadcast: vi.fn(), loaded: vi.fn(),
	registerAppProtocol: vi.fn(), registerPrivilegedSchemes: vi.fn(),
	initWorker: vi.fn(), stopWorker: vi.fn(),
}));
vi.mock("./profile", () => ({}));
vi.mock("./workers/main-data-client", () => ({ initMainDataWorker: fake.initWorker, stopMainDataWorker: fake.stopWorker }));
vi.mock("./services/diagnostics/runtime", () => ({ attachWindowDiagnostics: vi.fn(), crashReportingReady: Promise.resolve(), startDiagnostics: vi.fn() }));
vi.mock("electron", () => ({
	app: {
		isPackaged: true, requestSingleInstanceLock: () => true, getPath: () => "/app-data", quit: fake.quit, whenReady: () => Promise.resolve(),
		on: (name: string, listener: (event: { preventDefault(): void }) => void) => fake.events.set(name, listener),
		once: (name: string, listener: (event: { preventDefault(): void }) => void) => fake.events.set(name, listener),
	},
	BrowserWindow: vi.fn(function () {
		return {
			webContents: {
				session: { setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn() },
				setWindowOpenHandler: (handler: (details: { url: string }) => { action: string }) => { fake.windowOpenHandler = handler; },
				on: vi.fn(),
			},
			on: (name: string, listener: (event: { preventDefault(): void }) => void) => fake.windowEvents.set(name, listener),
			once: vi.fn(), loadURL: fake.loaded, loadFile: fake.loaded,
		};
	}),
	Menu: {}, nativeTheme: { shouldUseDarkColors: false }, shell: { openExternal: fake.openExternal }, dialog: { showErrorBox: fake.quitError },
}));
vi.mock("./attention", () => ({ attachAttentionWindow: vi.fn(), setAppUserModelId: vi.fn() }));
vi.mock("./contextMenu", () => ({ buildTextContextMenu: vi.fn() }));
vi.mock("./handlers", () => ({ registerHandlers: (approve: (allow: boolean) => void) => { fake.approve = approve; } }));
vi.mock("./features/config", () => ({ ensureNewUserApproval: vi.fn() }));
vi.mock("./features/window-health", () => ({ attachWindowHealth: vi.fn() }));
vi.mock("./ipc", () => ({ broadcast: fake.broadcast }));
vi.mock("./menu", () => ({ buildMenu: vi.fn() }));
vi.mock("./omp/host", () => ({ listHosts: () => [], setHostsVisible: vi.fn(), stopAllHosts: fake.stopHosts }));
vi.mock("./omp/follow", () => ({ followSessions: vi.fn() }));
vi.mock("./omp/sessions", () => ({ stopWatchingSessions: vi.fn(), watchSessions: vi.fn() }));
vi.mock("./prefs", () => ({ getPrefs: () => ({}) }));
vi.mock("./terminals", () => ({ killAllTerminals: vi.fn() }));
vi.mock("./services/app-origin", () => ({ allowsAppPermission: vi.fn(), isAppUrl: vi.fn(), setAppRendererUrl: vi.fn() }));
vi.mock("./services/app-protocol", () => ({ APP_DOCUMENT_URL: "vomp-app://app/index.html", registerAppProtocol: fake.registerAppProtocol, registerPrivilegedSchemes: fake.registerPrivilegedSchemes }));
vi.mock("./services/preview-protocol", () => ({ previewDocumentUrl: vi.fn(), previewNavigationRule: vi.fn(), revokeAllPreviews: vi.fn() }));
vi.mock("./services/diagnostics/events", () => ({ flushDiagnostics: fake.flush }));
vi.mock("./services/preview-isolation-test", () => ({ startPreviewIsolationInspector: vi.fn() }));
vi.mock("./services/preview-office", () => ({ stopPreviewOffice: fake.stopOffice }));
vi.mock("./omp/session-handoff", () => ({ stopSavedSessionHandoffs: fake.stopHandoffs }));
vi.mock("./omp/config-file", () => ({ setNeutralCwd: vi.fn() }));
vi.mock("./env", () => ({ userEnv: vi.fn().mockResolvedValue({}) }));

beforeEach(async () => {
	vi.clearAllMocks(); vi.resetModules(); fake.events.clear(); fake.windowEvents.clear(); fake.windowOpenHandler = null;
	fake.openExternal.mockReset().mockResolvedValue(undefined);
	fake.stopHosts.mockReset().mockResolvedValue(undefined);
	fake.stopOffice.mockReset().mockResolvedValue(undefined);
	fake.stopHandoffs.mockReset().mockResolvedValue(undefined);
	fake.stopWorker.mockReset().mockResolvedValue(undefined);
	fake.flush.mockReset().mockResolvedValue(undefined);
	// Reload startup registration to exercise Electron's actual quit handlers without opening a window.
	await import("./index");
	await vi.waitFor(() => expect(fake.loaded).toHaveBeenCalledExactlyOnceWith("vomp-app://app/index.html"));
	expect(fake.registerPrivilegedSchemes).toHaveBeenCalledOnce();
	expect(fake.registerAppProtocol).toHaveBeenCalledOnce();
});

it("leaves Office previews running when the user cancels Quit", async () => {
	const event = { preventDefault: vi.fn() };
	fake.events.get("before-quit")!(event);
	expect(event.preventDefault).toHaveBeenCalledOnce();
	expect(fake.broadcast).toHaveBeenCalledWith("app:quitRequested", { reason: "quit" });
	fake.approve!(false);
	await Promise.resolve();
	expect(fake.stopOffice).not.toHaveBeenCalled();
	expect(fake.stopHosts).not.toHaveBeenCalled();
	expect(fake.stopHandoffs).not.toHaveBeenCalled();
	expect(fake.stopWorker).not.toHaveBeenCalled();
	expect(fake.quit).not.toHaveBeenCalled();
});

it("waits for Office cleanup and diagnostics before the final approved quit", async () => {
	const office = Promise.withResolvers<void>(), diagnostics = Promise.withResolvers<void>();
	fake.stopOffice.mockReturnValueOnce(office.promise);
	fake.flush.mockReturnValueOnce(diagnostics.promise);
	fake.approve!(true);
	await vi.waitFor(() => expect(fake.stopOffice).toHaveBeenCalledOnce());
	expect(fake.quit).not.toHaveBeenCalled();
	expect(fake.flush).not.toHaveBeenCalled();
	const repeatedQuit = { preventDefault: vi.fn() };
	fake.events.get("before-quit")!(repeatedQuit);
	expect(repeatedQuit.preventDefault).toHaveBeenCalledOnce();
	office.resolve();
	await vi.waitFor(() => expect(fake.flush).toHaveBeenCalledOnce());
	expect(fake.stopWorker).toHaveBeenCalledOnce();
	expect(fake.quit).not.toHaveBeenCalled();
	diagnostics.resolve();
	await vi.waitFor(() => expect(fake.quit).toHaveBeenCalledOnce());
	const finalQuit = { preventDefault: vi.fn() };
	fake.events.get("before-quit")!(finalQuit);
	expect(finalQuit.preventDefault).not.toHaveBeenCalled();
	expect(fake.stopOffice).toHaveBeenCalledOnce();
});

it("runs the same awaited shutdown when Quit has no window or hosts to warn about", async () => {
	fake.windowEvents.get("closed")!({ preventDefault: vi.fn() });
	const office = Promise.withResolvers<void>();
	fake.stopOffice.mockReturnValueOnce(office.promise);
	const event = { preventDefault: vi.fn() };
	fake.events.get("before-quit")!(event);
	expect(event.preventDefault).toHaveBeenCalledOnce();
	await vi.waitFor(() => expect(fake.stopOffice).toHaveBeenCalledOnce());
	expect(fake.quit).not.toHaveBeenCalled();
	office.resolve();
	await vi.waitFor(() => expect(fake.quit).toHaveBeenCalledOnce());
});

it("waits for handoff process termination only after Quit is approved", async () => {
	const handoffs = Promise.withResolvers<void>();
	fake.stopHandoffs.mockReturnValueOnce(handoffs.promise);
	fake.events.get("before-quit")!({ preventDefault: vi.fn() });
	fake.approve!(false);
	expect(fake.stopHandoffs).not.toHaveBeenCalled();
	fake.approve!(true);
	await vi.waitFor(() => expect(fake.stopHandoffs).toHaveBeenCalledOnce());
	expect(fake.stopOffice).not.toHaveBeenCalled();
	expect(fake.quit).not.toHaveBeenCalled();
	const repeated = { preventDefault: vi.fn() };
	fake.events.get("before-quit")!(repeated);
	expect(repeated.preventDefault).toHaveBeenCalledOnce();
	handoffs.resolve();
	await vi.waitFor(() => expect(fake.quit).toHaveBeenCalledOnce());
	expect(fake.stopHandoffs).toHaveBeenCalledOnce();
});

it("reports failed handoff cleanup and permits a later approved Quit to retry", async () => {
	fake.stopHandoffs.mockRejectedValueOnce(new Error("omp's session lease may still be held."));
	fake.approve!(true);
	await vi.waitFor(() => expect(fake.quitError).toHaveBeenCalledOnce());
	expect(fake.quitError).toHaveBeenCalledWith("Could not quit visual-omp", expect.stringContaining("Try Quit again"));
	expect(fake.quit).not.toHaveBeenCalled();
	expect(fake.stopHosts).not.toHaveBeenCalled();
	const retry = { preventDefault: vi.fn() };
	fake.events.get("before-quit")!(retry);
	expect(retry.preventDefault).toHaveBeenCalledOnce();
	expect(fake.broadcast).toHaveBeenCalledWith("app:quitRequested", { reason: "quit" });
	fake.approve!(true);
	await vi.waitFor(() => expect(fake.quit).toHaveBeenCalledOnce());
	expect(fake.stopHandoffs).toHaveBeenCalledTimes(2);
});

it("denies all popups and opens only valid http/https URLs via shell.openExternal", () => {
	expect(fake.windowOpenHandler).not.toBeNull();
	const handler = fake.windowOpenHandler!;

	expect(handler({ url: "https://example.com/valid-doc" })).toEqual({ action: "deny" });
	expect(handler({ url: "http://localhost:3000/preview" })).toEqual({ action: "deny" });
	expect(fake.openExternal).toHaveBeenCalledTimes(2);
	expect(fake.openExternal).toHaveBeenNthCalledWith(1, "https://example.com/valid-doc");
	expect(fake.openExternal).toHaveBeenNthCalledWith(2, "http://localhost:3000/preview");

	fake.openExternal.mockClear();
	const blocked = [
		"mailto:a@b.com",
		"javascript:alert(1)",
		"file:///etc/passwd",
		"smb://10.0.0.1/share",
		"https://example.com/\r\nX-Inject: 1",
		"https://example.com/\u0000foo",
		"http://[bad",
	];
	for (const url of blocked) {
		expect(handler({ url })).toEqual({ action: "deny" });
	}
	expect(fake.openExternal).not.toHaveBeenCalled();
});

