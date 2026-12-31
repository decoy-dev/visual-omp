import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { TspDocument } from "./apply";
import { TspStream } from "./stream";
import type { TspHostSnapshot, TspSurfaceSnapshot } from "../../../shared/tsp-host";
import type { TspFrame, TspNode, TspOpen } from "../../../shared/tsp";
import { composer, isEditorSuggestion, openOverlay, screenSurface, unclaimed } from "../../../shared/tsp/view-state";
import { isClaimable, isClaimed, isConsoleAction, isKnownAction, isKnownRole, isReadOnlyAction, TSP_ROLES } from "../../../shared/tsp/roles";
import { extractBtwAsides, isBtwAsideCard, isBtwNoteCard, isBtwToMainNode } from "../../../shared/tsp/btw-aside";
import { wrappedOfferOverlay } from "../../../shared/tsp/wrapped";

function snap(revision = 1): TspHostSnapshot {
	return { hostId: "host", generation: 1, epoch: 1, availability: { available: true, reason: null }, revision, negotiated: true, lifecycle: "live", documentGeneration: 1, failure: null, surfaces: [{ documentGeneration: 1, open: { id: "s:1", mode: "inline", role: "omp.session" }, sequence: revision, closed: false, focus: "editor", suspended: false, settled: [], document: { id: "s:1", k: "col", c: [{ id: "dock", k: "col", p: { role: "omp.editor" }, c: [{ id: "editor", k: "editor", p: { sendable: true, text: "draft" } }] }] } }] };
}
it("derives focused sendable composer and screen blocking from inherited roles", () => {
	const surfaces = snap().surfaces;
	expect(composer(surfaces)?.node.id).toBe("editor"); expect(openOverlay(surfaces)).toBeNull(); expect(screenSurface(surfaces)).toBeNull();
	surfaces[0]!.document.c![0]!.p = { role: "omp.editor.shell" }; expect(composer(surfaces)).toBeNull();
});
it("reads the committed omp 18.15 byte capture and exposes its BTW overlay without duplicate composer", () => {
	const docs = new Map<string, { doc: TspDocument; open: TspOpen }>(); let sawOverlay = false; let sawComposer = false;
	const stream = new TspStream({ onData: () => {}, onMessage: message => {
		const body = JSON.parse(message.body);
		if (message.verb === "o") docs.set(body.id, { doc: new TspDocument(body.id), open: body });
		if (message.verb !== "f") return;
		const frame = body as TspFrame; const live = docs.get(frame.sf)!; live.doc.applyFrame(frame);
		const surfaces: TspSurfaceSnapshot[] = [...docs.values()].map(({ doc, open }) => ({ open, document: doc.snapshot(), focus: doc.focus, closed: false, sequence: frame.s, suspended: doc.suspended, settled: [...doc.settled] }));
		sawOverlay ||= openOverlay(surfaces)?.node.p?.role === "omp.overlay.btwHistory";
		sawComposer ||= !!composer(surfaces);
		for (const surface of surfaces) expect(unclaimed(surface, "dock").some(node => node.p?.role === "omp.editor")).toBe(false);
	} });
	stream.push(readFileSync(resolve(process.cwd(), "src/main/omp/tsp/fixtures/18.15.0/btw-history.raw.bin"))); stream.end();
	expect(sawOverlay).toBe(true); expect(sawComposer).toBe(true);
});

it.each([TSP_ROLES.composerModel, TSP_ROLES.composerEffort, TSP_ROLES.composerModelEffort])("preserves the always-present %s consumer without a dynamic presentation claim", role => {
	const surface = snap().surfaces[0]!;
	const node = { id: "status", k: "text" as const, p: { role, text: "Current model or effort" } };
	surface.document = { id: "s:1", k: "col", c: [{ id: "dock", k: "col", c: [node] }] };
	expect(isClaimed(node)).toBe(true);
	expect(unclaimed(surface, "dock")).toEqual([]);
});

