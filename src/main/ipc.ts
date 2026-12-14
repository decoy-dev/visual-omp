import { BrowserWindow, type IpcMainInvokeEvent, ipcMain } from "electron";
import type { EventChannel, InvokeChannel, IpcEventMap, IpcInvokeMap } from "@shared/ipc";
import { validateInvokeArgs } from "./ipc-schemas";
import { isAppUrl } from "./services/app-origin";

type Handler<C extends InvokeChannel> = (
	...args: IpcInvokeMap[C]["args"]
) => IpcInvokeMap[C]["result"] | Promise<IpcInvokeMap[C]["result"]>;

type AnyIpcHandler = (event: IpcMainInvokeEvent, ...args: never[]) => unknown;
const activeHandlers = new Map<string, AnyIpcHandler>();
const lazyChannels = new Set<string>();

/** Register a typed `ipcMain.handle` for a channel in {@link IpcInvokeMap}. */
export function handle<C extends InvokeChannel>(channel: C, handler: Handler<C>): void {
	handleWithEvent(channel, (_event, ...args) => handler(...args));
}

/**
 * Like {@link handle}, with the invoking event first, for handlers whose state belongs to the window that asked
 * (for example, resources released when that window reloads). The same origin check applies.
 */
export function handleWithEvent<C extends InvokeChannel>(
	channel: C,
	handler: (event: IpcMainInvokeEvent, ...args: IpcInvokeMap[C]["args"]) => IpcInvokeMap[C]["result"] | Promise<IpcInvokeMap[C]["result"]>,
): void {
	const replacingLazy = lazyChannels.has(channel);
	lazyChannels.delete(channel);
	activeHandlers.set(channel, handler as unknown as AnyIpcHandler);
	if (replacingLazy) return;
	ipcMain.handle(channel, (event, ...args) => {
		if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !isAppUrl(event.senderFrame.url)) {
			throw new Error("This request must come from the visual-omp window.");
		}
		const validated = validateInvokeArgs(channel, args);
		const current = activeHandlers.get(channel);
		if (!current) throw new Error(`No handler registered for ${channel}.`);
		return current(event, ...(validated as never[]));
	});
}

/** Synchronously expose optional IPC channels while deferring feature module load until first valid invocation. */
export function handleLazy(channels: readonly InvokeChannel[], load: () => Promise<{ register(): void }>): void {
	let loading: Promise<void> | null = null;
	const ensureLoaded = async (): Promise<void> => {
		loading ??= load().then(mod => {
			mod.register();
		}).catch(error => {
			loading = null;
			throw error;
		});
		await loading;
	};
	for (const channel of channels) {
		lazyChannels.add(channel);
		activeHandlers.set(channel, (async (event: IpcMainInvokeEvent, ...args: never[]) => {
			await ensureLoaded();
			const current = activeHandlers.get(channel);
			if (!current || lazyChannels.has(channel)) {
				throw new Error(`Lazy handler for ${channel} did not register.`);
			}
			return current(event, ...args);
		}) as AnyIpcHandler);
		ipcMain.handle(channel, (event, ...args) => {
			if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !isAppUrl(event.senderFrame.url)) {
				throw new Error("This request must come from the visual-omp window.");
			}
			const validated = validateInvokeArgs(channel, args);
			const current = activeHandlers.get(channel);
			if (!current) throw new Error(`No handler registered for ${channel}.`);
			return current(event, ...(validated as never[]));
		});
	}
}

const mainListeners = new Map<EventChannel, Set<(payload: never) => void>>();

/** Run `listener` in the main process whenever `channel` is broadcast (e.g. to drop a cache). */
export function onBroadcast<C extends EventChannel>(channel: C, listener: (payload: IpcEventMap[C]) => void): void {
	const listeners = mainListeners.get(channel) ?? new Set();
	listeners.add(listener as (payload: never) => void);
	mainListeners.set(channel, listeners);
}

/** Push an event to every renderer window and to main-process listeners. */
export function broadcast<C extends EventChannel>(channel: C, payload: IpcEventMap[C]): void {
	for (const listener of mainListeners.get(channel) ?? []) (listener as (payload: IpcEventMap[C]) => void)(payload);
	for (const win of BrowserWindow.getAllWindows()) {
		if (!win.isDestroyed()) win.webContents.send(channel, payload);
	}
}
