import { describe, expect, it } from "vitest";
import type { TspNode } from "../tsp";
import type { TspHostSnapshot } from "../tsp-host";
import { commandOutcome, commandOutcomeSpec } from "./command-result";

const toast = (text: string): TspNode => ({ id: "toast", k: "toast", p: { role: "omp.toast.status", text } });
function snapshot(sequence: number, nodes: TspNode[]): TspHostSnapshot {
	return { hostId: "host", generation: 1, epoch: 1, revision: sequence, negotiated: true, lifecycle: "live", documentGeneration: 1, failure: null,
		availability: { available: true, reason: null }, surfaces: [{ open: { id: "s:1", mode: "inline" }, sequence, closed: false, suspended: false, focus: null, settled: [], documentGeneration: 1, document: { id: "s:1", k: "col", c: nodes } }] };
}
const spec = commandOutcomeSpec("/rename example")!;
describe("commandOutcome", () => {
	it("ignores unchanged feedback even when unrelated document frames advance", () => {
		const node = toast('Session renamed to "old".');
		expect(commandOutcome(snapshot(2, [node]), snapshot(3, [structuredClone(node)]), spec)).toBeNull();
	});
	it("requires a sequence after submission and accepts a reused toast with changed text", () => {
		const before = snapshot(2, [toast('Session renamed to "old".')]);
		expect(commandOutcome(before, snapshot(2, [toast('Session renamed to "example".')]), spec)).toBeNull();
		expect(commandOutcome(before, snapshot(3, [toast('Session renamed to "example".')]), spec)).toMatchObject({ status: "success", lines: ['Session renamed to "example".'] });
	});
	it.each(["hostId", "generation", "epoch", "lifecycle"] as const)("rejects an invalidated %s scope", field => {
		const after = snapshot(3, [toast('Session renamed to "example".')]);
		Object.assign(after, { [field]: field === "hostId" ? "other" : field === "lifecycle" ? "exited" : 2 });
		expect(commandOutcome(snapshot(2, []), after, spec)).toBeNull();
	});
	it("ignores another command's error and preserves the current command's multiline failure", () => {
		const error: TspNode = { id: "error", k: "row", p: { role: "omp.notice.error" }, c: [{ id: "text", k: "text", p: { spans: [{ t: "Compaction failed: provider refused\nKeep the context." }] } }] };
		expect(commandOutcome(snapshot(2, []), snapshot(3, [error]), spec)).toBeNull();
		expect(commandOutcome(snapshot(2, []), snapshot(3, [error]), commandOutcomeSpec("/compact")!)).toMatchObject({ status: "error", lines: ["Compaction failed: provider refused", "Keep the context."] });
	});
	it("requires a settled completed summary and ignores its presentation-only updates", () => {
		const section: TspNode = { id: "compact", k: "section", p: { role: "omp.compaction", head: [{ t: "Soft-compacted" }] }, c: [{ id: "summary", k: "md", p: { key: "summary", text: "The summary." } }] };
		const pending = snapshot(3, [section]);
		expect(commandOutcome(snapshot(2, []), pending, commandOutcomeSpec("/compact")!)).toBeNull();
		const done = snapshot(4, [section]); done.surfaces[0]!.settled = ["compact"];
		expect(commandOutcome(pending, done, commandOutcomeSpec("/compact")!)).toMatchObject({ status: "success", lines: [], nodes: [{ id: "compact" }] });
		const restyled = structuredClone(done); restyled.surfaces[0]!.sequence++;
		const next = restyled.surfaces[0]!.document.c![0]!;
		next.p = { ...next.p, collapsed: true, head: [{ t: "Soft-compacted", s: "dim" }] };
		next.c = [{ id: "different-child", k: "md", p: { key: "summary", text: "The summary." } }];
		expect(commandOutcome(done, restyled, commandOutcomeSpec("/compact")!)).toBeNull();
		const empty = snapshot(4, [{ ...section, c: [] }]); empty.surfaces[0]!.settled = ["compact"];
		expect(commandOutcome(snapshot(2, []), empty, commandOutcomeSpec("/compact")!)).toBeNull();
	});
	it("does not treat toast TTL or style changes as new output", () => {
		const before = snapshot(2, [toast('Session renamed to "old".')]);
		const node = toast('Session renamed to "old".'); node.p = { ...node.p, ttl: 1200, tone: "warning" };
		expect(commandOutcome(before, snapshot(3, [node]), spec)).toBeNull();
	});
	it.each([["/handoff", "Handoff cancelled"], ["/compact", "Compaction cancelled"]])("never turns %s cancellation into success", (line, message) => {
		expect(commandOutcome(snapshot(2, []), snapshot(3, [toast(message!)]), commandOutcomeSpec(line!)!)).toMatchObject({ status: "cancelled" });
	});
	it("binds jobs-kill success and failure to the requested job", () => {
		const kill = commandOutcomeSpec("/jobs kill fixture-job")!;
		expect(commandOutcome(snapshot(2, []), snapshot(3, [toast("Cancelled background job unrelated-job.")]), kill)).toBeNull();
		expect(commandOutcome(snapshot(2, []), snapshot(3, [toast('No running background job with id "unrelated-job".')]), kill)).toBeNull();
		expect(commandOutcome(snapshot(2, []), snapshot(3, [toast("Cancelled background job fixture-job.")]), kill)).toMatchObject({ status: "success" });
	});
	it("selects one matching feedback item so another message remains available to notices", () => {
		const first = toast('Session renamed to "first".');
		const second = { ...toast('Session renamed to "second".'), id: "second" };
		expect(commandOutcome(snapshot(2, []), snapshot(3, [first, second]), spec)).toMatchObject({
			lines: ['Session renamed to "first".'], nodes: [{ id: "toast" }],
		});
		expect(commandOutcome(snapshot(2, []), snapshot(3, [first, second]), spec)?.nodes).toHaveLength(1);
	});
	it("allows quiet jobs-kill success only after 1.5 seconds with an available editor", () => {
		const before = snapshot(2, []); const after = snapshot(2, []); const quiet = commandOutcomeSpec("/jobs kill job")!;
		expect(commandOutcome(before, after, { ...quiet, elapsedMs: 1499 })).toBeNull();
		expect(commandOutcome(before, after, { ...quiet, elapsedMs: 1500 })).toEqual({ status: "success", lines: [], nodes: [] });
		after.availability.available = false;
		expect(commandOutcome(before, after, { ...quiet, elapsedMs: 2000 })).toBeNull();
	});
	it("does not infer success from an unrelated toast or claim ordinary jobs output", () => {
		expect(commandOutcome(snapshot(2, []), snapshot(3, [toast("Another guest joined")]), spec)).toBeNull();
		expect(commandOutcomeSpec("/jobs")).toBeNull();
	});
	describe("a handoff's restating toast", () => {
		const handoff = commandOutcomeSpec("/handoff")!;
		const section: TspNode = { id: "handoff", k: "section", p: { role: "omp.compaction", head: [{ t: "Handed-off" }] }, c: [{ id: "summary", k: "md", p: { key: "summary", text: "# Handoff" } }] };
		const settled = (sequence: number, nodes: TspNode[]) => { const value = snapshot(sequence, nodes); value.surfaces[0]!.settled = ["handoff"]; return value; };
		const compacted = { ...toast("Session compacted 2 times"), id: "compacted" };
		it("is delivered with the settled handoff while other toasts stay for notices", () => {
			const other = { ...toast("Another guest joined"), id: "other" };
			expect(commandOutcome(snapshot(2, []), settled(3, [section, compacted, other]), handoff)).toEqual({
				status: "success", lines: [], nodes: [{ sf: "s:1", id: "handoff", text: "Handed-off\n# Handoff" }, { sf: "s:1", id: "compacted", text: "Session compacted 2 times" }],
			});
		});
		it("is never consumed by a cancellation or a failure, even beside a settled section", () => {
			for (const [message, status] of [["Handoff cancelled", "cancelled"], ["Handoff failed: provider refused", "error"]] as const) {
				const outcome = commandOutcome(snapshot(2, []), settled(3, [section, toast(message), compacted]), handoff);
				expect(outcome).toMatchObject({ status, lines: [message] });
				expect(outcome?.nodes.map(node => node.id)).toEqual(["toast"]);
			}
		});
		it("stays a notice when it arrives after the outcome", () => {
			const done = settled(3, [section]);
			expect(commandOutcome(snapshot(2, []), done, handoff)?.nodes.map(node => node.id)).toEqual(["handoff"]);
			expect(commandOutcome(done, settled(4, [section, compacted]), handoff)).toBeNull();
		});
	});
	describe("omp 19.5 compaction wording", () => {
		const settledSection = (id: string, head: string, sequence = 3, extra: TspNode[] = []) => {
			const section: TspNode = { id, k: "section", p: { role: "omp.compaction", head: [{ t: head }, { t: " · 12k" }, { t: " → " }, { t: "3k tokens" }] }, c: [{ id: "summary", k: "md", p: { key: "summary", text: "The summary." } }] };
			const value = snapshot(sequence, [section, ...extra]); value.surfaces[0]!.settled = [id]; return value;
		};
		it.each(["Soft-compacted", "Snap-compacted", "Soft compacted", "🪶 Soft compacted", "Snapcompacted", "📸 Snapcompacted", "☁ Server compacted", "Compacted", "📦 Compacted", "Smolscanned", "Spotlighted", "Spotlit", "🔦 Spotlit", "Handed off"])("completes /compact on a settled %s summary", head => {
			expect(commandOutcome(snapshot(2, []), settledSection("compact", head), commandOutcomeSpec("/compact")!)).toMatchObject({ status: "success", lines: [], nodes: [{ id: "compact" }] });
		});
		it("completes /compact on omp 19.7.0 Spotlit heading and restates toast", () => {
			const done = { ...toast("🔦 Spotlit"), id: "done" };
			expect(commandOutcome(snapshot(2, []), settledSection("compact", "Spotlit · on model switch", 3, [done]), commandOutcomeSpec("/compact")!)?.nodes.map(node => node.id)).toEqual(["compact", "done"]);
		});
		it("completes /compact on the heading omp 19.5.1 sends, with its glyph in an icon span", () => {
			const section: TspNode = { id: "main/2~1", k: "section", p: { role: "omp.compaction", head: [{ t: "\u{F0ABD}", s: "muted icon" }, { t: "Smolscanned", s: "muted" }, { t: " · 12", s: "muted mono" }, { t: " → ", s: "dim" }, { t: "3.9K tokens", s: "muted mono" }] }, c: [{ id: "summary", k: "md", p: { key: "summary", text: "The summary." } }] };
			const done = { ...toast("\u{F0ABD} Smolscanned"), id: "main/3~1" };
			const after = snapshot(3, [section, done]); after.surfaces[0]!.settled = ["main/2~1"];
			expect(commandOutcome(snapshot(2, []), after, commandOutcomeSpec("/compact")!)?.nodes.map(node => node.id)).toEqual(["main/2~1", "main/3~1"]);
		});
		it.each(["Handed-off", "Handed off", "🤝 Handed off"])("completes /handoff on a settled %s summary", head => {
			expect(commandOutcome(snapshot(2, []), settledSection("handoff", head), commandOutcomeSpec("/handoff")!)).toMatchObject({ status: "success", nodes: [{ id: "handoff" }] });
		});
		it("keeps /handoff from claiming a summary of another method", () => {
			expect(commandOutcome(snapshot(2, []), settledSection("compact", "🪶 Soft compacted"), commandOutcomeSpec("/handoff")!)).toBeNull();
		});
		it.each([
			["/compact", "Soft compaction failed: provider refused", "error"],
			["/compact", "🪶 Soft compaction failed: provider refused", "error"],
			["/compact", "Snapcompact cancelled", "cancelled"],
			["/compact", "Compaction cancelled: aborted by the user", "cancelled"],
			["/handoff", "🤝 Handoff failed: provider refused", "error"],
			["/handoff", "Handoff cancelled", "cancelled"],
			["/handoff", "Handoff cancelled: aborted by the user", "cancelled"],
		] as const)("reports %s feedback %j as %s", (line, message, status) => {
			expect(commandOutcome(snapshot(2, []), snapshot(3, [toast(message)]), commandOutcomeSpec(line)!)).toMatchObject({ status, lines: [message] });
		});
		it("delivers the done toast with the settled summary", () => {
			const done = { ...toast("🪶 Soft compacted"), id: "done" };
			const other = { ...toast("Another guest joined"), id: "other" };
			expect(commandOutcome(snapshot(2, []), settledSection("compact", "🪶 Soft compacted", 3, [done, other]), commandOutcomeSpec("/compact")!)?.nodes.map(node => node.id)).toEqual(["compact", "done"]);
			const handed = { ...toast("🤝 Handed off"), id: "done" };
			expect(commandOutcome(snapshot(2, []), settledSection("handoff", "🤝 Handed off", 3, [handed]), commandOutcomeSpec("/handoff")!)?.nodes.map(node => node.id)).toEqual(["handoff", "done"]);
		});
		it("never completes on the done toast alone or on a queued notice", () => {
			expect(commandOutcome(snapshot(2, []), snapshot(3, [toast("🪶 Soft compacted")]), commandOutcomeSpec("/compact")!)).toBeNull();
			expect(commandOutcome(snapshot(2, []), snapshot(3, [toast("Compaction queued for when the agent yields")]), commandOutcomeSpec("/compact")!)).toBeNull();
		});
		it("confirms /handoff --local by its saved file instead of a summary", () => {
			const local = commandOutcomeSpec("/handoff --local")!;
			const saved = "Local handoff: /tmp/session/artifacts/1.md\nReview it, then use /new in the same workspace and attach that file.";
			expect(commandOutcome(snapshot(2, []), snapshot(3, [toast(saved)]), local)).toMatchObject({ status: "success", lines: saved.split("\n") });
			expect(commandOutcome(snapshot(2, []), snapshot(3, [toast("No recorded task to hand off.")]), local)).toMatchObject({ status: "error", lines: ["No recorded task to hand off."] });
			expect(commandOutcome(snapshot(2, []), settledSection("handoff", "Handed off"), local)).toBeNull();
			expect(commandOutcomeSpec("  /handoff   --local  ")).toEqual(local);
			expect(commandOutcomeSpec("/handoff keep the tests")?.compaction).toBeDefined();
			expect(commandOutcomeSpec("/handoff --local extra")?.success).toBeUndefined();
		});
	});
	describe("omp 19.6 notice delivery", () => {
		const noticeRow = (id: string, role: string, text: string): TspNode => ({
			id,
			k: "row",
			p: { role, tone: "info" },
			c: [{ id: `${id}/icon`, k: "icon", p: { name: "info" } }, { id: `${id}/text`, k: "text", p: { spans: [{ t: text }] } }],
		});
		const hiddenState = (id = "state-1"): TspNode => ({ id, k: "col", p: { role: "omp.toast.status", hidden: true } });

		it("completes /handoff --local and /jobs kill on omp.notice.info rows", () => {
			const local = commandOutcomeSpec("/handoff --local")!;
			const saved = "Local handoff: /tmp/session/artifacts/1.md\nReview it, then use /new in the same workspace and attach that file.";
			expect(commandOutcome(snapshot(2, []), snapshot(3, [noticeRow("n1", "omp.notice.info", saved)]), local))
				.toMatchObject({ status: "success", lines: saved.split("\n"), nodes: [{ id: "n1" }] });
			const jobsKill = commandOutcomeSpec("/jobs kill all")!;
			expect(commandOutcome(snapshot(2, []), snapshot(3, [noticeRow("n2", "omp.notice.info", "Cancelled 2 background jobs.")]), jobsKill))
				.toMatchObject({ status: "success", lines: ["Cancelled 2 background jobs."], nodes: [{ id: "n2" }] });
		});
		it("includes omp.notice.success restates with settled compaction summaries", () => {
			const section: TspNode = { id: "compact", k: "section", p: { role: "omp.compaction", head: [{ t: "Soft compacted" }] }, c: [{ id: "summary", k: "md", p: { key: "summary", text: "Summary." } }] };
			const after = snapshot(3, [section, noticeRow("done", "omp.notice.success", "Soft compacted")]);
			after.surfaces[0]!.settled = ["compact"];
			expect(commandOutcome(snapshot(2, []), after, commandOutcomeSpec("/compact")!)?.nodes.map(node => node.id)).toEqual(["compact", "done"]);
		});
		it("completes /rename on a new hidden feedback.state node and fails on title generation notice", () => {
			const renameSpec = commandOutcomeSpec("/rename")!;
			expect(commandOutcome(snapshot(2, []), snapshot(3, [hiddenState("s1")]), renameSpec)).toEqual({ status: "success", lines: [], nodes: [] });
			// An unchanged hidden state node from an earlier command must not satisfy a subsequent /rename until a new one appears.
			expect(commandOutcome(snapshot(3, [hiddenState("s1")]), snapshot(4, [hiddenState("s1")]), renameSpec)).toBeNull();
			expect(commandOutcome(snapshot(3, [hiddenState("s1")]), snapshot(4, [hiddenState("s1"), hiddenState("s2")]), renameSpec)).toEqual({ status: "success", lines: [], nodes: [] });
			expect(commandOutcome(snapshot(2, []), snapshot(3, [noticeRow("err", "omp.notice.info", "Could not generate a session title. Use /rename <title> to set one.")]), renameSpec))
				.toMatchObject({ status: "error", lines: ["Could not generate a session title. Use /rename <title> to set one."], nodes: [{ id: "err" }] });
		});
	});
});
