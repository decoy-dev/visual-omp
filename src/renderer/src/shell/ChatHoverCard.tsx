/**
 * Lightweight hover-intent host for sidebar chat rows (DESIGN §3.2).
 * Keeps zero heavy helpers in the renderer entry chunk by loading `ChatHoverPortal` through `lazyView`
 * (preloaded during idle time and immediately on first pointer hover or keyboard focus), and attaches
 * zero per-row store subscriptions to unhovered rows.
 */
import { createContext, type ReactNode, type RefObject, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { lazyView, LoadFailedSilently } from "../registry/lazy";
import type { SidebarChat } from "./sidebarRows";

const ChatHoverPortal = lazyView(() => import("./ChatHoverPortal").then(module => module.ChatHoverPortal), null, LoadFailedSilently);

/** Match TooltipProvider hover-intent timing and fast switching between adjacent rows. */
export const HOVER_OPEN_DELAY_MS = 400;
export const HOVER_SKIP_DELAY_MS = 200;
/** Brief bridge across the 1px gap between adjacent rows so vertical scanning does not flicker. */
export const HOVER_CLOSE_GRACE_MS = 40;

/** Preload the lazy hover portal chunk (used on intent and in tests). */
export function preloadChatHoverPortal(): Promise<unknown> {
	return ChatHoverPortal.preload();
}

export interface ChatHoverTarget {
	key: string;
	variant: "current" | "flat" | "tree";
	chat: SidebarChat;
	projectPath: string;
	projectName: string;
}

export interface ActiveChatHover {
	target: ChatHoverTarget;
	anchorEl: HTMLElement;
	triggerEl: HTMLElement;
	source: "hover" | "focus";
}

interface ChatHoverActions {
	enter(target: ChatHoverTarget, anchorEl: HTMLElement, triggerEl: HTMLElement): void;
	leave(key: string): void;
	focus(target: ChatHoverTarget, anchorEl: HTMLElement, triggerEl: HTMLElement): void;
	blur(key: string): void;
	dismiss(): void;
	dismissIfKey(key: string): void;
	setSuppressed(token: string, active: boolean): void;
}

const noop = () => {};
const fallbackActions: ChatHoverActions = {
	enter: noop,
	leave: noop,
	focus: noop,
	blur: noop,
	dismiss: noop,
	dismissIfKey: noop,
	setSuppressed: noop,
};

const ChatHoverContext = createContext<ChatHoverActions>(fallbackActions);

export function useChatHover(): ChatHoverActions {
	return useContext(ChatHoverContext);
}

/**
 * Suppress hover previews across the entire sidebar while `active` is true (an open row menu or dialog,
 * drag-reordering or Select chats). Unsuppressed callers perform no store writes or cleanup work.
 */
export function useHoverSuppression(active: boolean): void {
	const hover = useContext(ChatHoverContext);
	const token = useId();
	const registeredRef = useRef(false);
	useEffect(() => {
		if (active) {
			registeredRef.current = true;
			hover.setSuppressed(token, true);
		} else if (registeredRef.current) {
			registeredRef.current = false;
			hover.setSuppressed(token, false);
		}
	}, [active, hover, token]);
	useEffect(
		() => () => {
			if (registeredRef.current) {
				registeredRef.current = false;
				hover.setSuppressed(token, false);
			}
		},
		[hover, token],
	);
}

export interface ChatHoverProviderProps {
	sidebarRef: RefObject<HTMLElement | null>;
	scrollViewportRef: RefObject<HTMLElement | null>;
	sidebarWidth: number;
	suppressed: boolean;
	/** Changes whenever sidebar row order or group membership changes, dismissing stale anchor positions. */
	layoutKey: string;
	children: ReactNode;
}

export function ChatHoverProvider({ sidebarRef, scrollViewportRef, sidebarWidth, suppressed, layoutKey, children }: ChatHoverProviderProps): ReactNode {
	const previewId = useId();
	const [active, setActive] = useState<ActiveChatHover | null>(null);
	const activeRef = useRef<ActiveChatHover | null>(null);
	const pendingRef = useRef<{ target: ChatHoverTarget; anchorEl: HTMLElement; triggerEl: HTMLElement } | null>(null);
	const openTimerRef = useRef<number | null>(null);
	const closeTimerRef = useRef<number | null>(null);
	const warmUntilRef = useRef(0);
	const suppressedPropRef = useRef(suppressed);
	suppressedPropRef.current = suppressed;
	const suppressionsRef = useRef(new Set<string>());
	const globalListenersAttachedRef = useRef(false);
	const prevLayoutKeyRef = useRef(layoutKey);

	const isSuppressed = useCallback(() => suppressedPropRef.current || suppressionsRef.current.size > 0, []);

	const dismissRef = useRef<() => void>(noop);
	const onGlobalKeyDown = useCallback((event: KeyboardEvent) => {
		if (event.key === "Escape") dismissRef.current();
	}, []);
	const onGlobalPointerDown = useCallback(() => dismissRef.current(), []);
	const onGlobalBlur = useCallback(() => dismissRef.current(), []);

	// Keep global dismiss listeners active whenever a preview is open OR a hover-intent timer is pending,
	// so Escape, clicks or window blur always cancel pending intent too.
	const syncGlobalListeners = useCallback(() => {
		const needed = activeRef.current !== null || pendingRef.current !== null;
		if (needed && !globalListenersAttachedRef.current) {
			globalListenersAttachedRef.current = true;
			window.addEventListener("keydown", onGlobalKeyDown);
			window.addEventListener("pointerdown", onGlobalPointerDown, true);
			window.addEventListener("blur", onGlobalBlur);
		} else if (!needed && globalListenersAttachedRef.current) {
			globalListenersAttachedRef.current = false;
			window.removeEventListener("keydown", onGlobalKeyDown);
			window.removeEventListener("pointerdown", onGlobalPointerDown, true);
			window.removeEventListener("blur", onGlobalBlur);
		}
	}, [onGlobalKeyDown, onGlobalPointerDown, onGlobalBlur]);

	const commitActive = useCallback((next: ActiveChatHover | null) => {
		activeRef.current = next;
		setActive(next);
		syncGlobalListeners();
	}, [syncGlobalListeners]);

	const clearTimers = useCallback(() => {
		if (openTimerRef.current !== null) {
			window.clearTimeout(openTimerRef.current);
			openTimerRef.current = null;
		}
		if (closeTimerRef.current !== null) {
			window.clearTimeout(closeTimerRef.current);
			closeTimerRef.current = null;
		}
		pendingRef.current = null;
	}, []);

	const dismiss = useCallback(() => {
		clearTimers();
		warmUntilRef.current = 0;
		if (activeRef.current !== null) commitActive(null);
		else syncGlobalListeners();
	}, [clearTimers, commitActive, syncGlobalListeners]);
	dismissRef.current = dismiss;

	const dismissIfKey = useCallback((key: string) => {
		if (activeRef.current?.target.key === key || pendingRef.current?.target.key === key) {
			dismiss();
		}
	}, [dismiss]);

	const setSuppressed = useCallback((token: string, next: boolean) => {
		if (next) {
			suppressionsRef.current.add(token);
			dismiss();
		} else {
			suppressionsRef.current.delete(token);
		}
	}, [dismiss]);

	const scheduleOpen = useCallback((target: ChatHoverTarget, anchorEl: HTMLElement, triggerEl: HTMLElement) => {
		if (openTimerRef.current !== null) window.clearTimeout(openTimerRef.current);
		pendingRef.current = { target, anchorEl, triggerEl };
		syncGlobalListeners();
		openTimerRef.current = window.setTimeout(() => {
			openTimerRef.current = null;
			if (isSuppressed() || pendingRef.current?.target.key !== target.key || !anchorEl.isConnected) {
				pendingRef.current = null;
				syncGlobalListeners();
				return;
			}
			pendingRef.current = null;
			commitActive({ target, anchorEl, triggerEl, source: "hover" });
		}, HOVER_OPEN_DELAY_MS);
	}, [commitActive, isSuppressed, syncGlobalListeners]);

	const enter = useCallback((target: ChatHoverTarget, anchorEl: HTMLElement, triggerEl: HTMLElement) => {
		if (isSuppressed()) return;
		void ChatHoverPortal.preload();
		if (closeTimerRef.current !== null) {
			window.clearTimeout(closeTimerRef.current);
			closeTimerRef.current = null;
		}
		if (openTimerRef.current !== null) {
			window.clearTimeout(openTimerRef.current);
			openTimerRef.current = null;
		}
		const warm = activeRef.current !== null || Date.now() < warmUntilRef.current;
		if (warm) {
			pendingRef.current = null;
			commitActive({ target, anchorEl, triggerEl, source: "hover" });
			return;
		}
		scheduleOpen(target, anchorEl, triggerEl);
	}, [commitActive, isSuppressed, scheduleOpen]);

	const leave = useCallback((key: string) => {
		if (pendingRef.current?.target.key === key && openTimerRef.current !== null) {
			window.clearTimeout(openTimerRef.current);
			openTimerRef.current = null;
			pendingRef.current = null;
			syncGlobalListeners();
		}
		if (activeRef.current?.target.key === key && activeRef.current.source === "hover") {
			if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
			warmUntilRef.current = Date.now() + HOVER_CLOSE_GRACE_MS + HOVER_SKIP_DELAY_MS;
			closeTimerRef.current = window.setTimeout(() => {
				closeTimerRef.current = null;
				if (activeRef.current?.target.key === key && activeRef.current.source === "hover") {
					commitActive(null);
				}
			}, HOVER_CLOSE_GRACE_MS);
		}
	}, [commitActive, syncGlobalListeners]);

	const focus = useCallback((target: ChatHoverTarget, anchorEl: HTMLElement, triggerEl: HTMLElement) => {
		if (isSuppressed()) return;
		void ChatHoverPortal.preload();
		clearTimers();
		commitActive({ target, anchorEl, triggerEl, source: "focus" });
	}, [clearTimers, commitActive, isSuppressed]);

	const blur = useCallback((key: string) => {
		if (activeRef.current?.target.key === key && activeRef.current.source === "focus") {
			clearTimers();
			commitActive(null);
		}
	}, [clearTimers, commitActive]);

	useEffect(() => {
		if (suppressed) dismiss();
	}, [suppressed, dismiss]);

	// Reorders, unseen promotions or project expand/collapse move rows without resizing the card or window.
	useEffect(() => {
		if (prevLayoutKeyRef.current === layoutKey) return;
		prevLayoutKeyRef.current = layoutKey;
		if (activeRef.current !== null || pendingRef.current !== null) dismiss();
	}, [layoutKey, dismiss]);

	useEffect(
		() => () => {
			clearTimers();
			activeRef.current = null;
			syncGlobalListeners();
		},
		[clearTimers, syncGlobalListeners],
	);

	// Scrolling closes any open preview immediately; if the pointer is still resting on a pending row as
	// momentum scroll finishes, defer its hover-intent delay until scrolling settles.
	useEffect(() => {
		const viewport = scrollViewportRef.current;
		if (!viewport) return;
		const onScroll = () => {
			const pending = pendingRef.current;
			if (activeRef.current !== null) {
				dismiss();
				return;
			}
			if (pending) {
				if (!isSuppressed() && pending.anchorEl.isConnected && pending.anchorEl.matches(":hover")) {
					scheduleOpen(pending.target, pending.anchorEl, pending.triggerEl);
				} else {
					dismiss();
				}
			}
		};
		viewport.addEventListener("scroll", onScroll, { passive: true });
		return () => viewport.removeEventListener("scroll", onScroll);
	}, [scrollViewportRef, dismiss, isSuppressed, scheduleOpen]);

	const actions = useMemo<ChatHoverActions>(
		() => ({ enter, leave, focus, blur, dismiss, dismissIfKey, setSuppressed }),
		[enter, leave, focus, blur, dismiss, dismissIfKey, setSuppressed],
	);

	return (
		<ChatHoverContext.Provider value={actions}>
			{children}
			{active && !suppressed && (
				<ChatHoverPortal
					previewId={previewId}
					active={active}
					sidebarRef={sidebarRef}
					sidebarWidth={sidebarWidth}
					onDisconnect={dismiss}
				/>
			)}
		</ChatHoverContext.Provider>
	);
}
