// @vitest-environment happy-dom
import { act, createElement, type PropsWithChildren } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { i18n } from "../../../i18n";
import type * as UiModule from "../../../ui";

const fake = vi.hoisted(() => ({
	omp: null as { version: string; path: string } | null,
	updates: { omp: null as { currentVersion?: string } | null },
}));

vi.mock("@/state/app", () => ({
	useApp: (select: (state: { omp: typeof fake.omp }) => unknown) => select({ omp: fake.omp }),
}));
vi.mock("@/features/onboarding/updates", () => ({
	useUpdates: () => fake.updates,
}));
// The loading notice folds away through Expand; an animation still running at unmount is cancelled with an error,
// so these tests open and close it at once.
vi.mock("../../../ui", async importOriginal => ({ ...await importOriginal<typeof UiModule>(), Expand: ({ open, children }: PropsWithChildren<{ open: boolean }>) => (open ? children : null) }));

import { PermissionsSection } from "./PermissionsSection";

const invoke = vi.fn();
let root: Root;
let element: HTMLDivElement;
beforeEach(async () => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	await i18n.loadNamespaces("settings");
	fake.omp = null;
	fake.updates = { omp: null };
	invoke.mockReset();
	Object.assign(window, { vomp: { invoke, on: () => () => {} } });
	element = document.createElement("div"); document.body.append(element); root = createRoot(element);
});
afterEach(async () => { await act(async () => root.unmount()); element.remove(); });
const section = () => createElement(PermissionsSection, { projectPath: null, scope: "global", setScope: () => {}, props: undefined });
const toolChoices = () => element.querySelectorAll('ul [role="radio"]');
const listedTools = () => [...element.querySelectorAll("ul li span.font-mono")].map(node => node.textContent);

function mockApproval(policies: Array<{ tool: string; policy: string; source: string }> = []) {
	invoke.mockImplementation((channel: string) =>
		channel === "config:approval"
			? Promise.resolve({ cwd: null, mode: "write", modeSource: "global", policies, unrecognized: [] })
			: channel === "config:list"
				? Promise.resolve({ settings: [{ key: "tools.restrictedFolders", value: [], globalValue: null, projectValue: null, source: "default" }] })
				: Promise.resolve(undefined),
	);
}

it("shows each tool without a choice until omp reports its permissions, then its real choices", async () => {
	const approval = Promise.withResolvers<unknown>();
	const list = Promise.withResolvers<unknown>();
	invoke.mockImplementation((channel: string) => channel === "config:approval" ? approval.promise : channel === "config:list" ? list.promise : Promise.resolve(undefined));
	await act(async () => root.render(section()));
	expect(element.textContent).toContain("Read files");
	// No Default choice is shown as selected before omp says which choice applies.
	expect(toolChoices()).toHaveLength(0);
	expect(element.querySelectorAll('[aria-busy="true"]').length).toBeGreaterThanOrEqual(3);
	expect(element.textContent).not.toContain("No restricted folders");
	// The page says why the rows are placeholders, so they do not look broken.
	expect(element.querySelector('[role="status"]')?.textContent).toContain("Reading your settings from omp");
	expect(element.textContent).toContain("Waiting for omp");

	await act(async () => approval.resolve({ cwd: null, mode: "write", modeSource: "global", policies: [{ tool: "bash", policy: "deny", source: "global" }], unrecognized: [] }));
	await act(async () => list.resolve({ settings: [{ key: "tools.restrictedFolders", value: [], globalValue: null, projectValue: null, source: "default" }] }));
	expect(element.querySelector('[aria-busy="true"]')).toBeNull();
	const bash = element.querySelector('[aria-label*="Run commands"]');
	expect(bash?.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toBe("Deny");
	expect(element.textContent).toContain("No restricted folders");
	expect(element.textContent).not.toContain("Waiting for omp");
	expect(element.textContent).not.toContain("Reading your settings from omp");
});

it("drops the placeholders when omp cannot report its settings", async () => {
	invoke.mockImplementation((channel: string) => channel === "config:approval" || channel === "config:list" ? Promise.reject(new Error("omp did not answer")) : Promise.resolve(undefined));
	await act(async () => root.render(section()));
	expect(element.querySelector('[aria-busy="true"]')).toBeNull();
	expect(element.querySelector(".vo-skeleton")).toBeNull();
	expect(element.textContent).toContain("omp did not answer");
});

it("shows media for omp 19.9.0 and preserves saved generate_image rules", async () => {
	fake.omp = { version: "19.9.0", path: "/mock/omp" };
	mockApproval([{ tool: "generate_image", policy: "allow", source: "global" }]);
	await act(async () => root.render(section()));
	const tools = listedTools();
	expect(tools).toContain("media");
	expect(tools).toContain("generate_image");
	const legacy = element.querySelector('[aria-label*="Create images"]');
	expect(legacy?.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toBe("Allow");
});

it("shows generate_image for omp 19.8.16 and falls back to updates.omp.currentVersion", async () => {
	fake.omp = { version: "19.8.16", path: "/mock/omp" };
	mockApproval();
	await act(async () => root.render(section()));
	expect(listedTools()).toContain("generate_image");
	expect(listedTools()).not.toContain("media");

	fake.omp = null;
	fake.updates = { omp: { currentVersion: "19.8.16" } };
	await act(async () => root.render(section()));
	expect(listedTools()).toContain("generate_image");
	expect(listedTools()).not.toContain("media");
});

it("shows media when the installed omp version is unknown", async () => {
	fake.omp = null;
	fake.updates = { omp: null };
	mockApproval();
	await act(async () => root.render(section()));
	expect(listedTools()).toContain("media");
	expect(listedTools()).not.toContain("generate_image");
});
