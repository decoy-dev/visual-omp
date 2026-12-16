// @vitest-environment happy-dom
import type { ConfigSnapshot, SettingInfo } from "@shared/contracts/config";
import { Gear, Plug, Wrench } from "@phosphor-icons/react";
import { act, createElement, type PropsWithChildren, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n";
import { resolveLeave, useLeaveConfirm, useLeaveGuard } from "@/state/leaveGuard";
import type * as UiModule from "@/ui";
import { clearSwrCache } from "../swrCache";

const hoisted = vi.hoisted(() => ({
	sections: [] as Array<{
		id: string;
		group: "app" | "agent" | "context" | "advanced";
		order: number;
		title: string;
		icon: typeof Gear;
		scoped?: boolean;
		component: (props: { projectPath: string | null; scope: "global" | "project"; setScope(s: "global" | "project"): void; props: unknown }) => unknown;
	}>,
	invoke: vi.fn(),
	close: vi.fn(),
}));

vi.mock("@/registry/slots", async importOriginal => {
	const actual = await importOriginal<typeof import("@/registry/slots")>();
	return {
		...actual,
		settingsSections: {
			...actual.settingsSections,
			use: () => hoisted.sections,
		},
	};
});

vi.mock("motion/react", () => {
	const tag = (name: string) =>
		({ children, initial, animate, exit, transition, layout, layoutId, layoutDependency, ...props }: PropsWithChildren<Record<string, unknown>>) =>
			createElement(name, props, children);
	return { motion: { div: tag("div"), span: tag("span") }, useReducedMotionConfig: () => true };
});

vi.mock("@/ui", async importOriginal => {
	const actual = await importOriginal<typeof UiModule>();
	return { ...actual, useMotionReduced: () => true };
});

import { SettingsPage } from "./SettingsPage";

const rawStepSummary: SettingInfo = {
	key: "display.stepSummaries",
	namespace: "display",
	type: "boolean",
	description: "Caption tool calls with one-line summaries",
	enumValues: null,
	defaultValue: false,
	value: true,
	redacted: false,
	modified: true,
	source: "global",
	globalValue: true,
	projectValue: null,
};

const sampleSnapshot: ConfigSnapshot = {
	cwd: null,
	agentDir: "/agent",
	globalFile: "/agent/config.yml",
	projectFile: null,
	settings: [rawStepSummary],
};

let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
	await i18n.loadNamespaces(["manage", "settings", "shell"]);
});

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	hoisted.invoke.mockReset();
	hoisted.close.mockReset();
	hoisted.invoke.mockImplementation(async (channel: string) => {
		if (channel === "config:list") return sampleSnapshot;
		if (channel === "config:set") return { setting: { ...rawStepSummary, value: false, globalValue: false }, shadowedBy: null };
		return undefined;
	});
	window.vomp = { platform: "darwin", invoke: hoisted.invoke, on: () => () => {} } as unknown as typeof window.vomp;
	clearSwrCache();

	hoisted.sections = [
		{
			id: "general",
			group: "app",
			order: 10,
			title: "manage:settings.sections.general",
			icon: Gear,
			component: () => createElement("div", null, createElement("h1", { "data-page-title": true, tabIndex: -1 }, "General Section Body")),
		},
		{
			id: "providers",
			group: "agent",
			order: 30,
			title: "manage:settings.sections.providers",
			icon: Plug,
			component: () => createElement("div", null, createElement("h1", { "data-page-title": true, tabIndex: -1 }, "Providers Section Body")),
		},
		{
			id: "advanced",
			group: "advanced",
			order: 10,
			title: "manage:settings.sections.advanced",
			icon: Wrench,
			component: ({ props }) =>
				createElement("div", { "data-adv-query": (props as { query?: string } | undefined)?.query ?? "" }, createElement("h1", { "data-page-title": true, tabIndex: -1 }, "Advanced Section Body")),
		},
	];

	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	useLeaveConfirm.setState({ pending: null });
});

import type { SettingsSectionId } from "@/state/navigation";

async function renderSettings(section: SettingsSectionId = "general", projectPath: string | null = null) {
	await act(async () => {
		root.render(createElement(SettingsPage, { props: { section, projectPath, scope: "global" }, seq: 1, close: hoisted.close }));
	});
}

function setSearch(value: string) {
	const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
	act(() => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
		input.dispatchEvent(new Event("change", { bubbles: true }));
	});
	return input;
}

