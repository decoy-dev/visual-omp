// @vitest-environment happy-dom
import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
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

describe("DialogContent initial focus", () => {
	it("preserves Radix's default focus order without an explicit target", async () => {
		await act(async () => root.render(createElement(Dialog, { open: true }, createElement(DialogContent, { title: "Default dialog" }, createElement("input", { "aria-label": "Value" })))));
		expect(document.activeElement).toBe(document.querySelector('[aria-label="Close"]'));
	});

	it("focuses an explicit field and still calls onOpenAutoFocus", async () => {
		const initialFocus = createRef<HTMLInputElement>();
		const onOpenAutoFocus = vi.fn();
		await act(async () => root.render(createElement(Dialog, { open: true }, createElement(DialogContent, { title: "Edit value", initialFocus, onOpenAutoFocus }, createElement("input", { ref: initialFocus })))));
		expect(document.activeElement).toBe(initialFocus.current);
		expect(onOpenAutoFocus).toHaveBeenCalledOnce();
	});

	it("lets the caller cancel or replace initial focus", async () => {
		const initialFocus = createRef<HTMLInputElement>();
		const alternate = createRef<HTMLButtonElement>();
		await act(async () => root.render(createElement(Dialog, { open: true }, createElement(DialogContent, { title: "Edit value", initialFocus, onOpenAutoFocus: event => { event.preventDefault(); alternate.current?.focus(); } }, createElement("input", { ref: initialFocus }), createElement("button", { ref: alternate }, "Other action")))));
		expect(document.activeElement).toBe(alternate.current);
	});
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
