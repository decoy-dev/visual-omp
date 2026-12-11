import { describe, expect, it } from "vitest";
import type { TspNode } from "../../shared/tsp";
import type { TspSurfaceSnapshot } from "../../shared/tsp-host";
import { TSP_ROLES } from "../../shared/tsp/roles";
import { semanticPromptRejections } from "./prompt-rejection";

// agent-session prompt preflight and TranscriptNotice.line producer strings, omp 18.15/18.16.
const guidance = "Use /login, set an API key environment variable, or create ";
const model = (path = "/tmp/agent/agent.db") => `No model selected.\n\n${guidance}${path}\n\nThen use /model to select a model.`;
const key = (provider = "openai-codex", path = "/tmp/agent/agent.db") => `No API key found for ${provider}.\n\n${guidance}${path}`;
const notice = (text: string, id = "error", role: string = TSP_ROLES.noticeError): TspNode => ({
	id, k: "row", p: { role }, c: [
		{ id: `${id}.icon`, k: "icon", p: { name: "error", aria: "Error" } },
		{ id: `${id}.text`, k: "text", p: { spans: [{ t: text }], wrap: "word" } },
	],
});
function surface(nodes: TspNode[], id = "s:1"): TspSurfaceSnapshot {
	return { open: { id, mode: "inline", role: TSP_ROLES.session }, sequence: 1, closed: false, suspended: false, settled: [], focus: null, document: { id, k: "col", c: nodes } };
}

describe("semantic prompt rejection diagnostics", () => {
	it("preserves the full missing-model and missing-key guidance, paragraphs and styled path", () => {
		const full = model(`/Users/a directory/${"long-path/".repeat(160)}agent.db`);
		const first = notice(full);
		const body = first.c![1]!;
		if (body.k !== "text") throw new Error("The diagnostic fixture requires a text body.");
		body.p!.spans = [{ t: "No model selected.\n\n" }, { t: full.slice("No model selected.\n\n".length), s: "mono" }, { t: "hidden presentation", s: "hide" }];
		expect(semanticPromptRejections([surface([first, notice(key(), "credential")])])).toMatchObject([
			{ text: full, kind: "preflight" }, { text: key(), kind: "preflight" },
		]);
	});

	it.each(["Nothing to resume", "Nothing to resume."])("recognizes the exact resume diagnostic %j", text => {
		expect(semanticPromptRejections([surface([notice(text)])])).toMatchObject([{ text, kind: "resume" }]);
	});

	it("reads only error notice roles, never transcript, warning, toast or editor text", () => {
		const roles = [TSP_ROLES.user, TSP_ROLES.assistant, TSP_ROLES.thinking, TSP_ROLES.tool, TSP_ROLES.userShell, TSP_ROLES.userPython, TSP_ROLES.noticeWarning, TSP_ROLES.toastStatus, TSP_ROLES.editor];
		expect(semanticPromptRejections([surface(roles.map((role, index) => notice(model(), `quoted-${index}`, role)))])).toEqual([]);
	});

	it("ignores hidden nodes and closed or suspended surfaces", () => {
		const hidden = notice(model()); hidden.p!.hidden = true;
		const ancestor: TspNode = { id: "hidden-parent", k: "col", p: { hidden: true }, c: [notice(key(), "child")] };
		expect(semanticPromptRejections([
			surface([hidden, ancestor]), { ...surface([notice(model())], "closed"), closed: true },
			{ ...surface([notice(key())], "suspended"), suspended: true },
		])).toEqual([]);
	});

	it.each([
		"No model selected.", "No API key found for openai-codex.", "Nothing to resume. Try again.",
		`A tool printed: ${model()}`, `No model selected.\n\nUse a different model.`,
		`${model()}\n\nAnother message`, `No API key found for openai-codex.\n\n${guidance}`,
		`No API key found for openai-codex.\n\n${guidance}/tmp/agent.db\nprivate transcript`,
		"Request failed with status 401.",
	])("ignores unrelated or incomplete notice text %j", text => {
		expect(semanticPromptRejections([surface([notice(text)])])).toEqual([]);
	});

	it("supplies stable before signatures, with node, surface and message identity", () => {
		const before = semanticPromptRejections([surface([notice(model())])]);
		expect(semanticPromptRejections([surface([notice(model())])])).toEqual(before);
		const previous = new Set(before.map(item => item.key));
		const after = semanticPromptRejections([surface([notice(model()), notice(model(), "new-error")]), surface([notice(model())], "s:2")]);
		expect(after.filter(item => !previous.has(item.key))).toHaveLength(2);
		expect(semanticPromptRejections([surface([notice(key())])])[0]!.key).not.toBe(before[0]!.key);
	});
});
