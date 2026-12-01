import type { SessionSummary } from "@shared/ipc";
import { describe, expect, it } from "vitest";
import type { SessionView } from "../state/session";
import {
	chatCreatedAt,
	chatUpdatedAt,
	compactPreviewText,
	formatHoverCreated,
	formatHoverModelName,
	formatHoverUpdated,
	type HoverTimeLabels,
	isDistinctPreview,
	resolveHoverPosition,
	resolveHoverSnippet,
	shouldShowCreated,
} from "./chatHoverInfo";

const labels: HoverTimeLabels = {
	updatedJustNow: time => `Updated just now · ${time}`,
	updatedAgo: (ago, time) => `Updated ${ago} ago · ${time}`,
	updatedExact: date => `Updated ${date}`,
	yesterday: time => `Yesterday, ${time}`,
	created: date => `Created ${date}`,
};

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
	return {
		id: "s1",
		file: "/sessions/s1.jsonl",
		cwd: "/Users/me/project",
		title: "Fix sidebar preview",
		createdAt: Date.UTC(2026, 10, 28, 15, 0),
		updatedAt: Date.UTC(2026, 10, 30, 18, 0),
		lastPromptAt: Date.UTC(2026, 10, 30, 17, 50),
		parentSession: null,
		preview: "Add hover previews to sidebar chat rows",
		archived: false,
		...overrides,
	};
}

