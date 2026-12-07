// Release tour for visual-omp 0.8.14 (omp 19.4.5 through 19.4.8 support):
// 1. Background job (wait) snapshot retry lines, immediate retries and completed-job suppression
// 2. Collab turn resume via chat header menu Continue when input.continueShortcuts is empty
// 3. omp 19.4.7-19.4.8 slash commands (/cd alias, updated /loop), Settings > About version report and test-backed coverage notes

const text = value => value ? [{ type: "text", text: value }] : [];

const retryWaitTools = [
  {
    name: "wait",
    args: { poll: ["task_retry_backoff", "task_retry_now", "task_done_ignored"] },
    result: {
      content: text("2 running, 1 completed"),
      details: {
        jobs: [
          {
            id: "task_retry_backoff",
            type: "task",
            status: "running",
            intent: "Verifying release bundle",
            label: "task_retry_backoff",
            durationMs: 12_400,
            retry: {
              attempt: 2,
              maxAttempts: 5,
              remainingMs: 4200,
              errorMessage: "rate limit 429",
            },
          },
          {
            id: "task_retry_now",
            type: "task",
            status: "running",
            intent: "Checking test fixtures",
            label: "task_retry_now",
            durationMs: 3100,
            retry: {
              attempt: 1,
              maxAttempts: 3,
              remainingMs: 0,
              errorMessage: "",
            },
          },
          {
            id: "task_done_ignored",
            type: "task",
            status: "completed",
            intent: "Preparing checksum list",
            label: "task_done_ignored",
            durationMs: 1800,
            resultText: "Checksums ready",
            retry: {
              attempt: 1,
              maxAttempts: 3,
              remainingMs: 1000,
              errorMessage: "ignored when completed",
            },
          },
        ],
      },
    },
  },
];

export default {
  version: "0.8.14",
  config: { input: { continueShortcuts: [] } },
  updateFixture: { ompUpdate: false },
  models: [
    { id: "second", name: "Second fixture", reasoning: false },
  ],
  chats: [
    {
      id: "wait-job-retries",
      title: "01 Background job retry status",
      pane: "files",
      recordedTools: retryWaitTools,
      prompts: [[
        "fixture notes",
        "Check omp 19.4.7+ background job retry status lines on expanded wait tool cards (the wait duration is the remaining time reported in the job snapshot).",
        "",
        "1. Expand the `wait` card below.",
        "2. Confirm `Verifying release bundle` shows warning text `retrying 2/5 in 4.2s: rate limit 429`.",
        "3. Confirm `Checking test fixtures` shows warning text `retrying 1/3` with no wait duration or trailing colon.",
        "4. Confirm the completed `Preparing checksum list` row does not display a retry line.",
      ].join("\n")],
    },
    {
      id: "continue-resume",
      title: "02 Continue with empty shortcuts",
      pane: "files",
      setup: "printf '# Release 0.8.14 Continue check\\n\\nThis tour configures input.continueShortcuts: [] in omp config.yml.\\n' > continue-checks.md",
      files: ["continue-checks.md"],
      prompts: [[
        "fixture notes",
        "Check omp 19.4.8 collab resume in Continue when `input.continueShortcuts` is empty (run this tour with an omp 19.4.8 binary via --omp if PATH omp is older).",
        "",
        "1. Send `fixture helper-work` to start a live bash run in this chat.",
        "2. Click **Stop** while the bash step is running so the turn ends interrupted.",
        "3. Open the **chat header menu** (`...`) and select **Continue**.",
        "4. Confirm the turn resumes through omp's collab `{ t: \"resume\" }` frame and finishes without adding a literal `.` user message to the transcript, even though `input.continueShortcuts` is empty in this tour's `config.yml`.",
        "5. Empty-session resume error recovery, `< 19.4.8` shortcut-text fallback, and omp 19.4.5+ `/tree` switching from **Branches** to **All** for an entry omitted from **Branches** are verified by `client.test.ts`, `session.test.ts`, `native-extension.test.ts`, `navigate-tsp.test.ts` and `retire.live.test.ts`.",
      ].join("\n")],
    },
    {
      id: "commands-and-omp-19-4-8",
      title: "03 Slash commands and omp 19.4.8",
      pane: "files",
      setup: "printf '# Release 0.8.14\\n\\nVerified against omp 19.4.8.\\n' > notes.md",
      files: ["notes.md"],
      prompts: [[
        "fixture notes",
        "Check omp 19.4.7 and 19.4.8 slash command completion and Settings > About version reporting (run this tour with an omp 19.4.8 binary via --omp if PATH omp is older).",
        "",
        "1. Type `/` in the composer and confirm `/cd` appears as a `/move` alias (`19.4.7+`) and `/loop` describes one-time steering while a loop runs, `/loop <prompt>` to replace its prompt and a bare `/loop` to disable it (`19.4.7+`).",
        "2. Open **Settings > About** and confirm the selected `omp 19.4.8` version is displayed. Because this tour's `ompUpdate: false` fixture always reports already up to date, the `19.4.8` support ceiling itself is verified by `src/shared/ompUpdates.test.ts`.",
        "3. Test-backed checks not triggered from this fixture composer: TSP startup changelog cards (`newspaper` icon and muted `meta` subtitle, disabled by fixture startup settings), TSP `/resume` unfolded fork trees (`omp.picker.sessions` with `family` actions, since bare `/resume` in the composer opens chat search), main-process stylesheet (`s`) ignoring and unadvertised `el` fallbacks, and helper job transcript rotation resets are verified by `NodeView.test.ts`, `OmpScreen.test.ts`, `session.test.ts` and `helperJobs.test.ts` (`col.count` is typed in `src/shared/tsp.ts` and is not rendered).",
      ].join("\n")],
    },
  ],
};
