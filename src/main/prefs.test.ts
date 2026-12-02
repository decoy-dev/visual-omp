import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_STATUS_BAR, STATUS_BAR_KNOWN_ITEMS } from "../shared/statusBar";

const fake = vi.hoisted(() => ({
	contents: null as string | null,
	readError: null as Error | null,
	temporary: "",
	readFileSync: vi.fn(),
	realpathSync: vi.fn(),
	mkdir: vi.fn(),
	writeFile: vi.fn(),
	rename: vi.fn(),
	broadcast: vi.fn(),
}));

vi.mock("electron", () => ({ app: { getPath: () => "/fixture/visual-omp-profile" } }));
vi.mock("node:fs", () => ({ readFileSync: fake.readFileSync, realpathSync: fake.realpathSync }));
vi.mock("node:fs/promises", () => ({ mkdir: fake.mkdir, writeFile: fake.writeFile, rename: fake.rename }));
vi.mock("./ipc", () => ({ broadcast: fake.broadcast }));

// Preferences load once at module initialization, so each test imports a fresh module after configuring the profile.
beforeEach(() => {
	vi.resetModules();
	vi.clearAllMocks();
	fake.contents = null;
	fake.readError = null;
	fake.temporary = "";
	fake.realpathSync.mockImplementation((path: string) => path);
	fake.readFileSync.mockImplementation(() => {
		if (fake.readError) throw fake.readError;
		if (fake.contents === null) throw Object.assign(new Error("Preferences file is missing"), { code: "ENOENT" });
		return fake.contents;
	});
	fake.mkdir.mockResolvedValue(undefined);
	fake.writeFile.mockImplementation(async (_path: string, contents: string) => {
		fake.temporary = contents;
	});
	fake.rename.mockImplementation(async () => {
		fake.contents = fake.temporary;
	});
});

describe("first-run setup preferences", () => {
	it("starts setup and retains the pending approval default for a fresh profile", async () => {
		const { getPrefs } = await import("./prefs");
		expect(getPrefs()).toMatchObject({ setupCompleted: false, newUserApproval: "pending" });
		expect(fake.readFileSync).toHaveBeenCalledWith(join("/fixture/visual-omp-profile", "preferences.json"), "utf8");
		expect(fake.writeFile).not.toHaveBeenCalled();
	});

	it("treats an existing profile without the setup preference as complete", async () => {
		fake.contents = JSON.stringify({ theme: "dark", tourCompleted: true });
		const { getPrefs } = await import("./prefs");
		expect(getPrefs()).toMatchObject({ setupCompleted: true, theme: "dark", tourCompleted: true });
		expect(getPrefs().newUserApproval).toBeUndefined();
		expect(fake.writeFile).not.toHaveBeenCalled();
	});

	it.each([true, false])("preserves a stored setupCompleted value of %s", async setupCompleted => {
		fake.contents = JSON.stringify({ setupCompleted, newUserApproval: "done" });
		const { getPrefs } = await import("./prefs");
		expect(getPrefs()).toMatchObject({ setupCompleted, newUserApproval: "done" });
	});

	it("keeps setup complete when an existing preferences file cannot be read", async () => {
		fake.readError = Object.assign(new Error("Preferences file cannot be read"), { code: "EACCES" });
		const { getPrefs } = await import("./prefs");
		expect(getPrefs().setupCompleted).toBe(true);
		expect(getPrefs().newUserApproval).toBeUndefined();
	});

	it("keeps setup complete when an existing preferences file contains invalid JSON", async () => {
		fake.contents = "{invalid JSON";
		const { getPrefs } = await import("./prefs");
		expect(getPrefs().setupCompleted).toBe(true);
		expect(getPrefs().newUserApproval).toBeUndefined();
	});

	it.each([true, false])("persists setupCompleted as %s and restores it on the next load", async setupCompleted => {
		fake.contents = JSON.stringify({ setupCompleted: !setupCompleted, newUserApproval: "done" });
		const { getPrefs, setPrefs } = await import("./prefs");
		const preferences = setPrefs({ setupCompleted });
		expect(getPrefs().setupCompleted).toBe(setupCompleted);
		expect(fake.broadcast).toHaveBeenCalledWith("app:prefs", preferences);
		await vi.waitFor(() => expect(fake.rename).toHaveBeenCalledOnce());
		const file = join("/fixture/visual-omp-profile", "preferences.json");
		expect(fake.writeFile).toHaveBeenCalledWith(`${file}.tmp`, expect.any(String));
		expect(fake.rename).toHaveBeenCalledWith(`${file}.tmp`, file);
		expect(JSON.parse(fake.contents!)).toMatchObject({ setupCompleted, newUserApproval: "done" });
		vi.resetModules();
		const reloaded = await import("./prefs");
		expect(reloaded.getPrefs()).toMatchObject({ setupCompleted, newUserApproval: "done" });
	});
});

