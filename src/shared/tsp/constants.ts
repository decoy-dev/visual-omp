import type { TspMenuEntry, TspNode } from "../tsp";

/** All omp names on which visual-omp makes a behavioral decision. */
export const TSP_ROLES = {
	session: "omp.session", editor: "omp.editor", editorShell: "omp.editor.shell", composerFocus: "omp.composer.focus",
	editorBash: "omp.editor.bash", editorPython: "omp.editor.python", editorBtw: "omp.editor.btw", editorBtwAsk: "omp.editor.btw-ask",
	editorAsk: "omp.editor.ask", editorAskHidden: "omp.editor.ask.hidden", askCard: "omp.ask.card",
	askCardHead: "omp.ask.card.head", askFold: "omp.ask.fold", askOpen: "omp.ask.open", askLegend: "omp.ask.legend", workingStop: "omp.working.stop",
	actions: "omp.actions",
	autocomplete: "omp.autocomplete",
	mentionPicker: "omp.mention-picker",
	pickerSessions: "omp.picker.sessions",
	swipeDeck: "omp.swipe-deck",
	swipeDeckContainer: "omp.swipe.deck",
	swipeButtons: "omp.swipe.buttons",
	swipeCard: "omp.swipe.card",
	swipeNext: "omp.swipe.next",
	swipeGone: "omp.swipe.gone",
	swipeStamp: "omp.swipe.stamp",
	swipeTitle: "omp.swipe.title",
	swipeCopy: "omp.swipe.copy",
	swipeMedia: "omp.swipe.media",
	swipePips: "omp.swipe.pips",
	swipeDone: "omp.swipe.done",
	swipeDoneTitle: "omp.swipe.done.title",
	swipeDoneTally: "omp.swipe.done.tally",
	swipeDoneKeys: "omp.swipe.done.keys",
	askForm: "omp.ask.form", askSection: "omp.ask.section", askField: "omp.ask.field",
	askText: "omp.ask.text", askHeading: "omp.ask.heading", askLabel: "omp.ask.label",
	askOptions: "omp.ask.options", askOption: "omp.ask.option", askCheck: "omp.ask.check",
	askWell: "omp.ask.well", askWellMulti: "omp.ask.well.multi", askSummary: "omp.ask.summary",
	askBullets: "omp.ask.bullets", askPre: "omp.ask.pre", askTable: "omp.ask.table", askError: "omp.ask.error",
	askHead: "omp.ask.head", askQuestions: "omp.ask.questions", askAnswers: "omp.ask.answers", askNotice: "omp.ask.notice", askNote: "omp.ask.note",
	composerModel: "omp.composer.model", composerEffort: "omp.composer.effort", composerModelEffort: "omp.composer.model.effort",
	compaction: "omp.compaction", working: "omp.working", workingLabel: "omp.working.label", loader: "omp.loader",
	queue: "omp.queue", queueItem: "omp.queue.item", approval: "omp.approval", approvalChoices: "omp.approval.choices", composerChips: "omp.composer.chips",
	dockDialog: "omp.dock.dialog",
	user: "omp.user", assistant: "omp.assistant", thinking: "omp.thinking", tool: "omp.tool", agent: "omp.agent",
	userShell: "omp.bash", userPython: "omp.eval",
	toastStatus: "omp.toast.status", noticeInfo: "omp.notice.info", noticeSuccess: "omp.notice.success", noticeError: "omp.notice.error", noticeWarning: "omp.notice.warning", activity: "omp.activity",
	tree: "omp.overlay.tree", treeSelector: "omp.overlay.tree-selector", btwHistory: "omp.overlay.btwHistory",
	hookSelect: "omp.overlay.hook-select", hookConfirm: "omp.overlay.hook-confirm", hookInput: "omp.overlay.hook-input", hookEditor: "omp.overlay.hook-editor",
	hookSelectTitle: "omp.hook-select.title", hookSelectDetail: "omp.hook-select.detail",
	hookInputTitle: "omp.hook-input.title", hookInputDescription: "omp.hook-input.detail",
	hookEditorTitle: "omp.hook-editor.title", hookEditorDescription: "omp.hook-editor.detail",
	planReview: "omp.overlay.planReview", planBody: "omp.plan.body", planDoc: "omp.plan.doc", planDock: "omp.plan.dock",
	planApprove: "omp.plan.approve", planModel: "omp.plan.model", planOptions: "omp.plan.options",
	planSlider: "omp.plan.slider", planStrategy: "omp.plan.strategy", planTools: "omp.plan.tools",
	planPrompt: "omp.plan.prompt", planToc: "omp.plan.toc", planNote: "omp.plan.note", planFeedback: "omp.plan.feedback",
	planSave: "omp.overlay.planSave", advisor: "omp.overlay.advisor",
	btwThread: "omp.btw.thread", btwTurn: "omp.btw.turn", btwQuestion: "omp.btw.question", btwFollowup: "omp.btw.followup",
	btwAnswer: "omp.btw.answer", btwMeta: "omp.btw.meta", btwError: "omp.btw.error", btwPending: "omp.btw.pending",
	btwList: "omp.btw.list", btwListIdle: "omp.btw.list.idle", btwComposer: "omp.btw.composer",
	btwInject: "omp.btw.inject", btwInjectAction: "omp.btw.inject.action",
	btwNote: "omp.btw.note", btwNoteQuestion: "omp.btw.note.question", btwNotice: "omp.btw.notice", btwCopied: "omp.btw.copied",
	btwAside: "omp.btw.aside", btwAsideHead: "omp.btw.aside.head", btwAsideQuestion: "omp.btw.aside.question",
	btwAsideAnswer: "omp.btw.aside.answer", btwAsideRequest: "omp.btw.aside.request",
	btwAsideError: "omp.btw.aside.error", btwAsideNote: "omp.btw.aside.note",
	btwAsideFolded: "omp.btw.aside.folded", btwAsideTools: "omp.btw.aside.tools", btwAsideTool: "omp.btw.aside.tool",
	btwAsideTurn: "omp.btw.aside.turn",
	btwBody: "omp.btw.body", btwReader: "omp.btw.reader", btwHistoryList: "omp.btw.history",
	btwEmpty: "omp.btw.empty", btwEmptyTitle: "omp.btw.empty.title", btwEmptyHint: "omp.btw.empty.hint",
	btwFigure: "omp.btw.figure",
	embed: "omp.embed",
	overlayHints: "omp.overlay.hints", retryHint: "omp.hint.retry",
	composerFact: "omp.composer.fact", composerCache: "omp.composer.cache", composerCacheCard: "omp.composer.cache.card",
	report: "omp.overlay.report", reportBody: "omp.report.body", omfg: "omp.overlay.omfg", cleanse: "omp.overlay.cleanse", sheetHead: "omp.sheet.head",
	pause: "omp.overlay.pause", pauseUnsettledTurnCount: "omp.pause.unsettled-turn-count", pauseUnfinishedJobCount: "omp.pause.unfinished-job-count",
	consoleOverlay: "omp.overlay.console",
	setupChangedDefault: "omp.setup.changed-default", setupChangedDefaultIntro: "omp.setup.changed-default.intro",
	setupChangedDefaultTitle: "omp.setup.changed-default.title", setupChangedDefaultWhy: "omp.setup.changed-default.why",
	setupChangedDefaultCards: "omp.setup.changed-default.cards", setupChangedDefaultCard: "omp.setup.changed-default.card",
	setupChangedDefaultTag: "omp.setup.changed-default.tag", setupChangedDefaultValue: "omp.setup.changed-default.value",
	setupChangedDefaultFoot: "omp.setup.changed-default.foot",
	wrapped: "omp.overlay.wrapped", appScreen: "omp.app.screen", appLive: "omp.app.live", title: "omp.title",
} as const;
const nativeHookRoles: ReadonlySet<string> = new Set([TSP_ROLES.hookSelect, TSP_ROLES.hookConfirm, TSP_ROLES.hookInput, TSP_ROLES.hookEditor]);
export const TSP_ACTIONS = {
	submit: "submit", cancel: "cancel", page: "page", scope: "scope", tab: "tab", strip: "strip",
	confirm: "confirm", close: "close", yes: "yes", no: "no", assign: "assign", switch: "switch", summarize: "summarize",
	label: "label", labelSave: "label-save", filter: "filter", clear: "clear", copy: "copy",
	resume: "resume", click: "click", next: "next", prev: "prev", show: "show", hide: "hide",
	thinkingCycle: "thinking.cycle", use: "use",
	copyPlan: "copyPlan", externalEditor: "externalEditor", save: "save",
	btwFollowUp: "follow-up", btwSend: "send", btwDiscard: "discard", btwStop: "stop", btwCopy: "copy-answer", btwInject: "inject",
	btwExpand: "btw-expand", btwFold: "btw-fold",
	asideToggle: "aside-toggle",
	context: "status.context", cost: "status.cost", model: "status.model", path: "status.path", usage: "status.usage", tree: "status.tree",
	unpin: "unpin", follow: "follow",
	undo: "undo", skip: "skip", remove: "remove",
	shellViz: "shell-viz",
	family: "family",
	closeTab: "close-tab",
	compactionCancel: "compaction.cancel",
	play: "play", later: "later",
	pick: "pick",
	liveMic: "mic", liveSpeaker: "speaker", liveModel: "model", liveMute: "mute", liveEnd: "end",
	consoleMinimize: "minimize", consoleKill: "kill",
} as const;
const knownActions: ReadonlySet<string> = new Set([...Object.values(TSP_ACTIONS), "toggle", "select", "activate", "open", "zoom"]);
/** Form controls are enabled only for declared targets inside a current ask root. */
export function isAskFormAction(action: string): boolean {
	if (action === TSP_ACTIONS.next || action === TSP_ACTIONS.show || action === TSP_ACTIONS.hide) return true;
	// omp 19.4.1 MCP elicitation forms place explicit Decline and Cancel buttons (`action:<id>`) beside Submit.
	if (!action.includes("\n") && !action.includes("\r")) {
		const actionMatch = /^action:[A-Za-z0-9._-]{1,64}$/.exec(action);
		if (actionMatch !== null && actionMatch[0] === action) return true;
	}
	const match = /^edit:(0|[1-9]\d*)$/.exec(action);
	return match !== null && match[0] === action && Number.isSafeInteger(Number(match[1]));
}
/** omp 19.1.0's jobs sheet source menu picks one stream source (`source:<id>`). */
export function isJobsSourceAction(action: string): boolean {
	return /^source:[^\u0000-\u001f\u007f]+$/.test(action);
}
export function isPlanReviewChoiceAction(action: string): boolean {
	return action === "execute" || action === "compact" || action === "keep" || action === "refine";
}
export function isPlanTierAction(action: string): boolean {
	return /^tier:(?:0|[1-9]\d{0,3})$/.test(action);
}
export function isHookPickAction(action: string): boolean {
	return /^pick:(?:0|[1-9]\d{0,5})$/.test(action);
}
/** Extract declared action ids from `actions.menu` / `actions.hold`, ignoring separators, section headers and hidden entries. */
export function menuEntryActions(entries: readonly TspMenuEntry[] | undefined): string[] {
	if (!entries) return [];
	const actions: string[] = [];
	for (const entry of entries) {
		if (typeof entry === "string") {
			if (entry !== "-" && entry !== "---") actions.push(entry);
		} else if ("id" in entry && !entry.hidden) actions.push(entry.id);
	}
	return actions;
}
export function isLiveVoiceAction(action: string): boolean {
	return action === TSP_ACTIONS.liveMic
		|| action === TSP_ACTIONS.liveSpeaker
		|| action === TSP_ACTIONS.liveModel
		|| action === TSP_ACTIONS.liveMute
		|| action === TSP_ACTIONS.liveEnd;
}
export function isConsoleAction(action: string): boolean {
	return action === TSP_ACTIONS.consoleMinimize || action === TSP_ACTIONS.consoleKill;
}
export function isKnownAction(action: string): boolean {
	return knownActions.has(action) || isAskFormAction(action) || isAskCardAction(action) || isJobsSourceAction(action) || isPlanReviewChoiceAction(action) || isPlanTierAction(action) || isHookPickAction(action);
}
/** Recorded actions without an app interaction path stay display-only. */
// The BTW note controls (omp 18.21.0+) stay omp's own: the app opens the side-question history with `/btw` instead.
export const TSP_READ_ONLY_ACTIONS: Readonly<Record<string, true>> = {
	external: true, expand: true, interrupt: true, "copy-message": true, rewind: true, task: true, approve: true, deny: true, note: true, "save-note": true, "queue.edit": true, "status.git": true, "status.cache": true, "jobs.open": true, edit: true, add: true, delete: true, "btw-copy": true, "btw-copy-conversation": true, "btw-branch": true, "btw-blur": true, "btw-history": true, "btw-focus": true, "btw-reply": true, "btw-steer": true, "btw-inject": true, "btw-stop": true,
	"agents.open": true, "fleet.tape": true, "fleet.thread": true, "tray.open": true, "tray.peek": true, "tray.stop": true, "tray.retry": true, "tray.kill": true, "tray.dismiss": true, "tray.thread": true, "tray.switchModel": true, "tray.batch.steer": true, "tray.batch.stop": true, "tray.batch.kill": true, "tray.batch.switchModel": true, "agent.fold": true, "agent.steer": true,
	preview: true, "open-editor": true, "composer.back": true,
};
/**
 * omp 19.0.0's ask card in the transcript opens a folded question (`open:<question>`) and picks or flips an option pill
 * (`pick:<question>:<option>`) without submitting. The omp screen sends them only for the control inside a visible card
 * that declares that exact action, as it does for the form controls above.
 */