it("treats omp 19.3+ modeless mention pickers as editor suggestions instead of blocking overlays", () => {
	const mention: TspNode = { id: "complete", k: "picker", p: { role: TSP_ROLES.mentionPicker, modal: false, title: "Mention", items: [] } };
	const surface = snap().surfaces[0]!;
	surface.document = {
		id: "s:1", k: "col",
		c: [
			{ id: "dock", k: "col", p: { role: "omp.editor" }, c: [{ id: "editor", k: "editor", p: { sendable: true, text: "@src" } }] },
			{ id: "layer", k: "col", c: [mention] },
		],
	};
	expect(isEditorSuggestion(mention)).toBe(true);
	expect(openOverlay([surface])).toBeNull();
	expect(composer([surface])?.node.id).toBe("editor");
});

it("recognizes omp 19.3 and 19.4 TSP roles, swipe-deck actions, and read-only fleet actions", () => {
	for (const role of ["omp.mention-picker", "omp.swipe-deck", "omp.swipe.card", "omp.overlay.tape", "omp.usage.session-aiu", "omp.composer.model.provider"]) {
		expect(isKnownRole(role), role).toBe(true);
	}
	for (const act of ["yes", "no", "skip", "undo"]) expect(isKnownAction(act), act).toBe(true);
	for (const act of ["agents.open", "fleet.tape", "fleet.thread", "tray.open"]) expect(isReadOnlyAction(act), act).toBe(true);
});
it("recognizes omp 19.5 TSP roles and keeps roles older omp still sends", () => {
	for (const role of ["omp.embeds", "omp.rewind.fork", "omp.run.status.earlier", "omp.task.context", "omp.tan.notes", "omp.tan.note", "omp.tan.note.head", "omp.tan.note.call.detail", "omp.tan.note.window", "omp.tool.eval.status.facts", "omp.rewind.map"]) {
		expect(isKnownRole(role), role).toBe(true);
	}
});
it("recognizes omp 19.7.0 TSP roles and hook confirm pick actions", () => {
	for (const role of [
		"omp.approval", "omp.approval.bar", "omp.approval.cmd", "omp.approval.code", "omp.approval.hint", "omp.approval.icon",
		"omp.approval.notes", "omp.approval.ps1", "omp.approval.segment", "omp.approval.shell", "omp.approval.term", "omp.approval.timer",
		"omp.ask.note.editor", "omp.assistant.label", "omp.assistant.spoken", "omp.custom", "omp.custom.delegation", "omp.custom.voice",
		"omp.dock.dialog", "omp.hook", "omp.hook-select.head", "omp.hook-select.title", "omp.hook-select.detail", "omp.hook-select.options",
		"omp.hook-select.timer", "omp.hud.job.icon", "omp.jobs.bar", "omp.jobs.prefix", "omp.jobs.run", "omp.jobs.tabs",
		"omp.overlay", "omp.user.spoken",
	]) {
		expect(isKnownRole(role), role).toBe(true);
	}
	expect(isKnownAction("pick:0")).toBe(true);
	expect(isKnownAction("pick:12")).toBe(true);
});
it("recognizes omp 19.7.1 Wrapped and chipPreview roles/actions and locates wrappedOfferOverlay", () => {
	for (const role of ["omp.overlay.wrapped", "omp.wrapped", "omp.wrapped.offer", "omp.title", "omp.composer.chipPreview"]) {
		expect(isKnownRole(role), role).toBe(true);
	}
	for (const act of ["play", "later", "prev"]) expect(isKnownAction(act), act).toBe(true);
	for (const act of ["preview", "open-editor"]) expect(isReadOnlyAction(act), act).toBe(true);

	const surface = snap().surfaces[0]!;
	surface.document = {
		id: "s:1",
		k: "col",
		c: [{
			id: "layer",
			k: "col",
			c: [{
				id: "layer.wrapped",
				k: "overlay",
				p: { role: "omp.overlay.wrapped", anchor: "top", size: "md" },
				c: [{
					id: "offer",
					k: "col",
					p: { role: "omp.wrapped.offer" },
					c: [
						{ id: "offer/shimmer", k: "shimmer", p: { text: "Your omp Wrapped 2026 is ready" } },
						{ id: "offer/teaser", k: "text", p: { tone: "muted", text: "312 prompts across 42 days" } },
						{ id: "offer/disabled-play", k: "button", p: { text: "Disabled", disabled: true, actions: { click: "play" } } },
						{ id: "offer/later", k: "button", p: { text: "Not now", actions: { click: "later" } } },
						{ id: "offer/play", k: "button", p: { text: "Play", actions: { click: "play" } } },
					],
				}],
			}],
		}],
	};
	const offer = wrappedOfferOverlay([surface]);
	expect(offer?.overlay.id).toBe("layer.wrapped");
	expect(offer?.title).toBe("Your omp Wrapped 2026 is ready");
	expect(offer?.teaser).toBe("312 prompts across 42 days");
	expect(offer?.playButton?.id).toBe("offer/play");
	expect(offer?.laterButton?.id).toBe("offer/later");
});

