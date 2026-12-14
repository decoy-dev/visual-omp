// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import copy from "../../i18n/en/panes.json";

const env = vi.hoisted(() => {
	const invoke = vi.fn();
	Object.defineProperty(window, "vomp", { configurable: true, value: { platform: "darwin", invoke, on: () => () => {} } });
	return { invoke, kind: "text", livePreview: false, canonical: null as string | null, gitVersion: 0, visible: true };
});
vi.mock("../../state/app", () => {
	const getState = () => ({ tabs: [{ id: "chat" }], prefs: { livePreview: env.livePreview, preferredEditor: null }, showPane() {} });
	return {
		dockKey: () => "chat",
		useApp: Object.assign((select?: (state: ReturnType<typeof getState>) => unknown) => (select ? select(getState()) : getState()), {
			subscribe: () => () => {},
			getState,
		}),
	};
});
vi.mock("../../ui", () => ({
	cn: (...values: unknown[]) => values.filter(Boolean).join(" "), duration: {}, ease: {}, spring: {},
	Button: ({ children, onClick, disabled }: { children: ReactNode; onClick(): void; disabled?: boolean }) => createElement("button", { onClick, disabled }, children),
	IconButton: ({ label, onClick, disabled }: { label: string; onClick(): void; disabled?: boolean }) => createElement("button", { "aria-label": label, disabled, onClick }),
	SearchInput: ({ value, onValueChange, placeholder, "aria-label": ariaLabel }: { value: string; onValueChange(v: string): void; placeholder?: string; "aria-label"?: string }) =>
		createElement("input", {
			type: "search",
			value,
			placeholder,
			"aria-label": ariaLabel,
			onChange: (event: Event) => onValueChange((event.target as HTMLInputElement).value),
		}),
	Segmented: ({ value, options, onValueChange }: { value: string; options: { value: string; label: string }[]; onValueChange(value: string): void }) => createElement("div", null, options.map(option => createElement("button", { key: option.value, "aria-pressed": option.value === value, onClick: () => onValueChange(option.value) }, option.label))),
	Textarea: ({ value, onChange, onKeyDown, placeholder, "aria-label": ariaLabel, rows }: Record<string, unknown>) =>
		createElement("textarea", {
			rows,
			value,
			placeholder,
			"aria-label": ariaLabel,
			onChange: (event: Event) => (onChange as ((e: Event) => void) | undefined)?.(event),
			onKeyDown: (event: KeyboardEvent) => (onKeyDown as ((e: KeyboardEvent) => void) | undefined)?.(event),
		}),
	EmptyState: ({ title, body }: { title: string; body: string }) => createElement("p", null, title, body),
	Expand: ({ children, open }: { children: ReactNode; open: boolean }) => open ? children : null,
	PresenceSwap: ({ children }: { children: ReactNode }) => children,
	Spinner: () => null,
	toast: vi.fn(),
	useMotionReduced: () => false,
}));
vi.mock("../../ui/toast", () => ({ toast: vi.fn() }));
vi.mock("../../ui/contextActions", () => ({ mentionInChat: vi.fn(), revealLabel: () => "Show in folder", openWithDefaultApp: (path: string, _t: unknown, target?: string) => env.invoke("app:openFile", path, target), copyText: (text: string) => navigator.clipboard.writeText(text) }));
vi.mock("../../ui/TargetContextMenu", () => ({ TargetContextMenu: ({ children }: { children: ReactNode }) => children }));
vi.mock("../../registry/lazy", async () => {
	// Exercise the Files chunk's adapter-loading boundary without idle preloading the app.
	const { Frame } = await import("../live-preview/formats/html");
	return { lazyView: () => Frame, LoadFailed: () => null };
});
vi.mock("../projects/folders/homeDir", () => ({ useHomeDir: () => null }));
vi.mock("./git-store", () => ({ useGit: () => ({ version: env.gitVersion }) }));
vi.mock("./media", () => ({
	ExpandPreview: () => null, PdfFrame: () => createElement("iframe", { title: "PDF" }),
	MediaPlayer: ({ kind }: { kind: string }) => createElement(kind),
	PreviewImage: () => null, ThumbnailFrame: () => null, Unavailable: () => null,
	ZoomImage: ({ src, alt }: { src: string; alt: string }) => createElement("img", { src, alt }),
}));
vi.mock("./common", () => ({
	PaneToolbar: ({ children }: { children: ReactNode }) => createElement("div", null, children),
	TabStrip: () => null, Section: () => null, SectionCount: () => null,
	usePaneVisible: () => env.visible,
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string, vars?: Record<string, unknown>) => {
	let value: unknown = copy;
	for (const part of key.split(".")) value = (value as Record<string, unknown>)?.[part];
	let text = String(value ?? key);
	if (vars) text = text.replace(/\{\{(\w+)\}\}/g, (_, k) => String(vars[k] ?? ""));
	return text;
} }) }));
import { FilesPane } from "./FilesPane";
import { EMPTY_VIEW, useFiles } from "./files-store";