export function isAskCardAction(action: string): boolean {
	return /^(?:open:(?:0|[1-9]\d{0,5})|pick:(?:0|[1-9]\d{0,5}):(?:0|[1-9]\d{0,5}))$/.test(action);
}
export function isReadOnlyAction(action: string): boolean {
	return Object.hasOwn(TSP_READ_ONLY_ACTIONS, action);
}
export const TSP_STATUS = { closing: "Closing session…", stillClosing: "Still closing…" } as const;
export const TSP_TREE = {
	summaryTitle: "Summarize branch?", noSummary: "No summary",
	navigated: "Navigated to selected point", already: "Already at this point",
} as const;
/** omp 18.15's picker omits the legacy tree-selector role. */
export function isTreeSelectorNode(node: TspNode): boolean {
	return node.k === "picker" && node.p?.layout === "tree" && node.p.noun === "entries"
		&& node.p.actions?.some(action => action.id === TSP_ACTIONS.switch && !action.disabled) === true
		|| node.k === "list" && (node.p?.role === TSP_ROLES.tree || node.p?.role === TSP_ROLES.treeSelector);
}
export const TSP_BTW_STATUS = { running: "Answering", cancelled: "Cancelled", error: "Failed", interrupted: "Interrupted" } as const;
/**
 * Plan Review option labels. `save` is "Save and quit" through omp 18.21; omp 18.22.0 replaced it with `saveCopy`,
 * "Save", which writes the plan to a file the user names and keeps the review open. omp 18.22.0 also lists
 * Refine only while its own review has annotations or deleted sections.
 */
