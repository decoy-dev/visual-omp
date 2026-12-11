import "@shared/contracts/native";
import { z } from "zod";
import { handle } from "../ipc";
import { nativeBridge } from "../omp/native-bridge";

const HostIdSchema = z.string().min(1).max(128);
const GenerationSchema = z.number().int().nonnegative();

export function register(): void {
	handle("native:snapshot", hostId => nativeBridge(HostIdSchema.parse(hostId)).snapshot);
	handle("native:asyncWork", (hostId, generation) => nativeBridge(HostIdSchema.parse(hostId)).asyncWork(GenerationSchema.parse(generation)));
	handle("native:sessionAccounts", (hostId, generation) => nativeBridge(HostIdSchema.parse(hostId)).sessionAccounts(GenerationSchema.parse(generation)));
	handle("native:setMode", (hostId, request) => nativeBridge(HostIdSchema.parse(hostId)).setMode(request));
	handle("native:setModel", (hostId, generation, model) => nativeBridge(HostIdSchema.parse(hostId)).setModel(GenerationSchema.parse(generation), model));
	handle("native:setThinkingLevel", (hostId, generation, level) => nativeBridge(HostIdSchema.parse(hostId)).setThinkingLevel(GenerationSchema.parse(generation), level));
	handle("native:setServiceTier", (hostId, generation, request) => nativeBridge(HostIdSchema.parse(hostId)).setServiceTier(GenerationSchema.parse(generation), request));
	handle("native:setSessionName", (hostId, generation, name) => nativeBridge(HostIdSchema.parse(hostId)).setSessionName(GenerationSchema.parse(generation), name));
	handle("native:compact", (hostId, generation, options) => nativeBridge(HostIdSchema.parse(hostId)).compact(GenerationSchema.parse(generation), options));
	handle("native:contextUsage", (hostId, generation) => nativeBridge(HostIdSchema.parse(hostId)).getContextUsage(GenerationSchema.parse(generation)));
	handle("native:contextBreakdown", (hostId, generation) => nativeBridge(HostIdSchema.parse(hostId)).getContextBreakdown(GenerationSchema.parse(generation)));
	handle("native:resolvePlanReview", (hostId, generation, request) => nativeBridge(HostIdSchema.parse(hostId)).resolvePlanReview(GenerationSchema.parse(generation), request));
}
