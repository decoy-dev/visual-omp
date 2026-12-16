import { lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { invalidateProjectFilesCache, projectFiles, readBoundedContainedFile, writeText } from "./files";

async function tryFileSymlink(target: string, link: string): Promise<boolean> {
	try {
		await symlink(target, link);
		return true;
	} catch (error) {
		if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return false;
		throw error;
	}
}

describe("writeText", () => {
	let dir = "";
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "vomp-write-text-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("writes atomically without following a predictable pid temp symlink", async () => {
		const target = join(dir, "config.yml");
		const decoy = join(dir, "decoy.txt");
		writeFileSync(decoy, "untouched");
		symlinkSync(decoy, `${target}.${process.pid}.tmp`);

		await writeText(target, "secret: true\n", { mode: 0o600 });

		expect(readFileSync(target, "utf8")).toBe("secret: true\n");
		expect(readFileSync(decoy, "utf8")).toBe("untouched");
		expect(lstatSync(target).isSymbolicLink()).toBe(false);
		if (process.platform !== "win32") {
			expect(statSync(target).mode & 0o777).toBe(0o600);
		}
	});
});

describe("readBoundedContainedFile", () => {
	let dir = "";
	let root = "";

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "vomp-read-bounded-"));
		root = join(dir, "sessions");
		await mkdir(join(root, "bucket"), { recursive: true });
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("reads valid contained UTF-8 files, including multi-byte characters across 64 KiB boundaries and ..-prefixed names", async () => {
		// Place multi-byte emoji right across the 65,536-byte chunk boundary.
		const multiByte = `${"a".repeat(65_535)}\u{1F680}${"b".repeat(128)}`;
		const target = join(root, "bucket", "..notes.jsonl");
		await writeFile(target, multiByte, "utf8");

		const content = await readBoundedContainedFile({
			root,
			file: target,
			maxBytes: 128 * 1024,
			validateRelative: parts => parts.length === 2 && parts[1] === "..notes.jsonl",
			label: "session file",
		});
		expect(content).toBe(multiByte);
	});

	it("succeeds when root itself lives beneath a symlinked parent directory", async () => {
		const aliasParent = join(dir, "alias-parent");
		await symlink(dir, aliasParent, "junction");
		const aliasedRoot = join(aliasParent, "sessions");
		const targetViaAlias = join(aliasedRoot, "bucket", "chat.jsonl");
		const targetViaReal = join(root, "bucket", "chat.jsonl");
		await writeFile(targetViaReal, "ok\n", "utf8");

		const readViaAlias = await readBoundedContainedFile({
			root: aliasedRoot,
			file: targetViaAlias,
			maxBytes: 1024,
			validateRelative: parts => parts.length === 2,
			label: "session file",
		});
		const readViaReal = await readBoundedContainedFile({
			root: aliasedRoot,
			file: targetViaReal,
			maxBytes: 1024,
			validateRelative: parts => parts.length === 2,
			label: "session file",
		});
		expect(readViaAlias).toBe("ok\n");
		expect(readViaReal).toBe("ok\n");
	});

	it("succeeds across sibling symlinked parent aliases while still rejecting symlinks beneath root", async () => {
		const aliasParentA = join(dir, "alias-parent-a");
		const aliasParentB = join(dir, "alias-parent-b");
		await symlink(dir, aliasParentA, "junction");
		await symlink(dir, aliasParentB, "junction");
		const aliasedRootA = join(aliasParentA, "sessions");
		const aliasedRootB = join(aliasParentB, "sessions");
		const targetViaReal = join(root, "bucket", "sibling.jsonl");
		await writeFile(targetViaReal, "sibling\n", "utf8");

		const readCrossAlias = await readBoundedContainedFile({
			root: aliasedRootA,
			file: join(aliasedRootB, "bucket", "sibling.jsonl"),
			maxBytes: 1024,
			validateRelative: parts => parts.length === 2,
			label: "session file",
		});
		expect(readCrossAlias).toBe("sibling\n");

		const outsideDir = join(dir, "outside-sibling");
		await mkdir(outsideDir, { recursive: true });
		await writeFile(join(outsideDir, "secret.jsonl"), "secret\n", "utf8");
		await symlink(outsideDir, join(root, "linked-sibling-bucket"), "junction");
		await expect(
			readBoundedContainedFile({
				root: aliasedRootA,
				file: join(aliasedRootB, "linked-sibling-bucket", "secret.jsonl"),
				maxBytes: 1024,
				validateRelative: () => true,
				label: "session file",
			}),
		).rejects.toThrow();

		const linkedInsideBucket = join(root, "linked-internal-bucket");
		await symlink(join(root, "bucket"), linkedInsideBucket, "junction");
		await expect(
			readBoundedContainedFile({
				root: aliasedRootA,
				file: join(aliasedRootB, "linked-internal-bucket", "sibling.jsonl"),
				maxBytes: 1024,
				validateRelative: () => true,
				label: "session file",
			}),
		).rejects.toThrow();
	});

	it("rejects non-strings, empty strings, control characters, relative paths, traversal segments, and outside paths", async () => {
		const validFile = join(root, "bucket", "chat.jsonl");
		const siblingDir = join(dir, "sessions-evil");
		await mkdir(siblingDir, { recursive: true });
		const siblingFile = join(siblingDir, "chat.jsonl");
		const outsideFile = join(dir, "outside.jsonl");
		await writeFile(validFile, "ok\n");
		await writeFile(siblingFile, "evil\n");
		await writeFile(outsideFile, "secret\n");

		const invalidInputs: unknown[] = [
			null,
			undefined,
			123,
			"",
			`${validFile}\0.jsonl`,
			`${validFile}\n`,
			`${validFile}\r`,
			"bucket/chat.jsonl",
			`${join(root, "bucket")}${sep}..${sep}bucket${sep}chat.jsonl`,
			`${root}${sep}..${sep}outside.jsonl`,
			siblingFile,
			outsideFile,
		];

		for (const input of invalidInputs) {
			await expect(
				readBoundedContainedFile({
					root,
					file: input as string,
					maxBytes: 1024,
					validateRelative: () => true,
					label: "session file",
				}),
			).rejects.toThrow();
		}
	});

	it("rejects symlinked directories, symlinked files, non-regular targets, and failed relative validators", async () => {
		const outsideDir = join(dir, "outside");
		await mkdir(outsideDir, { recursive: true });
		const outsideFile = join(outsideDir, "secret.jsonl");
		const insideFile = join(root, "bucket", "real.jsonl");
		await writeFile(outsideFile, "secret\n");
		await writeFile(insideFile, "inside\n");

		const linkedDir = join(root, "linked-bucket");
		await symlink(outsideDir, linkedDir, "junction");
		await expect(
			readBoundedContainedFile({
				root,
				file: join(linkedDir, "secret.jsonl"),
				maxBytes: 1024,
				validateRelative: () => true,
				label: "session file",
			}),
		).rejects.toThrow(/Symbolic links/i);

		const linkedOutside = join(root, "bucket", "link-out.jsonl");
		if (await tryFileSymlink(outsideFile, linkedOutside)) {
			await expect(
				readBoundedContainedFile({
					root,
					file: linkedOutside,
					maxBytes: 1024,
					validateRelative: () => true,
					label: "session file",
				}),
			).rejects.toThrow(/Symbolic links/i);
		}

		const linkedInside = join(root, "bucket", "link-in.jsonl");
		if (await tryFileSymlink(insideFile, linkedInside)) {
			await expect(
				readBoundedContainedFile({
					root,
					file: linkedInside,
					maxBytes: 1024,
					validateRelative: () => true,
					label: "session file",
				}),
			).rejects.toThrow(/Symbolic links/i);
		}

		// Directory instead of regular file.
		await expect(
			readBoundedContainedFile({
				root,
				file: join(root, "bucket"),
				maxBytes: 1024,
				validateRelative: () => true,
				label: "session file",
			}),
		).rejects.toThrow(/regular file/i);

		// Relative validator rejects otherwise valid file.
		await expect(
			readBoundedContainedFile({
				root,
				file: insideFile,
				maxBytes: 1024,
				validateRelative: () => false,
				label: "session file",
			}),
		).rejects.toThrow(/Invalid/i);
	});

	it("enforces maxBytes at exact boundaries and rejects sparse oversized files before reading", async () => {
		const exact = join(root, "bucket", "exact.jsonl");
		await writeFile(exact, "1234567890", "utf8");
		expect(
			await readBoundedContainedFile({
				root,
				file: exact,
				maxBytes: 10,
				validateRelative: () => true,
				label: "session file",
			}),
		).toBe("1234567890");

		await expect(
			readBoundedContainedFile({
				root,
				file: exact,
				maxBytes: 9,
				validateRelative: () => true,
				label: "session file",
			}),
		).rejects.toThrow(/9-byte limit/);

		const huge = join(root, "bucket", "huge.jsonl");
		await writeFile(huge, "");
		await truncate(huge, 130 * 1024 * 1024);
		await expect(
			readBoundedContainedFile({
				root,
				file: huge,
				maxBytes: 64 * 1024 * 1024,
				validateRelative: () => true,
				label: "session file",
			}),
		).rejects.toThrow(/limit/);
	});
});