export const TSP_PLAN_OPTIONS = {
	execute: "Approve and execute", compact: "Approve and compact context", keep: "Approve and keep context",
	refine: "Refine plan", save: "Save and quit", saveCopy: "Save",
} as const;
/** The option an omp label stands for: a prefix match ("Approve and keep context (~4k / 128k)"), except bare "Save". */
export function planOptionAction(label: string): keyof typeof TSP_PLAN_OPTIONS | null {
	if (label === TSP_PLAN_OPTIONS.saveCopy) return "saveCopy";
	return (Object.keys(TSP_PLAN_OPTIONS) as (keyof typeof TSP_PLAN_OPTIONS)[]).find(action => action !== "saveCopy" && label.startsWith(TSP_PLAN_OPTIONS[action])) ?? null;
}
export const TSP_ADVISOR = {
	command: "/advisor configure", title: "Advisors", fileSection: "file", addAction: "add",
	projectFile: "WATCHDOG.yml · project", userFile: "WATCHDOG.yml · user",
	projectScope: "Scope: project", userScope: "Scope: user",
	savedProject: "Saved project WATCHDOG.yml", savedUser: "Saved user WATCHDOG.yml", errorPrefix: "Advisor config:",
} as const;

/** Roles projected into transcript notices. Startup diagnostics use the warning role too. */
export const TSP_NOTICE_ROLES: Readonly<Record<string, "info" | "warning" | "error">> = Object.freeze({
	[TSP_ROLES.toastStatus]: "info", [TSP_ROLES.noticeInfo]: "info", [TSP_ROLES.noticeSuccess]: "info", [TSP_ROLES.noticeError]: "error", [TSP_ROLES.noticeWarning]: "warning",
});
/** Claims are added only alongside working TSP consumers. Classic cards have no entries. */
export const TSP_CLAIMS: Readonly<Record<string, string>> = Object.freeze(
	Object.fromEntries([
		...Object.keys(TSP_NOTICE_ROLES).map(role => [role, "transcript-notices"]),
		...[TSP_ROLES.composerModel, TSP_ROLES.composerEffort, TSP_ROLES.composerModelEffort].map(role => [role, "composer-model"]),
		...[...nativeHookRoles].map(role => [role, "hook-dialog-card"]),
		[TSP_ROLES.advisor, "advisor-apply"],
		...[TSP_ROLES.editorAsk, TSP_ROLES.editorAskHidden].map(role => [role, "collab-form-card"]),
		...[TSP_ROLES.userShell, TSP_ROLES.userPython].map(role => [role, "transcript-user-runs"]),
		[TSP_ROLES.report, "command-report"],
		...[TSP_ROLES.cleanse, TSP_ROLES.omfg].map(role => [role, "command-panel-result"]),
		[TSP_ROLES.btwHistory, "btw-pane"],
	]),
);
const replicated = [TSP_ROLES.user, TSP_ROLES.assistant, TSP_ROLES.thinking, TSP_ROLES.tool, TSP_ROLES.agent];
export function isReplicatedRole(role?: string): boolean {
	return !!role && replicated.some(prefix => role === prefix || role.startsWith(`${prefix}.`));
}
export interface AskFormPresentation {
	view: "fields" | "review" | "hidden";
	body: TspNode | null;
	navigation?: { active: string; items: string[] };
}

