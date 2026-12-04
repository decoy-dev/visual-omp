// Release tour for visual-omp 0.8.13 (omp 19.4.2 through 19.4.4 support):
// 1. Structured UserMessage.richText chips, Copy alignment and Find in chat masking
// 2. Bash details.outputIncomplete warnings on collapsed rows, expanded headers and nested tool commands
// 3. omp 19.4.2-19.4.4 slash commands (/sampling, /secrets, /model [model], /switch :speed, /slow [on|off], /session unpin), read-only reports and Settings > About

const text = value => value ? [{ type: "text", text: value }] : [];

const richTextRecordedPrompts = [
  {
    content: "raw_masked_sentinel_999 $$IMG4$$ sk_live_hidden_tour",
    richText: [
      "Deploy with ",
      { type: "secret", id: "stripe_key", n: 1 },
      " and ",
      { type: "secret", id: "ephemeral_internal_id", n: 2, ephemeral: true, ref: "sk_live_hidden_tour" },
      " using ",
      { type: "image", n: 1, ref: 4, dims: { w: 1280, h: 720 } },
      " ",
      { type: "video", n: 1, dims: { w: 1920, h: 1080 } },
      " ",
      { type: "model", name: "Claude Opus", selector: "anthropic/claude-opus" },
      " ",
      { type: "skill", name: "deploy" },
      " ",
      { type: "mention", url: "https://example.com/docs", category: "web", label: "   ", fallbackLabel: "Fallback Docs" },
      " and ",
      { type: "paste", n: 1, content: ["outer ", { type: "paste", n: 2, content: "nested pasted note" }] },
    ],
    reply: "Structured user prompt fixture ready. Check the rendered chips above, test Copy message, and press Cmd+F (Ctrl+F on Windows) to verify Find in chat alignment.",
  },
];

const longIncompleteOutput = [
  ...Array.from({ length: 16 }, (_, index) => `build step ${index + 1}: ok`),
  "[output incomplete: the shell stopped delivering output before the command finished, later output was lost; exit code 0 is still the command's own]",
].join("\n");

const incompleteBashTools = [
  {
    name: "bash",
    args: { i: "Building production bundles", command: "npm run build" },
    result: {
      content: text(longIncompleteOutput),
      details: { exitCode: 0, wallTimeMs: 4200, outputIncomplete: true },
    },
  },
  {
    name: "bash",
    args: { i: "Running unit tests", command: "npm test" },
    result: {
      content: text("FAIL src/example.test.ts\n[output incomplete: the shell stopped delivering output before the command finished, later output was lost; exit code 1 is still the command's own]"),
      details: { exitCode: 1, wallTimeMs: 1850, outputIncomplete: true },
    },
  },
  {
    name: "bash",
    args: { i: "Searching source markers", command: "grep --pattern outputIncomplete --path src" },
    result: {
      content: text("src/renderer/src/tool-render/tools/bash.tsx:67: const outputIncomplete = details?.outputIncomplete === true;\n[output incomplete: the shell stopped delivering output before the command finished, later output was lost; exit code 0 is still the command's own]"),
      details: {
        exitCode: 0,
        wallTimeMs: 320,
        outputIncomplete: true,
        toolCommands: [
          {
            tool: "grep",
            mode: "execute",
            exitCode: 0,
            args: { pattern: "outputIncomplete", path: "src" },
            inner: { matches: 1, files: 1 },
          },
        ],
      },
    },
  },
];