describe("projectFiles search and cache", () => {
	let dir = "";

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "vomp-project-files-"));
		invalidateProjectFilesCache();
		await mkdir(join(dir, "src", "auth"), { recursive: true });
		await mkdir(join(dir, "docs"), { recursive: true });
		await writeFile(join(dir, "src", "auth", "login.ts"), "export {};\n", "utf8");
		await writeFile(join(dir, "src", "auth", "logout.ts"), "export {};\n", "utf8");
		await writeFile(join(dir, "docs", "guide.md"), "# guide\n", "utf8");
		for (let i = 0; i < 110; i++) {
			await writeFile(join(dir, "docs", `note-${String(i).padStart(3, "0")}.txt`), "note\n", "utf8");
		}
	});

	afterEach(() => {
		invalidateProjectFilesCache();
		rmSync(dir, { recursive: true, force: true });
	});

	it("filters parameterized queries in main, clamps limit to 100, and supports palette mode", async () => {
		const byString = await projectFiles(dir, "login");
		expect(byString.map(file => file.replaceAll(sep, "/"))).toEqual(["src/auth/login.ts"]);

		const byPalette = await projectFiles(dir, { query: "guide", limit: 5, mode: "palette" });
		expect(byPalette.map(file => file.replaceAll(sep, "/"))).toEqual(["docs/guide.md"]);

		const clamped = await projectFiles(dir, { query: "note-", limit: 200 });
		expect(clamped).toHaveLength(100);
	});

	it("reuses cached listings for parameterized queries until invalidated while keeping unparameterized scans fresh", async () => {
		const initial = await projectFiles(dir, { query: "login", limit: 10 });
		expect(initial.map(file => file.replaceAll(sep, "/"))).toEqual(["src/auth/login.ts"]);

		await writeFile(join(dir, "src", "auth", "login-helper.ts"), "export {};\n", "utf8");
		const cached = await projectFiles(dir, { query: "login", limit: 10 });
		expect(cached.map(file => file.replaceAll(sep, "/"))).toEqual(["src/auth/login.ts"]);

		invalidateProjectFilesCache(dir);
		const refreshed = await projectFiles(dir, { query: "login", limit: 10 });
		expect(refreshed.map(file => file.replaceAll(sep, "/"))).toContain("src/auth/login-helper.ts");

		await writeFile(join(dir, "src", "auth", "login-fresh.ts"), "export {};\n", "utf8");
		const full = await projectFiles(dir);
		expect(full.map(file => file.replaceAll(sep, "/"))).toContain("src/auth/login-fresh.ts");
	});
});