let root: Root;
let host: HTMLDivElement;
async function show(path: string, projectPath = "/project") {
	useFiles.setState({ byView: { chat: { ...EMPTY_VIEW, tabs: [path], active: path, treeHidden: true } }, children: { [projectPath]: [] } });
	await act(async () => { root.render(createElement(FilesPane, { session: { tabId: "chat" }, projectPath } as Parameters<typeof FilesPane>[0])); });
	await act(async () => { await vi.advanceTimersByTimeAsync(0); });
}
function button(text: string) { return [...host.querySelectorAll("button")].find(item => item.textContent === text)!; }
beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	const proto = window.Animation?.prototype as (Animation & { cancel: (() => void) & { __vompGuarded?: boolean } }) | undefined;
	if (proto && !proto.cancel.__vompGuarded) {
		const origCancel = proto.cancel;
		const wrapped = function (this: Animation) {
			this.finished.catch(() => {});
			origCancel.call(this);
		};
		wrapped.__vompGuarded = true;
		proto.cancel = wrapped;
	}
	vi.useFakeTimers();
	host = document.createElement("div");
	root = createRoot(host);
	env.kind = "text";
	env.livePreview = false;
	env.canonical = null;
	env.gitVersion = 0;
	env.visible = true;
	env.invoke.mockReset().mockImplementation(async (channel: string) => {
		if (channel === "panes:inspect") {
			if (env.kind === "folder") throw new Error("Not a file");
			if (["image", "video", "audio", "pdf"].includes(env.kind)) return { kind: "media", media: env.kind, size: 120 * 1024 * 1024 };
			return { kind: env.kind, size: 30, text: "<h1>Saved HTML source</h1>" };
		}
		if (channel === "preview:grant") return { token: "token", url: "vomp-preview://token/page.html", assetRoot: true };
		if (channel === "preview:prepare") return { ok: true, policy: { scripts: false, network: false } };
		if (channel === "fs:list") return [];
		if (channel === "fs:resolveRefs") return env.canonical ? [{ path: env.canonical, kind: "folder" }] : [];
	});
	Object.defineProperty(window, "vomp", { configurable: true, value: { platform: "darwin", invoke: env.invoke, on: () => () => {} } });
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); });

