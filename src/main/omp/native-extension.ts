import { resolveAgentDataDir } from "./history-path";
import { exactEditorDraft } from "./native-editor";
import { expandedPromptTextMatches } from "../../shared/prompt-input";
import { sessionAccountSnapshot } from "./native-accounts";
import { readComposerAssist } from "./native-composer";

/** Written into each app-hosted chat's private directory. Optional omp SDK and pi-tui exports load lazily at runtime. */
export const NATIVE_EXTENSION_SOURCE = String.raw`
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
// Every .toString()-embedded helper must be self-contained without module-scope symbol references,
// because production out/main minification renames module bindings.
const resolveAgentDataDir = ${resolveAgentDataDir.toString()};
const resolveHistoryDbPath = input => input.join(resolveAgentDataDir(input), "history.db");
const exactEditorDraft = ${exactEditorDraft.toString()};
const expandedPromptTextMatches = ${expandedPromptTextMatches.toString()};
const sessionAccountSnapshot = ${sessionAccountSnapshot.toString()};
const readComposerAssist = ${readComposerAssist.toString()};
const bridgeUrl = process.env.VOMP_NATIVE_BRIDGE;
delete process.env.VOMP_NATIVE_BRIDGE;

export default function visualOmpNative(pi) {
	const url = bridgeUrl;
	if (!url) return;
	const historyDbPath = resolveHistoryDbPath({
		agentDir: pi.pi.getAgentDir(), home: homedir(), platform: process.platform,
		configDir: process.env.PI_CONFIG_DIR, ompProfile: process.env.OMP_PROFILE,
		piProfile: process.env.PI_PROFILE, xdgDataHome: process.env.XDG_DATA_HOME,
		join, exists: existsSync,
	});
	let context;
	let stopped = false;
	let dirtyTimer;
	let retryTimer;
	let pollAbort;
	let last = "";
	let jobsEpoch = null;
	let jobsEpochSeq = 0;
	let epochRevision = 0;
	let retiredEpochs = new Set();
	let lastPlanReviewId = null;
	let publishing = false;
	let publishAgain = false;
	let lifecycle = 0;
	let lastTheme;
	let themeRevision = 0;
	let themeIdentity = null;
	const promptWatches = new Map();
	let autocomplete;
	let keywordEngine;
	const DIRTY_CHECK_MS = 500;
	// Optional host exports resolve dynamically so omp subpath moves never block extension load or prompt submission.
	const sdkModule = typeof ompSdk === "object" && ompSdk ? Promise.resolve(ompSdk) : import("@oh-my-pi/pi-coding-agent").catch(() => ({}));
	const themeHelpers = (async () => {
		const sdk = await sdkModule;
		const themeLoader = typeof loadThemeJson === "function"
			? { loadThemeJson }
			: await import("@oh-my-pi/pi-tui/theme/loader").catch(() => undefined);
		const colors = typeof themeColor === "object" && themeColor
			? themeColor
			: await import("@oh-my-pi/pi-tui/theme/color").catch(() => undefined);
		const themeRuntime = typeof sdk.getCurrentThemeName === "function"
			? undefined
			: await import("@oh-my-pi/pi-tui/theme/runtime").catch(() => undefined);
		const themeValues = typeof colors?.resolveVarRefs === "function"
			? undefined
			: await import("@oh-my-pi/pi-tui/theme/theme").catch(() => undefined);
		return {
			loadTheme: typeof themeLoader?.loadThemeJson === "function" ? themeLoader.loadThemeJson : undefined,
			getCurrentThemeName: typeof sdk.getCurrentThemeName === "function"
				? sdk.getCurrentThemeName
				: typeof themeRuntime?.currentTheme === "function"
					? () => themeRuntime.currentTheme()?.name ?? null
					: undefined,
			resolveVar: typeof colors?.resolveVarRefs === "function"
				? colors.resolveVarRefs
				: typeof themeValues?.resolveColorValue === "function"
					? themeValues.resolveColorValue
					: undefined,
			toHex: typeof colors?.ansi256ToHex === "function"
				? colors.ansi256ToHex
				: typeof colors?.paletteHex === "function"
					? colors.paletteHex
					: undefined,
		};
	})();
	const settingsModule = typeof ompSettings === "object" && ompSettings
		? Promise.resolve(ompSettings)
		: import("@oh-my-pi/pi-coding-agent/modes/settings").catch(() => undefined);
	const continueShortcutsReader = Promise.all([settingsModule, sdkModule]).then(([handles, sdk]) => {
		if (typeof handles?.cfgContinueShortcuts?.get !== "function" || !sdk?.settings) return null;
		return () => {
			const value = handles.cfgContinueShortcuts.get(sdk.settings);
			return Array.isArray(value) ? value.filter(entry => typeof entry === "string") : null;
		};
	}).catch(() => null);
	const keywordModules = Promise.all([
		import("@oh-my-pi/pi-coding-agent/modes/magic-keywords"),
		settingsModule,
		sdkModule,
		import("@oh-my-pi/pi-coding-agent/session/magic-keywords"),
	]).then(([words, handles, sdk, prose]) => {
		if (!Array.isArray(words.MAGIC_KEYWORDS) || typeof prose.magicKeywordRanges !== "function" || typeof handles?.cfgMagicKeywordsEnabled?.get !== "function" || !handles?.cfgMagicKeyword) return;
		keywordEngine = {
			keywords: words.MAGIC_KEYWORDS,
			ranges: (text, wordList) => prose.magicKeywordRanges(text, wordList),
			enabled: id => id === undefined ? handles.cfgMagicKeywordsEnabled.get(sdk.settings) : handles.cfgMagicKeyword[id]?.get(sdk.settings) === true,
		};
	}).catch(() => undefined);
	let promptSessionId;
	function forgetPrompt(id) {
		const watch = promptWatches.get(id);
		if (!watch) return;
		clearTimeout(watch.timer);
		delete watch.text;
		promptWatches.delete(id);
	}
	function clearPromptWatches() {
		for (const id of promptWatches.keys()) forgetPrompt(id);
	}
	function clearTimers() {
		clearTimeout(dirtyTimer);
		dirtyTimer = undefined;
		clearTimeout(retryTimer);
		retryTimer = undefined;
		try { pollAbort?.abort(); } catch {}
		pollAbort = undefined;
	}
	function parseEpochSeq(headers) {
		const raw = headers?.get("X-Vomp-Jobs-Epoch-Seq");
		if (typeof raw !== "string") return null;
		const match = /^seq:(\d+)$/.exec(raw.trim());
		if (!match) return null;
		const parsed = Number(match[1]);
		return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
	}
	function syncEpoch(nextEpoch, nextSeq = null) {
		if (!nextEpoch) return false;
		if (nextEpoch === jobsEpoch) {
			if (nextSeq !== null && nextSeq > jobsEpochSeq) jobsEpochSeq = nextSeq;
			return false;
		}
		if (nextSeq !== null && jobsEpochSeq > 0 && nextSeq < jobsEpochSeq) return false;
		if (nextSeq === null && retiredEpochs.has(nextEpoch)) return false;
		if (jobsEpoch) {
			retiredEpochs.add(jobsEpoch);
			if (retiredEpochs.size > 64) {
				const oldest = retiredEpochs.values().next().value;
				if (oldest !== undefined) retiredEpochs.delete(oldest);
			}
		}
		jobsEpoch = nextEpoch;
		if (nextSeq !== null) jobsEpochSeq = nextSeq;
		epochRevision++;
		clearPromptWatches();
		last = "";
		return true;
	}
	function currentPromptSession() {
		const sessionId = context?.sessionManager.getSessionId();
		if (sessionId !== promptSessionId) { clearPromptWatches(); promptSessionId = sessionId; }
		return sessionId;
	}
	function promptState(id, watch, state, emptyResume, error) {
		return fetch(url + "/prompt/" + encodeURIComponent(id), { method: "POST", body: JSON.stringify({ state, epoch: watch.epoch, sessionId: watch.sessionId, emptyResume, error }), signal: AbortSignal.timeout(2000) });
	}
	function postControl(id, payload) {
		return fetch(url + "/control/" + encodeURIComponent(id), { method: "POST", body: JSON.stringify(payload), signal: AbortSignal.timeout(2000) });
	}
	function matchesPromptInput(event, watch) {
		if (typeof event.text !== "string") return false;
		const images = Array.isArray(event.images) ? event.images.length : 0;
		if (images !== (watch.images ?? 0)) return false;
		return expandedPromptTextMatches(event.text, watch.text, watch.images);
	}
	function resolveModelFromRegistry(registry, target) {
		if (!registry || !target) return null;
		if (typeof registry.find === "function") {
			const direct = registry.find(target.provider, target.id);
			if (direct) return direct;
		}
		const lists = [
			typeof registry.getAvailable === "function" ? registry.getAvailable() : null,
			typeof registry.getAll === "function" ? registry.getAll() : null,
		];
		for (const list of lists) {
			if (!Array.isArray(list)) continue;
			const exact = list.find(entry => entry && entry.provider === target.provider && entry.id === target.id);
			if (exact) return exact;
		}
		return null;
	}
	function resolveServiceTierFamily(explicitFamily, model) {
		if (typeof explicitFamily === "string" && explicitFamily) return explicitFamily;
		const provider = typeof model?.provider === "string" ? model.provider.toLowerCase() : "";
		if (!provider) return null;
		if (provider.includes("anthropic")) return "anthropic";
		if (provider.includes("openai") || provider.includes("codex")) return "openai";
		if (provider.includes("google") || provider.includes("gemini")) return "google";
		return null;
	}
	function supportsServiceTier(family, tier) {
		if (tier === undefined) return family === "openai" || family === "anthropic" || family === "google";
		if (family === "openai") return tier === "priority" || tier === "flex" || tier === "ultrafast";
		if (family === "anthropic") return tier === "priority";
		if (family === "google") return tier === "priority" || tier === "flex";
		return false;
	}
	const bgHex = (theme, key) => typeof theme?.getBgHex === "function" ? theme.getBgHex(key) : typeof theme?.hex === "function" ? theme.hex(key) : undefined;
	const fgHex = (theme, key) => typeof theme?.getColorHex === "function" ? theme.getColorHex(key) : typeof theme?.hex === "function" ? theme.hex(key) : undefined;
	const fingerprint = theme => typeof theme?.getAllThemeColorHexes === "function"
		? JSON.stringify([theme.getAllThemeColorHexes(), bgHex(theme, "statusLineBg"), bgHex(theme, "selectedBg")])
		: JSON.stringify([theme?.name ?? null, theme?.json ?? null, bgHex(theme, "statusLineBg"), bgHex(theme, "selectedBg"), fgHex(theme, "text")]);
	async function readTheme(ctx) {
		const active = ctx.ui.theme;
		if (!active || active === lastTheme) return themeIdentity;
		const { loadTheme, getCurrentThemeName, resolveVar, toHex } = await themeHelpers;
		const signature = fingerprint(active);
		const currentName = typeof getCurrentThemeName === "function" ? getCurrentThemeName() : undefined;
		let name = null;
		const activeName = typeof active.name === "string" && active.name ? active.name : null;
		const current = currentName ? await ctx.ui.getTheme(currentName) : undefined;
		if (current && fingerprint(current) === signature) name = currentName;
		else if (activeName) {
			const named = currentName === activeName ? current : await ctx.ui.getTheme(activeName);
			if (named ? fingerprint(named) === signature : activeName === currentName) name = activeName;
		}
		if (!name) {
			// A selector preview may differ from the committed theme. Resolve only an unambiguous preview.
			const matches = [];
			for (const info of (await ctx.ui.getAllThemes?.()) ?? []) {
				const candidate = await ctx.ui.getTheme(info.name);
				if (candidate && fingerprint(candidate) === signature) matches.push(info.name);
			}
			if (matches.length === 1) name = matches[0];
		}
		let terminal;
		if (name && typeof loadTheme === "function") {
			const definition = await loadTheme(name);
			const resolve = value => {
				const resolved = typeof resolveVar === "function" ? resolveVar(value, definition.vars ?? {}) : value;
				return typeof resolved === "number" && typeof toHex === "function" ? toHex(resolved) : resolved;
			};
			if (definition.terminal) terminal = {
				background: definition.terminal.background === undefined ? undefined : resolve(definition.terminal.background),
				foreground: definition.terminal.foreground === undefined ? undefined : resolve(definition.terminal.foreground),
				ansi: definition.terminal.ansi?.map(resolve),
			};
		}
		lastTheme = active;
		themeIdentity = { name, terminal, background: bgHex(active, "statusLineBg"), foreground: fgHex(active, "text"), revision: ++themeRevision };
		return themeIdentity;
	}
	function runningJobs(ctx) {
		// The SDK returns summaries, without output. Never request captions or widgets here: omp owns their model calls.
		const jobs = ctx.getAsyncJobSnapshot?.()?.running ?? [];
		const summaries = [];
		let size = 1;
		for (const job of jobs) {
			if (summaries.length === 100) break;
			if (typeof job.id !== "string" || !job.id || job.id.length > 256) continue;
			const summary = {
				id: job.id,
				intent: typeof job.intent === "string" ? job.intent.slice(0, 2048).trim() || null : null,
				caption: typeof job.caption === "string" ? job.caption.slice(0, 1024).trim() || null : null,
			};
			size += JSON.stringify(summary).length + 1;
			if (size > 24000) break; // Leave room for modes, theme and location in the bridge's 64 KiB request.
			summaries.push(summary);
		}
		return summaries;
	}
	function scheduledPromptsSnapshot(ctx) {
		const entries = typeof ctx.sessionManager?.getEntries === "function" ? ctx.sessionManager.getEntries() : null;
		if (!Array.isArray(entries) || entries.length === 0) return { prompts: [], total: 0 };
		for (let index = entries.length - 1; index >= 0; index--) {
			const entry = entries[index];
			if (!entry || entry.type !== "custom" || entry.customType !== "scheduled_prompts") continue;
			const list = Array.isArray(entry.data?.prompts) ? entry.data.prompts : [];
			const valid = [];
			for (const item of list) {
				if (!item || typeof item !== "object") continue;
				if (!Number.isSafeInteger(item.id) || item.id < 1 || typeof item.text !== "string" || !Number.isFinite(item.dueAt) || !Number.isFinite(item.createdAt)) continue;
				valid.push({ id: item.id, text: item.text.slice(0, 2000), dueAt: item.dueAt, createdAt: item.createdAt });
			}
			valid.sort((a, b) => a.dueAt - b.dueAt || a.id - b.id);
			const bounded = [];
			let size = 1;
			for (const item of valid) {
				if (bounded.length === 50) break;
				let entry = item;
				let entrySize = JSON.stringify(entry).length + 1;
				if (bounded.length === 0 && entrySize > 12000) {
					entry = { ...item, text: item.text.slice(0, 500) };
					entrySize = JSON.stringify(entry).length + 1;
				}
				if (bounded.length > 0 && size + entrySize > 12000) break;
				size += entrySize;
				bounded.push(entry);
			}
			return { prompts: bounded, total: valid.length };
		}
		return { prompts: [], total: 0 };
	}
	function workspaceDirsSnapshot(ctx) {
		const raw =
			typeof ctx.getWorkspaceDirs === "function"
				? ctx.getWorkspaceDirs()
				: typeof ctx.sessionManager?.getWorkspaceDirs === "function"
					? ctx.sessionManager.getWorkspaceDirs()
					: ctx.workspaceDirs;
		if (!Array.isArray(raw)) return [];
		const dirs = [];
		const seen = new Set();
		for (const item of raw) {
			if (typeof item !== "string") continue;
			const trimmed = item.trim();
			if (!trimmed || trimmed.length > 4096 || seen.has(trimmed)) continue;
			seen.add(trimmed);
			dirs.push(trimmed);
			if (dirs.length === 64) break;
		}
		return dirs;
	}
	async function publishOnce() {
		if (!context || stopped) return false;
		const ctx = context;
		const current = lifecycle;
		let theme = themeIdentity;
		try { theme = await readTheme(ctx); }
		catch {
			lastTheme = ctx.ui.theme;
			// A terminal-only JSON error must not prevent mode or location publication.
			if (!theme) {
				try { theme = { name: null, background: bgHex(ctx.ui.theme, "statusLineBg"), foreground: fgHex(ctx.ui.theme, "text"), revision: ++themeRevision }; }
				catch { theme = null; }
			}
			themeIdentity = theme;
		}
		const sdk = await sdkModule;
		if (stopped || current !== lifecycle) return false;
		const scheduled = scheduledPromptsSnapshot(ctx);
		const workspaceDirs = workspaceDirsSnapshot(ctx);
		const pid = typeof process.pid === "number" && Number.isInteger(process.pid) && process.pid > 0 ? process.pid : undefined;
		const pendingReview = typeof ctx.getPendingPlanReview === "function" ? ctx.getPendingPlanReview()?.reviewId : undefined;
		const pendingPlanReviewId = typeof pendingReview === "string" && pendingReview ? pendingReview : lastPlanReviewId ?? undefined;
		const snapshot = {
			ompVersion: typeof sdk.VERSION === "string" ? sdk.VERSION : undefined,
			pid,
			pendingPlanReviewId,
			modes: ctx.sessionModes?.getState() ?? null,
			theme,
			historyDbPath,
			sessionAccounts: sessionAccountSnapshot(ctx),
			asyncJobs: runningJobs(ctx),
			scheduledPrompts: scheduled.prompts,
			scheduledPromptsTotal: scheduled.total,
			workspaceDirs,
			asyncJobsEpoch: jobsEpoch,
			location: { cwd: ctx.sessionManager.getCwd(), sessionFile: ctx.sessionManager.getSessionFile() ?? null, sessionId: ctx.sessionManager.getSessionId() },
		};
		const encoded = JSON.stringify(snapshot);
		if (encoded === last) return false;
		const revisionBefore = epochRevision;
		const response = await fetch(url + "/snapshot", { method: "POST", body: encoded, signal: AbortSignal.timeout(2000) });
		if (stopped || current !== lifecycle) return false;
		const headerEpoch = response.headers?.get("X-Vomp-Jobs-Epoch") ?? null;
		const headerSeq = parseEpochSeq(response.headers);
		if (headerSeq === null && epochRevision !== revisionBefore && headerEpoch !== jobsEpoch) return false;
		if (syncEpoch(headerEpoch, headerSeq)) return true;
		if (response.ok && epochRevision === revisionBefore) last = encoded;
		return false;
	}
	async function publish() {
		if (!context || stopped) return;
		if (publishing) { publishAgain = true; return; }
		publishing = true;
		try {
			let attempts = 0;
			do {
				publishAgain = false;
				const epochChanged = await publishOnce();
				if (epochChanged) publishAgain = true;
				attempts++;
			} while (publishAgain && attempts < 3 && !stopped && context);
		} finally {
			publishing = false;
		}
	}
	function scheduleDirtyCheck(current) {
		clearTimeout(dirtyTimer);
		dirtyTimer = setTimeout(async () => {
			if (stopped || current !== lifecycle) return;
			await publish().catch(() => undefined);
			if (!stopped && current === lifecycle) scheduleDirtyCheck(current);
		}, DIRTY_CHECK_MS);
	}
	function waitBackoff(ms, current) {
		return new Promise(resolve => {
			clearTimeout(retryTimer);
			retryTimer = setTimeout(() => {
				retryTimer = undefined;
				resolve();
			}, ms);
			if (stopped || current !== lifecycle) {
				clearTimeout(retryTimer);
				retryTimer = undefined;
				resolve();
			}
		});
	}
	async function handleRequestItem(item, current) {
		if (stopped || current !== lifecycle || !context) return;
		if (item.kind === "composerAssist") {
			if (item.composer.keywords !== false) await keywordModules;
			const result = await readComposerAssist(item.composer, {
				...keywordEngine,
				complete: autocomplete && ((...args) => autocomplete.getSuggestions(...args)),
			});
			if (stopped || current !== lifecycle) return;
			await fetch(url + "/composer/" + item.id, { method: "POST", body: JSON.stringify(result), signal: AbortSignal.timeout(2000) });
			return;
		}
		if (item.kind === "sessionAccounts") {
			const storage = context.modelRegistry?.authStorage;
			let accounts = null;
			try {
				await storage?.credentials.reload();
				accounts = sessionAccountSnapshot(context);
			} catch {}
			if (stopped || current !== lifecycle) return;
			await fetch(url + "/accounts/" + item.id, { method: "POST", body: JSON.stringify(accounts), signal: AbortSignal.timeout(2000) });
			return;
		}
		if (item.kind === "reloadSettings") {
			let ok = false;
			let error;
			try {
				const sdk = await sdkModule;
				if (typeof sdk?.settings?.reloadFromDisk === "function") {
					await sdk.settings.reloadFromDisk();
					ok = true;
				}
			} catch (err) {
				ok = false;
				error = err instanceof Error ? err.message : String(err);
			}
			if (stopped || current !== lifecycle) return;
			await fetch(url + "/reload-settings/" + item.id, { method: "POST", body: JSON.stringify({ ok, error }), signal: AbortSignal.timeout(2000) });
			return;
		}
		if (item.kind === "setModel") {
			let result = { ok: false, reason: "unavailable" };
			if (typeof pi.setModel === "function" && context.modelRegistry) {
				try {
					const resolved = resolveModelFromRegistry(context.modelRegistry, item.model);
					if (!resolved) {
						result = { ok: false, reason: "not_found", message: "The selected model is not available in omp." };
					} else {
						const usage = typeof context.getContextUsage === "function" ? context.getContextUsage() : undefined;
						const tokens = typeof usage?.tokens === "number" ? usage.tokens : 0;
						const windowSize = typeof resolved.contextWindow === "number" ? resolved.contextWindow : 0;
						if (windowSize > 0 && tokens > windowSize) {
							result = { ok: false, reason: "over_context", message: "The current conversation exceeds that model's context window." };
						} else {
							const switched = await pi.setModel(resolved);
							result = switched === false
								? { ok: false, reason: "rejected", message: "No credentials are available for that model." }
								: { ok: true };
						}
					}
				} catch (err) {
					result = { ok: false, reason: "error", message: err instanceof Error ? err.message : String(err) };
				}
			}
			if (stopped || current !== lifecycle) return;
			await postControl(item.id, result);
			if (result.ok) void publish().catch(() => undefined);
			return;
		}
		if (item.kind === "setThinkingLevel") {
			let result = { ok: false, reason: "unavailable" };
			if (typeof pi.setThinkingLevel === "function") {
				try {
					const out = await pi.setThinkingLevel(item.level);
					result = out === false ? { ok: false, reason: "rejected" } : { ok: true };
				} catch (err) {
					result = { ok: false, reason: "error", message: err instanceof Error ? err.message : String(err) };
				}
			}
			if (stopped || current !== lifecycle) return;
			await postControl(item.id, result);
			return;
		}
		if (item.kind === "setServiceTier") {
			let result = { ok: false, reason: "unavailable" };
			if (typeof pi.setServiceTier === "function") {
				try {
					const tierValue = item.tier === "default" || item.tier === null ? undefined : item.tier;
					if (pi.setServiceTier.length >= 2) {
						const family = resolveServiceTierFamily(item.family, context.model);
						if (!family || (!item.family && !supportsServiceTier(family, tierValue))) {
							result = { ok: false, reason: "unavailable" };
						} else {
							const out = await pi.setServiceTier(family, tierValue);
							result = out === false ? { ok: false, reason: "rejected" } : { ok: true };
						}
					} else {
						const out = await pi.setServiceTier(item.tier ?? "default");
						result = out === false ? { ok: false, reason: "rejected" } : { ok: true };
					}
				} catch (err) {
					result = { ok: false, reason: "error", message: err instanceof Error ? err.message : String(err) };
				}
			}
			if (stopped || current !== lifecycle) return;
			await postControl(item.id, result);
			return;
		}
		if (item.kind === "setSessionName") {
			let result = { ok: false, reason: "unavailable" };
			if (typeof pi.setSessionName === "function") {
				try {
					const out = await pi.setSessionName(item.name);
					result = out === false ? { ok: false, reason: "rejected" } : { ok: true };
				} catch (err) {
					result = { ok: false, reason: "error", message: err instanceof Error ? err.message : String(err) };
				}
			}
			if (stopped || current !== lifecycle) return;
			await postControl(item.id, result);
			if (result.ok) void publish().catch(() => undefined);
			return;
		}
		if (item.kind === "compact") {
			let result = { ok: false, reason: "unavailable" };
			if (typeof context.compact === "function") {
				try {
					const opts = item.options ?? {};
					if (opts.mode) {
						await context.compact({ mode: opts.mode, ...(opts.instructions ? { internalGuidance: opts.instructions } : {}) });
					} else if (opts.instructions) {
						await context.compact(opts.instructions);
					} else {
						await context.compact();
					}
					result = { ok: true };
				} catch (err) {
					result = { ok: false, reason: "error", message: err instanceof Error ? err.message : String(err) };
				}
			}
			if (stopped || current !== lifecycle) return;
			await postControl(item.id, result);
			if (result.ok) void publish().catch(() => undefined);
			return;
		}
		if (item.kind === "getContextUsage") {
			let result = { ok: false, reason: "unavailable" };
			if (typeof context.getContextUsage === "function") {
				try {
					const usage = await context.getContextUsage();
					result = { ok: true, usage: usage ?? null };
				} catch (err) {
					result = { ok: false, reason: "error", message: err instanceof Error ? err.message : String(err) };
				}
			}
			if (stopped || current !== lifecycle) return;
			await postControl(item.id, result);
			return;
		}
		if (item.kind === "getContextBreakdown") {
			let result = { ok: false, reason: "unavailable" };
			if (typeof context.getContextBreakdown === "function") {
				try {
					const breakdown = await context.getContextBreakdown();
					result = { ok: true, breakdown: breakdown ?? null };
				} catch (err) {
					result = { ok: false, reason: "error", message: err instanceof Error ? err.message : String(err) };
				}
			}
			if (stopped || current !== lifecycle) return;
			await postControl(item.id, result);
			return;
		}
		if (item.kind === "resolvePlanReview") {
			let result = { ok: false, reason: "unavailable" };
			if (typeof context.resolvePlanReview === "function") {
				try {
					const pending = typeof context.getPendingPlanReview === "function" ? context.getPendingPlanReview() : undefined;
					const reviewId = pending?.reviewId || item.review?.reviewId || lastPlanReviewId;
					if (!reviewId) {
						result = { ok: false, reason: "rejected", message: "Plan Review is no longer open." };
					} else {
						const extra = item.review?.feedback || item.review?.role
							? {
								...(item.review.feedback ? { feedback: item.review.feedback } : {}),
								...(item.review.role ? { role: item.review.role } : {}),
							}
							: undefined;
						const resolved = extra
							? await context.resolvePlanReview(reviewId, item.review.choice, extra)
							: await context.resolvePlanReview(reviewId, item.review.choice);
						result = resolved === false
							? { ok: false, reason: "rejected", message: "Plan Review is no longer available." }
							: { ok: true };
					}
				} catch (err) {
					result = { ok: false, reason: "error", message: err instanceof Error ? err.message : String(err) };
				}
			}
			if (stopped || current !== lifecycle) return;
			await postControl(item.id, result);
			if (result.ok) void publish().catch(() => undefined);
			return;
		}
		if (item.kind === "forgetPrompt") {
			if (item.epoch === jobsEpoch) forgetPrompt(item.id);
			return;
		}
		if (item.kind === "watchPrompt") {
			const watch = item.prompt;
			if (item.epoch !== jobsEpoch || !watch || watch.id !== item.id || watch.sessionId !== currentPromptSession() || typeof watch.text !== "string") return;
			if (watch.images !== undefined && (!Number.isSafeInteger(watch.images) || watch.images < 1)) return;
			let size = watch.text.length;
			for (const pending of promptWatches.values()) size += pending.text.length;
			if (promptWatches.has(item.id) || promptWatches.size >= 64 || size > 1_048_576) {
				await promptState(item.id, { ...watch, epoch: item.epoch }, "error");
				return;
			}
			const armed = { sessionId: watch.sessionId, text: watch.text, images: watch.images, epoch: item.epoch, timer: undefined };
			try {
				const readContinueShortcuts = await continueShortcutsReader;
				if (stopped || current !== lifecycle) return;
				const effectiveContinueShortcuts = readContinueShortcuts?.() ?? [".", "c"];
				promptWatches.set(item.id, armed);
				armed.timer = setTimeout(() => { if (promptWatches.get(item.id) === armed) forgetPrompt(item.id); }, 30_000);
				if (promptWatches.get(item.id) !== armed) throw new Error("omp received another input before this message could be written. Send it again.");
				delete watch.text;
				const branch = !armed.images && effectiveContinueShortcuts.includes(armed.text) && context.isIdle() && !context.hasPendingMessages() ? context.sessionManager.getBranch?.() : undefined;
				const emptyResume = Array.isArray(branch) && !branch.some(entry => entry.type === "message" && entry.message?.role === "user");
				const confirmation = await promptState(item.id, armed, "armed", emptyResume);
				if (!confirmation.ok && promptWatches.get(item.id) === armed) forgetPrompt(item.id);
			} catch (error) {
				if (promptWatches.get(item.id) === armed) forgetPrompt(item.id);
				await promptState(item.id, armed, "error", undefined, error instanceof Error ? error.message : String(error));
			}
			return;
		}
		if (item.kind === "shutdown") {
			// This enters InteractiveMode.requestShutdown(), not the editor submit path.
			// If the SDK is unavailable, the host retains its explicit native stop decision.
			if (typeof context.shutdown === "function") context.shutdown();
			return;
		}
		if (item.kind === "asyncWork") {
			// A fresh owner-scoped sample includes delivery handoffs, not just running rows.
			// The sink stays in flight until its yield-queue entry injects or is discarded.
			const jobs = context.getAsyncJobSnapshot?.();
			const pending = jobs?.delivery && typeof jobs.delivery.queued === "number" && typeof jobs.delivery.delivering === "boolean"
				? jobs.running.length > 0 || jobs.delivery.queued > 0 || jobs.delivery.delivering || !context.isIdle() || context.hasPendingMessages()
				: null;
			await fetch(url + "/async-work/" + item.id, { method: "POST", body: JSON.stringify({ pending }), signal: AbortSignal.timeout(2000) });
			return;
		}
		if (item.kind === "editorDraft") {
			const result = exactEditorDraft(context.ui, item.editor, context.sessionManager.getSessionId());
			await fetch(url + "/editor/" + item.id, { method: "POST", body: JSON.stringify(result), signal: AbortSignal.timeout(2000) });
			return;
		}
		if (!context.sessionModes || !item.request) return;
		const result = await context.sessionModes.set(item.request);
		await fetch(url + "/result/" + item.id, { method: "POST", body: JSON.stringify(result), signal: AbortSignal.timeout(2000) });
	}
	async function pollOnce(current, park) {
		if (stopped || current !== lifecycle || !context) return { ok: false, hadItems: false, epochChanged: false };
		const requestUrl = park && jobsEpoch ? url + "/requests?epoch=" + encodeURIComponent(jobsEpoch) : url + "/requests";
		const timeoutSignal = AbortSignal.timeout(park ? 35_000 : 2_000);
		const signal = pollAbort && typeof AbortSignal.any === "function"
			? AbortSignal.any([pollAbort.signal, timeoutSignal])
			: timeoutSignal;
		const response = await fetch(requestUrl, { signal });
		if (stopped || current !== lifecycle) return { ok: false, hadItems: false, epochChanged: false };
		const epoch = response.headers?.get("X-Vomp-Jobs-Epoch") ?? null;
		const epochSeq = parseEpochSeq(response.headers);
		const epochChanged = syncEpoch(epoch, epochSeq);
		if (epochChanged) void publish().catch(() => undefined);
		currentPromptSession();
		if (!response.ok) return { ok: false, hadItems: false, epochChanged };
		const requests = await response.json();
		if (stopped || current !== lifecycle) return { ok: false, hadItems: false, epochChanged };
		const items = Array.isArray(requests) ? requests : [];
		for (const item of items) {
			if (stopped || current !== lifecycle) return { ok: false, hadItems: items.length > 0, epochChanged };
			if (item.kind === "compact" || (!item.kind && item.request)) {
				void handleRequestItem(item, current).catch(() => undefined);
				continue;
			}
			await handleRequestItem(item, current);
		}
		return { ok: true, hadItems: items.length > 0, epochChanged };
	}
	async function runRequestLoop(current) {
		while (!stopped && current === lifecycle && context) {
			if (!jobsEpoch) {
				await waitBackoff(50, current);
				if (stopped || current !== lifecycle) return;
			}
			const startedAt = Date.now();
			let outcome = { ok: false, hadItems: false, epochChanged: false };
			try {
				outcome = await pollOnce(current, Boolean(jobsEpoch));
			} catch {
				/* Closing a host closes its private bridge first. No transcript or model output is generated. */
			}
			if (stopped || current !== lifecycle) return;
			if (!outcome.ok) {
				await waitBackoff(250, current);
			} else if (!outcome.hadItems && !outcome.epochChanged && Date.now() - startedAt < 25) {
				await waitBackoff(50, current);
			}
		}
	}
	pi.on("input", (event, ctx) => {
		if (stopped || !context || event.source !== "interactive" || ctx.agent.kind !== "main" || ctx.sessionManager.getSessionId() !== currentPromptSession()) return;
		for (const [id, watch] of promptWatches) {
			if (watch.sessionId !== ctx.sessionManager.getSessionId() || !matchesPromptInput(event, watch)) continue;
			forgetPrompt(id);
			void promptState(id, watch, "input").catch(() => undefined);
			break;
		}
		// Observation never transforms, handles, submits, or waits for this input.
	});
	const startSession = async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		delete process.env.VOMP_NATIVE_BRIDGE;
		clearPromptWatches(); promptSessionId = ctx.sessionManager.getSessionId();
		ctx.ui.addAutocompleteProvider?.(current => { autocomplete = current; return current; });
		clearTimers();
		context = ctx; stopped = false; last = ""; jobsEpoch = null; jobsEpochSeq = 0; epochRevision = 0; retiredEpochs = new Set(); lastPlanReviewId = null;
		const current = ++lifecycle;
		pollAbort = typeof AbortController === "function" ? new AbortController() : undefined;
		await publish().catch(() => undefined);
		if (stopped || current !== lifecycle) return;
		await pollOnce(current, false).catch(() => undefined);
		if (stopped || current !== lifecycle) return;
		scheduleDirtyCheck(current);
		void runRequestLoop(current);
	};
	pi.on("session_start", startSession);
	pi.on("session_switch", startSession);
	const publishOnEvent = async (_event, ctx) => {
		if (ctx?.agent?.kind !== "main") return;
		context = ctx; await publish().catch(() => undefined);
	};
	pi.on("mode_changed", publishOnEvent);
	pi.on("turn_end", publishOnEvent);
	pi.on("agent_end", publishOnEvent);
	pi.on("model_select", publishOnEvent);
	pi.on("session_compact", publishOnEvent);
	pi.on("plan_review_requested", async (event, ctx) => {
		if (ctx?.agent?.kind !== "main") return;
		lastPlanReviewId = typeof event?.reviewId === "string" && event.reviewId ? event.reviewId : lastPlanReviewId;
		context = ctx; await publish().catch(() => undefined);
	});
	pi.on("plan_review_resolved", async (_event, ctx) => {
		if (ctx?.agent?.kind !== "main") return;
		lastPlanReviewId = null;
		context = ctx; await publish().catch(() => undefined);
	});
	pi.on("session_shutdown", async () => {
		// omp's spawn-based restart inherits the environment after teardown. Restore only at the main session's shutdown.
		const ctx = context;
		if (ctx) process.env.VOMP_NATIVE_BRIDGE = url;
		stopped = true; const current = ++lifecycle; clearTimers(); clearPromptWatches(); promptSessionId = undefined; lastPlanReviewId = null;
		if (ctx) {
			try { await fetch(url + "/snapshot", { method: "POST", body: JSON.stringify({ modes: ctx.sessionModes?.getState() ?? null, theme: themeIdentity, historyDbPath, asyncJobsEpoch: jobsEpoch, shutdown: "teardown", location: { cwd: ctx.sessionManager.getCwd(), sessionFile: ctx.sessionManager.getSessionFile() ?? null, sessionId: ctx.sessionManager.getSessionId() } }), signal: AbortSignal.timeout(2000) }); }
			catch { /* The host may already have closed its private bridge. */ }
		}
		if (current === lifecycle) context = undefined;
	});
}
`;
