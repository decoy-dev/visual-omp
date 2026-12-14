import { Question } from "@phosphor-icons/react";
import type { TspHostSnapshot } from "@shared/tsp-host";
import { isClaimable, TSP_ROLES } from "@shared/tsp/roles";
import { walkNodes, type TspNodeTarget } from "@shared/tsp/view-state";
import { useLayoutEffect } from "react";
import { useTranslation } from "react-i18next";
import { useApp } from "../../state/app";
import type { SessionController } from "../../state/session";
import { usePresentationClaim, type PresentationTarget } from "../../state/tsp/presentation-claims";
import { useTsp } from "../../state/tsp/useTsp";
import { Button } from "../../ui";
import type { RunningFormAsk } from "./askSeries";
import { cardClass, Heading } from "./QuestionChoices";

export interface FormOwner extends PresentationTarget { generation: number; html: string; toolCallId: string }
export interface FormOwnerRef { current: FormOwner | null }
export interface NativeForms { snapshot: TspHostSnapshot; roots: TspNodeTarget[] }

export const EMPTY_FORM_ROOTS: readonly TspNodeTarget[] = [];

export function selectNativeForms(
	snapshot: TspHostSnapshot | null,
	hostId: string | null,
	generation: number | undefined,
): NativeForms | null {
	if (!snapshot || snapshot.hostId !== hostId || snapshot.generation !== generation || snapshot.lifecycle !== "live") return null;
	const roots: TspNodeTarget[] = [];
	for (const surface of snapshot.surfaces) {
		if (surface.closed || surface.suspended || surface.documentGeneration !== snapshot.generation) continue;
		for (const node of walkNodes(surface.document)) {
			if (node.p?.role === TSP_ROLES.editorAsk || node.p?.role === TSP_ROLES.editorAskHidden) {
				roots.push({ surface, node });
			}
		}
	}
	return roots.length > 0 ? { snapshot, roots } : null;
}

function sameQuestionMatches(
	a: TspHostSnapshot["questionMatches"],
	b: TspHostSnapshot["questionMatches"],
): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const left = a[i]!;
		const right = b[i]!;
		if (
			left.reqId !== right.reqId
			|| left.status !== right.status
			|| left.surfaceId !== right.surfaceId
			|| left.nodeId !== right.nodeId
		) return false;
	}
	return true;
}

export function sameNativeForms(a: NativeForms | null, b: NativeForms | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	if (
		a.snapshot.hostId !== b.snapshot.hostId
		|| a.snapshot.generation !== b.snapshot.generation
		|| a.snapshot.epoch !== b.snapshot.epoch
		|| a.roots.length !== b.roots.length
		|| !sameQuestionMatches(a.snapshot.questionMatches, b.snapshot.questionMatches)
	) return false;
	for (let i = 0; i < a.roots.length; i++) {
		const left = a.roots[i]!;
		const right = b.roots[i]!;
		if (
			left.surface.open.id !== right.surface.open.id
			|| left.surface.closed !== right.surface.closed
			|| left.surface.suspended !== right.surface.suspended
			|| left.node !== right.node
		) return false;
	}
	return true;
}

/** Initial ownership is exact; a known form can settle through its local presentation changes. */
export function useFormPresentation(context: NativeForms | null, reqId: number | undefined, form: RunningFormAsk, owner: FormOwnerRef): boolean {
	const covered = useApp(state => !!state.terminalTabId || !!state.sheet);
	const current = context?.snapshot;
	const forms = context?.roots.filter(({ node, surface }) => isClaimable(node, surface)) ?? [];
	const candidates = current?.questionMatches?.filter(match => (match.status === "matched" || match.status === "settling")
		&& forms.some(({ surface, node }) => surface.open.id === match.surfaceId && node.id === match.nodeId)) ?? [];
	const direct = candidates.filter(match => reqId !== undefined && match.reqId === reqId);
	const prior = owner.current;
	const carried = prior && current && prior.hostId === current.hostId && prior.generation === current.generation && prior.epoch === current.epoch && prior.html === form.html && prior.toolCallId === form.toolCallId
		? candidates.filter(match => match.surfaceId === prior.surfaceId && match.nodeId === prior.nodeId) : [];
	const match = direct.length === 1 ? direct[0] : direct.length === 0 && carried.length === 1 ? carried[0] : undefined;
	const target = current && match ? { hostId: current.hostId, generation: current.generation, epoch: current.epoch, surfaceId: match.surfaceId, nodeId: match.nodeId, ...form } : null;
	useLayoutEffect(() => {
		owner.current = target;
		return () => { owner.current = null; };
	}, [owner, current?.hostId, current?.generation, current?.epoch, target?.surfaceId, target?.nodeId, form.html, form.toolCallId]);
	usePresentationClaim(target, !covered, true);
	return target !== null;
}

export function FormScreenAction({ session, standalone = false }: { session: SessionController; standalone?: boolean }) {
	const { t } = useTranslation("chat");
	return <div data-form-fallback className={standalone ? cardClass : "mt-2 flex flex-wrap items-center justify-between gap-2 text-sm text-fg-muted"}>
		{standalone ? <Heading icon={<Question className="text-accent" />}>
			<p className="text-base font-medium text-fg">{t("question.formFallbackTitle")}</p>
			<p className="mt-1 text-sm text-fg-muted">{t("question.formFallbackHelp")}</p>
		</Heading> : <p>{t("question.formViewAlternative")}</p>}
		<div className={standalone ? "mt-3 flex justify-end" : undefined}>
			<Button variant="secondary" onClick={() => useApp.getState().openTerminal(session.tabId)}>{t("question.formView")}</Button>
		</div>
	</div>;
}

/** A collab card claims only the exact hook main associates with this visible request. */
export function QuestionPresentationClaim({ session, reqId }: { session: SessionController; reqId: number }) {
	const host = session.getSnapshot().host;
	return host ? <TspQuestionPresentationClaim hostId={host.hostId} generation={host.generation} reqId={reqId} /> : null;
}

function TspQuestionPresentationClaim({ hostId, generation, reqId }: { hostId: string; generation: number; reqId: number }) {
	const covered = useApp(state => !!state.terminalTabId || !!state.sheet);
	const { snapshot } = useTsp(hostId);
	const match = snapshot?.hostId === hostId && snapshot.generation === generation && snapshot.lifecycle === "live"
		? snapshot.questionMatches?.find(item => item.reqId === reqId && (item.status === "matched" || item.status === "settling")) : null;
	usePresentationClaim(snapshot && match ? { hostId: snapshot.hostId, epoch: snapshot.epoch, surfaceId: match.surfaceId, nodeId: match.nodeId } : null, !covered, true);
	return null;
}
