import { describe, expect, it, vi } from "vitest";
import { posix, resolve } from "node:path";
import { build } from "esbuild";
import { NATIVE_EXTENSION_SOURCE } from "./native-extension";

interface CommandFixture {
	files?: { name: string; side?: boolean }[];
	shadowed?: string[];
	requests?: { id: string; kind: string; prompt?: { id: string; sessionId: string; text: string; images?: number; classicEditor?: { expected: string } }; epoch?: string }[];
	jobs?: Record<string, unknown>[];
	jobsEpoch?: string;
	delivery?: { queued: number; delivering: boolean };
	streaming?: boolean;
	pendingMessages?: boolean;
	shutdownUnavailable?: boolean;
	ompVersion?: string | null;
	modernTheme?: boolean;
	continueShortcuts?: readonly string[];
}
// Exercise generated code with the public SDK exports injected; runtime integration uses the isolated binary fixture.
function harness(options: CommandFixture = {}) {
	const env: Record<string, string> = { VOMP_NATIVE_BRIDGE: "http://127.0.0.1:1234/token" };
	const requests: { url: string; body?: string }[] = [];
	const timers = new Map<number, { callback: () => void | Promise<void>; delay: number }>();
	let nextTimer = 0;
	let parkedPoll: { resolve: (res: { ok: boolean; headers: { get(name: string): string | null }; json(): Promise<unknown[]> }) => void } | null = null;
	const makeResponse = (url: string, bodyItems?: unknown[]) => ({
		ok: true,
		headers: { get: (_name: string): string | null => options.jobsEpoch ?? null },
		json: async (): Promise<unknown[]> => bodyItems ?? (url.split("?")[0]!.endsWith("/requests") ? options.requests ?? [] : []),
	});
	const fetch = vi.fn(async (url: string, request?: { body?: string; signal?: AbortSignal }) => {
		requests.push({ url, body: request?.body });
		const parsed = new URL(url);
		const reqEpoch = parsed.searchParams.get("epoch");
		if (parsed.pathname.endsWith("/requests") && reqEpoch !== null) {
			if (reqEpoch !== (options.jobsEpoch ?? null)) {
				return makeResponse(url, []);
			}
			return new Promise<ReturnType<typeof makeResponse>>((resolve, reject) => {
				const onAbort = () => {
					if (parkedPoll?.resolve === resolve) parkedPoll = null;
					reject(new Error("aborted"));
				};
				if (request?.signal?.aborted) { onAbort(); return; }
				request?.signal?.addEventListener("abort", onAbort, { once: true });
				parkedPoll = {
					resolve: res => {
						request?.signal?.removeEventListener("abort", onAbort);
						resolve(res);
					},
				};
			});
		}
		return makeResponse(url);
	});
	const theme = options.modernTheme
		? { name: "custom", json: { statusLineBg: "#000000", text: "#ffffff" }, hex: (key: string) => key === "statusLineBg" ? "#000000" : "#ffffff", symbols: { symbol: () => "IMAGE" } }
		: { getAllThemeColorHexes: () => ["#ffffff"], getBgHex: () => "#000000", getColorHex: () => "#ffffff", symbol: () => "IMAGE" };
	const modes = { plan: { status: "inactive" }, vibe: { status: "inactive" }, goal: { status: "inactive" }, loop: { status: "inactive" } };
	const shutdown = vi.fn();
	const context = { agent: { kind: "main" }, ui: { theme, getTheme: async () => theme, getAllThemes: async () => [{ name: "custom" }] }, shutdown: options.shutdownUnavailable ? undefined : shutdown, sessionModes: { getState: () => modes, set: vi.fn() }, sessionManager: { getCwd: () => "/project", getSessionFile: () => "/session.jsonl", getSessionId: () => "session" }, getAsyncJobSnapshot: vi.fn(() => ({ running: options.jobs ?? [], recent: [{ id: "finished" }], delivery: options.delivery ?? { queued: 0, delivering: false } })), isIdle: () => !options.streaming, hasPendingMessages: () => options.pendingMessages === true };
	const handlers = new Map<string, (event: unknown, ctx?: unknown) => Promise<void>>();
	const discover = vi.fn(async (_options: { cwd: string }) => options.files ?? []);
	const body = NATIVE_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace("export default function", "return function");
	const themeColor = options.modernTheme
		? { resolveVarRefs: (value: string | number, vars: Record<string, string>) => vars[value] ?? value, paletteHex: () => "#eeeeee" }
		: { resolveVarRefs: (value: string | number, vars: Record<string, string>) => vars[value] ?? value, ansi256ToHex: () => "#eeeeee" };
	const sdkBase = {
		...(options.modernTheme ? { getCurrentThemeName: () => "custom" } : {}),
		...(options.continueShortcuts !== undefined ? { settings: { continueShortcuts: options.continueShortcuts } } : {}),
	};
	const ompSdk = options.ompVersion === null ? sdkBase : { ...sdkBase, VERSION: options.ompVersion ?? "18.17.0" };
	const ompSettings = options.continueShortcuts !== undefined
		? { cfgContinueShortcuts: { get: (settings: { continueShortcuts?: readonly string[] }) => settings.continueShortcuts } }
		: undefined;
	const factory = new Function("process", "fetch", "setTimeout", "clearTimeout", "loadThemeJson", "themeColor", "existsSync", "homedir", "join", "discoverSlashCommands", "ompSdk", "ompSettings", body)(
		{ env, platform: "darwin" }, fetch, (callback: () => void | Promise<void>, delay: number) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; }, (id: number) => timers.delete(id),
		async () => ({ vars: { background: "#123456" }, terminal: { background: "background", foreground: 255, ansi: Array(16).fill("#abcdef") } }),
		themeColor, () => false, () => "/tmp/omp-1814/agent-HostParity/home", posix.join, discover, ompSdk, ompSettings,
	);
	factory({
		pi: { getAgentDir: () => "/tmp/omp-1814/agent-HostParity" },
		on: (name: string, handler: (event: unknown, ctx?: unknown) => Promise<void>) => handlers.set(name, handler),
		getCommands: () => (options.shadowed ?? []).map(name => ({ name })),
	});
	const flushMicrotasks = async () => {
		for (let i = 0; i < 12; i++) await Promise.resolve();
	};
	return {
		env, requests, context, shutdown, handlers, discover, fetch,
		tick: async () => {
			const dirty = [...timers].find(([, timer]) => timer.delay === 500);
			if (dirty) { timers.delete(dirty[0]); await dirty[1].callback(); }
			if (parkedPoll) {
				const waiter = parkedPoll;
				parkedPoll = null;
				waiter.resolve(makeResponse("http://127.0.0.1:1234/token/requests", options.requests ?? []));
				await flushMicrotasks();
			} else {
				const retry = [...timers].find(([, timer]) => timer.delay === 50 || timer.delay === 250);
				if (retry) {
					timers.delete(retry[0]);
					await retry[1].callback();
					await flushMicrotasks();
				}
			}
		},
		expirePrompts: async () => {
			for (const [id, timer] of [...timers]) if (timer.delay === 30_000) { timers.delete(id); await timer.callback(); }
		},
	};
}