describe("sidebar sort preferences", () => {
	it.each([null, JSON.stringify({ theme: "dark" })])("defaults to grouped recent activity without a stored choice", async contents => {
		fake.contents = contents;
		const { getPrefs } = await import("./prefs");
		expect(getPrefs().sidebarSort).toEqual({ by: "recent", groupByProject: true });
	});

	it.each([
		[null, { by: "recent", groupByProject: true }],
		["name", { by: "recent", groupByProject: true }],
		[{ by: "future", groupByProject: false }, { by: "recent", groupByProject: false }],
		[{ by: "created", groupByProject: "off" }, { by: "created", groupByProject: true }],
		[{ by: "name" }, { by: "name", groupByProject: true }],
	])("normalizes unknown or missing fields in %j independently", async (sidebarSort, expected) => {
		fake.contents = JSON.stringify({ sidebarSort });
		const { getPrefs } = await import("./prefs");
		expect(getPrefs().sidebarSort).toEqual(expected);
	});

	it.each(["recent", "name", "created"] as const)("persists flat %s ordering across reloads", async by => {
		const { setPrefs, flushPrefs } = await import("./prefs");
		setPrefs({ sidebarSort: { by, groupByProject: false } });
		await flushPrefs();
		vi.resetModules();
		const { getPrefs } = await import("./prefs");
		expect(getPrefs().sidebarSort).toEqual({ by, groupByProject: false });
	});

	it("normalizes an invalid write and preserves the choice when unrelated preferences change", async () => {
		const { getPrefs, setPrefs, flushPrefs } = await import("./prefs");
		setPrefs({ sidebarSort: { by: "future", groupByProject: false } as never });
		expect(getPrefs().sidebarSort).toEqual({ by: "recent", groupByProject: false });
		setPrefs({ theme: "dark" });
		await flushPrefs();
		expect(JSON.parse(fake.contents!).sidebarSort).toEqual({ by: "recent", groupByProject: false });
	});
});

describe("status bar preferences", () => {
	it.each([null, "{}", '{"statusBar":null}', '{"statusBar":{"hidden":"invalid","order":false}}'])("keeps existing items shown and new chat metrics hidden for %s", async contents => {
		fake.contents = contents;
		const { getPrefs } = await import("./prefs");
		expect(getPrefs().statusBar).toEqual(DEFAULT_STATUS_BAR);
	});

	it("normalizes stored ids without hiding recovery actions", async () => {
		fake.contents = JSON.stringify({ statusBar: { hidden: ["app.cpu", "omp.status", "app.update", "app.cpu", null, ""], order: ["app.memory", 2, "app.memory", "app.cpu"] } });
		const { getPrefs } = await import("./prefs");
		expect(getPrefs().statusBar).toEqual({ hidden: ["app.cpu", "chat.cache"], order: ["app.memory", "app.cpu"], seen: STATUS_BAR_KNOWN_ITEMS });
	});

	it("persists visibility and order through unrelated writes and reload", async () => {
		const { setPrefs, flushPrefs } = await import("./prefs");
		setPrefs({ statusBar: { hidden: ["app.memory", "omp.status"], order: ["git.pr", "git.branch"] } });
		setPrefs({ theme: "dark" });
		await flushPrefs();
		vi.resetModules();
		const { getPrefs } = await import("./prefs");
		expect(getPrefs().statusBar).toEqual({ hidden: ["app.memory", "chat.cache"], order: ["git.pr", "git.branch"], seen: STATUS_BAR_KNOWN_ITEMS });
	});

	it("keeps a new optional item hidden for a 0.7.8 layout and preserves deliberate enablement after reload", async () => {
		fake.contents = JSON.stringify({ statusBar: { hidden: ["chat.context"], order: ["git.branch"] } });
		const prefs = await import("./prefs");
		const migrated = prefs.getPrefs().statusBar;
		expect(migrated.hidden).toEqual(["chat.context", "chat.cache"]);
		expect(migrated.seen).toEqual(STATUS_BAR_KNOWN_ITEMS);
		prefs.setPrefs({ statusBar: { ...migrated, hidden: migrated.hidden.filter(id => id !== "chat.cache") } });
		await prefs.flushPrefs();
		vi.resetModules();
		const reloaded = await import("./prefs");
		expect(reloaded.getPrefs().statusBar).toEqual({ hidden: ["chat.context"], order: ["git.branch"], seen: STATUS_BAR_KNOWN_ITEMS });
	});
});