it("recognizes omp 19.8.2 and 19.8.9 btw.aside and app.live roles, separates BtwAside from BtwToMain, and parses aside state", () => {
	for (const role of [
		"omp.btw.aside",
		"omp.btw.aside.head",
		"omp.btw.aside.folded",
		"omp.btw.aside.tools",
		"omp.btw.aside.tool",
		"omp.btw.aside.question",
		"omp.btw.aside.answer",
		"omp.btw.aside.request",
		"omp.btw.aside.error",
		"omp.btw.aside.note",
		"omp.app.live",
		"omp.app.live.controls",
	]) {
		expect(isKnownRole(role), role).toBe(true);
	}

	const runningCard: TspNode = {
		id: "aside-running",
		k: "col",
		p: { role: "omp.btw.aside", gap: "sm" },
		c: [
			{
				id: "aside-running.head",
				k: "row",
				p: { role: "omp.btw.aside.head", gap: "sm" },
				c: [
					{
						id: "aside-running.q",
						k: "text",
						p: { role: "omp.btw.aside.question", spans: [{ s: "accent", t: "◆ aside" }, { s: "muted", t: "  Check test status" }] },
					},
					{ id: "aside-running.spin", k: "spinner" },
				],
			},
			{ id: "aside-running.a", k: "md", p: { role: "omp.btw.aside.answer", text: "Still running.", stream: true } },
			{ id: "aside-running.req", k: "text", p: { role: "omp.btw.aside.request", spans: [{ s: "accent", t: "→ " }, { s: "muted", t: "Skip slow tests" }] } },
			{ id: "aside-running.note", k: "text", p: { role: "omp.btw.aside.note", spans: [{ s: "dim", t: "Passing to the agent…" }] } },
		],
	};

	const passedCard: TspNode = {
		id: "aside-passed",
		k: "col",
		p: { role: "omp.btw.aside", tone: "success", gap: "sm" },
		c: [
			{
				id: "aside-passed.head",
				k: "row",
				p: { role: "omp.btw.aside.head" },
				c: [{ id: "aside-passed.q", k: "text", p: { role: "omp.btw.aside.question", text: "◆ aside  Update docs" } }],
			},
			{ id: "aside-passed.err", k: "text", p: { role: "omp.btw.aside.error", spans: [{ s: "error", t: "Rate limited" }] } },
			{ id: "aside-passed.note", k: "text", p: { role: "omp.btw.aside.note", spans: [{ s: "warning", t: "Not passed to the agent" }] } },
		],
	};

	const foldedCard: TspNode = {
		id: "aside-folded",
		k: "col",
		p: { role: "omp.btw.aside", gap: "xs" },
		c: [
			{
				id: "aside-folded.bar",
				k: "row",
				p: { role: "omp.btw.aside.folded", gap: "sm", actions: { click: "aside-toggle" } },
				c: [
					{
						id: "aside-folded.q",
						k: "text",
						p: { role: "omp.btw.aside.question", spans: [{ s: "accent", t: "▸ aside" }, { s: "muted", t: "  Check retry logic" }] },
					},
					{ id: "aside-folded.note", k: "text", p: { role: "omp.btw.aside.note", spans: [{ s: "error", t: "Failed" }] } },
				],
			},
		],
	};

	const toMainNode: TspNode = {
		id: "btw-to-main",
		k: "col",
		p: { role: "omp.btw.aside", tone: "success", gap: "sm" },
		c: [
			{ id: "btw-to-main.head", k: "text", p: { role: "omp.btw.aside.question", spans: [{ s: "accent", t: "btw → main" }] } },
			{ id: "btw-to-main.body", k: "md", p: { role: "omp.btw.aside.answer", text: "Also update CHANGELOG" } },
		],
	};

	expect(isBtwAsideCard(runningCard)).toBe(true);
	expect(isBtwToMainNode(runningCard)).toBe(false);
	expect(isBtwAsideCard(foldedCard)).toBe(true);
	expect(isBtwToMainNode(foldedCard)).toBe(false);
	expect(isBtwAsideCard(toMainNode)).toBe(false);
	expect(isBtwToMainNode(toMainNode)).toBe(true);

	const surface = snap().surfaces[0]!;
	expect(isClaimable(runningCard, surface)).toBe(true);
	expect(isClaimable(foldedCard, surface)).toBe(true);
	expect(isClaimable(toMainNode, surface)).toBe(false);

	surface.document = {
		id: "s:1",
		k: "col",
		c: [{ id: "main", k: "col", c: [runningCard, passedCard, foldedCard, toMainNode] }],
	};

	expect(extractBtwAsides([surface])).toEqual([
		{
			surfaceId: "s:1",
			nodeId: "aside-running",
			question: "Check test status",
			answer: "Still running.",
			request: "Skip slow tests",
			error: null,
			note: { text: "Passing to the agent…", tone: "muted" },
			running: true,
			passed: false,
			folded: false,
			toggleNodeId: null,
			toggleAction: null,
		},
		{
			surfaceId: "s:1",
			nodeId: "aside-passed",
			question: "Update docs",
			answer: "",
			request: null,
			error: "Rate limited",
			note: { text: "Not passed to the agent", tone: "warning" },
			running: false,
			passed: true,
			folded: false,
			toggleNodeId: null,
			toggleAction: null,
		},
		{
			surfaceId: "s:1",
			nodeId: "aside-folded",
			question: "Check retry logic",
			answer: "",
			request: null,
			error: null,
			note: { text: "Failed", tone: "error" },
			running: false,
			passed: false,
			folded: true,
			toggleNodeId: "aside-folded.bar",
			toggleAction: "aside-toggle",
		},
	]);

	// Before claiming, BtwAside (open or folded) stays in unclaimed main while BtwToMain is dropped (collab shows btw-inject).
	expect(unclaimed(surface, "main").map(node => node.id)).toEqual(["aside-running", "aside-passed", "aside-folded"]);
	// Once claimed natively, unclaimed main drops them cleanly.
	expect(unclaimed(surface, "main", new Set(["aside-running", "aside-passed", "aside-folded"]))).toEqual([]);

	const hiddenToolsAndHeadCard: TspNode = {
		id: "aside-hidden-parts",
		k: "col",
		p: { role: "omp.btw.aside" },
		c: [
			{
				id: "aside-hidden-parts.head",
				k: "row",
				p: { role: "omp.btw.aside.head", hidden: true },
				c: [{ id: "aside-hidden-parts.head.q", k: "text", p: { role: "omp.btw.aside.question", text: "Hidden head" } }],
			},
			{
				id: "aside-hidden-parts.folded",
				k: "row",
				p: { role: "omp.btw.aside.folded" },
				c: [
					{ id: "aside-hidden-parts.q", k: "text", p: { role: "omp.btw.aside.question", text: "▸ aside  Visible folded" } },
					{
						id: "aside-hidden-parts.tools",
						k: "row",
						p: { role: "omp.btw.aside.tools", hidden: true },
						c: [{ id: "aside-hidden-parts.toggle", k: "text", p: { role: "omp.btw.aside.tool", text: "-", actions: { click: "aside-toggle" } } }],
					},
					{ id: "aside-hidden-parts.btn", k: "button", p: { text: "Disabled", disabled: true, actions: { click: "aside-toggle" } } },
				],
			},
		],
	};
	surface.document = {
		id: "s:1",
		k: "col",
		c: [{ id: "main", k: "col", c: [hiddenToolsAndHeadCard] }],
	};
	expect(extractBtwAsides([surface])).toEqual([
		{
			surfaceId: "s:1",
			nodeId: "aside-hidden-parts",
			question: "Visible folded",
			answer: "",
			request: null,
			error: null,
			note: null,
			running: false,
			passed: false,
			folded: true,
			toggleNodeId: null,
			toggleAction: null,
		},
	]);
});