describe("chatHoverInfo", () => {
	it("collapses whitespace, strips private-use glyphs and caps preview length", () => {
		expect(compactPreviewText("  hello\n\n\tworld \uE000 ")).toBe("hello world");
		expect(compactPreviewText("   \uF013  ")).toBeNull();
		const long = compactPreviewText("a".repeat(300), 20);
		expect(long).toHaveLength(20);
		expect(long?.endsWith("…")).toBe(true);
	});

	it("suppresses previews that repeat the title or its prefix while keeping distinct prompts", () => {
		expect(isDistinctPreview("Check why CI failed on Windows", "Check why CI failed on Windows")).toBe(false);
		expect(isDistinctPreview("Check why CI failed on Windows…", "Check why CI failed on Windows when running ConPTY probes")).toBe(false);
		expect(isDistinctPreview("👩🏽‍💻 FIX: Check why CI failed", "Check why CI failed")).toBe(false);
		expect(isDistinctPreview("👩🏽‍💻 FIX: Windows CI probe", "Check why Windows CI timed out during ConPTY initialization")).toBe(true);
		expect(isDistinctPreview("Untitled chat", "Build the hover card component")).toBe(true);
	});

	it("computes updated and created timestamps without fabricating missing dates", () => {
		expect(chatUpdatedAt(null, null)).toBeNull();
		expect(chatCreatedAt(null, null)).toBeNull();

		const session = makeSession({ updatedAt: 10_000, lastPromptAt: 9_000, createdAt: 5_000 });
		expect(chatUpdatedAt(session, null)).toBe(10_000);
		expect(chatCreatedAt(session, null)).toBe(5_000);

		const newerLive = {
			mode: "live",
			host: null,
			working: false,
			queue: [],
			history: null,
			guest: {
				phase: "live",
				header: { timestamp: new Date(4_000).toISOString() },
				entries: [],
				stream: { timestamp: 25_000, content: [] },
			},
		} as unknown as SessionView;
		expect(chatUpdatedAt(session, newerLive)).toBe(25_000);
		expect(chatCreatedAt(null, newerLive)).toBe(4_000);
	});

	it("shows Created only when separated by at least an hour or a different local day", () => {
		const morning = new Date(2026, 10, 30, 9, 0).getTime();
		expect(shouldShowCreated(morning, morning + 15 * 60_000)).toBe(false);
		expect(shouldShowCreated(morning, morning + 60 * 60_000)).toBe(true);
		const prevNight = new Date(2026, 10, 29, 23, 50).getTime();
		const nextMorning = new Date(2026, 10, 30, 0, 10).getTime();
		expect(shouldShowCreated(prevNight, nextMorning)).toBe(true);
		expect(shouldShowCreated(null, morning)).toBe(false);
	});

	it("formats updated and created timestamps across relative and exact ranges", () => {
		const now = new Date(2026, 10, 30, 10, 30).getTime();
		const justNow = formatHoverUpdated(now - 20_000, now, labels, "en-US");
		expect(justNow).toMatch(/^Updated just now · 10:29 AM|Updated just now · 10:30 AM$/);

		const minutes = formatHoverUpdated(now - 12 * 60_000, now, labels, "en-US");
		expect(minutes).toBe("Updated 12m ago · 10:18 AM");

		const yesterday = new Date(2026, 10, 29, 20, 15).getTime();
		expect(formatHoverUpdated(yesterday, now, labels, "en-US")).toBe("Updated 14h ago · Yesterday, 8:15 PM");

		const threeDays = new Date(2026, 10, 27, 16, 5).getTime();
		expect(formatHoverUpdated(threeDays, now, labels, "en-US")).toBe("Updated 3d ago · Nov 27, 4:05 PM");

		const olderSameYear = new Date(2026, 9, 14, 14, 15).getTime();
		expect(formatHoverUpdated(olderSameYear, now, labels, "en-US")).toBe("Updated Oct 14, 2:15 PM");

		const priorYear = new Date(2025, 9, 14, 14, 15).getTime();
		expect(formatHoverUpdated(priorYear, now, labels, "en-US")).toContain("2025");
		expect(formatHoverCreated(priorYear, now, labels, "en-US")).toContain("2025");
		expect(formatHoverCreated(olderSameYear, now, labels, "en-US")).not.toContain("2026");
	});

	it("strips redundant provider prefixes from raw model selectors while preserving display names", () => {
		expect(formatHoverModelName({ provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" })).toBe("Claude Sonnet 4.6");
		expect(formatHoverModelName({ provider: "anthropic", id: "claude-sonnet-4-6", name: "anthropic/claude-sonnet-4-6" })).toBe("claude-sonnet-4-6");
		expect(formatHoverModelName(null)).toBeNull();
	});

	it("orders hover snippets by urgency: question, error, unread recap, draft, then distinct opening prompt", () => {
		const session = makeSession({ title: "Fix CI", preview: "Investigate Windows ConPTY probe timeout" });
		const waitingView = {
			host: { programStatus: { state: "blocked", msg: "Approve shell run?" } },
			guest: { phase: "live", entries: [], uiRequest: { title: "Allow running npm test?" } },
			error: "Secondary error",
		} as unknown as SessionView;
		expect(resolveHoverSnippet({ title: "Fix CI", status: "needsInput", view: waitingView, session, draftText: "Draft note" }))
			.toEqual({ kind: "question", text: "Allow running npm test?" });

		const errorView = { host: null, guest: null, error: "omp exited with status 1" } as unknown as SessionView;
		expect(resolveHoverSnippet({ title: "Fix CI", status: "error", view: errorView, session, draftText: "Draft note" }))
			.toEqual({ kind: "error", text: "omp exited with status 1" });

		const recapView = {
			host: { notices: [{ id: "n1", kind: "recap", text: "Finished updating 3 files and tests pass.", timestamp: 20_000 }] },
			guest: { phase: "live", entries: [], stream: null },
		} as unknown as SessionView;
		expect(resolveHoverSnippet({ title: "Fix CI", status: "live", unseen: "finished", view: recapView, session, draftText: "Draft note" }))
			.toEqual({ kind: "recap", text: "Finished updating 3 files and tests pass." });

		expect(resolveHoverSnippet({ title: "Fix CI", status: "live", view: null, session, draftText: "Follow up on retry count" }))
			.toEqual({ kind: "draft", text: "Follow up on retry count" });

		expect(resolveHoverSnippet({ title: "Fix CI", status: "idle", view: null, session, draftText: "" }))
			.toEqual({ kind: "preview", text: "Investigate Windows ConPTY probe timeout" });

		expect(resolveHoverSnippet({ title: "Investigate Windows ConPTY probe timeout", status: "idle", view: null, session, draftText: "" }))
			.toBeNull();
	});

	it("anchors cards to the sidebar right edge, clamps above the status bar, and flips on narrow screens", () => {
		const sidebar = { left: 0, right: 264, top: 0, bottom: 900, width: 264, height: 900 };
		const indentedRow = { left: 28, right: 256, top: 200, bottom: 232, width: 228, height: 32 };
		const normal = resolveHoverPosition(indentedRow, sidebar, { width: 320, height: 180 }, { width: 1440, height: 920 });
		expect(normal).toEqual({ left: 272, top: 196, side: "right" });

		const bottomRow = { left: 8, right: 256, top: 860, bottom: 892, width: 248, height: 32 };
		const clampedBottom = resolveHoverPosition(bottomRow, sidebar, { width: 320, height: 200 }, { width: 1440, height: 920 });
		expect(clampedBottom.top).toBe(920 - 36 - 200);
		expect(clampedBottom.side).toBe("right");

		const rightSidebar = { left: 400, right: 660, top: 0, bottom: 700, width: 260, height: 700 };
		const flipped = resolveHoverPosition({ left: 408, right: 652, top: 120, bottom: 152, width: 244, height: 32 }, rightSidebar, { width: 320, height: 160 }, { width: 800, height: 700 });
		expect(flipped).toEqual({ left: 400 - 320 - 8, top: 116, side: "left" });
	});
});
