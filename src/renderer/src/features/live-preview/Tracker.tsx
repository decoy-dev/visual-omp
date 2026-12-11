import type { AssistantMessage } from "@oh-my-pi/pi-wire";
import type { PreviewChange } from "@shared/contracts/preview";
import { useEffect } from "react";
import type { ActiveTool } from "../../collab/lib/client";
import { controllerFor, useApp } from "../../state/app";
import { liveGuest, type SessionController, type SessionView } from "../../state/session";
import { backgroundJobs, ompRunning } from "../panes/derive";
import { activeVideoPaths, deriveSubjects, namedPaths, relatedPaths, sequencePatterns, type SubjectInput } from "./subjects";
import { EMPTY_CHAT, useLivePreview } from "./store";
import { cancelPreviewRedirect } from "./redirect";

const EMPTY_TOOLS: ReadonlyMap<string, ActiveTool> = new Map();
const EMPTY_ENTRIES: SubjectInput["entries"] = [];

interface TrackerTrigger {
	readonly entries: SubjectInput["entries"];
	readonly activeTools: ReadonlyMap<string, ActiveTool>;
	readonly backgroundTools: ReadonlyMap<string, ActiveTool>;
	readonly working: boolean;
	readonly ompLive: boolean;
	readonly processStartedAt: number | null | undefined;
	readonly folder: string;
	readonly stream: AssistantMessage | null;
	readonly streamDone: boolean;
}

function streamWithToolCalls(stream: AssistantMessage | null): AssistantMessage | null {
	return stream !== null && stream.content.some(block => block.type === "toolCall") ? stream : null;
}

function selectTrackerTrigger(view: SessionView, folder: string): TrackerTrigger {
	const guest = liveGuest(view);
	const stream = streamWithToolCalls(guest?.stream ?? null);
	return {
		entries: guest?.entries ?? EMPTY_ENTRIES,
		activeTools: guest?.activeTools ?? EMPTY_TOOLS,
		backgroundTools: guest?.backgroundTools ?? EMPTY_TOOLS,
		working: view.working,
		ompLive: ompRunning(view),
		processStartedAt: view.host?.processStartedAt,
		folder,
		stream,
		streamDone: stream !== null ? (guest?.streamDone ?? true) : true,
	};
}

function sameTrackerTrigger(a: TrackerTrigger, b: TrackerTrigger): boolean {
	return a.entries === b.entries
		&& a.activeTools === b.activeTools
		&& a.backgroundTools === b.backgroundTools
		&& a.working === b.working
		&& a.ompLive === b.ompLive
		&& a.processStartedAt === b.processStartedAt
		&& a.folder === b.folder
		&& a.stream === b.stream
		&& a.streamDone === b.streamDone;
}

/** Snapshot callbacks only schedule work; one derivation per 100 ms covers a chat's latest snapshot. */
export function trackSession(session: SessionController, autoOpen: () => boolean): () => void {
	let alive = true;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let watchId: string | null = null;
	const retiring = new Set<string>();
	let starting = false;
	let watching = false;
	let namedKey = "";
	let opened = false;
	let wasWorking = false;
	let lastTrigger: TrackerTrigger | null = null;
	let changes: PreviewChange[] = [];
	const stopWatch = () => {
		if (!watchId) return;
		const id = watchId;
		retiring.add(id);
		watchId = null;
		void window.vomp.invoke("preview:unwatch", id).catch(() => {}).finally(() => retiring.delete(id));
	};
	const run = () => {
		timer = undefined;
		if (!alive) return;
		const view = session.getSnapshot();
		const trigger = selectTrackerTrigger(view, session.projectPath);
		lastTrigger = trigger;
		if (trigger.working && !wasWorking) { opened = false; changes = []; cancelPreviewRedirect(session.tabId); }
		wasWorking = trigger.working;
		const jobs = backgroundJobs(trigger.entries, trigger.ompLive, trigger.activeTools, trigger.backgroundTools, trigger.folder, undefined, trigger.processStartedAt);
		const input: SubjectInput = {
			stream: trigger.stream, streamDone: trigger.streamDone, activeTools: trigger.activeTools, backgroundTools: trigger.backgroundTools,
			entries: trigger.entries, changes, working: trigger.working, folder: trigger.folder, platform: window.vomp.platform, now: Date.now(), jobs,
		};
		const before = useLivePreview.getState().chats[session.tabId] ?? EMPTY_CHAT;
		const subjects = deriveSubjects(input, before.subjects);
		useLivePreview.getState().update(session.tabId, subjects, relatedPaths(input));
		if (!opened && subjects.some(subject => subject.state === "writing" || subject.state === "running")) {
			opened = true;
			if (autoOpen()) useApp.getState().showPane("outputs", session.tabId);
		}
		watching = trigger.working || jobs.some(job => job.state === "running");
		const named = namedPaths(input);
		const sequences = sequencePatterns(input);
		const rendering = activeVideoPaths(input);
		const key = JSON.stringify([named, sequences, rendering]);
		if (watching && !watchId && !starting) {
			starting = true;
			namedKey = key;
			void window.vomp.invoke("preview:watch", { folder: trigger.folder, named, sequences, rendering }).then(id => {
				if (!alive || !watching) { void window.vomp.invoke("preview:unwatch", id).catch(() => {}); return; }
				watchId = id;
				schedule();
			}).catch(() => {}).finally(() => { starting = false; });
		} else if (watchId && watching && key !== namedKey) {
			namedKey = key;
			void window.vomp.invoke("preview:watchNamed", watchId, named, sequences, rendering).catch(() => {});
		} else if (!watching) stopWatch();
	};
	const schedule = () => { timer ??= setTimeout(run, 100); };
	const offSnapshot = session.subscribe(() => {
		if (timer !== undefined) return;
		const next = selectTrackerTrigger(session.getSnapshot(), session.projectPath);
		if (lastTrigger !== null && sameTrackerTrigger(lastTrigger, next)) return;
		schedule();
	});
	const offChange = window.vomp.on("preview:changed", change => {
		if (change.watchId !== watchId && !retiring.has(change.watchId)) return;
		const pattern = change.sequence ? JSON.stringify(change.sequence.pattern) : null;
		changes = [...changes.filter(item => pattern ? JSON.stringify(item.sequence?.pattern) !== pattern : item.path !== change.path), change];
		schedule();
	});
	run();
	return () => { alive = false; clearTimeout(timer); offSnapshot(); offChange(); stopWatch(); cancelPreviewRedirect(session.tabId); useLivePreview.getState().forget(session.tabId); };
}

export function Tracker() {
	useEffect(() => {
		const subscriptions = new Map<string, () => void>();
		const sync = () => {
			const app = useApp.getState();
			const enabled = app.prefs?.livePreview === true;
			const ids = new Set(enabled ? app.tabs.map(tab => tab.id) : []);
			for (const [id, stop] of subscriptions) if (!ids.has(id)) { stop(); subscriptions.delete(id); }
			for (const id of ids) {
				const session = controllerFor(id);
				if (session && !subscriptions.has(id)) subscriptions.set(id, trackSession(session, () => useApp.getState().prefs?.livePreviewOpenOutputs === true));
			}
		};
		const offApp = useApp.subscribe(sync);
		sync();
		return () => { offApp(); for (const stop of subscriptions.values()) stop(); };
	}, []);
	return null;
}
