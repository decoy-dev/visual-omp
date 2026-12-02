// Release tour for the upcoming 0.8.12 feature set:
// 1. One-click handoff to a new chat (saved RPC + live /handoff)
// 2. Transcript-aware Find in chat (All, Prompts, Tools, reveal/collapse)
// 3. Scheduled prompts tray, hover preview and close/quit guards
// 4. Focused chat-file diff filter and preferred code editor
// 5. Separate copies (linked git worktrees) list and guarded removal
// 6. omp 19.4.1 support, thinking duration and hover preview checks
import toolCards194 from "./tool-cards-19.4.mjs";

const text = value => value ? [{ type: "text", text: value }] : [];

const diffRepoSetup = [
  "git init -q",
  "git checkout -q -b main",
  "printf 'export const rolloutEnabled = false;\\nexport const version = 1;\\n' > chat-edited.ts",
  "printf 'export const peerChange = false;\\n' > peer-edited.ts",
  "printf '# Release tour repo\\n\\nUnmodified baseline note.\\n' > notes.md",
  "git add chat-edited.ts peer-edited.ts notes.md",
  "git -c user.name=Tour -c user.email=tour@example.invalid commit -q -m 'Initial commit'",
  "printf 'export const rolloutEnabled = true;\\nexport const version = 2;\\n' > chat-edited.ts",
  "printf 'export const peerChange = true;\\n' > peer-edited.ts",
].join(" && ");

const worktreesSetup = [
  "git init -q",
  "git checkout -q -b main",
  "printf 'export const copy = \"main\";\\n' > app.ts",
  "git add app.ts",
  "git -c user.name=Tour -c user.email=tour@example.invalid commit -q -m 'Initial commit'",
  "git worktree add -q -b feat/clean-copy ../separate-copies-clean",
  "git worktree add -q -b feat/dirty-copy ../separate-copies-dirty",
  "printf 'export const dirty = true;\\n' >> ../separate-copies-dirty/app.ts",
  "git worktree add -q -b feat/locked-copy ../separate-copies-locked",
  "git worktree lock --reason 'Keep release snapshot' ../separate-copies-locked",
].join(" && ");

const findRecordedTools = [
  {
    name: "grep",
    args: { pattern: "zebra-token", path: "src" },
    result: {
      content: text("src/rollout.ts:14: const marker = 'zebra-token';\nsrc/rollout.ts:28: export const backup = 'zebra-token';"),
      details: { matches: 2, files: 1 },
    },
  },
  {
    name: "bash",
    args: { i: "Checking rollout markers", command: "echo zebra-token verified" },
    result: {
      content: text("zebra-token verified\nAll checks clean."),
      details: { exitCode: 0 },
    },
  },
];

const diffRecordedTools = [
  {
    name: "edit",
    args: { path: "chat-edited.ts" },
    result: {
      content: text("Updated chat-edited.ts"),
      details: {
        path: "chat-edited.ts",
        diff: [
          "@@ -1,2 +1,2 @@",
          "-export const rolloutEnabled = false;",
          "-export const version = 1;",
          "+export const rolloutEnabled = true;",
          "+export const version = 2;",
        ].join("\n"),
      },
    },
  },
];

