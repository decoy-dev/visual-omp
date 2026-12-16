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

describe("field-tolerant preference loading", () => {
	it.each(["null", "[]", "42", '"string"', "true"])("falls back to defaults for non-object JSON root %s", async raw => {
		fake.contents = raw;
		const { getPrefs } = await import("./prefs");
		const prefs = getPrefs();
		expect(prefs.theme).toBe("light");
		expect(prefs.textScale).toBe(100);
		expect(prefs.setupCompleted).toBe(true);
		expect(Object.hasOwn(prefs, "0")).toBe(false);
	});

	it("normalizes corrupt individual fields without wiping valid preferences or future keys", async () => {
		fake.contents = JSON.stringify({
			theme: "dark",
			colorTheme: "ocean",
			appUpdateSkipThrough: "0.7.1",
			futureSetting: { keep: true },
			textScale: null,
			extraProjects: "not-an-array",
			pinnedProjects: 42,
			projectColors: null,
			archivedSessions: 99,
			reducedMotion: "turbo",
			transcriptMode: 7,
			liveThinking: "yes",
			livePreview: 1,
			ompPath: 123,
			newUserApproval: "bogus",
			pinnedSessions: 42,
			ompUpdateNotice: { observedVersion: 5, pendingVersion: null, acknowledgedVersion: null },
		});
		const { getPrefs } = await import("./prefs");
		const prefs = getPrefs();
		expect(prefs).toMatchObject({
			theme: "dark",
			colorTheme: "ocean",
			appUpdateSkipThrough: "0.7.1",
			futureSetting: { keep: true },
			textScale: 100,
			extraProjects: [],
			pinnedProjects: [],
			projectColors: {},
			archivedSessions: [],
			reducedMotion: "system",
			transcriptMode: "normal",
			liveThinking: true,
			livePreview: true,
			ompPath: null,
		});
		expect(prefs.newUserApproval).toBeUndefined();
		expect(prefs.pinnedSessions).toBeUndefined();
		expect(prefs.ompUpdateNotice).toBeUndefined();
	});

	it("clamps out-of-range textScale and strips invalid entries from arrays and maps on load", async () => {
		fake.contents = JSON.stringify({
			theme: "neon",
			textScale: 500,
			extraProjects: ["/valid/a", null, 42, "", "/valid/a"],
			pinnedProjects: [false, "/valid/pin", ""],
			archivedSessions: ["s1", null, 123, "s1"],
			projectColors: { "/valid/a": "blue", "/bad": "neon", "": "red" },
		});
		const { getPrefs } = await import("./prefs");
		const prefs = getPrefs();
		expect(prefs.theme).toBe("light");
		expect(prefs.textScale).toBe(130);
		expect(prefs.extraProjects).toEqual(["/valid/a"]);
		expect(prefs.pinnedProjects).toEqual(["/valid/pin"]);
		expect(prefs.archivedSessions).toEqual(["s1"]);
		expect(prefs.projectColors).toEqual({ "/valid/a": "blue" });

		fake.contents = JSON.stringify({ textScale: 10 });
		vi.resetModules();
		expect((await import("./prefs")).getPrefs().textScale).toBe(90);

		fake.contents = JSON.stringify({ textScale: "100" });
		vi.resetModules();
		expect((await import("./prefs")).getPrefs().textScale).toBe(100);
	});

	it("blocks prototype pollution payloads on load without discarding valid settings", async () => {
		fake.contents = '{"__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}},"prototype":{"x":1},"theme":"dark","projectColors":{"__proto__":"red","/ok":"green"}}';
		const { getPrefs, setPrefs, flushPrefs } = await import("./prefs");
		const prefs = getPrefs();
		expect(prefs.theme).toBe("dark");
		expect(prefs.projectColors).toEqual({ "/ok": "green" });
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		expect(({} as Record<string, unknown>).pwned).toBeUndefined();
		expect(Object.hasOwn(prefs, "__proto__")).toBe(false);
		expect(Object.hasOwn(prefs, "constructor")).toBe(false);
		expect(Object.hasOwn(prefs, "prototype")).toBe(false);

		setPrefs({ textScale: 110 });
		await flushPrefs();
		const disk = JSON.parse(fake.contents!);
		expect(Object.hasOwn(disk, "__proto__")).toBe(false);
		expect(Object.hasOwn(disk, "constructor")).toBe(false);
		expect(Object.hasOwn(disk, "prototype")).toBe(false);
	});
});