function* askNodes(node: TspNode): Generator<TspNode> {
	if (node.p?.hidden) return;
	yield node;
	for (const child of node.c ?? []) yield* askNodes(child);
}

/** Recorded HTML form presentations only. Legacy question lists remain generic. */
export function askFormPresentation(node: TspNode): AskFormPresentation | null {
	if (node.k !== "col" || node.p?.hidden || (node.p?.role !== TSP_ROLES.editorAsk && node.p?.role !== TSP_ROLES.editorAskHidden)) return null;
	const parts = [...askNodes(node)];
	const bodies = parts.filter(part => part.p?.role === TSP_ROLES.askForm);
	const tabs = parts.filter(part => part.p?.role === TSP_ROLES.askQuestions);
	const answers = parts.filter(part => part.p?.role === TSP_ROLES.askAnswers);
	const action = (name: string): boolean => parts.some(part => part.k === "button" && part.p?.actions?.click === name);
	if (node.p.role === TSP_ROLES.editorAskHidden) {
		// Legacy non-HTML asks share these roles and actions, but label cancellation Skip.
		return !bodies.length && !tabs.length && !answers.length && parts.some(part => part.k === "text" && part.p?.role === TSP_ROLES.askSummary) && action(TSP_ACTIONS.show) && parts.some(part => part.k === "button" && part.p?.actions?.click === TSP_ACTIONS.cancel && part.p.text === "Cancel")
			? { view: "hidden", body: null } : null;
	}
	let navigation: AskFormPresentation["navigation"];
	if (tabs.length) {
		const tab = tabs[0]!;
		if (tabs.length !== 1 || tab.k !== "tabs" || !tab.p?.active || !tab.p.items.length) return null;
		const items = tab.p.items.map(item => item.id);
		if (new Set(items).size !== items.length || !items.includes(tab.p.active) || !items.includes("review")) return null;
		navigation = { active: tab.p.active, items };
	}
	if (bodies.length === 1 && !answers.length && navigation?.active !== "review") {
		const body = bodies[0]!;
		if (body.k !== "col" || !body.c?.length) return null;
		let fields = 0;
		for (const field of askNodes(body)) {
			if (field.p?.role !== TSP_ROLES.askField) continue;
			if (field.k !== "col" || ![...askNodes(field)].some(part => part.k === "input" || part.k === "editor" || part.k === "list" && part.p?.role === TSP_ROLES.askOptions || part.k === "text" && (part.p?.role === TSP_ROLES.askWell || part.p?.role === TSP_ROLES.askWellMulti))) return null;
			fields++;
		}
		if (!fields) return null;
		return { view: "fields", body, ...(navigation ? { navigation } : {}) };
	}
	if (!bodies.length && navigation?.active === "review" && answers.length === 1 && answers[0]!.k === "kv" && action(TSP_ACTIONS.submit) && (action(TSP_ACTIONS.cancel) || action("action:cancel"))) {
		return { view: "review", body: null, navigation };
	}
	return null;
}

