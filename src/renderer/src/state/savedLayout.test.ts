import { describe, expect, it } from "vitest";
import { OVERVIEW_DOCK } from "./dockLayout";
import { migrateSavedLayout, readSavedLayout } from "./savedLayout";

const tab = { id: "a", projectPath: "/p", sessionFile: "/s/a.jsonl", title: null };

describe("readSavedLayout", () => {
	it("reads nothing from a saved state that is not an object", () => {
		expect(readSavedLayout(null)).toEqual({});
		expect(readSavedLayout("layout")).toEqual({});
		expect(readSavedLayout([tab])).toEqual({});
	});

	it("keeps the valid chats and drops null, damaged and unsaved ones unless allowUnsaved is set", () => {
		const unsaved = { ...tab, id: "n", sessionFile: null, title: "Scratch" };
		const read = readSavedLayout({ tabs: [null, tab, { id: 3 }, unsaved], activeTabId: "a" });
		expect(read.tabs).toEqual([tab]);
		expect(read.activeTabId).toBe("a");

		const tourRead = readSavedLayout({ tabs: [unsaved, tab], activeTabId: "n" }, { allowUnsaved: true });
		expect(tourRead.tabs).toEqual([unsaved, tab]);
		expect(tourRead.activeTabId).toBe("n");
	});

	it("leaves out fields of the wrong type so their defaults stay", () => {
		const read = readSavedLayout({ tabs: "a", activeTabId: 4, focusedSplit: "left", sidebarOpen: "yes", sidebarWidth: "wide", expandedProjects: [1] });
		expect(read).toEqual({ tabs: [], unseenChats: {}, activeTabId: null, splitTabId: null, focusedSplit: "primary", activeProject: null, docks: {} });
	});

	it("keeps valid fields independently, strips tab extras and rejects nonfinite widths", () => {
		const read = readSavedLayout({
			tabs: [{ ...tab, extra: "ignored" }],
			activeTabId: "a", splitTabId: "b", focusedSplit: "secondary", activeProject: "/p",
			sidebarOpen: false, sidebarWidth: 240, expandedProjects: ["/p", "/q"],
		});
		expect(read).toMatchObject({
			tabs: [tab], activeTabId: "a", splitTabId: "b", focusedSplit: "secondary", activeProject: "/p",
			sidebarOpen: false, sidebarWidth: 240, expandedProjects: ["/p", "/q"],
		});
		expect(read.tabs?.[0]).not.toHaveProperty("extra");
		for (const sidebarWidth of [NaN, Infinity, -Infinity]) expect(readSavedLayout({ sidebarWidth })).not.toHaveProperty("sidebarWidth");
		expect(readSavedLayout({ expandedProjects: ["/p", null] })).not.toHaveProperty("expandedProjects");
		expect(readSavedLayout({ expandedProjects: new Array(1) })).not.toHaveProperty("expandedProjects");
		expect(readSavedLayout({ tabs: [{ ...tab, title: undefined }] }).tabs).toEqual([]);
	});

	it("restores the side panels of the chats it keeps", () => {
		const docks = { a: { open: true, pane: "tasks", width: 500 }, gone: { open: true, pane: "files", width: 500 } };
		expect(readSavedLayout({ tabs: [tab], docks }).docks).toEqual({ a: { open: true, pane: "tasks", width: 500 } });
	});

	it("restores valid unseen results only for saved open chats", () => {
		const read = readSavedLayout({
			tabs: [tab, { ...tab, id: "b" }, { ...tab, id: "unsaved", sessionFile: null }],
			unseenChats: { a: "finished", b: "needsInput", unsaved: "finished", closed: "finished" },
		});
		expect(read.unseenChats).toEqual({ a: "finished", b: "needsInput" });
		expect(readSavedLayout({ tabs: [tab], unseenChats: { a: "working" } }).unseenChats).toEqual({});
	});
});

describe("migrateSavedLayout", () => {
	it("gives the old shared layout to the overview, so restored chats start closed", () => {
		expect(migrateSavedLayout({ tabs: [], dockOpen: true, dockPane: "files", dockWidth: 500 })).toEqual({
			tabs: [],
			docks: { [OVERVIEW_DOCK]: { open: true, pane: "files", width: 500 } },
		});
		expect(migrateSavedLayout({ dockOpen: false, dockPane: "diff", dockWidth: 400 })).toEqual({ docks: {} });
	});

	it("reads anything else as an empty layout", () => {
		expect(migrateSavedLayout(null)).toEqual({});
		expect(migrateSavedLayout(["a"])).toEqual({});
		expect(migrateSavedLayout({ dockOpen: "yes" })).toEqual({ docks: {} });
		expect(migrateSavedLayout(new Date())).toEqual({});
		expect(migrateSavedLayout(new Map())).toEqual({});
		expect(migrateSavedLayout({ [Symbol("invalid")]: true })).toEqual({});
		expect(migrateSavedLayout(JSON.parse('{"__proto__":{"invalid":true},"tabs":[]}'))).toEqual({ tabs: [], docks: {} });
	});
});
