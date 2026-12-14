// @vitest-environment happy-dom
import type { CollabUiRequest } from "@oh-my-pi/pi-wire";
import { describe, expect, it } from "vitest";
import { parseAskForm } from "../../tool-render/tools/askForm";
import type { AskSeriesState } from "./askSeriesStore";
import {
	advanceDisplayedFormQuestion,
	initialDisplayedFormQuestion,
	initialPendingQuestionMemory,
	initialQuestionState,
	reduceDisplayedFormQuestion,
	reduceQuestionState,
	resolvePendingQuestionMemory,
	resolveQuestionState,
} from "./questionMachine";

const FORM_HTML = `
<form>
  <fieldset>
    <legend>Deploy</legend>
    <label>Target env?
      <select name="env">
        <option value="staging">Staging</option>
        <option value="prod">Production</option>
      </select>
    </label>
    <label>Release note
      <input type="text" name="note" />
    </label>
  </fieldset>
</form>
`;

describe("questionMachine", () => {
	it("resets single-question state immediately when reqId, kind, or title changes", () => {
		const req1: CollabUiRequest = { kind: "select", reqId: 1, title: "Pick one", options: ["A", "B"], initialIndex: 1 };
		const s0 = initialQuestionState(req1);
		expect(s0.selected).toBe(1);

		const s1 = reduceQuestionState(s0, { type: "setOther", request: req1, other: "custom" });
		expect(s1.other).toBe("custom");
		expect(resolveQuestionState(s1, req1)).toBe(s1);

		const s2 = reduceQuestionState(s1, { type: "selectOption", request: req1, selected: 0 });
		expect(s2.selected).toBe(0);
		expect(s2.other).toBe("");

		const req2: CollabUiRequest = { kind: "editor", reqId: 2, title: "Why?", prefill: "hello" };
		const s3 = resolveQuestionState(s2, req2);
		expect(s3.text).toBe("hello");
		expect(s3.selected).toBe(0);
		expect(s3.other).toBe("");
	});

	it("advances form step display deterministically and preserves reference when unchanged", () => {
		const parsedForm = parseAskForm(FORM_HTML);
		const req1: CollabUiRequest = { kind: "select", reqId: 10, title: "Target env?", options: ["Staging", "Production"] };
		const d0 = initialDisplayedFormQuestion({ html: FORM_HTML, toolCallId: "tc-1", request: req1, initialFieldIndex: 0 });
		const same = advanceDisplayedFormQuestion(d0, { html: FORM_HTML, toolCallId: "tc-1", request: req1, initialFieldIndex: 0, parsedForm });
		expect(same.state).toBe(d0);
		expect(same.itemIndexForSeries).toBe(0);

		const submitted = reduceDisplayedFormQuestion(d0, { type: "submitted", current: d0, reqId: 10, value: "Staging" });
		const req2: CollabUiRequest = { kind: "editor", reqId: 11, title: "Release note" };
		const next = advanceDisplayedFormQuestion(submitted, { html: FORM_HTML, toolCallId: "tc-1", request: req2, initialFieldIndex: 0, parsedForm });
		expect(next.state.step).toBe(1);
		expect(next.state.fieldIndex).toBe(1);
		expect(next.matchedField?.name).toBe("note");
	});

	it("retains pending form memory across active gaps cleanly without redundant updates", () => {
		const active = { toolCallId: "tc-1", html: FORM_HTML };
		const series: AskSeriesState = {
			toolCallId: "tc-1",
			room: { hostId: "h1", generation: 1, client: {} },
			heldReqId: 10,
			formHtml: FORM_HTML,
			questions: [],
			answers: [],
			index: 0,
			phase: "editing",
			cursor: { question: 0, awaiting: "select", steps: 0 },
			fallbackReason: null,
			fallbackWhileSending: false,
		};
		const req1: CollabUiRequest = { kind: "select", reqId: 10, title: "Target env?", options: ["Staging", "Production"] };
		const m0 = initialPendingQuestionMemory(series, active, req1);
		expect(resolvePendingQuestionMemory(m0, series, active, req1)).toBe(m0);

		const m1 = resolvePendingQuestionMemory(m0, null, null, null);
		expect(m1.lastForm).toBe(active);
		expect(m1.lastFormSeries).toBe(series);
		expect(m1.lastFormRequest?.request).toBe(req1);
	});

	it("ignores stale async setDenying false after request advances and preserves submitted form state on same-reqId sync", () => {
		const req1: CollabUiRequest = { kind: "select", reqId: 10, title: "Target env?", options: ["Staging", "Production"] };
		const req2: CollabUiRequest = { kind: "editor", reqId: 11, title: "Release note" };
		let state = initialQuestionState(req1);
		state = reduceQuestionState(state, { type: "setDenying", request: req1, denying: true });
		state = reduceQuestionState(state, { type: "setText", request: req2, text: "typed on req2" });

		const afterStaleDenyClear = reduceQuestionState(state, { type: "setDenying", request: req1, denying: false });
		expect(afterStaleDenyClear).toBe(state);
		expect(afterStaleDenyClear.key.reqId).toBe(11);
		expect(afterStaleDenyClear.text).toBe("typed on req2");

		const parsedForm = parseAskForm(FORM_HTML);
		const d0 = initialDisplayedFormQuestion({ html: FORM_HTML, toolCallId: "tc-1", request: req1, initialFieldIndex: 0 });
		const submitted = reduceDisplayedFormQuestion(d0, { type: "submitted", current: d0, reqId: 10, value: "Staging" });
		const syncedNext = advanceDisplayedFormQuestion(d0, { html: FORM_HTML, toolCallId: "tc-1", request: req1, initialFieldIndex: 0, parsedForm }).state;
		expect(syncedNext.submittedReqId).toBeNull();
		const merged = reduceDisplayedFormQuestion(submitted, { type: "sync", next: syncedNext });
		expect(merged.submittedReqId).toBe(10);
		expect(merged.submittedValue).toBe("Staging");
	});
});