it("recognizes omp 19.8.10-19.8.11 roles and actions, separates BtwNote from BtwAside, and parses mono/steer spans", () => {
	for (const role of [
		"omp.btw.aside.turn",
		"omp.btw.inject.action",
		"omp.overlay.console",
		"omp.console.head",
		"omp.console.command",
	]) {
		expect(isKnownRole(role), role).toBe(true);
	}
	for (const act of ["minimize", "kill"]) {
		expect(isKnownAction(act), act).toBe(true);
		expect(isConsoleAction(act), act).toBe(true);
	}
	expect(isConsoleAction("close")).toBe(false);
	for (const act of ["btw-reply", "btw-steer", "btw-inject", "btw-copy-conversation"]) {
		expect(isReadOnlyAction(act), act).toBe(true);
	}
	for (const act of ["btw-expand", "btw-fold"]) {
		expect(isKnownAction(act), act).toBe(true);
		expect(isReadOnlyAction(act), act).toBe(false);
	}

	const btwNoteOpen: TspNode = {
		id: "note-open",
		k: "col",
		p: { role: "omp.btw.aside", gap: "sm" },
		c: [
			{
				id: "note-open.head",
				k: "row",
				p: { role: "omp.btw.aside.head", actions: { click: "btw-focus" } },
				c: [{ id: "note-open.q", k: "text", p: { role: "omp.btw.aside.question", spans: [{ s: "accent", t: "◆ btw" }, { s: "muted", t: "  Explain " }, { s: "muted mono", t: "x.ts" }] } }],
			},
			{ id: "note-open.t0", k: "col", p: { role: "omp.btw.aside.turn" } },
		],
	};
	const btwNoteFolded: TspNode = {
		id: "note-folded",
		k: "col",
		p: { role: "omp.btw.aside", gap: "none" },
		c: [{
			id: "note-folded.bar",
			k: "row",
			p: { role: "omp.btw.aside.folded", actions: { click: "btw-expand" } },
			c: [{ id: "note-folded.q", k: "text", p: { role: "omp.btw.aside.question", spans: [{ s: "accent", t: "◆ btw" }, { s: "muted", t: "  Quick note" }] } }],
		}],
	};
	const asideStartsWithBtw: TspNode = {
		id: "aside-btw-word",
		k: "col",
		p: { role: "omp.btw.aside", tone: "success", gap: "none" },
		c: [{
			id: "aside-btw-word.bar",
			k: "row",
			p: { role: "omp.btw.aside.folded", actions: { click: "aside-toggle" } },
			c: [{
				id: "aside-btw-word.q",
				k: "text",
				p: {
					role: "omp.btw.aside.question",
					spans: [
						{ s: "accent", t: "◆ aside" },
						{ s: "muted", t: "  btw check " },
						{ s: "muted mono", t: "index.ts" },
						{ s: "accent", t: "  → " },
						{ s: "muted", t: "Add a unit test" },
					],
				},
			}],
		}],
	};
	const btwToMain: TspNode = {
		id: "to-main",
		k: "col",
		p: { role: "omp.btw.aside", tone: "success" },
		c: [{ id: "to-main.head", k: "text", p: { role: "omp.btw.aside.question", spans: [{ s: "accent", t: "btw → main" }] } }],
	};

	const plainTextAsideStartsWithBtw: TspNode = {
		id: "aside-plain-btw",
		k: "col",
		p: { role: "omp.btw.aside", gap: "none" },
		c: [{
			id: "aside-plain-btw.bar",
			k: "row",
			p: { role: "omp.btw.aside.folded", actions: { click: "aside-toggle" } },
			c: [{ id: "aside-plain-btw.q", k: "text", p: { role: "omp.btw.aside.question", text: "aside btw check index.ts" } }],
		}],
	};
	const surface = snap().surfaces[0]!;
	expect(isBtwNoteCard(btwNoteOpen)).toBe(true);
	expect(isBtwAsideCard(btwNoteOpen)).toBe(false);
	expect(isBtwToMainNode(btwNoteOpen)).toBe(false);
	expect(isClaimable(btwNoteOpen, surface)).toBe(false);
	expect(isBtwNoteCard(btwNoteFolded)).toBe(true);
	expect(isBtwAsideCard(btwNoteFolded)).toBe(false);
	expect(isBtwNoteCard(asideStartsWithBtw)).toBe(false);
	expect(isBtwAsideCard(asideStartsWithBtw)).toBe(true);
	expect(isClaimable(asideStartsWithBtw, surface)).toBe(true);
	expect(isBtwNoteCard(plainTextAsideStartsWithBtw)).toBe(false);
	expect(isBtwAsideCard(plainTextAsideStartsWithBtw)).toBe(true);
	expect(isBtwNoteCard(btwToMain)).toBe(false);
	expect(isBtwToMainNode(btwToMain)).toBe(true);

	surface.document = {
		id: "s:1",
		k: "col",
		c: [{ id: "main", k: "col", c: [btwNoteOpen, btwNoteFolded, asideStartsWithBtw, btwToMain] }],
	};
	expect(extractBtwAsides([surface])).toEqual([
		{
			surfaceId: "s:1",
			nodeId: "aside-btw-word",
			question: "btw check index.ts",
			answer: "",
			request: "Add a unit test",
			error: null,
			note: null,
			running: false,
			passed: true,
			folded: true,
			toggleNodeId: "aside-btw-word.bar",
			toggleAction: "aside-toggle",
		},
	]);
});