// Static imports cannot exercise persisted preferences across module initialization boundaries.
describe("rollback preferences", () => {
	it.each([null, JSON.stringify({ theme: "dark" })])("defaults the update skip to null for a profile without it", async contents => {
		fake.contents = contents;
		const { getPrefs } = await import("./prefs");
		expect(getPrefs().appUpdateSkipThrough).toBeNull();
		expect(fake.writeFile).not.toHaveBeenCalled();
	});

	it.each(["0.7.1", "0.8.0-beta.11", null])("persists skip %s and restores it on the next load", async appUpdateSkipThrough => {
		fake.contents = JSON.stringify({ theme: "dark", appUpdateSkipThrough: "0.6.0" });
		const { getPrefs, setPrefs } = await import("./prefs");
		const preferences = setPrefs({ appUpdateSkipThrough });
		expect(getPrefs().appUpdateSkipThrough).toBe(appUpdateSkipThrough);
		expect(fake.broadcast).toHaveBeenCalledWith("app:prefs", preferences);
		await vi.waitFor(() => expect(fake.rename).toHaveBeenCalledOnce());
		expect(JSON.parse(fake.contents!)).toMatchObject({ theme: "dark", appUpdateSkipThrough });
		vi.resetModules();
		const reloaded = await import("./prefs");
		expect(reloaded.getPrefs().appUpdateSkipThrough).toBe(appUpdateSkipThrough);
	});

	it("retains future unknown keys when an older app changes known preferences", async () => {
		const future = {
			futureRollbackState: { selectedVersion: "0.6.7", history: ["0.7.1", "0.7.0"], completed: false },
			futureNullablePreference: null,
		};
		fake.contents = JSON.stringify({ theme: "dark", appUpdateSkipThrough: "0.7.1", ...future });
		const { getPrefs, setPrefs } = await import("./prefs");
		expect(getPrefs()).toMatchObject({ theme: "dark", appUpdateSkipThrough: "0.7.1", ...future });
		setPrefs({ theme: "light" });
		await vi.waitFor(() => expect(fake.rename).toHaveBeenCalledOnce());
		expect(JSON.parse(fake.contents!)).toMatchObject({ theme: "light", appUpdateSkipThrough: "0.7.1", ...future });
		vi.resetModules();
		const reloaded = await import("./prefs");
		expect(reloaded.getPrefs()).toMatchObject({ theme: "light", appUpdateSkipThrough: "0.7.1", ...future });
	});

	it("clears the skip without removing future keys or unrelated preferences", async () => {
		fake.contents = JSON.stringify({ theme: "dark", appUpdateSkipThrough: "0.7.1", futureUpdateMode: "manual" });
		const { setPrefs } = await import("./prefs");
		setPrefs({ appUpdateSkipThrough: null });
		await vi.waitFor(() => expect(fake.rename).toHaveBeenCalledOnce());
		expect(JSON.parse(fake.contents!)).toMatchObject({ theme: "dark", appUpdateSkipThrough: null, futureUpdateMode: "manual" });
	});
});

describe("crash-report preferences", () => {
	it.each([null, "{}", '{"sendCrashReports":"invalid"}'])("defaults reporting on for a missing or invalid choice: %s", async contents => {
		fake.contents = contents;
		const { getPrefs } = await import("./prefs");
		expect(getPrefs().sendCrashReports).toBe(true);
	});
	it("persists opt-out and preserves it through unrelated changes and reload", async () => {
		const { getPrefs, setPrefs, flushPrefs } = await import("./prefs");
		setPrefs({ sendCrashReports: false });
		setPrefs({ theme: "dark" });
		await flushPrefs();
		expect(getPrefs().sendCrashReports).toBe(false);
		vi.resetModules();
		const reloaded = await import("./prefs");
		expect(reloaded.getPrefs().sendCrashReports).toBe(false);
	});
});

describe("announced sign-in preferences", () => {
	it("loads every unique string key in first-seen order", async () => {
		const keys = Array.from({ length: 150 }, (_, index) => `anthropic:${index}:`);
		fake.contents = JSON.stringify({ expiredSignInsShown: [...keys, 7, null, "anthropic:0:"] });
		const { getPrefs } = await import("./prefs");
		expect(getPrefs().expiredSignInsShown).toEqual(keys);
	});
	it.each([null, "{}", '{"expiredSignInsShown":"anthropic:1:"}'])("starts empty for a missing or invalid list: %s", async contents => {
		fake.contents = contents;
		const { getPrefs } = await import("./prefs");
		expect(getPrefs().expiredSignInsShown).toEqual([]);
	});
	it("keeps announced keys through unrelated changes and reload", async () => {
		const { getPrefs, setPrefs, flushPrefs } = await import("./prefs");
		setPrefs({ expiredSignInsShown: ["openai-codex:4:100", "openai-codex:4:100"] });
		setPrefs({ theme: "dark" });
		await flushPrefs();
		expect(getPrefs().expiredSignInsShown).toEqual(["openai-codex:4:100"]);
		vi.resetModules();
		expect((await import("./prefs")).getPrefs().expiredSignInsShown).toEqual(["openai-codex:4:100"]);
	});
});