const richTextChecksSetup = [
  "cat <<'EOF' > rich-text-checks.md",
  "# Chat 01 structured user prompt checks",
  "",
  "This file stays outside the transcript so Find in chat matches only the recorded user prompt.",
  "",
  "## 1. Visual chips in the recorded user prompt",
  "- Named secret: `@s:stripe_key`",
  "- Ephemeral secret: `Secret #2` (no internal id or token value shown)",
  "- Media chips: `Image #4` (hover shows `1280x720`) and `Video #1` (hover shows `1920x1080`)",
  "- Model, skill and mention chips: `^Claude Opus`, `/skill:deploy`, and `Fallback Docs` (hover shows `https://example.com/docs`)",
  "- Expanded nested paste text: `outer nested pasted note`",
  "",
  "## 2. Copy message check",
  "Hover the recorded user prompt, click Copy message, and paste into the composer.",
  "- Expected clipboard text includes `@s:stripe_key`, `Secret #2`, `Image #4`, `Video #1`, `^Claude Opus`, `/skill:deploy`, `Fallback Docs`, and `outer nested pasted note`.",
  "- Must NOT contain: `raw_masked_sentinel_999`, `$$IMG4$$`, `ephemeral_internal_id`, or `sk_live_hidden_tour`.",
  "",
  "## 3. Find in chat checks (Cmd+F / Ctrl+F, Prompts scope)",
  "- Positive searches (each should match 1 prompt: the recorded user bubble):",
  "  - `Secret #2`",
  "  - `Fallback Docs`",
  "  - `nested pasted note`",
  "- Negative searches (each must return 0 matches):",
  "  - `raw_masked_sentinel_999`",
  "  - `$$IMG4$$`",
  "  - `ephemeral_internal_id`",
  "  - `sk_live_hidden_tour`",
  "EOF",
].join("\n");

export default {
  version: "0.8.13",
  config: { display: { shellVisualization: true } },
  updateFixture: { ompUpdate: false },
  models: [
    { id: "second", name: "Second fixture", reasoning: false },
  ],
  chats: [
    {
      id: "structured-rich-text",
      title: "01 Structured prompts, Copy and Find",
      pane: "files",
      setup: richTextChecksSetup,
      files: ["rich-text-checks.md"],
      recordedPrompts: richTextRecordedPrompts,
      prompts: [[
        "fixture notes",
        "Check structured user prompt chips, clipboard Copy alignment and Find in chat masking.",
        "",
        "1. Open `rich-text-checks.md` in the Files pane on the right for the exact expected chips, Copy output and Find search strings (kept out of this message so Find tests only the recorded user bubble below).",
        "2. Inspect the recorded user bubble below, click Copy message and paste into the composer, then run the positive and negative Prompts searches in Find (`Cmd+F` / `Ctrl+F`).",
      ].join("\n")],
    },
    {
      id: "incomplete-bash-output",
      title: "02 Incomplete bash output warnings",
      pane: "files",
      recordedTools: incompleteBashTools,
      prompts: [[
        "fixture notes",
        "Check omp 19.4.3+ `details.outputIncomplete` warnings on collapsed bash rows, expanded bash headers and nested tool commands.",
        "",
        "1. Before expanding anything below, confirm the first collapsed bash row reads `Ran npm run build (output incomplete)` and the second reads `npm test failed with exit code 1 (output incomplete)`.",
        "2. Expand the first bash card (`npm run build`). Confirm the amber `Output incomplete` badge appears in the metadata row beside `Exit 0` even while the 17-line output stays collapsed behind `Show 5 more lines`.",
        "3. Expand the third bash card (`grep --pattern outputIncomplete --path src`). Confirm the `Output incomplete` badge still appears alongside the nested `grep` renderer even though outer bash text is suppressed.",
      ].join("\n")],
    },
    {
      id: "commands-and-omp-19-4-4",
      title: "03 Slash commands and omp 19.4.4",
      pane: "files",
      setup: "printf '# Release 0.8.13\\n\\nVerified against omp 19.4.4.\\n' > notes.md",
      files: ["notes.md"],
      prompts: [[
        "fixture notes",
        "Check omp 19.4.2 through 19.4.4 slash command completion, read-only reports and Settings > About (run this tour with an omp 19.4.4 binary via --omp if PATH omp is older).",
        "",
        "1. Type `/` in the composer and confirm `/sampling` (subcommands `temperature`, `top_p`, `top_k`), `/secrets` (`list`, `add`, `rm`), `/model [model]`, `/switch` (mentioning `:speed`), `/slow [on|off]` (no `status` subcommand) and `/session unpin` appear.",
        "2. Send `/sampling`, then `/sampling temperature 0.2`, then `/sampling temperature default` to verify live session sampling overrides.",
        "3. Send `/dirs` and `/secrets list` to confirm both read-only report overlays appear as Result rows without opening the omp screen.",
        "4. Open Settings > About and confirm omp 19.4.4 is reported cleanly with no app-update requirement. Usage & limits provider names (`OpenCode Console`, `Umans AI`, `MiniMax CN`) and TSP hovercard/status-mark report guards are covered by `planUsage.test.ts` and `command-panels.test.ts`.",
      ].join("\n")],
    },
  ],
};
