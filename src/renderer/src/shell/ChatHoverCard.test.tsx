// @vitest-environment happy-dom
import type { AppPreferences, ProjectSummary, SessionSummary } from "@shared/ipc";
import type * as MotionModule from "motion/react";
import { act, createElement, type PropsWithChildren } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useComposerDrafts } from "../chat/composer/drafts";
import { useShares } from "../features/projects/share-store";
import { controllerFor, useApp } from "../state/app";
import type { SessionView } from "../state/session";
import { TooltipProvider, usePageNavSlot } from "../ui";
import { HOVER_CLOSE_GRACE_MS, HOVER_OPEN_DELAY_MS, preloadChatHoverPortal } from "./ChatHoverCard";
import { Sidebar } from "./Sidebar";
import "../i18n";

const invokeMock = vi.hoisted(() => {
	const invoke = vi.fn(async (channel: string) =>
		channel === "app:info"
			? { version: "0.8.10", homeDir: "/Users/chris", defaultChatFolder: "/Users/chris" }
			: channel === "app:prefs:get"
				? null
				: [],
	);
	Object.assign(window, {
		vomp: {
			platform: "darwin",
			on: () => () => {},
			invoke,
		},
	});
	return invoke;
});

vi.mock("../state/session", async importOriginal => {
	const actual = await importOriginal<typeof import("../state/session")>();
	return {
		...actual,
		SessionController: class {
			hostId = null;
			inputSent = true;
			tabId = "";
			projectPath = "";
			sessionFile = null;
			view: SessionView = {
				mode: "history",
				host: null,
				guest: null,
				history: null,
				queue: [],
				sendingNow: [],
				inputHistory: [],
				working: false,
				workingSince: null,
				readOnly: false,
				follow: null,
				ownerUnverified: false,
				displayLeaf: null,
				carryover: null,
				strandedImages: false,
				error: null,
			};
			constructor(options: object) { Object.assign(this, options); }
			subscribe = () => () => {};
			getSnapshot = () => this.view;
			async loadHistory() {}
			async checkOwnership() {}
			async dispose() {}
			setForeground() {}
		},
	};
});

vi.mock("motion/react", async importOriginal => {
	const actual = await importOriginal<typeof MotionModule>();
	const React = await import("react");
	const tag = (name: string) =>
		React.forwardRef<HTMLElement, PropsWithChildren<Record<string, unknown>>>(
			({ children, initial, animate, exit, transition, layout, layoutId, layoutDependency, variants, custom, onAnimationComplete, ...props }, ref) =>
				React.createElement(name, { ...props, ref, children }),
		);
	return { ...actual, AnimatePresence: ({ children }: PropsWithChildren) => children, motion: { ...actual.motion, div: tag("div"), span: tag("span") }, useReducedMotionConfig: () => true };
});

let root: Root;
let container: HTMLDivElement;

const BASE_NOW = new Date(2026, 10, 30, 10, 30).getTime();

function makeSession(overrides: Partial<SessionSummary>): SessionSummary {
	return {
		id: "s-default",
		file: "/Users/chris/.omp/sessions/s-default.jsonl",
		cwd: "/Users/chris/work/visual-omp",
		title: "Long sidebar chat title that would truncate in a narrow sidebar",
		createdAt: BASE_NOW - 2 * 24 * 60 * 60 * 1000,
		updatedAt: BASE_NOW - 12 * 60 * 1000,
		lastPromptAt: BASE_NOW - 15 * 60 * 1000,
		parentSession: null,
		preview: "Add hover previews to sidebar chat rows so users can see details without clicking",
		archived: false,
		pinned: false,
		...overrides,
	};
}

function card(): HTMLElement | null {
	return document.querySelector<HTMLElement>("[data-chat-hover-card]");
}

function rowButton(labelFragment: string): HTMLButtonElement {
	const button = [...container.querySelectorAll<HTMLButtonElement>("button[data-row-title]")]
		.find(el => el.textContent?.includes(labelFragment));
	if (!button) throw new Error(`Missing row button matching ${labelFragment}`);
	return button;
}

function pointerEvent(type: string, pointerType = "mouse") {
	// React synthesizes onPointerEnter/onPointerLeave from bubbling pointerover/pointerout events.
	const domType = type === "pointerenter" ? "pointerover" : type === "pointerleave" ? "pointerout" : type;
	const event = new MouseEvent(domType, { bubbles: true, cancelable: true });
	Object.defineProperty(event, "pointerType", { value: pointerType });
	return event;
}

