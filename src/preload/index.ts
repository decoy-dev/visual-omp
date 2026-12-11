import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { EventChannel, InvokeChannel, IpcEventMap, Platform, VompBridge } from "@shared/ipc";

/** Only `<area>:<action>` channels from the shared contract may cross the bridge. */
const CHANNEL_RE = /^[a-z]+:[a-zA-Z:.-]+$/;
/** Retired classic-terminal channels remain rejected even if called dynamically. */
const RETIRED_INVOKE_CHANNELS: ReadonlySet<string> = new Set([
	"host:screen",
	"host:tui-focus",
	"host:statusUnreadable",
	"host:buffer",
	"host:write",
	"host:paste",
	"host:resize",
	"composer:tuiPrediction",
	"composer:paste",
	"composer:isSideCommand",
	"native:terminalTheme",
]);
const RETIRED_EVENT_CHANNELS: ReadonlySet<string> = new Set(["host:data"]);

const bridge: VompBridge = {
	invoke(channel: InvokeChannel, ...args: unknown[]) {
		if (!CHANNEL_RE.test(channel) || RETIRED_INVOKE_CHANNELS.has(channel)) {
			return Promise.reject(new Error(`blocked channel ${channel}`));
		}
		return ipcRenderer.invoke(channel, ...args);
	},
	on<C extends EventChannel>(channel: C, listener: (payload: IpcEventMap[C]) => void) {
		if (!CHANNEL_RE.test(channel) || RETIRED_EVENT_CHANNELS.has(channel)) {
			throw new Error(`blocked channel ${channel}`);
		}
		const wrapped = (_event: Electron.IpcRendererEvent, payload: IpcEventMap[C]) => listener(payload);
		ipcRenderer.on(channel, wrapped);
		return () => {
			ipcRenderer.off(channel, wrapped);
		};
	},
	pathForFile(file: File) {
		return webUtils.getPathForFile(file);
	},
	platform: process.platform as Platform,
};

contextBridge.exposeInMainWorld("vomp", bridge);

// Observe the app's top-level document only. No page text crosses this boundary.
if (window.top === window) {
	const reportVisibility = () => void ipcRenderer.invoke("app:visibility", document.visibilityState === "hidden" ? "hidden" : "visible").catch(() => {});
	document.addEventListener("visibilitychange", reportVisibility);
	window.addEventListener("DOMContentLoaded", reportVisibility, { once: true });
}
