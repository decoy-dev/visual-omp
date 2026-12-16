import { EventEmitter } from "node:events";
import type * as Fs from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

const execFileAsync = promisify(execFile);

const watchState = vi.hoisted(() => ({
	calls: [] as Array<{ path: string; recursive: boolean }>,
	hostPlatform: process.platform,
}));

vi.mock("node:fs", async importOriginal => {
	const actual = await importOriginal<typeof Fs>();
	return {
		...actual,
		watch: (path: string, options: { recursive?: boolean; persistent?: boolean }, listener: (event: string, filename: string | Buffer | null) => void) => {
			watchState.calls.push({ path: String(path), recursive: options?.recursive === true });
			return actual.watch(path, options, listener);
		},
	};
});
vi.mock("electron", () => ({ app: { getPath: () => tmpdir() } }));
vi.mock("../env", () => ({ userEnv: async () => process.env }));
vi.mock("../services/executable", async importOriginal => {
	const actual = await importOriginal<typeof import("../services/executable")>();
	return {
		...actual,
		resolveExecutable: (command: string, env?: NodeJS.ProcessEnv) => actual.resolveExecutable(command, env, watchState.hostPlatform),
	};
});

import { unwatchRepo, watchRepo } from "./watch";

const scratch: string[] = [];
const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");

afterEach(async () => {
	if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
	watchState.calls.length = 0;
	for (const dir of scratch.splice(0)) {
		await unwatchRepo(dir).catch(() => {});
		await rm(dir, { recursive: true, force: true });
	}
});

describe("git:watch Linux bounds (A-26)", () => {
	it("uses bounded non-recursive watchers on Linux excluding node_modules and .git/objects", async () => {
		Object.defineProperty(process, "platform", { value: "linux", configurable: true });
		const repo = await realpath(await mkdtemp(join(tmpdir(), "vomp-git-watch-linux-")));
		scratch.push(repo);
		await mkdir(join(repo, "src"), { recursive: true });
		await mkdir(join(repo, "node_modules", "pkg"), { recursive: true });
		await mkdir(join(repo, "ignored-dir"), { recursive: true });
		await writeFile(join(repo, ".gitignore"), "ignored-dir/\nnode_modules/\n");
		await writeFile(join(repo, "src", "app.ts"), "export const x = 1;\n");
		await writeFile(join(repo, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
		await execFileAsync("git", ["init", "-q"], { cwd: repo });
		await execFileAsync("git", ["config", "user.email", "t@example.com"], { cwd: repo });
		await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repo });
		await execFileAsync("git", ["add", "src/app.ts", ".gitignore"], { cwd: repo });
		await execFileAsync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

		watchState.calls.length = 0;
		const changes = new EventEmitter();
		await watchRepo(repo, cwd => changes.emit("change", cwd));

		expect(watchState.calls.some(call => call.recursive)).toBe(false);
		expect(watchState.calls.some(call => call.path.split(sep).includes("node_modules"))).toBe(false);
		expect(watchState.calls.some(call => call.path.endsWith(`${sep}objects`) || call.path.includes(`${sep}.git${sep}objects`))).toBe(false);
		expect(watchState.calls.some(call => call.path === join(repo, "src"))).toBe(true);

		const fired = new Promise<void>(resolve => changes.once("change", () => resolve()));
		await writeFile(join(repo, "src", "app.ts"), "export const x = 2;\n");
		await fired;

		let noisy = false;
		changes.on("change", () => { noisy = true; });
		await writeFile(join(repo, "node_modules", "pkg", "index.js"), "module.exports = 2;\n");
		await new Promise(resolve => setTimeout(resolve, 450));
		expect(noisy).toBe(false);
	});
});