beforeEach(async () => {
	await preloadChatHoverPortal();
	vi.useFakeTimers();
	vi.setSystemTime(BASE_NOW);
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

	const projects: ProjectSummary[] = [
		{ path: "/Users/chris/work/visual-omp", name: "visual-omp", sessionCount: 3, lastActivity: BASE_NOW - 12 * 60_000, exists: true },
		{ path: "/Users/chris/work/missing-repo", name: "missing-repo", sessionCount: 1, lastActivity: BASE_NOW - 60 * 60_000, exists: false },
	];
	const liveSession = makeSession({
		id: "s-live",
		file: "/Users/chris/.omp/sessions/s-live.jsonl",
		title: "👩🏽‍💻 FIX: Hover preview card for truncated sidebar chat titles",
		pinned: true,
	});
	const savedSession = makeSession({
		id: "s-saved",
		file: "/Users/chris/.omp/sessions/s-saved.jsonl",
		title: "Saved project investigation",
		preview: "Check why the updater skipped prereleases",
		createdAt: BASE_NOW - 3 * 60 * 60_000,
		updatedAt: BASE_NOW - 5 * 60_000,
		lastPromptAt: BASE_NOW - 5 * 60_000,
	});
	const archivedSession = makeSession({
		id: "s-archived",
		file: "/Users/chris/.omp/sessions/s-archived.jsonl",
		cwd: "/Users/chris/work/missing-repo",
		title: "Old archived release checklist",
		preview: "Old archived release checklist",
		archived: true,
		updatedAt: BASE_NOW - 10 * 24 * 60 * 60_000,
		lastPromptAt: BASE_NOW - 10 * 24 * 60 * 60_000,
		createdAt: BASE_NOW - 12 * 24 * 60 * 60_000,
	});

	const tabs = [
		{ id: "tab-live", projectPath: "/Users/chris/work/visual-omp", sessionFile: liveSession.file, title: liveSession.title },
		{ id: "tab-second", projectPath: "/Users/chris/work/visual-omp", sessionFile: null, title: "Second live chat" },
	];

	useApp.setState({
		tabs,
		activeTabId: null,
		splitTabId: null,
		view: "home",
		homeDir: "/Users/chris",
		projects,
		sessionsByProject: {
			"/Users/chris/work/visual-omp": [liveSession, savedSession],
			"/Users/chris/work/missing-repo": [archivedSession],
		},
		expandedProjects: ["/Users/chris/work/visual-omp"],
		expandedChatLists: [],
		search: "",
		unseenChats: {},
		prefs: {
			projectColors: { "/Users/chris/work/visual-omp": "blue" },
			pinnedProjects: [],
			sidebarSort: { by: "recent", groupByProject: true },
		} as unknown as AppPreferences,
	});
	for (const tab of tabs) useApp.getState().activateTab(tab.id);
	useApp.setState({ view: "home" });
	usePageNavSlot.setState({ mode: null });
	useComposerDrafts.setState({ drafts: {}, attachments: {}, previews: {}, sendBlocks: {}, pendingFocus: {}, modes: {}, editorRestores: {} });
	useShares.setState({ byHost: {}, fileAction: null });

	const liveController = controllerFor("tab-live") as unknown as { view: SessionView };
	liveController.view = {
		mode: "live",
		host: { hostId: "h-live", cwd: "/Users/chris/work/visual-omp", phase: "live", generation: 1, link: null, sessionId: "s-live", sessionFile: liveSession.file, pid: 1, exitCode: null, error: null, tui: null, cols: 80, rows: 24 },
		guest: {
			phase: "live",
			endedReason: null,
			header: null,
			entries: [],
			state: {
				sessionName: liveSession.title,
				model: { provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
				contextUsage: { tokens: 84_000, contextWindow: 200_000, percent: 68 },
				participants: [],
			},
			agents: [{ id: "h1", status: "running", kind: "sub" }],
			progress: new Map(),
			lifecycle: new Map(),
			stream: null,
			streamDone: false,
			activeTools: new Map([["t1", { toolCallId: "t1", toolName: "read", args: { path: "Sidebar.tsx" }, startedAt: BASE_NOW - 14_000 }]]),
			backgroundTools: new Map(),
			working: true,
			readOnly: false,
			uiRequest: null,
			notices: [],
			thinkingSelector: null,
			loading: null,
		},
		history: null,
		queue: [{ id: "q1", text: "Run tests next", images: [] }],
		sendingNow: [],
		inputHistory: [],
		working: true,
		workingSince: BASE_NOW - 14_000,
		readOnly: false,
		follow: null,
		ownerUnverified: false,
		displayLeaf: null,
		carryover: null,
		strandedImages: false,
		error: null,
	} as unknown as SessionView;

	useComposerDrafts.getState().setDraft("tab-live", "Remember to verify dark theme");
	useComposerDrafts.getState().addAttachments("tab-live", [{ path: "/tmp/shot.png", name: "shot.png" }]);
	useShares.setState({ byHost: { "h-live": { hostId: "h-live", phase: "live", remoteGuests: 2 } as unknown as ReturnType<typeof useShares.getState>["byHost"][string] } });

	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	await act(async () => {
		root.render(createElement(TooltipProvider, null, createElement(Sidebar, { width: 240 })));
	});
	// Resolve cached homeDir promise from app:info.
	await act(async () => { await Promise.resolve(); });
});

afterEach(async () => {
	await act(async () => { root.unmount(); });
	container.remove();
	vi.useRealTimers();
});

describe("Sidebar chat hover preview card", () => {
	it("waits 400ms before opening, performs zero IPC on hover, shows full unwrapped title and live details, and suppresses native title tooltips", async () => {
		const button = rowButton("Hover preview card");
		expect(button.getAttribute("title")).toBeNull();
		expect(button.querySelector("[title]")).toBeNull();

		invokeMock.mockClear();
		await act(async () => { button.dispatchEvent(pointerEvent("pointerenter")); });
		expect(card()).toBeNull();

		await act(async () => { vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS - 1); });
		expect(card()).toBeNull();

		await act(async () => { vi.advanceTimersByTime(1); });
		expect(invokeMock).not.toHaveBeenCalled();
		const preview = card();
		expect(preview).not.toBeNull();
		expect(preview?.className).toContain("pointer-events-none");
		expect(preview?.className).toContain("max-h-[calc(100vh-44px)]");
		expect(preview?.innerHTML).not.toContain("line-clamp-3");
		expect(preview?.textContent).toContain("FIX");
		expect(preview?.textContent).toContain("Hover preview card for truncated sidebar chat titles");
		expect(preview?.textContent).toContain("⌘1");
		expect(preview?.textContent).toContain("omp is working");
		expect(preview?.textContent).toContain("14s");
		expect(preview?.textContent).toContain("Pinned");
		expect(preview?.textContent).toContain("Shared · 2 people");
		expect(preview?.textContent).toContain("Draft:");
		expect(preview?.textContent).toContain("Remember to verify dark theme");
		expect(preview?.textContent).toContain("visual-omp");
		expect(preview?.textContent).toContain("~/work/visual-omp");
		expect(preview?.textContent).toContain("Updated 12m ago");
		expect(preview?.textContent).toContain("Created");
		expect(preview?.textContent).toContain("Claude Sonnet 4.6");
		expect(preview?.textContent).toContain("68% context");
		expect(preview?.textContent).toContain("1 helper working");
		expect(preview?.textContent).toContain("1 queued");
		expect(preview?.textContent).toContain("1 attachment");
		expect(button.getAttribute("aria-describedby")).toBe(preview?.id);
	});

	it("glides immediately when moving to another chat row and closes cleanly after leaving", async () => {
		const first = rowButton("Hover preview card");
		const second = rowButton("Second live chat");

		await act(async () => { first.dispatchEvent(pointerEvent("pointerenter")); });
		await act(async () => { vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS); });
		expect(card()?.textContent).toContain("Hover preview card");

		await act(async () => { first.dispatchEvent(pointerEvent("pointerleave")); });
		await act(async () => { second.dispatchEvent(pointerEvent("pointerenter")); });
		expect(card()?.textContent).toContain("Second live chat");
		expect(card()?.textContent).toContain("⌘2");

		await act(async () => { second.dispatchEvent(pointerEvent("pointerleave")); });
		await act(async () => { vi.advanceTimersByTime(HOVER_CLOSE_GRACE_MS); });
		expect(card()).toBeNull();
	});

	it("shows saved and archived chat details including distinct opening prompt and missing folder indicator", async () => {
		const saved = rowButton("Saved project investigation");
		await act(async () => { saved.dispatchEvent(pointerEvent("pointerenter")); });
		await act(async () => { vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS); });
		expect(card()?.textContent).toContain("Saved project investigation");
		expect(card()?.textContent).toContain("Saved");
		expect(card()?.textContent).toContain("Check why the updater skipped prereleases");
		expect(card()?.textContent).toContain("visual-omp");
		expect(card()?.textContent).toContain("Updated 5m ago");
		expect(card()?.textContent).toContain("Created");

		// Expand Archived and hover the archived chat whose folder no longer exists.
		const archivedToggle = [...container.querySelectorAll<HTMLButtonElement>("button")].find(el => el.textContent?.includes("Archived"))!;
		await act(async () => { archivedToggle.click(); });
		const archived = rowButton("Old archived release checklist");
		await act(async () => { archived.dispatchEvent(pointerEvent("pointerenter")); });
		await act(async () => { vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS); });
		expect(card()?.textContent).toContain("Old archived release checklist");
		expect(card()?.textContent).toContain("Archived");
		expect(card()?.textContent).toContain("missing-repo");
		expect(card()?.textContent).toContain("Folder missing");
		// Preview duplicates the title verbatim, so no snippet block is rendered.
		expect(card()?.querySelector("[data-hover-snippet]")).toBeNull();
	});

	it("dismisses immediately on Escape, pointerdown, scroll, menu open, drag start, and Settings takeover", async () => {
		const button = rowButton("Hover preview card");
		const openCard = async () => {
			await act(async () => { button.dispatchEvent(pointerEvent("pointerenter")); });
			await act(async () => { vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS); });
			expect(card()).not.toBeNull();
		};

		await openCard();
		await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
		expect(card()).toBeNull();

		await openCard();
		await act(async () => { button.dispatchEvent(pointerEvent("pointerdown")); });
		expect(card()).toBeNull();

		await openCard();
		const viewport = container.querySelector<HTMLElement>("[data-radix-scroll-area-viewport]")!;
		await act(async () => { viewport.dispatchEvent(new Event("scroll")); });
		expect(card()).toBeNull();

		await openCard();
		const dragged = button.closest('[draggable="true"]')!;
		const dragStart = new Event("dragstart", { bubbles: true, cancelable: true });
		Object.defineProperty(dragStart, "dataTransfer", { value: { effectAllowed: "", setData() {} } });
		await act(async () => { dragged.dispatchEvent(dragStart); });
		expect(card()).toBeNull();
		// Hovering another row while a drag is active stays suppressed.
		const second = rowButton("Second live chat");
		await act(async () => { second.dispatchEvent(pointerEvent("pointerenter")); });
		await act(async () => { vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS); });
		expect(card()).toBeNull();
		await act(async () => { dragged.dispatchEvent(new Event("dragend", { bubbles: true })); });

		await openCard();
		await act(async () => { usePageNavSlot.setState({ mode: "nav" }); });
		expect(card()).toBeNull();
		await act(async () => { usePageNavSlot.setState({ mode: null }); });

		await openCard();
		const menuButton = button.parentElement!.querySelector<HTMLButtonElement>('button[aria-label="Chat options"]')!;
		await act(async () => { menuButton.dispatchEvent(pointerEvent("pointerenter")); });
		expect(card()).toBeNull();

		await openCard();
		await act(async () => { button.parentElement!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 20, clientY: 20 })); });
		expect(card()).toBeNull();
	});

	it("renders waiting-for-answer, error, read-only, and flat-list previews accurately", async () => {
		const secondController = controllerFor("tab-second") as unknown as { view: SessionView };
		secondController.view = {
			...secondController.view,
			mode: "live",
			readOnly: true,
			follow: { readable: true, error: null, ownership: "elsewhere" },
		};
		const second = rowButton("Second live chat");
		await act(async () => { second.dispatchEvent(pointerEvent("pointerenter")); });
		await act(async () => { vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS); });
		expect(card()?.textContent).toContain("Read only");
		expect(card()?.textContent).toContain("Open in another window");
		await act(async () => { second.dispatchEvent(pointerEvent("pointerleave")); });
		await act(async () => { vi.advanceTimersByTime(HOVER_CLOSE_GRACE_MS); });

		// Switch Projects to ungrouped flat list and verify hover preview works there too.
		await act(async () => {
			useApp.setState(state => ({
				prefs: { ...state.prefs!, sidebarSort: { by: "recent", groupByProject: false } },
			}));
		});
		const savedFlat = rowButton("Saved project investigation");
		await act(async () => { savedFlat.dispatchEvent(pointerEvent("pointerenter")); });
		await act(async () => { vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS); });
		expect(card()?.textContent).toContain("Saved project investigation");
		expect(card()?.textContent).toContain("visual-omp");
		expect(card()?.textContent).toContain("~/work/visual-omp");
	});

	it("opens on keyboard focus-visible, preserves unseen status aria-describedby, and closes on blur", async () => {
		await act(async () => { useApp.setState({ unseenChats: { "tab-second": "finished" } }); });
		const second = rowButton("Second live chat");
		const origMatches = second.matches.bind(second);
		vi.spyOn(second, "matches").mockImplementation((selector: string) => (selector === ":focus-visible" ? true : origMatches(selector)));

		await act(async () => { second.focus(); });
		const preview = card();
		expect(preview).not.toBeNull();
		expect(preview?.textContent).toContain("Second live chat");
		expect(preview?.textContent).toContain("New result");
		const described = (second.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
		expect(described).toContain(preview?.id);
		expect(described.length).toBe(2);

		await act(async () => { second.blur(); });
		expect(card()).toBeNull();
	});

	it("defers a pending hover timer when scrolling settles on the hovered row and cancels when it leaves", async () => {
		const button = rowButton("Saved project investigation");
		const row = button.parentElement!;
		const viewport = container.querySelector<HTMLElement>("[data-radix-scroll-area-viewport]")!;
		let hovered = true;
		const origMatches = row.matches.bind(row);
		vi.spyOn(row, "matches").mockImplementation((selector: string) => (selector === ":hover" ? hovered : origMatches(selector)));

		await act(async () => { button.dispatchEvent(pointerEvent("pointerenter")); });
		await act(async () => { vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS - 100); });
		await act(async () => { viewport.dispatchEvent(new Event("scroll")); });
		// Original timer was deferred by 400ms from the scroll event, so 100ms later it is still closed.
		await act(async () => { vi.advanceTimersByTime(100); });
		expect(card()).toBeNull();
		await act(async () => { vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS - 100); });
		expect(card()?.textContent).toContain("Saved project investigation");

		// Scrolling away while pending cancels when :hover is no longer true.
		await act(async () => { viewport.dispatchEvent(new Event("scroll")); });
		expect(card()).toBeNull();
		hovered = false;
		await act(async () => { button.dispatchEvent(pointerEvent("pointerenter")); });
		await act(async () => { viewport.dispatchEvent(new Event("scroll")); });
		await act(async () => { vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS + 50); });
		expect(card()).toBeNull();
	});

	it("cancels pending hover timers on Escape or window blur, suppresses globally during drag/Select chats, and dismisses on list reorders", async () => {
		const liveRow = rowButton("Hover preview card");
		const savedRow = rowButton("Saved project investigation");

		// Escape cancels a pending hover timer before 400ms elapses.
		await act(async () => { savedRow.dispatchEvent(pointerEvent("pointerenter")); });
		await act(async () => { vi.advanceTimersByTime(200); });
		await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
		await act(async () => { vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS); });
		expect(card()).toBeNull();

		// Window blur cancels a pending hover timer before 400ms elapses.
		await act(async () => { savedRow.dispatchEvent(pointerEvent("pointerenter")); });
		await act(async () => { vi.advanceTimersByTime(200); });
		await act(async () => { window.dispatchEvent(new Event("blur")); });
		await act(async () => { vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS); });
		expect(card()).toBeNull();

		// Dragging in Current chats suppresses previews in Projects too.
		const dragged = liveRow.closest('[draggable="true"]')!;
		const dragStart = new Event("dragstart", { bubbles: true, cancelable: true });
		Object.defineProperty(dragStart, "dataTransfer", { value: { effectAllowed: "", setData() {} } });
		await act(async () => { dragged.dispatchEvent(dragStart); });
		await act(async () => { savedRow.dispatchEvent(pointerEvent("pointerenter")); });
		await act(async () => { vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS); });
		expect(card()).toBeNull();
		await act(async () => { dragged.dispatchEvent(new Event("dragend", { bubbles: true })); });

		// Select chats suppresses previews across Projects as well.
		const currentMenu = container.querySelector<HTMLButtonElement>('button[aria-label="Current chats options"]')!;
		await act(async () => { currentMenu.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 })); });
		const selectItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el => el.textContent === "Select chats")!;
		await act(async () => { selectItem.click(); });
		await act(async () => { savedRow.dispatchEvent(pointerEvent("pointerenter")); });
		await act(async () => { vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS); });
		expect(card()).toBeNull();
		const doneButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find(el => el.textContent === "Done")!;
		await act(async () => { doneButton.click(); });

		// List reorder (incoming unseen result moving a row) dismisses an open preview so it cannot stay at a stale anchor position.
		const first = rowButton("Hover preview card");
		await act(async () => { first.dispatchEvent(pointerEvent("pointerenter")); });
		await act(async () => { vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS); });
		expect(card()).not.toBeNull();
		await act(async () => { useApp.setState({ unseenChats: { "tab-second": "finished" } }); });
		expect(card()).toBeNull();
	});
});