/** Always-present consumers retain static claims; conditional native cards require active ownership. */
export function isClaimed(node: TspNode): boolean {
	const consumer = node.p?.role ? TSP_CLAIMS[node.p.role] : undefined;
	return consumer === "transcript-notices" || consumer === "composer-model";
}
/** Only the data-first user-run shape is projected; unsupported shapes retain the generic fallback. */
export function isUserRunNode(node: TspNode): node is Extract<TspNode, { k: "tool" }> {
	return node.k === "tool" && (node.p?.role === TSP_ROLES.userShell && node.p.name === "bash" || node.p?.role === TSP_ROLES.userPython && node.p.name === "eval")
		&& typeof node.p.command === "string" && !!node.p.command.trim()
		&& (node.p.status === "running" || node.p.status === "done" || node.p.status === "error" || node.p.status === "cancelled");
}
export function isHookDialog(role?: string): boolean { return !!role && role.startsWith("omp.overlay.hook-"); }
/** omp 18.14's ordinary hook selector drops its role when picker support is advertised. */
export function isHookNode(node: TspNode): boolean {
	if (isHookDialog(node.p?.role)) return true;
	return node.k === "picker" && !node.p?.role && node.p?.noun === "options" && node.p.layout === "rows"
		&& node.p.actions?.length === 2 && node.p.actions.some(action => action.id === TSP_ACTIONS.confirm)
		&& node.p.actions.some(action => action.id === TSP_ACTIONS.close);
}
/** Only the recorded hook vocabulary has a native card; future hook roles keep the fallback. */
export function isNativeHookNode(node: TspNode): boolean {
	return node.p?.role ? nativeHookRoles.has(node.p.role) : isHookNode(node);
}
/** Select commits in omp's tree selector, so pointer selection must stay local. Session fork pickers preview on select instead. */
export function selectionCommits(role?: string, layout?: string): boolean {
	if (role === TSP_ROLES.pickerSessions) return false;
	return role === TSP_ROLES.tree || role === TSP_ROLES.treeSelector || layout === "tree";
}
