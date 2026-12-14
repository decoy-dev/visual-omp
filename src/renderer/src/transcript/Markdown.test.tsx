// @vitest-environment happy-dom
import { StrictMode, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FileRefContext, type FileRefScope } from "../chat/transcript/fileRefScope";
import { invalidateFigurePalette } from "../ui/diagram-source";
import { loadMath } from "./math";
// Preload chart module so cold loading does not exceed vi.waitFor's timeout.
import "../ui/charts/table-chart";

const mermaidMock = vi.hoisted(() => ({
	renderMermaid: vi.fn<(source: string, palette: Readonly<Record<string, string>>) => Promise<string | null>>(),
}));

vi.mock("../ui/mermaid-render", () => ({
	renderMermaid: mermaidMock.renderMermaid,
}));

import { StreamingMarkdown } from "./Markdown";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SAMPLE_SVG = '<svg viewBox="0 0 120 40"><text fill="var(--fg)">Diagram</text></svg>';
const WEBP_DATA_URL = "data:image/webp;base64,UklGRoIAAABXRUJQVlA4IHYAAABQDACdASrIAMgAPm02mUmkIyKhIEgAgA2JaW7hdrEbQBPa9FXCDIIaqk122i4QZBDVUmu20XCDIIaqk122i4QZBDVUmu20XCDIIaqk122i4QZBDVUmu20XCDIIaqk122i4QZBDVUmu20WcAAD+/9GgAAAAAAAA";

const roots: Root[] = [];
const restores: (() => void)[] = [];

beforeAll(async () => {
	await loadMath();
});

afterEach(() => {
	for (const root of roots.splice(0)) act(() => root.unmount());
	for (const restore of restores.splice(0)) restore();
	mermaidMock.renderMermaid.mockReset();
	invalidateFigurePalette();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	document.body.replaceChildren();
	document.documentElement.removeAttribute("data-theme");
	document.documentElement.removeAttribute("style");
});

function createMount(strict = false): {
	host: HTMLDivElement;
	render: (text: string, base?: string | null) => void;
	unmount: () => void;
} {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	roots.push(root);
	const render = (text: string, base: string | null = null) => {
		const scope: FileRefScope | null = base === null ? null : { chat: "test", bases: [base] };
		const node = <FileRefContext.Provider value={scope}><StreamingMarkdown text={text} /></FileRefContext.Provider>;
		act(() => root.render(strict ? <StrictMode>{node}</StrictMode> : node));
	};
	return {
		host,
		render,
		unmount: () => {
			const idx = roots.indexOf(root);
			if (idx >= 0) roots.splice(idx, 1);
			act(() => root.unmount());
		},
	};
}

function mockBridge(invoke: (channel: string, ...args: unknown[]) => Promise<unknown>): void {
	const previous = Object.getOwnPropertyDescriptor(window, "vomp");
	Object.defineProperty(window, "vomp", { configurable: true, value: { platform: "darwin", invoke } });
	restores.push(() => {
		if (previous) Object.defineProperty(window, "vomp", previous);
		else Reflect.deleteProperty(window, "vomp");
	});
}

