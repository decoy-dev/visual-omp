import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOOLDECK_FORM, COLOR_FORM, FORM_CONTEXT_FORM, RELEASE_FORM, bigMediaCommand, manyFilesCommand, startFixture, sequenceCommand, videoCommand } from "./server.mjs";

const roots = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function replyFor(prompt, messages = [{ role: "user", content: prompt }], { durationMs = 0, setup, tools } = {}) {
  const root = await mkdtemp(join(tmpdir(), "vomp-video-fixture-")); roots.push(root);
  const server = await startFixture({ root, port: 0, durationMs });
  try {
    await setup?.(root);
    const response = await fetch(`${server.baseUrl}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages, ...(tools ? { tools } : {}) }) });
    assert.equal(response.status, 200);
    const calls = new Map();
    let content = "";
    let finishReason = null;
    for (const line of (await response.text()).split("\n")) {
      if (!line.startsWith("data: {") || line === "data: [DONE]") continue;
      const choice = JSON.parse(line.slice(6)).choices[0];
      content += choice.delta.content ?? "";
      if (choice.finish_reason) finishReason = choice.finish_reason;
      for (const call of choice.delta.tool_calls ?? []) {
        const prior = calls.get(call.index) ?? { name: "", arguments: "" };
        if (call.function.name) prior.name = call.function.name;
        prior.arguments += call.function.arguments ?? "";
        calls.set(call.index, prior);
      }
    }
    return { calls: [...calls.values()].map(call => ({ name: call.name, args: JSON.parse(call.arguments) })), content, finishReason };
  } finally { await server.close(); }
}

async function callsFor(prompt, messages) {
  return (await replyFor(prompt, messages)).calls;
}

test("timestamps runs three separate 45-second rounds before replying", async () => {
  const messages = [{ role: "user", content: "fixture timestamps" }];
  for (let round = 0; round < 3; round++) {
    const [call] = await callsFor("", messages);
    assert.equal(call.name, "bash");
    assert.equal(call.args.command, "sleep 45; date -u +%Y-%m-%dT%H:%M:%SZ");
    assert.equal(call.args.async, false);
    assert.equal(call.args.timeout, 55);
    messages.push({ role: "assistant", tool_calls: [{ function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, { role: "tool", content: "Recorded time." });
  }
  assert.deepEqual(await callsFor("", messages), []);
});

test("PDF fixture writes a self-contained page with exact cross-reference and stream lengths", async () => {
  const [call] = await callsFor("fixture pdf");
  assert.equal(call.name, "write");
  assert.equal(call.args.path, "sample.pdf");
  const pdf = call.args.content;
  assert.match(pdf, /^%PDF-1.4\n/);
  assert.match(pdf, /\/Type \/Page .*\/MediaBox \[0 0 612 792\]/);
  assert.match(pdf, /Saved PDF fixture/);
  const xref = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(pdf)[1]);
  assert.equal(pdf.slice(xref, xref + 4), "xref");
  const offsets = [...pdf.matchAll(/^(\d{10}) 00000 n $/gm)].map(match => Number(match[1]));
  assert.equal(offsets.length, 5);
  for (const [index, offset] of offsets.entries()) assert.ok(pdf.slice(offset).startsWith(`${index + 1} 0 obj\n`));
  const stream = /\/Length (\d+) >>\nstream\n([\s\S]*?)endstream/.exec(pdf);
  assert.equal(Buffer.byteLength(stream[2]), Number(stream[1]));
  assert.deepEqual(await callsFor("", [{ role: "user", content: "fixture pdf" }, { role: "tool", content: "Saved sample.pdf" }]), []);
});

test("video uses a real paced ffmpeg render with an explicit 180-frame total", async () => {
  const calls = await callsFor("fixture video");
  assert.equal(calls.length, 1); assert.equal(calls[0].name, "bash");
  assert.equal(calls[0].args.command, videoCommand());
  assert.match(calls[0].args.command, /-re .*testsrc=duration=6:size=320x240:rate=30/);
  assert.match(calls[0].args.command, /-frames:v 180 .*libx264 .*yuv420p .*progress pipe:1 out\.mp4$/);
  assert.match(calls[0].args.command, /-g 30 -bf 0 -movflags frag_keyframe\+empty_moov\+default_base_moof -flush_packets 1/);
});

test("regular MP4 remains a separate incomplete-file case", async () => {
  const [call] = await callsFor("fixture regular-video");
  assert.equal(call.args.command, videoCommand(false, true));
  assert.doesNotMatch(call.args.command, /movflags/);
  assert.match(call.args.command, /regular\.mp4$/);
});

test("sequence declares one numbered output and writes three differently named images", async () => {
  const [call] = await callsFor("fixture sequence");
  assert.equal(call.args.command, sequenceCommand());
  assert.match(call.args.command, /photo\{i\}\.png/);
  assert.match(call.args.command, /frames\/frame%04d\.png$/);
});

test("progress replays versioned captured logs through recognized command names", async () => {
  const calls = await callsFor("fixture progress");
  assert.equal(calls.length, 2);
  assert.match(calls[0].args.command, /remotion\(\).*python3 -c/s);
  assert.match(calls[0].args.command, /On version: 4\.0\.391/);
  assert.match(calls[0].args.command, /\nremotion render index\.jsx Sample progress\.mp4$/);
  assert.match(calls[1].args.command, /Manim Community v0\.19\.0/);
  assert.match(calls[1].args.command, /\nmanim render -ql scene\.py Sample$/);
});

test("ProRes scenario produces a MOV without changing the video scenario", async () => {
  const [call] = await callsFor("fixture prores");
  assert.equal(call.args.command, videoCommand(true));
  assert.match(call.args.command, /prores_ks.*unsupported\.mov$/);
});

test("colors includes a hex-option ask question", async () => {
  const [call] = await callsFor("fixture colors");
  assert.equal(call.name, "ask");
  assert.deepEqual(call.args.questions[0].options.map(option => option.label), ["#2B72E5", "#197f8680"]);
  assert.match(call.args.questions[0].question, /#2B72E5/);
});
test("cfg-save requests one guarded setting write and stops after its result", async () => {
  const [call] = await callsFor("fixture cfg-save");
  assert.deepEqual(call, { name: "write", args: { path: "cfg://compaction/enabled/save", content: "false" } });
  const messages = [
    { role: "user", content: "fixture cfg-save" },
    { role: "assistant", tool_calls: [{ function: { name: "write", arguments: JSON.stringify(call.args) } }] },
    { role: "tool", content: "Denied." },
  ];
  assert.deepEqual(await callsFor("", messages), []);
});


test("plan review writes the plan, proposes it once, then stops after omp answers", async () => {
  const prompt = "fixture plan-review";
  const [write] = await callsFor(prompt);
  assert.equal(write.name, "write");
  assert.equal(write.args.path, "local://tour-plan.md");
  assert.doesNotMatch(write.args.content, /fixture\s+plan-review/i, "the plan must not restart the fixture when omp sends it back");
  const turn = [{ role: "user", content: prompt }, { role: "assistant", tool_calls: [{ function: { name: "write", arguments: JSON.stringify(write.args) } }] }, { role: "tool", content: "Wrote the plan." }];
  const [propose] = await callsFor("", turn);
  assert.deepEqual(propose, { name: "write", args: { path: "xd://propose", content: "tour" } });
  const answered = [...turn, { role: "assistant", tool_calls: [{ function: { name: "write", arguments: JSON.stringify(propose.args) } }] }, { role: "tool", content: "Plan approved." }];
  const done = await replyFor("", answered);
  assert.deepEqual(done.calls, []);
  assert.equal(done.finishReason, "stop");
  assert.match(done.content, /plan review closed/);

  const omp191 = await replyFor("", turn, { tools: [{ type: "function", function: { name: "bash" } }] });
  assert.deepEqual(omp191.calls, [{ name: "bash", args: { command: "propose tour" } }]);
  const done191 = await replyFor("", [...turn, { role: "assistant", tool_calls: [{ function: { name: "bash", arguments: JSON.stringify({ command: "propose tour" }) } }] }, { role: "tool", content: "Plan approved." }], { tools: [{ type: "function", function: { name: "bash" } }] });
  assert.deepEqual(done191.calls, []);
  assert.equal(done191.finishReason, "stop");

  const topLevel = await replyFor("", turn, { tools: [{ type: "function", function: { name: "propose" } }] });
  assert.deepEqual(topLevel.calls, [{ name: "propose", args: { title: "tour" } }]);

  // omp 19.0.x exposes `bash` in plan mode and sends its plan-mode reminder (plan-mode-active.md:7, with
  // `{{writeToolName}}` rendered as `write`) as a user message to OpenAI-compatible providers it does not know.
  const legacyTurn = [
    { role: "user", content: "Implementing: write the plan `<slug>`/title, plain text, to `xd://propose` with `write`; `<slug>` MUST match `local://<slug>-plan.md`, allowed characters: letters, numbers, underscores, hyphens. User then selects an execution option; full write access restored." },
    ...turn,
  ];
  const legacyWithBash = await replyFor("", legacyTurn, { tools: [{ type: "function", function: { name: "bash" } }, { type: "function", function: { name: "write" } }] });
  assert.deepEqual(legacyWithBash.calls, [{ name: "write", args: { path: "xd://propose", content: "tour" } }]);
});

