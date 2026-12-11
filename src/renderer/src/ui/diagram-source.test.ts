// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { FIGURE_TOKENS, figurePalette, invalidateFigurePalette, sanitizeSvg, subscribeFigureTheme } from "./diagram-source";

const palette = { fg: "rgb(10, 20, 30)", accent: "rgb(20, 100, 90)", c1: "rgb(20, 100, 90)" };

describe("self-contained SVG figures", () => {
	it("preserves geometry, local definitions and currentColor, and resolves omp theme tokens", () => {
		const svg = sanitizeSvg('<svg viewBox="0 0 200 100"><defs><marker id="arrow"><path d="M0 0L5 5"/></marker></defs><path stroke="var(--accent)" marker-end="url(#arrow)" d="M0 0L50 50"/><text fill="currentColor">A</text><rect fill="var(--c1)"/></svg>', palette);
		expect(svg).toContain('viewBox="0 0 200 100"');
		expect(svg).toContain('marker-end="url(#arrow)"');
		expect(svg).toContain('stroke="rgb(20, 100, 90)"');
		expect(svg).toContain('fill="currentColor"');
		expect(svg).toContain('color="rgb(10, 20, 30)"');
	});

	it("removes script, animation, foreignObject, external references and event handlers", () => {
		const svg = sanitizeSvg('<svg onload="alert(1)"><script>alert(1)</script><foreignObject><div>HTML</div></foreignObject><animate attributeName="x"/><image href="https://example.com/image"/><use href="https://example.com/a.svg#x"/><a href="javascript:alert(1)"><text>link</text></a><rect onclick="alert(1)" fill="url(https://example.com/x)"/></svg>', palette);
		expect(svg).not.toMatch(/script|foreignObject|animate|image|onload|onclick|https:\/\/example|javascript/);
		expect(svg).toContain("<rect");
	});

	it("refuses stylesheet network requests and CSS escape bypasses", () => {
		const svg = sanitizeSvg('<svg><style>@import "https://example.com/font";</style><rect style="fill: u\\72l(https://example.com/x)"/><path style="stroke:var(--accent);fill:none"/></svg>', palette);
		expect(svg).not.toContain("example.com");
		expect(svg).not.toContain("<style");
		expect(svg).toContain("stroke:rgb(20, 100, 90);fill:none");
	});

	it("rejects entity declarations and non-SVG roots", () => {
		expect(sanitizeSvg('<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg>&x;</svg>', palette)).toBeNull();
		expect(sanitizeSvg("<html><body>text</body></html>", palette)).toBeNull();
	});

	it("keeps static Mermaid CSS when its stylesheet also contains animation keyframes", () => {
		const svg = sanitizeSvg('<svg><style>@keyframes dash { to { stroke-dashoffset:0 } } .node > rect { fill:var(--accent);stroke:currentColor;animation:dash 1s infinite } .label { fill:var(--fg) }</style><g class="node"><rect/></g><text class="label">Request</text></svg>', palette);
		expect(svg).toContain("<style>");
		expect(svg).toContain("rgb(20, 100, 90)");
		expect(svg).toContain(".label");
		expect(svg).not.toContain("@keyframes");
		expect(svg).not.toContain("animation:");
	});

	it("uses the foreground for unknown theme variables without trusting their fallback", () => {
		expect(sanitizeSvg('<svg><rect fill="var(--unknown, red)"/></svg>', palette)).toContain('fill="rgb(10, 20, 30)"');
	});
});