describe("StreamingMarkdown mount-scoped hydration", () => {
	it("runs zero figurePalette calls and creates zero MutationObservers across 15 plain-text ticks", () => {
		const computedSpy = vi.spyOn(window, "getComputedStyle");
		const observerCreated = vi.fn();
		class TrackingObserver {
			observe = vi.fn();
			disconnect = vi.fn();
			constructor() { observerCreated(); }
		}
		vi.stubGlobal("MutationObserver", TrackingObserver);

		const mounted = createMount();
		let text = "Opening paragraph.";
		for (let i = 0; i < 15; i++) {
			text += ` Token ${i}.`;
			mounted.render(text);
		}

		expect(mounted.host.textContent).toContain("Token 14.");
		expect(computedSpy).not.toHaveBeenCalled();
		expect(observerCreated).not.toHaveBeenCalled();
	});

	it("renders a closed Mermaid fence once while trailing prose streams over 15 ticks", async () => {
		const pending = Promise.withResolvers<string | null>();
		mermaidMock.renderMermaid.mockImplementation(() => pending.promise);

		const mounted = createMount();
		let text = "```mermaid\nflowchart LR\nA --> B\n```\n\nTrailing prose.";
		mounted.render(text);
		await Promise.resolve();

		const slot = mounted.host.querySelector<HTMLElement>("[data-diagram='mermaid']")!;
		expect(slot).not.toBeNull();
		const initialRevision = slot.dataset.revision;
		expect(initialRevision).toBeTruthy();
		expect(slot.hasAttribute("data-pending")).toBe(true);

		let revisionCleared = false;
		for (let i = 0; i < 15; i++) {
			text += ` Word ${i}.`;
			mounted.render(text);
			if (slot.dataset.revision !== initialRevision) revisionCleared = true;
		}

		await vi.waitFor(() => expect(mermaidMock.renderMermaid).toHaveBeenCalledTimes(1));
		expect(revisionCleared).toBe(false);
		expect(slot.hasAttribute("data-pending")).toBe(true);

		await act(async () => {
			pending.resolve(SAMPLE_SVG);
			await pending.promise;
		});

		await vi.waitFor(() => expect(slot.querySelector("img")).not.toBeNull());
		expect(slot.hasAttribute("data-pending")).toBe(false);
		const renderedImg = slot.querySelector("img");

		for (let i = 15; i < 20; i++) {
			text += ` Extra ${i}.`;
			mounted.render(text);
		}
		expect(mermaidMock.renderMermaid).toHaveBeenCalledTimes(1);
		expect(slot.querySelector("img")).toBe(renderedImg);
	});

	it("keeps a loaded remote image blob URL alive across streaming updates and revokes it on unmount", async () => {
		mockBridge(async channel => {
			if (channel === "app:fetchRemoteImage") return { bytes: new Uint8Array([1, 2, 3]), mimeType: "image/png" };
			return undefined;
		});
		const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:http://localhost/stream-img");
		const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
		const srcs: { image: HTMLImageElement; url: string }[] = [];
		vi.spyOn(HTMLImageElement.prototype, "src", "set").mockImplementation(function(this: HTMLImageElement, url: string) {
			srcs.push({ image: this, url });
		});

		const mounted = createMount();
		let text = "![Shot](https://images.example/shot.png)\n\nInitial caption.";
		mounted.render(text);

		mounted.host.querySelector<HTMLButtonElement>("[data-load-image]")!.click();
		await vi.waitFor(() => expect(srcs).toHaveLength(1));
		expect(createUrl).toHaveBeenCalledTimes(1);
		srcs[0]!.image.dispatchEvent(new Event("load"));

		for (let i = 0; i < 8; i++) {
			text += ` More ${i}.`;
			mounted.render(text);
		}

		expect(revokeUrl).not.toHaveBeenCalled();
		expect(mounted.host.querySelector("img")?.alt).toBe("Shot");

		mounted.unmount();
		expect(revokeUrl).toHaveBeenCalledWith("blob:http://localhost/stream-img");
	});

	it("defers a tail table chart while rows grow and hydrates it once after a trailing paragraph appends", async () => {
		const mounted = createMount();
		let text = "| Model | Tokens |\n| --- | ---: |\n| Alpha | 10 |\n| Beta | 20 |";
		mounted.render(text);
		expect(mounted.host.querySelector(".vomp-chart svg")).toBeNull();

		text += "\n| Gamma | 50 |\n| Delta | 80 |";
		mounted.render(text);
		expect(mounted.host.querySelector(".vomp-chart svg")).toBeNull();

		text += "\n\nSummary paragraph starts.";
		mounted.render(text);
		await vi.waitFor(() => expect(mounted.host.querySelector(".vomp-chart svg")).not.toBeNull());

		const svg = mounted.host.querySelector(".vomp-chart svg");
		const slot = mounted.host.querySelector<HTMLElement>("[data-table-chart]")!;
		expect(slot.hasAttribute("data-pending")).toBe(false);

		text += " And keeps growing.";
		mounted.render(text);
		expect(mounted.host.querySelector(".vomp-chart svg")).toBe(svg);
	});

	it("re-hydrates local file links and local images across kept blocks when base changes without restarting Mermaid", async () => {
		const invoke = vi.fn(async (channel: string) => {
			if (channel === "panes:readFile") return { kind: "image", dataUrl: WEBP_DATA_URL, size: 1 };
			return undefined;
		});
		mockBridge(invoke);
		mermaidMock.renderMermaid.mockResolvedValue(SAMPLE_SVG);

		const mounted = createMount();
		const text = [
			"```mermaid\nflowchart LR\nA --> B\n```",
			'<iframe src="reports/index.html" title="Report"></iframe>',
			'<img src="shots/preview.webp" alt="Preview">',
			"Trailing note.",
		].join("\n\n");

		mounted.render(text, null);
		await vi.waitFor(() => expect(mounted.host.querySelector("[data-diagram='mermaid'] img")).not.toBeNull());
		expect(mermaidMock.renderMermaid).toHaveBeenCalledTimes(1);
		expect(mounted.host.querySelector<HTMLAnchorElement>(".vomp-iframe-link")?.dataset.filePath).toBeUndefined();

		mounted.render(text, "/chat");
		await vi.waitFor(() => expect(mounted.host.querySelector<HTMLAnchorElement>(".vomp-iframe-link")?.dataset.filePath).toBe("/chat/reports/index.html"));
		await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("panes:readFile", "/chat/shots/preview.webp"));
		expect(mermaidMock.renderMermaid).toHaveBeenCalledTimes(1);

		mounted.render(text, "/other");
		await vi.waitFor(() => expect(mounted.host.querySelector<HTMLAnchorElement>(".vomp-iframe-link")?.dataset.filePath).toBe("/other/reports/index.html"));
		await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("panes:readFile", "/other/shots/preview.webp"));
		expect(mermaidMock.renderMermaid).toHaveBeenCalledTimes(1);
	});

	it("hydrates diagrams, charts, and local links cleanly under React StrictMode without pending or revision churn", async () => {
		mockBridge(async () => undefined);
		mermaidMock.renderMermaid.mockResolvedValue(SAMPLE_SVG);

		const mounted = createMount(true);
		let pendingSets = 0;
		let revisionResets = 0;
		const observer = new MutationObserver(records => {
			for (const rec of records) {
				if (rec.type === "attributes" && rec.target instanceof Element && rec.target.matches('[data-diagram="mermaid"]')) {
					if (rec.attributeName === "data-pending" && rec.target.hasAttribute("data-pending")) pendingSets++;
					if (rec.attributeName === "data-revision" && !rec.target.hasAttribute("data-revision")) revisionResets++;
				}
			}
		});
		observer.observe(mounted.host, { subtree: true, attributes: true, attributeFilter: ["data-pending", "data-revision"] });

		const text = [
			"```mermaid\nflowchart LR\nA --> B\n```",
			"| Model | Tokens |\n| --- | ---: |\n| Alpha | 10 |\n| Beta | 20 |\n| Gamma | 50 |\n| Delta | 80 |",
			'<iframe src="docs/spec.html" title="Spec"></iframe>',
			"Done.",
		].join("\n\n");

		mounted.render(text, "/workspace");

		await vi.waitFor(() => expect(mounted.host.querySelector("[data-diagram='mermaid'] img")).not.toBeNull());
		await vi.waitFor(() => expect(mounted.host.querySelector(".vomp-chart svg")).not.toBeNull());
		await vi.waitFor(() => expect(mounted.host.querySelector<HTMLAnchorElement>(".vomp-iframe-link")?.dataset.filePath).toBe("/workspace/docs/spec.html"));
		observer.disconnect();

		expect(mermaidMock.renderMermaid).toHaveBeenCalledTimes(1);
		expect(pendingSets).toBe(1);
		expect(revisionResets).toBe(0);
		expect(mounted.host.querySelector("[data-pending]")).toBeNull();
	});

	it("preserves a closed Mermaid block without re-rendering when trailing blank lines and paragraphs follow it", async () => {
		mermaidMock.renderMermaid.mockResolvedValue(SAMPLE_SVG);
		const mounted = createMount();
		const closedFence = "```mermaid\nflowchart LR\nA --> B\n```";
		mounted.render(closedFence);
		const initialSlot = mounted.host.querySelector<HTMLElement>("[data-diagram='mermaid']")!;
		expect(initialSlot).not.toBeNull();
		await vi.waitFor(() => expect(initialSlot.querySelector("img")).not.toBeNull());
		expect(mermaidMock.renderMermaid).toHaveBeenCalledTimes(1);

		for (let i = 1; i <= 5; i++) {
			mounted.render(`${closedFence}\n\nTrailing update ${i}`);
		}
		await vi.waitFor(() => expect(mounted.host.textContent).toContain("Trailing update 5"));
		const afterSlot = mounted.host.querySelector<HTMLElement>("[data-diagram='mermaid']")!;
		expect(afterSlot).toBe(initialSlot);
		expect(mermaidMock.renderMermaid).toHaveBeenCalledTimes(1);
		expect(afterSlot.hasAttribute("data-drawn")).toBe(true);
		expect(afterSlot.hasAttribute("data-pending")).toBe(false);
	});

	it("shares an in-flight Mermaid render when a second slot mounts before completion without setting data-pending again", async () => {
		const pending = Promise.withResolvers<string | null>();
		mermaidMock.renderMermaid.mockImplementation(() => pending.promise);

		const text = "```mermaid\nflowchart LR\nA --> B\n```";
		const first = createMount();
		first.render(text);
		await vi.waitFor(() => expect(mermaidMock.renderMermaid).toHaveBeenCalledTimes(1));

		const firstSlot = first.host.querySelector<HTMLElement>("[data-diagram='mermaid']");
		expect(firstSlot).not.toBeNull();
		expect(firstSlot?.hasAttribute("data-pending")).toBe(true);

		const second = createMount();
		second.render(text);
		await Promise.resolve();

		const secondSlot = second.host.querySelector<HTMLElement>("[data-diagram='mermaid']");
		expect(secondSlot).not.toBeNull();
		expect(secondSlot?.hasAttribute("data-pending")).toBe(false);
		expect(mermaidMock.renderMermaid).toHaveBeenCalledTimes(1);

		await act(async () => {
			pending.resolve(SAMPLE_SVG);
			await pending.promise;
		});

		await vi.waitFor(() => {
			expect(firstSlot?.querySelector("img")).not.toBeNull();
			expect(secondSlot?.querySelector("img")).not.toBeNull();
		});
		expect(mermaidMock.renderMermaid).toHaveBeenCalledTimes(1);
	});
});