describe("hosted extension lifecycle", () => {
	it("reads named compiled/custom theme JSON across legacy and omp 19.2 ResolvedTheme shapes, scrubs the bridge from tool env and restores it only for shutdown/restart", async () => {
		for (const modernTheme of [false, true]) {
			const test = harness({ modernTheme, ...(modernTheme ? { ompVersion: "19.2.0" } : {}) });
			expect(test.env.VOMP_NATIVE_BRIDGE).toBeUndefined();
			await test.handlers.get("session_start")!({}, test.context);
			const snapshot = JSON.parse(test.requests.find(item => item.url.endsWith("/snapshot"))!.body!);
			expect(snapshot.ompVersion).toBe(modernTheme ? "19.2.0" : "18.17.0");
			expect(snapshot.theme).toMatchObject({ name: "custom", background: "#000000", foreground: "#ffffff", terminal: { background: "#123456", foreground: "#eeeeee", ansi: Array(16).fill("#abcdef") } });
			expect(snapshot.location.cwd).toBe("/project");
			await test.handlers.get("session_shutdown")!({});
			expect(test.env.VOMP_NATIVE_BRIDGE).toBe("http://127.0.0.1:1234/token");
			await test.handlers.get("session_start")!({}, test.context);
			expect(test.env.VOMP_NATIVE_BRIDGE).toBeUndefined();
		}
	});
	it("keeps mode and location reports when the SDK has no VERSION export", async () => {
		const test = harness({ ompVersion: null });
		await test.handlers.get("session_start")!({}, test.context);
		const snapshot = JSON.parse(test.requests.find(item => item.url.endsWith("/snapshot"))!.body!);
		expect(snapshot.ompVersion).toBeUndefined();
		expect(snapshot.modes).toEqual(test.context.sessionModes.getState());
		expect(snapshot.location.cwd).toBe("/project");
	});
	it("never reports helper modes or restores its bridge into a helper environment", async () => {
		const test = harness();
		await test.handlers.get("session_start")!({}, { ...test.context, agent: { kind: "sub" } });
		await test.handlers.get("mode_changed")!({}, { ...test.context, agent: { kind: "sub" } });
		await test.handlers.get("session_shutdown")!({});
		expect(test.requests).toEqual([]);
		expect(test.env.VOMP_NATIVE_BRIDGE).toBeUndefined();
	});
	it("requests SDK shutdown without touching the contaminated editor or submitting a command", async () => {
		const test = harness({ requests: [{ id: "shutdown", kind: "shutdown" }] });
		await test.handlers.get("session_start")!({}, test.context);
		expect(test.shutdown).toHaveBeenCalledExactlyOnceWith();
		expect(test.context.sessionModes.set).not.toHaveBeenCalled();
		expect(test.requests.filter(item => !item.url.endsWith("/requests") && !item.url.endsWith("/snapshot"))).toEqual([]);
	});
	it("leaves unavailable SDK shutdown to the host's explicit native stop decision", async () => {
		const test = harness({ requests: [{ id: "shutdown", kind: "shutdown" }], shutdownUnavailable: true });
		await test.handlers.get("session_start")!({}, test.context);
		expect(test.shutdown).not.toHaveBeenCalled();
		expect(test.context.sessionModes.set).not.toHaveBeenCalled();
		expect(test.requests.filter(item => !item.url.endsWith("/requests") && !item.url.endsWith("/snapshot"))).toEqual([]);
	});
	it("retains the wait for remaining jobs and delivery handoffs, then reports quiet completion", async () => {
		const options: CommandFixture = { jobs: [{ id: "bg_1" }, { id: "bg_2" }], requests: [{ id: "wait", kind: "asyncWork" }], delivery: { queued: 0, delivering: false } };
		const test = harness(options);
		await test.handlers.get("session_start")!({}, test.context);
		options.jobs!.shift();
		await test.tick();
		options.jobs = [];
		options.delivery = { queued: 1, delivering: true };
		await test.tick();
		options.delivery = { queued: 0, delivering: false };
		await test.tick();
		expect(test.requests.filter(item => item.url.endsWith("/async-work/wait")).map(item => JSON.parse(item.body!).pending)).toEqual([true, true, true, false]);
	});
	it("does not report quiescence while a continuation streams or messages remain queued", async () => {
		const options: CommandFixture = { requests: [{ id: "wait", kind: "asyncWork" }], streaming: true };
		const test = harness(options);
		await test.handlers.get("session_start")!({}, test.context);
		options.streaming = false; options.pendingMessages = true;
		await test.tick();
		options.pendingMessages = false;
		await test.tick();
		expect(test.requests.filter(item => item.url.endsWith("/async-work/wait")).map(item => JSON.parse(item.body!).pending)).toEqual([true, true, false]);
	});
	it("publishes running purposes and captions on periodic ticks without shipping output or unchanged snapshots", async () => {
		const job = { id: "bg_1", intent: "Building the installer", caption: "Compiles the desktop bundle", command: "make", output: "private output", durationMs: 1 };
		const test = harness({ jobs: [job] });
		await test.handlers.get("session_start")!({}, test.context);
		const snapshots = () => test.requests.filter(item => item.url.endsWith("/snapshot"));
		expect(JSON.parse(snapshots()[0]!.body!).asyncJobs).toEqual([{ id: "bg_1", intent: job.intent, caption: job.caption }]);
		job.durationMs++;
		await test.tick();
		expect(snapshots()).toHaveLength(1);
		job.caption = "Packages the signed desktop bundle";
		await test.tick();
		expect(snapshots()).toHaveLength(2);
		expect(JSON.parse(snapshots()[1]!.body!).asyncJobs[0].caption).toBe(job.caption);
		expect(test.context.getAsyncJobSnapshot).toHaveBeenCalledTimes(3);
	});
	it("bounds metadata and encoded payloads so large job lists cannot block mode and location reports", async () => {
		const test = harness({ jobs: Array.from({ length: 1000 }, (_, index) => ({ id: `bg_${index}`, intent: "\u0000".repeat(10000), caption: "\u0000".repeat(10000) })) });
		await test.handlers.get("session_start")!({}, test.context);
		const encoded = test.requests.find(item => item.url.endsWith("/snapshot"))!.body!;
		const snapshot = JSON.parse(encoded);
		expect(encoded.length).toBeLessThan(65536);
		expect(JSON.stringify(snapshot.asyncJobs).length).toBeLessThanOrEqual(24000);
		expect(snapshot.asyncJobs.length).toBeGreaterThan(0);
		expect(snapshot.asyncJobs.length).toBeLessThanOrEqual(100);
		expect(snapshot.asyncJobs[0].intent).toHaveLength(2048);
		expect(snapshot.asyncJobs[0].caption).toHaveLength(1024);
		expect(snapshot.location.cwd).toBe("/project");
		expect(snapshot.modes).toEqual(test.context.sessionModes.getState());
	});
	it("caps numerous small summaries and treats older SDK data without captions as empty", async () => {
		const test = harness({ jobs: Array.from({ length: 1000 }, (_, index) => ({ id: `bg_${index}` })) });
		await test.handlers.get("session_start")!({}, test.context);
		const snapshot = JSON.parse(test.requests.find(item => item.url.endsWith("/snapshot"))!.body!);
		expect(snapshot.asyncJobs).toHaveLength(100);
		expect(snapshot.asyncJobs[0]).toEqual({ id: "bg_0", intent: null, caption: null });
	});
	it("refreshes unchanged metadata after the existing request poll learns a new bridge epoch", async () => {
		const options = { jobsEpoch: "first", jobs: [{ id: "bg_1", caption: "Compiles the bundle" }] };
		const test = harness(options);
		await test.handlers.get("session_start")!({}, test.context);
		await test.tick();
		options.jobsEpoch = "next";
		await test.tick();
		await test.tick();
		const snapshots = test.requests.filter(item => item.url.endsWith("/snapshot")).map(item => JSON.parse(item.body!));
		expect(snapshots.map(snapshot => snapshot.asyncJobsEpoch)).toEqual([null, "first", "next"]);
		expect(snapshots[2].asyncJobs).toEqual([{ id: "bg_1", intent: null, caption: "Compiles the bundle" }]);
	});
	it("ignores an older context's request response after a fresh session starts", async () => {
		const test = harness({ jobsEpoch: "current" });
		const fetch = test.fetch.getMockImplementation()!;
		const entered = Promise.withResolvers<void>();
		const delayed = Promise.withResolvers<void>();
		let held = false;
		test.fetch.mockImplementation(async (url, request) => {
			if (url.endsWith("/requests") && !held) {
				held = true; entered.resolve(); await delayed.promise;
				return { ok: true, headers: { get: () => "old" }, json: async () => [] };
			}
			return fetch(url, request);
		});
		const previous = test.handlers.get("session_start")!({}, test.context);
		await entered.promise;
		await test.handlers.get("session_start")!({}, { ...test.context });
		delayed.resolve(); await previous;
		await test.tick();
		const snapshots = test.requests.filter(item => item.url.endsWith("/snapshot")).map(item => JSON.parse(item.body!));
		expect(snapshots.at(-1).asyncJobsEpoch).toBe("current");
	});
	it("does not let a delayed shutdown clear a newer session's context", async () => {
		const options: CommandFixture = { jobsEpoch: "current" };
		const test = harness(options);
		await test.handlers.get("session_start")!({}, test.context);
		const fetch = test.fetch.getMockImplementation()!;
		const delayed = Promise.withResolvers<void>();
		test.fetch.mockImplementationOnce(async (url, request) => { await delayed.promise; return fetch(url, request); });
		const shutdown = test.handlers.get("session_shutdown")!({});
		const nextContext = { ...test.context, sessionManager: { ...test.context.sessionManager, getCwd: () => "/next" } };
		await test.handlers.get("session_start")!({}, nextContext);
		delayed.resolve(); await shutdown;
		options.jobs = [{ id: "bg_after", caption: "Active on newer session" }];
		await test.tick();
		const snapshots = test.requests.filter(item => item.url.endsWith("/snapshot")).map(item => JSON.parse(item.body!));
		expect(snapshots.at(-1)).toMatchObject({ location: { cwd: "/next" }, asyncJobsEpoch: "current" });
		expect(snapshots.at(-1).shutdown).toBeUndefined();
	});
});

