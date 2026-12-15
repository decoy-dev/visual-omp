// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CustomGreeting } from "@shared/ipc";
import type { SessionController } from "../../state/session";

const defaultVomp = vi.hoisted(() => {
	const api = {
		platform: "win32",
		invoke: vi.fn(async () => [] as CustomGreeting[]),
		on: () => () => {},
	};
	Object.defineProperty(window, "vomp", { configurable: true, value: api });
	return api;
});

import "../../i18n";
import { useApp } from "../../state/app";
import { resetGreetingRotationForTests } from "./greetingRotation";
import { EmptyChat } from "./TranscriptRow";

let container: HTMLDivElement;
let root: Root;

const makeSession = (tabId: string) => ({ tabId }) as unknown as SessionController;

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	resetGreetingRotationForTests();
	defaultVomp.invoke.mockReset().mockResolvedValue([]);
	Object.defineProperty(window, "vomp", { configurable: true, value: defaultVomp });
	useApp.setState({ projects: [] });
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	resetGreetingRotationForTests();
});

describe("EmptyChat rotating custom greetings", () => {
	it("shows the default heading and tip when app:greeting returns []", async () => {
		await act(async () => {
			root.render(createElement(EmptyChat, { session: makeSession("tab-default") }));
			await Promise.resolve();
		});
		expect(defaultVomp.invoke).toHaveBeenCalledWith("app:greeting");
		expect(container.querySelector("h2")?.textContent).toBe("What should we work on?");
		expect(container.textContent).toContain("Describe the change in plain words, or start from an example.");
	});

	it("renders a single custom headline and subtitle", async () => {
		defaultVomp.invoke.mockResolvedValue([{ id: "g-1", headline: "Good morning", subtitle: "Hope today goes well." }]);
		await act(async () => {
			root.render(createElement(EmptyChat, { session: makeSession("tab-single") }));
			await Promise.resolve();
		});
		expect(container.querySelector("h2")?.textContent).toBe("Good morning");
		expect(container.textContent).toContain("Hope today goes well.");
		expect(container.textContent).not.toContain("Describe the change in plain words");
	});

	it("rotates through every greeting across new chats without repeating until the pool cycles", async () => {
		const pool: CustomGreeting[] = [
			{ id: "g-1", headline: "First note" },
			{ id: "g-2", headline: "Second note" },
			{ id: "g-3", headline: "Third note" },
		];
		defaultVomp.invoke.mockResolvedValue(pool);

		const seen: string[] = [];
		for (const tabId of ["tab-1", "tab-2", "tab-3"]) {
			await act(async () => {
				root.render(createElement(EmptyChat, { session: makeSession(tabId) }));
				await Promise.resolve();
			});
			seen.push(container.querySelector("h2")?.textContent ?? "");
		}
		expect(new Set(seen)).toEqual(new Set(["First note", "Second note", "Third note"]));

		// A fourth new chat must not repeat the third chat's greeting back-to-back.
		await act(async () => {
			root.render(createElement(EmptyChat, { session: makeSession("tab-4") }));
			await Promise.resolve();
		});
		expect(container.querySelector("h2")?.textContent).not.toBe(seen[2]);
	});

	it("keeps a tab's assigned greeting stable across focus refreshes and updates edited text by id", async () => {
		const pool: CustomGreeting[] = [
			{ id: "g-1", headline: "Original A" },
			{ id: "g-2", headline: "Original B" },
		];
		defaultVomp.invoke.mockResolvedValue(pool);

		await act(async () => {
			root.render(createElement(EmptyChat, { session: makeSession("tab-sticky") }));
			await Promise.resolve();
		});
		const firstHeading = container.querySelector("h2")?.textContent;
		expect(firstHeading === "Original A" || firstHeading === "Original B").toBe(true);

		// Focusing with unchanged pool keeps the exact same greeting.
		await act(async () => {
			window.dispatchEvent(new Event("focus"));
			await Promise.resolve();
		});
		expect(container.querySelector("h2")?.textContent).toBe(firstHeading);

		// Editing the assigned greeting's text by id updates it in place on focus.
		const editedPool: CustomGreeting[] = [
			{ id: "g-1", headline: "Edited A" },
			{ id: "g-2", headline: "Edited B" },
		];
		defaultVomp.invoke.mockResolvedValue(editedPool);
		await act(async () => {
			window.dispatchEvent(new Event("focus"));
			await Promise.resolve();
		});
		expect(container.querySelector("h2")?.textContent).toBe(firstHeading === "Original A" ? "Edited A" : "Edited B");

		// Clearing the pool reverts to default on focus.
		defaultVomp.invoke.mockResolvedValue([]);
		await act(async () => {
			window.dispatchEvent(new Event("focus"));
			await Promise.resolve();
		});
		expect(container.querySelector("h2")?.textContent).toBe("What should we work on?");
	});

	it("falls back silently on IPC error", async () => {
		defaultVomp.invoke.mockRejectedValueOnce(new Error("boom"));
		await act(async () => {
			root.render(createElement(EmptyChat, { session: makeSession("tab-err") }));
			await Promise.resolve();
		});
		expect(container.querySelector("h2")?.textContent).toBe("What should we work on?");
	});
});