export default {
  version: "0.8.12",
  // Keep almost nothing verbatim so short fixture chats always have earlier context to hand off.
  config: { compaction: { keepRecentTokens: 1 }, display: { shellVisualization: true } },
  updateFixture: { ompUpdate: false },
  models: [
    { id: "second", name: "Second fixture", reasoning: false },
  ],
  chats: [
    {
      id: "handoff-new-chat",
      title: "01 Handoff to new chat",
      pane: "files",
      prompts: [
        [
          "fixture notes",
          "Check one-click handoff into a fresh chat from both saved and live states.",
          "",
          "1. Before sending anything here (while this chat is still saved), open the chat header menu (...) or Cmd+K and choose Continue in new chat with handoff. Enter an optional focus note (for example: Focus on rollout checks) and click Start handoff.",
          "2. Confirm a fresh chat opens in the same folder with a timed handoff status row above the composer (offering Cancel), and finishes with an unsent @ file mention staged in the composer ready to review.",
          "3. Return to this chat and send `fixture notes` so omp starts live. Open the composer context ring at the bottom right and check that Continue in new chat disables while omp works and enables when idle.",
          "4. Start a live handoff from the context ring or chat menu. omp streams /handoff for about 8 seconds, exports the committed summary into this chat's artifact folder, and opens a fresh chat with its @ mention ready to send.",
        ].join("\n"),
        "fixture notes\nSecond turn so this chat has prior conversation context ready to hand off immediately.",
      ],
    },
    {
      id: "find-in-chat",
      title: "02 Find in chat",
      pane: "files",
      recordedTools: findRecordedTools,
      prompts: [
        [
          "fixture notes",
          "Check transcript-aware Find in chat across All, Prompts and Tools (canary-prompt marker).",
          "",
          "1. Press Cmd+F (Ctrl+F on Windows/Linux) or choose Chat > Find in Chat to open the floating Find bar.",
          "2. Type `zebra-token`: confirm matches inside the collapsed tool cards automatically expand to reveal each hit, and press Enter / Shift+Enter to step between matches while earlier revealed cards collapse cleanly.",
          "3. Manually collapse a revealed tool card, then press Enter again to confirm jumping back re-opens it.",
          "4. Switch scopes between All, Prompts and Tools: search `canary-prompt` under Prompts (matches only user prompts) and `zebra-token` under Tools (matches only tool cards).",
          "5. Press Escape to close Find. If you also open a Side question (`? fixture notes Quick check`), confirm pressing Escape closes the Side question drawer without hijacking Find in the main chat.",
        ].join("\n"),
      ],
    },
    {
      id: "scheduled-prompts",
      title: "03 Scheduled prompts and close guards",
      pane: "files",
      prompts: [
        [
          "fixture notes",
          "Check pending /schedule prompts in the composer tray, sidebar hover previews, and tab close or quit guards (requires omp 19.4.0+).",
          "",
          "1. Send `fixture notes` to start omp live in this chat.",
          "2. Send `/schedule in 10m fixture notes Scheduled check 1` and `/schedule in 15m fixture notes Scheduled check 2`.",
          "3. Confirm the Scheduled section appears above the composer with due times and an inline Cancel button on each row.",
          "4. Hover over this chat's row in the sidebar to verify the hover preview card lists the pending scheduled prompt count and summary.",
          "5. Click Cancel on one row and verify it disappears cleanly. With one scheduled prompt still pending, try closing this tab (Cmd+W) and quitting (Cmd+Q): confirm both dialogs warn before stopping scheduled prompts, and that Quit does not show 'Always stop working chats when quitting' while scheduled prompts are pending. Cancel both dialogs, then cancel the remaining prompt.",
        ].join("\n"),
      ],
    },
    {
      id: "chat-diff-editor",
      title: "04 Chat diff filter and code editor",
      pane: "diff",
      setup: diffRepoSetup,
      files: ["chat-edited.ts", "peer-edited.ts", "notes.md"],
      recordedTools: diffRecordedTools,
      prompts: [
        [
          "fixture notes",
          "Check the Changes pane This chat vs All changes filter and the preferred Code editor setting.",
          "",
          "1. Look at the Changes side panel: this git repo has uncommitted changes in both `chat-edited.ts` and `peer-edited.ts`, while this chat only edited `chat-edited.ts`.",
          "2. Switch the filter between This chat (shows only `chat-edited.ts`) and All changes (shows both files).",
          "3. Under All changes, add an unsaved inline review comment on a line in `peer-edited.ts`, then switch back to This chat. Confirm your draft is preserved and the filter notes the hidden comment count; switch back to All changes to confirm the comment stays intact.",
          "4. Open Settings > General and pick an installed editor under Code editor (auto-detected from your Mac).",
          "5. Return to Changes (or Files) and click Open in <Editor> on a changed line in `chat-edited.ts` to verify your editor opens directly to that file and line.",
        ].join("\n"),
      ],
    },
    {
      id: "separate-copies",
      title: "05 Separate copies (worktrees)",
      pane: "diff",
      setup: worktreesSetup,
      files: ["app.ts"],
      prompts: [
        [
          "fixture notes",
          "Check linked git worktree listing, jump/new-chat actions and guarded removal.",
          "",
          "1. Open the branch menu in the bottom status bar and choose Manage separate copies... (also available on this project's overview page under Separate copies and via Cmd+K).",
          "2. Confirm the sheet lists the main copy plus three linked copies created inside this tour root: `separate-copies-clean` (`feat/clean-copy`), `separate-copies-dirty` (`feat/dirty-copy`, 1 uncommitted file) and `separate-copies-locked` (`feat/locked-copy`, locked with reason 'Keep release snapshot' and Remove disabled).",
          "3. Click New chat on `separate-copies-clean` to open a chat in that copy, then reopen Manage separate copies... to verify its open-chat count and Jump action.",
          "4. Remove `separate-copies-dirty` (confirming the 'Discard changes and remove' warning) and then remove `separate-copies-clean` (confirming safe teardown of its idle chat and sidebar cleanup).",
        ].join("\n"),
      ],
    },
    {
      id: "omp-19-4-1",
      title: "06 omp 19.4.1 and tool cards",
      pane: "files",
      recordedTools: toolCards194,
      prompts: [
        [
          "fixture notes",
          "Check omp 19.4.1 compatibility, recorded tool cards and sidebar hover previews.",
          "",
          "1. Open Settings > About and confirm the running omp version is reported cleanly (pass an omp 19.4.1 binary via --omp /path/to/omp to verify 19.4.1 directly; visual-omp accepts omp through 19.4.1).",
          "2. Because the local fixture provider does not emit omp 19.4.1 TSP attachment nodes, form dismiss actions, read-gallery/status-block roles or timed thinking blocks, those additions are covered by automated tests: src/renderer/src/features/tsp/nodes/NodeView.test.ts, src/main/omp/tsp/session.test.ts, src/shared/tsp/ask-form.test.ts, src/renderer/src/chat/transcript/Transcript.test.ts and src/shared/ompUpdates.test.ts.",
          "3. Expand the recorded GitLab, GitHub and ask `<booldeck>` tool cards below as a quick regression check.",
          "4. Hover over each chat in the sidebar to verify the hover preview cards across saved, live and scheduled states.",
        ].join("\n"),
      ],
    },
  ],
};
