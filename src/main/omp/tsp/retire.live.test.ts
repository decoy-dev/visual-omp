import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { compareSemver } from "@shared/semver";
import type { TspNode } from "@shared/tsp";
import type { TspRendererEvent } from "@shared/tsp-host";
import { commandNodeText } from "@shared/tsp/command-result";
import { hookDialogTarget } from "@shared/tsp/dialogs";
import { planChoice, planReview } from "@shared/tsp/plan-review";
import { TSP_ACTIONS, TSP_ROLES } from "@shared/tsp/roles";
import { treeSelector } from "@shared/tsp/tree-navigation";
import { liveSurfaces, walkNodes } from "@shared/tsp/view-state";
import { scriptedProvider, type ScriptedProvider, type ScriptedReply } from "../../../../test-support/tsp/main/scripted-provider";

// Only environment/desktop integration is replaced. The PTY, relay, collab registry,
// native extension, TSP transport and guarded SessionHost input paths are production code.
const isolated = vi.hoisted(() => ({ env: {} as NodeJS.ProcessEnv, bin: "", agent: "" }));
vi.mock("../../env", () => ({ userEnv: async () => isolated.env, ptyEnv: (env: NodeJS.ProcessEnv) => env }));
vi.mock("../../ipc", () => ({ broadcast: vi.fn() }));
vi.mock("../../prefs", () => ({ getPrefs: () => ({ theme: "light", reducedMotion: "on" }) }));
vi.mock("../locate", () => ({ ompPath: async () => isolated.bin }));
vi.mock("../refused", () => ({ ompStartError: (error: unknown) => error }));
vi.mock("../paths", () => ({ agentDir: () => isolated.agent, sessionsDir: () => join(isolated.agent, "sessions") }));
vi.mock("../sessions", () => ({ findSessionFile: async () => null, onSessionsChanged: vi.fn() }));
vi.mock("electron", () => ({ app: { getPath: () => "/nonexistent/visual-omp-live-test-profile" }, BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] }, dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) }, nativeTheme: { on: vi.fn(), removeListener: vi.fn(), shouldUseDarkColors: false }, systemPreferences: { getAnimationSettings: () => ({ prefersReducedMotion: true }) } }));

import { SessionHost } from "../host";
import { nativeBridge } from "../native-bridge";
import { GuestClient } from "../../../renderer/src/collab/lib/client";

type ProviderRequest = { model: string; messages: { role: string; content?: unknown; tool_calls?: { function: { name: string; arguments: string } }[] }[] };
const fixtures = resolve("src/main/omp/tsp/fixtures");

