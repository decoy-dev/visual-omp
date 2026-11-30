// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { friendlySummary } from "../../chat/friendly";
import { ToolCard } from "../../chat/transcript/ToolCard";
import { ToolView } from "../ToolView";
import "../../i18n";

const args = { questions: [{ id: "db", question: "Which database?", options: [{ label: "SQLite" }] }] };
const interrupted = { content: [{ type: "text", text: "Ask interrupted by message" }], isError: true };

describe("ask closed by a message", () => {
	it("shows a neutral closed row and explanation in the app instead of a failure or raw interruption text", () => {
		const call = { name: "ask", args, result: interrupted, running: false };
		expect(friendlySummary(call)).toMatchObject({ key: "ask.closed", status: "neutral", statusLabel: "ask.closedLabel" });
		const html = renderToStaticMarkup(createElement(ToolCard, { ...call, verbose: true }));
		expect(html).toContain("Question closed after a message");
		expect(html).toContain('aria-label="Closed"');
		expect(html).toContain("The reply can continue.");
		expect(html).not.toContain("Ask interrupted by message");
		expect(html).not.toContain('aria-label="Failed"');
	});
	it("keeps the standalone renderer calm while preserving other ask errors", () => {
		const html = renderToStaticMarkup(createElement(ToolView, { name: "ask", args, result: interrupted, defaultOpen: true }));
		expect(html).toContain("tv-status--closed");
		expect(html).not.toContain("tv-card--error");
		expect(html).not.toContain("Ask interrupted by message");
		const result = { content: [{ type: "text", text: "Ask input was cancelled" }], isError: true };
		expect(friendlySummary({ name: "ask", args, result, running: false }).status).toBe("error");
		const cancelled = renderToStaticMarkup(createElement(ToolView, { name: "ask", args, result, defaultOpen: true }));
		expect(cancelled).toContain("Ask input was cancelled");
		expect(cancelled).toContain("tv-card--error");
	});
});

it("shows colors in saved questions, choices, custom answers and notes", () => {
	const args = { questions: [{ id: "color", question: "Use #aabbcc?", options: [{ label: "#112233", description: "Alpha #11223344" }] }] };
	const result = { content: [], details: { results: [{ id: "color", selectedOptions: ["#112233"], customInput: "#445566", note: "Compare `#abc` with issue #123" }] } };
	const html = renderToStaticMarkup(createElement(ToolView, { name: "ask", args, result, defaultOpen: true }));
	expect(html.match(/class="vomp-color-swatch"/g)).toHaveLength(6);
	expect(html).toContain('title="#11223344"');
	expect(html).toContain('title="#445566"');
	expect(html).toContain("issue #123");
});

it("renders question and option code while keeping typed answers and notes literal", () => {
	const args = { questions: [{ id: "db", question: "Save `task.agentModelOverrides`?", options: [{ label: "Use `config.yml`", description: "Set `mode`" }] }] };
	const result = { content: [], details: { results: [{ id: "db", selectedOptions: ["Use `config.yml`"], customInput: "Keep `my answer`", note: "Typed `option note`" }] } };
	const html = renderToStaticMarkup(createElement(ToolView, { name: "ask", args, result, defaultOpen: true }));
	const root = document.createElement("div");
	root.innerHTML = html;
	expect([...root.querySelectorAll("code")].map(code => code.textContent)).toEqual(["task.agentModelOverrides", "task.agentModelOverrides", "config.yml", "mode"]);
	expect(root.textContent).toContain("Keep `my answer`");
	expect(root.textContent).toContain("Typed `option note`");
});

it("keeps a summary code span whole when the 70-character cutoff crosses it", () => {
	const question = `${"x".repeat(68)} \`task.agentModelOverrides\` after the cutoff`;
	const html = renderToStaticMarkup(createElement(ToolView, { name: "ask", args: { questions: [{ id: "db", question, options: [{ label: "Keep" }] }] }, defaultOpen: true }));
	const root = document.createElement("div");
	root.innerHTML = html;
	expect(root.querySelector(".tv-sum code")?.textContent).toBe("task.agentModelOverrides");
	expect(root.querySelector(".tv-sum")?.textContent).not.toContain("`");
});

it("summarizes cancelled multi-card booldeck forms with plural form-cancel summary", () => {
	const deckHtml = `<form><booldeck><card name="a"><p>First?</p></card><card name="b"><p>Second?</p></card></booldeck></form>`;
	const cancelled = { content: [{ type: "text", text: "Ask input was cancelled" }], isError: true };
	expect(friendlySummary({ name: "ask", args: { html: deckHtml }, result: cancelled, running: false }).key).toBe("ask.formCancelled");
	const html = renderToStaticMarkup(createElement(ToolView, { name: "ask", args: { html: deckHtml }, defaultOpen: false }));
	expect(html).toContain("First?");
	expect(html).toContain("2 cards");
});
