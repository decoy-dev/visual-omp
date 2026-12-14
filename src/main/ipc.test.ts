import { beforeEach, describe, expect, it, vi } from "vitest";
import { setAppRendererUrl } from "./services/app-origin";

const fake = vi.hoisted(() => ({ handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>() }));
vi.mock("electron", () => ({
	BrowserWindow: { getAllWindows: () => [] },
	ipcMain: { handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => fake.handlers.set(channel, handler) },
}));
import { handle, handleLazy } from "./ipc";

beforeEach(() => {
	fake.handlers.clear();
	setAppRendererUrl("vomp-app://app/index.html");
});

describe("main ipc guard", () => {
	it("invokes only for the app main frame", () => {
		const handler = vi.fn(() => undefined);
		handle("app:openExternal", handler);
		const mainFrame = { url: "vomp-app://app/index.html#chat" };
		const invoke = fake.handlers.get("app:openExternal")!;
		invoke({ senderFrame: mainFrame, sender: { mainFrame } }, "https://example.com");
		expect(handler).toHaveBeenCalledWith("https://example.com");
	});

	it("refuses child frames, foreign documents, file:// documents and missing frames before calling handlers", () => {
		const handler = vi.fn(() => undefined);
		handle("app:openExternal", handler);
		const mainFrame = { url: "vomp-app://app/index.html" };
		const invoke = fake.handlers.get("app:openExternal")!;
		expect(() => invoke({ senderFrame: { ...mainFrame }, sender: { mainFrame } })).toThrow("visual-omp window");
		expect(() => invoke({ senderFrame: null, sender: { mainFrame } })).toThrow("visual-omp window");
		const foreign = { url: "https://hostile.example" };
		expect(() => invoke({ senderFrame: foreign, sender: { mainFrame: foreign } })).toThrow("visual-omp window");
		const fileFrame = { url: "file:///app/out/renderer/index.html" };
		expect(() => invoke({ senderFrame: fileFrame, sender: { mainFrame: fileFrame } })).toThrow("visual-omp window");
		const evilAppFrame = { url: "vomp-app://evil/index.html" };
		expect(() => invoke({ senderFrame: evilAppFrame, sender: { mainFrame: evilAppFrame } })).toThrow("visual-omp window");
		expect(handler).not.toHaveBeenCalled();
	});

	it("rejects malformed arguments via Zod before invoking handlers or loading lazy modules", () => {
		const handler = vi.fn(() => undefined);
		handle("app:openExternal", handler);
		const mainFrame = { url: "vomp-app://app/index.html" };
		const invoke = fake.handlers.get("app:openExternal")!;
		expect(() => invoke({ senderFrame: mainFrame, sender: { mainFrame } }, 12345)).toThrow("Invalid IPC arguments");
		expect(handler).not.toHaveBeenCalled();

		const load = vi.fn(async () => ({ register: () => {} }));
		handleLazy(["mcp:list"], load);
		const lazyInvoke = fake.handlers.get("mcp:list")!;
		expect(() => lazyInvoke({ senderFrame: mainFrame, sender: { mainFrame } }, 999)).toThrow("Invalid IPC arguments");
		expect(load).not.toHaveBeenCalled();
	});
});