// This gate does not mount a renderer. ComposerPolling.test.ts and typed.test.ts
// independently cover absence of the renderer's classic 1000/450-ms screen polls.
describe.skipIf(!process.env.OMP_BIN || process.platform === "win32")("TSP painted-reader retirement with a production host", () => {
	it("keeps one host through message, command, hook, tree, model, thinking, plan and shutdown without screen reads", async () => {
		const root = await mkdtemp(join(tmpdir(), "vomp-tsp-retire-"));
		let host: SessionHost | undefined;
		let provider: ScriptedProvider | undefined;
		let guest: GuestClient | undefined;
		let unsubscribeGuest: (() => void) | undefined;
		try {
			const home = join(root, "home"), agent = join(root, "agent");
			await Promise.all([mkdir(home), mkdir(agent)]);
			isolated.bin = resolve(process.env.OMP_BIN!);
			isolated.agent = agent;
			isolated.env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"), PI_CODING_AGENT_DIR: agent, PI_CONFIG_DIR: agent, TMPDIR: root, TERM: "xterm-256color", COLORTERM: "truecolor" };

			// Reuse the recorder's checked-in plan conversation, adapting its `xd://propose`
			// submission to `propose` (or `bash propose`) when omp 19.1+ no longer asks for `xd://propose`.
			const recordedPlan = JSON.parse(await readFile(join(fixtures, "18.15.0/plan-review-refine.provider.json"), "utf8")) as ProviderRequest[];
			const planCalls = recordedPlan.at(-1)!.messages.flatMap(message => message.tool_calls ?? []);
			expect(planCalls).toHaveLength(2);
			const script: ScriptedReply[] = [
				{ text: "Fixture retirement answer." },
				...planCalls.map(call => {
					const args = JSON.parse(call.function.arguments) as { path?: string; content?: string };
					if (call.function.name === "write" && args.path === "xd://propose") {
						const title = typeof args.content === "string" && args.content ? args.content : "fixture";
						return {
							tool: (body: { tools?: { function?: { name?: string } }[]; messages?: { role?: string; content?: unknown }[] }) => {
								const promptUsesXdPropose = (body.messages ?? []).some(message => message.role !== "assistant" && message.role !== "tool" && JSON.stringify(message.content ?? "").includes("xd://propose"));
								if (promptUsesXdPropose) return { name: call.function.name, arguments: args };
								const names = (body.tools ?? []).map(tool => tool.function?.name);
								if (names.includes("propose")) return { name: "propose", arguments: { title } };
								if (names.includes("bash")) return { name: "bash", arguments: { command: `propose ${title}` } };
								return { name: call.function.name, arguments: args };
							},
						};
					}
					return { tool: { name: call.function.name, arguments: args } };
				}),
				{ text: "Fixture refined plan includes the empty state." },
			];
			const models = ["large", "small"].map(size => ({ id: `fixture-${size}`, name: `Fixture ${size}`, reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: size === "large" ? 128000 : 32000, maxTokens: 4096 }));
			provider = await scriptedProvider(script, agent, models);
			await writeFile(join(agent, "config.yml"), JSON.stringify({ setupVersion: 999, startup: { setupWizard: false, checkUpdate: false, changelogMode: "hidden", quiet: true }, marketplace: { autoUpdate: "off" }, worktree: { onStart: "off", onExit: "keep" }, autocomplete: { enabled: false }, composer: { predictions: false }, recap: { enabled: false }, memory: { enabled: false }, idle: { enabled: false }, branchSummary: { enabled: false }, tools: { approvalMode: "yolo" }, modelRoles: { default: "fixture/fixture-large", smol: "fixture/fixture-small", plan: "fixture/fixture-small" } }));
			const seed = await readFile(join(fixtures, "extension/tree-session.jsonl"), "utf8");
			const sessionFile = join(root, "tree-session.jsonl");
			await writeFile(sessionFile, seed.replaceAll("/tmp/vomp-fixture", root));
			vi.stubEnv("VOMP_TSP", undefined);
			const current = host = new SessionHost({ cwd: root, resumeFile: sessionFile, extraArgs: ["--no-extensions", "--no-skills", "--no-rules", "--no-context-files", "--no-lsp", "--no-title", "--extension", join(fixtures, "extension/vomp-fixture.mjs"), "--model", "fixture/fixture-large", "--thinking", "off", "--tools", "write,read"] });
			const waitFor = async (label: string, predicate: () => boolean) => {
				await vi.waitFor(() => {
					expect(current.state.phase, `${label}: ${current.state.error ?? current.state.exitReason ?? "unexpected exit"}`).not.toBe("exited");
					expect(current.tspSnapshot()?.failure, label).toBeNull();
					expect(predicate(), label).toBe(true);
				}, { timeout: 20_000, interval: 30 });
			};
			const find = (predicate: (node: TspNode) => boolean) => {
				for (const surface of liveSurfaces(current.tspSnapshot()?.surfaces ?? [])) for (const node of walkNodes(surface.document)) if (predicate(node)) return { surface, node };
				return undefined;
			};
			const send = (event: TspRendererEvent) => current.tspEvent(current.state.generation, event, current.tspSnapshot()!.epoch);
			const noReads = (step: string) => expect(current.state.transport, step).toBe("tsp");
			const requestCount = (count: number, step: string) => {
				const calls = (provider!.requests as ProviderRequest[]).map(request => ({
					model: request.model, tail: JSON.stringify(request.messages.at(-1)).slice(-1500),
					system: JSON.stringify(request.messages.find(message => message.role === "system")?.content).slice(-1500),
				}));
				expect(calls.length, `${step}: ${JSON.stringify(calls)}`).toBe(count);
			};
			const ready = () => current.tspSnapshot()?.availability.available === true;
			const toast = (text: string) => !!find(node => (node.k === "toast" || node.p?.role === TSP_ROLES.noticeInfo || node.p?.role === TSP_ROLES.noticeSuccess) && commandNodeText(node).includes(text));
			const transcript = (text: string) => guest!.getSnapshot().entries.some(entry => entry.type === "message" && entry.message.role === "assistant" && entry.message.content.some(part => part.type === "text" && part.text.includes(text)));
			let questionRevision = 0;
			const mirrorQuestions = () => {
				const snapshot = current.tspSnapshot(), replica = guest?.getSnapshot();
				if (snapshot && replica) current.tspQuestions({ hostId: current.id, generation: current.state.generation, epoch: snapshot.epoch, connection: replica.uiConnection ?? 0, revision: ++questionRevision, connected: replica.phase === "live", requests: [...(replica.pendingUiRequests ?? [])] });
			};
			const connectGuest = async () => {
				await waitFor("collab link", () => current.state.phase === "live" && !!current.state.link);
				if (!guest || guestLink !== current.state.link) {
					unsubscribeGuest?.(); guest?.close();
					guestLink = current.state.link!;
					guest = new GuestClient(guestLink, "Retirement gate");
					unsubscribeGuest = guest.subscribe(mirrorQuestions);
					guest.connect();
				}
				await waitFor("collab transcript", () => guest!.getSnapshot().phase === "live");
				mirrorQuestions();
			};
			let guestLink = "";

			await current.start();
			await waitFor("startup composer", ready);
			await connectGuest();
			const identity = { id: current.id, pid: current.state.pid };
			expect(current.state.transport).toBe("tsp");
			expect(guest!.getSnapshot().entries.some(entry => entry.id === "00000006")).toBe(true);
			noReads("startup");

			await current.submit("Fixture retirement prompt");
			await waitFor("assistant answer", () => transcript("Fixture retirement answer.") && !guest!.getSnapshot().working && ready());
			expect((provider.requests as ProviderRequest[])[0]!.messages.at(-1)!.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: "text", text: expect.stringContaining("Fixture retirement prompt") })]));
			noReads("message");
			requestCount(1, "message provider calls");

			// /rename also asks the smol model for an icon, even with --no-title.
			// Use the recorded, model-free command to keep plan replies isolated.
			await current.submit("/hotkeys");
			await waitFor("keyboard shortcuts", () => !!find(node => node.p?.role === "omp.overlay.hotkeys"));
			const hotkeys = find(node => node.p?.role === "omp.overlay.hotkeys")!;
			expect(hotkeys.node.k === "overlay" && hotkeys.node.p?.head).toBe("Keyboard shortcuts");
			expect([...walkNodes(hotkeys.node)].some(node => node.k === "table" && node.p?.role === "omp.hotkeys.table")).toBe(true);
			expect(ready()).toBe(false);
			await current.keys("escape", current.state.generation, current.tspSnapshot()!.epoch);
			await waitFor("closed shortcuts", () => !find(node => node.p?.role === "omp.overlay.hotkeys") && ready());
			noReads("slash command");
			requestCount(1, "hotkeys provider calls");

			await current.submit("/vomp-fixture-input");
			await waitFor("hook input", () => hookDialogTarget(current.tspSnapshot()!.surfaces)?.dialog.body.kind === "input");
			mirrorQuestions();
			const hook = hookDialogTarget(current.tspSnapshot()!.surfaces)!;
			expect(hook.dialog.title).toBe("Enter a fixture value");
			if (hook.dialog.body.kind === "select") throw new Error("Expected fixture text input");
			await current.tspAnswer(current.state.generation, { kind: "text", sf: hook.surface.open.id, id: hook.node.id, target: hook.dialog.body.target, len: hook.dialog.body.value.length, text: "Retirement hook answer café" }, current.tspSnapshot()!.epoch);
			await waitFor("hook result", () => toast('Fixture input answer: "Retirement hook answer café"') && !hookDialogTarget(current.tspSnapshot()!.surfaces) && ready());
			noReads("hook answer");
			requestCount(1, "hook provider calls");

			await current.submit("/tree");
			await waitFor("session tree", () => !!treeSelector(current.tspSnapshot()!.surfaces));
			let tree = treeSelector(current.tspSnapshot()!.surfaces)!;
			const hasTargetEntry = (node: TspNode) => node.k === "picker"
				&& node.p?.items?.some(item => item.id === "00000003") === true
				&& (!node.p?.order || node.p.order.includes("00000003"));
			if (tree.node.k === "picker" && !hasTargetEntry(tree.node)) {
				expect(tree.node.p?.tab).not.toBe("all");
				expect(tree.node.p?.tabs?.some(tab => tab.id === "all")).toBe(true);
				expect(tree.node.p?.actions?.some(action => action.id === TSP_ACTIONS.switch)).toBe(true);
				await send({ ev: "action", sf: tree.surface.open.id, id: tree.node.id, act: TSP_ACTIONS.tab, value: "all" });
				await waitFor("session tree all entries", () => {
					const next = treeSelector(current.tspSnapshot()!.surfaces);
					return !!next && hasTargetEntry(next.node);
				});
				tree = treeSelector(current.tspSnapshot()!.surfaces)!;
			}
			await current.tspTreeActivate(current.state.generation, current.tspSnapshot()!.epoch, tree.surface.open.id, tree.node.id, "00000003");
			await waitFor("restored branch draft", () => ready() && !treeSelector(current.tspSnapshot()!.surfaces) && current.composerFacts().text === "Add a branch for the alternate fixture answer.");
			await connectGuest();
			requestCount(1, "tree provider calls");
			await current.withEditorInput(input => input.edit(0, current.composerFacts().text.length, "", 0));
			await waitFor("cleared restored draft", () => current.composerFacts().text === "");
			noReads("tree navigation");

			await waitFor("model action", () => !!find(node => node.p?.role === TSP_ROLES.composerModel && node.p?.actions?.click === TSP_ACTIONS.model));
			const model = find(node => node.p?.role === TSP_ROLES.composerModel && node.p?.actions?.click === TSP_ACTIONS.model)!;
			await send({ ev: "action", sf: model.surface.open.id, id: model.node.id, act: TSP_ACTIONS.model });
			await waitFor("model picker", () => !!find(node => node.k === "picker" && !!node.p?.items?.some(item => item.id === "fixture/fixture-small")));
			const picker = find(node => node.k === "picker" && !!node.p?.items?.some(item => item.id === "fixture/fixture-small"))!;
			await send({ ev: "activate", sf: picker.surface.open.id, id: picker.node.id, item: "fixture/fixture-small" });
			await waitFor("changed model identity", () => ready() && guest!.getSnapshot().state?.model?.id === "fixture-small");
			noReads("model change");
			// Exercise Auto and then a fixed level. Leaving Auto selected would run
			// omp's thinking judge on the plan prompt and consume a plan tool reply.
			for (const expectedLevel of ["auto", "minimal"]) {
				await waitFor("thinking action", () => !!find(node => node.p?.actions?.click === TSP_ACTIONS.thinkingCycle));
				const thinking = find(node => node.p?.actions?.click === TSP_ACTIONS.thinkingCycle)!;
				await send({ ev: "action", sf: thinking.surface.open.id, id: thinking.node.id, act: TSP_ACTIONS.thinkingCycle });
				await waitFor(`thinking level ${expectedLevel}`, () => {
					const editor = find(node => node.p?.role === TSP_ROLES.editor);
					const node = editor && [...walkNodes(editor.node)].find(node => node.k === "effort");
					const replica = guest!.getSnapshot();
					// Pending Auto is displayed literally; collab preserves the configured selector.
					return node?.k === "effort" && node.p?.level === expectedLevel
						&& replica.thinkingSelector === expectedLevel;
				});
			}
			noReads("thinking change");

			await current.submit("/plan Draft a fixture plan");
			await waitFor("plan review", () => {
				if (planReview(current.tspSnapshot()!.surfaces)) return true;
				const calls = (provider!.requests as ProviderRequest[]).map(request => ({ model: request.model, tail: request.messages.at(-1) }));
				const notices = [...liveSurfaces(current.tspSnapshot()!.surfaces)].flatMap(surface => [...walkNodes(surface.document)]).filter(node => node.k === "toast" || node.p?.role === TSP_ROLES.noticeInfo || node.p?.role === TSP_ROLES.noticeSuccess || node.p?.role === TSP_ROLES.noticeError);
				expect(false, JSON.stringify({ calls, notices })).toBe(true);
				return false;
			});
			const review = planReview(current.tspSnapshot()!.surfaces)!;
			expect(review.body).toContain("Cover the consumer-visible result.");
			expect(ready()).toBe(false);
			// omp 18.22.0 lists Refine only while its own review has annotations or deleted sections; the app's card closes the review with Cancel instead.
			await send(review.options.some(option => option.action === "refine") ? planChoice(review, "refine") : { ev: "action", sf: review.sf, id: review.cancelId!, act: "cancel" });
			await waitFor("plan refinement composer", () => !planReview(current.tspSnapshot()!.surfaces) && ready());
			await current.submit("Refine the plan: include the empty state.");
			await waitFor("refined plan answer", () => transcript("Fixture refined plan includes the empty state.") && !guest!.getSnapshot().working && ready());
			requestCount(4, "plan provider calls");
			const finalRequest = (provider.requests as ProviderRequest[]).at(-1)!;
			expect(finalRequest.model).toBe("fixture-small");
			expect(finalRequest.messages.at(-1)!.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: "text", text: "Refine the plan: include the empty state." })]));
			noReads("plan review and refinement");
			expect({ id: current.id, pid: current.state.pid }).toEqual(identity);

			await current.stop();
			expect(current.state).toMatchObject({ phase: "exited", exitCode: 0, error: null, restoreAvailable: false });
			noReads("shutdown");
		} finally {
			unsubscribeGuest?.(); guest?.close();
			try { if (host && host.state.phase !== "exited") await host.stop(); }
			finally {
				provider?.stop();
				try { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
				finally { vi.unstubAllEnvs(); isolated.env = {}; isolated.bin = ""; isolated.agent = ""; }
			}
		}
	}, 180_000);

	it("resumes working and idle interrupted turns through collab when continueShortcuts omits dot", async () => {
		const root = await mkdtemp(join(tmpdir(), "vomp-tsp-resume-live-"));
		let host: SessionHost | undefined;
		let provider: Server | undefined;
		let guest: GuestClient | undefined;
		try {
			const home = join(root, "home"), agent = join(root, "agent");
			await Promise.all([mkdir(home), mkdir(agent)]);
			isolated.bin = resolve(process.env.OMP_BIN!);
			isolated.agent = agent;
			isolated.env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"), PI_CODING_AGENT_DIR: agent, PI_CONFIG_DIR: agent, TMPDIR: root, TERM: "xterm-256color", COLORTERM: "truecolor" };
			const versionOutput = execFileSync(isolated.bin, ["--version"], { env: isolated.env, encoding: "utf8" });
			const version = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(versionOutput)?.[1];
			expect(version, versionOutput).toBeDefined();
			const requests: Array<{ messages: Array<{ role: string; content?: unknown }> }> = [];
			provider = createServer(async (request, response) => {
				try {
					const parts: Buffer[] = [];
					for await (const part of request) parts.push(Buffer.from(part));
					if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
						response.writeHead(404).end();
						return;
					}
					const raw = Buffer.concat(parts).toString("utf8").trim();
					if (!raw) { response.writeHead(400).end(); return; }
					requests.push(JSON.parse(raw));
					const n = requests.length;
					const chunk = (delta: object, finish_reason: string | null = null) =>
						`data: ${JSON.stringify({ id: `resume-${n}`, object: "chat.completion.chunk", created: 1, model: "fixture-resume", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.write(chunk({ role: "assistant", content: `Collab resume reply ${n}.` }));
					if (n >= 3) response.end(chunk({}, "stop") + "data: [DONE]\n\n");
				} catch {
					if (!response.headersSent) response.writeHead(500).end();
				}
			});
			const listening = Promise.withResolvers<void>();
			provider.once("error", listening.reject);
			provider.listen(0, "127.0.0.1", listening.resolve);
			await listening.promise;
			const address = provider.address();
			if (!address || typeof address === "string") throw new Error("Missing loopback provider port");
			await writeFile(join(agent, "models.yml"), JSON.stringify({
				providers: {
					fixture: {
						baseUrl: `http://127.0.0.1:${address.port}/v1`,
						apiKey: "local-fixture-only",
						api: "openai-completions",
						models: [{
							id: "fixture-resume",
							name: "Fixture resume",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128000,
							maxTokens: 4096,
						}],
					},
				},
			}));
			await writeFile(join(agent, "config.yml"), JSON.stringify({
				setupVersion: 999,
				startup: { setupWizard: false, checkUpdate: false, changelogMode: "hidden", quiet: true },
				marketplace: { autoUpdate: "off" },
				worktree: { onStart: "off", onExit: "keep" },
				autocomplete: { enabled: false },
				composer: { predictions: false },
				recap: { enabled: false },
				memory: { enabled: false },
				idle: { enabled: false },
				input: { continueShortcuts: [] },
				modelRoles: { default: "fixture/fixture-resume", smol: "fixture/fixture-resume" },
			}));
			vi.stubEnv("VOMP_TSP", undefined);
			const current = host = new SessionHost({ cwd: root, extraArgs: ["--no-extensions", "--no-skills", "--no-rules", "--no-context-files", "--no-lsp", "--no-title", "--model", "fixture/fixture-resume", "--thinking", "off"] });
			const waitFor = async (label: string, predicate: () => boolean) => {
				await vi.waitFor(() => {
					expect(current.state.phase, `${label}: ${current.state.error ?? current.state.exitReason ?? "unexpected exit"}`).not.toBe("exited");
					expect(current.tspSnapshot()?.failure, label).toBeNull();
					expect(predicate(), label).toBe(true);
				}, { timeout: 20_000, interval: 30 });
			};
			await current.start();
			await waitFor("startup composer", () => current.tspSnapshot()?.availability.available === true && current.state.phase === "live" && !!current.state.link);
			guest = new GuestClient(current.state.link!, "Collab resume gate");
			guest.connect();
			await waitFor("collab live", () => guest!.getSnapshot().phase === "live" && !!guest!.getSnapshot().state);
			if (compareSemver(version!, "19.4.8") < 0) {
				expect(guest.getSnapshot().state?.continueShortcuts).toBeUndefined();
				const legacyDotWatch = await nativeBridge(current.id).watchPrompt({ id: "legacy-dot", sessionId: current.state.sessionId!, text: "." });
				nativeBridge(current.id).forgetPrompt("legacy-dot");
				expect(legacyDotWatch).toEqual({ emptyResume: true });
				await current.stop();
				return;
			}
			expect(guest.getSnapshot().state?.continueShortcuts).toEqual([]);
			const dotWatch = await nativeBridge(current.id).watchPrompt({ id: "dot-check", sessionId: current.state.sessionId!, text: "." });
			nativeBridge(current.id).forgetPrompt("dot-check");
			expect(dotWatch).toEqual({ emptyResume: false });
			const cWatch = await nativeBridge(current.id).watchPrompt({ id: "c-check", sessionId: current.state.sessionId!, text: "c" });
			nativeBridge(current.id).forgetPrompt("c-check");
			expect(cWatch).toEqual({ emptyResume: false });
			await guest.sendResume();
			await waitFor("refused empty-session collab resume", () =>
				guest!.getSnapshot().notices.some(notice => notice.fromErrorFrame === true && notice.level === "error" && /nothing to resume/i.test(notice.message)));
			expect(guest.getSnapshot().working).toBe(false);
			await current.submit("Continue this isolated collab resume probe.");
			await waitFor("first streaming reply", () => requests.length === 1 && guest!.getSnapshot().working && !!guest!.getSnapshot().stream);
			const originalTimestamp = guest.getSnapshot().stream!.timestamp;
			await guest.sendResume();
			await waitFor("working collab resume", () => requests.length === 2 && (guest!.getSnapshot().stream?.timestamp ?? 0) > originalTimestamp);
			guest.sendAbort();
			await waitFor("aborted before idle resume", () =>
				!guest!.getSnapshot().working
				&& guest!.getSnapshot().entries.filter(entry => entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "aborted").length >= 2);
			await guest.sendResume();
			await waitFor("idle collab resume finished", () =>
				requests.length === 3
				&& !guest!.getSnapshot().working
				&& guest!.getSnapshot().entries.some(entry => entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "stop" && entry.message.content.some(part => part.type === "text" && part.text.includes("Collab resume reply 3."))));
			const userEntries = guest.getSnapshot().entries.filter(entry => entry.type === "message" && entry.message.role === "user");
			expect(userEntries).toHaveLength(1);
			for (const req of requests) {
				const providerUsers = req.messages.filter(message => message.role === "user");
				expect(providerUsers.some(message => message.content === "." || message.content === "c")).toBe(false);
			}
			await current.stop();
			expect(current.state).toMatchObject({ phase: "exited", exitCode: 0, error: null });
		} finally {
			guest?.close();
			try { if (host && host.state.phase !== "exited") await host.stop(); }
			finally {
				if (provider) {
					provider.closeAllConnections();
					if (provider.listening) {
						const closed = Promise.withResolvers<void>();
						provider.close(() => closed.resolve());
						await closed.promise;
					}
				}
				try { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
				finally { vi.unstubAllEnvs(); isolated.env = {}; isolated.bin = ""; isolated.agent = ""; }
			}
		}
	}, 90_000);
});
