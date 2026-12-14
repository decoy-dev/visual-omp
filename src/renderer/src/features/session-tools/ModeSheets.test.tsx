// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionController, SessionView } from "../../state/session";
import { i18n } from "../../i18n";

beforeAll(async () => {
	await i18n.loadNamespaces("sessionDialogs");
});

const fake = vi.hoisted(() => ({
	session: null as SessionController | null,
}));

vi.mock("../../state/app", () => ({
	controllerFor: () => fake.session,
	useApp: { getState: () => ({ tabs: [] }) },
}));

vi.mock("./handoffNewChat", () => ({
	startHandoffToNewChat: vi.fn(async () => {}),
}));

import { setLiveHandoffActive } from "./handoffState";
import { TextActionSheet } from "./ModeSheets";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	setLiveHandoffActive("tab-dialog-1", false);
	setLiveHandoffActive("tab-dialog-ro", false);
	fake.session = null;
	vi.restoreAllMocks();
});

function createFakeSession(tabId: string, initialView: SessionView) {
	const listeners = new Set<() => void>();
	let current = initialView;
	const session = {
		tabId,
		projectPath: "/project",
		sessionFile: "/sessions/chat.jsonl",
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
		getSnapshot: () => current,
	} as unknown as SessionController;
	return {
		session,
		emit(next: SessionView) {
			current = next;
			for (const listener of [...listeners]) listener();
		},
	};
}

describe("TextActionDialog handoff-new eligibility", () => {
	it("re-enables handoff immediately when setLiveHandoffActive turns false after a mid-handoff SessionView emission", async () => {
		const baseView = {
			working: false,
			readOnly: false,
			mode: "live",
			host: { phase: "live", sessionFile: "/sessions/chat.jsonl" },
			guest: {
				phase: "live",
				entries: [{ type: "message", id: "u1", parentId: null, timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content: "Hi", timestamp: 1 } }],
				state: { contextUsage: { percent: 50, tokens: 5000, contextWindow: 10000 } },
			},
		} as unknown as SessionView;
		const { session, emit } = createFakeSession("tab-dialog-1", baseView);
		fake.session = session;

		await act(async () => {
			root.render(createElement(TextActionSheet, { props: { tabId: "tab-dialog-1", kind: "handoff-new" }, close: vi.fn() }));
		});
		const findSubmit = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find(btn => btn.textContent === "Start handoff");
		expect(findSubmit()?.disabled).toBe(false);

		await act(async () => setLiveHandoffActive("tab-dialog-1", true));
		expect(findSubmit()?.disabled).toBe(true);
		expect(document.body.textContent).toContain("already in progress");

		// Emit a fresh SessionView while handoff is running.
		await act(async () => emit({ ...baseView, guest: { ...baseView.guest!, state: { contextUsage: { percent: 55, tokens: 5500, contextWindow: 10000 } } } } as unknown as SessionView));
		expect(findSubmit()?.disabled).toBe(true);

		// End handoff with no further SessionView updates.
		await act(async () => setLiveHandoffActive("tab-dialog-1", false));
		expect(findSubmit()?.disabled).toBe(false);
		expect(document.body.textContent).not.toContain("already in progress");
	});

	it("preserves readOnly precedence over alreadyRunning", async () => {
		const readOnlyView = {
			working: false,
			readOnly: true,
			mode: "live",
			host: { phase: "live", sessionFile: "/sessions/chat.jsonl" },
			guest: {
				phase: "live",
				entries: [{ type: "message", id: "u1", parentId: null, timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content: "Hi", timestamp: 1 } }],
				state: {},
			},
		} as unknown as SessionView;
		const { session } = createFakeSession("tab-dialog-ro", readOnlyView);
		fake.session = session;

		await act(async () => {
			root.render(createElement(TextActionSheet, { props: { tabId: "tab-dialog-ro", kind: "handoff-new" }, close: vi.fn() }));
		});
		const findSubmit = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find(btn => btn.textContent === "Start handoff");
		expect(findSubmit()?.disabled).toBe(true);
		expect(document.body.textContent).toContain("read-only");

		await act(async () => setLiveHandoffActive("tab-dialog-ro", true));
		expect(findSubmit()?.disabled).toBe(true);
		expect(document.body.textContent).toContain("read-only");
		expect(document.body.textContent).not.toContain("already in progress");
	});
});

describe("TextActionDialog rename polish (A-50)", () => {
	it("pre-fills current chat title, offers Generate, ignores composing Enter, and blocks empty submit", async () => {
		const renameView = {
			working: false,
			readOnly: false,
			mode: "live",
			host: { hostId: "host-r", generation: 1, phase: "live" },
			guest: {
				phase: "live",
				entries: [],
				state: { sessionName: "Existing Session Title" },
			},
		} as unknown as SessionView;
		const { session } = createFakeSession("tab-dialog-1", renameView);
		const commandMock = vi.fn(async () => ({ output: [], status: undefined }));
		Object.assign(session, { command: commandMock });
		fake.session = session;
		const close = vi.fn();

		await act(async () => {
			root.render(createElement(TextActionSheet, { props: { tabId: "tab-dialog-1", kind: "rename" }, close }));
		});

		const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
		expect(input.value).toBe("Existing Session Title");
		const buttons = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')];
		expect(buttons.some(button => /\bgenerate\b/i.test(button.textContent ?? ""))).toBe(true);
		const saveBtn = buttons.find(button => button.textContent?.trim() === "Save name")!;
		expect(saveBtn.disabled).toBe(false);

		// Composing Enter must not submit or close.
		await act(async () => {
			input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, isComposing: true, bubbles: true, cancelable: true }));
		});
		expect(close).not.toHaveBeenCalled();
		expect(commandMock).not.toHaveBeenCalled();

		// Whitespace-only input disables Save and blocks Enter submission.
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
			setter?.call(input, "   ");
			input.dispatchEvent(new Event("input", { bubbles: true }));
			input.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(saveBtn.disabled).toBe(true);
		await act(async () => {
			input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
		});
		expect(close).not.toHaveBeenCalled();
		expect(commandMock).not.toHaveBeenCalled();
	});
});
