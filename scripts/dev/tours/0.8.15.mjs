// Release tour for visual-omp 0.8.15 (omp 19.4.9 through 19.4.11 support):
// 1. Ask tool result images on both question-list and HTML-form cards, opening in the in-app zoom viewer
// 2. Published omp 19.4.10+ foreground `cmd &` child jobs via `details.backgroundJobs` in Tasks
// 3. omp 19.4.9-19.4.11 slash commands (/perf, /debug subcommands, /secrets rm, /branch, /compact, /resume @agy), Settings > About and test-backed coverage notes

const text = value => value ? [{ type: "text", text: value }] : [];

// 32x32 solid teal PNG for verifying ask result thumbnails and in-app zoom viewer without network access.
const SAMPLE_PNG = "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGPgndJBU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAAYepD3nRepOAAAAAElFTkSuQmCC";

const askImageTools = [
  {
    name: "ask",
    args: {
      questions: [
        {
          id: "preview",
          question: "Which build preview matches the release checklist?",
          options: [
            { label: "Teal preview", description: "Matches the current fixture swatch" },
            { label: "Previous build", description: "Keep the earlier styling" },
          ],
          recommended: 0,
        },
      ],
    },
    result: {
      content: [
        { type: "text", text: "Selected: Teal preview" },
        { type: "image", data: SAMPLE_PNG, mimeType: "image/png" },
      ],
      details: {
        results: [
          {
            id: "preview",
            question: "Which build preview matches the release checklist?",
            options: ["Teal preview", "Previous build"],
            selectedOptions: ["Teal preview"],
          },
        ],
      },
    },
  },
  {
    name: "ask",
    args: {
      html: "<form><fieldset><legend>Visual check</legend><label><input type=\"radio\" name=\"verdict\" value=\"Approve\" checked>Approve</label><label><input type=\"radio\" name=\"verdict\" value=\"Hold\">Hold</label></fieldset></form>",
    },
    result: {
      content: [
        { type: "text", text: "Form submitted" },
        { type: "image", data: SAMPLE_PNG, mimeType: "image/png" },
      ],
      details: {
        answers: [
          { name: "verdict", question: "Visual check", answer: "Approve" },
        ],
      },
    },
  },
];

const publishedBackgroundTools = [
  {
    name: "bash",
    args: { command: "npm run dev &\ntail -f app.log &" },
    result: {
      content: text("Background jobs started:\n- bg_1: npm run dev\n- bg_2: tail -f app.log"),
      details: {
        wallTimeNoticeEmitted: false,
        cwd: "/repo/app",
        backgroundJobs: [
          { id: "bg_1", token: 1, label: "npm run dev", pid: 4101, observeOnly: false, streams: true },
          { id: "bg_2", token: 2, label: "tail -f app.log", pid: 4102, observeOnly: false, streams: true },
        ],
      },
    },
  },
  {
    name: "wait",
    args: { poll: ["bg_1"] },
    result: {
      content: text("1 completed"),
      details: {
        jobs: [
          {
            id: "bg_1",
            type: "bash",
            status: "completed",
            label: "npm run dev",
            durationMs: 420,
            resultText: "built ok\nCommand exited with code 0",
          },
        ],
      },
    },
  },
];

