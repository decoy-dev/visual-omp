import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { EventChannel, InvokeChannel, IpcEventMap, Platform, VompBridge } from "@shared/ipc";
import { ALLOWED_EVENT_CHANNELS, ALLOWED_INVOKE_CHANNELS } from "@shared/ipc-channels";

const bridge: VompBridge = {
	invoke(channel: InvokeChannel, ...args: unknown[]) {
		if (!ALLOWED_INVOKE_CHANNELS.has(channel)) {
			return Promise.reject(new Error(`blocked channel ${channel}`));
		}
		return ipcRenderer.invoke(channel, ...args);
	},
	on<C extends EventChannel>(channel: C, listener: (payload: IpcEventMap[C]) => void) {
		if (!ALLOWED_EVENT_CHANNELS.has(channel)) {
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