describe("HTML Files viewer routing", () => {
	it.each(["page.html", "PAGE.HTM"])("previews %s with live previews off and retains the browser action", async name => {
		await show(`/project/${name}`);
		expect(env.livePreview).toBe(false);
		expect(env.invoke).toHaveBeenCalledWith("preview:grant", { path: `/project/${name}`, root: "/project", related: [] });
		expect(host.querySelector("iframe")?.getAttribute("sandbox")).toBe("");
		expect(host.textContent).toContain("Scripts and network access are off");
		await act(async () => button("Open in browser").click());
		expect(env.invoke).toHaveBeenCalledWith("app:openFile", `/project/${name}`, "browser");
	});
	it("switches to source and revokes its preview, then previews again", async () => {
		await show("/project/page.html");
		await act(async () => button("Source").click());
		expect(host.querySelector("iframe")).toBeNull();
		expect(host.textContent).toContain("<h1>Saved HTML source</h1>");
		expect(env.invoke).toHaveBeenCalledWith("preview:revoke", "token");
		await act(async () => button("Preview").click());
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(host.querySelector("iframe")).not.toBeNull();
	});
	it("reloads a saved HTML document explicitly instead of retaining its old preview", async () => {
		await show("/project/page.html");
		const first = host.querySelector("iframe")!;
		await act(() => first.dispatchEvent(new Event("load")));
		await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Reload this file"]')!.click());
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		const refreshed = host.querySelector("iframe")!;
		expect(refreshed).not.toBe(first);
		expect(env.invoke.mock.calls.filter(call => call[0] === "preview:grant")).toHaveLength(2);
		expect(env.invoke).toHaveBeenCalledWith("preview:revoke", "token");
		expect(env.invoke).toHaveBeenLastCalledWith("preview:prepare", "token", 2);
	});
	it("does not preview a folder whose name ends in HTML", async () => {
		env.kind = "folder";
		await show("/project/archive.html");
		expect(host.querySelector("iframe")).toBeNull();
		expect(env.invoke.mock.calls.some(call => call[0] === "preview:grant")).toBe(false);
	});
	it("keeps non-HTML text in the code viewer and copies the whole file", async () => {
		const writeText = vi.fn(async () => {});
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
		await show("/project/notes.md");
		expect(host.querySelector("iframe")).toBeNull();
		expect(host.textContent).toContain("<h1>Saved HTML source</h1>");
		await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Copy file text"]')!.click());
		expect(writeText).toHaveBeenCalledWith("<h1>Saved HTML source</h1>");
	});
	it("never shows or copies the previous file's text while the next one loads", async () => {
		const writeText = vi.fn(async () => {});
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
		const second = Promise.withResolvers<unknown>();
		env.invoke.mockImplementation(async (channel: string, path: string) => channel !== "panes:inspect" ? undefined
			: path === "/project/b.md" ? second.promise : { kind: "text", text: "Text of A", size: 9 });
		await show("/project/a.md");
		const copyButton = () => host.querySelector<HTMLButtonElement>('button[aria-label="Copy file text"]');
		expect(copyButton()).not.toBeNull();
		await act(async () => { useFiles.setState({ byView: { chat: { ...EMPTY_VIEW, tabs: ["/project/a.md", "/project/b.md"], active: "/project/b.md", treeHidden: true } } }); });
		expect(copyButton()).toBeNull();
		expect(host.textContent).not.toContain("Text of A");
		await act(async () => { second.resolve({ kind: "text", text: "Text of B", size: 9 }); });
		await act(async () => copyButton()!.click());
		expect(writeText).toHaveBeenCalledWith("Text of B");
		expect(writeText).not.toHaveBeenCalledWith("Text of A");
	});
});

describe("large local media routing", () => {
	it.each([["movie.mp4", "video"], ["song.m4a", "audio"], ["poster.png", "image"], ["report.pdf", "pdf"]])("routes %s to its viewer without a whole-file read", async (name, kind) => {
		env.kind = kind;
		await show(`/project/${name}`);
		expect(host.querySelector(kind === "image" ? "img" : kind === "pdf" ? "iframe" : kind)).not.toBeNull();
		expect(env.invoke.mock.calls.some(call => call[0] === "panes:readFile" || call[0] === "panes:readPdf")).toBe(false);
		if (kind === "image") expect(env.invoke).toHaveBeenCalledWith("preview:grant", { path: `/project/${name}`, root: null, related: [], fileOnly: true });
	});
	it("shows a bounded text prefix with an external-open action", async () => {
		env.invoke.mockImplementation(async (channel: string) => channel === "panes:inspect" ? { kind: "text", text: "Start of large text", size: 50_000_000, truncated: true } : undefined);
		await show("/project/large.txt");
		expect(host.textContent).toContain("Start of large text");
		expect(host.textContent).toContain("Showing the first 2 MB");
		await act(async () => button(copy.outputs.openDefault).click());
		expect(env.invoke).toHaveBeenCalledWith("app:openFile", "/project/large.txt", undefined);
		// Only the start loaded, so a copy would silently miss the rest.
		expect(host.querySelector('button[aria-label="Copy file text"]')).toBeNull();
	});
});