test("ask fixtures send an HTML form when omp's ask tool takes one", async () => {
  const tools = [{ type: "function", function: { name: "ask", parameters: { type: "object", properties: { html: { type: "string" } } } } }];
  const ask = async prompt => {
    const root = await mkdtemp(join(tmpdir(), "vomp-form-fixture-")); roots.push(root);
    const server = await startFixture({ root, port: 0, durationMs: 0 });
    try {
      const text = await (await fetch(`${server.baseUrl}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: prompt }], tools }) })).text();
      const args = text.split("\n").filter(line => line.startsWith("data: {")).flatMap(line => JSON.parse(line.slice(6)).choices[0]?.delta.tool_calls ?? []).map(call => call.function.arguments ?? "").join("");
      return JSON.parse(args);
    } finally { await server.close(); }
  };
  assert.equal((await ask("fixture colors")).html, COLOR_FORM);
  const form = (await ask("fixture form")).html;
  assert.equal(form, RELEASE_FORM);
  assert.match(form, /name="channel" value="stable" checked> Stable/);
  for (const control of ['type="radio"', 'type="checkbox"', 'type="text"', "<select"]) assert.ok(form.includes(control), control);
  assert.equal((await ask("fixture form-context")).html, FORM_CONTEXT_FORM);
  assert.equal((await ask("fixture booldeck")).html, BOOLDECK_FORM);
  const [legacyDeck] = await callsFor("fixture booldeck");
  assert.equal(legacyDeck.name, "ask");
  assert.equal(legacyDeck.args.questions[0].id, "cache");
});

test("helper requests one fixture-backed helper with a deterministic reply", async () => {
  const [call] = await callsFor("fixture helper");
  assert.equal(call.name, "task");
  assert.equal(call.args.tasks.length, 1);
  assert.equal(call.args.tasks[0].model, undefined);
  assert.match(call.args.tasks[0].task, /fixture helper-reply/);
});

test("complete Office variants keep a valid package for tour startup", async () => {
  const [call] = await callsFor("fixture docx complete");
  assert.match(call.args.command, /if False else package\(3\)/);
  assert.match(call.args.command, /complete save/);
  const [normal] = await callsFor("fixture docx");
  assert.match(normal.args.command, /if True else package\(3\)/);
  assert.match(normal.args.command, /truncated save/);
});

test("replaying HTML uses the latest turn when deciding whether to write the page", async () => {
  const calls = await callsFor("", [
    { role: "user", content: "fixture html" },
    { role: "assistant", tool_calls: [{ function: { name: "write", arguments: JSON.stringify({ path: "page.html" }) } }] },
    { role: "tool", content: "Saved" },
    { role: "user", content: "fixture html" },
    { role: "assistant", tool_calls: [{ function: { name: "write", arguments: JSON.stringify({ path: "style.css" }) } }] },
    { role: "tool", content: "Saved" },
  ]);
  assert.deepEqual(calls.map(call => call.args.path), ["page.html"]);
});

test("resuming the fixture retains configuration edited during the tour", async () => {
  const root = await mkdtemp(join(tmpdir(), "vomp-resume-fixture-")); roots.push(root);
  const first = await startFixture({ root, port: 0 });
  const port = Number(new URL(first.baseUrl).port);
  await first.close();
  const file = join(root, "home", ".omp", "agent", "config.yml");
  await writeFile(file, "retained scratch configuration");
  const resumed = await startFixture({ root, port, initializeProfile: false });
  try {
    assert.equal(await readFile(file, "utf8"), "retained scratch configuration");
    assert.equal(resumed.baseUrl, first.baseUrl);
  } finally { await resumed.close(); }
});

test("process fixture starts a ready supervised process and keeps the session open for its exit", async () => {
  const [start] = await callsFor("fixture process");
  assert.equal(start.name, "bash");
  assert.equal(start.args.name, "tour-process");
  assert.deepEqual(start.args.ready, { log: "tour process ready" });
  assert.match(start.args.command, /raise SystemExit\(1\)/);
  const [record] = await callsFor("", [
    { role: "user", content: "fixture process" },
    { role: "assistant", tool_calls: [{ function: { name: "bash", arguments: JSON.stringify(start.args) } }] },
    { role: "tool", content: "Process ready" },
  ]);
  assert.match(record.args.command, /time\.sleep\(2\)/);
  const done = await callsFor("", [
    { role: "user", content: "fixture process" },
    { role: "assistant", tool_calls: [{ function: { name: "bash", arguments: "{}" } }, { function: { name: "bash", arguments: "{}" } }] },
    { role: "tool", content: "Completed" },
  ]);
  assert.deepEqual(done, []);
});

test("bash trace fixture runs each output shape once and finishes after their results", async () => {
  const calls = await callsFor("fixture bash-trace");
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.name === "bash" && call.args.timeout >= 60));
  const followUp = await callsFor("", [
    { role: "user", content: "fixture bash-trace" },
    { role: "assistant", tool_calls: calls.map((call, index) => ({ id: `trace-${index}`, function: { name: call.name, arguments: JSON.stringify(call.args) } })) },
    { role: "tool", content: "Trace fixture output." },
  ]);
  assert.deepEqual(followUp, []);
});

test("bash visualization keeps both leading cd separators, records non-UTF-8 bytes and runs a replayable script", async () => {
  const calls = await callsFor("fixture bash-visualization");
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.name === "bash"));
  assert.match(calls[0].args.command, /^cd \/ && VALUE="café";/);
  assert.match(calls[1].args.command, /^cd \/; VALUE=\$'café\\n\\xff';/);
  assert.match(calls[2].args.command, /if \[ "\$COUNT" -gt 2 \]; then .*false \| true; for i in 1 2 3;/);
});

test("grep patterns writes local samples before searches and includes single-file and empty results", async () => {
  const messages = [{ role: "user", content: "fixture grep-patterns" }];
  const writes = await callsFor("", messages);
  assert.deepEqual(writes.map(call => [call.name, call.args.path]), [["write", "Search samples/alpha.txt"], ["write", "Search samples/beta.txt"]]);
  messages.push({ role: "assistant", tool_calls: writes.map(call => ({ function: { name: call.name, arguments: JSON.stringify(call.args) } })) }, { role: "tool", content: "Saved both files." });
  const calls = await callsFor("", messages);
  assert.deepEqual(calls.map(call => [call.name, call.args.path]), [["grep", "Search samples"], ["grep", "Search samples/alpha.txt"], ["grep", "Search samples"]]);
  assert.equal(calls[0].args.pattern, "^(alpha|beta)[0-9]{2,3}\\s+(ready|waiting)$");
  const matches = call => writes.filter(write => call.args.path === "Search samples" || call.args.path === write.args.path).flatMap(write => write.args.content.split("\n").filter(line => new RegExp(call.args.pattern).test(line)));
  assert.deepEqual(calls.map(matches), [["alpha12 ready", "beta345 waiting"], ["alpha12 ready", "alpha7 waiting"], []]);
  messages.push({ role: "assistant", tool_calls: calls.map(call => ({ function: { name: call.name, arguments: JSON.stringify(call.args) } })) }, { role: "tool", content: "Searches finished." });
  assert.deepEqual(await callsFor("", messages), []);
  assert.deepEqual(await callsFor("", [...messages, { role: "user", content: "fixture grep-patterns" }]), writes);
});

test("bigmedia writes four large local files in a spaced folder and lists bare file names after its result", async () => {
  const calls = await callsFor("fixture bigmedia");
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.name, "bash");
  assert.equal(call.args.timeout, 180);
  assert.equal(call.args.command, bigMediaCommand());
  for (const name of ["'Large video.mp4'", "open('Large image.png', 'wb')", "open('Large document.pdf', 'wb')", "open('Large notes.txt', 'w')"]) assert.ok(call.args.command.includes(name), name);
  assert.match(call.args.command, /^mkdir -p 'Large Media Files' && cd 'Large Media Files' && ffmpeg .*-c:v libx264 .*&& python3 - <<'PY'\n[\s\S]*\nPY$/);
  const followUp = await replyFor("", [
    { role: "user", content: "fixture bigmedia" },
    { role: "assistant", tool_calls: [{ id: "bigmedia-0", function: { name: call.name, arguments: JSON.stringify(call.args) } }] },
    { role: "tool", content: "Created Large video.mp4, Large image.png, Large document.pdf and Large notes.txt in Large Media Files/." },
  ]);
  assert.deepEqual(followUp.calls, []);
  assert.equal(followUp.finishReason, "stop");
  assert.equal(followUp.content, "Created the files in `Large Media Files/`:\n\n- `Large video.mp4`\n- `Large image.png`\n- `Large document.pdf`\n- `Large notes.txt`");
});
test("many-files verifies the background completion marker before replying", async () => {
  const calls = await callsFor("fixture many-files");
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.name, "bash");
  assert.equal(call.args.async, true);
  assert.ok(call.args.timeout >= 120);
  assert.equal(call.args.command, manyFilesCommand());
  assert.match(call.args.command, /range\(0, 2200, 110\)/);
  assert.match(call.args.command, /path\.resolve\(\), flush=True/);
  assert.match(call.args.command, /https:\/\/example\.com\/tour\/one/);
  assert.match(call.args.command, /https:\/\/example\.org\/tour\/two/);
  assert.match(call.args.command, /preview\.svg/);
  assert.match(call.args.command, /marker\.write_text\('complete'\)/);

  const messages = [
    { role: "user", content: "fixture many-files" },
    { role: "assistant", tool_calls: [{ id: "many-files-bash", function: { name: call.name, arguments: JSON.stringify(call.args) } }] },
    { role: "tool", content: "Background job started." },
  ];
  const failed = await replyFor("", messages);
  assert.deepEqual(failed.calls, []);
  assert.equal(failed.finishReason, "stop");
  assert.match(failed.content, /did not complete/);

  const completed = await replyFor("", messages, {
    setup: async root => {
      const folder = join(root, "chats", "many-files");
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, ".many-files-complete"), "complete");
    },
  });
  assert.deepEqual(completed.calls, []);
  assert.equal(completed.finishReason, "stop");
  assert.match(completed.content, /finished/);
});

test("bigmedia stops without claiming creation when the tool fails or its output is unconfirmed", async () => {
  const created = "Created Large video.mp4, Large image.png, Large document.pdf and Large notes.txt in Large Media Files/.";
  for (const result of [
    { content: "Error: ffmpeg failed with exit code 1" },
    { content: "Created Large video.mp4." },
    { content: `${created}\nCommand exited with exit code 1` },
    { content: created, isError: true },
  ]) {
    const reply = await replyFor("", [
      { role: "user", content: "fixture bigmedia" },
      { role: "tool", ...result },
    ]);
    assert.deepEqual(reply.calls, []);
    assert.equal(reply.finishReason, "stop");
    assert.equal(reply.content, "The fixture tool result did not confirm that all four files were created. Check the tool result before opening the samples.");
    assert.doesNotMatch(reply.content, /`Large (?:Media Files\/|video\.mp4|image\.png|document\.pdf|notes\.txt)`/);
  }
});

test("link writes a PNG in a spaced folder and replies with angle-bracket and dot-relative Markdown links", async () => {
  const [call] = await callsFor("fixture link");
  assert.equal(call.name, "bash");
  assert.equal(call.args.timeout, 30);
  assert.match(call.args.command, /folder = Path\('Client Ads'\).*folder\.mkdir.*240, 160, 8, 2.*08-card\.png.*Path\('notes\.md'\)\.write_text/s);
  assert.ok(call.args.command.includes("png = b'\\x89PNG\\r\\n\\x1a\\n'"));
  const followUp = await replyFor("", [
    { role: "user", content: "fixture link" },
    { role: "assistant", tool_calls: [{ id: "link-0", function: { name: call.name, arguments: JSON.stringify(call.args) } }] },
    { role: "tool", content: "Created Client Ads/08-card.png and notes.md." },
  ]);
  assert.deepEqual(followUp.calls, []);
  assert.equal(followUp.finishReason, "stop");
  assert.equal(followUp.content, "[View the revised card](<Client Ads/08-card.png>)\n\n[notes](./notes.md)");
});

test("link does not offer file links when creation failed or was not confirmed", async () => {
  for (const result of [
    { content: "Error: Python failed with exit code 1" },
    { content: "Created Client Ads/08-card.png." },
    { content: "Created Client Ads/08-card.png and notes.md.", isError: true },
  ]) {
    const reply = await replyFor("", [
      { role: "user", content: "fixture link" },
      { role: "tool", ...result },
    ]);
    assert.deepEqual(reply.calls, []);
    assert.equal(reply.finishReason, "stop");
    assert.equal(reply.content, "The fixture tool result did not confirm that the reply-link files were created. Check the tool result before opening the samples.");
  }
});

test("a second video render flips the test pattern while replacing the same path", async () => {
  const [call] = await callsFor("", [
    { role: "user", content: "fixture video" },
    { role: "assistant", content: "Rendered." },
    { role: "user", content: "fixture video" },
  ]);
  assert.equal(call.args.command, videoCommand(false, false, true));
  assert.match(call.args.command, /-vf hflip/);
  assert.match(call.args.command, /out\.mp4$/);
});

test("cache replies report an uncached first send and a cached second send", async () => {
  const root = await mkdtemp(join(tmpdir(), "vomp-cache-fixture-")); roots.push(root);
  const server = await startFixture({ root, port: 0, durationMs: 0 });
  try {
    const messages = [{ role: "user", content: "fixture cache" }];
    for (const cachedTokens of [0, 10000]) {
      const response = await fetch(`${server.baseUrl}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "cache", messages }) });
      const frames = (await response.text()).split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
      const usage = frames.find(frame => frame.usage).usage;
      assert.equal(usage.prompt_tokens_details.cached_tokens, cachedTokens);
      assert.equal(usage.prompt_tokens, 12000);
      assert.ok(frames.some(frame => frame.choices.some(choice => choice.finish_reason === "stop")));
      messages.push({ role: "assistant", content: "Received." }, { role: "user", content: "fixture cache" });
    }
  } finally { await server.close(); }
});

