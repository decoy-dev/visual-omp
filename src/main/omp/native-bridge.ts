import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
	ModeRequestSchema,
	ModeResultSchema,
	NativeActionResultSchema,
	NativeCompactOptionsSchema,
	NativeContextBreakdownResultSchema,
	NativeContextUsageResultSchema,
	NativeModelTargetSchema,
	NativePlanReviewRequestSchema,
	NativeServiceTierRequestSchema,
	NativeSnapshotSchema,
	NativeThinkingLevelSchema,
	SessionAccountsSchema,
	type ModeRequest,
	type ModeResult,
	type NativeActionResult,
	type NativeCompactOptions,
	type NativeContextBreakdownResult,
	type NativeContextUsageResult,
	type NativeModelTarget,
	type NativePlanReviewRequest,
	type NativeServiceTierRequest,
	type NativeSnapshot,
	type NativeThinkingLevel,
	type SessionAccounts,
} from "@shared/contracts/native";
import type { ComposerAssist, ComposerAssistRequest, EditorDraftRequest, EditorDraftResult } from "@shared/contracts/composer";
import { broadcast } from "../ipc";
import { NATIVE_EXTENSION_SOURCE, NATIVE_LEGACY_KEYWORDS_FILENAME, NATIVE_LEGACY_KEYWORDS_SOURCE } from "./native-extension";

export interface NativePromptWatch { id: string; sessionId: string; text: string; images?: number }
export interface NativePromptWatchResult { emptyResume: boolean }
interface PromptWatch {
	watch: NativePromptWatch | null;
	sessionId: string;
	epoch: string;
	delivered: boolean;
	armed: boolean;
	resolve(result: NativePromptWatchResult): void;
	reject(error: Error): void;
	timer: NodeJS.Timeout;
}

type ControlRequest =
	| { kind: "setModel"; model: NativeModelTarget }
	| { kind: "setThinkingLevel"; level: NativeThinkingLevel }
	| { kind: "setServiceTier"; tier: string | null; family?: string }
	| { kind: "setSessionName"; name: string }
	| { kind: "compact"; options: NativeCompactOptions }
	| { kind: "getContextUsage" }
	| { kind: "getContextBreakdown" }
	| { kind: "resolvePlanReview"; review: NativePlanReviewRequest };

interface PendingControl {
	request: ControlRequest;
	delivered: boolean;
	accept(parsed: unknown): void;
	reject(error: Error): void;
	timer: NodeJS.Timeout;
}

interface LongPollWaiter {
	finish(items: unknown[]): void;
	timer: NodeJS.Timeout;
}

