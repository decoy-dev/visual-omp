import { chmod, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppUpdateStatus } from "@shared/contracts/updates";
import type { OmpStatus } from "@shared/ipc";

const fake = vi.hoisted(() => ({
	userData: "",
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	broadcasts: [] as Array<{ channel: string; payload: unknown }>,
	prefs: { ompPath: null as string | null, appUpdateSkipThrough: null as string | null, ompUpdateNotice: null as unknown },
	ompStatus: vi.fn<(refresh?: boolean) => Promise<OmpStatus>>(),
	ompPath: vi.fn(),
	fetch: vi.fn<typeof fetch>(),
}));

vi.mock("electron", () => ({
	app: {
		isPackaged: true,
		getVersion: () => "0.8.15",
		getPath: () => fake.userData,
		quit: vi.fn(),
		once: vi.fn(),
	},
	shell: { openExternal: vi.fn() },
}));
vi.mock("../ipc", () => ({
	handle: (channel: string, handler: (...args: unknown[]) => unknown) => fake.handlers.set(channel, handler),
	broadcast: (channel: string, payload: unknown) => fake.broadcasts.push({ channel, payload }),
}));
vi.mock("../env", () => ({ userEnv: async () => ({}) }));
vi.mock("../prefs", () => ({
	getPrefs: () => fake.prefs,
	setPrefs: (patch: Record<string, unknown>) => Object.assign(fake.prefs, patch),
	flushPrefs: async () => {},
}));
vi.mock("../omp/locate", () => ({
	ompPath: () => fake.ompPath(),
	ompStatus: (refresh?: boolean) => fake.ompStatus(refresh),
}));
vi.mock("../omp/cli", () => ({ runOmp: vi.fn() }));
vi.mock("../omp/refused", () => ({ ompStartError: async (e: unknown) => e }));
vi.mock("../omp/rpc", () => ({ rpcRequest: vi.fn() }));
vi.mock("../attention", () => ({ tagScoopShortcut: vi.fn() }));
vi.mock("./updates/install-switch", () => ({ registerInstallSwitch: vi.fn() }));

const scratch: string[] = [];

beforeEach(async () => {
	vi.resetModules();
	fake.handlers.clear();
	fake.broadcasts.length = 0;
	fake.ompStatus.mockReset();
	fake.fetch.mockReset();
	fake.userData = await mkdtemp(join(tmpdir(), "vomp-updates-cache-"));
	scratch.push(fake.userData);
	vi.stubGlobal("fetch", fake.fetch);
	(await import("./updates")).register();
});

afterEach(async () => {
	vi.unstubAllGlobals();
	for (const dir of scratch.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

describe("updates ETag 304 and omp binary stat cache (A-27)", () => {
	it("sends If-None-Match on subsequent forced check and preserves prior release data on HTTP 304", async () => {
		fake.fetch
			.mockResolvedValueOnce(new Response(JSON.stringify([
				{
					tag_name: "v0.9.1",
					name: "visual-omp 0.9.1",
					body: "Release notes",
					html_url: "https://github.com/decoy-dev/visual-omp/releases/tag/v0.9.1",
					draft: false,
					prerelease: false,
					published_at: "2026-12-10T00:00:00.000Z",
					assets: [],
				},
			]), { status: 200, headers: { "Content-Type": "application/json", ETag: '"etag-1"' } }))
			.mockResolvedValueOnce(new Response(null, { status: 304, headers: { ETag: '"etag-1"' } }));

		const check = fake.handlers.get("updates:app:check") as (force?: boolean) => Promise<AppUpdateStatus>;
		const first = await check(true);
		expect(first).toMatchObject({ latestVersion: "0.9.1", error: null });

		const second = await check(true);
		expect(second).toMatchObject({ latestVersion: "0.9.1", error: null, fromCache: false });
		const secondCallHeaders = fake.fetch.mock.calls[1]?.[1]?.headers as Record<string, string>;
		expect(secondCallHeaders["If-None-Match"]).toBe('"etag-1"');
	});

	it("skips ompStatus(true) when installed omp binary mtime and size are unchanged and invalidates on mtime change", async () => {
		const bin = join(fake.userData, "omp");
		await writeFile(bin, "v1\n");
		await chmod(bin, 0o755);

		fake.ompStatus
			.mockResolvedValueOnce({ found: true, path: bin, version: "19.4.11", minVersion: "19.4.0", installCommand: "", supported: true, refused: false, problem: null })
			.mockResolvedValueOnce({ found: true, path: bin, version: "19.4.12", minVersion: "19.4.0", installCommand: "", supported: true, refused: false, problem: null });

		const installed = fake.handlers.get("updates:omp:installed") as () => Promise<string | null>;
		expect(await installed()).toBe("19.4.11");
		expect(fake.ompStatus).toHaveBeenCalledTimes(1);

		expect(await installed()).toBe("19.4.11");
		expect(fake.ompStatus).toHaveBeenCalledTimes(1);

		const future = new Date(Date.now() + 5_000);
		await utimes(bin, future, future);
		expect(await installed()).toBe("19.4.12");
		expect(fake.ompStatus).toHaveBeenCalledTimes(2);
	});
});
