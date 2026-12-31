import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat, symlink, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { defaultRelease, generateChat, parseArguments, readTourSession, tourEnvironment, tourLayout } from "./release-tour.mjs";
import manifest from "./tours/0.7.9.mjs";
import patch from "./tours/0.7.10.mjs";
import current from "./tours/0.7.11.mjs";
import next from "./tours/0.7.12.mjs";
import latest from "./tours/0.7.13.mjs";
import release0714 from "./tours/0.7.14.mjs";
import release0716 from "./tours/0.7.16.mjs";
import release0717 from "./tours/0.7.17.mjs";
import release0718 from "./tours/0.7.18.mjs";
import release080 from "./tours/0.8.0.mjs";
import release081 from "./tours/0.8.1.mjs";
import release082 from "./tours/0.8.2.mjs";
import release083 from "./tours/0.8.3.mjs";
import release084 from "./tours/0.8.4.mjs";
import release085 from "./tours/0.8.5.mjs";
import release0810 from "./tours/0.8.10.mjs";
import release0812 from "./tours/0.8.12.mjs";
import release0813 from "./tours/0.8.13.mjs";
import release0814 from "./tours/0.8.14.mjs";
import release0815 from "./tours/0.8.15.mjs";
import release090 from "./tours/0.9.0.mjs";
import release100 from "./tours/1.0.0.mjs";
import release101 from "./tours/1.0.1.mjs";
import release102 from "./tours/1.0.2.mjs";
import release103 from "./tours/1.0.3.mjs";
import release104 from "./tours/1.0.4.mjs";
import release105 from "./tours/1.0.5.mjs";
import release106 from "./tours/1.0.6.mjs";
import release107 from "./tours/1.0.7.mjs";
import release110 from "./tours/1.1.0.mjs";
import previous from "./tours/0.7.8.mjs";
import { configureTour, padSession, prepareUpdateFixture, seedPendingUpdate, appendRecordedPrompts, validateRecordedPrompts, appendRecordedTools, resolveRecordedTools, validateRecordedTools, seedExpiredSignIn } from "./tour-fixtures.mjs";
import { fixtureEnvironment, initializeFixture } from "../live-preview-fixture/environment.mjs";
import { startFixture } from "../live-preview-fixture/server.mjs";

test("tour flags reject unknown options and traversal releases", () => {
  assert.equal(parseArguments([]).release, "1.1.0");
  assert.equal(parseArguments(["--release", "0.7.9", "--omp", "/bin/omp"]).binary, "/bin/omp");
  assert.throws(() => parseArguments(["--release", "../server"]));
  assert.throws(() => parseArguments(["--release"]));
  assert.throws(() => parseArguments(["--unknown"]));
  assert.throws(() => parseArguments(["--prepare-only", "--resume", "/tmp/example"]));
});

test("an absolute omp selection precedes inherited PATH without changing fixture isolation", () => {
  const root = join(tmpdir(), "tour-environment");
  const binary = join(tmpdir(), "omp-18.18.7-bin", process.platform === "win32" ? "omp.exe" : "omp");
  const base = fixtureEnvironment(root);
  assert.deepEqual(tourEnvironment(root, "omp"), base);
  assert.deepEqual(tourEnvironment(root), base);
  assert.deepEqual(tourEnvironment(root, binary), { ...base, PATH: [dirname(binary), base.PATH].filter(Boolean).join(delimiter) });
});

test("expired sign-in seeding rejects an auth database outside the tour root", { skip: process.platform === "win32" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "vomp-tour-auth-root-"));
  const outside = await mkdtemp(join(tmpdir(), "vomp-tour-auth-outside-"));
  t.after(() => Promise.all([rm(root, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]));
  await mkdir(join(root, "data"), { recursive: true });
  await writeFile(join(outside, "agent.db"), "fixture");
  await symlink(outside, join(root, "data", "omp"), "dir");
  await assert.rejects(seedExpiredSignIn(root, { VOMP_DEV_PROFILE: join(root, "app-profile") }, "omp-that-must-not-run"), /outside the tour root/);
});

test("0.7.14 prepares both patch checks and states the backlog resync evidence limit", () => {
  assert.equal(release0714.version, "0.7.14");
  assert.deepEqual(release0714.chats.map(chat => chat.id), ["model-switching", "busy-helpers"]);
  assert.deepEqual(release0714.models, latest.models);
  const [models, helpers] = release0714.chats;
  assert.equal(models.title, "01 Switching models reports success");
  assert.equal(helpers.title, "02 Busy helpers stay connected on omp 18.18.7");
  for (const chat of release0714.chats) {
    assert.match(chat.prompts[0], /^fixture notes\nUse omp 18\.18\.7/);
    assert.match(chat.prompts[0], /\n1\. .*\n2\. /s);
    assert.ok(!/[\u2013\u2014]/.test(chat.prompts.join("")));
  }
  assert.match(models.prompts[0], /Second fixture, then Live preview fixture, then Thinking fixture.*selected model should change.*no error toast.*model menu should close.*omp screen should stay closed.*Restart omp from the chat menu.*Immediately.*Second fixture.*Switch to Live preview fixture, then Thinking fixture again/s);
  assert.match(helpers.prompts[0], /Preparation cannot keep helpers running.*Send fixture helpers.*transcript and Tasks stay current.*stay live throughout.*After the helpers finish, send fixture notes.*retains its earlier transcript/s);
  assert.match(helpers.prompts[0], /only when the app falls behind.*slow machine.*nothing extra to trigger by hand.*automated live test.*paused receiver and a request flood.*~\/vomp-checks\/collab-backlog\/live-18\.18\.7-count\.json.*does not establish that a resync occurred/s);
  const layout = tourLayout(release0714.chats.map(chat => ({ ...chat, projectPath: `/scratch/${chat.id}`, sessionFile: `/scratch/${chat.id}.jsonl` })));
  assert.equal(layout.tabs.length, 2);
  assert.equal(layout.docks["tour-busy-helpers"].pane, "tasks");
});

