// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { friendlySummary } from "../../chat/friendly";
import { ToolCard } from "../../chat/transcript/ToolCard";
import { TooltipProvider } from "../../ui";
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

it("opens inline ask answer images in the app image viewer without calling window.open", async () => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
	const formHtml = `<form><textarea name="notes" label="Notes"></textarea></form>`;
	const formResult = {
		content: [
			{ type: "text", text: '{"notes":"See [Image #1]"}' },
			{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
		],
		details: {
			answers: [{ name: "notes", question: "Notes", answer: "See [Image #1]" }],
		},
	};
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () => {
			root.render(createElement(TooltipProvider, null, createElement(ToolView, { name: "ask", args: { html: formHtml }, result: formResult, defaultOpen: true })));
		});
		const thumb = host.querySelector<HTMLButtonElement>('button[aria-label="Open tool result image 1"]')!;
		expect(thumb).not.toBeNull();
		expect(thumb.disabled).toBe(false);
		expect(thumb.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
		await act(async () => { thumb.click(); });
		await act(async () => { await import("../../features/panes/media"); });
		expect(openSpy).not.toHaveBeenCalled();
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog).not.toBeNull();
		expect(dialog?.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
		const close = dialog?.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
		await act(async () => { close?.click(); });
		expect(document.querySelector('[role="dialog"]')).toBeNull();

		// Standard question-list ask result with pasted note image opens in the same viewer.
		const questionResult = {
			content: [
				{ type: "text", text: "User answered with [Image #1]" },
				{ type: "image", mimeType: "image/png", data: "QUJDRA==" },
			],
			details: {
				results: [{ id: "db", selectedOptions: ["SQLite"], note: "Mockup [Image #1]" }],
			},
		};
		await act(async () => {
			root.render(createElement(TooltipProvider, null, createElement(ToolView, { name: "ask", args, result: questionResult, defaultOpen: true })));
		});
		const qThumb = host.querySelector<HTMLButtonElement>('button[aria-label="Open tool result image 1"]')!;
		expect(host.textContent).toContain("Mockup [Image #1]");
		expect(qThumb.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,QUJDRA==");
		await act(async () => { qThumb.click(); });
		expect(openSpy).not.toHaveBeenCalled();
		expect(document.querySelector('[role="dialog"] img')?.getAttribute("src")).toBe("data:image/png;base64,QUJDRA==");
	} finally {
		await act(async () => { root.unmount(); });
		host.remove();
		openSpy.mockRestore();
	}
});

it("loads saved blob:sha256 ask images through panes:readBlob, opens them in the viewer, and revokes the grant on unmount", async () => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	const hash = "a".repeat(64);
	const grantUrl = "vomp-preview://tok-blob-1/blob.png";
	const prevVomp = (window as { vomp?: unknown }).vomp;
	const invoke = vi.fn(async (channel: string, arg: unknown) => {
		if (channel === "panes:readBlob" && arg === hash) return { token: "tok-blob-1", url: grantUrl };
		if (channel === "preview:revoke") return undefined;
		return null;
	});
	Object.assign(window, { vomp: { invoke } });
	const savedResult = {
		content: [
			{ type: "text", text: "User answered with [Image #1]" },
			{ type: "image", mimeType: "image/png", data: `blob:sha256:${hash}` },
		],
		details: {
			results: [{ id: "db", selectedOptions: ["SQLite"], note: "Saved [Image #1]" }],
		},
	};
	// Static markup must never interpolate blob:sha256 into a base64 data URL.
	const staticHtml = renderToStaticMarkup(createElement(ToolView, { name: "ask", args, result: savedResult, defaultOpen: true }));
	expect(staticHtml).not.toContain("data:image/png;base64,blob:");

	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () => {
			root.render(createElement(TooltipProvider, null, createElement(ToolView, { name: "ask", args, result: savedResult, defaultOpen: true })));
		});
		expect(invoke).toHaveBeenCalledWith("panes:readBlob", hash);
		const thumb = host.querySelector<HTMLButtonElement>('button[aria-label="Open tool result image 1"]')!;
		expect(thumb.disabled).toBe(false);
		expect(thumb.querySelector("img")?.getAttribute("src")).toBe(grantUrl);
		await act(async () => { thumb.click(); });
		await act(async () => { await import("../../features/panes/media"); });
		expect(document.querySelector('[role="dialog"] img')?.getAttribute("src")).toBe(grantUrl);
	} finally {
		await act(async () => { root.unmount(); });
		host.remove();
		Object.assign(window, { vomp: prevVomp });
	}
	expect(invoke).toHaveBeenCalledWith("preview:revoke", "tok-blob-1");
});
