import { createContext, useContext, useRef } from "react";
import { useTranslation } from "react-i18next";
import { shallow } from "zustand/shallow";
import { projectBtw, type BtwProjection } from "@shared/tsp/btw";
import { LoadFailedNotice, type LoadFailureProps, lazyView } from "../../registry/lazy";
import { useSessionSelection } from "../../shell/hooks";
import { useApp } from "../../state/app";
import { type PresentationTarget, usePresentationClaim } from "../../state/tsp/presentation-claims";
import { useTsp } from "../../state/tsp/useTsp";
import { Button, Spinner } from "../../ui";
import type { SessionController, SessionView } from "../../state/session";

interface BtwPresentation {
	tabId: string;
	hostId: string;
	generation: number;
	epoch: number | undefined;
	readOnly: boolean;
	projection: BtwProjection | null;
	target: PresentationTarget | null;
	presentation: { active: boolean; available: boolean };
	drawer?: boolean;
}
export const BtwPresentation = createContext<BtwPresentation | null>(null);
/** Keep the document presentation eager while interactive history and composer controls load. */
export const BtwDrawerContent = lazyView(() => import("./BtwPaneContent").then(module => module.BtwDrawerHost), BtwDrawerLoading, BtwDrawerFailed);

function selectBtwPresentation(view: SessionView | null) {
	const host = view?.host ?? null;
	return {
		readOnly: view?.readOnly ?? false,
		hostId: host?.hostId ?? null,
		generation: host?.generation ?? 0,
		tspEpoch: host?.tspEpoch,
		hostPhase: host?.phase ?? null,
	};
}

export function useBtwPresentation(session: SessionController | null) {
	const { readOnly, hostId, generation, tspEpoch, hostPhase } = useSessionSelection(session, selectBtwPresentation, shallow);
	const host = hostId !== null ? { hostId, generation, tspEpoch, phase: hostPhase } : null;
	const { snapshot } = useTsp(hostId);
	const current = host !== null && snapshot?.lifecycle === "live" && snapshot.generation === generation && snapshot.epoch === tspEpoch;
	const projection = current ? projectBtw(snapshot.surfaces.filter(surface => surface.documentGeneration === generation)) : null;
	const target = projection && snapshot ? { hostId: snapshot.hostId, epoch: snapshot.epoch, surfaceId: projection.surfaceId, nodeId: projection.nodeId } : null;
	return { readOnly, host, projection, target };
}

/** History has no live-presentation deadline and can load with the interactive BTW chunk. */
export const BtwPane = lazyView(() => import("./BtwPaneContent").then(module => module.BtwHistoryHost));

/** Exact claims stay eager while the drawer's controls and history remain in the BTW chunk. */
export function BtwDrawer({ session }: { session: SessionController }) {
	const { readOnly, host, projection, target } = useBtwPresentation(session);
	const requested = useApp(app => !!app.btwDrawers[session.tabId]);
	const terminalOpen = useApp(app => app.terminalTabId === session.tabId);
	const open = !!host && !readOnly && (requested || !!projection?.supported);
	const mounted = useRef(false);
	mounted.current ||= open;
	usePresentationClaim(projection?.supported ? target : null, open && !terminalOpen, open);
	if (!host || !mounted.current) return null;
	return <BtwPresentation.Provider value={{ tabId: session.tabId, hostId: host.hostId, generation: host.generation, epoch: host.tspEpoch,
		readOnly: readOnly || host.phase !== "live", projection, target, drawer: true,
		presentation: { active: open && !terminalOpen, available: open } }}><BtwDrawerContent /></BtwPresentation.Provider>;
}

function BtwDrawerLoading() {
	return <div data-btw-drawer data-state="thinking" className="vo-composer-ring absolute inset-x-3 bottom-3 z-20 flex h-[min(75%,42rem)] flex-col shadow-(--shadow-overlay)"><div className="vo-composer-inner flex min-h-0 flex-1 flex-col overflow-hidden"><BtwPaneLoading /></div></div>;
}

/**
 * If the drawer's controls and history do not load, the drawer still follows its availability and keeps omp's side
 * question readable above a compact Try again notice. Its put-away needs that chunk, so "Show omp terminal" hands the
 * question to omp's own screen, where omp puts it away: it releases the drawer's explicit request (which the loaded
 * drawer clears when the document closes), so the drawer stays only while omp presents the question.
 */
function BtwDrawerFailed({ retry }: LoadFailureProps) {
	const { t } = useTranslation("shell");
	const content = useContext(BtwPresentation);
	if (!content?.presentation.available) return null;
	const handOff = () => {
		useApp.setState(state => ({ btwDrawers: { ...state.btwDrawers, [content.tabId]: false } }));
		useApp.getState().openTerminal(content.tabId);
	};
	return <div data-btw-drawer data-state="thinking" className="vo-composer-ring absolute inset-x-3 bottom-3 z-20 flex h-[min(75%,42rem)] flex-col shadow-(--shadow-overlay)"><div className="vo-composer-inner flex min-h-0 flex-1 flex-col overflow-hidden">
		<BtwPaneLoading failed />
		<div className="flex shrink-0 flex-col items-start gap-2 border-t border-border p-3">
			<LoadFailedNotice retry={retry} className="w-full" />
			<Button size="sm" variant="secondary" onClick={handOff}>{t("status.openTerminal")}</Button>
		</div>
	</div></div>;
}

/**
 * The eager drawer owns the claim while a pending subscription presents the exact document text. `failed`: the
 * drawer's chunk did not load, so the text is no longer pending and nothing shows without a document.
 */
export function BtwPaneLoading({ failed = false }: { failed?: boolean }) {
	const { t } = useTranslation("panes");
	const content = useContext(BtwPresentation);
	const projection = content?.projection;
	if (!projection) return failed ? null : <p role="status" className="flex items-center gap-2 p-4 text-fg-muted"><Spinner />{t("btw.loading")}</p>;
	return <section aria-label={t("names.btw")} aria-busy={failed ? undefined : "true"} className="min-h-0 flex-1 overflow-y-auto px-4 py-4 text-md">
		{projection.turns.length ? <div className="flex flex-col gap-6">{projection.turns.map((turn, index) => <article key={index} aria-label={t(index === 0 ? "btw.question" : "btw.followUp")}>
			<p className="mb-1 whitespace-pre-wrap font-medium">{turn.question}</p>
			<p role="status" className="mb-3 text-xs text-fg-muted">{t(`btw.status.${turn.status}`)}</p>
			<p className="whitespace-pre-wrap">{turn.answer || t("btw.thinking")}</p>
		</article>)}</div> : <p className="text-fg-muted">{t("btw.emptyTitle")}</p>}
		{projection.field?.text && <p className="mt-3 whitespace-pre-wrap text-fg-muted">{projection.field.text}</p>}
		{projection.notice && <p role="status" className="mt-3 text-fg-muted">{projection.notice}</p>}
	</section>;
}
