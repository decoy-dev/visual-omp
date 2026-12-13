import type * as FsPromises from "node:fs/promises";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

const execFileAsync = promisify(execFile);

const state = vi.hoisted(() => ({
	wholeReads: [] as string[],
	gitCalls: [] as string[][],
}));

vi.mock("node:fs/promises", async importOriginal => {
	const actual = await importOriginal<typeof FsPromises>();
	return {
		...actual,
		readFile: async (path: Parameters<typeof actual.readFile>[0], options?: Parameters<typeof actual.readFile>[1]) => {
			state.wholeReads.push(String(path));
			return actual.readFile(path, options as never);
		},
	};
});

vi.mock("./run", async importOriginal => {
	const actual = await importOriginal<typeof import("./run")>();
	return {
		...actual,
		runGit: async (args: string[], options: Parameters<typeof actual.runGit>[1]) => {
			state.gitCalls.push(args);
			return actual.runGit(args, options);
		},
	};
});

vi.mock("electron", () => ({ app: { getPath: () => tmpdir() } }));
vi.mock("../env", () => ({ userEnv: async () => process.env }));

import { clearRepoPathsCache, init, repoPaths, status } from "./repo";

const scratch: string[] = [];

afterEach(async () => {
	clearRepoPathsCache();
	state.wholeReads.length = 0;
	state.gitCalls.length = 0;
	for (const dir of scratch.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

describe("git repoPaths cache and 64 KiB untracked status streaming (A-27)", () => {
	it("caches repoPaths for 10s, never caches null, and invalidates on init", async () => {
		const plainDir = await mkdtemp(join(tmpdir(), "vomp-repo-plain-"));
		scratch.push(plainDir);

		expect(await repoPaths(plainDir)).toBeNull();
		await init(plainDir);
		const afterInit = await repoPaths(plainDir);
		expect(afterInit).not.toBeNull();

		state.gitCalls.length = 0;
		const cachedAgain = await repoPaths(plainDir);
		expect(cachedAgain).toEqual(afterInit);
		expect(state.gitCalls).toEqual([]);
	});

	it("counts lines via 64 KiB chunked streaming without calling whole-file readFile and detects NUL binaries", async () => {
		const repo = await mkdtemp(join(tmpdir(), "vomp-repo-stream-"));
		scratch.push(repo);
		await writeFile(join(repo, "README.md"), "# test\n");
		await execFileAsync("git", ["init", "-q"], { cwd: repo });
		await execFileAsync("git", ["config", "user.email", "t@example.com"], { cwd: repo });
		await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repo });
		await execFileAsync("git", ["add", "README.md"], { cwd: repo });
		await execFileAsync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

		const bigText = join(repo, "untracked-big.txt");
		await writeFile(bigText, "01234567890123456789012345678901234567890123456789\n".repeat(40_000));
		const binFile = join(repo, "asset.bin");
		await writeFile(binFile, Buffer.from([0x41, 0x00, 0x42, 0x0a]));

		state.wholeReads.length = 0;
		const result = await status(repo);
		const textEntry = result.files.find(entry => entry.path === "untracked-big.txt");
		const binEntry = result.files.find(entry => entry.path === "asset.bin");

		expect(textEntry).toMatchObject({ additions: 40_000, binary: false });
		expect(binEntry).toMatchObject({ additions: null, binary: true });
		expect(state.wholeReads.filter(path => path === bigText || path === binFile)).toEqual([]);
	});
});
