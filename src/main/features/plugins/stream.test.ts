import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
	spawn: vi.fn(),
}));

vi.mock("node:child_process", () => ({
	spawn: (...args: unknown[]) => fake.spawn(...args),
}));
vi.mock("../../omp/refused", () => ({
	ompStartError: async (error: unknown) => error,
}));

import { spawnStreaming } from "./stream";

class FakeStreamChild extends EventEmitter {
	stdout = new PassThrough();
	stderr = new PassThrough();
	kill = vi.fn();
}

beforeEach(() => {
	fake.spawn.mockReset();
});

describe("spawnStreaming", () => {
	it("passes windowsHide: true, streams ANSI-stripped lines, and buffers stdout/stderr", async () => {
		const child = new FakeStreamChild();
		fake.spawn.mockReturnValueOnce(child);

		const bin = resolve("fixture", "bin", "omp");
		const cwd = resolve("fixture", "project");
		const lines: Array<{ line: string; stream: "stdout" | "stderr" }> = [];

		const running = spawnStreaming(bin, ["plugin", "install", "demo"], { PATH: "user-path" }, {
			cwd,
			env: { EXTRA: "1" },
			opId: "op-1",
			onLine: (line, stream) => lines.push({ line, stream }),
		});

		expect(fake.spawn).toHaveBeenCalledWith(bin, ["plugin", "install", "demo"], {
			cwd,
			env: { PATH: "user-path", EXTRA: "1", NO_COLOR: "1" },
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});

		child.stdout.write("\u001b[32mInstalling\u001b[0m demo...\nDone\n");
		child.stderr.write("\u001b[33mWarning:\u001b[0m minor note\n");
		child.stdout.end();
		child.stderr.end();
		child.emit("close", 0, null);

		const result = await running;
		expect(result).toEqual({
			code: 0,
			stdout: "\u001b[32mInstalling\u001b[0m demo...\nDone\n",
			stderr: "\u001b[33mWarning:\u001b[0m minor note\n",
		});
		expect(lines).toEqual([
			{ line: "Installing demo...", stream: "stdout" },
			{ line: "Done", stream: "stdout" },
			{ line: "Warning: minor note", stream: "stderr" },
		]);
	});
});