test("helper replies stream multiple content chunks before completion", async () => {
  const root = await mkdtemp(join(tmpdir(), "vomp-helper-fixture-")); roots.push(root);
  const server = await startFixture({ root, port: 0, durationMs: 0 });
  try {
    const response = await fetch(`${server.baseUrl}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "fixture helper-reply" }] }) });
    const frames = (await response.text()).split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
    assert.ok(frames.filter(frame => frame.choices[0].delta.content).length > 3);
    assert.equal(frames.at(-1).choices[0].finish_reason, "stop");
  } finally { await server.close(); }
});

test("helper waits again after an idle wait and stops only after its reply arrives", async () => {
  const messages = [
    { role: "user", content: "fixture helper" },
    { role: "assistant", tool_calls: [{ function: { name: "task", arguments: "{}" } }, { function: { name: "wait", arguments: "{}" } }] },
    { role: "tool", content: "[Uneventful result elided]" },
  ];
  assert.deepEqual((await callsFor("", messages)).map(call => call.name), ["wait"]);
  messages.push({ role: "assistant", tool_calls: [{ function: { name: "wait", arguments: "{}" } }] }, { role: "tool", content: "The helper checked the sample. Completed." });
  assert.deepEqual(await callsFor("", messages), []);
});

test("steps requests one helper whose steps each get the fixed helper reply", async () => {
  const [call] = await callsFor("fixture steps");
  assert.equal(call.name, "task");
  assert.equal(call.args.tasks[0].name, "TourHelper");
  assert.equal(call.args.tasks[0].task, undefined);
  assert.equal(call.args.tasks[0].steps.length, 2);
  for (const step of call.args.tasks[0].steps) assert.match(step, /fixture helper-reply/);
});

test("collab continue notice receives a clear resumed reply", async () => {
  const result = await replyFor("", [
    { role: "user", content: "fixture helper-work" },
    { role: "assistant", content: "I will prepare the helper-work fixture." },
    { role: "user", content: "<system-notice> Continue. MUST resume most recent intent; complete unfinished work." },
  ]);
  assert.deepEqual(result.calls, []);
  assert.equal(result.finishReason, "stop");
  assert.match(result.content, /Continued from the stopped reply/);
});
