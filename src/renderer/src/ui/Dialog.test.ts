// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import treeSheetTsx from "../features/session-tools/TreeSheet.tsx?raw";
import { Dialog, DialogContent } from "./Dialog";
import { Sheet, SheetContent } from "./Sheet";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
});

describe("dialog stacking layer classes", () => {
	it("renders stacked Dialog scrim and content above Sheet and keeps TreeSheet on dialog tokens", async () => {
		await act(async () => {
			root.render(
				createElement(
					"div",
					null,
					createElement(
						Sheet,
						{ open: true },
						createElement(SheetContent, { title: "Underlying Sheet" }, createElement("p", null, "Sheet body")),
					),
					createElement(
						Dialog,
						{ open: true },
						createElement(DialogContent, { title: "Stacked Confirm", destructive: true }, createElement("p", null, "Confirm body")),
					),
				),
			);
		});

		const scrims = [...document.querySelectorAll(".vo-scrim")];
		expect(scrims.some(el => el.classList.contains("z-(--z-scrim)"))).toBe(true);
		expect(scrims.some(el => el.classList.contains("z-(--z-dialog-scrim)"))).toBe(true);
		expect(document.querySelector(".vo-sheet")?.classList.contains("z-(--z-sheet)")).toBe(true);
		expect(document.querySelector(".vo-dialog")?.classList.contains("z-(--z-dialog)")).toBe(true);

		expect(treeSheetTsx).toContain("z-(--z-dialog-scrim)");
		expect(treeSheetTsx).toContain("z-(--z-dialog)");
	});
});
