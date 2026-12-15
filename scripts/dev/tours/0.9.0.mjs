// Release tour for visual-omp 0.9.0 (omp 19.4.0 through 19.6.1 support, security hardening, performance and UX upgrades):
// 1. Transcript action bar (Copy submenu, inline Retry), Send now queue clearing (BUG-01), Dock 1-click tabs and Files filter
// 2. Context breakdown + /shake trim, runtime options (/fast, /ultrafast, /slow), Schedule message popover and /pause controls
// 3. Commit changes ("Only this chat's changes"), multi-root workspace folders (/add-dir) and Files gutter margin notes
// 4. Settings > Skills & plugins (Learned), Settings > Memory (Mental models), /session info, /secrets, /resume @agy, /tan and test-backed coverage notes

const text = value => value ? [{ type: "text", text: value }] : [];

const actionsSetup = [
  "mkdir -p src",
  "printf '# Release 0.9.0\\n\\nMain tour repository for action bar, queue and filter checks.\\n' > README.md",
  "printf 'export const ready = true;\\n' > src/helper.ts",
  "printf 'Filter and copy menu sample notes.\\n' > notes.md",
].join(" && ");

const commitRootsSetup = [
  "git init -q",
  "git checkout -q -b main",
  "printf 'export const chatScoped = false;\\n' > chat-edited.ts",
  "printf 'export const unrelatedWork = false;\\n' > peer-edited.ts",
  "git add chat-edited.ts peer-edited.ts",
  "git -c user.name=Tour -c user.email=tour@example.invalid commit -q -m 'Initial commit'",
  "printf 'export const chatScoped = true;\\n' > chat-edited.ts",
  "printf 'export const unrelatedWork = true;\\n' > peer-edited.ts",
  "mkdir -p ../extra-root",
  "printf '# Shared reference folder\\n\\nAdd ../extra-root via /add-dir to verify multi-root files.\\n' > ../extra-root/guide.md",
].join(" && ");

const scopedCommitTools = [
  {
    name: "edit",
    args: { path: "chat-edited.ts" },
    result: {
      content: text("Updated chat-edited.ts"),
      details: {
        path: "chat-edited.ts",
        diff: [
          "@@ -1 +1 @@",
          "-export const chatScoped = false;",
          "+export const chatScoped = true;",
        ].join("\n"),
      },
    },
  },
];