it("recognizes omp 19.8.12-19.9.1 roles/actions, parses unified multi-turn BtwCard asides, and excludes dock ask cards", async () => {
	const { unclaimedDockPanels } = await import("../../../shared/tsp/dock-panels");
	for (const role of [
		"omp.btw.figure",
		"omp.embed",
		"omp.pause.unsettled-turn-count",
		"omp.pause.unfinished-job-count",
		"omp.setup.changed-default",
		"omp.setup.changed-default.intro",
		"omp.setup.changed-default.title",
		"omp.setup.changed-default.why",
		"omp.setup.changed-default.cards",
		"omp.setup.changed-default.card",
		"omp.setup.changed-default.tag",
		"omp.setup.changed-default.value",
		"omp.setup.changed-default.foot",
		"omp.mcp.line",
		"omp.mcp.auth-link",
	]) {
		expect(isKnownRole(role), role).toBe(true);
	}
	for (const act of ["pick", "btw-expand", "btw-fold"]) {
		expect(isKnownAction(act), act).toBe(true);
		expect(isReadOnlyAction(act), act).toBe(false);
	}
	expect(isKnownAction("composer.back")).toBe(false);
	expect(isReadOnlyAction("composer.back")).toBe(true);

	const unifiedMultiTurnAside: TspNode = {
		id: "aside-unified",
		k: "col",
		p: { role: "omp.btw.aside", tone: "success", gap: "sm" },
		c: [
			{
				id: "aside-unified.head",
				k: "row",
				p: { role: "omp.btw.aside.head", actions: { click: "btw-focus" } },
				c: [
					{ id: "aside-unified.q", k: "text", p: { role: "omp.btw.aside.question", spans: [{ s: "accent", t: "◆ aside" }, { s: "muted", t: "  Status check" }] } },
					{ id: "aside-unified.chev", k: "icon", p: { name: "chev", actions: { click: "btw-fold" } } },
					{ id: "aside-unified.tools", k: "row", p: { role: "omp.btw.aside.tools" }, c: [{ id: "aside-unified.reply", k: "icon", p: { name: "corner-down-right", actions: { click: "btw-reply" } } }] },
				],
			},
			{
				id: "aside-unified.t0",
				k: "col",
				p: { role: "omp.btw.aside.turn" },
				c: [
					{ id: "aside-unified.t0.a", k: "md", p: { role: "omp.btw.aside.answer", text: "Checks are green." } },
					{ id: "aside-unified.t0.r", k: "text", p: { role: "omp.btw.aside.request", spans: [{ s: "accent", t: "→ " }, { s: "muted", t: "Skip docs" }] } },
				],
			},
			{
				id: "aside-unified.t1",
				k: "col",
				p: { role: "omp.btw.aside.turn" },
				c: [
					{
						id: "aside-unified.t1.q",
						k: "text",
						p: {
							role: "omp.btw.aside.question",
							spans: [
								{ s: "muted", t: "Check " },
								{ s: "muted mono", t: "app.ts" },
								{ s: "dim", t: "  " },
								{ s: "success", t: "Passed to the agent" },
							],
						},
					},
					{ id: "aside-unified.t1.a", k: "md", p: { role: "omp.btw.aside.answer", text: "Running lint.", stream: true } },
				],
			},
			{ id: "aside-unified.active", k: "text", p: { role: "omp.btw.aside.note", spans: [{ s: "dim", t: "Your next message goes to this side chat" }] } },
		],
	};

	const unifiedFoldedAside: TspNode = {
		id: "aside-folded-19",
		k: "col",
		p: { role: "omp.btw.aside", gap: "none" },
		c: [{
			id: "aside-folded-19.bar",
			k: "row",
			p: { role: "omp.btw.aside.folded", actions: { click: "btw-expand" } },
			c: [{ id: "aside-folded-19.q", k: "text", p: { role: "omp.btw.aside.question", spans: [{ s: "accent", t: "▸ aside" }, { s: "muted", t: "  Build check" }] } }],
		}],
	};

	const surface = snap().surfaces[0]!;
	expect(isBtwNoteCard(unifiedMultiTurnAside)).toBe(false);
	expect(isBtwAsideCard(unifiedMultiTurnAside)).toBe(true);
	expect(isClaimable(unifiedMultiTurnAside, surface)).toBe(true);
	expect(isBtwNoteCard(unifiedFoldedAside)).toBe(false);
	expect(isBtwAsideCard(unifiedFoldedAside)).toBe(true);

	surface.document = {
		id: "s:1",
		k: "col",
		c: [
			{ id: "main", k: "col", c: [unifiedMultiTurnAside, unifiedFoldedAside] },
			{
				id: "dock",
				k: "col",
				c: [
					{ id: "ask-card", k: "col", p: { role: TSP_ROLES.askCard }, c: [{ id: "ask-btn", k: "button", p: { text: "Yes", actions: { click: "yes" } } }] },
					{ id: "swipe-deck", k: "col", p: { role: TSP_ROLES.swipeDeck }, c: [{ id: "swipe-btn", k: "button", p: { text: "Skip", actions: { click: "skip" } } }] },
					{ id: "other-panel", k: "picker", p: { title: "Models", items: [] } },
				],
			},
		],
	};

	expect(extractBtwAsides([surface])).toEqual([
		{
			surfaceId: "s:1",
			nodeId: "aside-unified",
			question: "Status check",
			answer: "Checks are green.",
			request: "Skip docs",
			error: null,
			note: { text: "Your next message goes to this side chat", tone: "muted" },
			turns: [
				{ question: null, answer: "Checks are green.", request: "Skip docs", error: null, note: null },
				{ question: "Check app.ts", answer: "Running lint.", request: null, error: null, note: { text: "Passed to the agent", tone: "success" } },
			],
			running: true,
			passed: true,
			folded: false,
			toggleNodeId: "aside-unified.chev",
			toggleAction: "btw-fold",
		},
		{
			surfaceId: "s:1",
			nodeId: "aside-folded-19",
			question: "Build check",
			answer: "",
			request: null,
			error: null,
			note: null,
			running: false,
			passed: false,
			folded: true,
			toggleNodeId: "aside-folded-19.bar",
			toggleAction: "btw-expand",
		},
	]);

	expect(unclaimedDockPanels([surface], new Map()).map(target => target.node.id)).toEqual(["other-panel"]);
});