const ComposerAssistSchema = z.object({
	items: z.array(z.object({ value: z.string(), description: z.string() })).max(20).nullable(),
	keywords: z.array(z.object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative(), description: z.string() })),
});
const ReloadSettingsResultSchema = z.object({
	ok: z.boolean(),
	error: z.string().optional(),
});
const MAX_BODY_BYTES = 64 * 1024;
const MAX_EDITOR_BODY_BYTES = 1024 * 1024;
const LONG_POLL_TIMEOUT_MS = 25_000;
const bridges = new Map<string, NativeBridge>();
export class NativeBridge {
	readonly #token = randomUUID();
	readonly #pending = new Map<string, { request: ModeRequest; delivered: boolean; resolve(result: ModeResult): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
	readonly #editors = new Map<string, { request: EditorDraftRequest; delivered: boolean; resolve(result: EditorDraftResult): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
	readonly #asyncWork = new Map<string, { delivered: boolean; resolve(pending: boolean | null): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
	readonly #accounts = new Map<string, { delivered: boolean; resolve(accounts: SessionAccounts | null): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
	readonly #composer = new Map<string, { request: ComposerAssistRequest; delivered: boolean; resolve(result: ComposerAssist): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
	readonly #reloads = new Map<string, { delivered: boolean; resolve(ok: boolean): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
	readonly #controls = new Map<string, PendingControl>();
	readonly #prompts = new Map<string, PromptWatch>();
	readonly #forgottenPrompts = new Set<string>();
	readonly #waiters = new Set<LongPollWaiter>();
	onPromptInput: ((id: string) => void) | undefined;
	/** omp reported a new snapshot (its version included) for the bridge's current generation. */
	onSnapshot: ((snapshot: NativeSnapshot) => void) | undefined;
	#closed = false;
	#seenExtension = false;
	readonly #server: Server;
	snapshot: NativeSnapshot = { modes: null, theme: null };
	#jobsEpoch = randomUUID();
	#jobsEpochSeq = 1;
	#generation = 0;
	#hasCurrentJobs = false;
	#shutdownRequest: "pending" | "delivered" | null = null;
	readonly extensionPath: string;
	url = "";
	constructor(readonly hostId: string, privateDir: string) {
		this.extensionPath = join(privateDir, "visual-omp-native.mjs");
		this.#server = createServer(async (request, response) => {
			const parsedUrl = new URL(request.url ?? "/", "http://127.0.0.1");
			const path = parsedUrl.pathname;
			if (!path.startsWith(`/${this.#token}/`) || request.headers.origin) { response.writeHead(403).end(); return; }
			response.setHeader("Content-Type", "application/json");
			response.setHeader("Cache-Control", "no-store");
			response.setHeader("X-Vomp-Jobs-Epoch", this.#jobsEpoch);
			response.setHeader("X-Vomp-Jobs-Epoch-Seq", `seq:${this.#jobsEpochSeq}`);
			const route = path.slice(this.#token.length + 1);
			try {
				if (request.method === "GET" && route === "/requests") {
					this.#seenExtension = true;
					const clientEpoch = parsedUrl.searchParams.get("epoch");
					// Park long-poll requests only when the caller sent the current epoch and nothing is queued.
					// Unparameterized probes and stale-epoch polls reply immediately so startup and epoch rotation never stall.
					if (this.#closed || clientEpoch === null || clientEpoch !== this.#jobsEpoch || this.#hasQueuedRequests()) {
						response.setHeader("X-Vomp-Jobs-Epoch", this.#jobsEpoch);
						response.setHeader("X-Vomp-Jobs-Epoch-Seq", `seq:${this.#jobsEpochSeq}`);
						response.end(JSON.stringify(this.#drainRequests()));
						return;
					}
					let settled = false;
					const onAbort = () => {
						if (settled) return;
						settled = true;
						clearTimeout(waiter.timer);
						this.#waiters.delete(waiter);
					};
					const waiter: LongPollWaiter = {
						finish: items => {
							if (settled) return;
							settled = true;
							clearTimeout(waiter.timer);
							this.#waiters.delete(waiter);
							request.off("close", onAbort);
							response.off("close", onAbort);
							if (!response.writableEnded) {
								if (!response.headersSent) {
									response.setHeader("X-Vomp-Jobs-Epoch", this.#jobsEpoch);
									response.setHeader("X-Vomp-Jobs-Epoch-Seq", `seq:${this.#jobsEpochSeq}`);
								}
								response.end(JSON.stringify(items));
							}
						},
						timer: setTimeout(() => waiter.finish([]), LONG_POLL_TIMEOUT_MS),
					};
					waiter.timer.unref();
					this.#waiters.add(waiter);
					request.once("close", onAbort);
					response.once("close", onAbort);
					return;
				}
				if (request.method !== "POST") { response.writeHead(404).end(); return; }
				const maxBodyBytes = route.startsWith("/editor/") ? MAX_EDITOR_BODY_BYTES : MAX_BODY_BYTES;
				const rawContentLength = request.headers["content-length"];
				if (rawContentLength !== undefined) {
					const declaredBytes = Number(rawContentLength);
					if (Number.isFinite(declaredBytes) && declaredBytes > maxBodyBytes) {
						response.writeHead(413, { Connection: "close" }).end();
						request.resume();
						return;
					}
				}
				const chunks: Buffer[] = [];
				let totalBytes = 0;
				for await (const chunk of request) {
					const raw: unknown = chunk;
					const buffer = Buffer.isBuffer(raw)
						? raw
						: raw instanceof Uint8Array
							? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
							: Buffer.from(String(raw), "utf8");
					totalBytes += buffer.byteLength;
					if (totalBytes > maxBodyBytes) {
						chunks.length = 0;
						response.writeHead(413, { Connection: "close" }).end();
						request.resume();
						return;
					}
					chunks.push(buffer);
				}
				const body = Buffer.concat(chunks, totalBytes).toString("utf8");
				const parsed: unknown = JSON.parse(body);
				if (route === "/snapshot") {
					this.#seenExtension = true;
					const incoming = NativeSnapshotSchema.parse(parsed);
					const epoch = z.object({ asyncJobsEpoch: z.string().nullable().optional() }).parse(parsed).asyncJobsEpoch;
					const current = epoch === this.#jobsEpoch;
					// Bootstrap may report modes before its first poll. Once the epoch is known, reject old snapshots whole.
					if (!current && (epoch != null || this.#hasCurrentJobs || incoming.shutdown)) { response.end("{}"); return; }
					if (current && !incoming.shutdown) this.#hasCurrentJobs = true;
					if (incoming.shutdown) {
						this.beginGeneration(this.#generation);
						response.setHeader("X-Vomp-Jobs-Epoch", this.#jobsEpoch);
						response.setHeader("X-Vomp-Jobs-Epoch-Seq", `seq:${this.#jobsEpochSeq}`);
					}
					const nextScheduled = incoming.shutdown ? [] : current ? incoming.scheduledPrompts ?? [] : this.snapshot.scheduledPrompts ?? [];
					const nextScheduledTotal = incoming.shutdown
						? 0
						: current
							? Math.max(nextScheduled.length, incoming.scheduledPromptsTotal ?? nextScheduled.length)
							: Math.max(nextScheduled.length, this.snapshot.scheduledPromptsTotal ?? nextScheduled.length);
					this.snapshot = {
						...incoming,
						asyncJobs: incoming.shutdown ? [] : current ? incoming.asyncJobs ?? [] : this.snapshot.asyncJobs ?? [],
						scheduledPrompts: nextScheduled,
						scheduledPromptsTotal: nextScheduledTotal,
						asyncJobsGeneration: this.#generation,
					};
					broadcast("native:changed", { hostId, snapshot: this.snapshot });
					this.onSnapshot?.(this.snapshot);
				} else if (route.startsWith("/prompt/")) {
					const id = decodeURIComponent(route.slice("/prompt/".length));
					const result = z.object({ state: z.enum(["armed", "input", "error"]), epoch: z.string(), sessionId: z.string(), emptyResume: z.boolean().optional(), error: z.string().optional() }).parse(parsed);
					const item = this.#prompts.get(id);
					if (!item || !item.delivered || item.epoch !== result.epoch || result.epoch !== this.#jobsEpoch || item.sessionId !== result.sessionId) { response.writeHead(409).end(); return; }
					if (result.state === "armed" && !item.armed) {
						clearTimeout(item.timer);
						item.watch = null;
						item.armed = true;
						item.timer = setTimeout(() => this.forgetPrompt(id), 30_000);
						item.resolve({ emptyResume: result.emptyResume === true });
					} else if (result.state === "input" && item.armed) {
						clearTimeout(item.timer);
						this.#prompts.delete(id);
						this.onPromptInput?.(id);
					} else if (result.state === "error") {
						this.forgetPrompt(id, result.error);
					} else { response.writeHead(409).end(); return; }
				} else if (route.startsWith("/accounts/")) {
					const id = route.slice("/accounts/".length);
					const result = SessionAccountsSchema.nullable().parse(parsed);
					const item = this.#accounts.get(id);
					if (item?.delivered) {
						clearTimeout(item.timer);
						this.#accounts.delete(id);
						this.snapshot = { ...this.snapshot, sessionAccounts: result };
						broadcast("native:changed", { hostId, snapshot: this.snapshot });
						item.resolve(result);
					}
				} else if (route.startsWith("/composer/")) {
					const id = route.slice("/composer/".length);
					const result = ComposerAssistSchema.parse(parsed);
					const item = this.#composer.get(id);
					if (item?.delivered) {
						clearTimeout(item.timer);
						this.#composer.delete(id);
						item.resolve(result);
					}
				} else if (route.startsWith("/reload-settings/")) {
					const id = route.slice("/reload-settings/".length);
					const result = ReloadSettingsResultSchema.parse(parsed);
					const item = this.#reloads.get(id);
					if (item?.delivered) {
						clearTimeout(item.timer);
						this.#reloads.delete(id);
						item.resolve(result.ok);
					}
				} else if (route.startsWith("/control/")) {
					const id = route.slice("/control/".length);
					const item = this.#controls.get(id);
					if (item?.delivered) {
						item.accept(parsed);
					}
				} else if (route.startsWith("/async-work/")) {
					const id = route.slice("/async-work/".length);
					const result = z.object({ pending: z.boolean().nullable() }).parse(parsed);
					const item = this.#asyncWork.get(id);
					if (item) {
						clearTimeout(item.timer);
						this.#asyncWork.delete(id);
						item.resolve(result.pending);
					}
				} else if (route.startsWith("/editor/")) {
					const id = route.slice("/editor/".length);
					const item = this.#editors.get(id);
					const result = z.object({ text: z.string().nullable(), cleared: z.boolean(), restored: z.boolean().optional(), imageChips: z.number().int().nonnegative().optional(), imageSymbol: z.string().optional(), error: z.string().optional() }).parse(parsed);
					if (item) {
						clearTimeout(item.timer);
						this.#editors.delete(id);
						item.resolve(result);
					}
				} else if (route.startsWith("/result/")) {
					const id = route.slice("/result/".length);
					const item = this.#pending.get(id);
					const result = ModeResultSchema.parse(parsed);
					if (item) {
						clearTimeout(item.timer);
						this.#pending.delete(id);
						this.snapshot = { ...this.snapshot, modes: result.state };
						broadcast("native:changed", { hostId, snapshot: this.snapshot });
						item.resolve(result);
					}
				} else { response.writeHead(404).end(); return; }
				response.end("{}");
			} catch {
				if (!response.headersSent && !response.writableEnded) response.writeHead(400).end();
			}
		});
	}
	#hasQueuedRequests(): boolean {
		if (this.#shutdownRequest === "pending" || this.#forgottenPrompts.size > 0) return true;
		for (const item of this.#pending.values()) if (!item.delivered) return true;
		for (const item of this.#editors.values()) if (!item.delivered) return true;
		for (const item of this.#asyncWork.values()) if (!item.delivered) return true;
		for (const item of this.#accounts.values()) if (!item.delivered) return true;
		for (const item of this.#composer.values()) if (!item.delivered) return true;
		for (const item of this.#reloads.values()) if (!item.delivered) return true;
		for (const item of this.#controls.values()) if (!item.delivered) return true;
		for (const item of this.#prompts.values()) if (!item.delivered) return true;
		return false;
	}
	#drainRequests(): unknown[] {
		const items = [
			...[...this.#pending].filter(([, item]) => !item.delivered).map(([id, item]) => { item.delivered = true; return { id, request: item.request }; }),
			...[...this.#editors].filter(([, item]) => !item.delivered).map(([id, item]) => { item.delivered = true; return { id, kind: "editorDraft", editor: item.request }; }),
			...[...this.#asyncWork].filter(([, item]) => !item.delivered).map(([id, item]) => { item.delivered = true; return { id, kind: "asyncWork" }; }),
			...[...this.#accounts].filter(([, item]) => !item.delivered).map(([id, item]) => { item.delivered = true; return { id, kind: "sessionAccounts" }; }),
			...[...this.#composer].filter(([, item]) => !item.delivered).map(([id, item]) => { item.delivered = true; return { id, kind: "composerAssist", composer: item.request }; }),
			...[...this.#reloads].filter(([, item]) => !item.delivered).map(([id, item]) => { item.delivered = true; return { id, kind: "reloadSettings" }; }),
			...[...this.#controls].filter(([, item]) => !item.delivered).map(([id, item]) => { item.delivered = true; return { id, ...item.request }; }),
			...[...this.#forgottenPrompts].map(id => ({ id, kind: "forgetPrompt", epoch: this.#jobsEpoch })),
			...[...this.#prompts].filter(([, item]) => !item.delivered).map(([id, item]) => { item.delivered = true; return { id, kind: "watchPrompt", prompt: item.watch, epoch: item.epoch }; }),
			...(this.#shutdownRequest === "pending" ? [{ kind: "shutdown" }] : []),
		];
		if (this.#shutdownRequest === "pending") this.#shutdownRequest = "delivered";
		this.#forgottenPrompts.clear();
		return items;
	}
	#wakeWaiters(): void {
		if (this.#waiters.size === 0) return;
		const waiters = [...this.#waiters];
		let drained = false;
		for (const waiter of waiters) {
			const items = !drained && !this.#closed && this.#hasQueuedRequests() ? this.#drainRequests() : [];
			drained = true;
			waiter.finish(items);
		}
	}
	/** Called before publishing a new room, including same-session restarts. Old POSTs cannot repopulate its jobs. */
	beginGeneration(generation: number): void {
		this.#clearAsyncWork("omp changed rooms before reporting its background work.");
		this.#clearPrompts("omp changed rooms before observing the prompt.");
		this.#clearAccounts("omp changed rooms before reporting its accounts.");
		this.#clearComposer("omp changed rooms before reporting its composer choices.");
		this.#clearReloads("omp changed rooms before reloading settings.");
		this.#clearControls("omp changed rooms before completing the control request.");
		this.#shutdownRequest = null;
		this.#generation = generation;
		this.#jobsEpoch = randomUUID();
		this.#jobsEpochSeq += 1;
		this.#hasCurrentJobs = false;
		this.snapshot = {
			...this.snapshot,
			ompVersion: undefined,
			pid: undefined,
			pendingPlanReviewId: undefined,
			sessionAccounts: null,
			asyncJobs: [],
			scheduledPrompts: [],
			scheduledPromptsTotal: 0,
			asyncJobsGeneration: generation,
		};
		this.#wakeWaiters();
	}
	async start(): Promise<void> {
		await Promise.all([
			writeFile(this.extensionPath, NATIVE_EXTENSION_SOURCE, { mode: 0o600 }),
			writeFile(join(dirname(this.extensionPath), NATIVE_LEGACY_KEYWORDS_FILENAME), NATIVE_LEGACY_KEYWORDS_SOURCE, { mode: 0o600 }),
		]);
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		this.#server.once("error", reject);
		this.#server.listen(0, "127.0.0.1", () => { this.#server.off("error", reject); resolve(); });
		await promise;
		const address = this.#server.address();
		if (!address || typeof address === "string") throw new Error("Native bridge did not open a loopback port");
		this.url = `http://127.0.0.1:${address.port}/${this.#token}`;
		bridges.set(this.hostId, this);
	}
	setMode(request: ModeRequest): Promise<ModeResult> {
		const valid = ModeRequestSchema.parse(request);
		if (!this.snapshot.modes) return Promise.reject(new Error("omp's native mode controls are unavailable"));
		const id = randomUUID();
		const { promise, resolve, reject } = Promise.withResolvers<ModeResult>();
		const timer = setTimeout(() => { this.#pending.delete(id); reject(new Error("omp did not answer the mode request")); }, 10_000);
		this.#pending.set(id, { request: valid, delivered: false, resolve, reject, timer });
		this.#wakeWaiters();
		return promise;
	}
	/** Whether the hosted omp extension has contacted this bridge over HTTP. */
	hasExtension(): boolean {
		return this.#seenExtension && !this.#closed;
	}
	/** Trigger an immediate `sdk.settings.reloadFromDisk()` in omp after rewriting the config overlay. */
	reloadSettings(generation: number): Promise<boolean> {
		if (this.#closed || generation !== this.#generation) return Promise.reject(new Error("omp's room changed."));
		const id = randomUUID();
		const { promise, resolve, reject } = Promise.withResolvers<boolean>();
		const timer = setTimeout(() => { this.#reloads.delete(id); reject(new Error("omp did not reload settings in time.")); }, 2_000);
		timer.unref();
		this.#reloads.set(id, { delivered: false, resolve, reject, timer });
		this.#wakeWaiters();
		return promise;
	}
	#clearReloads(message: string): void {
		for (const item of this.#reloads.values()) { clearTimeout(item.timer); item.reject(new Error(message)); }
		this.#reloads.clear();
	}
	#enqueueControl<T>(generation: number, request: ControlRequest, parse: (raw: unknown) => T, timeoutMs: number, timeoutMessage: string): Promise<T> {
		if (this.#closed || generation !== this.#generation) return Promise.reject(new Error("omp's room changed."));
		const id = randomUUID();
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		const timer = setTimeout(() => { this.#controls.delete(id); reject(new Error(timeoutMessage)); }, timeoutMs);
		timer.unref();
		this.#controls.set(id, {
			request,
			delivered: false,
			accept: parsed => {
				const validated = parse(parsed);
				clearTimeout(timer);
				this.#controls.delete(id);
				resolve(validated);
			},
			reject,
			timer,
		});
		this.#wakeWaiters();
		return promise;
	}
	#clearControls(message: string): void {
		for (const item of this.#controls.values()) { clearTimeout(item.timer); item.reject(new Error(message)); }
		this.#controls.clear();
	}
	setModel(generation: number, model: NativeModelTarget): Promise<NativeActionResult> {
		const valid = NativeModelTargetSchema.parse(model);
		return this.#enqueueControl(generation, { kind: "setModel", model: valid }, raw => NativeActionResultSchema.parse(raw), 5_000, "omp did not answer the model switch request in time.");
	}
	setThinkingLevel(generation: number, level: NativeThinkingLevel): Promise<NativeActionResult> {
		const valid = NativeThinkingLevelSchema.parse(level);
		return this.#enqueueControl(generation, { kind: "setThinkingLevel", level: valid }, raw => NativeActionResultSchema.parse(raw), 5_000, "omp did not answer the thinking level request in time.");
	}
	setServiceTier(generation: number, request: NativeServiceTierRequest): Promise<NativeActionResult> {
		const valid = NativeServiceTierRequestSchema.parse(request);
		const normalized = typeof valid === "string"
			? { tier: valid, family: undefined }
			: { tier: valid.tier ?? null, family: valid.family };
		return this.#enqueueControl(generation, { kind: "setServiceTier", tier: normalized.tier, family: normalized.family }, raw => NativeActionResultSchema.parse(raw), 5_000, "omp did not answer the service tier request in time.");
	}
	setSessionName(generation: number, name: string): Promise<NativeActionResult> {
		const valid = z.string().trim().min(1).max(512).parse(name);
		return this.#enqueueControl(generation, { kind: "setSessionName", name: valid }, raw => NativeActionResultSchema.parse(raw), 5_000, "omp did not answer the rename request in time.");
	}
	compact(generation: number, options?: NativeCompactOptions): Promise<NativeActionResult> {
		const valid = options === undefined ? {} : NativeCompactOptionsSchema.parse(options);
		return this.#enqueueControl(generation, { kind: "compact", options: valid }, raw => NativeActionResultSchema.parse(raw), 60_000, "omp did not complete compaction in time.");
	}
	getContextUsage(generation: number): Promise<NativeContextUsageResult> {
		return this.#enqueueControl(generation, { kind: "getContextUsage" }, raw => NativeContextUsageResultSchema.parse(raw), 5_000, "omp did not report context usage in time.");
	}
	getContextBreakdown(generation: number): Promise<NativeContextBreakdownResult> {
		return this.#enqueueControl(generation, { kind: "getContextBreakdown" }, raw => NativeContextBreakdownResultSchema.parse(raw), 5_000, "omp did not report context breakdown in time.");
	}
	resolvePlanReview(generation: number, request: NativePlanReviewRequest): Promise<NativeActionResult> {
		const valid = NativePlanReviewRequestSchema.parse(request);
		return this.#enqueueControl(generation, { kind: "resolvePlanReview", review: valid }, raw => NativeActionResultSchema.parse(raw), 5_000, "omp did not answer the plan review request in time.");
	}
	composerAssist(generation: number, request: ComposerAssistRequest): Promise<ComposerAssist> {
		if (this.#closed || generation !== this.#generation) return Promise.reject(new Error("omp's room changed."));
		const id = request.id ?? randomUUID();
		if (this.#composer.has(id)) return Promise.reject(new Error("The composer request is already pending."));
		const { promise, resolve, reject } = Promise.withResolvers<ComposerAssist>();
		const timer = setTimeout(() => { this.#composer.delete(id); reject(new Error("omp did not report its composer choices.")); }, 5000);
		this.#composer.set(id, { request, delivered: false, resolve, reject, timer });
		this.#wakeWaiters();
		return promise;
	}
	cancelComposerAssist(generation: number, id: string): void {
		if (generation !== this.#generation) return;
		const item = this.#composer.get(id);
		if (!item) return;
		clearTimeout(item.timer);
		this.#composer.delete(id);
		item.resolve({ items: null, keywords: [] });
	}
	#clearComposer(message: string): void {
		for (const item of this.#composer.values()) { clearTimeout(item.timer); item.reject(new Error(message)); }
		this.#composer.clear();
	}
	/** Reload only identity summaries on explicit reads, never refresh provider tokens. */
	sessionAccounts(generation: number): Promise<SessionAccounts | null> {
		if (this.#closed || generation !== this.#generation) return Promise.reject(new Error("omp's room changed."));
		const id = randomUUID();
		const { promise, resolve, reject } = Promise.withResolvers<SessionAccounts | null>();
		const timer = setTimeout(() => { this.#accounts.delete(id); reject(new Error("omp did not report its accounts in time.")); }, 5000);
		this.#accounts.set(id, { delivered: false, resolve, reject, timer });
		this.#wakeWaiters();
		return promise;
	}
	#clearAccounts(message: string): void {
		for (const item of this.#accounts.values()) { clearTimeout(item.timer); item.reject(new Error(message)); }
		this.#accounts.clear();
	}
	/** Sample after the caller observed a wait; cached job metadata may predate that turn. */
	asyncWork(generation: number): Promise<boolean | null> {
		if (generation !== this.#generation) return Promise.reject(new Error("omp's room changed."));
		const id = randomUUID();
		const { promise, resolve, reject } = Promise.withResolvers<boolean | null>();
		const timer = setTimeout(() => { this.#asyncWork.delete(id); reject(new Error("omp did not report its background work.")); }, 5000);
		this.#asyncWork.set(id, { delivered: false, resolve, reject, timer });
		this.#wakeWaiters();
		return promise;
	}
	#clearAsyncWork(message: string): void {
		for (const item of this.#asyncWork.values()) { clearTimeout(item.timer); item.reject(new Error(message)); }
		this.#asyncWork.clear();
	}
	/** One SDK request per process generation. Lack of progress never falls back to editor input. */
	requestShutdown(): void {
		if (this.#shutdownRequest !== null) return;
		this.#shutdownRequest = "pending";
		this.#wakeWaiters();
	}
	editorDraft(request: EditorDraftRequest): Promise<EditorDraftResult> {
		const id = randomUUID();
		const { promise, resolve, reject } = Promise.withResolvers<EditorDraftResult>();
		const timer = setTimeout(() => { this.#editors.delete(id); reject(new Error("omp did not answer the exact editor request in time.")); }, 10_000);
		this.#editors.set(id, { request, delivered: false, resolve, reject, timer });
		this.#wakeWaiters();
		return promise;
	}
	/** Observe normal UI input only after the extension confirms its exact watch is armed. */
	watchPrompt(watch: NativePromptWatch): Promise<NativePromptWatchResult> {
		if (this.#closed) return Promise.reject(new Error("omp's prompt observation is unavailable."));
		if (!watch.id || !watch.sessionId || this.#prompts.has(watch.id) || this.#prompts.size >= 64 || watch.text.length > 1_048_576) return Promise.reject(new Error("omp could not arm the exact prompt observation."));
		if (watch.images !== undefined && (!Number.isSafeInteger(watch.images) || watch.images < 1)) return Promise.reject(new Error("omp could not arm the exact prompt attachment observation."));
		const { promise, resolve, reject } = Promise.withResolvers<NativePromptWatchResult>();
		const timer = setTimeout(() => this.forgetPrompt(watch.id), 5000);
		this.#prompts.set(watch.id, { watch: { ...watch }, sessionId: watch.sessionId, epoch: this.#jobsEpoch, delivered: false, armed: false, resolve, reject, timer });
		this.#wakeWaiters();
		return promise;
	}
	forgetPrompt(id: string, error = "omp did not arm its input observation. Your message was not sent. Try again when omp is ready."): void {
		const item = this.#prompts.get(id);
		if (!item) return;
		clearTimeout(item.timer);
		this.#prompts.delete(id);
		if (!item.armed) item.reject(new Error(error));
		if (item.delivered) {
			this.#forgottenPrompts.add(id);
			if (this.#forgottenPrompts.size > 64) this.#forgottenPrompts.delete(this.#forgottenPrompts.values().next().value!);
			this.#wakeWaiters();
		}
	}
	#clearPrompts(message: string): void {
		for (const item of this.#prompts.values()) { clearTimeout(item.timer); item.reject(new Error(message)); }
		this.#prompts.clear();
		this.#forgottenPrompts.clear();
	}
	async close(): Promise<void> {
		bridges.delete(this.hostId);
		this.#closed = true;
		this.#wakeWaiters();
		this.#clearPrompts("omp stopped before observing the prompt.");
		this.onPromptInput = undefined;
		this.onSnapshot = undefined;
		this.#clearAsyncWork("omp stopped before reporting its background work.");
		this.#clearAccounts("omp stopped before reporting its accounts.");
		this.#clearComposer("omp stopped before reporting its composer choices.");
		this.#clearReloads("omp stopped before reloading settings.");
		this.#clearControls("omp stopped before completing the control request.");
		for (const item of this.#pending.values()) { clearTimeout(item.timer); item.reject(new Error("omp stopped before answering the mode request")); }
		this.#pending.clear();
		for (const item of this.#editors.values()) { clearTimeout(item.timer); item.reject(new Error("omp stopped before answering the exact editor request.")); }
		this.#editors.clear();
		this.#server.closeAllConnections();
		if (this.#server.listening) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#server.close(() => resolve());
			await promise;
		}
	}
}
export async function createNativeBridge(hostId: string, privateDir: string): Promise<NativeBridge> {
	const bridge = new NativeBridge(hostId, privateDir);
	try { await bridge.start(); return bridge; }
	catch (error) { await bridge.close(); throw error; }
}
export function nativeBridge(hostId: string): NativeBridge {
	const bridge = bridges.get(hostId);
	if (!bridge) throw new Error("The hosted omp bridge is unavailable");
	return bridge;
}
