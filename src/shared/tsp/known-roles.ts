import { isHookDialog, isReplicatedRole, TSP_ROLES } from "./constants";

const hookPartPrefixes = ["omp.hook-input", "omp.hook-editor", "omp.hook-select"] as const;

let knownRoles: ReadonlySet<string> | null = null;

function roleSet(): ReadonlySet<string> {
	return (knownRoles ??= new Set([
		...Object.values(TSP_ROLES),
		"omp.actions", "omp.btn", "omp.composer.bar", "omp.composer.chips", "omp.composer.context",
		"omp.composer.extras", "omp.composer.line", "omp.composer.send", "omp.composer.usage",
		// User shell and Python runs use conditional transcript ownership.
		// Recorded approval details and execution chrome remain visible through the generic screen.
		"omp.approval.choice", "omp.approval.details", "omp.approval.title", "omp.editor.ask.approval",
		"omp.run", "omp.run.foot", "omp.run.state", "omp.run.time",
		"omp.ask.other", "omp.ask.question",
		"omp.composer.chip", "omp.composer.fact", "omp.queue.edit",
		// Prediction alternatives retain the generic list.
		"omp.autocomplete", "omp.select",
		"omp.form", "omp.form.field",
		"omp.hotkeys.group", "omp.hotkeys.table", "omp.hud", "omp.hud.downloads", "omp.hud.judge",
		"omp.composer.stop", "omp.hud.activity", "omp.hud.status", "omp.working.sep", "omp.working.stop",
		"omp.info.column", "omp.info.copy", "omp.info.copy.ic", "omp.info.field", "omp.info.group", "omp.info.identity",
		"omp.info.kv", "omp.info.label", "omp.info.note", "omp.info.nums", "omp.info.stats", "omp.info.total",
		"omp.jobs.empty", "omp.jobs.empty.note", "omp.jobs.empty.title", "omp.notice.warning",
		"omp.jobs.title", "omp.jobs.caption", "omp.app.ibtn", "omp.app.ibtn.set", "omp.app.qbtn", "omp.app.seg",
		"omp.overlay.hotkeys", "omp.overlay.jobs", "omp.overlay.report", "omp.overlay.sessionInfo",
		"omp.picker.title", "omp.prefs.preview.status", "omp.report.body",
		"omp.compaction.caption",
		"omp.overlay.cleanse", "omp.sheet.head", "omp.cleanse.live",
		"omp.hud.pill", "omp.hud.seg", "omp.run.facts",
		// omp 18.21.0's side-answer note in the transcript; the BTW driver reads its question and opens the history.
		"omp.btw.note.head", "omp.btw.note.status", "omp.btw.note.tag", "omp.btw.note.tool", "omp.btw.note.tools", "omp.btw.note.turn",
		"omp.status", "omp.status.context_pct", "omp.status.model", "omp.status.path", "omp.status.pi",
		// omp 19.0.0's ask card in the transcript (main region); questions still arrive as collab requests.
		"omp.ask.card", "omp.ask.card.body", "omp.ask.card.head", "omp.ask.card.progress", "omp.ask.card.tag",
		"omp.ask.fold", "omp.ask.fold.answer", "omp.ask.fold.head", "omp.ask.fold.mark", "omp.ask.fold.note", "omp.ask.fold.question", "omp.ask.fold.well",
		"omp.ask.intro", "omp.ask.legend", "omp.ask.open", "omp.ask.pill", "omp.ask.pill.more", "omp.ask.pills", "omp.ask.group", "omp.ask.header", "omp.ask.preview", "omp.ask.skip",
		// omp 19.0.0's composer line while a question waits: sending the draft would skip it.
		"omp.composer.skip",
		// Jobs sheet, status-line and usage dashboard roles already present in omp 19.0.x.
		"omp.jobs.command", "omp.jobs.facts", "omp.jobs.label", "omp.jobs.master", "omp.jobs.nooutput", "omp.jobs.out", "omp.jobs.output", "omp.jobs.split",
		"omp.status.usage", "omp.usage.amount", "omp.usage.section.meta",
		// omp 19.1.0-19.1.1 additions: status tree, compaction HUD, and the jobs step and source sheet.
		"omp.status.tree", "omp.hud.compaction",
		"omp.jobs.about", "omp.jobs.follow", "omp.jobs.source", "omp.jobs.sources", "omp.jobs.stream",
		// omp 19.2.0 additions: form fields, dock covering, cleanse verdict/lane, composer parts, status/welcome/screen, and agents tray.
		"omp.field", "omp.dock.covering", "omp.cleanse.verdict", "omp.cleanse.lane",
		"omp.composer.mode", "omp.composer.crumb", "omp.composer.agent", "omp.composer.exit", "omp.composer.rate", "omp.composer.dictation",
		"omp.status.panel", "omp.status.hook", "omp.welcome.block", "omp.app.screen",
		"omp.tray", "omp.tray.card", "omp.tray.name", "omp.tray.meta", "omp.tray.line", "omp.tray.time",
		"omp.tray.done", "omp.tray.done.item", "omp.tray.done.more", "omp.tray.peek", "omp.tray.peek.head", "omp.tray.peek.meta", "omp.tray.peek.task",
		"omp.tray.tail", "omp.tray.ev", "omp.tray.ev.tool", "omp.tray.ev.text",
		// omp 19.2.1 additions: native prefs search input.
		"omp.prefs.search",
		// omp 19.3.0-19.4.0 additions: modeless mention picker, session/provider pickers, fleet tape/receipts, ask figures/swipe deck, live call/dictation/schedule/AIU.
		"omp.mention-picker", "omp.picker.sessions",
		"omp.provider-icon", "omp.provider-icon.grid", "omp.provider-icon.preview", "omp.provider-icon.tile",
		"omp.ask.figure", "omp.figure.chart.pending",
		"omp.swipe-deck", "omp.swipe.buttons", "omp.swipe.card", "omp.swipe.copy", "omp.swipe.deck",
		"omp.swipe.done", "omp.swipe.done.keys", "omp.swipe.done.tally", "omp.swipe.done.title",
		"omp.swipe.gone", "omp.swipe.media", "omp.swipe.next", "omp.swipe.pips", "omp.swipe.stamp", "omp.swipe.title",
		"omp.agent.acts", "omp.agent.ev", "omp.agent.out", "omp.agent.tail",
		"omp.composer.to", "omp.composer.to.doing", "omp.composer.to.name",
		"omp.fleet.receipt", "omp.fleet.receipt.acts", "omp.fleet.receipt.glyph", "omp.fleet.receipt.head",
		"omp.fleet.receipt.line", "omp.fleet.receipt.meta", "omp.fleet.receipt.name", "omp.fleet.receipt.verb",
		"omp.fleet.sent", "omp.fleet.sent.to",
		"omp.job.acts", "omp.overlay.tape", "omp.tape", "omp.tape.lane", "omp.tape.span",
		"omp.tray.acts", "omp.tray.why",
		"omp.app.live.dot", "omp.app.live.phase", "omp.app.live.transcript", "omp.app.live.wave",
		"omp.composer.dictation.wave", "omp.composer.model.provider", "omp.schedule", "omp.stop", "omp.usage.session-aiu",
		// omp 19.4.1 additions: read-file gallery and finished background job status blocks.
		"omp.reads", "omp.reads.images", "omp.reads.files", "omp.reads.image", "omp.reads.peek", "omp.status-block",
		// omp 19.4.5-19.4.8 additions: startup changelog card, session graph overlay/picker, and rewind map.
		"omp.changelog", "omp.overlay.sessions.graph", "omp.picker.sessions.graph", "omp.rewind.map",
		// omp 19.4.9-19.4.11 additions: Work Tape command rows, stalled request status, dock job tree, and step captions.
		"omp.tape.cmd", "omp.assistant.request", "omp.assistant.request.actions", "omp.marker.request",
		"omp.hud.jobs", "omp.hud.job", "omp.hud.job.dot", "omp.hud.job.dot.queued", "omp.hud.job.hook",
		"omp.hud.job.more", "omp.hud.job.name", "omp.hud.job.tail", "omp.hud.job.time",
		"omp.usage.step",
		// omp 19.5.0-19.5.1 additions: side-by-side picture row, rewind fork marker, earlier eval status count, subagent shared
		// context, eval facts and live /tan tangent cards. omp 19.5 no longer sends omp.rewind.map, which stays listed for 19.4.5-19.4.11.
		"omp.embeds", "omp.rewind.fork", "omp.run.status.earlier", "omp.task.context", "omp.tool.eval.status.facts",
		"omp.tan.notes", "omp.tan.note", "omp.tan.note.active", "omp.tan.note.acts", "omp.tan.note.call", "omp.tan.note.call.detail",
		"omp.tan.note.call.tool", "omp.tan.note.error", "omp.tan.note.facts", "omp.tan.note.folded", "omp.tan.note.head",
		"omp.tan.note.line", "omp.tan.note.name", "omp.tan.note.phase", "omp.tan.note.pulse", "omp.tan.note.report",
		"omp.tan.note.stream", "omp.tan.note.tail", "omp.tan.note.tool", "omp.tan.note.tools", "omp.tan.note.window", "omp.tan.note.work",
		// omp 19.6.0-19.6.1 additions: inline notices, todo reminders, idle recap, tan naming, eval status details,
		// audio/video attachments, and background wait notifications.
		"omp.notice.async", "omp.notice.todo", "omp.notice.ttsr", "omp.recap", "omp.tan.note.naming",
		"omp.tool.eval.agents", "omp.tool.eval.status.error", "omp.tool.eval.status.icon", "omp.tool.eval.status.items",
		"omp.tool.eval.status.progress", "omp.tool.eval.status.target", "omp.tool.eval.status.verb",
		"omp.user.audio", "omp.user.audios", "omp.user.video", "omp.wait.notify",
		"omp.pause.hero", "omp.pause.glyph", "omp.pause.clock", "omp.pause.session",
		"omp.pause.settlement-status", "omp.pause.settlement", "omp.pause.facts", "omp.pause.fact",
		// omp 19.7.0 additions: raised dock dialogs, native approval/hook/custom wrappers, tabbed jobs header, spoken turns, editable ask notes.
		"omp.approval", "omp.approval.bar", "omp.approval.cmd", "omp.approval.code", "omp.approval.hint", "omp.approval.icon",
		"omp.approval.notes", "omp.approval.ps1", "omp.approval.segment", "omp.approval.shell", "omp.approval.term", "omp.approval.timer",
		"omp.ask.note.editor", "omp.assistant.label", "omp.assistant.spoken", "omp.custom", "omp.custom.delegation", "omp.custom.voice",
		"omp.dock.dialog", "omp.hook", "omp.hud.job.icon", "omp.jobs.bar", "omp.jobs.prefix", "omp.jobs.run", "omp.jobs.tabs",
		"omp.overlay", "omp.user.spoken",
		// omp 19.7.1 additions: Wrapped startup offer and presentation roles, hero title, and composer chip preview popover.
		"omp.overlay.wrapped", "omp.wrapped", "omp.wrapped.offer", "omp.title", "omp.composer.chipPreview",
		// omp 19.8.2 additions (via TSP_ROLES): omp.btw.aside, omp.btw.aside.head, omp.btw.aside.question, omp.btw.aside.answer, omp.btw.aside.request, omp.btw.aside.error, omp.btw.aside.note.
		// omp 19.8.9 additions: omp.app.live.controls (omp.app.live, omp.btw.aside.folded, omp.btw.aside.tools, omp.btw.aside.tool come from TSP_ROLES; omp.thinking.live and omp.thinking.spin match isReplicatedRole).
		"omp.app.live.controls",
		// omp 19.8.10-19.8.11 additions: floating PTY console roles (omp.overlay.console, omp.btw.aside.turn and omp.btw.inject.action come from TSP_ROLES).
		"omp.console.head", "omp.console.command",
		// omp 19.8.12-19.9.0 additions (via TSP_ROLES): omp.btw.figure, omp.embed, omp.pause.unsettled-turn-count, omp.pause.unfinished-job-count, omp.setup.changed-default*.
		// omp 19.9.1 additions: native /mcp reauth OAuth instructions and link.
		"omp.mcp.line", "omp.mcp.auth-link",
	]));
}

/** True when `role` is a recognized TSP role (lazy-initialized so entry bundles tree-shake it out). */
export function isKnownRole(role?: string): boolean {
	return !role || roleSet().has(role) || role.startsWith(`${TSP_ROLES.planToc}.`) || isReplicatedRole(role) || isHookDialog(role) || hookPartPrefixes.some(prefix => role === prefix || role.startsWith(`${prefix}.`));
}