describe("figurePalette caching and shared theme observer", () => {
	afterEach(() => {
		invalidateFigurePalette();
		vi.restoreAllMocks();
		document.body.replaceChildren();
		document.documentElement.removeAttribute("data-theme");
		document.documentElement.removeAttribute("data-palette");
		document.documentElement.className = "";
		document.documentElement.removeAttribute("style");
	});

	it("caches the document palette across elements under an unchanged theme", () => {
		for (const token of Object.values(FIGURE_TOKENS)) {
			document.documentElement.style.setProperty(token, "rgb(10, 20, 30)");
		}
		const getImageData = vi.fn(() => ({ data: new Uint8ClampedArray([10, 20, 30, 255]) }));
		const context = { clearRect: vi.fn(), fillRect: vi.fn(), getImageData, fillStyle: "" };
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
		const computedSpy = vi.spyOn(window, "getComputedStyle");

		const first = document.createElement("div");
		const second = document.createElement("div");
		const ancestor = document.createElement("div");
		ancestor.style.opacity = "1";
		ancestor.style.transform = "none";
		ancestor.append(second);
		document.body.append(first, ancestor);

		const a = figurePalette(first);
		const b = figurePalette(second);
		const c = figurePalette(document.documentElement);

		expect(b).toBe(a);
		expect(c).toBe(a);
		expect(computedSpy).toHaveBeenCalledTimes(1);
		expect(getImageData).toHaveBeenCalledTimes(14);
	});

	it("invalidates synchronously when document theme attributes change", () => {
		const computedSpy = vi.spyOn(window, "getComputedStyle");
		const root = document.createElement("div");
		document.body.append(root);

		figurePalette(root);
		expect(computedSpy).toHaveBeenCalledTimes(1);

		document.documentElement.dataset.theme = "dark";
		figurePalette(root);
		expect(computedSpy).toHaveBeenCalledTimes(2);

		document.documentElement.dataset.palette = "nord:12:abc";
		figurePalette(root);
		expect(computedSpy).toHaveBeenCalledTimes(3);

		document.documentElement.className = "compact";
		figurePalette(root);
		expect(computedSpy).toHaveBeenCalledTimes(4);

		document.documentElement.style.fontSize = "110%";
		figurePalette(root);
		expect(computedSpy).toHaveBeenCalledTimes(5);
	});

	it("bypasses the global cache for inline CSS custom properties and local theme scopes", () => {
		const computedSpy = vi.spyOn(window, "getComputedStyle");
		const plain = document.createElement("div");
		const inlineOverride = document.createElement("div");
		inlineOverride.style.setProperty("--fg", "rgb(1, 2, 3)");
		const scoped = document.createElement("div");
		scoped.dataset.theme = "dark";
		const scopedChild = document.createElement("div");
		scoped.append(scopedChild);
		const chrome = document.createElement("div");
		chrome.dataset.region = "chrome";
		const chromeChild = document.createElement("div");
		chrome.append(chromeChild);
		document.body.append(plain, inlineOverride, scoped, chrome);

		const globalPalette = figurePalette(plain);
		expect(computedSpy).toHaveBeenCalledTimes(1);

		const localInline = figurePalette(inlineOverride);
		expect(localInline).not.toBe(globalPalette);
		expect(localInline.fg).toBe("rgb(1, 2, 3)");
		expect(computedSpy).toHaveBeenCalledTimes(2);

		const localScoped = figurePalette(scopedChild);
		expect(localScoped).not.toBe(globalPalette);
		expect(computedSpy).toHaveBeenCalledTimes(3);

		const localChrome = figurePalette(chromeChild);
		expect(localChrome).not.toBe(globalPalette);
		expect(computedSpy).toHaveBeenCalledTimes(4);
	});

	it("shares a single MutationObserver across subscribers and disconnects when empty", async () => {
		const instances: { observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>; trigger: () => void }[] = [];
		class MockObserver {
			observe = vi.fn();
			disconnect = vi.fn();
			private callback: MutationCallback;
			constructor(callback: MutationCallback) {
				this.callback = callback;
				instances.push({ observe: this.observe, disconnect: this.disconnect, trigger: () => this.callback([], this as unknown as MutationObserver) });
			}
		}
		vi.stubGlobal("MutationObserver", MockObserver);

		const first = vi.fn();
		const second = vi.fn();
		const unsubFirst = subscribeFigureTheme(first);
		const unsubSecond = subscribeFigureTheme(second);

		expect(instances).toHaveLength(1);
		expect(instances[0]!.observe).toHaveBeenCalledTimes(1);

		instances[0]!.trigger();
		expect(first).toHaveBeenCalledTimes(1);
		expect(second).toHaveBeenCalledTimes(1);

		unsubFirst();
		expect(instances[0]!.disconnect).not.toHaveBeenCalled();

		unsubSecond();
		expect(instances[0]!.disconnect).toHaveBeenCalledTimes(1);
		vi.unstubAllGlobals();
	});

	it("bypasses the global cache when an ancestor sets an inline CSS custom property while preserving Framer Motion style cache hits", () => {
		document.documentElement.style.setProperty("--fg", "rgb(10, 20, 30)");
		const originalGetComputedStyle = window.getComputedStyle.bind(window);
		const computedSpy = vi.spyOn(window, "getComputedStyle").mockImplementation(target => {
			const style = originalGetComputedStyle(target);
			if (target === varChild) {
				return {
					color: style.color,
					getPropertyValue: (prop: string) => (prop === "--fg" ? "rgb(99, 88, 77)" : style.getPropertyValue(prop)),
				} as CSSStyleDeclaration;
			}
			return style;
		});

		const motionWrapper = document.createElement("div");
		motionWrapper.setAttribute("style", "opacity: 1; transform: none;");
		const motionChild = document.createElement("div");
		motionWrapper.append(motionChild);

		const varAncestor = document.createElement("div");
		varAncestor.style.setProperty("--fg", "rgb(99, 88, 77)");
		const varChild = document.createElement("div");
		varAncestor.append(varChild);

		document.body.append(motionWrapper, varAncestor);

		const docPalette = figurePalette(document.documentElement);
		expect(computedSpy).toHaveBeenCalledTimes(1);

		// Framer Motion transform/opacity wrapper still hits the document cache.
		expect(figurePalette(motionChild)).toBe(docPalette);
		expect(computedSpy).toHaveBeenCalledTimes(1);

		// Ancestor with inline --fg custom property bypasses the document cache and reads from varChild.
		const overridePalette = figurePalette(varChild);
		expect(overridePalette).not.toBe(docPalette);
		expect(overridePalette.fg).toBe("rgb(99, 88, 77)");
		expect(computedSpy).toHaveBeenCalledTimes(2);
		expect(computedSpy).toHaveBeenLastCalledWith(varChild);
	});

	it("prevents prior canvas fillStyle from bleeding into empty, currentColor, or invalid tokens", () => {
		const validColors: Record<string, [number, number, number, number]> = {
			"rgba(0, 0, 0, 0)": [0, 0, 0, 0],
			"#010203": [1, 2, 3, 255],
			"rgb(10, 20, 30)": [10, 20, 30, 255],
			"rgb(40, 50, 60)": [40, 50, 60, 255],
		};
		let activeFill = "#000000";
		let painted: [number, number, number, number] = [0, 0, 0, 0];
		const context = {
			get fillStyle() { return activeFill; },
			set fillStyle(value: string) {
				if (value in validColors) activeFill = value;
			},
			clearRect() { painted = [0, 0, 0, 0]; },
			fillRect() { painted = validColors[activeFill] ?? [0, 0, 0, 0]; },
			getImageData() { return { data: new Uint8ClampedArray(painted) }; },
		};
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);

		const el = document.createElement("div");
		el.style.color = "rgb(40, 50, 60)";
		el.style.setProperty("--fg", "rgb(10, 20, 30)");
		// --fg-muted intentionally left empty
		el.style.setProperty("--border", "currentColor");
		el.style.setProperty("--selected", "not-a-color");
		document.body.append(el);

		const resolved = figurePalette(el);
		expect(resolved.fg).toBe("rgba(10, 20, 30, 1)");
		expect(resolved.muted).toBe("");
		expect(resolved.border).toBe("rgba(40, 50, 60, 1)");
		expect(resolved.surface).toBe("not-a-color");
	});
});
