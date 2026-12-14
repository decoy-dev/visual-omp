// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { i18n } from "../../i18n";
import { getCommand } from "../../registry/commands";
import type { SessionController } from "../../state/session";
import "./commands";

const fake = vi.hoisted(() => {
	Object.assign(window, { vomp: { platform: "darwin" } });
	return {
		open: vi.fn(),
		terminalTabId: null as string | null,
		tabs: [] as { id: string }[],
		closeAll: vi.fn(),
		activate: vi.fn(),
		focused: "tab",
		view: "chat",
		splitTabId: null as string | null,
		focusedSplit: "primary" as "primary" | "secondary",
		focusSplit: vi.fn(),
		focusDraft: vi.fn(),
	};
});
vi.mock("../../state/app", () => ({
	canReopenChat: () => false, closeAllChats: fake.closeAll, closeChat: vi.fn(), closeIdleChats: vi.fn(),
	controllerFor: () => ({ tabId: "tab", getSnapshot: () => ({ host: { transport: "tsp" } }) }),
	focusedTabId: () => fake.focused,
	useApp: {
		getState: () => ({
			terminalTabId: fake.terminalTabId,
			openTerminal: fake.open,
			tabs: fake.tabs,
			activeTabId: fake.focused,
			activateTab: fake.activate,
			view: fake.view,
			splitTabId: fake.splitTabId,
			focusedSplit: fake.focusedSplit,
			focusSplit: (which: "primary" | "secondary") => {
				fake.focusedSplit = which;
				fake.focusSplit(which);
			},
		}),
	},
}));
vi.mock("../../chat/composer/drafts", () => ({ useComposerDrafts: { getState: () => ({ focus: fake.focusDraft }) } }));
vi.mock("../../shell/hooks", () => ({ chatStatus: () => "idle" }));
vi.mock("../../ui", async () => ({ formatShortcut: (await import("../../ui/shortcuts")).formatShortcut, toast: vi.fn() }));
vi.mock("./run", () => ({ runCommand: vi.fn() }));
vi.mock("./TerminalSheet", () => ({ terminalSheet: { requestClose: null } }));

it("names the palette entry and hint for the omp screen and opens that chat", () => {
	fake.terminalTabId = null; fake.open.mockClear();
	const command = getCommand("view.terminal")!;
	expect(i18n.t(command.title)).toBe("Show omp screen");
	expect(i18n.t(command.hint!)).toBe("Open omp's menus and settings for this chat.");
	// This command reads only the originating controller's tab id.
	const session = { tabId: "tab" } as SessionController;
	command.run({ session, projectPath: null });
	expect(fake.open).toHaveBeenCalledExactlyOnceWith("tab");
});

it("offers Close all chats only with open tabs and uses the shared confirmation operation", async () => {
	const command = getCommand("chat.closeAll")!;
	const context = { session: null, projectPath: null };
	fake.tabs = [];
	expect(command.when?.(context)).toBe(false);
	fake.tabs = [{ id: "tab" }];
	expect(command.when?.(context)).toBe(true);
	expect(i18n.t(command.title)).toBe("Close all chats");
	await command.run(context);
	expect(fake.closeAll).toHaveBeenCalledOnce();
});

it("cycles chats in the reordered tabs sequence", () => {
	fake.tabs = [{ id: "third" }, { id: "first" }, { id: "second" }];
	fake.focused = "first";
	getCommand("view.nextTab")!.run({ session: null, projectPath: null });
	expect(fake.activate).toHaveBeenLastCalledWith("second");
	getCommand("view.prevTab")!.run({ session: null, projectPath: null });
	expect(fake.activate).toHaveBeenLastCalledWith("third");
});

it("toggles focus between split panes via view.focusSplit", () => {
	fake.focusSplit.mockClear();
	fake.focusDraft.mockClear();
	fake.view = "chat";
	fake.splitTabId = null;
	const command = getCommand("view.focusSplit")!;
	expect(command.when?.({ session: null, projectPath: null })).toBe(false);
	fake.splitTabId = "second-tab";
	fake.focusedSplit = "primary";
	fake.focused = "first-tab";
	expect(command.when?.({ session: null, projectPath: null })).toBe(true);
	command.run({ session: null, projectPath: null });
	expect(fake.focusSplit).toHaveBeenLastCalledWith("secondary");
	expect(fake.focusDraft).toHaveBeenLastCalledWith("second-tab");
	command.run({ session: null, projectPath: null });
	expect(fake.focusSplit).toHaveBeenLastCalledWith("primary");
	expect(fake.focusDraft).toHaveBeenLastCalledWith("first-tab");
});