describe("hardened setPrefs and renderer IPC boundary", () => {
	it("rejects NaN, Infinity, null, and non-numeric textScale without writing null to disk", async () => {
		fake.contents = JSON.stringify({ textScale: 115, theme: "dark" });
		const { getPrefs, setPrefs, flushPrefs } = await import("./prefs");

		for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null, "not-a-number"]) {
			setPrefs({ textScale: bad as never });
			expect(getPrefs().textScale).toBe(115);
		}
		await flushPrefs();
		expect(JSON.parse(fake.contents!).textScale).toBe(115);

		setPrefs({ textScale: 500 });
		expect(getPrefs().textScale).toBe(130);
		setPrefs({ textScale: 10 });
		expect(getPrefs().textScale).toBe(90);
	});

	it("survives malformed project arrays/maps in setPrefs and preserves finishSessionPinMigration", async () => {
		fake.contents = JSON.stringify({
			extraProjects: ["/a"],
			pinnedProjects: ["/b"],
			projectColors: { "/a": "blue" },
			pinnedSessions: ["legacy-1"],
		});
		const { finishSessionPinMigration, getPrefs, setPrefs, flushPrefs } = await import("./prefs");
		setPrefs({ extraProjects: "bad" as never, pinnedProjects: null as never, projectColors: null as never });
		expect(getPrefs().extraProjects).toEqual(["/a"]);
		expect(getPrefs().pinnedProjects).toEqual(["/b"]);
		expect(getPrefs().projectColors).toEqual({ "/a": "blue" });

		finishSessionPinMigration();
		await flushPrefs();
		expect(getPrefs().pinnedSessions).toBeUndefined();
		expect(Object.hasOwn(JSON.parse(fake.contents!), "pinnedSessions")).toBe(false);
	});

	it("throws on non-plain-object renderer preference patches", async () => {
		const { sanitizeRendererPrefsPatch, setRendererPrefs } = await import("./prefs");
		for (const bad of [null, undefined, 42, "dark", true, []]) {
			expect(() => sanitizeRendererPrefsPatch(bad)).toThrow(/object/i);
			expect(() => setRendererPrefs(bad)).toThrow(/object/i);
		}
	});

	it("strips main-only, internal, unknown, and prototype-pollution keys at the renderer boundary", async () => {
		fake.contents = JSON.stringify({
			theme: "light",
			textScale: 110,
			ompPath: "/trusted/omp",
			visualProofs: true,
			newUserApproval: "done",
			appUpdateSkipThrough: "0.8.0",
			lastAppVersion: "0.8.15",
			pinnedSessions: ["keep-me"],
			ompUpdateNotice: { observedVersion: "19.4.11", pendingVersion: null, acknowledgedVersion: null },
		});
		const { getPrefs, setRendererPrefs, flushPrefs } = await import("./prefs");

		const payload = Object.assign(JSON.parse('{"__proto__":{"polluted":true}}'), {
			theme: "dark",
			textScale: Number.NaN,
			ompPath: "/attacker/evil-omp",
			visualProofs: false,
			newUserApproval: "pending",
			appUpdateSkipThrough: "99.0.0",
			lastAppVersion: "0.0.1",
			pinnedSessions: [],
			ompUpdateNotice: { observedVersion: "0.0.0", pendingVersion: "9.9.9", acknowledgedVersion: null },
			unknownInjectedKey: "evil",
			constructor: { prototype: { hacked: true } },
		});

		const updated = setRendererPrefs(payload);
		await flushPrefs();
		expect(updated).toMatchObject({
			theme: "dark",
			textScale: 110,
			ompPath: "/trusted/omp",
			visualProofs: true,
			newUserApproval: "done",
			appUpdateSkipThrough: "0.8.0",
			lastAppVersion: "0.8.15",
			pinnedSessions: ["keep-me"],
			ompUpdateNotice: { observedVersion: "19.4.11", pendingVersion: null, acknowledgedVersion: null },
		});
		expect(Object.hasOwn(getPrefs(), "unknownInjectedKey")).toBe(false);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		expect(({} as Record<string, unknown>).hacked).toBeUndefined();

		const disk = JSON.parse(fake.contents!);
		expect(disk.theme).toBe("dark");
		expect(disk.textScale).toBe(110);
		expect(disk.ompPath).toBe("/trusted/omp");
		expect(disk.newUserApproval).toBe("done");
		expect(disk.appUpdateSkipThrough).toBe("0.8.0");
		expect(disk.lastAppVersion).toBe("0.8.15");
		expect(Object.hasOwn(disk, "unknownInjectedKey")).toBe(false);
	});

	it("persists sanitized finite textScale after loading a seeded null textScale when renderer sends NaN", async () => {
		fake.contents = JSON.stringify({ textScale: null, newUserApproval: "done" });
		const { getPrefs, setRendererPrefs, flushPrefs } = await import("./prefs");
		expect(getPrefs().textScale).toBe(100);

		setRendererPrefs({ textScale: Number.NaN, newUserApproval: "pwned", appUpdateSkipThrough: "99.0.0" });
		await flushPrefs();
		const disk = JSON.parse(fake.contents!);
		expect(disk.textScale).toBe(100);
		expect(disk.newUserApproval).toBe("done");
		expect(disk.appUpdateSkipThrough).toBeNull();
	});

	it("accepts all 25 allowlisted renderer keys, nullable clears, and avoids realpathSync on non-project updates", async () => {
		fake.contents = JSON.stringify({
			extraProjects: ["/saved/proj"],
			newChatFolder: "/saved/folder",
			preferredEditor: "cursor",
			projectColors: { "/saved/proj": "blue" },
		});
		const { getPrefs, RENDERER_PREF_KEYS, setRendererPrefs, flushPrefs } = await import("./prefs");
		expect(RENDERER_PREF_KEYS).toHaveLength(25);
		fake.realpathSync.mockClear();

		setRendererPrefs({
			theme: "dark",
			colorTheme: "ocean",
			customThemes: [],
			textScale: 125,
			reducedMotion: "on",
			transcriptMode: "verbose",
			liveThinking: false,
			livePreview: false,
			livePreviewOpenOutputs: true,
			setupCompleted: true,
			tourCompleted: true,
			sidebarSort: { by: "name", groupByProject: false },
			statusBar: { hidden: ["app.cpu"], order: ["git.branch"], seen: STATUS_BAR_KNOWN_ITEMS },
			archivedSessions: ["s1"],
			accountColors: { "anthropic:7": "emerald", "bad:1": "neon" as never, constructor: "indigo" as never },
			notifications: false,
			voiceInput: true,
			sendCrashReports: false,
			expiredSignInsShown: ["anthropic:1:"],
			preferredEditor: null,
			hibernateIdleChats: true,
		});
		expect(fake.realpathSync).not.toHaveBeenCalled();

		setRendererPrefs({
			extraProjects: ["/new/proj"],
			pinnedProjects: ["/new/pin"],
			projectColors: {},
			newChatFolder: null,
		});
		await flushPrefs();
		expect(Object.hasOwn(getPrefs().accountColors, "constructor")).toBe(false);
		expect(getPrefs()).toMatchObject({
			theme: "dark",
			colorTheme: "ocean",
			textScale: 125,
			reducedMotion: "on",
			transcriptMode: "verbose",
			liveThinking: false,
			livePreview: false,
			livePreviewOpenOutputs: true,
			setupCompleted: true,
			tourCompleted: true,
			sidebarSort: { by: "name", groupByProject: false },
			archivedSessions: ["s1"],
			extraProjects: ["/new/proj"],
			pinnedProjects: ["/new/pin"],
			projectColors: {},
			accountColors: { "anthropic:7": "emerald" },
			notifications: false,
			voiceInput: true,
			sendCrashReports: false,
			expiredSignInsShown: ["anthropic:1:"],
			newChatFolder: null,
			preferredEditor: null,
			hibernateIdleChats: true,
		});
	});

	it("strips retired classicPresentation from preferences.json on load and does not preserve it as an unknown future key", async () => {
		fake.contents = JSON.stringify({
			theme: "dark",
			classicPresentation: true,
			futureExperimentFlag: "keep-me",
		});
		const { getPrefs, setPrefs, flushPrefs } = await import("./prefs");
		const loaded = getPrefs();
		expect("classicPresentation" in loaded).toBe(false);
		expect(loaded.theme).toBe("dark");
		setPrefs({ notifications: false });
		await flushPrefs();
		const disk = JSON.parse(fake.contents ?? "{}") as Record<string, unknown>;
		expect("classicPresentation" in disk).toBe(false);
		expect(disk.futureExperimentFlag).toBe("keep-me");
		expect(disk.notifications).toBe(false);
	});
});

