// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import i18next from "i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShellVizPresentation, TspShellProps } from "@shared/tsp/shell";
import type { NodeContext } from "../tsp/nodes/context";
import { NodeView } from "../tsp/nodes/NodeView";
import "../../i18n";
import shellCss from "./shell.css?raw";
import { ShellView } from "./ShellView";
import { TooltipProvider } from "../../ui/Tooltip";

function fixture(): ShellVizPresentation {
	return {
		preferences: { view: "pseudo", layers: { color: true, inline: true, idioms: true, effects: true, unwrap: true }, split: false, playing: false, speed: 1, expandedNodes: [] },
		rows: [
			{ id: "assignment", node: "0:0:1", depth: 0, state: "ok", range: [0, 11], segments: [{ text: "name = 'Ada'", node: "0:0:1", style: "var" }], effects: [], annotations: [{ name: "name", value: "Ada", scope: "global", fullLength: 30 }] },
			{ id: "pipeline", node: "0:0:2", depth: 1, state: "ok", segments: [{ text: "false", node: "0:0:3", state: "fail", tip: "Exit code 1" }, { text: " | true", node: "0:0:4", state: "ok" }], effects: [{ kind: "write", glyph: "W", label: "Writes a file", why: "The command redirects output to a file." }], detail: "The pipeline completed successfully." },
			{ id: "skipped", node: "0:0:5", depth: 1, state: "skipped", segments: [{ text: "unreached()" }], effects: [] },
		],
		original: [{ id: "raw", node: "0:0:1", depth: 0, state: "ok", segments: [{ text: "name='Ada'" }], effects: [] }],
		output: "Complete ordinary output\n", watches: [], executing: false,
		timeline: { length: 3, cursor: 3, elapsedNs: 30_000_000, durationNs: 30_000_000 },
	};
}
let root: Root;
let element: HTMLDivElement;
let presentation: ShellVizPresentation;
const onAction = vi.fn();
const writeText = vi.fn().mockResolvedValue(undefined);
async function render(options: Partial<ComponentProps<typeof ShellView>> = {}) {
	await act(async () => root.render(createElement(TooltipProvider, { children: createElement(ShellView, { props: { presentation }, onAction, ...options }) })));
}
async function click(label: string, scope: ParentNode = element) {
	const button = [...scope.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === label);
	expect(button, `Button ${label}`).toBeDefined();
	await act(async () => button!.click());
}
async function menu() {
	const trigger = [...element.querySelectorAll("button")].find(button => button.textContent === "Display options")!;
	await act(async () => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })));
}
beforeEach(async () => {
	await i18next.loadNamespaces("shellVisualization");
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
	Object.defineProperty(window, "vomp", { configurable: true, value: { platform: "darwin" } });
	element = document.createElement("div"); document.body.append(element); root = createRoot(element);
	presentation = fixture(); onAction.mockClear(); writeText.mockClear();
});
afterEach(async () => { await act(async () => root.unmount()); element.remove(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe("canonical shell presentation", () => {
	it.each([["/", undefined, "$ cd / &&"], ["/work/two words", ";", "$ cd /work/two words;"]] as const)("retains the reported execution folder %s and separator above canonical rows", async (cwd, cdSeparator, prefix) => {
		const command = `cd ${cwd}${cdSeparator ?? " &&"} printf fixture`;
		await render({ props: { presentation, cwd }, context: { cwd: "/original", cdSeparator }, command });
		expect(element.querySelector("[data-shell-context]")?.textContent).toBe(prefix);
		expect(element.querySelector("[data-shell-context]")!.compareDocumentPosition(element.querySelector(".shell-panes")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		await click("Copy command");
		expect(writeText).toHaveBeenCalledWith(command);
	});

	it("does not invent a leading cd when neither the result nor arguments report a folder", async () => {
		await render();
		expect(element.querySelector("[data-shell-context]")).toBeNull();
	});

	it("keeps Raw/Pseudo controlled by omp and sends only canonical view actions", async () => {
		await render();
		expect(onAction).not.toHaveBeenCalled();
		expect(element.textContent).not.toContain("Pseudo is a display translation.");
		expect(element.querySelector('button[aria-label="About Pseudo"]')).not.toBeNull();
		await click("Raw");
		expect(onAction).toHaveBeenLastCalledWith("view:raw");
		expect(element.querySelector('[aria-label="Command presentation"] [data-state="on"]')?.textContent).toBe("Pseudo");
		presentation = { ...presentation, preferences: { ...presentation.preferences, view: "raw" } };
		await render(); await click("Pseudo");
		expect(onAction).toHaveBeenLastCalledWith("view:pseudo");
	});

	it("exposes every layer and split using canonical checked preferences", async () => {
		await render(); await menu();
		for (const [label, action] of [["Color", "layer:color"], ["Inline values", "layer:inline"], ["Idioms", "layer:idioms"], ["Effects", "layer:effects"], ["Unwrap", "layer:unwrap"], ["Original/Pseudo split", "split"]]) {
			const item = [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find(item => item.textContent === label)!;
			expect(item).toBeDefined();
			expect(item.getAttribute("aria-checked")).toBe(label === "Original/Pseudo split" ? "false" : "true");
			await act(async () => item.click());
			expect(onAction).toHaveBeenLastCalledWith(action);
		}
	});

	it("renders labelled original and pseudo panes and disables split in Raw", async () => {
		presentation.preferences.split = true;
		await render();
		expect(element.querySelector('[aria-label="Original command rows"]')?.textContent).toContain("name='Ada'");
		expect(element.querySelector('[aria-label="Pseudo command rows"]')?.textContent).toContain("name = 'Ada'");
		presentation = { ...presentation, preferences: { ...presentation.preferences, view: "raw" } };
		await render(); await menu();
		const split = [...document.querySelectorAll('[role="menuitemcheckbox"]')].find(item => item.textContent === "Original/Pseudo split")!;
		expect(split.getAttribute("aria-disabled")).toBe("true");
		expect(document.body.textContent).toContain("Split is available in Pseudo.");
	});

	it("shows observed setters, skipped rows and leaf failures within a successful row", async () => {
		await render();
		const assignment = element.querySelector('[data-shell-row="assignment"]')!;
		expect(assignment.textContent).toContain("name = Ada (global)");
		expect(assignment.textContent).toContain("Retained value; original length 30 bytes");
		const pipeline = element.querySelector('[data-shell-row="pipeline"]')!;
		expect(pipeline.textContent).toContain("Done");
		expect(pipeline.textContent).toContain("Failed: false");
		expect(element.querySelector('[data-shell-row="skipped"]')?.textContent).toContain("Skipped");
		expect(element.querySelector('[data-shell-row="skipped"]')?.textContent).not.toContain("Done");
	});

	it("marks each failed execution once even when several source segments carry its state", async () => {
		presentation.rows[1]!.segments.push({ text: " argument", state: "fail", executionNode: "0:0:3" });
		await render();
		expect(element.querySelector('[data-shell-row="pipeline"]')?.querySelectorAll(".shell-segment-failure")).toHaveLength(1);
	});

	it("allows local detail inspection in a read-only view without owning-host actions", async () => {
		await render({ disabled: true });
		await act(async () => element.querySelector<HTMLElement>('[data-shell-row="pipeline"]')!.click());
		expect(element.querySelector("details[open]")?.textContent).toContain("The pipeline completed successfully.");
		expect(onAction).not.toHaveBeenCalled();
	});

	it("does not quote an unrelated caller-source slice when omp used a shell prefix", async () => {
		presentation.preferences.selectedNode = "0:0:1";
		presentation.rows[0]!.detail = "unset -v FIXTURE\\nprintf fixture";
		await render({ command: "VALUE='a different caller source'" });
		const details = element.querySelector("details[open]")!;
		expect(details.textContent).toContain("unset -v FIXTURE");
		expect(details.textContent).not.toContain("Original source");
	});

	it("selects opaque node keys and exposes engine details and expansion to the keyboard", async () => {
		await render({ command: "name='Ada'\nfalse | true" });
		const row = element.querySelector<HTMLElement>('[data-shell-row="pipeline"]')!;
		await act(async () => row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
		expect(onAction).toHaveBeenLastCalledWith("select:0:0:2");
		presentation = { ...presentation, preferences: { ...presentation.preferences, selectedNode: "0:0:2" } };
		await render();
		expect(element.querySelector("details[open]")?.textContent).toContain("The pipeline completed successfully.");
		expect(element.querySelector("details[open]")?.textContent).toContain("The command redirects output to a file.");
		expect(element.querySelector("details[open]")?.textContent).toContain("Exit code 1");
		await click("Expand command"); expect(onAction).toHaveBeenLastCalledWith("expand:0:0:2");
		const first = element.querySelector<HTMLElement>('[data-shell-row="assignment"]')!;
		await act(async () => { first.focus(); first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); });
		expect(document.activeElement?.getAttribute("data-shell-row")).toBe("pipeline");
		expect(element.querySelectorAll('[data-shell-row][tabindex="0"]')).toHaveLength(1);
	});

	it("reaches every distinct command within one row without token Tab stops", async () => {
		await render();
		const row = element.querySelector<HTMLElement>('[data-shell-row="pipeline"]')!;
		await act(async () => { row.focus(); row.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })); });
		expect(row.getAttribute("aria-label")).toContain("Command 2 of 3: false");
		await act(async () => row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
		expect(onAction).toHaveBeenLastCalledWith("select:0:0:3");
		await act(async () => row.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })));
		await act(async () => row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
		expect(onAction).toHaveBeenLastCalledWith("select:0:0:4");
		expect(row.querySelectorAll("[tabindex]")).toHaveLength(0);
		expect(element.querySelectorAll('[data-shell-row][tabindex="0"]')).toHaveLength(1);
	});

	it("preserves text dragging without selecting a native command", async () => {
		await render();
		const row = element.querySelector<HTMLElement>('[data-shell-row="pipeline"]')!;
		const range = document.createRange(); range.selectNodeContents(row.querySelector("code")!);
		window.getSelection()!.addRange(range);
		await act(async () => row.querySelector<HTMLElement>("code span")!.click());
		expect(onAction).not.toHaveBeenCalled();
		window.getSelection()!.removeAllRanges();
		await act(async () => row.querySelector<HTMLElement>("code span")!.click());
		expect(onAction).toHaveBeenLastCalledWith("select:0:0:3");
	});

	it("quotes original source once and retains additional native details", async () => {
		const command = "name='Ada'";
		presentation.preferences.selectedNode = "0:0:1";
		presentation.rows[0]!.range = [0, command.length];
		presentation.rows[0]!.detail = command;
		await render({ command });
		expect(element.querySelector("details[open]")?.textContent).toContain("Original source");
		expect(element.querySelector("details[open]")?.textContent).not.toContain("Command details");
		presentation = { ...presentation, rows: [{ ...presentation.rows[0]!, detail: command + "\nExit code 0" }, ...presentation.rows.slice(1)] };
		await render({ command });
		const details = element.querySelector("details[open]")!;
		expect(details.textContent?.split(command)).toHaveLength(2);
		expect(details.textContent).toContain("Command detailsExit code 0");
	});

	it("copies the exact supplied source and never reconstructs it from Pseudo", async () => {
		const source = "  name='Ada'\r\nprintf '%s\\n' \"$name\"\n";
		await render({ command: source }); await click("Copy command");
		expect(writeText).toHaveBeenCalledExactlyOnceWith(source);
		expect(element.textContent).toContain("Command copied.");
		await render();
		const copy = [...element.querySelectorAll("button")].find(button => button.textContent === "Copy command")!;
		expect(copy.disabled).toBe(true); await act(async () => copy.click());
		expect(writeText).toHaveBeenCalledTimes(1);
	});

	it("pages command rows and details without exceeding their mounted entry budgets", async () => {
		presentation.rows = Array.from({ length: 401 }, (_, index) => ({ id: `r-${index}`, node: `0:0:${index}`, depth: 0, segments: [{ text: `row ${index}` }], effects: [] }));
		presentation.rows[0]!.annotations = Array.from({ length: 101 }, (_, index) => ({ name: `v${index}`, value: `${index}` }));
		presentation.preferences.selectedNode = "0:0:0";
		await render();
		expect(element.querySelectorAll("[data-shell-row]")).toHaveLength(12);
		await click("Show more command rows");
		expect(element.querySelectorAll("[data-shell-row]")).toHaveLength(200);
		expect(element.querySelectorAll(".shell-details dl > div")).toHaveLength(50);
		await click("Next command rows");
		expect(element.querySelectorAll("[data-shell-row]")).toHaveLength(200);
		expect(element.querySelector('[data-shell-row="r-200"]')).not.toBeNull();
		expect(element.querySelector('[data-shell-row="r-0"]')).toBeNull();
		await click("Next details");
		expect(element.querySelectorAll(".shell-details dl > div")).toHaveLength(50);
		expect(element.querySelector(".shell-details dl")?.textContent).toContain("v50");
	});

	it("keeps split pagination at 200 mounted rows across both panes", async () => {
		presentation.preferences.split = true;
		presentation.rows = Array.from({ length: 201 }, (_, index) => ({ id: `pseudo-${index}`, depth: 0, segments: [{ text: `pseudo ${index}` }], effects: [] }));
		presentation.original = Array.from({ length: 201 }, (_, index) => ({ id: `raw-${index}`, depth: 0, segments: [{ text: `raw ${index}` }], effects: [] }));
		await render();
		await click("Show more command rows");
		expect(element.querySelectorAll("[data-shell-row]")).toHaveLength(200);
		await click("Next command rows");
		expect(element.querySelectorAll("[data-shell-row]")).toHaveLength(200);
		await click("Next command rows");
		expect(element.querySelectorAll("[data-shell-row]")).toHaveLength(2);
		await click("Previous command rows");
		expect(element.querySelectorAll("[data-shell-row]")).toHaveLength(200);
	});

	it("bounds initial output and allows reading the complete retained output", async () => {
		presentation.output = Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n");
		await render();
		expect(element.querySelector(".shell-output pre")?.textContent).not.toContain("line 39");
		await click("Show 20 more lines");
		expect(element.querySelector(".shell-output pre")?.textContent).toContain("line 39");
	});
	it("keeps unlocated setter values inspectable without inventing a native selection key", async () => {
		const value = "observed ".repeat(80);
		presentation.rows = [{ id: "variable-setters-unlocated", depth: 0, role: "document", segments: [{ text: "Observed setters, source location unavailable" }], effects: [], annotations: [{ name: "dynamic", value }] }];
		await render();
		const row = element.querySelector<HTMLElement>("[data-shell-row]")!;
		await act(async () => row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
		expect(onAction).not.toHaveBeenCalled();
		expect(element.querySelector("details[open]")?.textContent).toContain("dynamic");
		await click("Show retained value");
		expect(element.querySelector("details[open]")?.textContent).toContain(value);
	});
});

describe("explicit replay", () => {
	it("never starts playback on mount or disclosure and sends bounded replay actions", async () => {
		await render({ showOutput: false });
		expect(element.querySelector('[aria-label="Replay controls"]')).toBeNull();
		expect(onAction).not.toHaveBeenCalled();
		await click("Replay"); expect(onAction).not.toHaveBeenCalled();
		expect(element.querySelector('[role="slider"]')?.getAttribute("aria-valuetext")).toContain("Event 3 of 3");
		await click("Previous event"); expect(onAction).toHaveBeenLastCalledWith("seek:2");
		await click("Reset"); expect(onAction).toHaveBeenLastCalledWith("reset");
		await click("Play"); expect(onAction).toHaveBeenLastCalledWith("play");
		await click("2x"); expect(onAction).toHaveBeenLastCalledWith("speed:2");
		presentation = { ...presentation, preferences: { ...presentation.preferences, playing: true, cursor: 1 }, timeline: { ...presentation.timeline, cursor: 1 } };
		await render({ showOutput: false });
		await click("Pause"); expect(onAction).toHaveBeenLastCalledWith("pause");
		await click("Next event"); expect(onAction).toHaveBeenLastCalledWith("step");
		await click("Latest"); expect(onAction).toHaveBeenLastCalledWith("live");
	});

	it("seeks through the labelled slider without inventing a completed tool state", async () => {
		presentation.preferences.cursor = 1; presentation.timeline.cursor = 1;
		const [firstRow] = presentation.rows;
		if (!firstRow) throw new Error("Expected first shell row");
		firstRow.state = "pending";
		await render({ props: { presentation, inspector: true } });
		const slider = element.querySelector<HTMLElement>('[role="slider"]')!;
		vi.useFakeTimers();
		await act(async () => {
			slider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
		});
		await act(async () => { vi.advanceTimersByTime(80); });
		expect(onAction).toHaveBeenLastCalledWith("seek:2");
		expect(element.querySelector('[data-shell-row="assignment"]')?.textContent).toContain("Pending");
		expect(element.textContent).toContain("Viewing replay");
		expect(element.textContent).not.toContain("Command finished");
	});

	it("only adds retained replay output while held and switches locally to ordinary output", async () => {
		await render({ showOutput: false });
		expect(element.querySelector(".shell-output")).toBeNull();
		await click("Replay");
		presentation = { ...presentation, output: "Retained earlier output", preferences: { ...presentation.preferences, cursor: 1 }, timeline: { ...presentation.timeline, cursor: 1 } };
		await render({ showOutput: false });
		expect(element.querySelector('[aria-label="Replay output"]')?.textContent).toContain("Retained earlier output");
		const actions = onAction.mock.calls.length;
		await click("Original output");
		expect(onAction).toHaveBeenCalledTimes(actions);
		expect(element.querySelector(".shell-output")).toBeNull();
		expect(element.textContent).toContain("The command's ordinary output remains below.");
		expect(element.querySelector('[aria-label="Output scope"]')).toBeNull();
		await click("Close replay");
		expect(onAction.mock.calls.slice(-2)).toEqual([["pause"], ["live"]]);
		expect(document.activeElement?.textContent).toBe("Replay");
	});

	it("explains trimmed and empty history without offering playback for an empty trace", async () => {
		presentation.timeline = { length: 0, cursor: 0, elapsedNs: 0, durationNs: 0, trimmed: true };
		await render({ props: { presentation, inspector: true } });
		expect(element.textContent).toContain("Earlier replay events were omitted. Only retained history is available.");
		expect(element.textContent).toContain("Replay is unavailable for this trace.");
		expect(element.querySelector('[role="slider"]')).toBeNull();
		expect([...element.querySelectorAll("button")].some(button => button.textContent === "Play")).toBe(false);
		expect(onAction).not.toHaveBeenCalled();
	});

	it("pauses on document hiding and card disposal without starting a timer", async () => {
		await render({ props: { presentation, inspector: true } });
		expect(onAction).not.toHaveBeenCalled();
		vi.spyOn(document, "hidden", "get").mockReturnValue(true);
		await act(async () => document.dispatchEvent(new Event("visibilitychange")));
		expect(onAction).toHaveBeenLastCalledWith("pause");
		onAction.mockClear();
		await act(async () => root.render(null));
		expect(onAction).toHaveBeenCalledExactlyOnceWith("pause");
	});
	it("does not pause on ordinary frames when the parent callback identity changes", async () => {
		const nextAction = vi.fn();
		await render({ props: { presentation, inspector: true } });
		presentation = { ...presentation, output: "An ordinary output update" };
		await render({ props: { presentation, inspector: true }, onAction: nextAction });
		expect(onAction).not.toHaveBeenCalled(); expect(nextAction).not.toHaveBeenCalled();
		await act(async () => root.render(null));
		expect(onAction).not.toHaveBeenCalled();
		expect(nextAction).toHaveBeenCalledExactlyOnceWith("pause");
	});
	it("announces only acknowledged explicit replay navigation", async () => {
		await render({ props: { presentation, inspector: true } });
		const live = () => element.querySelector('[aria-live="polite"]')!.textContent;
		expect(live()).toBe("");
		await click("Previous event");
		expect(live()).toBe("");
		presentation = { ...presentation, preferences: { ...presentation.preferences, cursor: 2 }, timeline: { ...presentation.timeline, cursor: 2 } };
		await render({ props: { presentation, inspector: true } });
		expect(live()).toContain("Event 2 of 3");
		const acknowledged = live();
		presentation = { ...presentation, preferences: { ...presentation.preferences, playing: true, cursor: 3 }, timeline: { ...presentation.timeline, cursor: 3 } };
		await render({ props: { presentation, inspector: true } });
		expect(live()).toBe(acknowledged);
		await click("Latest");
		presentation = { ...presentation, preferences: { ...presentation.preferences, playing: false, cursor: undefined } };
		await render({ props: { presentation, inspector: true } });
		expect(live()).toContain("(Latest)");
	});

	it("coalesces slider input and cancels queued seeks when replay closes", async () => {
		await render(); await click("Replay");
		vi.useFakeTimers();
		const slider = element.querySelector<HTMLElement>('[role="slider"]')!;
		for (const key of ["Home", "ArrowRight", "ArrowRight"]) await act(async () => {
			slider.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
		});
		expect(onAction).not.toHaveBeenCalled();
		expect(slider.getAttribute("aria-valuenow")).toBe("2");
		await act(async () => { vi.advanceTimersByTime(80); });
		expect(onAction).toHaveBeenCalledExactlyOnceWith("seek:2");
		expect(element.querySelector('[aria-live="polite"]')?.textContent).toBe("");
		await act(async () => {
			slider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
		});
		onAction.mockClear();
		await click("Close replay");
		await act(async () => { vi.advanceTimersByTime(80); });
		expect(onAction.mock.calls).toEqual([["pause"], ["live"]]);
	});

	it("flushes the latest slider position before Play without a delayed seek pausing it", async () => {
		await render({ props: { presentation, inspector: true } });
		vi.useFakeTimers();
		const slider = element.querySelector<HTMLElement>('[role="slider"]')!;
		for (const key of ["Home", "ArrowRight"]) await act(async () => {
			slider.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
		});
		await click("Play");
		expect(onAction.mock.calls).toEqual([["seek:1"], ["play"]]);
		expect(slider.getAttribute("aria-valuenow")).toBe("3");
		await act(async () => { vi.advanceTimersByTime(80); });
		expect(onAction.mock.calls).toEqual([["seek:1"], ["play"]]);
	});
});

describe("generic shell consumer", () => {
	it("renders inspector controls lazily and disables every owning-host action in read-only mode", async () => {
		const send = vi.fn();
		const context: NodeContext = { sf: "surface", readOnly: true, send, keys: vi.fn(), render: () => null };
		await act(async () => root.render(createElement(TooltipProvider, { children: createElement(NodeView, { node: { id: "shell", k: "shell", p: { presentation, inspector: true } }, context }) })));
		expect(element.querySelector('[aria-label="Replay controls"]')).not.toBeNull();
		expect(element.querySelector('[role="slider"]')?.hasAttribute("data-disabled")).toBe(true);
		for (const label of ["Raw", "Play", "Reset", "Latest", "2x"]) {
			const button = [...element.querySelectorAll("button")].find(button => button.textContent === label)!;
			expect(button.disabled).toBe(true); await act(async () => button.click());
		}
		await act(async () => element.querySelector<HTMLElement>("[data-shell-row]")!.click());
		await act(async () => root.render(null));
		expect(send).not.toHaveBeenCalled();
	});

	it("dispatches canonical shell-viz actions to the actual generic shell node", async () => {
		const send = vi.fn();
		const context: NodeContext = { sf: "surface", readOnly: false, send, keys: vi.fn(), render: () => null };
		await act(async () => root.render(createElement(TooltipProvider, { children: createElement(NodeView, { node: { id: "exact-shell", k: "shell", p: { presentation } }, context }) })));
		await click("Raw");
		expect(send).toHaveBeenCalledExactlyOnceWith({ ev: "action", sf: "surface", id: "exact-shell", act: "shell-viz", value: "view:raw" });
	});

	it("keeps malformed data readable with no controls or actions", async () => {
		const props = { presentation: { rows: [{ segments: [{ text: "Malformed" }] }] }, inspector: true } as unknown as TspShellProps;
		await render({ props, command: "original source" });
		expect(element.textContent).toContain("Shell visualization is unavailable for this data.");
		expect(element.textContent).toContain("original source");
		expect(element.querySelector("button,input")).toBeNull();
		await act(async () => root.render(null));
		expect(onAction).not.toHaveBeenCalled();
	});
	it("shows the sanitized generic shell node as an unavailable display without actions", async () => {
		const send = vi.fn();
		const context: NodeContext = { sf: "surface", readOnly: false, send, keys: vi.fn(), render: () => null };
		await act(async () => root.render(createElement(NodeView, { node: { id: "sanitized-shell", k: "shell" }, context })));
		expect(element.textContent).toContain("Shell visualization is unavailable for this data.");
		expect(element.querySelector("button,input,[data-shell-row]")).toBeNull();
		await act(async () => root.render(null));
		expect(send).not.toHaveBeenCalled();
	});
	it("refuses an oversized row before mounting controls or sending cleanup actions", async () => {
		const [firstRow] = presentation.rows;
		if (!firstRow) throw new Error("Expected first shell row");
		firstRow.segments = [{ text: "x".repeat(64 * 1024 + 1) }];
		await render({ props: { presentation, inspector: true } });
		expect(element.textContent).toContain("Shell visualization is unavailable for this data.");
		expect(element.querySelector("button,input,[data-shell-row]")).toBeNull();
		await act(async () => root.render(null));
		expect(onAction).not.toHaveBeenCalled();
	});

	it("follows omp's step keys, keeps Replay on live step cards, and hides Replay on Jobs step shells", async () => {
		presentation.rows = [{
			id: "step-row", node: "ast:pipe", depth: 0, effects: [],
			segments: [
				{ text: "step1", node: "ast:1", executionNode: "exec:1" },
				{ text: " | " },
				{ text: "step2", node: "ast:2", executionNode: "exec:2" },
				{ text: " [flags]", node: "chip:1", executionNode: "exec:2", expanded: "-la" },
			],
		}];
		await render({ props: { presentation, steps: true, focus: ["exec:2"] } });
		expect(element.querySelector(".shell-details")).toBeNull();
		expect([...element.querySelectorAll("button")].some(button => button.textContent === "Replay")).toBe(true);
		// The focused step's segments are highlighted, including its expandable chip.
		expect([...element.querySelectorAll('[data-step-focus="true"]')].map(node => node.textContent)).toEqual(["step2", " [flags]"]);

		// A segment without its own node belongs to the row's step (`executionNode ?? node ?? row.node`).
		const row = element.querySelector<HTMLElement>("[data-shell-row='step-row']")!;
		const separator = [...row.querySelectorAll<HTMLElement>("code > span")].find(node => node.textContent === " | ")!;
		await act(async () => separator.click());
		expect(onAction).toHaveBeenLastCalledWith("select:ast:pipe");
		expect(onAction).toHaveBeenCalledTimes(1);

		// The arrow keys move through the targets in segment order, and Enter or Space sends the one in focus: steps
		// send `select:`, and the chip sends only `expand:`.
		const key = (name: string) => act(async () => { row.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
		await key("ArrowRight"); await key("ArrowRight");
		expect(element.querySelector('[data-keyboard-target="true"]')?.textContent).toBe("step2");
		await key("Enter");
		expect(onAction).toHaveBeenLastCalledWith("select:exec:2");
		await key("ArrowRight");
		expect(element.querySelector('[data-keyboard-target="true"]')?.textContent).toBe(" [flags]");
		await key(" ");
		expect(onAction).toHaveBeenLastCalledWith("expand:chip:1");
		await key("ArrowLeft"); await key("ArrowLeft"); await key("ArrowLeft"); await key("Enter");
		expect(onAction).toHaveBeenLastCalledWith("select:exec:1");

		const chip = [...row.querySelectorAll<HTMLElement>("[role='button']")].find(node => node.textContent === " [flags]")!;
		await act(async () => chip.click());
		expect(onAction).toHaveBeenLastCalledWith("expand:chip:1");
		// Hovering the chip highlights every segment of its step (a pointer entering from outside the window).
		await act(async () => { chip.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: null })); });
		expect([...element.querySelectorAll('[data-step-hover="true"]')].map(node => node.textContent)).toEqual(["step2", " [flags]"]);

		// Jobs step shells render through NodeView with Replay disabled and never emit unmount pause actions.
		const send = vi.fn();
		const context: NodeContext = { sf: "surface", role: "omp.overlay.jobs", readOnly: false, send, keys: vi.fn(), render: () => null };
		await act(async () => root.render(createElement(TooltipProvider, { children: createElement(NodeView, { node: { id: "jobs-shell", k: "shell", p: { role: "omp.jobs.command", presentation, steps: true } }, context }) })));
		expect([...element.querySelectorAll("button")].some(button => button.textContent === "Replay")).toBe(false);
		await act(async () => root.render(null));
		expect(send).not.toHaveBeenCalled();
	});
});

describe("upstream shell-viz alignment", () => {
	it("renders left-aligned rows with nesting indent, trailing meta, bracketed annotations, and effect glyphs", async () => {
		presentation.rows = [
			{
				id: "nested",
				node: "0:0:9",
				depth: 2,
				state: "fail",
				meta: "1.4s exit 2",
				segments: [
					{ text: "rm", style: "cmd" },
					{ text: " -rf", style: "flag" },
				],
				annotations: [
					{ name: "dir", value: "build" },
					{ name: "count", value: "3" },
				],
				effects: [{ kind: "destructive", glyph: "!", label: "Deletes files", why: "Removes directory recursively." }],
			},
		];
		await render();
		const row = element.querySelector<HTMLElement>('[data-shell-row="nested"]')!;
		expect(row.style.getPropertyValue("--shell-depth")).toBe("2");
		expect(row.querySelector(".shell-status")).toBeNull();
		expect(row.firstElementChild?.className).toBe("shell-row-main");
		expect(row.querySelector('[data-syntax="operator"]')?.textContent).toBe(" -rf");

		const trailing = row.querySelector(".shell-row-trailing")!;
		expect(trailing).not.toBeNull();
		const meta = trailing.querySelector(".shell-row-meta")!;
		expect(meta.textContent).toBe("1.4s exit 2");
		expect(meta.getAttribute("data-state")).toBe("fail");
		const annotations = trailing.querySelector(".shell-annotations")!;
		expect(annotations.textContent).toBe("‹ dir = build · count = 3 ›");
		const effect = trailing.querySelector(".shell-effect-glyph")!;
		expect(effect.getAttribute("title")).toBe("Removes directory recursively.");
		expect(effect.textContent).toContain("!");
		expect(trailing.querySelector(".shell-marker")?.getAttribute("data-marker")).toBe("fail");
		expect(trailing.querySelector(".shell-marker")?.textContent).toContain("×");
		expect(trailing.querySelector(".shell-effects")?.hasAttribute("data-muted")).toBe(false);
	});

	it("shows ▶ for active running rows, dims effect glyphs on inactive rows, and shows ◀ for selected rows", async () => {
		presentation.running = true;
		presentation.preferences.selectedNode = "0:0:2";
		presentation.rows = [
			{
				id: "running",
				node: "0:0:1",
				depth: 0,
				active: true,
				state: "running",
				segments: [{ text: "sleep 1", active: true }],
				effects: [{ kind: "background", glyph: "&", label: "Background", why: "Runs asynchronously." }],
			},
			{
				id: "waiting",
				node: "0:0:2",
				depth: 0,
				active: false,
				state: "ok",
				segments: [{ text: "echo done" }],
				effects: [{ kind: "write", glyph: "W", label: "Writes", why: "Writes output." }],
			},
			{
				id: "compound-head",
				node: "0:0:3",
				role: "head",
				depth: 0,
				active: false,
				state: "fail",
				segments: [{ text: "if true; then" }],
				effects: [],
			},
			{
				id: "skipped-row",
				node: "0:0:4",
				depth: 1,
				active: false,
				state: "skipped",
				segments: [{ text: "echo skip" }],
				effects: [],
			},
		];
		await render();
		const running = element.querySelector('[data-shell-row="running"]')!;
		expect(running.querySelector(".shell-marker")?.getAttribute("data-marker")).toBe("running");
		expect(running.querySelector(".shell-marker")?.textContent).toContain("▶");
		expect(running.querySelector(".shell-effects")?.hasAttribute("data-muted")).toBe(false);

		const waiting = element.querySelector('[data-shell-row="waiting"]')!;
		expect(waiting.hasAttribute("data-inactive")).toBe(true);
		expect(waiting.querySelector(".shell-effects")?.hasAttribute("data-muted")).toBe(true);
		expect(waiting.querySelector(".shell-annotations")).toBeNull();
		expect(waiting.querySelector(".shell-marker")?.getAttribute("data-marker")).toBe("selected");
		expect(waiting.querySelector(".shell-marker")?.textContent).toContain("◀");

		const head = element.querySelector('[data-shell-row="compound-head"]')!;
		expect(head.querySelector(".shell-marker")).toBeNull();

		const skipped = element.querySelector('[data-shell-row="skipped-row"]')!;
		expect(skipped.querySelector("code > span")?.hasAttribute("data-inactive")).toBe(true);
		expect(element.querySelector(".shell-pane")).not.toBeNull();
	});
});