export default {
  version: "0.9.0",
  updateFixture: { ompUpdate: false },
  models: [
    { id: "second", name: "Second fixture", reasoning: false },
  ],
  chats: [
    {
      id: "actions-retry-queue",
      title: "01 Action bar, retry and queue",
      pane: "files",
      setup: actionsSetup,
      files: ["README.md", "src/helper.ts", "notes.md"],
      prompts: [[
        "fixture notes",
        "Check assistant message actions, inline Retry, Send now queue clearing, one-click panel tabs and Files quick filtering.",
        "",
        "1. Inspect the assistant reply actions below: click **Copy** to check **Copy message** (and on replies containing code fences, shell blocks or Markdown links, confirm **Copy code**, **Copy command** and **Copy link** activate), plus **Rewind to here** and **Fork from here**.",
        "2. Send `fixture helper-work`, click **Stop reply** while omp works, and confirm the stopped banner offers an inline **Retry** action.",
        "3. While `fixture helper-work` runs, queue a **Send now** prompt with text (or text plus a small attached image), let omp finish delivering it, and verify the **Sending at omp's next step.** banner and **Sending next** badge clear cleanly after completion (`BUG-01`).",
        "4. Switch the four core side-panel tabs in one click (**Changes**, **Files**, **Tasks**, **Terminal**), open **Outputs** from **More panels**, type `helper` in **Files** (`Filter files…`), and check project-scoped shell tabs in **Terminal**.",
        "5. Action bar, queue reconciliation, error boundary and Files filter behavior are covered by `src/renderer/src/chat/transcript/Transcript.actions.test.tsx`, `src/renderer/src/state/sessionQueue.test.ts`, `src/renderer/src/chat/composer/QueueTray.test.ts`, `src/renderer/src/shell/Dock.test.ts`, `src/renderer/src/features/panes/FilesPane.test.ts` and `src/renderer/src/ui/ErrorBoundary.test.tsx`.",
      ].join("\n")],
    },
    {
      id: "context-options-schedule",
      title: "02 Context breakdown, options and schedule",
      pane: "tasks",
      prompts: [[
        "fixture notes",
        "Check the composer context breakdown and trim controls, runtime options, Schedule message popover and /pause resume controls (omp 19.4.10+).",
        "",
        "1. Send `fixture notes` to start omp live, then click the composer context ring at the bottom right to view **What uses context** and **Trim context now** (`/shake` controls for **Elide tool results**, **Drop images** and **Drop thinking**, plus **Compact chat**).",
        "2. Open the composer runtime options menu to toggle `/fast`, `/ultrafast` or `/slow` directly from the composer footer.",
        "3. Open **Schedule message…** next to the composer to schedule a delayed (`15m`), timed, idle or rate-limit-reset message (including repeating on idle), and verify it appears in the pending tray with inline cancellation.",
        "4. Run `/pause` (or choose **Pause agents** in Command Palette) to verify the **Agents paused.** banner appears and **Resume** clears the paused state.",
        "5. Live `/shake`, runtime option sync, scheduled popovers and pause state are covered by `src/renderer/src/features/compaction/ContextControls.test.tsx`, `src/renderer/src/features/session-tools/RuntimeOptions.test.tsx`, `src/renderer/src/chat/composer/SchedulePopover.test.tsx`, `src/renderer/src/chat/composer/QueueTray.scheduled.test.tsx` and `src/renderer/src/features/session-tools/SessionDialogs.test.tsx`.",
      ].join("\n")],
    },
    {
      id: "commit-roots-notes",
      title: "03 Chat-scoped commit, roots and notes",
      pane: "diff",
      setup: commitRootsSetup,
      files: ["chat-edited.ts", "peer-edited.ts"],
      recordedTools: scopedCommitTools,
      prompts: [[
        "fixture notes",
        "Check chat-scoped commits, multi-root workspace folders and Files margin notes.",
        "",
        "1. Inspect the **Changes** side panel: both `chat-edited.ts` and `peer-edited.ts` have working-tree edits, while this chat edited only `chat-edited.ts`.",
        "2. Open **Commit changes** (from the status bar branch menu or Command Palette) and verify **Only this chat's changes** targets only `chat-edited.ts` while leaving `peer-edited.ts` untouched.",
        "3. Send `fixture notes`, then run `/add-dir ../extra-root` to confirm `extra-root/guide.md` appears under multi-root folders in the **Files** pane.",
        "4. Open `chat-edited.ts` in **Files**, click a line's `+` gutter button (**Comment on line N**) to add a margin note, and verify the note renders inline in memory and inserts into the composer draft.",
        "5. Multi-root path containment, margin annotations and TreeSheet controls are covered by `src/renderer/src/features/panes/FilesPane.test.ts`, `src/renderer/src/features/session-tools/PlanReviewCard.test.ts` and `src/renderer/src/features/session-tools/TreeSheet.test.ts`.",
      ].join("\n")],
    },
    {
      id: "skills-models-commands",
      title: "04 Learned skills, mental models and commands",
      pane: "files",
      setup: "printf '# visual-omp 0.9.0\\n\\nRequires omp 19.4.0 through 19.6.1.\\n' > notes.md",
      files: ["notes.md"],
      prompts: [[
        "fixture notes",
        "Check Settings > Skills & plugins (Learned filter), Settings > Memory (Mental models), native omp 19.6.1 dialogs, /precise mode, Persistent thinking effort and Settings > About (`19.4.0` minimum floor).",
        "",
        "1. Open **Settings > Skills & plugins** and choose the **Learned** filter to review auto-learned skills separately from user and project skills.",
        "2. Open **Settings > Memory** and switch to **Mental models** to review synthesized project mental models.",
        "3. Run `/session info`, `/secrets`, `/tan` and `/precise` (or open them from Command Palette) to verify the native **Session info**, **Secrets**, **Start a tangential task** dialogs and **Precise mode** (`omp 19.6.0+`), check `Persistent` in the thinking picker and `/modelpreset clear` (`19.6.1+`), and run `/resume @agy` in the composer to open the **Import a chat** sheet.",
        "4. Open **Settings > About** to confirm `visual-omp 0.9.0` and `omp 19.6.1` (`19.4.0` minimum supported omp; Classic terminal mode retired).",
        "5. Test-backed checks not exercised by this fixture: custom `vomp-app://` protocol and hardened Electron fuses (`src/main/services/app-protocol.test.ts`, `src/main/services/app-origin.test.ts`, `scripts/after-pack.test.mjs`), IPC Zod allowlist (`src/main/ipc-schemas.test.ts`, `src/main/ipc.test.ts`), main worker and collab Web Worker offloading (`src/main/workers/main-data-client.test.ts`, `src/renderer/src/collab/lib/socket.worker.test.ts`), transcript/pane virtualization (`src/renderer/src/chat/transcript/window.test.ts`, `src/renderer/src/features/panes/virtualLines.test.ts`), idle host hibernation and prediction worker LRU caps (`src/renderer/src/state/idleHibernation.test.ts`, `src/main/omp/predict.test.ts`), strict `noUncheckedIndexedAccess` checking (`npm run typecheck`), and live `omp 19.6.1` and `19.4.11` RPC parity (`src/main/omp/compat.live.test.ts`, `src/main/omp/tsp/retire.live.test.ts`).",
      ].join("\n")],
    },
  ],
};
