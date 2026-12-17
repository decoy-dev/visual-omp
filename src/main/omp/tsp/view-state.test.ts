import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { TspDocument } from "./apply";
import { TspStream } from "./stream";
import type { TspHostSnapshot, TspSurfaceSnapshot } from "../../../shared/tsp-host";
import type { TspFrame, TspNode, TspOpen } from "../../../shared/tsp";
import { composer, isEditorSuggestion, openOverlay, screenSurface, unclaimed } from "../../../shared/tsp/view-state";
import { isClaimed, isKnownAction, isKnownRole, isReadOnlyAction, TSP_ROLES } from "../../../shared/tsp/roles";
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