it.each([
	["/var/folders/viewer/project", "/private/var/folders/viewer/project"],
	["/opened-viewer-project", "/real/viewer-project"],
] as const)("uses canonical identity in the Files viewer for %s without rewriting its target", async (projectPath, canonicalProjectPath) => {
	env.kind = "video"; env.canonical = canonicalProjectPath;
	const path = `${canonicalProjectPath}/Large Media Files/Large video.mp4`;
	await show(path, projectPath);
	const label = [...host.querySelectorAll<HTMLElement>("span[title]")].find(element => element.title === path)!;
	expect(label.textContent).toBe("Large Media Files/Large video.mp4");
	expect(env.invoke).toHaveBeenCalledWith("panes:inspect", path);
	expect(env.invoke).toHaveBeenCalledWith("fs:resolveRefs", { refs: [projectPath], bases: [] });
});

describe("Viewer refresh and prefetch isolation", () => {
	it("keeps active file content mounted without a spinner flash while git.version increments", async () => {
		const refetch = Promise.withResolvers<unknown>();
		let versionOne = false;
		env.invoke.mockImplementation(async (channel: string) => {
			if (channel === "fs:list") return [];
			if (channel === "fs:resolveRefs") return [];
			if (channel === "panes:inspect") {
				return versionOne ? refetch.promise : { kind: "text", text: "first revision", size: 14 };
			}
			return undefined;
		});
		await show("/project/a.ts");
		const initialPre = host.querySelector("pre");
		expect(initialPre).not.toBeNull();
		expect(initialPre?.textContent).toContain("first revision");

		versionOne = true;
		env.gitVersion = 1;
		await act(async () => {
			root.render(createElement(FilesPane, { session: { tabId: "chat" }, projectPath: "/project" } as Parameters<typeof FilesPane>[0]));
		});
		expect(host.querySelector('[role="status"]')).toBeNull();
		expect(host.querySelector("pre")).toBe(initialPre);
		expect(host.textContent).toContain("first revision");

		await act(async () => {
			refetch.resolve({ kind: "text", text: "second revision", size: 15 });
		});
		expect(host.textContent).toContain("second revision");
	});

	it("skips prefetching an already-active row and ignores stale prefetches after git.version changes", async () => {
		const files = [
			{ name: "a.ts", path: "/project/a.ts", kind: "file" as const },
			{ name: "b.ts", path: "/project/b.ts", kind: "file" as const },
		];
		let phase: "v0" | "v1" = "v0";
		env.invoke.mockImplementation(async (channel: string, path: string) => {
			if (channel === "fs:list") return files;
			if (channel === "fs:resolveRefs") return [];
			if (channel === "panes:inspect") {
				return { kind: "text", text: `${phase}:${path}`, size: 12 };
			}
			return undefined;
		});
		useFiles.setState({
			byView: { chat: { ...EMPTY_VIEW, tabs: ["/project/a.ts"], active: "/project/a.ts", treeHidden: false } },
			children: { "/project": files },
		});
		await act(async () => {
			root.render(createElement(FilesPane, { session: { tabId: "chat" }, projectPath: "/project" } as Parameters<typeof FilesPane>[0]));
		});
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(host.textContent).toContain("v0:/project/a.ts");

		// Clicking the already-active row must not invoke panes:inspect redundantly.
		const inspectBefore = env.invoke.mock.calls.filter(call => call[0] === "panes:inspect").length;
		const activeRow = host.querySelector<HTMLButtonElement>('button[role="treeitem"][data-path="/project/a.ts"]')!;
		await act(async () => { activeRow.click(); });
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		const inspectAfter = env.invoke.mock.calls.filter(call => call[0] === "panes:inspect").length;
		expect(inspectAfter).toBe(inspectBefore);

		// Switching to b.ts while git.version advances synchronously must discard the v0 prefetch and fetch v1.
		const otherRow = host.querySelector<HTMLButtonElement>('button[role="treeitem"][data-path="/project/b.ts"]')!;
		await act(async () => {
			otherRow.click();
			phase = "v1";
			env.gitVersion = 1;
			root.render(createElement(FilesPane, { session: { tabId: "chat" }, projectPath: "/project" } as Parameters<typeof FilesPane>[0]));
		});
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(host.textContent).toContain("v1:/project/b.ts");
		expect(host.textContent).not.toContain("v0:/project/b.ts");
	});

	it("filters collapsed files via fs:files, opens matching files, and restores the lazy tree on clear", async () => {
		const roots = [
			{ name: "README.md", path: "/project/README.md", kind: "file" as const },
			{ name: "src", path: "/project/src", kind: "dir" as const },
		];
		env.invoke.mockImplementation(async (channel: string, path: string) => {
			if (channel === "fs:list") return roots;
			if (channel === "fs:files") return ["README.md", "src/alpha.ts", "src/beta.ts"];
			if (channel === "fs:resolveRefs") return [];
			if (channel === "panes:inspect") return { kind: "text", text: `contents:${path}`, size: 16 };
			return undefined;
		});
		useFiles.setState({
			byView: { chat: { ...EMPTY_VIEW } },
			children: { "/project": roots },
		});

		await act(async () => {
			root.render(createElement(FilesPane, { session: { tabId: "chat" }, projectPath: "/project" } as Parameters<typeof FilesPane>[0]));
		});
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });

		const tree = () => host.querySelector('[role="tree"]')?.textContent ?? "";
		expect(tree()).toContain("README.md");
		expect(tree()).not.toContain("alpha.ts");

		const searchInput = host.querySelector<HTMLInputElement>('input[type="search"]')!;
		expect(searchInput).not.toBeNull();

		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
			setter?.call(searchInput, "alpha");
			searchInput.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });

		expect(tree()).toContain("alpha.ts");
		expect(tree()).not.toContain("README.md");

		const matchBtn = host.querySelector<HTMLButtonElement>('[data-path="/project/src/alpha.ts"]')!;
		expect(matchBtn).not.toBeNull();
		await act(async () => { matchBtn.click(); });
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(useFiles.getState().byView.chat?.active).toBe("/project/src/alpha.ts");
		expect(host.textContent).toContain("contents:/project/src/alpha.ts");

		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
			setter?.call(searchInput, "");
			searchInput.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(tree()).toContain("README.md");
		expect(tree()).not.toContain("alpha.ts");
	});

	it("preserves role=none on filtered tree list items and retains roving tabIndex=0 after opening a file", async () => {
		const filteredProject = "/project-filtered";
		const roots = [
			{ name: "README.md", path: `${filteredProject}/README.md`, kind: "file" as const },
			{ name: "src", path: `${filteredProject}/src`, kind: "dir" as const },
		];
		env.invoke.mockImplementation(async (channel: string, path: string) => {
			if (channel === "fs:list") return roots;
			if (channel === "fs:files") return ["README.md", "src/alpha.ts", "src\\win\\nested.ts"];
			if (channel === "fs:resolveRefs") return [];
			if (channel === "panes:inspect") return { kind: "text", text: `contents:${path}`, size: 16 };
			return undefined;
		});
		useFiles.setState({
			byView: { chat: { ...EMPTY_VIEW } },
			children: { [filteredProject]: roots },
		});

		await act(async () => {
			root.render(createElement(FilesPane, { session: { tabId: "chat" }, projectPath: filteredProject } as Parameters<typeof FilesPane>[0]));
		});
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });

		const searchInput = host.querySelector<HTMLInputElement>('input[type="search"]')!;
		const setSearch = async (value: string) => {
			await act(async () => {
				const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
				setter?.call(searchInput, value);
				searchInput.dispatchEvent(new Event("input", { bubbles: true }));
			});
			await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		};

		await setSearch("a");
		const listItems = [...host.querySelectorAll('ul[role="tree"] > li')];
		expect(listItems.length).toBeGreaterThan(0);
		expect(listItems.every(li => li.getAttribute("role") === "none")).toBe(true);
		expect(host.querySelectorAll('ul[role="tree"] [role="treeitem"][tabindex="0"]')).toHaveLength(1);

		// Clicking a filtered match updates active/tabs in state; roving tabIndex=0 must remain.
		const alphaBtn = host.querySelector<HTMLButtonElement>(`[data-path="${filteredProject}/src/alpha.ts"]`)!;
		await act(async () => { alphaBtn.click(); });
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(host.querySelectorAll('ul[role="tree"] [role="treeitem"][tabindex="0"]')).toHaveLength(1);
		expect(host.querySelector<HTMLButtonElement>(`[data-path="${filteredProject}/src/alpha.ts"]`)?.tabIndex).toBe(0);

		// Empty filter state also wraps <li> with role="none".
		await setSearch("does-not-exist");
		const emptyLis = [...host.querySelectorAll('ul[role="tree"] > li')];
		expect(emptyLis).toHaveLength(1);
		expect(emptyLis[0]?.getAttribute("role")).toBe("none");

		// Windows backslash-separated fallback paths match forward-slash filter queries.
		await setSearch("win/nest");
		expect(host.querySelector('[role="tree"]')?.textContent).toContain("nested.ts");
	});

	it("debounces rapid git.version folder reloads by 200ms and defers reloads while hidden", async () => {
		const debounceProject = "/project-debounce";
		const roots = [{ name: "file.ts", path: `${debounceProject}/file.ts`, kind: "file" as const }];
		env.invoke.mockImplementation(async (channel: string) => {
			if (channel === "fs:list") return roots;
			return undefined;
		});
		useFiles.setState({ byView: { chat: { ...EMPTY_VIEW } }, children: { [debounceProject]: roots } });

		const listCalls = () => env.invoke.mock.calls.filter(call => call[0] === "fs:list").length;

		env.visible = false;
		env.gitVersion = 1;
		await act(async () => {
			root.render(createElement(FilesPane, { session: { tabId: "chat" }, projectPath: debounceProject } as Parameters<typeof FilesPane>[0]));
		});
		await act(async () => { await vi.advanceTimersByTimeAsync(300); });
		expect(listCalls()).toBe(0);

		// Rapid version bursts while visible collapse into one reload after 200ms.
		env.visible = true;
		env.gitVersion = 2;
		await act(async () => {
			root.render(createElement(FilesPane, { session: { tabId: "chat" }, projectPath: debounceProject } as Parameters<typeof FilesPane>[0]));
		});
		await act(async () => { await vi.advanceTimersByTimeAsync(100); });
		expect(listCalls()).toBe(0);

		env.gitVersion = 3;
		await act(async () => {
			root.render(createElement(FilesPane, { session: { tabId: "chat" }, projectPath: debounceProject } as Parameters<typeof FilesPane>[0]));
		});
		await act(async () => { await vi.advanceTimersByTimeAsync(150); });
		expect(listCalls()).toBe(0);

		await act(async () => { await vi.advanceTimersByTimeAsync(60); });
		expect(listCalls()).toBe(1);
	});

	it("refreshes open folders again after hiding and re-showing FilesPane resets git.version to 1", async () => {
		const toggleProject = "/project-visibility-toggle";
		const roots = [{ name: "file.ts", path: `${toggleProject}/file.ts`, kind: "file" as const }];
		env.invoke.mockImplementation(async (channel: string) => {
			if (channel === "fs:list") return roots;
			return undefined;
		});
		useFiles.setState({ byView: { chat: { ...EMPTY_VIEW } }, children: { [toggleProject]: roots } });
		const listCalls = () => env.invoke.mock.calls.filter(call => call[0] === "fs:list").length;

		env.visible = true;
		env.gitVersion = 1;
		await act(async () => {
			root.render(createElement(FilesPane, { session: { tabId: "chat" }, projectPath: toggleProject } as Parameters<typeof FilesPane>[0]));
		});
		await act(async () => { await vi.advanceTimersByTimeAsync(220); });
		expect(listCalls()).toBe(1);

		// Hiding FilesPane drops the git-store watch so re-showing restarts git.version at 0 -> 1.
		env.visible = false;
		env.gitVersion = 0;
		await act(async () => {
			root.render(createElement(FilesPane, { session: { tabId: "chat" }, projectPath: toggleProject } as Parameters<typeof FilesPane>[0]));
		});

		env.visible = true;
		env.gitVersion = 1;
		await act(async () => {
			root.render(createElement(FilesPane, { session: { tabId: "chat" }, projectPath: toggleProject } as Parameters<typeof FilesPane>[0]));
		});
		await act(async () => { await vi.advanceTimersByTimeAsync(220); });
		expect(listCalls()).toBe(2);
	});

	it("caps ultra-long minified lines on initial render, expands on Show full file, and copies full text", async () => {
		const writeText = vi.fn(async () => {});
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
		const unit = "const v0=0;function f0(a){return a+1}";
		const hugeLine = `${unit.repeat(600)}/*END*/`;
		env.invoke.mockImplementation(async (channel: string) =>
			channel === "panes:inspect" ? { kind: "text", text: hugeLine, size: hugeLine.length } : undefined,
		);
		await show("/project/bundle.min.js");
		expect(host.textContent).toContain("const v0=0");
		expect(host.textContent).not.toContain("/*END*/");
		const copyBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Copy file text"]');
		expect(copyBtn).not.toBeNull();
		await act(async () => copyBtn?.click());
		expect(writeText).toHaveBeenCalledWith(hugeLine);
		await act(async () => button(copy.files.showFullFile).click());
		expect(host.textContent).toContain("/*END*/");
	});

	it("adds a margin line annotation in CodeView and inserts it into composer drafts", async () => {
		const { useComposerDrafts } = await import("../../chat/composer/drafts");
		useComposerDrafts.getState().forget("chat");
		env.invoke.mockImplementation(async (channel: string) =>
			channel === "panes:inspect" ? { kind: "text", text: "export const value = 1;\nexport const next = 2;", size: 46 } : undefined,
		);
		await show("/project/src/app.ts");
		const annotateButtons = [...host.querySelectorAll<HTMLButtonElement>('button[aria-label*="Comment on line"]')];
		expect(annotateButtons.length).toBeGreaterThanOrEqual(2);
		const annotateBtn = annotateButtons[1]!;
		await act(async () => { annotateBtn.click(); });

		const textarea = host.querySelector<HTMLTextAreaElement>("textarea")!;
		expect(textarea).not.toBeNull();
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
			setter.call(textarea, "Check boundary here");
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => button("Add").click());

		const draft = useComposerDrafts.getState().drafts["chat"] ?? "";
		expect(draft).toContain("src/app.ts");
		expect(draft).toContain("line 2");
		expect(draft).toContain("Check boundary here");
		expect(host.textContent).toContain("Check boundary here");
	});

	it("keeps quick-filter matches visible and re-fetches fs:files when debounced git.version refresh fires", async () => {
		const refreshProject = "/project-filter-refresh";
		const roots = [
			{ name: "README.md", path: `${refreshProject}/README.md`, kind: "file" as const },
			{ name: "src", path: `${refreshProject}/src`, kind: "dir" as const },
		];
		const deferred = Promise.withResolvers<string[]>();
		let filesCallCount = 0;
		env.invoke.mockImplementation(async (channel: string) => {
			if (channel === "fs:list") return roots;
			if (channel === "fs:files") {
				filesCallCount += 1;
				return filesCallCount === 1 ? ["README.md", "src/alpha.ts"] : deferred.promise;
			}
			return undefined;
		});
		useFiles.setState({ byView: { chat: { ...EMPTY_VIEW } }, children: { [refreshProject]: roots } });
		env.visible = true;
		env.gitVersion = 1;

		await act(async () => {
			root.render(createElement(FilesPane, { session: { tabId: "chat" }, projectPath: refreshProject } as Parameters<typeof FilesPane>[0]));
		});
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });

		const searchInput = host.querySelector<HTMLInputElement>('input[type="search"]')!;
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
			setter.call(searchInput, "alpha");
			searchInput.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });

		const tree = () => host.querySelector('[role="tree"]')?.textContent ?? "";
		expect(filesCallCount).toBe(1);
		expect(tree()).toContain("alpha.ts");

		// Trigger debounced git refresh while the filter remains active.
		env.gitVersion = 2;
		await act(async () => {
			root.render(createElement(FilesPane, { session: { tabId: "chat" }, projectPath: refreshProject } as Parameters<typeof FilesPane>[0]));
		});
		await act(async () => { await vi.advanceTimersByTimeAsync(220); });

		expect(filesCallCount).toBeGreaterThanOrEqual(2);
		expect(tree()).toContain("alpha.ts");

		await act(async () => {
			deferred.resolve(["README.md", "src/alpha.ts", "src/alpha-two.ts"]);
			await Promise.resolve();
		});
		expect(tree()).toContain("alpha-two.ts");
	});

	it("edits and deletes saved margin annotations while keeping unrelated composer draft text intact", async () => {
		const { useComposerDrafts } = await import("../../chat/composer/drafts");
		useComposerDrafts.getState().forget("chat");
		useComposerDrafts.getState().setDraft("chat", "Existing request");
		env.invoke.mockImplementation(async (channel: string) =>
			channel === "panes:inspect" ? { kind: "text", text: "const x = 1;\nconst y = 2;", size: 26 } : undefined,
		);
		await show("/project/src/edit.ts");

		const annotateBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Comment on line 1"]')!;
		await act(async () => { annotateBtn.click(); });
		const newArea = host.querySelector<HTMLTextAreaElement>("textarea")!;
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
			setter.call(newArea, "Rename x");
			newArea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => button("Add").click());
		expect(useComposerDrafts.getState().drafts["chat"]).toBe("Existing request In src/edit.ts at line 1: Rename x");

		const editBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Edit note"]')!;
		await act(async () => { editBtn.click(); });
		const editArea = host.querySelector<HTMLTextAreaElement>("textarea")!;
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
			setter.call(editArea, "Use const threshold");
			editArea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => button("Save").click());
		expect(useComposerDrafts.getState().drafts["chat"]).toBe("Existing request In src/edit.ts at line 1: Use const threshold");

		const deleteBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Delete note"]')!;
		await act(async () => { deleteBtn.click(); });
		expect(useComposerDrafts.getState().drafts["chat"]).toBe("Existing request");
		expect(host.textContent).not.toContain("Use const threshold");
	});

	it("renders multi-root workspace folders, guards primary removal, and dispatches /add-dir and /remove-dir", async () => {
		const workspace = "/tmp/vomp-ws/workspace";
		const sharedRoot = "/tmp/vomp-ws/shared-lib";
		const extraPkg = "/tmp/vomp-ws/extra-pkg";
		const commands: string[] = [];
		const fakeSession = {
			tabId: "chat",
			projectPath: workspace,
			subscribe: () => () => {},
			getSnapshot: () => ({
				mode: "live",
				readOnly: false,
				host: { hostId: "h-roots", workspaceDirs: [workspace, sharedRoot] },
				guest: { phase: "live" },
			}),
			whenLive: async () => {},
			command: async (cmd: string) => {
				commands.push(cmd);
				return { output: [] };
			},
		};

		env.visible = true;
		env.invoke.mockImplementation(async (channel: string, arg?: string) => {
			if (channel === "native:snapshot") return { workspaceDirs: [workspace, sharedRoot] };
			if (channel === "fs:list") {
				if (arg === workspace) return [{ name: "README.md", path: `${workspace}/README.md`, kind: "file" }];
				if (arg === sharedRoot) return [{ name: "shared.ts", path: `${sharedRoot}/shared.ts`, kind: "file" }];
				if (arg === extraPkg) return [{ name: "index.ts", path: `${extraPkg}/index.ts`, kind: "file" }];
				return [];
			}
			if (channel === "app:pickFolder") return extraPkg;
			return undefined;
		});
		useFiles.setState({ byView: { chat: { ...EMPTY_VIEW } }, children: {} });

		await act(async () => {
			root.render(createElement(FilesPane, { session: fakeSession as never, projectPath: workspace } as Parameters<typeof FilesPane>[0]));
		});
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });

		const treeText = host.querySelector('[role="tree"]')?.textContent ?? "";
		expect(treeText).toContain("workspace");
		expect(treeText).toContain("shared-lib");
		expect(treeText).toContain("README.md");
		expect(treeText).toContain("shared.ts");

		expect(host.querySelector('button[aria-label="Remove folder workspace"]')).toBeNull();
		const removeSecondary = host.querySelector<HTMLButtonElement>('button[aria-label="Remove folder shared-lib"]');
		expect(removeSecondary).not.toBeNull();
		expect(removeSecondary?.disabled).toBe(false);

		await act(async () => { removeSecondary!.click(); });
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(commands).toContain(`/remove-dir ${sharedRoot}`);

		const addBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Add folder"]');
		expect(addBtn).not.toBeNull();
		expect(addBtn?.disabled).toBe(false);
		await act(async () => { addBtn!.click(); });
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(commands).toContain(`/add-dir ${extraPkg}`);
	});
});