export default {
  version: "0.8.15",
  updateFixture: { ompUpdate: false },
  models: [
    { id: "second", name: "Second fixture", reasoning: false },
  ],
  chats: [
    {
      id: "ask-result-images",
      title: "01 Ask result images",
      pane: "files",
      recordedTools: askImageTools,
      prompts: [[
        "fixture notes",
        "Check omp 19.4.11 ask tool result image thumbnails on both question-list and HTML-form cards, plus the in-app zoomable image viewer.",
        "",
        "1. Expand both recorded `ask` cards below (question-list card and `Visual check` form card).",
        "2. Confirm each card displays a teal PNG thumbnail below its answer.",
        "3. Click either thumbnail and confirm it opens in visual-omp's zoomable image viewer with close controls and does not open an external browser tab.",
        "4. Saved `blob:sha256` resolution via `panes:readBlob` and unmount cleanup are covered by `src/renderer/src/tool-render/tools/ask.test.ts`.",
      ].join("\n")],
    },
    {
      id: "published-background-jobs",
      title: "02 Published background bash jobs",
      pane: "tasks",
      recordedTools: publishedBackgroundTools,
      prompts: [[
        "fixture notes",
        "Check omp 19.4.10+ foreground `cmd &` published child jobs (`details.backgroundJobs`) in the Tasks side panel.",
        "",
        "1. Inspect the **Tasks** side panel (open by default) and confirm both published child jobs (`npm run dev` and `tail -f app.log`) appear under Background jobs.",
        "2. Expand `npm run dev` and confirm it shows completed state with `built ok` and exit code `0`, while `tail -f app.log` appears as its own row without inheriting `bg_1`'s output.",
        "3. Live promoted bash updates without `details.output` (`partialResult.content`), reused job ID archiving across `session_exit` and `processStartedAt` restarts, live poll timestamp guards and process-scoped Tasks row keys are covered by `src/renderer/src/features/panes/derive.test.ts` and `src/renderer/src/features/panes/TasksPane.test.ts`.",
      ].join("\n")],
    },
    {
      id: "commands-and-omp-19-4-11",
      title: "03 Slash commands and omp 19.4.11",
      pane: "files",
      setup: "printf '# Release 0.8.15\\n\\nVerified against omp 19.4.11.\\n' > notes.md",
      files: ["notes.md"],
      prompts: [[
        "fixture notes",
        "Check omp 19.4.9 through 19.4.11 slash command completion and Settings > About version reporting (run this tour with an omp 19.4.11 binary via --omp if PATH omp is older).",
        "",
        "1. Type `/` in the composer to confirm `/perf` (`19.4.10+`) appears and `/branch` shows its updated `19.4.9+` description; then type `/perf ` to confirm the `[days]` hint and `/resume ` to confirm `@agy` (`19.4.11+`).",
        "2. Type `/debug ` to confirm the 14 debug subcommands (`19.4.9+`), and type `/secrets ` to confirm `/secrets rm` shows `<name>|#<n>`.",
        "3. Type `/compact ` to confirm `handoff`, `shake`, `smolscan`, `remote`, `snapcompact` and `soft` appear while session-gated `spotlight` stays omitted on this fixture model. Live host `/compact ` completion and Escape dismissal are verified by `src/main/omp/native-composer.test.ts`, `src/renderer/src/chat/composer/ComposerTags.test.tsx` and `src/renderer/src/chat/composer/ComposerCompact.test.tsx`.",
        "4. Open **Settings > About** and confirm the selected `omp 19.4.11` version is displayed. Because this tour's `ompUpdate: false` fixture always reports already up to date, the `19.4.11` support ceiling itself is verified by `src/shared/ompUpdates.test.ts`.",
        "5. Test-backed checks not triggered from this fixture model: skill and MCP `enabledExtensions` precedence and atomic YAML updates (`src/main/features/skills/parse.test.ts`, `src/main/features/mcp/settings.test.ts`), **Google AI Ultra** usage labels (`src/renderer/src/features/extensions/usage/planUsage.test.ts`), `prefs` menu-row editing and `runs: 2` tape-row rendering (`src/renderer/src/features/tsp/OmpScreen.test.ts`), vendored TSP and wire type additions (`TspTapeCommand`, `SessionState.isCompacting` and `isRetrying`, `AgentProgress` bash commands and 14 `omp.*` roles checked by `npm run typecheck`), and `src/main/omp/compat.live.test.ts` (live RPC checks with `OMP_BIN`, plus collab protocol-number comparison against matching source when `OMP_WIRE_SOURCE` is set).",
      ].join("\n")],
    },
  ],
};
