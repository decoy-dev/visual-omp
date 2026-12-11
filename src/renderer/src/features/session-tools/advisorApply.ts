import type { AdvisorFile, AdvisorScope } from "@shared/contracts/advisor";
import { applyAdvisorSemantic } from "./advisorTsp";
import type { SessionController } from "../../state/session";

/** Uses omp's own save callback over TSP to rediscover and apply the persisted roster without toggling advisor enablement. */
export async function applyAdvisorConfig(session: SessionController, scope: AdvisorScope): Promise<AdvisorFile> {
	const host = session.getSnapshot().host;
	if (!host || host.phase === "exited") await session.whenLive();
	return applyAdvisorSemantic(session, scope);
}
