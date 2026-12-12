// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { editRenderer } from "./edit";
import { isMagicInput, mergeMagicSections, splitMagicSections } from "./magicSections";
import { patchInputDialect, patchInputPaths, sloppyInputPaths } from "./patchInput";

describe("omp 19.1 magic edit sections", () => {
	it("merges repeated sections naming the same path", async () => {
		Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
		const input = "# src/app.ts\nFirst change.\n\n# src/other.ts\nOther change.\n\n# src/app.ts\nSecond change.\n";
		expect(isMagicInput(input)).toBe(true);
		const merged = mergeMagicSections(splitMagicSections(input).runs);
		expect(merged).toEqual([
			{ path: "src/app.ts", text: "First change.\n\nSecond change." },
			{ path: "src/other.ts", text: "Other change." },
		]);
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		try {
			await act(async () => root.render(createElement(editRenderer.Body!, {
				name: "edit",
				args: { input },
				running: true,
			})));
			expect(container.textContent?.match(/src\/app\.ts/g)).toHaveLength(1);
			expect(container.textContent).toContain("First change.");
			expect(container.textContent).toContain("Second change.");
			expect(container.textContent).toContain("Other change.");
		} finally {
			await act(async () => root.unmount());
			container.remove();
		}
	});
});

describe("omp 19.5 sloppy edit headers", () => {
	const sloppy = [
		"@@:open docs/guide.md",
		"@@:find",
		"# Old title",
		"@@:rep",
		"# New title",
		"[not/a/header.ts]",
		"replace this line",
		"@@:open \"src/with space.ts\"",
		"@@:find",
		"a",
		"@@:repn",
		"b",
		"@@:open docs/guide.md",
		"@@:after",
		"tail",
		"@@:end",
		"@@:open after/end.ts",
	].join("\n");

	it("reads @@:open paths in order, deduplicated, up to @@:end, and decodes JSON-quoted paths", () => {
		expect(patchInputDialect(sloppy)).toBe("sloppy");
		expect(patchInputPaths(sloppy)).toEqual(["docs/guide.md", "src/with space.ts", "docs/guide.md"]);
		expect(sloppyInputPaths(sloppy)).toEqual(["docs/guide.md", "src/with space.ts"]);
	});

	it("reads omp 19.4's historical *** Edit File: form and leaves other formats alone", () => {
		const historical = "*** Begin Patch\n*** Edit File: src/a.ts\nold\n*** Edit File: src/b.ts all\nnew\n*** End Patch";
		expect(patchInputDialect(historical)).toBe("historical_sloppy");
		expect(sloppyInputPaths(historical)).toEqual(["src/a.ts", "src/b.ts"]);
		expect(patchInputDialect("*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b")).toBe("apply_patch");
		expect(sloppyInputPaths("*** Update File: src/a.ts\n-a\n+b")).toBeNull();
		expect(sloppyInputPaths("[src/cart.ts#1A2B]\nreplace 3")).toBeNull();
		expect(sloppyInputPaths("# src/app.ts\nChange it.")).toBeNull();
		// Only the first header picks the format; a later @@:open is source text.
		expect(sloppyInputPaths("[src/cart.ts#1A2B]\n@@:open x.ts")).toBeNull();
	});

	it("does not treat Markdown headings inside a sloppy edit as magic sections", async () => {
		expect(isMagicInput(sloppy)).toBe(false);
		Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		try {
			await act(async () => root.render(createElement(editRenderer.Summary, { name: "edit", args: { input: sloppy }, running: true })));
			expect(container.textContent).toContain("guide.md");
			expect(container.textContent).toContain("+1 more");
			expect(container.textContent).not.toMatch(/\bops?\b/);
			await act(async () => root.render(createElement(editRenderer.Body!, { name: "edit", args: { input: sloppy }, running: true })));
			expect(container.textContent).toContain("@@:open docs/guide.md");
		} finally {
			await act(async () => root.unmount());
			container.remove();
		}
	});
});
