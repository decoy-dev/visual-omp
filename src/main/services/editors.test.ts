import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

const childProc = vi.hoisted(() => ({ spawn: vi.fn(), execFile: vi.fn() }));
vi.mock("node:child_process", () => ({
	spawn: (...args: unknown[]) => childProc.spawn(...args),
	execFile: (...args: unknown[]) => childProc.execFile(...args),
}));

import { detectEditors, launchEditorCommand, openInEditor, resolveEditorLaunch, type EditorDeps, type EditorLaunch } from "./editors";

describe("editors discovery and launch", () => {
	it("detects editors on macOS via PATH CLI, bundled app CLI, and .app fallback", async () => {
		const deps: EditorDeps = {
			platform: "darwin",
			env: {},
			home: "/Users/chris",
			resolveExec: async cmd => (cmd === "code" ? "/usr/local/bin/code" : null),
			dirExists: async path =>
				path === "/Applications/Cursor.app"
				|| path === "/Users/chris/Applications/Zed.app"
				|| path === "/Applications/WebStorm.app",
			fileExecutable: async path => path === "/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
		};
		const found = await detectEditors(deps);
		expect(found).toEqual([
			{ id: "vscode", name: "Visual Studio Code" },
			{ id: "cursor", name: "Cursor" },
			{ id: "zed", name: "Zed" },
			{ id: "webstorm", name: "WebStorm" },
		]);

		// PATH CLI with --goto file:line.
		expect(await resolveEditorLaunch("vscode", "/repo/src/app.ts", 42, deps)).toEqual({
			executable: "/usr/local/bin/code",
			args: ["--goto", "/repo/src/app.ts:42"],
		});
		// Bundled macOS CLI inside Cursor.app.
		expect(await resolveEditorLaunch("cursor", "/repo/src/app.ts", 19, deps)).toEqual({
			executable: "/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
			args: ["--goto", "/repo/src/app.ts:19"],
		});
		// App bundle without bundled CLI falls back to /usr/bin/open -a ... -- <file>.
		expect(await resolveEditorLaunch("zed", "/repo/src/app.ts", 10, deps)).toEqual({
			executable: "/usr/bin/open",
			args: ["-a", "/Users/chris/Applications/Zed.app", "--", "/repo/src/app.ts"],
			waitForExit: true,
		});
	});

	it("detects and formats native Windows .exe launches without using a shell and skips extensionless POSIX shims", async () => {
		const deps: EditorDeps = {
			platform: "win32",
			env: { LOCALAPPDATA: "C:\\Users\\chris\\AppData\\Local", ProgramFiles: "C:\\Program Files" },
			// VS Code ships an extensionless POSIX `bin/code` shim alongside `bin/code.cmd` on Windows PATH.
			resolveExec: async cmd => (cmd === "code" ? "C:\\Users\\chris\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code" : null),
			fileExecutable: async path =>
				path === "C:\\Users\\chris\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe"
				|| path === "C:\\Program Files\\Sublime Text\\subl.exe"
				|| path === "C:\\Program Files\\JetBrains\\WebStorm\\bin\\webstorm64.exe",
		};
		const found = await detectEditors(deps);
		expect(found.map(editor => editor.id)).toEqual(["vscode", "sublime", "webstorm"]);

		expect(await resolveEditorLaunch("vscode", "C:\\repo\\main.ts", 12, deps)).toEqual({
			executable: "C:\\Users\\chris\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe",
			args: ["--goto", "C:\\repo\\main.ts:12"],
		});
		expect(await resolveEditorLaunch("sublime", "C:\\repo\\main.ts", 12, deps)).toEqual({
			executable: "C:\\Program Files\\Sublime Text\\subl.exe",
			args: ["C:\\repo\\main.ts:12"],
		});
		expect(await resolveEditorLaunch("webstorm", "C:\\repo\\main.ts", 12, deps)).toEqual({
			executable: "C:\\Program Files\\JetBrains\\WebStorm\\bin\\webstorm64.exe",
			args: ["--line", "12", "C:\\repo\\main.ts"],
		});

		// Versioned JetBrains install folders on Windows (prefers newest version).
		const versionedDeps: EditorDeps = {
			platform: "win32",
			env: { ProgramFiles: "C:\\Program Files" },
			resolveExec: async () => null,
			listDirs: async dir => (dir === "C:\\Program Files\\JetBrains" ? ["WebStorm 2024.3", "WebStorm 2025.2", "Other"] : []),
			fileExecutable: async path =>
				path === "C:\\Program Files\\JetBrains\\WebStorm 2024.3\\bin\\webstorm64.exe"
				|| path === "C:\\Program Files\\JetBrains\\WebStorm 2025.2\\bin\\webstorm64.exe",
		};
		expect(await resolveEditorLaunch("webstorm", "C:\\repo\\main.ts", 12, versionedDeps)).toEqual({
			executable: "C:\\Program Files\\JetBrains\\WebStorm 2025.2\\bin\\webstorm64.exe",
			args: ["--line", "12", "C:\\repo\\main.ts"],
		});
	});

	it("validates paths, line numbers and allowlisted editor ids, and delegates null to fallback", async () => {
		const launched: EditorLaunch[] = [];
		const fallback = vi.fn().mockResolvedValue(undefined);
		const file = resolve("src", "example.ts");
		const zedBin = resolve("bin", process.platform === "win32" ? "zed.exe" : "zed");
		const deps: EditorDeps = {
			platform: process.platform,
			env: {},
			resolveExec: async cmd => (cmd === "zed" ? zedBin : null),
			dirExists: async () => false,
			fileExecutable: async () => false,
			resolvePath: async p => p,
			isFile: async () => true,
			launch: async cmd => { launched.push(cmd); },
			fallbackOpen: fallback,
		};

		// Null editor falls back to system default openFile.
		await openInEditor(file, 7, null, deps);
		expect(fallback).toHaveBeenCalledWith(file);
		expect(launched).toEqual([]);

		// Valid allowlisted editor launches directly with colon line syntax.
		await openInEditor(file, 25, "zed", deps);
		expect(launched).toEqual([{ executable: zedBin, args: [`${file}:25`] }]);

		// Missing allowlisted editor fails cleanly.
		await expect(openInEditor(file, 5, "cursor", deps)).rejects.toThrow("Cursor could not be found");

		// Rejects unknown editor ids, invalid line numbers, relative/UNC paths and non-files.
		await expect(openInEditor(file, 5, "sh -c evil", deps)).rejects.toThrow("Unknown code editor");
		await expect(openInEditor(file, 0, "zed", deps)).rejects.toThrow("positive line number");
		await expect(openInEditor(file, 1.5, "zed", deps)).rejects.toThrow("positive line number");
		await expect(openInEditor("relative/file.ts", 5, "zed", deps)).rejects.toThrow("absolute local path");
		await expect(openInEditor("\\\\server\\share\\file.ts", 5, "zed", { ...deps, platform: "win32" })).rejects.toThrow("absolute local path");
		await expect(openInEditor(file, 5, "zed", { ...deps, isFile: async () => false })).rejects.toThrow("Not a file");
	});

	it("launches detached GUI editors with windowsHide false so Windows GUI apps are not hidden", async () => {
		const fakeChild = Object.assign(new EventEmitter(), { unref: vi.fn() });
		childProc.spawn.mockReset();
		childProc.spawn.mockImplementation(() => {
			queueMicrotask(() => fakeChild.emit("spawn"));
			return fakeChild;
		});

		await launchEditorCommand({ executable: "C:\\Program Files\\Sublime Text\\subl.exe", args: ["C:\\repo\\main.ts:12"] }, {});
		expect(childProc.spawn).toHaveBeenCalledWith(
			"C:\\Program Files\\Sublime Text\\subl.exe",
			["C:\\repo\\main.ts:12"],
			expect.objectContaining({ detached: true, stdio: "ignore", windowsHide: false }),
		);
		expect(fakeChild.unref).toHaveBeenCalledOnce();
	});
});