describe("project identity migration", () => {
	it("normalizes only project fields in a patch and leaves unrelated settings free of path lookups", async () => {
		fake.contents = JSON.stringify({
			extraProjects: ["/saved/project"], pinnedProjects: ["/saved/pin"],
			projectColors: { "/saved/color": "blue" },
		});
		// Fresh imports let the spy observe the normalizer used during preference module initialization.
		const normalize = vi.spyOn(await import("./omp/project-path"), "projectPath");
		const { getPrefs, setPrefs, flushPrefs } = await import("./prefs");
		expect(normalize.mock.calls.map(([path]) => path)).toEqual(["/saved/project", "/saved/pin", "/saved/color"]);
		normalize.mockClear(); fake.realpathSync.mockClear();
		const saved = getPrefs();
		setPrefs({ textScale: 110, theme: "dark" });
		expect(normalize).not.toHaveBeenCalled();
		expect(fake.realpathSync).not.toHaveBeenCalled();
		expect(getPrefs().extraProjects).toBe(saved.extraProjects);
		expect(getPrefs().pinnedProjects).toBe(saved.pinnedProjects);
		expect(getPrefs().projectColors).toBe(saved.projectColors);
		setPrefs({ pinnedProjects: ["/new/pin"] });
		expect(normalize.mock.calls.map(([path]) => path)).toEqual(["/new/pin"]);
		expect(getPrefs().extraProjects).toBe(saved.extraProjects);
		expect(getPrefs().projectColors).toBe(saved.projectColors);
		await flushPrefs();
		normalize.mockRestore();
	});
	it("merges aliases in list order, prefers canonical colors and keeps unrelated data through persistence", async () => {
		fake.realpathSync.mockImplementation((path: string) => path.replace("/alias/", "/resolved/"));
		// The migration uses the POSIX cwd rule even when this test runs on Windows CI.
		vi.stubGlobal("process", new Proxy(process, { get: (target, key) => key === "platform" ? "linux" : Reflect.get(target, key) }));
		try {
			fake.contents = JSON.stringify({
				extraProjects: ["/alias/a", "/resolved/a", "/missing", "/alias/b"],
				pinnedProjects: ["/alias/b", "/resolved/a", "/resolved/b"],
				projectColors: { "/alias/a": "red", "/resolved/a": "blue", "/alias/b": "green", "/missing": "gray" },
				futurePreference: { kept: true }, theme: "dark",
			});
			const { getPrefs, setPrefs, flushPrefs } = await import("./prefs");
			expect(getPrefs()).toMatchObject({
				extraProjects: ["/resolved/a", "/missing", "/resolved/b"],
				pinnedProjects: ["/resolved/b", "/resolved/a"],
				projectColors: { "/resolved/a": "blue", "/resolved/b": "green", "/missing": "gray" },
				futurePreference: { kept: true }, theme: "dark",
			});
			setPrefs({ extraProjects: ["/alias/b", "/resolved/b", "/alias/a"], pinnedProjects: ["/alias/a", "/resolved/a"], projectColors: { "/alias/a": "purple" } });
			await flushPrefs();
			expect(JSON.parse(fake.contents!)).toMatchObject({
				extraProjects: ["/resolved/b", "/resolved/a"], pinnedProjects: ["/resolved/a"],
				projectColors: { "/resolved/a": "purple" }, futurePreference: { kept: true }, theme: "dark",
			});
			vi.resetModules();
			expect((await import("./prefs")).getPrefs().extraProjects).toEqual(["/resolved/b", "/resolved/a"]);
		} finally { vi.unstubAllGlobals(); }
	});
});

describe("preferred code editor preference", () => {
	it("defaults to null, persists allowlisted editors, and resets unknown values to null", async () => {
		const { getPrefs, setPrefs, flushPrefs } = await import("./prefs");
		expect(getPrefs().preferredEditor).toBeNull();

		setPrefs({ preferredEditor: "cursor" });
		expect(getPrefs().preferredEditor).toBe("cursor");
		await flushPrefs();
		vi.resetModules();
		expect((await import("./prefs")).getPrefs().preferredEditor).toBe("cursor");

		fake.contents = JSON.stringify({ preferredEditor: "malicious-shell" });
		vi.resetModules();
		expect((await import("./prefs")).getPrefs().preferredEditor).toBeNull();
	});
});
