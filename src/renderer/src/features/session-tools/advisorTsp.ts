import type { AdvisorFile, AdvisorScope } from "@shared/contracts/advisor";
import type { TspHostSnapshot } from "@shared/tsp-host";
import { advisorOverlay, type AdvisorOverlay, type TspAdvisorAction } from "@shared/tsp/advisor";
import { commandNodeText } from "@shared/tsp/command-result";
import { nodeHasLeft } from "@shared/tsp/dialogs";
import { TSP_ADVISOR, TSP_NOTICE_ROLES, TSP_ROLES } from "@shared/tsp/roles";
import { presentationClaims } from "../../state/tsp/presentation-claims";
import { screenActivity } from "../../state/tsp/screen-activity";
import { isApprovalRequest, type SessionController } from "../../state/session";
import { TspEditorWatch } from "./drive";

/** File preservation stays main-owned, exactly as on the classic application path. */
export async function applyAdvisorSemantic(session: SessionController, scope: AdvisorScope): Promise<AdvisorFile> {
	const watch = new TspEditorWatch(session);
	let token: string | null = null;
	let finalized = false;
	let ownedKey: string | null = null;
	let driving = false;
	let release = () => {};
	let releaseDrive = () => {};
	const assertCurrent = () => {
		if (watch.ended || watch.snapshot?.closing || session.getSnapshot().readOnly) throw new Error("The chat changed before advisor configuration finished applying.");
		const guest = session.getSnapshot().guest;
		if (guest?.pendingUiRequests?.some(isApprovalRequest) || guest?.uiRequest && isApprovalRequest(guest.uiRequest)) throw new Error("Answer the approval before applying advisor configuration.");
	};
	const requireSnapshot = (): TspHostSnapshot => {
		assertCurrent();
		const snapshot = watch.snapshot;
		if (!snapshot) throw new Error("The chat changed before advisor configuration finished applying.");
		return snapshot;
	};
	const requireOverlay = (message: string): { snapshot: TspHostSnapshot; overlay: AdvisorOverlay } => {
		const snapshot = requireSnapshot();
		const overlay = advisorOverlay(snapshot.surfaces);
		if (!overlay) throw new Error(message);
		return { snapshot, overlay };
	};
	const claim = () => {
		const snapshot = watch.snapshot;
		const target = driving && !watch.ended && snapshot && !snapshot.closing && !session.getSnapshot().readOnly ? advisorOverlay(snapshot.surfaces) : null;
		const key = target ? JSON.stringify([target.surface.open.id, target.node.id]) : null;
		if (key === ownedKey) return;
		release(); ownedKey = key;
		if (target && snapshot) release = presentationClaims.acquire({ hostId: snapshot.hostId, epoch: snapshot.epoch, surfaceId: target.surface.open.id, nodeId: target.node.id });
	};
	const waitFor = (done: () => boolean, failure: string): Promise<void> => {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		let off = () => {};
		const finish = (error?: unknown) => { clearTimeout(timer); off(); if (error) reject(error); else resolve(); };
		const timer = setTimeout(() => finish(new Error(failure)), 8000);
		const check = () => {
			try { assertCurrent(); if (done()) finish(); }
			catch (error) { finish(error); }
		};
		off = watch.subscribe(check); check();
		return promise;
	};
	const send = async (target: AdvisorOverlay, act: TspAdvisorAction["act"]) => {
		const snapshot = requireSnapshot();
		await window.vomp.invoke("host:tsp-advisor", snapshot.hostId, snapshot.generation, { sf: target.surface.open.id, id: target.node.id, scope: target.scope, act }, snapshot.epoch);
	};
	const off = watch.subscribe(() => {
		if (watch.ended || watch.snapshot?.closing || session.getSnapshot().readOnly) releaseDrive();
		claim();
	});
	try {
		assertCurrent();
		await watch.ready();
		token = await window.vomp.invoke("advisor:beginApply", session.projectPath, scope);
		const initialSnapshot = requireSnapshot();
		if (!watch.available) throw new Error("Close the open omp menu before applying advisor configuration.");
		driving = true;
		releaseDrive = screenActivity.hold(initialSnapshot, "drive");
		await session.command(TSP_ADVISOR.command);
		await waitFor(() => !!advisorOverlay(watch.snapshot?.surfaces ?? []), "omp did not open its advisor configuration.");
		claim();
		let { overlay: target } = requireOverlay("omp closed its advisor configuration before applying.");
		if (target.scope !== scope) {
			const expectedSurfaceId = target.surface.open.id;
			const expectedNodeId = target.node.id;
			await send(target, "scope");
			await waitFor(() => {
				const currentSnapshot = watch.snapshot;
				if (!currentSnapshot) throw new Error("The chat changed before advisor configuration finished applying.");
				const current = advisorOverlay(currentSnapshot.surfaces);
				if (!current || current.node.id !== expectedNodeId || current.surface.open.id !== expectedSurfaceId) {
					throw new Error("omp closed its advisor configuration before choosing the scope.");
				}
				return current.scope === scope;
			}, "omp did not open the requested advisor configuration scope.");
			const switched = requireOverlay("omp closed its advisor configuration before choosing the scope.");
			if (switched.overlay.node.id !== expectedNodeId || switched.overlay.surface.open.id !== expectedSurfaceId || switched.overlay.scope !== scope) {
				throw new Error("omp closed its advisor configuration before choosing the scope.");
			}
			target = switched.overlay;
		}
		const beforeSnapshot = requireSnapshot();
		type DocNode = (typeof beforeSnapshot.surfaces)[number]["document"];
		const isAdvisorNotice = (node: DocNode): boolean =>
			node.k === "toast"
			|| (node.k === "col" && node.p?.role === TSP_ROLES.toastStatus && node.p?.hidden === true)
			|| (typeof node.p?.role === "string" && Object.hasOwn(TSP_NOTICE_ROLES, node.p.role));
		const collectNotices = (root: DocNode, out: DocNode[] = []): DocNode[] => {
			if (isAdvisorNotice(root)) out.push(root);
			if (!root.p?.hidden) for (const child of root.c ?? []) collectNotices(child, out);
			return out;
		};
		const noticeKey = (node: DocNode) => `${node.k}:${node.p?.hidden ? "h" : "v"}:${commandNodeText(node)}`;
		const before = new Map(beforeSnapshot.surfaces.flatMap(surface => collectNotices(surface.document).map(node => [`${surface.open.id}:${node.id}`, noticeKey(node)] as const)));
		await send(target, "apply");
		await waitFor(() => {
			const currentSnapshot = watch.snapshot;
			if (!currentSnapshot) throw new Error("The chat changed before advisor configuration finished applying.");
			let saved = false;
			for (const surface of currentSnapshot.surfaces) {
				if (surface.closed || surface.suspended || surface.documentGeneration !== currentSnapshot.generation) continue;
				for (const node of collectNotices(surface.document)) {
					if (before.get(`${surface.open.id}:${node.id}`) === noticeKey(node)) continue;
					const text = commandNodeText(node);
					if (text.startsWith(TSP_ADVISOR.errorPrefix)) throw new Error(text);
					if (node.p?.role === TSP_ROLES.toastStatus && (text.startsWith(scope === "project" ? TSP_ADVISOR.savedProject : TSP_ADVISOR.savedUser) || (node.k === "col" && node.p?.hidden === true))) saved = true;
				}
			}
			return saved && nodeHasLeft(currentSnapshot.surfaces, target.surface.open.id, target.node.id);
		}, "omp did not confirm applying the advisor configuration.");
		finalized = true;
		return await window.vomp.invoke("advisor:finishApply", token);
	} catch (error) {
		const target = advisorOverlay(watch.snapshot?.surfaces ?? []);
		if (!watch.ended && target && ownedKey === JSON.stringify([target.surface.open.id, target.node.id])) await send(target, "close").catch(() => undefined);
		if (token && !finalized) await window.vomp.invoke("advisor:finishApply", token);
		throw error;
	} finally { off(); release(); releaseDrive(); watch.dispose(); }
}