test("0.7.16 prepares five UI checks without enabling bash visualization", () => {
  assert.equal(release0716.version, "0.7.16");
  assert.deepEqual(release0716.chats.map(chat => chat.id), ["grep-patterns", "undo-rewind", "continue", "narrow-helper-cards", "shortcut-glyphs"]);
  assert.deepEqual(release0716.models, [{ id: "second", name: "Second fixture", reasoning: false }]);
  assert.equal(release0716.config, undefined);
  for (const [index, chat] of release0716.chats.entries()) {
    assert.ok(chat.title.startsWith(`${String(index + 1).padStart(2, "0")} `));
    assert.match(chat.prompts[0], /^fixture (grep-patterns|notes)\n/);
    assert.match(chat.prompts[0], /\n1\. .*\n2\. /s);
    assert.ok(!/[\u2013\u2014]/.test(chat.prompts.join("")));
    assert.ok(!/bash-visualization|VM gate/.test(chat.prompts.join("")));
  }
  const [grep, undo, resume, helpers, glyphs] = release0716.chats;
  assert.deepEqual(grep.files, ["Search samples/alpha.txt", "Search samples/beta.txt"]);
  assert.match(grep.prompts[0], /omp 18\.18\.7.*three grep tool calls.*character classes, groups, quantifiers and alternation.*highlighted.*single-file search.*does not repeat 1 file.*one 0 matches line/s);
  assert.match(undo.prompts[0], /restorable prior tree leaf.*First rewind check.*Second rewind check.*Rewind to here on the first.*Undo in the toast.*second marked message returns.*omp screen stays closed.*Rewind.*Undo disappears when the input or chat state changes.*New branch check.*Undo stays gone/s);
  assert.match(resume.prompts[0], /main chat's header menu.*omp 18\.18\.2 or later.*fixture timestamps.*three separate 45-second waits.*choose Stop.*header menu and choose Continue.*without adding a new user message.*Preparation does not keep a turn running/s);
  assert.match(helpers.prompts[0], /side panel open, narrow the window.*fixture helpers.*cards keep their width.*overflow control.*opens Tasks with all six helpers/s);
  assert.match(glyphs.prompts[0], /Second fixture for this session only.*shortcut.*readable key glyphs and no empty boxes.*Live preview fixture for this session only/s);
  assert.match(glyphs.prompts[0], /omp error, task list, leftover picker or other output.*never open automatically.*rate-limit errors.*classic chats.*does not produce rate-limit errors.*Cmd\+J.*deliberately.*Type \/extensions and press Enter.*requested screen should open.*View question in omp screen/s);
  assert.equal(tourLayout(release0716.chats.map(chat => ({ ...chat, projectPath: `/scratch/${chat.id}`, sessionFile: `/scratch/${chat.id}.jsonl` }))).tabs.length, 5);
});
test("0.7.17 remains available after the default tour advances", () => {
  assert.equal(release0717.version, "0.7.17");
  assert.notEqual(defaultRelease, "0.7.17");
  assert.equal(release0717.expiredSignIn, true);
  assert.deepEqual(release0717.chats.map(chat => chat.id), ["expired-sign-in", "cfg-save-question", "question-form"]);
  assert.ok(release0717.chats.every(chat => chat.prompts[0].startsWith("fixture notes\n")));
  assert.ok(release0717.chats.every(chat => !/[\u2013\u2014]/.test(chat.prompts.join(""))));
  assert.equal(tourLayout(release0717.chats.map(chat => ({ ...chat, projectPath: `/scratch/${chat.id}`, sessionFile: `/scratch/${chat.id}.jsonl` }))).tabs.length, 3);
});

test("0.7.18 remains available and declares the many-files output structure", () => {
  assert.notEqual(defaultRelease, "0.7.18");
  assert.equal(release0718.version, "0.7.18");
  assert.deepEqual(release0718.chats.map(chat => chat.id), ["many-files"]);
  const [chat] = release0718.chats;
  assert.equal(chat.pane, "outputs");
  assert.equal(chat.files.length, 2201);
  assert.equal(chat.files[0], "Many small files/file-0001.txt");
  assert.equal(chat.files[2199], "Many small files/file-2200.txt");
  assert.equal(chat.files[2200], "Many small files/preview.svg");
  assert.equal(chat.prompts.length, 1);
  assert.equal(chat.prompts[0].split("\n")[0], "fixture many-files");
});


test("0.8.0 remains available and checks bash visualizations, helper steps and omp 18.19.0 tool cards", () => {
  assert.notEqual(defaultRelease, "0.8.0");
  assert.equal(release080.version, "0.8.0");
  assert.deepEqual(release080.config, { display: { shellVisualization: true }, task: { steps: true } });
  assert.deepEqual(release080.chats.map(chat => chat.id), ["bash-visualization", "steps", "tool-cards"]);
  const [bash, steps, cards] = release080.chats;
  assert.equal(bash.prompts[0].split("\n")[0], "fixture bash-visualization");
  assert.equal(steps.prompts[0].split("\n")[0], "fixture steps");
  assert.equal(steps.helper, true);
  assert.deepEqual(cards.recordedTools.map(tool => tool.name), ["github", "browser", "browser", "task"]);
  assert.ok(release080.chats.every(chat => !/[\u2013\u2014]/.test(chat.prompts.join(""))));
  assert.equal(tourLayout(release080.chats.map(chat => ({ ...chat, projectPath: `/scratch/${chat.id}`, sessionFile: `/scratch/${chat.id}.jsonl` }))).tabs.length, 3);
});

test("0.8.1 remains available and checks a form question's footer and closing idle or selected chats", () => {
  assert.notEqual(defaultRelease, "0.8.1");
  assert.equal(release081.version, "0.8.1");
  assert.deepEqual(release081.chats.map(chat => chat.id), ["question-form", "close-chats", "spare-chat", "slow-window"]);
  const [form, close] = release081.chats;
  assert.ok(release081.chats.every(chat => chat.prompts[0].split("\n")[0] === "fixture notes"));
  assert.match(form.prompts[0], /fixture form/);
  // The close check needs a chat that keeps working while the owner opens the dialogs.
  assert.match(close.prompts[0], /fixture helper-work/);
  assert.match(close.prompts[0], /03 Spare chat/);
  // The slow-window check uses the development-only test command, not a fixture.
  assert.match(release081.chats[3].prompts[0], /Test slow-window warning/);
  assert.ok(release081.chats.every(chat => !/[\u2013\u2014]/.test(chat.prompts.join(""))));
  assert.equal(tourLayout(release081.chats.map(chat => ({ ...chat, projectPath: `/scratch/${chat.id}`, sessionFile: `/scratch/${chat.id}.jsonl` }))).tabs.length, 4);
});

test("0.8.2 remains available and checks compaction points and omp 18.22.0's model switcher, side questions, plan review, commands and tool cards", () => {
  assert.notEqual(defaultRelease, "0.8.2");
  assert.equal(release082.version, "0.8.2");
  assert.deepEqual(release082.chats.map(chat => chat.id), ["model-switch", "side-questions", "plan-review", "commands-and-cards", "summarize-at"]);
  assert.ok(release082.chats.every(chat => chat.prompts[0].split("\n")[0] === "fixture notes"));
  // The model check needs a second model to switch to.
  assert.deepEqual(release082.models.map(model => model.name), ["Second fixture"]);
  const [, side, plan, cards, summarize] = release082.chats;
  assert.match(side.prompts[0], /\/btw fixture notes/);
  // The owner starts the review: preparation runs without a terminal UI, so it cannot answer plan mode.
  assert.match(plan.prompts[0], /\/plan fixture plan-review/);
  assert.match(cards.prompts[0], /\/commit/);
  assert.deepEqual(cards.recordedTools.map(tool => tool.name), ["grep", "grep", "todo", "todo"]);
  assert.deepEqual(cards.recordedTools[0].result.details.binaryMatches, ["samples/archive.bin", "samples/icon.png"]);
  assert.ok(Array.isArray(cards.recordedTools[2].args.task));
  // The point is set in the chat's context ring and in Settings, General, and must survive reopening the chat.
  assert.match(summarize.prompts[0], /Summarize this chat at/);
  assert.match(summarize.prompts[0], /reopen it/);
  assert.ok(release082.chats.every(chat => !/[\u2013\u2014]/.test(chat.prompts.join(""))));
  assert.equal(tourLayout(release082.chats.map(chat => ({ ...chat, projectPath: `/scratch/${chat.id}`, sessionFile: `/scratch/${chat.id}.jsonl` }))).tabs.length, 5);
});

test("0.8.3 remains available and checks the helpers mark, sidebar order, the project page, color themes, question height, the new-chat folder and diff wrapping", () => {
  assert.notEqual(defaultRelease, "0.8.3");
  assert.equal(release083.version, "0.8.3");
  assert.deepEqual(release083.chats.map(chat => chat.id), ["robot-mark", "busy-a", "busy-b", "project-page", "color-themes", "question-form", "new-chat-folder", "diff-wrap"]);
  assert.ok(release083.chats.every(chat => chat.prompts[0].split("\n")[0] === "fixture notes"));
  const byId = Object.fromEntries(release083.chats.map(chat => [chat.id, chat]));
  // The robot appears once omp's turn ends while its helpers still run.
  assert.match(byId["robot-mark"].prompts[0], /fixture helpers/);
  // Two chats in their own folders, so two projects work at once.
  assert.match(byId["busy-a"].prompts[0], /fixture helper-work/);
  assert.notEqual(byId["busy-a"].folder ?? "busy-a", byId["busy-b"].folder ?? "busy-b");
  // The Git card and omp's git app need a repository with a change.
  assert.match(byId["project-page"].setup, /git init/);
  assert.match(byId["diff-wrap"].setup, /git init/);
  assert.match(byId["question-form"].prompts[0], /fixture form/);
  assert.ok(release083.chats.every(chat => !/[\u2013\u2014]/.test(chat.prompts.join(""))));
  assert.equal(tourLayout(release083.chats.map(chat => ({ ...chat, projectPath: `/scratch/${chat.id}`, sessionFile: `/scratch/${chat.id}.jsonl` }))).tabs.length, 8);
});

test("0.8.4 remains available and checks the form series, pictures in replies, file links from an earlier folder and side questions with ?", () => {
  assert.equal(release084.version, "0.8.4");
  assert.deepEqual(release084.chats.map(chat => chat.id), ["question-form", "reply-pictures", "earlier-folder", "side-question"]);
  const byId = Object.fromEntries(release084.chats.map(chat => [chat.id, chat]));
  assert.match(byId["question-form"].prompts[0], /fixture form/);
  // These two chats are prepared by their fixtures, so the saved reply already shows what to check.
  assert.equal(byId["reply-pictures"].prompts[0].split("\n")[0], "fixture embeds");
  assert.equal(byId["earlier-folder"].prompts[0].split("\n")[0], "fixture earlier-folder");
  assert.match(byId["side-question"].prompts[0], /\? fixture notes/);
  assert.ok(release084.chats.every(chat => !/[\u2013\u2014]/.test(chat.prompts.join(""))));
  assert.equal(tourLayout(release084.chats.map(chat => ({ ...chat, projectPath: `/scratch/${chat.id}`, sessionFile: `/scratch/${chat.id}.jsonl` }))).tabs.length, 4);
});

test("0.8.5 remains available and checks Send now, omp 19.1 plan review and bash steps, recorded tool cards and the omp screen question card", () => {
  assert.notEqual(defaultRelease, "0.8.5");
  assert.equal(release085.version, "0.8.5");
  assert.deepEqual(release085.chats.map(chat => chat.id), ["send-now-tray", "plan-review-191", "bash-step-mode", "nested-tools", "question-card-screen"]);
  const byId = Object.fromEntries(release085.chats.map(chat => [chat.id, chat]));
  assert.match(byId["send-now-tray"].prompts[0], /fixture helper-work/);
  assert.match(byId["send-now-tray"].prompts[0], /Check the running step\.\nRestore both lines after Escape\./);
  assert.match(byId["send-now-tray"].prompts[0], /Sending at omp's next step/);
  assert.match(byId["send-now-tray"].prompts[0], /Sending next/);
  assert.equal((byId["send-now-tray"].prompts[0].match(/fixture helper-work/g) ?? []).length, 2);
  assert.match(byId["send-now-tray"].prompts[0], /Sending 4 messages at omp's next step\./);
  assert.match(byId["send-now-tray"].prompts[0], /Show 1 more/);
  assert.match(byId["send-now-tray"].prompts[0], /Show fewer messages/);
  assert.match(byId["plan-review-191"].prompts[0], /\/plan fixture plan-review/);
  assert.match(byId["plan-review-191"].prompts[0], /propose/);
  assert.equal(byId["bash-step-mode"].prompts[0].split("\n")[0], "fixture bash-visualization");
  assert.match(byId["bash-step-mode"].prompts[0], /Show all output/);
  // Saved calls open as history, so the live step output needs a new run of the fixture.
  assert.match(byId["bash-step-mode"].prompts[0], /Send `fixture bash-visualization` again/);
  assert.match(byId["bash-step-mode"].prompts[0], /replaces the bash run output under the command view/);
  assert.deepEqual(release085.config.bash, { autoBackground: { enabled: false } });
  assert.match(byId["bash-step-mode"].prompts[0], /Left and Right arrow keys/);
  assert.match(byId["bash-step-mode"].prompts[0], /Enter or Space/);
  assert.equal(byId["nested-tools"].prompts[0].split("\n")[0], "fixture notes");
  assert.equal(byId["nested-tools"].recordedTools.length, 4);
  assert.match(byId["nested-tools"].prompts[0], /read --help/);
  assert.match(byId["nested-tools"].prompts[0], /# <path>/);
  assert.match(byId["nested-tools"].prompts[0], /Preparing the release/);
  assert.match(byId["question-card-screen"].prompts[0], /fixture form/);
  assert.match(byId["question-card-screen"].prompts[0], /omp 19's question card/);
  assert.match(byId["question-card-screen"].prompts[0], /Answer this question/);
  assert.match(byId["question-card-screen"].prompts[0], /keeps its own selection.*does not show in the app's question card.*Beta.*Submit.*question card closes/s);
  assert.ok(release085.chats.every(chat => !/[\u2013\u2014]/.test(chat.prompts.join(""))));
  assert.equal(tourLayout(release085.chats.map(chat => ({ ...chat, projectPath: `/scratch/${chat.id}`, sessionFile: `/scratch/${chat.id}.jsonl` }))).tabs.length, 5);
});

test("0.8.10 remains available and checks omp 19.3 and 19.4 features plus core regressions", async () => {
  assert.notEqual(defaultRelease, "0.8.10");
  assert.equal(release0810.version, "0.8.10");
  assert.deepEqual(release0810.config, { display: { shellVisualization: true } });
  assert.deepEqual(release0810.updateFixture, { ompUpdate: false });
  assert.deepEqual(release0810.models.map(model => [model.id, model.contextWindow]), [["wide-1m", 1_000_000], ["second", undefined]]);
  assert.deepEqual(release0810.chats.map(chat => chat.id), [
    "send-mentions-commands",
    "booldeck-form",
    "gitlab-and-tools",
    "compaction-and-models",
    "regressions-plan-bash",
  ]);
  const byId = Object.fromEntries(release0810.chats.map(chat => [chat.id, chat]));
  assert.deepEqual(byId["send-mentions-commands"].files, ["notes.md", "release-checklist.md"]);
  assert.match(byId["send-mentions-commands"].prompts[0], /@notes\.md.*\/ultrafast.*\/schedule.*\? fixture notes/s);
  assert.match(byId["booldeck-form"].prompts[0], /fixture booldeck.*<mark>Cold starts<\/mark>.*<kbd>500ms<\/kbd>.*Skip \(2\).*fixture form/s);
  assert.deepEqual(byId["gitlab-and-tools"].recordedTools.map(tool => tool.name), ["gitlab", "gitlab", "gitlab", "ask", "github", "bash"]);
  assert.equal(byId["gitlab-and-tools"].recordedTools[0].result.details.watch.pipelineId, 904);
  assert.equal(byId["compaction-and-models"].model, "fixture/wide-1m");
  assert.match(byId["compaction-and-models"].prompts[0], /Default: 690K.*1m.*850K.*Second fixture/s);
  assert.equal(byId["regressions-plan-bash"].prompts[0].split("\n")[0], "fixture bash-visualization");
  assert.match(byId["regressions-plan-bash"].prompts[0], /\/plan fixture plan-review.*19\.4\.0/s);
  assert.ok(release0810.chats.every(chat => !/[\u2013\u2014]/.test(chat.prompts.join(""))));
  assert.ok(!/[\u2013\u2014]/.test(JSON.stringify(byId["gitlab-and-tools"].recordedTools)));
  assert.equal(tourLayout(release0810.chats.map(chat => ({ ...chat, projectPath: `/scratch/${chat.id}`, sessionFile: `/scratch/${chat.id}.jsonl` }))).tabs.length, 5);
});

test("0.8.12 remains available and covers handoffs, find in chat, scheduled prompts, diff filter, separate copies and omp 19.4.1", async () => {
  assert.notEqual(defaultRelease, "0.8.12");
  assert.equal(release0812.version, "0.8.12");
  assert.deepEqual(release0812.config, { compaction: { keepRecentTokens: 1 }, display: { shellVisualization: true } });
  assert.deepEqual(release0812.updateFixture, { ompUpdate: false });
  assert.deepEqual(release0812.chats.map(chat => chat.id), [
    "handoff-new-chat",
    "find-in-chat",
    "scheduled-prompts",
    "chat-diff-editor",
    "separate-copies",
    "omp-19-4-1",
  ]);
  const byId = Object.fromEntries(release0812.chats.map(chat => [chat.id, chat]));
  assert.equal(byId["handoff-new-chat"].prompts.length, 2);
  assert.match(byId["handoff-new-chat"].prompts[0], /Continue in new chat with handoff.*Start handoff.*context ring/s);
  assert.deepEqual(byId["find-in-chat"].recordedTools.map(tool => tool.name), ["grep", "bash"]);
  assert.match(byId["find-in-chat"].prompts[0], /zebra-token.*canary-prompt.*Prompts.*Tools/s);
  assert.match(byId["scheduled-prompts"].prompts[0], /\/schedule 10m.*hover preview.*Always stop working chats when quitting/s);
  assert.equal(byId["chat-diff-editor"].pane, "diff");
  assert.deepEqual(byId["chat-diff-editor"].files, ["chat-edited.ts", "peer-edited.ts", "notes.md"]);
  assert.deepEqual(byId["chat-diff-editor"].recordedTools.map(tool => tool.name), ["edit"]);
  assert.equal(byId["separate-copies"].pane, "diff");
  assert.match(byId["separate-copies"].setup, /git worktree add.*separate-copies-clean.*separate-copies-dirty.*separate-copies-locked.*git worktree lock/s);
  assert.doesNotMatch(byId["separate-copies"].setup, /\.\.\/\.\./);
  assert.match(byId["omp-19-4-1"].prompts[0], /19\.4\.1.*attachment nodes.*form dismiss actions.*thinking blocks.*NodeView\.test\.ts.*ask-form\.test\.ts.*Transcript\.test\.ts.*ompUpdates\.test\.ts.*hover preview/s);
  assert.ok(release0812.chats.every(chat => !/[\u2013\u2014]/.test(chat.prompts.join(""))));
  assert.ok(!/[\u2013\u2014]/.test(JSON.stringify(release0812.chats.flatMap(chat => chat.recordedTools ?? []))));
  assert.equal(tourLayout(release0812.chats.map(chat => ({ ...chat, projectPath: `/scratch/${chat.id}`, sessionFile: `/scratch/${chat.id}.jsonl` }))).tabs.length, 6);
});

test("0.8.13 covers omp 19.4.2-19.4.4 structured prompts, incomplete bash warnings and slash commands", async t => {
  assert.equal(release0813.version, "0.8.13");
  assert.deepEqual(release0813.config, { display: { shellVisualization: true } });
  assert.deepEqual(release0813.updateFixture, { ompUpdate: false });
  assert.deepEqual(release0813.chats.map(chat => chat.id), [
    "structured-rich-text",
    "incomplete-bash-output",
    "commands-and-omp-19-4-4",
  ]);
  const byId = Object.fromEntries(release0813.chats.map(chat => [chat.id, chat]));
  assert.equal(byId["structured-rich-text"].recordedPrompts.length, 1);
  assert.deepEqual(byId["structured-rich-text"].files, ["rich-text-checks.md"]);
  assert.match(byId["structured-rich-text"].setup, /@s:stripe_key.*Secret #2.*Fallback Docs.*raw_masked_sentinel_999.*sk_live_hidden_tour/s);
  assert.match(byId["structured-rich-text"].prompts[0], /rich-text-checks\.md.*Copy message/s);
  // Keep literal Find search tokens out of prompts[0] so Find in chat only tests the recorded richText bubble.
  for (const token of ["@s:stripe_key", "Secret #2", "Image #4", "Video #1", "Claude Opus", "/skill:deploy", "Fallback Docs", "nested pasted note", "raw_masked_sentinel_999", "$$IMG4$$", "ephemeral_internal_id", "sk_live_hidden_tour"]) {
    assert.ok(!byId["structured-rich-text"].prompts[0].includes(token), `prompts[0] should not contain Find token ${token}`);
  }
  assert.deepEqual(byId["incomplete-bash-output"].recordedTools.map(tool => [tool.name, tool.result.details.exitCode, tool.result.details.outputIncomplete]), [
    ["bash", 0, true],
    ["bash", 1, true],
    ["bash", 0, true],
  ]);
  assert.match(byId["commands-and-omp-19-4-4"].prompts[0], /\/sampling.*\/secrets.*\/model \[model\].*\/switch.*\/slow \[on\|off\].*\/session unpin.*19\.4\.4/s);
  assert.doesNotMatch(byId["commands-and-omp-19-4-4"].prompts[0], /\bsurface\b/i);
  assert.ok(release0813.chats.every(chat => !/[\u2013\u2014]/.test(chat.prompts.join(""))));
  assert.ok(!/[\u2013\u2014]/.test(JSON.stringify(release0813.chats.flatMap(chat => [...(chat.recordedPrompts ?? []), ...(chat.recordedTools ?? [])]))));
  assert.equal(tourLayout(release0813.chats.map(chat => ({ ...chat, projectPath: `/scratch/${chat.id}`, sessionFile: `/scratch/${chat.id}.jsonl` }))).tabs.length, 3);

  const root = await mkdtemp(join(tmpdir(), "vomp-tour-prompts-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionFile = join(root, "session.jsonl");
  const baseEntries = [
    { type: "session", id: "s1", timestamp: "2026-12-04T00:00:00Z", cwd: root },
    { type: "message", id: "u0", parentId: null, timestamp: "2026-12-04T00:00:01Z", message: { role: "user", content: "fixture notes", timestamp: 1 } },
    { type: "message", id: "a0", parentId: "u0", timestamp: "2026-12-04T00:00:02Z", message: { role: "assistant", content: [{ type: "text", text: "ok" }], api: "fixture", provider: "fixture", model: "preview", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } }, stopReason: "stop", timestamp: 2 } },
  ];
  await writeFile(sessionFile, baseEntries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
  await appendRecordedPrompts(sessionFile, baseEntries, byId["structured-rich-text"].recordedPrompts);
  const updated = await readTourSession(sessionFile);
  validateRecordedPrompts(updated, byId["structured-rich-text"].recordedPrompts);
  assert.throws(() => validateRecordedPrompts(baseEntries, byId["structured-rich-text"].recordedPrompts), /Incomplete recorded tour prompt/);
});

test("0.8.14 remains available and covers omp 19.4.5-19.4.8 retry lines, collab Continue resume and slash commands", () => {
  assert.notEqual(defaultRelease, "0.8.14");
  assert.equal(release0814.version, "0.8.14");
  assert.deepEqual(release0814.config, { input: { continueShortcuts: [] } });
  assert.deepEqual(release0814.updateFixture, { ompUpdate: false });
  assert.deepEqual(release0814.chats.map(chat => chat.id), [
    "wait-job-retries",
    "continue-resume",
    "commands-and-omp-19-4-8",
  ]);
  const byId = Object.fromEntries(release0814.chats.map(chat => [chat.id, chat]));
  assert.equal(byId["wait-job-retries"].recordedTools.length, 1);
  assert.equal(byId["wait-job-retries"].recordedTools[0].name, "wait");
  assert.deepEqual(
    byId["wait-job-retries"].recordedTools[0].result.details.jobs.map(job => [
      job.id,
      job.status,
      job.retry?.attempt,
      job.retry?.maxAttempts,
      job.retry?.remainingMs,
      job.retry?.errorMessage,
    ]),
    [
      ["task_retry_backoff", "running", 2, 5, 4200, "rate limit 429"],
      ["task_retry_now", "running", 1, 3, 0, ""],
      ["task_done_ignored", "completed", 1, 3, 1000, "ignored when completed"],
    ],
  );
  assert.match(byId["continue-resume"].prompts[0], /fixture helper-work.*Stop.*chat header menu.*Continue.*resume.*continueShortcuts.*navigate-tsp\.test\.ts.*retire\.live\.test\.ts/s);
  assert.match(byId["commands-and-omp-19-4-8"].prompts[0], /\/cd.*\/move.*\/loop.*steer.*\/loop <prompt>.*bare `\/loop`.*ompUpdates\.test\.ts.*NodeView\.test\.ts.*OmpScreen\.test\.ts.*helperJobs\.test\.ts/s);
  assert.doesNotMatch(byId["commands-and-omp-19-4-8"].prompts[0], /Send `\/resume`|Send `\/changelog`|\bsurface\b/i);
  assert.ok(release0814.chats.every(chat => !/[\u2013\u2014]/.test(chat.prompts.join(""))));
  assert.ok(!/[\u2013\u2014]/.test(JSON.stringify(release0814.chats.flatMap(chat => chat.recordedTools ?? []))));
  assert.equal(tourLayout(release0814.chats.map(chat => ({ ...chat, projectPath: `/scratch/${chat.id}`, sessionFile: `/scratch/${chat.id}.jsonl` }))).tabs.length, 3);
});

test("0.8.15 remains available and covers omp 19.4.9-19.4.11 ask result images, published background bash jobs and slash commands", () => {
  assert.notEqual(defaultRelease, "0.8.15");
  assert.equal(release0815.version, "0.8.15");
  assert.deepEqual(release0815.updateFixture, { ompUpdate: false });
  assert.deepEqual(release0815.chats.map(chat => chat.id), [
    "ask-result-images",
    "published-background-jobs",
    "commands-and-omp-19-4-11",
  ]);
  const byId = Object.fromEntries(release0815.chats.map(chat => [chat.id, chat]));
  assert.deepEqual(byId["ask-result-images"].recordedTools.map(tool => tool.name), ["ask", "ask"]);
  assert.ok(byId["ask-result-images"].recordedTools.every(tool => tool.result.content.some(block => block.type === "image" && block.mimeType === "image/png")));
  assert.equal(byId["published-background-jobs"].pane, "tasks");
  assert.deepEqual(byId["published-background-jobs"].recordedTools.map(tool => tool.name), ["bash", "wait"]);
  assert.deepEqual(
    byId["published-background-jobs"].recordedTools[0].result.details.backgroundJobs.map(job => [job.id, job.label]),
    [["bg_1", "npm run dev"], ["bg_2", "tail -f app.log"]],
  );
  assert.match(byId["commands-and-omp-19-4-11"].prompts[0], /\/perf.*\/branch.*\/perf `.*\[days\].*\/resume `.*@agy.*\/debug `.*\/secrets rm.*\/compact `.*spotlight.*ComposerCompact\.test\.tsx.*19\.4\.11.*ompUpdates\.test\.ts.*OmpScreen\.test\.ts.*OMP_WIRE_SOURCE/s);
  assert.doesNotMatch(byId["commands-and-omp-19-4-11"].prompts[0], /\bsurface\b/i);
  assert.ok(release0815.chats.every(chat => !/[\u2013\u2014]/.test(chat.prompts.join(""))));
  assert.ok(!/[\u2013\u2014]/.test(JSON.stringify(release0815.chats.flatMap(chat => chat.recordedTools ?? []))));
  const layout = tourLayout(release0815.chats.map(chat => ({ ...chat, projectPath: `/scratch/${chat.id}`, sessionFile: `/scratch/${chat.id}.jsonl` })));
  assert.equal(layout.tabs.length, 3);
  assert.equal(layout.docks["tour-published-background-jobs"].pane, "tasks");
});

test("0.9.0 remains available and covers v0.9.0 UX, omp 19.6.1 controls, Bug-01, multi-root commits, and test notes", () => {
  assert.notEqual(defaultRelease, "0.9.0");
  assert.equal(release090.version, "0.9.0");
  assert.deepEqual(release090.updateFixture, { ompUpdate: false });
  assert.deepEqual(release090.chats.map(chat => chat.id), [
    "actions-retry-queue",
    "context-options-schedule",
    "commit-roots-notes",
    "skills-models-commands",
  ]);
  const byId = Object.fromEntries(release090.chats.map(chat => [chat.id, chat]));
  assert.equal(byId["actions-retry-queue"].pane, "files");
  assert.match(byId["actions-retry-queue"].prompts[0], /BUG-01.*Transcript\.actions\.test\.tsx.*sessionQueue\.test\.ts/s);
  assert.equal(byId["context-options-schedule"].pane, "tasks");
  assert.match(byId["context-options-schedule"].prompts[0], /\/shake.*\/fast.*Schedule message.*\/pause.*ContextControls\.test\.tsx/s);
  assert.equal(byId["commit-roots-notes"].pane, "diff");
  assert.deepEqual(byId["commit-roots-notes"].files, ["chat-edited.ts", "peer-edited.ts"]);
  assert.deepEqual(byId["commit-roots-notes"].recordedTools.map(tool => tool.name), ["edit"]);
  assert.match(byId["commit-roots-notes"].prompts[0], /Only this chat's changes.*\/add-dir.*Comment on line/s);
  assert.match(byId["skills-models-commands"].prompts[0], /Learned.*Mental models.*\/session info.*\/secrets.*\/tan.*\/precise.*\/resume @agy.*19\.6\.1.*19\.4\.0.*vomp-app:\/\//s);
  for (const chat of release090.chats) {
    assert.ok(chat.prompts[0].startsWith("fixture notes\n"), chat.id);
    assert.doesNotMatch(chat.prompts[0], /\bsurface\b/i);
    assert.ok(!/[\u2013\u2014]/.test(chat.prompts.join("")));
  }
  assert.ok(!/[\u2013\u2014]/.test(JSON.stringify(release090.chats.flatMap(chat => chat.recordedTools ?? []))));
  const layout = tourLayout(release090.chats.map(chat => ({ ...chat, projectPath: `/scratch/${chat.id}`, sessionFile: `/scratch/${chat.id}.jsonl` })));
  assert.equal(layout.tabs.length, 4);
  assert.equal(layout.docks["tour-context-options-schedule"].pane, "tasks");
  assert.equal(layout.docks["tour-commit-roots-notes"].pane, "diff");
});

test("1.0.1 remains available and covers omp 19.7.0 compatibility, Memory clamp list layout, CI test notes, and macOS capture scope", () => {
  assert.notEqual(defaultRelease, "1.0.1");
  assert.equal(release101.version, "1.0.1");
  assert.deepEqual(release101.updateFixture, { ompUpdate: false });
  assert.deepEqual(release101.chats.map(chat => chat.id), [
    "omp-19-7-0-compat",
    "memory-clamp-about-fixes",
  ]);
  const byId = Object.fromEntries(release101.chats.map(chat => [chat.id, chat]));
  assert.equal(byId["omp-19-7-0-compat"].pane, "diff");
  assert.deepEqual(byId["omp-19-7-0-compat"].files, ["README.md", "src/compat.ts"]);
  assert.deepEqual(byId["omp-19-7-0-compat"].recordedTools.map(tool => tool.name), ["edit", "wait"]);
  assert.equal(byId["omp-19-7-0-compat"].recordedTools[1].result.details.expired, true);
  assert.match(byId["omp-19-7-0-compat"].prompts[0], /\/refresh.*Refresh context.*omp\.overlay\.hook-confirm.*pick:0.*omp\.dock\.dialog.*omp\.approval.*4c9286c.*live-transcript.*live-delegation.*expired/s);
  assert.equal(byId["memory-clamp-about-fixes"].pane, "files");
  assert.deepEqual(byId["memory-clamp-about-fixes"].files, ["docs/notes.md"]);
  assert.match(byId["memory-clamp-about-fixes"].prompts[0], /clamp\(192px, 38%, 280px\).*MemorySection\.test\.tsx.*1\.0\.1.*19\.7\.0.*docs\/images\/\*\.webp.*macOS.*files\.test\.ts.*mnemopi\.test\.ts.*windows-probe\.test\.ts/s);
  for (const chat of release101.chats) {
    assert.ok(chat.prompts[0].startsWith("fixture notes\n"), chat.id);
    assert.doesNotMatch(chat.prompts[0], /\bsurface\b/i);
    assert.ok(!/[\u2013\u2014]/.test(chat.prompts.join("")));
  }
  assert.ok(!/[\u2013\u2014]/.test(JSON.stringify(release101.chats.flatMap(chat => chat.recordedTools ?? []))));
  const layout = tourLayout(release101.chats.map(chat => ({ ...chat, projectPath: `/scratch/${chat.id}`, sessionFile: `/scratch/${chat.id}.jsonl` })));
  assert.equal(layout.tabs.length, 2);
  assert.equal(layout.docks["tour-omp-19-7-0-compat"].pane, "diff");
  assert.equal(layout.docks["tour-memory-clamp-about-fixes"].pane, "files");
});

test("1.0.2 remains available and covers omp 19.7.1 compatibility, Wrapped parity, inline tool actions, and README captures", () => {
  assert.notEqual(defaultRelease, "1.0.2");
  assert.equal(release102.version, "1.0.2");
  assert.deepEqual(release102.updateFixture, { ompUpdate: false });
  assert.deepEqual(release102.chats.map(chat => chat.id), [
    "omp-19-7-1-wrapped",
    "inline-tool-actions-about",
  ]);
  const byId = Object.fromEntries(release102.chats.map(chat => [chat.id, chat]));
  assert.equal(byId["omp-19-7-1-wrapped"].pane, "diff");
  assert.deepEqual(byId["omp-19-7-1-wrapped"].files, ["README.md", "src/compat.ts"]);
  assert.deepEqual(byId["omp-19-7-1-wrapped"].recordedTools.map(tool => tool.name), ["edit"]);
  assert.match(byId["omp-19-7-1-wrapped"].prompts[0], /\/reload.*\/wrapped.*Refresh context.*ContextControls\.test\.tsx.*omp\.app\.screen.*omp\.title.*NodeView\.test\.ts.*omp\.overlay\.wrapped.*WrappedOfferBanner\.test\.tsx/s);
  assert.doesNotMatch(byId["omp-19-7-1-wrapped"].prompts[0], /December 1|January 15/i);
  assert.equal(byId["inline-tool-actions-about"].pane, "files");
  assert.deepEqual(byId["inline-tool-actions-about"].files, ["docs/notes.md"]);
  assert.deepEqual(byId["inline-tool-actions-about"].recordedTools.map(tool => tool.name), ["bash", "read", "edit"]);
  assert.match(byId["inline-tool-actions-about"].prompts[0], /bash.*3 tool calls.*Copy.*Rewind to here.*Fork from here.*Verbose.*Transcript\.actions\.test\.tsx.*1\.0\.2.*19\.7\.1.*docs\/images\//s);
  for (const chat of release102.chats) {
    assert.ok(chat.prompts[0].startsWith("fixture notes\n"), chat.id);
    assert.doesNotMatch(chat.prompts[0], /\bsurface\b/i);
    assert.ok(!/[\u2013\u2014]/.test(chat.prompts.join("")));
  }
  assert.ok(!/[\u2013\u2014]/.test(JSON.stringify(release102.chats.flatMap(chat => chat.recordedTools ?? []))));
  const layout = tourLayout(release102.chats.map(chat => ({ ...chat, projectPath: `/scratch/${chat.id}`, sessionFile: `/scratch/${chat.id}.jsonl` })));
  assert.equal(layout.tabs.length, 2);
  assert.equal(layout.docks["tour-omp-19-7-1-wrapped"].pane, "diff");
  assert.equal(layout.docks["tour-inline-tool-actions-about"].pane, "files");
});

test("1.0.3 remains available and covers silent Windows NSIS updates, legacy HKLM warnings, and omp 19.8.2 parity", async t => {
  assert.notEqual(defaultRelease, "1.0.3");
  assert.equal(release103.version, "1.0.3");
  assert.deepEqual(release103.updateFixture, {
    ompUpdate: false,
    method: "nsis",
    legacyMachineInstallDir: "C:\\Program Files\\visual-omp",
  });
  assert.deepEqual(release103.chats.map(chat => chat.id), [
    "nsis-silent-updates-about",
    "omp-19-8-2-asides-live",
  ]);
  const [nsis, compat] = release103.chats;
  assert.equal(nsis.pane, "files");
  assert.deepEqual(nsis.files, ["docs/windows-updates.md"]);
  assert.deepEqual(nsis.recordedTools.map(tool => tool.name), ["read"]);
  assert.match(nsis.prompts[0], /Settings > About.*v1\.0\.3.*updates with the Windows installer.*omp 19\.8\.2.*Program Files\\visual-omp.*oneClick: true.*will-quit.*updates\.nsis\.test\.ts.*updates\.test\.ts/s);
  assert.equal(compat.pane, "diff");
  assert.deepEqual(compat.files, ["README.md", "src/compat.ts"]);
  assert.deepEqual(compat.recordedTools.map(tool => tool.name), ["edit"]);
  assert.match(compat.prompts[0], /\/live.*Codex or Stencil Cloud.*19\.8\.2.*omp\.btw\.aside.*btw-inject.*stencil.*OmpScreen\.test\.ts/s);
  for (const chat of release103.chats) {
    assert.ok(chat.prompts[0].startsWith("fixture notes\n"));
    assert.doesNotMatch(chat.prompts[0], /\bsurface\b/i);
    assert.ok(!/[\u2013\u2014]/.test(chat.prompts.join("")));
    assert.ok(!/[\u2013\u2014]/.test(JSON.stringify(chat.recordedTools ?? [])));
  }
  const layout = tourLayout(release103.chats.map(entry => ({ ...entry, projectPath: `/scratch/${entry.id}`, sessionFile: `/scratch/${entry.id}.jsonl` })));
  assert.equal(layout.tabs.length, 2);
  assert.equal(layout.docks["tour-nsis-silent-updates-about"].pane, "files");
  assert.equal(layout.docks["tour-omp-19-8-2-asides-live"].pane, "diff");

  const root = await mkdtemp(join(tmpdir(), "vomp-tour-103-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const feed = JSON.parse(await readFile(await prepareUpdateFixture(root, "omp/19.8.2", release103.updateFixture), "utf8"));
  assert.equal(feed.method, "nsis");
  assert.equal(feed.legacyMachineInstallDir, "C:\\Program Files\\visual-omp");
});

test("1.0.4 remains available and covers omp 19.8.9 commands, folded asides, live voice guards, session role storage, and kWh/debt usage", () => {
  assert.notEqual(defaultRelease, "1.0.4");
  assert.equal(release104.version, "1.0.4");
  assert.deepEqual(release104.updateFixture, { ompUpdate: false });
  assert.deepEqual(release104.chats.map(chat => chat.id), [
    "omp-19-8-9-asides-commands",
    "role-storage-kwh-usage",
  ]);
  const [compat, usage] = release104.chats;
  assert.equal(compat.pane, "diff");
  assert.deepEqual(compat.files, ["README.md", "src/compat.ts"]);
  assert.deepEqual(compat.recordedTools.map(tool => tool.name), ["edit"]);
  assert.match(compat.prompts[0], /Settings > About.*v1\.0\.4.*omp 19\.8\.9.*19\.4\.0.*\/wrapped.*95 active builtins.*Minimize side answer.*omp\.btw\.aside\.folded.*Failed.*readOnly.*aside-toggle.*omp\.app\.live\.controls.*tray\.batch\.\*.*NodeView\.test\.ts.*session\.test\.ts/s);
  assert.equal(usage.pane, "files");
  assert.deepEqual(usage.files, ["docs/omp-1989-checks.md"]);
  assert.deepEqual(usage.recordedTools.map(tool => tool.name), ["read"]);
  assert.match(usage.prompts[0], /Settings > Models & roles.*modelRoleStorage.*"session".*config\.fallbacks\.test\.ts.*Neuralwatt.*Sarvam Token Factory.*SubQ.*kWh.*\$1\.50 debt.*usage\/parse\.test\.ts.*planUsage\.test\.ts.*Read release notes.*v1\.0\.4.*releaseHighlights\.test\.ts/s);
  for (const chat of release104.chats) {
    assert.ok(chat.prompts[0].startsWith("fixture notes\n"), chat.id);
    assert.doesNotMatch(chat.prompts[0], /\bsurface\b/i);
    assert.ok(!/[\u2013\u2014]/.test(chat.prompts.join("")));
    assert.ok(!/[\u2013\u2014]/.test(JSON.stringify(chat.recordedTools ?? [])));
  }
  const layout = tourLayout(release104.chats.map(entry => ({ ...entry, projectPath: `/scratch/${entry.id}`, sessionFile: `/scratch/${entry.id}.jsonl` })));
  assert.equal(layout.tabs.length, 2);
  assert.equal(layout.docks["tour-omp-19-8-9-asides-commands"].pane, "diff");
  assert.equal(layout.docks["tour-role-storage-kwh-usage"].pane, "files");
});

test("1.0.5 remains available and covers omp 19.8.11 commands, BtwNote separation, console guards, multi-credit resets, and Fireworks Nexus usage", () => {
  assert.notEqual(defaultRelease, "1.0.5");
  assert.equal(release105.version, "1.0.5");
  assert.deepEqual(release105.updateFixture, { ompUpdate: false });
  assert.deepEqual(release105.chats.map(chat => chat.id), [
    "omp-19-8-11-asides-console",
    "usage-multi-credit-fireworks",
  ]);
  const [compat, usage] = release105.chats;
  assert.equal(compat.pane, "diff");
  assert.deepEqual(compat.files, ["README.md", "src/compat.ts"]);
  assert.deepEqual(compat.recordedTools.map(tool => tool.name), ["edit"]);
  assert.match(compat.prompts[0], /Settings > About.*v1\.0\.5.*omp 19\.8\.11.*19\.4\.0.*\/usage.*\[:credit-id\].*BtwNote.*SideAnswerShell.*omp\.btw\.aside\.turn.*mono.*omp\.overlay\.console.*minimize.*kill.*TerminalWindow.*Minus.*omp\.btw\.inject\.action.*btw-copy-conversation.*btw-inject.*tsp\/session\.test\.ts.*NodeView\.test\.ts/s);
  assert.equal(usage.pane, "files");
  assert.deepEqual(usage.files, ["docs/omp-19811-checks.md"]);
  assert.deepEqual(usage.recordedTools.map(tool => tool.name), ["read"]);
  assert.match(usage.prompts[0], /nextCreditId.*credits.*ResetDialog.*usage:spendReset.*:credit-id.*ResetFlow\.spend\(\).*Fireworks Nexus.*fireworks-nexus.*meta\.subscriptionPlan.*planUsage\.test\.ts.*over-100%.*PlanLimits\.tsx.*Read release notes.*v1\.0\.5.*releaseHighlights\.test\.ts/s);
  for (const chat of release105.chats) {
    assert.ok(chat.prompts[0].startsWith("fixture notes\n"), chat.id);
    assert.doesNotMatch(chat.prompts[0], /\bsurface\b/i);
    assert.ok(!/[\u2013\u2014]/.test(chat.prompts.join("")));
    assert.ok(!/[\u2013\u2014]/.test(JSON.stringify(chat.recordedTools ?? [])));
  }
  const layout = tourLayout(release105.chats.map(entry => ({ ...entry, projectPath: `/scratch/${entry.id}`, sessionFile: `/scratch/${entry.id}.jsonl` })));
  assert.equal(layout.tabs.length, 2);
  assert.equal(layout.docks["tour-omp-19-8-11-asides-console"].pane, "diff");
  assert.equal(layout.docks["tour-usage-multi-credit-fireworks"].pane, "files");
});

test("1.0.6 remains available and covers pinned omp updates when upstream exceeds the supported ceiling", () => {
  assert.notEqual(defaultRelease, "1.0.6");
  assert.equal(release106.version, "1.0.6");
  assert.deepEqual(release106.updateFixture, { ompUpdate: false });
  assert.deepEqual(release106.chats.map(chat => chat.id), ["omp-capped-update"]);
  const [capped] = release106.chats;
  assert.equal(capped.pane, "diff");
  assert.deepEqual(capped.files, ["README.md", "src/omp-update.ts"]);
  assert.deepEqual(capped.recordedTools.map(tool => tool.name), ["edit"]);
  assert.match(capped.prompts[0], /Settings > About.*v1\.0\.6.*omp 19\.8\.11.*19\.4\.0.*MAX_SUPPORTED_OMP_VERSION.*19\.8\.12.*v19\.8\.11 is available for this version of visual-omp\. omp v19\.8\.12 needs a newer version of visual-omp\..*Update omp.*SetupScreen\.test\.ts.*pinnedOmpInstallCommand.*updates\.omp\.test\.ts.*src\/main\/services\/omp-pinned\.test\.ts.*src\/main\/features\/updates\/omp-pinned\.test\.ts.*omp\.bunx.*npm-cli\.js.*mise.*Stencil.*SHA-256.*--version.*rollback.*Homebrew.*Nix.*Read release notes.*v1\.0\.6.*releaseHighlights\.test\.ts/s);
  for (const chat of release106.chats) {
    assert.ok(chat.prompts[0].startsWith("fixture notes\n"), chat.id);
    assert.doesNotMatch(chat.prompts[0], /\bsurface\b/i);
    assert.ok(!/[\u2013\u2014]/.test(chat.prompts.join("")));
    assert.ok(!/[\u2013\u2014]/.test(JSON.stringify(chat.recordedTools ?? [])));
  }
  const layout = tourLayout(release106.chats.map(entry => ({ ...entry, projectPath: `/scratch/${entry.id}`, sessionFile: `/scratch/${entry.id}.jsonl` })));
  assert.equal(layout.tabs.length, 1);
  assert.equal(layout.docks["tour-omp-capped-update"].pane, "diff");
});

test("1.0.7 remains available and covers TSP stream verb filtering and bounded in-place recovery", () => {
  assert.equal(release107.version, "1.0.7");
  assert.deepEqual(release107.updateFixture, { ompUpdate: false });
  assert.deepEqual(release107.chats.map(chat => chat.id), ["tsp-stream-recovery"]);
  const [tsp] = release107.chats;
  assert.equal(tsp.pane, "diff");
  assert.deepEqual(tsp.files, ["README.md", "src/tsp-stream.ts"]);
  assert.deepEqual(tsp.recordedTools.map(tool => tool.name), ["edit"]);
  assert.match(tsp.prompts[0], /Settings > About.*v1\.0\.7.*omp 19\.8\.11.*19\.4\.0.*stream\.test\.ts.*acceptVerbs: TSP_ACCEPTED_VERB_SET.*MAX_TSP_CHUNKED_BYTES.*16 MiB.*MAX_TSP_DISCARDED_CHUNKS = 64.*DEFAULT_TSP_CHUNK_TIMEOUT_MS.*resetChunks\(\).*Windows ConPTY.*session\.test\.ts.*host\.test\.ts.*reportTransportError.*suppressOpErrors.*tspFailed.*Read release notes.*v1\.0\.7.*releaseHighlights\.test\.ts/s);
  for (const chat of release107.chats) {
    assert.ok(chat.prompts[0].startsWith("fixture notes\n"), chat.id);
    assert.doesNotMatch(chat.prompts[0], /\bsurface\b/i);
    assert.ok(!/[\u2013\u2014]/.test(chat.prompts.join("")));
    assert.ok(!/[\u2013\u2014]/.test(JSON.stringify(chat.recordedTools ?? [])));
  }
  const layout = tourLayout(release107.chats.map(entry => ({ ...entry, projectPath: `/scratch/${entry.id}`, sessionFile: `/scratch/${entry.id}.jsonl` })));
  assert.equal(layout.tabs.length, 1);
  assert.equal(layout.docks["tour-tsp-stream-recovery"].pane, "diff");
});

test("1.1.0 is the default and covers omp 19.9.1 compatibility, media/3D previews, UI parity, and usage updates", () => {
  assert.equal(defaultRelease, "1.1.0");
  assert.equal(release110.version, "1.1.0");
  assert.deepEqual(release110.updateFixture, { ompUpdate: false });
  assert.deepEqual(release110.chats.map(chat => chat.id), ["omp-1990-compat-presets", "media-3d-permissions", "ui-parity-usage-notes"]);
  assert.deepEqual(release110.chats[1].files, ["README.md", "assets/tetra.obj", "assets/triangle.stl"]);
  assert.deepEqual(release110.chats[1].recordedTools.map(tool => tool.name), ["generate_media", "read", "eval"]);
  assert.match(release110.chats[0].prompts[0], /v1\.1\.0.*omp 19\.9\.1.*19\.4\.0.*\/text-tools.*\/dose.*\/extended-context.*\/reload.*97 active.*101 catalog.*\/modelpreset switch.*\/modelpreset clear.*ContextCategoryBreakdown.*aria-describedby.*paste\.autoFileThreshold.*text-tool-call-consent/s);
  assert.match(release110.chats[1].prompts[0], /generate_media.*generate_image.*MeshPreview.*tetra\.obj.*triangle\.stl.*UnsupportedMeshCard.*preload="metadata".*vomp-preview:.*relatedPaths.*Settings > Permissions.*19\.9\.0.*32 MiB/s);
  assert.match(release110.chats[2].prompts[0], /ThinkingBlock\.test\.tsx.*ShellView.*480px.*BtwCard.*btw-expand.*btw-fold.*omp\.ask\.card.*omp\.swipe-deck.*changed-default.*omp\.mcp\.line.*omp\.mcp\.auth-link.*purchased credits.*tier: "media".*StepFun.*ACU.*Spend \(USD\).*Organization.*Read release notes.*v1\.1\.0/s);
  for (const chat of release110.chats) {
    assert.ok(chat.prompts[0].startsWith("fixture notes\n"), chat.id);
    assert.doesNotMatch(chat.prompts[0], /\bsurface\b/i);
    assert.ok(!/[\u2013\u2014]/.test(chat.prompts.join("")));
    assert.ok(!/[\u2013\u2014]/.test(JSON.stringify(chat.recordedTools ?? [])));
  }
  const layout = tourLayout(release110.chats.map(entry => ({ ...entry, projectPath: `/scratch/${entry.id}`, sessionFile: `/scratch/${entry.id}.jsonl` })));
  assert.equal(layout.tabs.length, 3);
  assert.equal(layout.docks["tour-omp-1990-compat-presets"].pane, "files");
  assert.equal(layout.docks["tour-media-3d-permissions"].pane, "outputs");
  assert.equal(layout.docks["tour-ui-parity-usage-notes"].pane, "files");
});

test("resolveRecordedTools resolves relative resolvedPath, mediaPath, and mediaPaths against cwd", () => {
  const cwd = resolve(tmpdir(), "tour-chat-cwd");
  const resolved = resolveRecordedTools([
    {
      name: "read",
      args: { path: "assets/tetra.obj" },
      result: { content: [], details: { resolvedPath: "assets/tetra.obj", mediaPath: "assets/tetra.obj" } },
    },
    {
      name: "eval",
      args: { code: "print()" },
      result: { content: [], details: { mediaPaths: ["assets/triangle.stl", resolve(cwd, "already.png")] } },
    },
  ], cwd);
  assert.equal(resolved[0].result.details.resolvedPath, resolve(cwd, "assets/tetra.obj"));
  assert.equal(resolved[0].result.details.mediaPath, resolve(cwd, "assets/tetra.obj"));
  assert.deepEqual(resolved[1].result.details.mediaPaths, [resolve(cwd, "assets/triangle.stl"), resolve(cwd, "already.png")]);
});

test("1.0.0 covers the v1.0.0 redesign, frosted settings, attached dock, sidebar flow, and test notes", () => {
  assert.equal(release100.version, "1.0.0");
  assert.deepEqual(release100.updateFixture, { ompUpdate: false });
  assert.deepEqual(release100.chats.map(chat => chat.id), [
    "brand-shell-composer",
    "dock-panels-btw",
    "settings-modal-themes",
    "home-setup-about",
  ]);
  const byId = Object.fromEntries(release100.chats.map(chat => [chat.id, chat]));
  assert.equal(byId["brand-shell-composer"].pane, "diff");
  assert.deepEqual(byId["brand-shell-composer"].files, ["README.md", "src/theme.ts"]);
  assert.deepEqual(byId["brand-shell-composer"].recordedTools.map(tool => tool.name), ["edit"]);
  assert.match(byId["brand-shell-composer"].prompts[0], /Prism Aperture.*Aqua Prism.*Schibsted Grotesk.*1040x660.*vo-composer-ring.*AccountButton/s);
  assert.equal(byId["dock-panels-btw"].pane, "files");
  assert.match(byId["dock-panels-btw"].prompts[0], /400px.*PresenceSwap.*mode="replace".*420px.*\/btw/s);
  assert.equal(byId["settings-modal-themes"].pane, "tasks");
  assert.match(byId["settings-modal-themes"].prompts[0], /vo-frost-modal.*cfg:\/\/.*Aqua Prism.*Rose/s);
  assert.equal(byId["home-setup-about"].pane, "files");
  assert.match(byId["home-setup-about"].prompts[0], /PingField.*SetupWizard.*19\.6\.1.*19\.4\.0.*SettingsPage\.test\.tsx.*Sidebar\.test\.ts/s);
  for (const chat of release100.chats) {
    assert.ok(chat.prompts[0].startsWith("fixture notes\n"), chat.id);
    assert.doesNotMatch(chat.prompts[0], /\bsurface\b/i);
    assert.ok(!/[\u2013\u2014]/.test(chat.prompts.join("")));
  }
  assert.ok(!/[\u2013\u2014]/.test(JSON.stringify(release100.chats.flatMap(chat => chat.recordedTools ?? []))));
  const layout = tourLayout(release100.chats.map(chat => ({ ...chat, projectPath: `/scratch/${chat.id}`, sessionFile: `/scratch/${chat.id}.jsonl` })));
  assert.equal(layout.tabs.length, 4);
  assert.equal(layout.docks["tour-brand-shell-composer"].pane, "diff");
  assert.equal(layout.docks["tour-dock-panels-btw"].pane, "files");
  assert.equal(layout.docks["tour-settings-modal-themes"].pane, "tasks");
});

test("the small 0.7.10 tour covers XDG discovery and states the room-replacement evidence limit", () => {
  assert.equal(patch.version, "0.7.10");
  assert.deepEqual(patch.chats.map(chat => chat.id), ["xdg-data", "room-recovery"]);
  const [data, recovery] = patch.chats;
  assert.deepEqual(data.files, ["frames.png"]);
  assert.equal(data.model, "fixture/xdg");
  assert.deepEqual(patch.models[0].input, ["text", "image"]);
  assert.match(data.prompts[0], /^fixture png\n.*Home.*Recent chats.*Projects.*Attach files.*XDG prompt history marker.*press Up.*attached image.*Usage & limits/s);
  assert.match(data.prompts[1], /^fixture cache\n.*12,000 input tokens.*32 output tokens/s);
  assert.match(recovery.prompts[0], /^fixture helpers\n.*relay drop or collab room replacement.*Waiting for omp to open its semantic screen.*same process, session and epoch cannot be forced.*collector/s);
  assert.match(recovery.prompts[0], /no supported dev or fixture control.*blocks \/collab stop.*Do not kill omp/s);
  assert.match(recovery.prompts[0], /queue exactly: Keep this helper message until reconnect.*five seconds.*Restart omp.*ordinary reconnect.*ended connection.*selectable text.*Try sending again/s);
  assert.match(recovery.prompts[0], /helper Stop request.*lost-connection error.*select and copy.*Restart omp from the chat menu.*relaunch.*must not be sent automatically.*src\/main\/omp\/tsp\/semantic-report\.live\.test\.ts/s);
  assert.equal(recovery.pane, "tasks");
  assert.ok(patch.chats.every(chat => !/[\u2013\u2014]/.test(chat.prompts.join(""))));
  const layout = tourLayout(patch.chats.map(chat => ({ ...chat, projectPath: `/scratch/${chat.id}`, sessionFile: `/scratch/${chat.id}.jsonl` })));
  assert.equal(layout.tabs.length, 2);
  assert.equal(layout.docks["tour-room-recovery"].pane, "tasks");
});

test("0.7.11 opens one chat per change with explicit owner checks and fixture limits", () => {
  assert.equal(current.version, "0.7.11");
  assert.deepEqual(current.chats.map(chat => chat.id), ["release-notes", "file-mentions", "missing-result"]);
  const [notes, mentions, missing] = current.chats;
  assert.match(notes.prompts[0], /Settings > About > Read release notes.*Past versions.*v0.7.11.*Release notes are easier to scan.*File mentions support spaced paths/s);
  assert.match(notes.prompts[0], /v0.7.9.*v0.7.0.*bundled.*Review update.*This update.*Important.*Security, New, Improved, Changed, Fixed, Removed/s);
  assert.deepEqual(mentions.files, ["Design projects.zip", "Meeting notes.md", "Client files/Review notes.md", 'Client files/Review "draft".md']);
  assert.match(mentions.prompts[0], /@ picker.*Finder.*Cmd-click.*command palette.*single quotes.*no separate Read row/s);
  assert.equal(mentions.prompts[1], 'fixture mentions @"Meeting notes.md"');
  assert.match(mentions.expectedReply, /received meeting content/);
  assert.match(missing.prompts[0], /fixture bash-trace.*conditional.*collab-entry-too-large.*neutral mark.*Result unavailable.*unexercised.*ToolCard.test.ts.*Transcript.test.ts/s);
  assert.ok(current.chats.every(chat => !/[\u2013\u2014]/.test(chat.prompts.join(""))));
});

test("0.7.12 large-media tour checks spaced reply links and files in one spaced subfolder", () => {
  const chat = next.chats.find(chat => chat.id === "large-media");
  assert.deepEqual(chat.files, ["Large Media Files/Large video.mp4", "Large Media Files/Large image.png", "Large Media Files/Large document.pdf", "Large Media Files/Large notes.txt"]);
  assert.equal(chat.expectedReply, "Created the files in `Large Media Files/`:\n\n- `Large video.mp4`\n- `Large image.png`\n- `Large document.pdf`\n- `Large notes.txt`");
  assert.match(chat.prompts[0], /^fixture bigmedia\n.*Large Media Files\/ subfolder/);
  assert.match(chat.prompts[0], /click a file name in the reply to open the side-panel viewer/);
  assert.match(chat.prompts[0], /directory once, followed by four bare file names with spaces/);
  assert.match(chat.prompts[0], /In the Files pane, open Large Media Files\/ and then Large video\.mp4/);
  for (const name of chat.files.map(file => file.slice("Large Media Files/".length))) assert.ok(chat.prompts[0].includes(name), name);
  assert.ok(!/[\u2013\u2014]/.test(chat.prompts.join("")));
});

test("0.7.13 prepares five focused chats with local model choices and explicit interaction checks", () => {
  assert.equal(latest.version, "0.7.13");
  assert.deepEqual(latest.chats.map(chat => chat.id), ["model-switching", "helper-conversations", "files-and-commands", "form-finish", "omp-question"]);
  assert.deepEqual(latest.models.map(({ id, name, reasoning }) => ({ id, name, reasoning })), [
    { id: "second", name: "Second fixture", reasoning: false },
    { id: "thinker", name: "Thinking fixture", reasoning: true },
  ]);
  assert.deepEqual(latest.models[1].thinking, { mode: "effort", efforts: ["low", "medium", "high", "max"], defaultLevel: "medium", requiresEffort: false });
  const [models, helpers, files, form, question] = latest.chats;
  for (const [index, chat] of latest.chats.entries()) {
    assert.ok(chat.title.startsWith(`${String(index + 1).padStart(2, "0")} `));
    for (const prompt of chat.prompts) {
      assert.match(prompt, /^fixture (notes|bigmedia|link)\n/);
      assert.match(prompt, /\n1\. .*\n2\. /s);
      assert.ok(!/[\u2013\u2014]/.test(prompt));
    }
  }
  assert.match(models.prompts[0], /Second fixture, then Live preview fixture, then Thinking fixture.*brief flashes.*Thinking.*High.*First rewind check.*Second rewind check.*Rewind to here.*\/extensions.*immediately.*Close the screen/s);
  assert.equal(helpers.pane, "tasks");
  assert.match(helpers.prompts[0], /cannot keep helpers running.*fixture helpers.*Open TourWorker1's conversation.*teal band.*small Back button.*Back to 02 Helper conversations are clearly marked.*Message helper TourWorker1.*Parent chat: 02 Helper conversations are clearly marked.*Choose Back/s);
  const previousMedia = next.chats.find(chat => chat.id === "large-media");
  assert.deepEqual(files.files, [...previousMedia.files, "Client Ads/08-card.png", "notes.md"]);
  assert.equal(files.expectedReply, "[View the revised card](<Client Ads/08-card.png>)\n\n[notes](./notes.md)");
  assert.match(files.prompts[0], /^fixture bigmedia\n.*Large Media Files\/Large notes\.txt.*No row should show the full scratch path.*Click one file row.*\/stats.*Copy URL.*no duplicate Open dashboard.*Restart omp.*Settings > Models & roles.*While the model list loads.*isn't available.*does not establish this timing/s);
  assert.match(files.prompts[1], /^fixture link\n.*click View the revised card.*Client Ads\/08-card\.png.*side-panel viewer.*relative destination contains a space.*angle brackets.*Click notes.*notes\.md.*side-panel viewer/s);
  assert.match(form.prompts[0], /question card closes without jumping.*omp 18\.18\.3.*cannot keep a question open.*fixture form.*Release channel.*Platforms to check.*Release note headline.*Review depth.*last answer.*close without jumping.*all four answers/s);
  assert.match(question.prompts[0], /\/reset-question.*synthetic account.*redeems no reset.*omp 18\.18\.6.*Type \/reset-question.*question card.*work@example\.com.*described Yes and No.*omp screen should stay closed.*Answer Yes.*Reset question choice: Yes\. No reset was redeemed/s);
  const layout = tourLayout(latest.chats.map(chat => ({ ...chat, projectPath: `/scratch/${chat.id}`, sessionFile: `/scratch/${chat.id}.jsonl` })));
  assert.equal(layout.tabs.length, 5);
  assert.equal(layout.docks["tour-helper-conversations"].pane, "tasks");
});

test("0.7.11 update feed preserves a labeled unpublished sample body for This update", async t => {
  const root = await mkdtemp(join(tmpdir(), "vomp-tour-release-notes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const feedPath = await prepareUpdateFixture(root, "omp/18.17.0", current.updateFixture);
  const feed = JSON.parse(await readFile(feedPath, "utf8"));
  assert.deepEqual(feed.releases, current.updateFixture.releases);
  assert.equal(feed.releases[0].tag_name, "v0.7.12");
  const body = feed.releases[0].body;
  assert.match(body, /simulated release-notes sample.*\[!IMPORTANT\]/s);
  assert.equal([...body.matchAll(/^- \*\*\w+:\*\* \*\*/gm)].length, 2);
  assert.deepEqual([...body.matchAll(/^- \*\*(\w+):\*\*/gm)].map(match => match[1]), ["Fixed", "Removed", "Improved", "Changed", "New", "Security", "Fixed", "Improved", "Fixed"]);
  assert.deepEqual(feed.releases[0].assets, []);
});

test("0.7.12 rollback samples download the provider's health body with its digest and no omp update offer", async t => {
  const root = await mkdtemp(join(tmpdir(), "vomp-tour-rollback-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(next.version, "0.7.12");
  await assert.rejects(prepareUpdateFixture(root, "omp/18.18.3", next.updateFixture), /needs the local provider/);
  const server = await startFixture({ root, port: 0, durationMs: 0 });
  t.after(() => server.close());
  const feed = JSON.parse(await readFile(await prepareUpdateFixture(root, "omp/18.18.3", next.updateFixture, server.baseUrl), "utf8"));
  assert.equal(feed.method, "brew");
  assert.match(feed.ompCheck.stdout, /Already up to date/);
  assert.equal(feed.ompUpdateCommand, undefined);
  const assets = feed.releases.flatMap(release => release.assets);
  assert.equal(assets.length, 4);
  for (const asset of assets) {
    assert.equal(asset.browser_download_url, new URL("/health", server.baseUrl).href);
    const body = Buffer.from(await (await fetch(asset.browser_download_url)).arrayBuffer());
    assert.equal(body.length, asset.size);
    assert.equal(`sha256:${createHash("sha256").update(body).digest("hex")}`, asset.digest);
  }
});

test("each tour launch reseeds the consumed successful-update record inside the scratch profile", async t => {
  const root = await mkdtemp(join(tmpdir(), "vomp-tour-pending-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = join(root, "app-profile");
  await mkdir(profile);
  const path = await seedPendingUpdate(profile, next.updateFixture.pendingUpdate, 1000);
  assert.equal(path, join(profile, "update-pending.json"));
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { method: "brew", from: "0.7.10+rollback-tour", to: "0.7.12", at: 1000 });
  await rm(path);
  await seedPendingUpdate(profile, next.updateFixture.pendingUpdate, 2000);
  assert.equal(JSON.parse(await readFile(path, "utf8")).at, 2000);
  await assert.rejects(seedPendingUpdate("relative-profile", next.updateFixture.pendingUpdate), /absolute scratch profile/);
});

test("file-mention receipts use only content supplied for the latest prompt", async t => {
  const root = await mkdtemp(join(tmpdir(), "vomp-tour-mentions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = await startFixture({ root, port: 0, durationMs: 0 });
  t.after(() => server.close());
  const reply = async messages => {
    const response = await fetch(`${server.baseUrl}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages }) });
    assert.equal(response.status, 200);
    const chunks = (await response.text()).split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
    return chunks.flatMap(chunk => chunk.choices).map(choice => choice.delta.content ?? "").join("");
  };
  assert.match(await reply([
    { role: "user", content: "<system-reminder>\nToday: 2026-11-06\n</system-reminder>\nfixture mentions setup\nCreate the samples." },
  ]), /I will prepare the mentions fixture/);
  assert.match(await reply([
    { role: "user", content: "fixture mentions old turn tour-0711-content:client" },
    { role: "user", content: 'fixture mentions @"Meeting notes.md"' },
    { role: "assistant", content: "tour-0711-content:meeting" },
    { role: "tool", content: "tour-0711-content:quoted" },
  ]), /No readable tour file content/);
  for (const role of ["developer", "user"]) assert.equal(await reply([
    { role: "user", content: 'fixture mentions @"Meeting notes.md"' },
    { role, content: "Read Meeting notes.md\ntour-0711-content:meeting\n" },
  ]), current.chats[1].expectedReply);
  assert.match(await reply([
    { role: "user", content: "fixture mentions tour-0711-content:meeting" },
    { role: "assistant", content: "Earlier receipt." },
    { role: "user", content: "A separate new message." },
  ]), /The correction was received/);
});

test("layout opens every chat with its own side panel and focuses the first", () => {
  const chats = manifest.chats.map(chat => ({ ...chat, projectPath: `/scratch/${chat.id}`, sessionFile: `/scratch/${chat.id}.jsonl` }));
  const layout = tourLayout(chats);
  assert.equal(layout.tabs.length, manifest.chats.length);
  assert.equal(layout.activeTabId, layout.tabs[0].id);
  assert.equal(layout.activeProject, chats[0].projectPath);
  assert.equal(new Set(layout.tabs.map(tab => tab.id)).size, chats.length);
  assert.equal(layout.docks["tour-video"].pane, "outputs");
  assert.equal(layout.docks["tour-helper"].pane, "tasks");
  assert.ok(Object.values(layout.docks).every(dock => dock.open));
  assert.throws(() => tourLayout([]));
});

test("the release manifest covers replayable outputs, questions and manual checks", () => {
  for (const id of ["video", "docx", "xlsx", "html", "colors", "helper", "sequence", "process", "commands"]) assert.ok(manifest.chats.some(chat => chat.id === id));
  for (const kind of ["docx", "xlsx"]) {
    const chat = manifest.chats.find(chat => chat.id === kind);
    assert.match(chat.prompts[0], new RegExp(`fixture ${kind}\\n`));
    assert.match(chat.prompts[1], new RegExp(`fixture ${kind} complete`));
  }
  assert.ok(manifest.chats.find(chat => chat.id === "html").sampleHtml);
  assert.match(manifest.chats.find(chat => chat.id === "commands").folder, / /);
  assert.match(manifest.chats.find(chat => chat.id === "commands").prompts[0], /PPTX previews require LibreOffice/);
  assert.match(manifest.chats.find(chat => chat.id === "process").prompts[0], /Restart omp.*Supervised process failed/);
  assert.match(manifest.chats.find(chat => chat.id === "video").prompts[0], /first-use transcript loading/);
  assert.match(manifest.chats.find(chat => chat.id === "helper").prompts[0], /first helper open/);
  assert.ok(manifest.chats.every(chat => chat.prompts[0].includes("fixture ")));
});

test("0.7.9 covers each new area and keeps the previous useful chats", () => {
  assert.equal(manifest.version, "0.7.9");
  for (const chat of previous.chats) assert.ok(manifest.chats.some(item => item.id === chat.id));
  for (const id of ["composer", "cache", "tool-cards", "bash-trace", "settings", "office-quit", "timestamps", "helpers-load"]) assert.ok(manifest.chats.some(chat => chat.id === id));
  const prompt = id => manifest.chats.find(chat => chat.id === id).prompts[0];
  const video = manifest.chats.find(chat => chat.id === "video");
  assert.equal(video.prompts.filter(prompt => prompt.startsWith("fixture video\n")).length, 2);
  assert.ok(video.files.includes("poster.svg"));
  assert.ok(video.files.includes("frames.png") && video.files.includes("sample.pdf"));
  assert.match(video.prompts[0], /stage height.*tall poster.*frame sequence.*Word.*short and tall/s);
  assert.match(video.prompts[0], /Compact previews.*saved outputs follow.*viewer should replace the live stage.*Back.*sample.pdf.*Escape/s);
  assert.match(prompt("html"), /Fit width, 100% and Phone.*Pause following.*Show latest/s);
  assert.match(prompt("html"), /Open page.html from Files, select Preview/);
  assert.doesNotMatch(prompt("html"), /Repeat in Files using Watch/);
  assert.match(prompt("helper"), /card shrinks.*scroll up/s);
  assert.match(prompt("helper"), /one conversation button.*independent Stop button.*No conversation yet. You can still send a message.*composer must remain usable/s);
  assert.match(prompt("composer"), /\/unpin.*\^fixture\/reasoner:.*ultrathink.*chillax.*turn it off/s);
  assert.match(prompt("composer"), /Settings > Advanced, search for Ultrathink Keyword/);
  assert.match(prompt("cache"), /send fixture cache twice.*expired miss.*resend size/s);
  assert.match(prompt("settings"), /tour-catalog-\*.*remove.*automatic updates.*What's new in omp/s);
  assert.match(prompt("office-quit"), /Cancel.*confirm Quit.*Windows/s);
  assert.match(prompt("settings"), /VOMP_UPDATE_FEED.*Update omp.*Try again.*second simulated attempt succeeds/s);
  assert.ok(manifest.updateFixture);
  assert.match(prompt("timestamps"), /^fixture timestamps\n.*45 seconds.*first-to-latest range.*keyboard-focus.*Expand/s);
  assert.ok(manifest.chats.find(chat => chat.id === "timestamps").timeoutMs > 135_000);
  assert.equal(new Set(manifest.chats.map(chat => chat.id)).size, manifest.chats.length);
  assert.ok(manifest.chats.every(chat => !/[\u2013\u2014]/.test(chat.prompts.join(""))));
});

test("release configuration adds reasoning, cache metadata and two isolated skills", async t => {
  const root = await mkdtemp(join(tmpdir(), "vomp-tour-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = await initializeFixture(root, "http://127.0.0.1:12345/v1");
  await configureTour(env, manifest);
  const config = JSON.parse(await readFile(join(env.PI_CODING_AGENT_DIR, "config.yml"), "utf8"));
  const models = JSON.parse(await readFile(join(env.PI_CODING_AGENT_DIR, "models.yml"), "utf8")).providers.fixture.models;
  assert.equal(config.providers.cacheWarming, "off");
  assert.deepEqual(config.skills.manualSkills, ["tour-manual-*"]);
  assert.deepEqual(models.find(model => model.id === "reasoner").thinking.efforts, ["low", "medium", "high", "max"]);
  assert.equal(models.find(model => model.id === "cache").promptCache.short, 12);
  for (const skill of manifest.skills) assert.match(await readFile(join(env.PI_CODING_AGENT_DIR, "skills", skill.name, "SKILL.md"), "utf8"), new RegExp(`name: ${skill.name}`));
  assert.equal(config.startup.checkUpdate, false);
});

test("0.7.13 writes only its synthetic reset-question extension into the scratch agent directory", async t => {
  const root = await mkdtemp(join(tmpdir(), "vomp-tour-extension-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = await initializeFixture(root, "http://127.0.0.1:12345/v1");
  await configureTour(env, latest);
  assert.deepEqual(latest.extensions.map(extension => extension.name), ["reset-question"]);
  const path = join(env.PI_CODING_AGENT_DIR, "extensions", "reset-question.ts");
  const source = await readFile(path, "utf8");
  assert.equal(source, latest.extensions[0].source);
  const { default: extension } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
  const commands = new Map();
  extension({ registerCommand: (name, options) => commands.set(name, options) });
  assert.deepEqual([...commands.keys()], ["reset-question"]);
  const notifications = [];
  await commands.get("reset-question").handler("", { ui: {
    select: async (title, options) => {
      assert.equal(title, "Spend a saved Claude rate-limit reset?\nwork@example.com (Example): a saved reset covers Claude 5h with about 1h45m left.");
      assert.deepEqual(options, [
        { label: "Yes", description: "Redeem now and remember yes for future eligible Claude resets." },
        { label: "No", description: "Do not auto-redeem saved Claude resets." },
      ]);
      return "Yes";
    },
    notify: (...args) => notifications.push(args),
  } });
  assert.deepEqual(notifications, [["Reset question choice: Yes. No reset was redeemed.", "info"]]);
  await assert.rejects(configureTour(env, { extensions: [{ name: "../escape", source: "" }] }), /Invalid tour extension name/);
});

test("the scratch update command refuses once, succeeds on retry and never changes the installed version", async t => {
  const root = await mkdtemp(join(tmpdir(), "vomp tour's update-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const feedPath = await prepareUpdateFixture(root, "omp/18.17.0");
  const feed = JSON.parse(await readFile(feedPath, "utf8"));
  assert.deepEqual(feed.releases, []);
  assert.match(feed.ompCheck.stdout, /New version available: 18.17.1/);
  assert.equal(feed.ompVersionAfter, "18.17.0");
  const run = () => process.platform === "win32"
    ? spawnSync(process.execPath, [join(root, "simulate-omp-update.mjs")], { encoding: "utf8" })
    : spawnSync("/bin/sh", ["-c", feed.ompUpdateCommand], { encoding: "utf8" });
  const refused = run();
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /Another omp update is already running; try again once it finishes\./);
  const retried = run();
  assert.equal(retried.status, 0, retried.stderr);
  assert.match(retried.stdout, /Simulated omp update completed. No installation was changed./);
  const updated = JSON.parse(await readFile(feedPath, "utf8"));
  assert.match(updated.ompCheck.stdout, /Already up to date/);
  assert.doesNotMatch(updated.ompCheck.stdout, /New version available/);
  assert.equal(updated.ompVersionAfter, feed.ompVersionAfter);
  assert.equal(updated.ompUpdateCommand, feed.ompUpdateCommand);
});

test("recorded tools preserve omp result shapes and form paired saved messages", async t => {
  const root = await mkdtemp(join(tmpdir(), "vomp-tour-recorded-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "chat.jsonl");
  const entries = [{ type: "session", id: "session" }, { type: "message", id: "user", message: { role: "user", content: [{ type: "text", text: "fixture notes" }] } }, { type: "message", id: "last", message: { role: "assistant", content: [], api: "openai-completions", provider: "fixture", model: "preview", usage: {}, stopReason: "stop" } }];
  await writeFile(file, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
  const recordings = manifest.chats.find(chat => chat.id === "tool-cards").recordedTools;
  await appendRecordedTools(file, entries, recordings);
  const saved = await readTourSession(file);
  validateRecordedTools(saved, recordings);
  assert.equal(saved.filter(entry => entry.message?.role === "toolResult").length, 5);
  assert.equal(saved[3].parentId, "last");
  for (let index = 4; index < saved.length; index++) assert.equal(saved[index].parentId, saved[index - 1].id);
  assert.equal(saved.find(entry => entry.message?.toolName === "web_search").message.details.failures[0].status, 429);
  assert.match(saved.find(entry => entry.message?.toolName === "lsp").message.content[0].text, /12: const total/);
  saved.find(entry => entry.message?.toolName === "lsp").message.details = {};
  assert.throws(() => validateRecordedTools(saved, recordings), /Incomplete recorded/);
});

test("large-chat padding stays inside the scratch root and outside the model's context", async t => {
  const root = await mkdtemp(join(tmpdir(), "vomp-tour-padding-"));
  const outside = await mkdtemp(join(tmpdir(), "vomp-tour-outside-"));
  t.after(() => Promise.all([rm(root, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]));
  const file = join(root, "chat.jsonl");
  const entries = [{ type: "session", id: "session" }, { type: "message", id: "last", parentId: null, message: { role: "user", content: [{ type: "text", text: "fixture notes" }] } }];
  const original = entries.map(entry => JSON.stringify(entry)).join("\n") + "\n";
  await writeFile(file, original);
  await padSession(root, file, entries, undefined);
  assert.equal(await readFile(file, "utf8"), original);
  const bytes = next.chats.find(chat => chat.id === "large-chat").padBytes;
  assert.ok(bytes > 32 * 1024 * 1024);
  await padSession(root, file, entries, bytes);
  const saved = (await readFile(file, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(saved.slice(0, 2), entries);
  assert.equal(saved.length, 3);
  assert.equal(saved[2].type, "custom");
  assert.equal(saved[2].parentId, "last");
  assert.equal(saved[2].message, undefined);
  assert.ok((await stat(file)).size > bytes);
  const stranger = join(outside, "chat.jsonl");
  await writeFile(stranger, original);
  await assert.rejects(padSession(root, stranger, entries, 1), /outside its scratch root/);
  if (process.platform !== "win32") {
    await symlink(stranger, join(root, "linked.jsonl"));
    await assert.rejects(padSession(root, join(root, "linked.jsonl"), entries, 1), /outside its scratch root/);
  }
  assert.equal(await readFile(stranger, "utf8"), original);
});

test("generated session validation parses JSONL and rejects failed turns", async t => {
  const root = await mkdtemp(join(tmpdir(), "vomp-tour-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "session.jsonl");
  const entries = [{ type: "session", id: "example" }, { type: "message", message: { role: "user", content: "fixture notes" } }, { type: "message", message: { role: "assistant", content: [], stopReason: "stop" } }];
  await writeFile(file, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
  assert.equal((await readTourSession(file)).length, 3);
  entries[2].message.stopReason = "error";
  await writeFile(file, entries.map(entry => JSON.stringify(entry)).join("\n"));
  await assert.rejects(readTourSession(file), /Failed omp turn/);
  await writeFile(file, '{"type":"session"}\n');
  await assert.rejects(readTourSession(file), /Incomplete omp tour/);
  await writeFile(file, "broken");
  await assert.rejects(readTourSession(file), SyntaxError);
});

test("generated tour tabs use the session header cwd instead of the launch folder spelling", { skip: process.platform === "win32" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "vomp-tour-cwd-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binary = join(root, "fixture-omp.mjs");
  const sessionFile = join(root, "generated.jsonl");
  const cwd = "/recorded/header/cwd";
  const entries = [
    { type: "session", id: "cwd-test", cwd },
    { type: "message", message: { role: "user", content: "fixture" } },
    { type: "message", message: { role: "assistant", content: [], stopReason: "stop" } },
  ];
  await writeFile(sessionFile, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
  await writeFile(binary, `#!${process.execPath}
import { createInterface } from "node:readline";
const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
createInterface({ input: process.stdin }).on("line", line => {
  const frame = JSON.parse(line);
  if (frame.type === "prompt") send({ type: "agent_end" });
  else send({ type: "response", id: frame.id, success: true, data: frame.type === "get_state" ? { sessionFile: ${JSON.stringify(sessionFile)} } : {} });
});
send({ type: "ready" });
`, { mode: 0o755 });
  const chat = await generateChat({ root, env: process.env, binary, chat: { id: "cwd-test", title: "Project identity", prompts: ["fixture"] } });
  assert.equal(chat.projectPath, cwd);
  assert.notEqual(chat.projectPath, join(root, "chats", "cwd-test"));
  assert.equal(tourLayout([chat]).tabs[0].projectPath, cwd);
});

test("a chat's setup command runs in its folder before omp starts there", { skip: process.platform === "win32" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "vomp-tour-setup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binary = join(root, "fixture-omp.mjs");
  const sessionFile = join(root, "generated.jsonl");
  const seen = join(root, "omp-saw-setup.txt");
  const entries = [
    { type: "session", id: "setup-test", cwd: join(root, "chats", "setup-test") },
    { type: "message", message: { role: "user", content: "fixture" } },
    { type: "message", message: { role: "assistant", content: [], stopReason: "stop" } },
  ];
  await writeFile(sessionFile, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
  await writeFile(binary, `#!${process.execPath}
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(${JSON.stringify(seen)}, String(existsSync("setup-marker.txt")));
const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
createInterface({ input: process.stdin }).on("line", line => {
  const frame = JSON.parse(line);
  if (frame.type === "prompt") send({ type: "agent_end" });
  else send({ type: "response", id: frame.id, success: true, data: frame.type === "get_state" ? { sessionFile: ${JSON.stringify(sessionFile)} } : {} });
});
send({ type: "ready" });
`, { mode: 0o755 });
  await generateChat({ root, env: { ...process.env, SHELL: "/bin/sh" }, binary, chat: { id: "setup-test", title: "Setup", prompts: ["fixture"], setup: "printf ready > setup-marker.txt" } });
  assert.equal(await readFile(join(root, "chats", "setup-test", "setup-marker.txt"), "utf8"), "ready");
  assert.equal(await readFile(seen, "utf8"), "true");
});
