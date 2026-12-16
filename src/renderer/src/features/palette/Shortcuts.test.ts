// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => {
	const invoke = vi.fn(async () => []);
	Object.assign(window, {
		vomp: {
			platform: "linux",
			invoke,
			on: () => () => {},
		},
	});
	return { invoke, runCommand: vi.fn(() => true) };
});

vi.mock("./run", () => ({
	commandContext: vi.fn(() => ({ session: null, projectPath: null, entryId: null })),
	runCommand: env.runCommand,
}));

import { useApp, dockVisible } from "../../state/app";
import { OVERVIEW_DOCK } from "../../state/dockLayout";
import { resolveLeave, useLeaveConfirm, useLeaveGuard } from "../../state/leaveGuard";
import { filesView, useFiles } from "../panes/files-store";
import { openPaletteFile } from "./Palette";
import { Shortcuts } from "./Shortcuts";

let host: HTMLDivElement;
let root: Root;

function DirtyPageProbe({ onDiscard }: { onDiscard(): void }) {
	useLeaveGuard(true, onDiscard);
	return null;
}

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	env.runCommand.mockReset().mockReturnValue(true);
	env.invoke.mockReset().mockResolvedValue([]);
	Object.assign(window.vomp, { platform: "linux" });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	useApp.setState({
		view: "home",
		pageReturn: "home",
		activeTabId: null,
		splitTabId: null,
		activeProject: null,
		docks: {},
		expandedProjects: [],
		paletteOpen: false,
		sheet: null,
	});
	useFiles.setState({ byView: {} });
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	useLeaveConfirm.setState({ pending: null });
});

describe("Shortcuts AltGr handling", () => {
	it("runs view.focusSplit for Ctrl+Alt+Backslash on Linux and ignores AltGraph/non-Backslash keys", async () => {
		const makeKey = (init: KeyboardEventInit, altGraph = false) => {
			const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
			// happy-dom aliases getModifierState("AltGraph") to altKey; set explicit browser behavior.
			Object.defineProperty(event, "getModifierState", {
				value: (key: string) => (key === "AltGraph" ? altGraph : false),
			});
			return event;
		};

		await act(async () => { root.render(createElement(Shortcuts)); });

		// Genuine Ctrl+Alt+Backslash triggers split focus.
		window.dispatchEvent(makeKey({ key: "\\", code: "Backslash", ctrlKey: true, altKey: true }, false));
		expect(env.runCommand).toHaveBeenCalledWith("view.focusSplit");

		env.runCommand.mockClear();

		// AltGr generating backslash on a German/non-US layout (Ctrl+Alt+Minus) must not trigger view.focusSplit.
		window.dispatchEvent(makeKey({ key: "\\", code: "Minus", ctrlKey: true, altKey: true }, false));
		expect(env.runCommand).not.toHaveBeenCalled();

		// Explicit AltGraph modifier state must pass through even on Digit2 or Backslash.
		window.dispatchEvent(makeKey({ key: "@", code: "Digit2", ctrlKey: true, altKey: true }, true));
		window.dispatchEvent(makeKey({ key: "\\", code: "Backslash", ctrlKey: true, altKey: true }, true));
		expect(env.runCommand).not.toHaveBeenCalled();
	});
});

describe("openPaletteFile", () => {
	it("switches Home and Page views to project so the Files dock becomes visible", async () => {
		await openPaletteFile("src/app.ts", "/proj-a");
		const afterHome = useApp.getState();
		expect(afterHome.view).toBe("project");
		expect(afterHome.activeProject).toBe("/proj-a");
		expect(dockVisible(afterHome, 1400)).toBe(true);
		expect(useFiles.getState().byView[filesView(null, "/proj-a")]?.active).toBe("/proj-a/src/app.ts");

		// Reset to page view (such as Settings or Help) with overview dock hidden.
		useApp.setState({ view: "page", activeProject: "/proj-b", docks: { [OVERVIEW_DOCK]: { open: false, width: 420, pane: "changes" } } });
		await openPaletteFile("README.md", "/proj-b");
		const afterPage = useApp.getState();
		expect(afterPage.view).toBe("project");
		expect(afterPage.activeProject).toBe("/proj-b");
		expect(dockVisible(afterPage, 1400)).toBe(true);
		expect(afterPage.docks[OVERVIEW_DOCK]?.pane).toBe("files");
		expect(useFiles.getState().byView[filesView(null, "/proj-b")]?.active).toBe("/proj-b/README.md");
	});

	it("aborts opening in Files if a dirty page guard cancels leaving", async () => {
		const onDiscard = vi.fn();
		useApp.setState({ view: "page", activeProject: "/proj-c", docks: { [OVERVIEW_DOCK]: { open: false, width: 420, pane: "changes" } } });
		await act(async () => { root.render(createElement(DirtyPageProbe, { onDiscard })); });

		const pendingOpen = openPaletteFile("secret.ts", "/proj-c");
		expect(useLeaveConfirm.getState().pending).not.toBeNull();
		await act(async () => { resolveLeave(false); });
		await pendingOpen;

		expect(onDiscard).not.toHaveBeenCalled();
		expect(useApp.getState().view).toBe("page");
		expect(dockVisible(useApp.getState(), 1400)).toBe(false);
		expect(useFiles.getState().byView[filesView(null, "/proj-c")]).toBeUndefined();
	});
});

describe("Shortcuts Settings modal guard", () => {
	it("suppresses workspace modifier shortcuts while the Settings modal is open", async () => {
		useApp.setState({
			view: "page",
			page: { id: "settings", props: undefined, seq: 1 },
			tabs: [
				{ id: "t1", title: "One", projectPath: "/p", sessionFile: null },
				{ id: "t2", title: "Two", projectPath: "/p", sessionFile: null },
			],
			activeTabId: "t1",
		});
		await act(async () => { root.render(createElement(Shortcuts)); });

		const fire = (init: KeyboardEventInit) => {
			const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
			Object.defineProperty(event, "getModifierState", { value: () => false });
			window.dispatchEvent(event);
		};

		fire({ key: "2", code: "Digit2", ctrlKey: true });
		fire({ key: "f", code: "KeyF", ctrlKey: true });
		fire({ key: "\\", code: "Backslash", ctrlKey: true });
		fire({ key: "1", code: "Digit1", ctrlKey: true, altKey: true });
		fire({ key: "\\", code: "Backslash", ctrlKey: true, altKey: true });
		fire({ key: "]", code: "BracketRight", ctrlKey: true, shiftKey: true });

		expect(env.runCommand).not.toHaveBeenCalled();
		expect(useApp.getState().activeTabId).toBe("t1");
	});
});
