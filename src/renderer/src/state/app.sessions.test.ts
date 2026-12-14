import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionsSnapshot } from "@shared/ipc";

const env = vi.hoisted(() => {
	const storage = new Map<string, string>();
	const localStorage = {
		getItem: (key: string) => storage.get(key) ?? null,
		setItem: (key: string, value: string) => void storage.set(key, value),
		removeItem: (key: string) => void storage.delete(key),
	};
	const listeners = new Map<string, Set<(payload: unknown) => void>>();
	const invoke = vi.fn(async (_channel: string, ..._args: unknown[]): Promise<unknown> => []);
	const on = vi.fn((channel: string, listener: (payload: unknown) => void) => {
		let set = listeners.get(channel);
		if (!set) {
			set = new Set();
			listeners.set(channel, set);
		}
		set.add(listener);
		return () => set.delete(listener);
	});
	const emit = (channel: string, payload: unknown) => {
		for (const listener of listeners.get(channel) ?? []) listener(payload);
	};
	vi.stubGlobal("localStorage", localStorage);
	vi.stubGlobal("window", { localStorage, vomp: { invoke, on } });
	return { storage, listeners, invoke, on, emit };
});

vi.mock("./session", () => ({
	SessionController: class {
		hostId = null;
		projectPath = "";
		constructor(options: object) { Object.assign(this, options); }
		restoreProjectPath(path: string) { this.projectPath = path; }
		async loadHistory() {}
		async checkOwnership() {}
		subscribe() { return () => undefined; }
		getSnapshot() { return { mode: "history", working: false, queue: [] }; }
		async ensureLive() {}
		async dispose() {}
		setForeground() {}
	},
}));
vi.mock("../registry/guards", async importOriginal => ({ ...await importOriginal<Record<string, unknown>>(), confirmTabClose: async () => true }));
vi.mock("../shell/hooks", () => ({ chatTitle: () => null }));
vi.mock("../chat/composer/send", () => ({ deliver: vi.fn() }));
vi.mock("../features/session-tools/slash", () => ({ routeSlash: vi.fn() }));
vi.mock("../features/session-tools/typed", () => ({ sendSlashCommand: vi.fn() }));
vi.mock("../i18n", () => ({ i18n: { t: (key: string) => key } }));
vi.mock("../ui", () => ({ toast: vi.fn() }));

beforeEach(() => {
	env.storage.clear();
	env.listeners.clear();
	vi.resetModules();
	env.invoke.mockReset();
	env.on.mockClear();
});

describe("sessions:snapshot coalescing in useApp (A-10)", () => {
	it("fetches projects, recent chats, and expanded + active projects in a single sessions:snapshot IPC call", async () => {
		const snapshot: SessionsSnapshot = {
			projects: [
				{ path: "/proj/a", name: "a", sessionCount: 1, lastActivity: 200, exists: true },
				{ path: "/proj/b", name: "b", sessionCount: 1, lastActivity: 100, exists: true },
			],
			recent: [
				{
					id: "s-a",
					file: "/sessions/a.jsonl",
					cwd: "/proj/a",
					title: "Alpha",
					createdAt: 100,
					updatedAt: 200,
					lastPromptAt: 200,
					parentSession: null,
					preview: "hello",
					archived: false,
				},
			],
			byProject: {
				"/proj/a": [
					{
						id: "s-a",
						file: "/sessions/a.jsonl",
						cwd: "/proj/a",
						title: "Alpha",
						createdAt: 100,
						updatedAt: 200,
						lastPromptAt: 200,
						parentSession: null,
						preview: "hello",
						archived: false,
					},
				],
				"/proj/b": [
					{
						id: "s-b",
						file: "/sessions/b.jsonl",
						cwd: "/proj/b",
						title: "Beta",
						createdAt: 50,
						updatedAt: 100,
						lastPromptAt: 100,
						parentSession: null,
						preview: "world",
						archived: false,
					},
				],
			},
		};

		env.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
			if (channel === "app:prefs:get") return { setupCompleted: true };
			if (channel === "omp:status") return { found: true, supported: true };
			if (channel === "app:info") return { defaultChatFolder: "/tmp", homeDir: "/home/u" };
			if (channel === "project:paths") return args[0];
			if (channel === "host:list") return [];
			if (channel === "sessions:snapshot") return snapshot;
			return [];
		});

		const { useApp } = await import("./app");
		useApp.setState({ expandedProjects: ["/proj/a"], activeProject: "/proj/b" });

		await useApp.getState().init();

		const sessionCalls = env.invoke.mock.calls.filter(([channel]) => String(channel).startsWith("sessions:"));
		expect(sessionCalls).toEqual([["sessions:snapshot", ["/proj/a", "/proj/b"], 24]]);
		expect(useApp.getState().projects).toEqual(snapshot.projects);
		expect(useApp.getState().recentSessions).toEqual(snapshot.recent);
		expect(useApp.getState().sessionsByProject["/proj/a"]?.map(s => s.id)).toEqual(["s-a"]);
		expect(useApp.getState().sessionsByProject["/proj/b"]?.map(s => s.id)).toEqual(["s-b"]);

		// sessions:changed must also coalesce into a single sessions:snapshot call (no extra sessions:list).
		env.invoke.mockClear();
		env.emit("sessions:changed", { cwd: null });
		await vi.waitFor(() => expect(env.invoke).toHaveBeenCalledWith("sessions:snapshot", ["/proj/a", "/proj/b"], 24));
		expect(env.invoke).toHaveBeenCalledTimes(1);
	});

	it("defers passive unusable-to-usable omp:status transitions only while deferOmpRecovery is active", async () => {
		const missing = { found: false, supported: false, path: null, version: null, problem: null, refused: false, minVersion: "19.4.0", installCommand: "curl" };
		const oldVersion = { ...missing, found: true, version: "19.3.9" };
		const usable = { ...missing, found: true, supported: true, path: "/bin/omp", version: "19.4.11" };
		env.invoke.mockImplementation(async (channel: string) => {
			if (channel === "app:prefs:get") return { setupCompleted: true };
			if (channel === "omp:status") return missing;
			if (channel === "app:info") return { defaultChatFolder: "/tmp", homeDir: "/home/u" };
			if (channel === "host:list") return [];
			if (channel === "sessions:snapshot") return { projects: [], recent: [], byProject: {} };
			return [];
		});

		const { deferOmpRecovery, useApp } = await import("./app");
		await useApp.getState().init();
		expect(useApp.getState().omp).toEqual(missing);

		// Without active SetupScreen deferral, passive recovery broadcasts apply immediately.
		env.emit("omp:status", usable);
		expect(useApp.getState().omp).toEqual(usable);

		// Dropping back to unusable applies even while deferred; passive recovery waits until SetupScreen unmounts.
		deferOmpRecovery(true);
		env.emit("omp:status", oldVersion);
		expect(useApp.getState().omp).toEqual(oldVersion);
		env.emit("omp:status", usable);
		expect(useApp.getState().omp).toEqual(oldVersion);

		deferOmpRecovery(false);
		env.emit("omp:status", usable);
		expect(useApp.getState().omp).toEqual(usable);
	});
});
