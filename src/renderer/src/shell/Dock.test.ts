// @vitest-environment happy-dom
import { Folder } from "@phosphor-icons/react";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../i18n";
import { lazyView } from "../registry/lazy";
import { type PaneProps, type PaneSpec, panes } from "../registry/slots";
import { TooltipProvider } from "../ui";
import { Dock } from "./Dock";

// Idle preloading would load the pane before the test fails it.
vi.mock("../registry/idle", () => ({ preloadWhenIdle: () => {} }));

const shell = import.meta.glob<{ load: Record<string, string> }>("../i18n/en/shell.json", { eager: true, import: "default" })["../i18n/en/shell.json"]!;
const panesText = import.meta.glob<{ dock: Record<string, string> }>("../i18n/en/panes.json", { eager: true, import: "default" })["../i18n/en/panes.json"]!;

let available = false;
const PaneBody = lazyView<PaneProps>(async () => {
	if (!available) throw new Error("Chunk unavailable");
	return () => createElement("output", null, "Pane content");
});
panes.register({ id: "test-pane", order: 1, title: "panes:names.files", icon: Folder, component: PaneBody });

let container: HTMLDivElement;
let root: Root;
let crashes: unknown[];

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	const proto = window.Animation?.prototype as (Animation & { cancel: (() => void) & { __vompGuarded?: boolean } }) | undefined;
	if (proto && !proto.cancel.__vompGuarded) {
		const origCancel = proto.cancel;
		const wrapped = function (this: Animation) {
			this.finished.catch(() => {});
			origCancel.call(this);
		};
		wrapped.__vompGuarded = true;
		proto.cancel = wrapped;
	}
	container = document.createElement("div");
	document.body.append(container);
	crashes = [];
	root = createRoot(container, { onUncaughtError: error => crashes.push(error) });
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
});

it("shows Try again inside the side panel when a pane does not load, then the pane once it loads", async () => {
	// The project overview's side panel needs no chat.
	await act(async () => root.render(createElement(TooltipProvider, null, createElement(Dock, { chatKey: "overview", width: 360 }))));
	await act(async () => {
		await PaneBody.preload().catch(() => {});
	});
	expect(container.querySelector("aside")?.textContent).toContain(shell.load.failedTitle);
	expect(container.querySelector(`button[aria-label="${panesText.dock.close}"]`)).not.toBeNull();
	expect(container.querySelector("output")).toBeNull();

	available = true;
	const retry = [...container.querySelectorAll("button")].find(button => button.textContent === shell.load.retry)!;
	await act(async () => {
		retry.click();
		await PaneBody.preload();
	});
	expect(container.querySelector("output")?.textContent).toBe("Pane content");
	expect(crashes).toEqual([]);
});

it("renders 1-click core pane tabs with keyboard navigation and secondary overflow menu", async () => {
	const { useApp } = await import("../state/app");
	useApp.setState({ docks: { overview: { open: true, pane: "diff", width: 400 } } });
	const Stub = (name: string): PaneSpec["component"] => () => createElement("div", { "data-pane-body": name }, name);
	panes.register({ id: "diff", order: 10, title: "panes:names.diff", icon: Folder, component: Stub("diff") });
	panes.register({ id: "files", order: 20, title: "panes:names.files", icon: Folder, component: Stub("files") });
	panes.register({ id: "tasks", order: 40, title: "panes:names.tasks", icon: Folder, component: Stub("tasks") });
	panes.register({ id: "terminal", order: 60, title: "panes:names.terminal", icon: Folder, component: Stub("terminal") });
	panes.register({ id: "preview", order: 30, title: "panes:names.preview", icon: Folder, component: Stub("preview") });

	await act(async () => root.render(createElement(TooltipProvider, null, createElement(Dock, { chatKey: "overview", width: 400 }))));

	const tabs = [...container.querySelectorAll<HTMLButtonElement>('[role="tablist"] [role="tab"]')];
	expect(tabs.map(el => el.textContent?.trim())).toEqual(["Changes", "Files", "Tasks", "Terminal"]);
	expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
	expect(container.querySelector('[data-pane-body="diff"]')).not.toBeNull();

	// 1-click switches directly to Terminal.
	await act(async () => { tabs[3]?.click(); });
	expect(useApp.getState().docks.overview?.pane).toBe("terminal");

	// ArrowRight wraps back from Terminal to Changes; End/Home also work cleanly.
	await act(async () => {
		tabs[3]?.focus();
		tabs[3]?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
	});
	expect(useApp.getState().docks.overview?.pane).toBe("diff");

	// Secondary overflow trigger exists for Preview.
	expect(container.querySelector(`button[aria-label="${panesText.dock.more}"]`)).not.toBeNull();
});
