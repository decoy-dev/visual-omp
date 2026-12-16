/**
 * App-wide keyboard routing. Menu accelerators arrive as `app:command` ids and run the matching
 * registered command; a few renderer-only shortcuts (split, chat switching, Esc) are handled here.
 */
import { useEffect } from "react";
import { useTranscriptFind } from "../../chat/transcript/findStore";
import { focusedTabId, useApp } from "../../state/app";
import { hasHelperFocus } from "../panes/helperFocus";
import { runCommand } from "./run";

const MOD_SHIFT_SHORTCUTS: Record<string, string> = {
	BracketLeft: "view.prevTab",
	BracketRight: "view.nextTab",
};

/** Esc that belongs to a field being edited (it clears or cancels there) or to text composition. */
function editingKey(event: KeyboardEvent): boolean {
	if (event.isComposing) return true;
	const target = event.target instanceof HTMLElement ? event.target : null;
	return target !== null && (target.isContentEditable || target.closest("input, textarea, select") !== null);
}

/** A menu, popover, select list or dialog is open; its own Esc handling wins. */
function layerOpen(): boolean {
	return document.querySelector("[data-radix-popper-content-wrapper], [role=dialog][data-state=open]") !== null;
}

function onKeyDown(event: KeyboardEvent): void {
	if (event.key === "Escape") {
		// Radix dialogs/sheets handle their own Esc (and mark it handled); this is the fallback.
		if (event.defaultPrevented) return;
		const state = useApp.getState();
		if (state.paletteOpen) state.setPaletteOpen(false);
		else if (state.sheet) state.closeSheet();
		else if (state.view === "chat" && state.terminalTabId === null && !editingKey(event) && !layerOpen()) {
			const tabId = focusedTabId(state);
			if (tabId && !state.btwDrawers[tabId] && !hasHelperFocus(tabId) && tabId in useTranscriptFind.getState().openTabs) {
				event.preventDefault();
				useTranscriptFind.getState().close(tabId);
			}
		} else if (state.view === "page" && state.terminalTabId === null && !editingKey(event) && !layerOpen()) {
			// Esc on a full page is Back.
			event.preventDefault();
			state.closePage();
		}
		return;
	}
	const mod = window.vomp.platform === "darwin" ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
	if (!mod || event.repeat) return;
	const appState = useApp.getState();
	if (appState.view === "page" && appState.page?.id === "settings") return;
	if (event.altKey) {
		const altGraph = window.vomp.platform !== "darwin" && typeof event.getModifierState === "function" && event.getModifierState("AltGraph");
		if (!event.shiftKey && !altGraph) {
			if (event.code === "Backslash" && runCommand("view.focusSplit")) {
				event.preventDefault();
			} else {
				const paneCommands: Record<string, string> = {
					Digit1: "panes.show.diff",
					Digit2: "panes.show.files",
					Digit3: "panes.show.tasks",
					Digit4: "panes.show.terminal",
				};
				const commandId = paneCommands[event.code];
				if (commandId && runCommand(commandId)) event.preventDefault();
			}
		}
		return;
	}
	if (!event.shiftKey && event.code === "KeyF" && !layerOpen()) {
		if (runCommand("chat.find")) event.preventDefault();
		return;
	}
	// ⌘\ closes split view when it is on, otherwise opens another chat beside this one.
	const id = event.shiftKey ? MOD_SHIFT_SHORTCUTS[event.code] : event.code === "Backslash" ? (useApp.getState().splitTabId ? "view.split" : "chat.openSideBySide") : undefined;
	if (id) {
		event.preventDefault();
		runCommand(id);
		return;
	}
	// ⌘1-⌘9 open the first nine open chats, in the order "Current chats" lists them (holding ⌘ shows the numbers).
	const digit = /^Digit([1-9])$/.exec(event.code)?.[1];
	// Chat selection in Current chats has no numbered shortcuts while focus is in it.
	if (digit && !event.shiftKey && !(event.target instanceof Element && event.target.closest("[data-chat-selection]"))) {
		const state = useApp.getState();
		const tab = state.tabs[Number(digit) - 1];
		if (!tab) return;
		event.preventDefault();
		state.activateTab(tab.id);
	}
}

export function Shortcuts() {
	useEffect(() => {
		const offCommand = window.vomp.on("app:command", ({ id }) => {
			if (id === "chat.find" && layerOpen()) return;
			runCommand(id);
		});
		window.addEventListener("keydown", onKeyDown);
		return () => {
			offCommand();
			window.removeEventListener("keydown", onKeyDown);
		};
	}, []);
	return null;
}
