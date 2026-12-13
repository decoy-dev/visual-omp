export interface ResettableSender {
	readonly id?: number;
	on(event: string, listener: (...args: unknown[]) => void): unknown;
	once(event: string, listener: (...args: unknown[]) => void): unknown;
	off?(event: string, listener: (...args: unknown[]) => void): unknown;
	removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
	isDestroyed?: () => boolean;
}

interface SenderState {
	callbacks: Set<() => void>;
	detach: () => void;
}

const generations = new WeakMap<object, number>();
const senderStates = new WeakMap<object, SenderState>();

function isNavDetails(value: unknown): value is { isMainFrame?: unknown; isSameDocument?: unknown } {
	return typeof value === "object" && value !== null && ("isMainFrame" in value || "isSameDocument" in value);
}

/**
 * Supports both modern Electron `did-start-navigation` (`details` object with `isMainFrame` /
 * `isSameDocument`) and the legacy multi-argument form (`event, url, isInPlace, isMainFrame`).
 */
export function isMainFrameCrossDocumentNavigation(...args: unknown[]): boolean {
	if (isNavDetails(args[0])) {
		return args[0].isMainFrame === true && args[0].isSameDocument !== true;
	}
	if (isNavDetails(args[1])) {
		return args[1].isMainFrame === true && args[1].isSameDocument !== true;
	}
	if (args.length >= 4 && typeof args[3] === "boolean") {
		return args[3] === true && args[2] !== true;
	}
	if (args.length >= 3 && typeof args[0] === "string" && typeof args[2] === "boolean") {
		return args[2] === true && args[1] !== true;
	}
	return false;
}

/**
 * Monotonic counter bumped whenever the sender reloads across documents, crashes, or is destroyed.
 * Async IPC handlers compare this value before and after `await` to discard resources retained before reset.
 */
export function senderResetGeneration(sender: ResettableSender): number {
	return generations.get(sender) ?? 0;
}

function removeSenderListener(sender: ResettableSender, event: string, listener: (...args: unknown[]) => void): void {
	if (typeof sender.off === "function") sender.off(event, listener);
	else sender.removeListener?.(event, listener);
}

/**
 * Run `cleanup` once when `sender` navigates across top-level documents, crashes, or is destroyed.
 * Shares one listener tuple per sender and detaches all listeners as soon as zero callbacks remain.
 */
export function onSenderReset(sender: ResettableSender, cleanup: () => void): () => void {
	if (typeof sender.on !== "function" || typeof sender.once !== "function") return () => {};
	let state = senderStates.get(sender);
	if (!state) {
		const callbacks = new Set<() => void>();
		const fire = (): void => {
			generations.set(sender, (generations.get(sender) ?? 0) + 1);
			detach();
			senderStates.delete(sender);
			const snapshot = [...callbacks];
			callbacks.clear();
			for (const callback of snapshot) {
				try {
					callback();
				} catch {
					// Keep cleaning up remaining resources on the reset sender.
				}
			}
		};
		const onNavigate = (...args: unknown[]): void => {
			if (isMainFrameCrossDocumentNavigation(...args)) fire();
		};
		const onGone = (): void => fire();
		const onDestroyed = (): void => fire();
		const detach = (): void => {
			removeSenderListener(sender, "did-start-navigation", onNavigate);
			removeSenderListener(sender, "render-process-gone", onGone);
			removeSenderListener(sender, "destroyed", onDestroyed);
		};
		sender.on("did-start-navigation", onNavigate);
		sender.once("render-process-gone", onGone);
		sender.once("destroyed", onDestroyed);
		state = { callbacks, detach };
		senderStates.set(sender, state);
	}

	state.callbacks.add(cleanup);
	return () => {
		const current = senderStates.get(sender);
		if (!current || current !== state) return;
		current.callbacks.delete(cleanup);
		if (current.callbacks.size === 0) {
			current.detach();
			senderStates.delete(sender);
		}
	};
}