describe("exact native prompt observation", () => {
	const watch = (id: string, text = "exact prompt", sessionId = "session", epoch = "current", images?: number) => ({ id, kind: "watchPrompt", prompt: { id, sessionId, text, images }, epoch });
	const input = (text = "exact prompt", source = "interactive") => ({ text, source });
	const states = (test: { requests: { url: string; body?: string }[] }) => test.requests.filter(item => item.url.includes("/prompt/")).map(item => ({ id: item.url.split("/").at(-1), ...JSON.parse(item.body!) }));

	it("registers before confirming armed and observes without handling or awaiting input", async () => {
		const test = harness({ jobsEpoch: "current", requests: [watch("first")] });
		const fetch = test.fetch.getMockImplementation()!;
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		test.fetch.mockImplementation(async (url, request) => {
			const response = await fetch(url, request);
			if (url.endsWith("/prompt/first") && request?.body && JSON.parse(request.body).state === "armed") { entered.resolve(); await release.promise; }
			return response;
		});
		const starting = test.handlers.get("session_start")!({}, test.context);
		await entered.promise;
		expect(test.handlers.get("input")!(input(), test.context)).toBeUndefined();
		expect(states(test).map(item => item.state)).toEqual(["armed", "input"]);
		release.resolve(); await starting;
		expect(test.context.sessionModes.set).not.toHaveBeenCalled();
	});

	it("requires exact text, session and interactive source and leaves unmatched watches armed", async () => {
		const test = harness({ jobsEpoch: "current", requests: [watch("first")] });
		await test.handlers.get("session_start")!({}, test.context);
		for (const text of ["exact prompt ", "exact", "another prompt", "exact\r\nprompt"]) test.handlers.get("input")!(input(text), test.context);
		test.handlers.get("input")!(input(), { ...test.context, sessionManager: { ...test.context.sessionManager, getSessionId: () => "other" } });
		test.handlers.get("input")!(input("exact prompt", "extension"), test.context);
		test.handlers.get("input")!(input("exact prompt", "rpc"), test.context);
		expect(states(test).map(item => item.state)).toEqual(["armed"]);
		test.handlers.get("input")!(input(), test.context);
		test.handlers.get("input")!(input(), test.context);
		expect(states(test)).toEqual([
			{ id: "first", state: "armed", sessionId: "session", epoch: "current", emptyResume: false },
			{ id: "first", state: "input", sessionId: "session", epoch: "current" },
		]);
	});

	it("takes only the oldest matching watch once per normal input", async () => {
		const test = harness({ jobsEpoch: "current", requests: [watch("first"), watch("unmatched", "other"), watch("second")] });
		await test.handlers.get("session_start")!({}, test.context);
		test.handlers.get("input")!(input(), test.context);
		test.handlers.get("input")!(input(), test.context);
		test.handlers.get("input")!(input(), test.context);
		expect(states(test).filter(item => item.state === "input").map(item => item.id)).toEqual(["first", "second"]);
		test.handlers.get("input")!(input("other"), test.context);
		expect(states(test).filter(item => item.state === "input").map(item => item.id)).toEqual(["first", "second", "unmatched"]);
	});

	it("ignores wrong-session and stale-epoch arms and removes forgotten watches through the request queue", async () => {
		const options: CommandFixture = { jobsEpoch: "current", requests: [watch("wrong-session", "exact prompt", "other"), watch("old", "exact prompt", "session", "old"), watch("forgotten")] };
		const test = harness(options);
		await test.handlers.get("session_start")!({}, test.context);
		expect(states(test).map(item => item.id)).toEqual(["forgotten"]);
		options.requests = [{ id: "forgotten", kind: "forgetPrompt", epoch: "current" }];
		await test.tick();
		test.handlers.get("input")!(input(), test.context);
		expect(states(test).map(item => item.state)).toEqual(["armed"]);
	});

	it("clears observation on generation changes, session switches and shutdown", async () => {
		const options: CommandFixture = { jobsEpoch: "current", requests: [watch("old-generation")] };
		const test = harness(options);
		await test.handlers.get("session_start")!({}, test.context);
		options.jobsEpoch = "next"; options.requests = [];
		await test.tick();
		test.handlers.get("input")!(input(), test.context);
		options.requests = [watch("old-session", "exact prompt", "session", "next")];
		await test.tick();
		options.requests = [];
		await test.handlers.get("session_switch")!({}, { ...test.context });
		test.handlers.get("input")!(input(), test.context);
		options.requests = [watch("shutdown", "exact prompt", "session", "next")];
		await test.tick();
		await test.handlers.get("session_shutdown")!({});
		test.handlers.get("input")!(input(), test.context);
		expect(states(test).map(item => item.state)).toEqual(["armed", "armed", "armed"]);
	});

	it("expires retained text and refuses excessive watch storage", async () => {
		const options: CommandFixture = { jobsEpoch: "current", requests: Array.from({ length: 65 }, (_, index) => watch(String(index))) };
		const test = harness(options);
		await test.handlers.get("session_start")!({}, test.context);
		expect(states(test).filter(item => item.state === "armed")).toHaveLength(64);
		expect(states(test).at(-1)).toMatchObject({ id: "64", state: "error" });
		options.requests = [];
		await test.expirePrompts();
		test.handlers.get("input")!(input(), test.context);
		expect(states(test).filter(item => item.state === "input")).toEqual([]);
	});

	it("does not observe after the bridge refuses its armed confirmation", async () => {
		const test = harness({ jobsEpoch: "current", requests: [watch("refused")] });
		const fetch = test.fetch.getMockImplementation()!;
		test.fetch.mockImplementation(async (url, request) => {
			const response = await fetch(url, request);
			return url.endsWith("/prompt/refused") ? { ...response, ok: false } : response;
		});
		await test.handlers.get("session_start")!({}, test.context);
		test.handlers.get("input")!(input(), test.context);
		expect(states(test).map(item => item.state)).toEqual(["armed"]);
	});

	it("reports empty-resume only for an idle, unqueued shortcut whose public branch has no user message", async () => {
		for (const text of [".", "c", "normal prompt"]) {
			const test = harness({ jobsEpoch: "current", requests: [watch(text, text)] });
			const context = { ...test.context, sessionManager: { ...test.context.sessionManager, getBranch: () => [{ type: "message", message: { role: "assistant" } }, { type: "custom" }] } };
			await test.handlers.get("session_start")!({}, context);
			expect(states(test)[0].emptyResume).toBe(text !== "normal prompt");
		}
		for (const options of [{ streaming: true, pendingMessages: false }, { streaming: false, pendingMessages: true }, { streaming: false, pendingMessages: false }]) {
			const test = harness({ ...options, jobsEpoch: "current", requests: [watch("shortcut", ".")] });
			const context = { ...test.context, sessionManager: { ...test.context.sessionManager, getBranch: () => options.streaming || options.pendingMessages ? [] : [{ type: "message", message: { role: "user" } }] } };
			await test.handlers.get("session_start")!({}, context);
			expect(states(test)[0].emptyResume).toBe(false);
		}
		const unavailable = harness({ jobsEpoch: "current", requests: [watch("shortcut", "c")] });
		await unavailable.handlers.get("session_start")!({}, unavailable.context);
		expect(states(unavailable)[0].emptyResume).toBe(false);
	});

	it("gates emptyResume on the running host's effective continueShortcuts setting", async () => {
		for (const [shortcuts, text, expected] of [
			[[".", "c"], ".", true],
			[[".", "c"], "c", true],
			[["."], ".", true],
			[["."], "c", false],
			[["c"], ".", false],
			[["c"], "c", true],
			[[], ".", false],
			[[], "c", false],
		] as const) {
			const test = harness({ jobsEpoch: "current", continueShortcuts: shortcuts, requests: [watch("check", text)] });
			const context = { ...test.context, sessionManager: { ...test.context.sessionManager, getBranch: () => [] } };
			await test.handlers.get("session_start")!({}, context);
			expect(states(test)[0].emptyResume, `shortcuts=${JSON.stringify(shortcuts)} text=${text}`).toBe(expected);
		}
	});

	it("matches exactly owned leading image markers and dimensions while preserving multiline authored text", async () => {
		const authored = "compare these images\nkeep this second line exact";
		for (const prefix of ["[Image #1] [Image #2]", "[Image #1, 640x480]\n[Image #2, 1280x720]", "[Image #1]\n[Image #2, 100x200]"]) {
			const test = harness({ jobsEpoch: "current", requests: [watch("images", authored, "session", "current", 2)] });
			await test.handlers.get("session_start")!({}, test.context);
			const event = { ...input(`${prefix}\n${authored}`), images: [{ type: "image", data: "AA==", mimeType: "image/png" }, { type: "image", data: "AQ==", mimeType: "image/png" }] };
			expect(test.handlers.get("input")!(event, test.context)).toBeUndefined();
			test.handlers.get("input")!(event, test.context);
			expect(states(test).filter(item => item.state === "input")).toEqual([{ id: "images", state: "input", sessionId: "session", epoch: "current" }]);
		}
	});

	it("does not strip nonleading, malformed, unowned or out-of-order markers or accept wrong image counts and text", async () => {
		const test = harness({ jobsEpoch: "current", requests: [watch("images", "authored\ntext", "session", "current", 2)] });
		await test.handlers.get("session_start")!({}, test.context);
		const images = [{ type: "image", data: "AA==", mimeType: "image/png" }, { type: "image", data: "AQ==", mimeType: "image/png" }];
		for (const text of [
			"[Image #2] [Image #1] authored\ntext",
			"[Image #1] authored\ntext",
			"[Image #1] [Image #2] [Image #3] authored\ntext",
			"intro [Image #1] [Image #2] authored\ntext",
			"[Image #01] [Image #2] authored\ntext",
			"[Video #1] [Image #2] authored\ntext",
			"[Image #1, metadata] [Image #2] authored\ntext",
			"[Image #1, 640X480] [Image #2] authored\ntext",
			"[Image #1] [Image #2] authored text",
			"[Image #1] [Image #2] authored\ntext ",
		]) test.handlers.get("input")!({ ...input(text), images }, test.context);
		for (const wrongImages of [undefined, [], images.slice(0, 1), [...images, images[0]]]) {
			test.handlers.get("input")!({ ...input("[Image #1] [Image #2] authored\ntext"), images: wrongImages }, test.context);
			test.handlers.get("input")!({ ...input("authored\ntext"), images: wrongImages }, test.context);
		}
		test.handlers.get("input")!({ ...input("[Image #1] [Image #2] authored\ntext"), images }, { ...test.context, sessionManager: { ...test.context.sessionManager, getSessionId: () => "other" } });
		expect(states(test).filter(item => item.state === "input")).toEqual([]);
		test.handlers.get("input")!({ ...input("[Image #1] [Image #2] authored\ntext"), images }, test.context);
		expect(states(test).filter(item => item.state === "input")).toHaveLength(1);
	});

	it("never normalizes image prefixes without ownership metadata or removes authored markers", async () => {
		const test = harness({ jobsEpoch: "current", requests: [watch("plain")] });
		await test.handlers.get("session_start")!({}, test.context);
		const images = [{ type: "image", data: "AA==", mimeType: "image/png" }];
		test.handlers.get("input")!({ ...input("[Image #1] exact prompt"), images }, test.context);
		test.handlers.get("input")!({ ...input(), images }, test.context);
		expect(states(test).filter(item => item.state === "input")).toEqual([]);
		test.handlers.get("input")!(input(), test.context);
		expect(states(test).filter(item => item.state === "input")).toHaveLength(1);
		const literal = harness({ jobsEpoch: "current", requests: [watch("literal", "[Image #7] is authored text", "session", "current", 1)] });
		await literal.handlers.get("session_start")!({}, literal.context);
		literal.handlers.get("input")!({ ...input("[Image #1] [Image #7] is authored text"), images }, literal.context);
		expect(states(literal).filter(item => item.state === "input")).toHaveLength(1);
	});

	it("refuses invalid image ownership counts and does not report image-bearing shortcuts as empty resume", async () => {
		for (const images of [0, -1, 1.5, Number.POSITIVE_INFINITY]) {
			const test = harness({ jobsEpoch: "current", requests: [watch("invalid", "exact prompt", "session", "current", images)] });
			await test.handlers.get("session_start")!({}, test.context);
			expect(states(test)).toEqual([]);
		}
		const test = harness({ jobsEpoch: "current", requests: [watch("shortcut", ".", "session", "current", 1)] });
		await test.handlers.get("session_start")!({}, { ...test.context, sessionManager: { ...test.context.sessionManager, getBranch: () => [] } });
		expect(states(test)[0].emptyResume).toBe(false);
	});

	it("publishes sorted scheduled prompts from sessionManager.getEntries() and clears when emptied", async () => {
		const entries: unknown[] = [
			{
				type: "custom",
				id: "s1",
				parentId: null,
				timestamp: "2026-12-02T10:00:00Z",
				customType: "scheduled_prompts",
				data: {
					nextId: 4,
					prompts: [
						{ id: 3, text: "Later", dueAt: 9000, createdAt: 1000 },
						{ id: 2, text: "Soon", dueAt: 5000, createdAt: 1000 },
						{ id: 0, text: "Invalid", dueAt: 4000, createdAt: 1000 },
					],
				},
			},
		];
		const test = harness({ jobsEpoch: "current" });
		const context = {
			...test.context,
			sessionManager: {
				...test.context.sessionManager,
				getEntries: () => entries,
			},
		};
		await test.handlers.get("session_start")!({}, context);
		const snapshots = () => test.requests
			.filter(request => request.url.endsWith("/snapshot") && request.body)
			.map(request => JSON.parse(request.body!) as Record<string, unknown>);
		expect(snapshots().at(-1)).toMatchObject({
			scheduledPrompts: [
				{ id: 2, text: "Soon", dueAt: 5000, createdAt: 1000 },
				{ id: 3, text: "Later", dueAt: 9000, createdAt: 1000 },
			],
			scheduledPromptsTotal: 2,
		});
		entries.push({
			type: "custom",
			id: "s-many",
			parentId: "s1",
			timestamp: "2026-12-02T10:00:30Z",
			customType: "scheduled_prompts",
			data: {
				nextId: 56,
				prompts: Array.from({ length: 55 }, (_, index) => ({
					id: index + 1,
					text: `Prompt ${index + 1}`,
					dueAt: 10_000 + index * 1000,
					createdAt: 1000,
				})),
			},
		});
		await test.handlers.get("mode_changed")!({}, context);
		const truncated = snapshots().at(-1) as { scheduledPrompts?: unknown[]; scheduledPromptsTotal?: number };
		expect(truncated.scheduledPrompts).toHaveLength(50);
		expect(truncated.scheduledPromptsTotal).toBe(55);
		entries.push({
			type: "custom",
			id: "s2",
			parentId: "s-many",
			timestamp: "2026-12-02T10:01:00Z",
			customType: "scheduled_prompts",
			data: { nextId: 56, prompts: [] },
		});
		await test.handlers.get("mode_changed")!({}, context);
		expect(snapshots().at(-1)).toMatchObject({ scheduledPrompts: [], scheduledPromptsTotal: 0 });
	});

	it("keeps all @oh-my-pi imports lazy and omits subpaths rejected by omp 19.3+ extension loading", () => {
		const staticImports = [...NATIVE_EXTENSION_SOURCE.matchAll(/^\s*import\s+[\s\S]*?(?:from\s+)?["']([^"']+)["'];?\s*$/gm)].map(match => match[1] ?? "");
		expect(staticImports).toEqual(["node:fs", "node:os", "node:path"]);
		expect(staticImports.some(spec => spec.startsWith("@oh-my-pi/"))).toBe(false);
		expect(NATIVE_EXTENSION_SOURCE).not.toMatch(/["']@oh-my-pi\/pi-tui\/(?:theme|prompt\/magic-keywords)["']/);
		expect(NATIVE_EXTENSION_SOURCE).not.toMatch(/setTimeout\(\s*tick\s*,\s*250\s*\)/);
	});

	it("handles reloadSettings (A-16) and all A-17 ExtensionAPI/ExtensionContext controls cleanly", async () => {
		const sent: Array<{ url: string; body: unknown }> = [];
		const reloadFromDisk = vi.fn(async () => {});
		const setModel = vi.fn(async () => true);
		const setThinkingLevel = vi.fn(async () => {});
		const setServiceTierTwoArg = vi.fn(async (_family: string, _tier: string | undefined) => {});
		const setSessionName = vi.fn(async () => {});
		const compact = vi.fn(async () => {});
		const getContextUsage = vi.fn(() => ({ tokens: 24_000, contextWindow: 200_000, percent: 12 }));
		const getContextBreakdown = vi.fn(async () => ({ system: 6000, total: 24000 }));
		const resolvePlanReview = vi.fn(async () => true);
		const getPendingPlanReview = vi.fn(() => ({ reviewId: "live-review-uuid" }));

		const models = [
			{ provider: "openai", id: "gpt-5.4", contextWindow: 128_000 },
			{ provider: "anthropic", id: "small-model", contextWindow: 10_000 },
		];
		let queued: unknown[] = [
			{ id: "r1", kind: "reloadSettings" },
			{ id: "c-model-ok", kind: "setModel", model: { provider: "openai", id: "gpt-5.4" } },
			{ id: "c-model-missing", kind: "setModel", model: { provider: "openai", id: "missing" } },
			{ id: "c-model-over", kind: "setModel", model: { provider: "anthropic", id: "small-model" } },
			{ id: "c-think", kind: "setThinkingLevel", level: "auto" },
			{ id: "c-tier", kind: "setServiceTier", tier: "priority" },
			{ id: "c-name", kind: "setSessionName", name: "Bridge Title" },
			{ id: "c-compact", kind: "compact", options: { instructions: "Keep tests" } },
			{ id: "c-usage", kind: "getContextUsage" },
			{ id: "c-breakdown", kind: "getContextBreakdown" },
			{ id: "c-plan", kind: "resolvePlanReview", review: { reviewId: "fallback-id", choice: "execute" } },
		];
		const fetch = vi.fn(async (url: string, request?: { body?: string }) => {
			if (request?.body) sent.push({ url, body: JSON.parse(request.body) });
			const parsed = new URL(url);
			if (parsed.pathname.endsWith("/requests")) {
				const out = queued;
				queued = [];
				return { ok: true, headers: { get: () => "epoch-1" }, json: async () => out };
			}
			return { ok: true, headers: { get: () => "epoch-1" }, json: async () => [] };
		});
		const handlers = new Map<string, (event: unknown, ctx?: unknown) => Promise<void>>();
		const body = NATIVE_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace("export default function", "return function");
		const factory = new Function("process", "fetch", "setTimeout", "clearTimeout", "loadThemeJson", "themeColor", "existsSync", "homedir", "join", "discoverSlashCommands", "ompSdk", body)(
			{ env: { VOMP_NATIVE_BRIDGE: "http://127.0.0.1:9999/tok" }, platform: "darwin", pid: 7777 },
			fetch, () => 1, () => {},
			async () => ({}), { resolveVarRefs: (v: unknown) => v, ansi256ToHex: () => "#ffffff" },
			() => false, () => "/home", posix.join, async () => [],
			{ VERSION: "19.4.11", settings: { reloadFromDisk } },
		);
		factory({
			pi: { getAgentDir: () => "/agent" },
			on: (name: string, fn: (event: unknown, ctx?: unknown) => Promise<void>) => handlers.set(name, fn),
			getCommands: () => [],
			setModel,
			setThinkingLevel,
			setServiceTier: setServiceTierTwoArg,
			setSessionName,
		});
		const theme = { getAllThemeColorHexes: () => ["#ffffff"], getBgHex: () => "#000000", getColorHex: () => "#ffffff" };
		const ctx = {
			agent: { kind: "main" },
			model: { provider: "openai", id: "gpt-5.4" },
			modelRegistry: { find: (p: string, id: string) => models.find(m => m.provider === p && m.id === id) ?? null, getAll: () => models, getAvailable: () => models },
			ui: { theme, getTheme: async () => theme },
			sessionModes: { getState: () => ({ plan: { status: "inactive" }, vibe: { status: "inactive" }, goal: { status: "inactive" }, loop: { status: "inactive" } }) },
			sessionManager: { getCwd: () => "/project", getSessionFile: () => "/session.jsonl", getSessionId: () => "sess" },
			getAsyncJobSnapshot: () => ({ running: [], recent: [], delivery: { queued: 0, delivering: false } }),
			isIdle: () => true,
			hasPendingMessages: () => false,
			compact,
			getContextUsage,
			getContextBreakdown,
			resolvePlanReview,
			getPendingPlanReview,
		};
		await handlers.get("session_start")!({}, ctx);
		for (let i = 0; i < 8; i++) await Promise.resolve();

		const bySuffix = (suffix: string) => sent.find(item => item.url.endsWith(suffix))?.body;
		expect(bySuffix("/snapshot")).toMatchObject({ pid: 7777, pendingPlanReviewId: "live-review-uuid" });
		expect(reloadFromDisk).toHaveBeenCalledOnce();
		expect(bySuffix("/reload-settings/r1")).toEqual({ ok: true });
		expect(setModel).toHaveBeenCalledExactlyOnceWith(models[0]);
		expect(bySuffix("/control/c-model-ok")).toEqual({ ok: true });
		expect(bySuffix("/control/c-model-missing")).toMatchObject({ ok: false, reason: "not_found" });
		expect(bySuffix("/control/c-model-over")).toMatchObject({ ok: false, reason: "over_context" });
		expect(setThinkingLevel).toHaveBeenCalledExactlyOnceWith("auto");
		expect(bySuffix("/control/c-think")).toEqual({ ok: true });
		expect(setServiceTierTwoArg).toHaveBeenCalledExactlyOnceWith("openai", "priority");
		expect(bySuffix("/control/c-tier")).toEqual({ ok: true });
		expect(setSessionName).toHaveBeenCalledExactlyOnceWith("Bridge Title");
		expect(bySuffix("/control/c-name")).toEqual({ ok: true });
		expect(compact).toHaveBeenCalledExactlyOnceWith("Keep tests");
		expect(bySuffix("/control/c-compact")).toEqual({ ok: true });
		expect(bySuffix("/control/c-usage")).toEqual({ ok: true, usage: { tokens: 24_000, contextWindow: 200_000, percent: 12 } });
		expect(bySuffix("/control/c-breakdown")).toEqual({ ok: true, breakdown: { system: 6000, total: 24000 } });
		expect(resolvePlanReview).toHaveBeenCalledExactlyOnceWith("live-review-uuid", "execute");
		expect(bySuffix("/control/c-plan")).toEqual({ ok: true });
	});

	it("does not fall back across providers when resolving models in setModel", async () => {
		const sent: Array<{ url: string; body: unknown }> = [];
		const setModel = vi.fn(async () => true);
		const models = [{ provider: "openrouter", id: "shared-id", contextWindow: 128_000 }];
		let queued: unknown[] = [{ id: "c-wrong-provider", kind: "setModel", model: { provider: "anthropic", id: "shared-id" } }];
		const fetch = vi.fn(async (url: string, request?: { body?: string }) => {
			if (request?.body) sent.push({ url, body: JSON.parse(request.body) });
			if (new URL(url).pathname.endsWith("/requests")) {
				const out = queued;
				queued = [];
				return { ok: true, headers: { get: () => "epoch-1" }, json: async () => out };
			}
			return { ok: true, headers: { get: () => "epoch-1" }, json: async () => [] };
		});
		const handlers = new Map<string, (event: unknown, ctx?: unknown) => Promise<void>>();
		const body = NATIVE_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace("export default function", "return function");
		const factory = new Function("process", "fetch", "setTimeout", "clearTimeout", "loadThemeJson", "themeColor", "existsSync", "homedir", "join", "discoverSlashCommands", "ompSdk", body)(
			{ env: { VOMP_NATIVE_BRIDGE: "http://127.0.0.1:9999/tok" }, platform: "darwin", pid: 7777 },
			fetch, () => 1, () => {},
			async () => ({}), { resolveVarRefs: (v: unknown) => v, ansi256ToHex: () => "#ffffff" },
			() => false, () => "/home", posix.join, async () => [],
			{ VERSION: "19.4.11" },
		);
		factory({
			pi: { getAgentDir: () => "/agent" },
			on: (name: string, fn: (event: unknown, ctx?: unknown) => Promise<void>) => handlers.set(name, fn),
			getCommands: () => [],
			setModel,
		});
		const theme = { getAllThemeColorHexes: () => ["#ffffff"], getBgHex: () => "#000000", getColorHex: () => "#ffffff" };
		await handlers.get("session_start")!({}, {
			agent: { kind: "main" },
			modelRegistry: { find: () => null, getAll: () => models, getAvailable: () => models },
			ui: { theme, getTheme: async () => theme },
			sessionModes: { getState: () => ({ plan: { status: "inactive" }, vibe: { status: "inactive" }, goal: { status: "inactive" }, loop: { status: "inactive" } }) },
			sessionManager: { getCwd: () => "/project", getSessionFile: () => "/session.jsonl", getSessionId: () => "sess" },
			getAsyncJobSnapshot: () => ({ running: [], recent: [], delivery: { queued: 0, delivering: false } }),
			isIdle: () => true,
			hasPendingMessages: () => false,
		});
		expect(setModel).not.toHaveBeenCalled();
		expect(sent.find(item => item.url.endsWith("/control/c-wrong-provider"))?.body).toMatchObject({ ok: false, reason: "not_found" });
	});

	it("keeps polling and answering concurrent requests while compact is pending", async () => {
		const sent: Array<{ url: string; body: unknown }> = [];
		const compactDeferred = Promise.withResolvers<void>();
		const reloadFromDisk = vi.fn(async () => {});
		const setModel = vi.fn(async () => true);
		const model = { provider: "openai", id: "gpt-5.4", contextWindow: 128_000 };
		let initialDelivered = false;
		let parkedResolve: ((res: { ok: boolean; headers: { get(name: string): string | null }; json(): Promise<unknown[]> }) => void) | null = null;
		const makeHeaderGetter = (epoch: string, seq: string) => ({
			get: (name: string) => name.toLowerCase() === "x-vomp-jobs-epoch" ? epoch : name.toLowerCase() === "x-vomp-jobs-epoch-seq" ? seq : null,
		});
		const fetch = vi.fn(async (url: string, request?: { body?: string; signal?: AbortSignal }) => {
			if (request?.body) sent.push({ url, body: JSON.parse(request.body) });
			const parsed = new URL(url);
			if (parsed.pathname.endsWith("/requests")) {
				if (!initialDelivered) {
					initialDelivered = true;
					return { ok: true, headers: makeHeaderGetter("epoch-1", "seq:1"), json: async () => [{ id: "c-compact", kind: "compact", options: {} }] };
				}
				return new Promise<{ ok: boolean; headers: { get(name: string): string | null }; json(): Promise<unknown[]> }>((resolve, reject) => {
					const onAbort = () => reject(new Error("aborted"));
					if (request?.signal?.aborted) { onAbort(); return; }
					request?.signal?.addEventListener("abort", onAbort, { once: true });
					parkedResolve = res => {
						request?.signal?.removeEventListener("abort", onAbort);
						resolve(res);
					};
				});
			}
			return { ok: true, headers: makeHeaderGetter("epoch-1", "seq:1"), json: async () => [] };
		});
		const handlers = new Map<string, (event: unknown, ctx?: unknown) => Promise<void>>();
		const body = NATIVE_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace("export default function", "return function");
		const factory = new Function("process", "fetch", "setTimeout", "clearTimeout", "loadThemeJson", "themeColor", "existsSync", "homedir", "join", "discoverSlashCommands", "ompSdk", body)(
			{ env: { VOMP_NATIVE_BRIDGE: "http://127.0.0.1:9999/tok" }, platform: "darwin", pid: 7777 },
			fetch, () => 1, () => {},
			async () => ({}), { resolveVarRefs: (v: unknown) => v, ansi256ToHex: () => "#ffffff" },
			() => false, () => "/home", posix.join, async () => [],
			{ VERSION: "19.4.11", settings: { reloadFromDisk } },
		);
		factory({
			pi: { getAgentDir: () => "/agent" },
			on: (name: string, fn: (event: unknown, ctx?: unknown) => Promise<void>) => handlers.set(name, fn),
			getCommands: () => [],
			setModel,
		});
		const theme = { getAllThemeColorHexes: () => ["#ffffff"], getBgHex: () => "#000000", getColorHex: () => "#ffffff" };
		const ctx = {
			agent: { kind: "main" },
			model,
			modelRegistry: { find: () => model, getAll: () => [model], getAvailable: () => [model] },
			ui: { theme, getTheme: async () => theme },
			sessionModes: { getState: () => ({ plan: { status: "inactive" }, vibe: { status: "inactive" }, goal: { status: "inactive" }, loop: { status: "inactive" } }) },
			sessionManager: { getCwd: () => "/project", getSessionFile: () => "/session.jsonl", getSessionId: () => "sess" },
			getAsyncJobSnapshot: () => ({ running: [], recent: [], delivery: { queued: 0, delivering: false } }),
			isIdle: () => true,
			hasPendingMessages: () => false,
			compact: vi.fn(() => compactDeferred.promise),
		};

		await handlers.get("session_start")!({}, ctx);
		for (let i = 0; i < 8; i++) await Promise.resolve();
		expect(parkedResolve).not.toBeNull();
		expect(sent.some(item => item.url.endsWith("/control/c-compact"))).toBe(false);

		parkedResolve!({
			ok: true,
			headers: makeHeaderGetter("epoch-1", "seq:1"),
			json: async () => [
				{ id: "r-concurrent", kind: "reloadSettings" },
				{ id: "w-concurrent", kind: "watchPrompt", epoch: "epoch-1", prompt: { id: "w-concurrent", sessionId: "sess", text: "still fast" } },
				{ id: "m-concurrent", kind: "setModel", model: { provider: "openai", id: "gpt-5.4" } },
			],
		});
		await vi.waitFor(() => {
			expect(sent.find(item => item.url.endsWith("/reload-settings/r-concurrent"))?.body).toEqual({ ok: true });
			expect(sent.find(item => item.url.endsWith("/prompt/w-concurrent"))?.body).toMatchObject({ state: "armed", epoch: "epoch-1" });
			expect(sent.find(item => item.url.endsWith("/control/m-concurrent"))?.body).toEqual({ ok: true });
		});
		expect(sent.some(item => item.url.endsWith("/control/c-compact"))).toBe(false);

		compactDeferred.resolve();
		await vi.waitFor(() => {
			expect(sent.find(item => item.url.endsWith("/control/c-compact"))?.body).toEqual({ ok: true });
		});
		await handlers.get("session_shutdown")!({}, ctx);
	});

	it("ignores out-of-order snapshot responses carrying an older epoch sequence without clearing current watches", async () => {
		const sent: Array<{ url: string; body: unknown }> = [];
		const delayedSnapStarted = Promise.withResolvers<void>();
		const delayedSnap = Promise.withResolvers<{ ok: boolean; headers: { get(name: string): string | null }; json(): Promise<unknown[]> }>();
		let snapshotCall = 0;
		let reqCall = 0;
		let modeState = "inactive";
		const makeHeaderGetter = (epoch: string, seq: string) => ({
			get: (name: string) => name.toLowerCase() === "x-vomp-jobs-epoch" ? epoch : name.toLowerCase() === "x-vomp-jobs-epoch-seq" ? seq : null,
		});
		let parkedResolve: ((res: { ok: boolean; headers: { get(name: string): string | null }; json(): Promise<unknown[]> }) => void) | null = null;
		const fetch = vi.fn(async (url: string, request?: { body?: string; signal?: AbortSignal }) => {
			if (request?.body) sent.push({ url, body: JSON.parse(request.body) });
			const parsed = new URL(url);
			if (parsed.pathname.endsWith("/snapshot")) {
				snapshotCall++;
				if (snapshotCall <= 2) return { ok: true, headers: makeHeaderGetter("epoch-1", "seq:1"), json: async () => [] };
				if (snapshotCall === 3) {
					delayedSnapStarted.resolve();
					return delayedSnap.promise;
				}
				return { ok: true, headers: makeHeaderGetter("epoch-2", "seq:2"), json: async () => [] };
			}
			if (parsed.pathname.endsWith("/requests")) {
				reqCall++;
				if (reqCall === 1) return { ok: true, headers: makeHeaderGetter("epoch-1", "seq:1"), json: async () => [] };
				return new Promise<{ ok: boolean; headers: { get(name: string): string | null }; json(): Promise<unknown[]> }>((resolve, reject) => {
					const onAbort = () => reject(new Error("aborted"));
					if (request?.signal?.aborted) { onAbort(); return; }
					request?.signal?.addEventListener("abort", onAbort, { once: true });
					parkedResolve = res => {
						request?.signal?.removeEventListener("abort", onAbort);
						resolve(res);
					};
				});
			}
			return { ok: true, headers: makeHeaderGetter("epoch-2", "seq:2"), json: async () => [] };
		});
		const handlers = new Map<string, (event: unknown, ctx?: unknown) => Promise<void>>();
		const body = NATIVE_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace("export default function", "return function");
		const factory = new Function("process", "fetch", "setTimeout", "clearTimeout", "loadThemeJson", "themeColor", "existsSync", "homedir", "join", "discoverSlashCommands", "ompSdk", body)(
			{ env: { VOMP_NATIVE_BRIDGE: "http://127.0.0.1:9999/tok" }, platform: "darwin", pid: 7777 },
			fetch, () => 1, () => {},
			async () => ({}), { resolveVarRefs: (v: unknown) => v, ansi256ToHex: () => "#ffffff" },
			() => false, () => "/home", posix.join, async () => [],
			{ VERSION: "19.4.11" },
		);
		factory({
			pi: { getAgentDir: () => "/agent" },
			on: (name: string, fn: (event: unknown, ctx?: unknown) => Promise<void>) => handlers.set(name, fn),
			getCommands: () => [],
		});
		const theme = { getAllThemeColorHexes: () => ["#ffffff"], getBgHex: () => "#000000", getColorHex: () => "#ffffff" };
		const ctx = {
			agent: { kind: "main" },
			ui: { theme, getTheme: async () => theme },
			sessionModes: { getState: () => ({ plan: { status: modeState }, vibe: { status: "inactive" }, goal: { status: "inactive" }, loop: { status: "inactive" } }) },
			sessionManager: { getCwd: () => "/project", getSessionFile: () => "/session.jsonl", getSessionId: () => "sess" },
			getAsyncJobSnapshot: () => ({ running: [], recent: [], delivery: { queued: 0, delivering: false } }),
			isIdle: () => true,
			hasPendingMessages: () => false,
		};

		await handlers.get("session_start")!({}, ctx);
		await vi.waitFor(() => expect(parkedResolve).not.toBeNull());

		modeState = "active";
		const pendingPublish = handlers.get("mode_changed")!({}, ctx);
		await delayedSnapStarted.promise;

		const pollWaiter = parkedResolve!;
		parkedResolve = null;
		pollWaiter({
			ok: true,
			headers: makeHeaderGetter("epoch-2", "seq:2"),
			json: async () => [{ id: "w-new", kind: "watchPrompt", epoch: "epoch-2", prompt: { id: "w-new", sessionId: "sess", text: "watch on epoch 2" } }],
		});
		await vi.waitFor(() => {
			expect(sent.some(item => item.url.endsWith("/prompt/w-new") && (item.body as { state?: string }).state === "armed")).toBe(true);
		});

		// Resolve the older epoch-1 snapshot POST out of order AFTER pollOnce already moved to epoch-2.
		delayedSnap.resolve({ ok: true, headers: makeHeaderGetter("epoch-1", "seq:1"), json: async () => [] });
		await pendingPublish;

		handlers.get("input")!({ source: "interactive", text: "watch on epoch 2" }, ctx);
		expect(sent.find(item => item.url.endsWith("/prompt/w-new") && (item.body as { state?: string }).state === "input")).toBeTruthy();
		if (parkedResolve) (parkedResolve as (res: { ok: boolean; headers: { get(name: string): string | null }; json(): Promise<unknown[]> }) => void)({ ok: true, headers: makeHeaderGetter("epoch-2", "seq:2"), json: async () => [] });
		await handlers.get("session_shutdown")!({}, ctx);
	});

	it("evaluates NATIVE_EXTENSION_SOURCE extracted from a minified esbuild bundle without missing symbols (A-19)", async () => {
		const result = await build({
			entryPoints: [resolve(process.cwd(), "src/main/omp/native-extension.ts")],
			bundle: true,
			minify: true,
			write: false,
			format: "cjs",
			platform: "node",
			alias: { "@shared": resolve(process.cwd(), "src/shared") },
		});
		const compiled = result.outputFiles[0]?.text ?? "";
		const module = { exports: {} as { NATIVE_EXTENSION_SOURCE?: string } };
		new Function("exports", "require", "module", compiled)(module.exports, () => ({}), module);
		const source = module.exports.NATIVE_EXTENSION_SOURCE;
		expect(typeof source).toBe("string");
		const body = source!.replace(/^import .*;$/gm, "").replace("export default function", "return function");
		const handlers = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
		const factory = new Function(
			"process", "existsSync", "homedir", "join", "ompSdk",
			body,
		)(
			{ env: { VOMP_NATIVE_BRIDGE: "http://127.0.0.1:9999/tok" }, platform: "linux", pid: 1001 },
			() => false,
			() => resolve("/home"),
			posix.join,
			{ VERSION: "19.4.11" },
		);
		expect(() => factory({
			pi: { getAgentDir: () => "/agent" },
			on: (name: string, fn: (event: unknown, ctx?: unknown) => unknown) => handlers.set(name, fn),
			getCommands: () => [],
		})).not.toThrow();
		expect(handlers.has("session_start")).toBe(true);
	});

	it("returns unavailable for unsupported service-tier families or tiers and maps google providers", async () => {
		const runTier = async (provider: string, tier: string | null) => {
			const sent: Array<{ url: string; body: unknown }> = [];
			const setServiceTier = vi.fn(async (_family: string, _tier: string | undefined) => {});
			let queued: unknown[] = [{ id: "c-tier", kind: "setServiceTier", tier }];
			const fetch = vi.fn(async (url: string, request?: { body?: string }) => {
				if (request?.body) sent.push({ url, body: JSON.parse(request.body) });
				if (new URL(url).pathname.endsWith("/requests")) {
					const out = queued;
					queued = [];
					return { ok: true, headers: { get: () => "epoch-1" }, json: async () => out };
				}
				return { ok: true, headers: { get: () => "epoch-1" }, json: async () => [] };
			});
			const handlers = new Map<string, (event: unknown, ctx?: unknown) => Promise<void>>();
			const body = NATIVE_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace("export default function", "return function");
			const factory = new Function("process", "fetch", "setTimeout", "clearTimeout", "loadThemeJson", "themeColor", "existsSync", "homedir", "join", "discoverSlashCommands", "ompSdk", body)(
				{ env: { VOMP_NATIVE_BRIDGE: "http://127.0.0.1:9999/tok" }, platform: "darwin", pid: 7778 },
				fetch, () => 1, () => {},
				async () => ({}), { resolveVarRefs: (v: unknown) => v, ansi256ToHex: () => "#ffffff" },
				() => false, () => "/home", posix.join, async () => [],
				{ VERSION: "19.6.1" },
			);
			factory({
				pi: { getAgentDir: () => "/agent" },
				on: (name: string, fn: (event: unknown, ctx?: unknown) => Promise<void>) => handlers.set(name, fn),
				getCommands: () => [],
				setServiceTier,
			});
			const theme = { getAllThemeColorHexes: () => ["#ffffff"], getBgHex: () => "#000000", getColorHex: () => "#ffffff" };
			await handlers.get("session_start")!({}, {
				agent: { kind: "main" },
				model: { provider, id: "test-model" },
				ui: { theme, getTheme: async () => theme },
				sessionModes: { getState: () => ({}) },
				sessionManager: { getCwd: () => "/project", getSessionFile: () => "/session.jsonl", getSessionId: () => "sess" },
				getAsyncJobSnapshot: () => ({ running: [], recent: [], delivery: { queued: 0, delivering: false } }),
				isIdle: () => true,
				hasPendingMessages: () => false,
			});
			for (let i = 0; i < 8; i++) await Promise.resolve();
			return {
				result: sent.find(item => item.url.endsWith("/control/c-tier"))?.body,
				setServiceTier,
			};
		};

		const fixtureRun = await runTier("fixture", "priority");
		expect(fixtureRun.result).toEqual({ ok: false, reason: "unavailable" });
		expect(fixtureRun.setServiceTier).not.toHaveBeenCalled();

		const anthropicFlex = await runTier("anthropic", "flex");
		expect(anthropicFlex.result).toEqual({ ok: false, reason: "unavailable" });
		expect(anthropicFlex.setServiceTier).not.toHaveBeenCalled();

		const googleFlex = await runTier("google-gemini-cli", "flex");
		expect(googleFlex.result).toEqual({ ok: true });
		expect(googleFlex.setServiceTier).toHaveBeenCalledExactlyOnceWith("google", "flex");
	});
});
