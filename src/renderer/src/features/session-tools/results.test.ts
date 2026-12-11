import { describe, expect, it } from "vitest";
import { placeResults, presentLines } from "./results";

const PANEL = [
	"╭─ Context Usage ─────────────────────────────╮",
	"│                                             │",
	"│ ⛁ ⛁ ⛶ ⛶   Claude Opus 5.5 (1m context)      │",
	"│ ⛶ ⛶ ⛝ ⛝   31K/1m tokens (3.1%)              │",
	"│                                             │",
	"│ ⎋ to close                                  │",
	"╰─────────────────────────────────────────────╯",
];

describe("presentLines", () => {
	it("unboxes a report panel, keeps its title and grid, drops the close hint", () => {
		expect(presentLines(PANEL)).toEqual(["Context Usage", "", "⛁ ⛁ ⛶ ⛶   Claude Opus 5.5 (1m context)", "⛶ ⛶ ⛝ ⛝   31K/1m tokens (3.1%)"]);
	});

	it("removes only omp 18.16 execution status rules from the presented output", () => {
		expect(presentLines([
			"─── ⣾ Running… (⎋ to cancel) ──────────────────",
			"─── exit 1 ───────────────────────────────────",
			"─── exit -1 ─",
			"─── cancelled ────────────────────────────────",
			"the output contains --- dashes and ─── rules",
			"--- exit 1 ---",
			"── exit 1 ───",
			"─── exit 1 ─── more output",
			"─── exit 1: expected failure ───",
			"─── Running… (⎋ to cancel) ───",
			"─── ⣾ Running tests… (⎋ to cancel) ───",
			"──── ⣾ Running… (⎋ to cancel) ───",
			"───  ⣾ Running… (⎋ to cancel) ───",
			"─── ⣾ Running… (⎋ to cancel)  ───",
			"─── ⣾ Running… (⎋ to cancel)",
			"─── exit 1",
			"─── ⠋ Running… (⎋ to cancel) ───",
		])).toEqual([
			"the output contains --- dashes and ─── rules",
			"--- exit 1 ---",
			"── exit 1 ───",
			"─── exit 1 ─── more output",
			"─── exit 1: expected failure ───",
			"─── Running… (⎋ to cancel) ───",
			"─── ⣾ Running tests… (⎋ to cancel) ───",
			"──── ⣾ Running… (⎋ to cancel) ───",
			"───  ⣾ Running… (⎋ to cancel) ───",
			"─── ⣾ Running… (⎋ to cancel)  ───",
			"─── ⣾ Running… (⎋ to cancel)",
			"─── exit 1",
			"─── ⠋ Running… (⎋ to cancel) ───",
		]);
	});

	it.each(["⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷"])("removes the execution loader rule with Unicode status frame %s", frame => {
		expect(presentLines([`─── ${frame} Running… (⎋ to cancel) ───`, "command output"])).toEqual(["command output"]);
	});
});

describe("placeResults", () => {
	const result = (anchor: string | null, room: string | null = "s1") => ({ anchor, room });

	it("anchors after the entry, at the top for an empty chat, at the end when the entry left the branch", () => {
		const placed = placeResults(["a", "b", "c"], 0, [result("b"), result(null), result("gone")], "s1");
		expect(placed.after.get("b")).toEqual([result("b")]);
		expect(placed.top).toEqual([result(null)]);
		expect(placed.end).toEqual([result("gone")]);
	});

	it("hides results above the rendered window and from another omp session", () => {
		const placed = placeResults(["a", "b", "c"], 2, [result("a"), result(null), result("c", "s0")], "s1");
		expect(placed.after.size + placed.top.length + placed.end.length).toBe(0);
	});
});
