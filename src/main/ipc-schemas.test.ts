import { describe, expect, it } from "vitest";
import {
	ALLOWED_EVENT_CHANNELS,
	ALLOWED_INVOKE_CHANNELS,
	EVENT_CHANNEL_MAP,
	INVOKE_CHANNEL_MAP,
} from "@shared/ipc-channels";
import { IPC_INVOKE_SCHEMAS, validateInvokeArgs } from "./ipc-schemas";

describe("IPC channel allowlist and Zod schemas", () => {
	it("covers every declared invoke and event channel explicitly", () => {
		const invokeKeys = Object.keys(INVOKE_CHANNEL_MAP).sort();
		const schemaKeys = Object.keys(IPC_INVOKE_SCHEMAS).sort();
		const eventKeys = Object.keys(EVENT_CHANNEL_MAP).sort();

		expect(invokeKeys.length).toBe(318);
		expect(schemaKeys).toEqual(invokeKeys);
		expect([...ALLOWED_INVOKE_CHANNELS].sort()).toEqual(invokeKeys);
		expect(eventKeys.length).toBe(42);
		expect([...ALLOWED_EVENT_CHANNELS].sort()).toEqual(eventKeys);
	});

	it("omits all retired classic-terminal and removed A-12 channels", () => {
		const blockedInvoke = [
			"omp:cli",
			"fs:write",
			"fs:read",
			"host:screen",
			"host:tui-focus",
			"host:statusUnreadable",
			"host:buffer",
			"host:write",
			"host:paste",
			"host:resize",
			"composer:tuiPrediction",
			"composer:paste",
			"composer:isSideCommand",
			"native:terminalTheme",
		];
		for (const channel of blockedInvoke) {
			expect(ALLOWED_INVOKE_CHANNELS.has(channel)).toBe(false);
		}
		expect(ALLOWED_EVENT_CHANNELS.has("host:data")).toBe(false);
	});

	it("rejects malformed fuzz payloads across privileged IPC domains", () => {
		const fuzzMatrix: Array<[keyof typeof IPC_INVOKE_SCHEMAS, readonly unknown[]]> = [
			["host:start", [{ cwd: 12345, extraArgs: "bad" }]],
			["host:start", [{ cwd: "" }]],
			["host:tsp-event", ["h1", "bad-gen", null, 1.5]],
			["term:start", [{ cwd: null, cols: "wide" }]],
			["term:start", [{ cwd: "" }]],
			["term:resize", ["t1", -5, Number.NaN]],
			["updates:omp:check", ["not-a-boolean"]],
			["fs:list", [12345]],
			["fs:exists", [{ bad: true }]],
			["plan:read", [null]],
			["git:status", [42]],
			["mcp:list", [999]],
			["plugins:list", [999]],
			["skills:list", [999]],
			["skills:forget", [123]],
			["memory:mentalModels", [123]],
			["secrets:list", [123]],
			["agents:list", [999]],
			["gh:prStatus", [12345]],
			["sessions:recent", [-10]],
			["sessions:read", [null]],
			["app:openExternal", [12345]],
			["app:notify", [123, null]],
			["config:get", [null]],
			["btw:ask", ["h1", 999, { generation: 1.5, epoch: "bad" }]],
			["preview:grant", [{ path: 123, root: 456, related: "nope" }]],
			["native:setMode", ["h1", { mode: "invalid", action: 42 }]],
			// T3-02 TSP probes
			["host:tsp-event", ["h-none", 1, { ev: "click" }, 1.5]],
			["host:tsp-event", [12345, "bad-gen", null, 1]],
			["host:tsp-answer", ["h-none", 1, { id: "q1" }, "2"]],
			["host:tsp-answer", [null, 1.5, "bad-answer", 1]],
		];

		for (const [channel, args] of fuzzMatrix) {
			expect(() => validateInvokeArgs(channel, args)).toThrow(/Invalid IPC arguments/);
		}
	});

	it("accepts representative valid payloads without stripping fields or cloning buffers", () => {
		expect(validateInvokeArgs("app:info", [])).toEqual([]);
		expect(validateInvokeArgs("host:start", [{ cwd: "/repo", extraArgs: ["--plan-yolo"] }])).toEqual([
			{ cwd: "/repo", extraArgs: ["--plan-yolo"] },
		]);
		expect(validateInvokeArgs("host:tsp-event", ["h1", 1, { type: "click" }, 2])).toEqual(["h1", 1, { type: "click" }, 2]);
		expect(validateInvokeArgs("host:tsp-answer", ["h1", 1, { answer: "yes" }, 2])).toEqual(["h1", 1, { answer: "yes" }, 2]);
		expect(validateInvokeArgs("config:approval", [undefined])).toEqual([undefined]);
		expect(validateInvokeArgs("sessions:recent", [36])).toEqual([36]);
		expect(validateInvokeArgs("memory:mentalModels", [])).toEqual([]);
		expect(validateInvokeArgs("secrets:list", [])).toEqual([]);
		expect(validateInvokeArgs("skills:forget", ["auto-deploy-checks"])).toEqual(["auto-deploy-checks"]);
		const bytes = new Uint8Array([1, 2, 3]);
		const saved = validateInvokeArgs("composer:saveTemp", [bytes, "png"]);
		expect(saved[0]).toBe(bytes);
		expect(validateInvokeArgs("app:rendererError", [{ kind: "boundary", errorType: "TypeError", message: "boom", scope: "pane" }])).toHaveLength(1);
		expect(() => validateInvokeArgs("app:metrics", ["false"])).toThrow(/Invalid app metrics request/);
		expect(validateInvokeArgs("app:completionDiagnostic", [null])).toEqual([null]);
		expect(() => validateInvokeArgs("app:completionDiagnostic", [])).toThrow(/Invalid IPC arguments/);
		expect(() => validateInvokeArgs("app:completionDiagnostic", [null, "extra"])).toThrow(/Invalid IPC arguments/);
	});
});