describe("SettingsPage centered modal & global search", () => {
	it("renders as an accessible centered dialog with data-state='open' and closes via X button or backdrop", async () => {
		await renderSettings();
		const modal = container.querySelector<HTMLElement>("[data-settings-modal]")!;
		expect(modal.getAttribute("role")).toBe("dialog");
		expect(modal.getAttribute("aria-modal")).toBe("true");
		expect(modal.getAttribute("data-state")).toBe("open");
		expect(modal.tabIndex).toBe(-1);
		const rail = modal.querySelector<HTMLElement>("aside")!;
		expect(rail.classList.contains("w-[min(15rem,256px)]")).toBe(true);
		expect(rail.classList.contains("w-60")).toBe(false);
		expect(container.textContent).toContain("Synced");

		await act(async () => modal.click());
		expect(hoisted.close).not.toHaveBeenCalled();

		await act(async () => container.querySelector<HTMLButtonElement>("[data-close-settings]")!.click());
		expect(hoisted.close).toHaveBeenCalledTimes(1);

		await act(async () => container.querySelector<HTMLElement>("[data-close-settings-backdrop]")!.click());
		expect(hoisted.close).toHaveBeenCalledTimes(2);
	});

	it("searches both curated UI settings and live cfg:// keys with section jump", async () => {
		await renderSettings();

		setSearch("monogram");
		expect(container.textContent).toContain("Providers, OAuth accounts & monogram colors");
		const openProviders = [...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes("Open Providers"))!;
		await act(async () => openProviders.click());
		expect(container.textContent).toContain("Providers Section Body");

		setSearch("display.stepSummaries");
		expect(container.textContent).toContain("display.stepSummaries");
		const switchEl = container.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="display.stepSummaries"]')!;
		expect(switchEl.getAttribute("aria-checked")).toBe("true");
		await act(async () => switchEl.click());
		expect(hoisted.invoke).toHaveBeenCalledWith("config:set", "display.stepSummaries", false, "global", undefined);

		const editAdv = [...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes("Edit in Advanced"))!;
		await act(async () => editAdv.click());
		expect(container.querySelector("[data-adv-query]")?.getAttribute("data-adv-query")).toBe("display.stepSummaries");
	});

	it("clears non-empty search on Escape and closes modal on Escape when search is empty", async () => {
		await renderSettings();
		const input = setSearch("monogram");
		input.focus();

		await act(async () => {
			input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		expect(input.value).toBe("");
		expect(hoisted.close).not.toHaveBeenCalled();

		await act(async () => {
			input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		expect(hoisted.close).toHaveBeenCalledOnce();
	});

	it("traps Tab and Shift+Tab focus inside the modal and restores prior focus on unmount", async () => {
		const trigger = document.createElement("button");
		trigger.textContent = "Open Settings";
		document.body.append(trigger);
		trigger.focus();

		try {
			await renderSettings();
			const modal = container.querySelector<HTMLElement>("[data-settings-modal]")!;
			const focusables = [...modal.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled])")].filter(
				el => !el.closest("[inert], [hidden], .hidden"),
			);
			const first = focusables[0]!;
			const last = focusables[focusables.length - 1]!;

			last.focus();
			await act(async () => {
				last.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
			});
			expect(document.activeElement).toBe(first);

			await act(async () => {
				first.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
			});
			expect(document.activeElement).toBe(last);

			await act(async () => {
				root.unmount();
				await Promise.resolve();
			});
			expect(document.activeElement).toBe(trigger);
			root = createRoot(container);
		} finally {
			trigger.remove();
		}
	});

	it("ignores Escape while a nested dialog is open, then closes on Escape once it closes", async () => {
		await renderSettings();
		const nested = document.createElement("div");
		nested.setAttribute("role", "dialog");
		nested.setAttribute("data-state", "open");
		document.body.append(nested);

		try {
			await act(async () => {
				container.querySelector("[data-settings-modal]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
				window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
			});
			expect(hoisted.close).not.toHaveBeenCalled();

			nested.remove();
			document.body.focus();
			await act(async () => {
				window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
			});
			expect(hoisted.close).toHaveBeenCalledOnce();
		} finally {
			nested.remove();
		}
	});

	it("keeps the active section mounted with leave guard during search and displays scope for a project", async () => {
		hoisted.sections[0]!.component = () => {
			const [dirty, setDirty] = useState(true);
			useLeaveGuard(dirty, () => setDirty(false));
			return createElement("div", { "data-dirty-section": String(dirty) }, createElement("h1", { "data-page-title": true, tabIndex: -1 }, "General Section Body"));
		};

		await renderSettings("general", "/tmp/alpha");
		expect(container.querySelector("[data-dirty-section]")?.getAttribute("data-dirty-section")).toBe("true");

		const input = setSearch("monogram");
		expect(container.textContent).toContain("All projects");
		expect(container.textContent).toContain("Project: alpha");

		const dirtyBox = container.querySelector<HTMLElement>("[data-dirty-section]")!;
		expect(dirtyBox.getAttribute("data-dirty-section")).toBe("true");
		expect(dirtyBox.closest("[inert]")).not.toBeNull();
		expect(dirtyBox.closest(".hidden")).not.toBeNull();

		const openProviders = () => [...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes("Open Providers"))!;
		await act(async () => openProviders().click());
		expect(useLeaveConfirm.getState().pending).not.toBeNull();
		expect(input.value).toBe("monogram");

		await act(async () => { resolveLeave(false); });
		expect(input.value).toBe("monogram");
		expect(container.textContent).not.toContain("Providers Section Body");

		await act(async () => openProviders().click());
		await act(async () => { resolveLeave(true); });
		expect(input.value).toBe("");
		expect(container.textContent).toContain("Providers Section Body");
	});
});
