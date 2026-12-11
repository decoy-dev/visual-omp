import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
	spawn: vi.fn(),
	execFile: vi.fn(),
	stat: vi.fn(),
	resolveExecutable: vi.fn(),
	requireExecutable: vi.fn(),
}));

vi.mock("node:child_process", () => ({
	spawn: (...args: unknown[]) => fake.spawn(...args),
	execFile: (...args: unknown[]) => fake.execFile(...args),
}));
vi.mock("node:fs/promises", () => ({
	stat: (...args: unknown[]) => fake.stat(...args),
}));
vi.mock("../../services/executable", () => ({
	resolveExecutable: (...args: unknown[]) => fake.resolveExecutable(...args),
	requireExecutable: (...args: unknown[]) => fake.requireExecutable(...args),
}));

import { MCP_PROTOCOL_VERSION, testServer } from "./client";

class FakeMcpChild extends EventEmitter {
	pid = 4242;
	stdin = new PassThrough();
	stdout = new PassThrough();
	stderr = new PassThrough();
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;
	kill = vi.fn(() => {
		this.exitCode = 0;
		this.emit("exit", 0, null);
		return true;
	});

	constructor() {
		super();
		let buffer = "";
		this.stdin.on("data", chunk => {
			buffer += String(chunk);
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				if (!line.trim()) continue;
				const msg = JSON.parse(line) as { id?: number; method?: string };
				if (msg.method === "initialize" && msg.id !== undefined) {
					const reply = {
						jsonrpc: "2.0",
						id: msg.id,
						result: {
							protocolVersion: MCP_PROTOCOL_VERSION,
							capabilities: {},
							serverInfo: { name: "fixture-mcp", version: "1.0.0" },
						},
					};
					this.stdout.write(`${JSON.stringify(reply)}\n`);
				}
			}
		});
	}
}

const originalPlatform = process.platform;

beforeEach(() => {
	fake.spawn.mockReset();
	fake.execFile.mockReset();
	fake.stat.mockReset().mockResolvedValue({ isDirectory: () => true, isFile: () => true });
	fake.resolveExecutable.mockReset().mockImplementation(async (name: string) => {
		const lower = name.toLowerCase();
		if (lower === "taskkill.exe") return "C:\\Windows\\System32\\taskkill.exe";
		if (lower === "cmd.exe" || lower.endsWith("\\cmd.exe")) return "C:\\Windows\\System32\\cmd.exe";
		return null;
	});
	fake.requireExecutable.mockReset().mockResolvedValue("C:\\Windows\\System32\\cmd.exe");
	Object.defineProperty(process, "platform", { value: "win32", configurable: true });
});

afterEach(() => {
	Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
});

describe("MCP client Windows spawn options", () => {
	it("passes windowsHide: true when spawning direct stdio servers and tearing down with taskkill.exe", async () => {
		const child = new FakeMcpChild();
		fake.spawn.mockImplementationOnce(() => {
			queueMicrotask(() => child.emit("spawn"));
			return child;
		});
		fake.execFile.mockImplementation((executable: string, _args: string[], optionsOrCb: unknown, maybeCb?: unknown) => {
			const cb = typeof optionsOrCb === "function" ? optionsOrCb : maybeCb;
			if (executable.toLowerCase().endsWith("taskkill.exe")) {
				child.exitCode = 0;
				child.emit("exit", 0, null);
			}
			if (typeof cb === "function") cb(null, "secret-token\r\n", "");
		});

		const result = await testServer({
			config: {
				command: "C:\\Tools\\mcp-server.exe",
				args: ["--stdio"],
				cwd: "C:\\Work",
				env: { API_TOKEN: "!echo secret-token" },
			},
			cwd: "C:\\Work",
			timeoutMs: 5000,
			env: { PATH: "C:\\Windows\\System32", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
			clientInfo: { name: "visual-omp-test", version: "0.0.0" },
		});

		expect(result.ok).toBe(true);
		expect(fake.spawn).toHaveBeenCalledWith(
			"C:\\Tools\\mcp-server.exe",
			["--stdio"],
			expect.objectContaining({ cwd: "C:\\Work", windowsHide: true }),
		);
		expect(fake.execFile).toHaveBeenCalledWith(
			"C:\\Windows\\System32\\cmd.exe",
			["/d", "/s", "/c", "echo secret-token"],
			expect.objectContaining({ cwd: "C:\\Work", windowsHide: true }),
			expect.any(Function),
		);
		expect(fake.execFile).toHaveBeenCalledWith(
			"C:\\Windows\\System32\\taskkill.exe",
			["/pid", "4242", "/T", "/F"],
			{ windowsHide: true },
			expect.any(Function),
		);
	});

	it("passes windowsHide: true when spawning Windows batch (.cmd) stdio servers", async () => {
		const child = new FakeMcpChild();
		fake.spawn.mockImplementationOnce(() => {
			queueMicrotask(() => child.emit("spawn"));
			return child;
		});
		fake.execFile.mockImplementation((executable: string, _args: string[], optionsOrCb: unknown, maybeCb?: unknown) => {
			const cb = typeof optionsOrCb === "function" ? optionsOrCb : maybeCb;
			if (executable.toLowerCase().endsWith("taskkill.exe")) {
				child.exitCode = 0;
				child.emit("exit", 0, null);
			}
			if (typeof cb === "function") cb(null, "", "");
		});

		const result = await testServer({
			config: {
				command: "C:\\Tools\\mcp-server.cmd",
				args: ["--port", "3000"],
				cwd: "C:\\Work",
			},
			cwd: "C:\\Work",
			timeoutMs: 5000,
			env: { PATH: "C:\\Windows\\System32", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
			clientInfo: { name: "visual-omp-test", version: "0.0.0" },
		});

		expect(result.ok).toBe(true);
		expect(fake.spawn).toHaveBeenCalledWith(
			"C:\\Windows\\System32\\cmd.exe",
			expect.arrayContaining(["/d", "/v:off", "/s", "/c"]),
			expect.objectContaining({ cwd: "C:\\Work", windowsHide: true, windowsVerbatimArguments: true }),
		);
		expect(fake.execFile).toHaveBeenCalledWith(
			"C:\\Windows\\System32\\taskkill.exe",
			["/pid", "4242", "/T", "/F"],
			{ windowsHide: true },
			expect.any(Function),
		);
	});
});
