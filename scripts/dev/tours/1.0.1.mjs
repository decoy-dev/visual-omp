// Release tour for visual-omp 1.0.1 (omp 19.7.0 compatibility, responsive Memory lists, and cross-platform CI fixes):
// 1. omp 19.7.0 compatibility: /refresh builtin command, button-only hook confirmations, raised omp.dock.dialog, omp.approval without choices, tab badges and expired tool headings
// 2. Settings > Memory responsive clamp(192px, 38%, 280px) list width, Settings > About (1.0.1 / omp 19.7.0), cross-platform test notes, and macOS README capture scope

const text = value => value ? [{ type: "text", text: value }] : [];

const compatSetup = [
  "git init -q",
  "git checkout -q -b main",
  "mkdir -p src",
  "printf '# omp 19.7.0 checks\\n\\nSupports omp 19.4.0 through 19.7.0.\\n' > README.md",
  "printf 'export const maxSupportedOmp = \"19.7.0\";\\n' > src/compat.ts",
  "git add README.md src/compat.ts",
  "git -c user.name=Tour -c user.email=tour@example.invalid commit -q -m 'Initial commit'",
  "printf 'export const maxSupportedOmp = \"19.7.0\";\\nexport const refreshCommand = \"/refresh\";\\n' > src/compat.ts",
].join(" && ");

const memorySetup = [
  "mkdir -p docs",
  "printf '# Memory clamp notes\\n\\nBoth lists use w-[clamp(192px,38%%,280px)].\\n' > docs/notes.md",
].join(" && ");

const recordedCompatTools = [
  {
    name: "edit",
    args: { path: "src/compat.ts" },
    result: {
      content: text("Updated src/compat.ts for omp 19.7.0"),
      details: {
        path: "src/compat.ts",
        diff: [
          "@@ -1 +1,2 @@",
          " export const maxSupportedOmp = \"19.7.0\";",
          "+export const refreshCommand = \"/refresh\";",
        ].join("\n"),
      },
    },
  },
];

export default {
  version: "1.0.1",
  updateFixture: { ompUpdate: false },
  models: [
    { id: "second", name: "Second fixture", reasoning: false },
  ],
  chats: [
    {
      id: "omp-19-7-0-compat",
      title: "01 omp 19.7.0 commands and dialogs",
      pane: "diff",
      setup: compatSetup,
      files: ["README.md", "src/compat.ts"],
      recordedTools: recordedCompatTools,
      prompts: [[
        "fixture notes",
        "Check omp 19.7.0 compatibility, `/refresh` command routing and completion, button-only hook confirmations, `omp.dock.dialog`, `omp.approval`, tab badges and expired tool headings.",
        "",
        "1. Type `/ref` in the composer to verify `/refresh` appears with omp 19.7.0's description (`Apply held context changes now (tools, MCP, skills, settings); breaks the prompt cache once`), and confirm running `/refresh` refreshes the slash command cache for a minute.",
        "2. Trigger a button-only confirmation (`omp.overlay.hook-confirm` with `pick:0` and `pick:1` actions) inside `omp.dock.dialog` to verify `Yes` and `No` appear in option order without leaking an empty `omp.dock.dialog` container into **View omp screen**.",
        "3. Check an `omp.approval` dialog without `omp.approval.choices` keeps the main composer sendable, blocks `/advisor` apply until answered, and leaves `ask-editor` gating clear.",
        "4. In unclaimed semantic panels, verify underline tabs show optional `badge`, `title` and `aria` values and expired tool rows strike through their heading.",
      ].join("\n")],
    },
    {
      id: "memory-clamp-about-fixes",
      title: "02 Memory list width, About and test notes",
      pane: "files",
      setup: memorySetup,
      files: ["docs/notes.md"],
      prompts: [[
        "fixture notes",
        "Check Settings > Memory responsive list width, Settings > About (1.0.1 and omp 19.7.0), cross-platform test coverage, and macOS README capture scope.",
        "",
        "1. Open **Settings > Memory** across both **Memories** and **Mental models**: resize the window and confirm both lists use `clamp(192px, 38%, 280px)` beside their reader panes without cramping narrow widths (`src/renderer/src/features/extensions/memory/MemorySection.test.tsx`).",
        "2. Open **Settings > About** to confirm `visual-omp 1.0.1` and supported `omp 19.7.0` (`19.4.0` minimum floor).",
        "3. Regenerating `docs/images/*.webp` recordings and `assets/readme/banner.png` (listed under `docs/DESIGN.md` section 7.2) requires running a live Electron build on macOS and remains uncaptured on headless Linux.",
        "4. Cross-platform fixes and omp 19.7.0 wire compatibility are verified by unit tests: symlinked temp-parent path containment on macOS/Windows (`src/main/files.test.ts`), non-blocking SQLite busy handling (`src/main/features/memory/mnemopi.test.ts`, `scripts/dev/speed/main-loop.test.ts`), host-platform git watcher resolution (`src/main/git/watch.linux.test.ts`), non-Electron `locate.ts` guard (`src/main/omp/locate.test.ts`), 50ms scratch probe daemon exit grace (`src/main/omp/tsp/windows-probe.test.ts`), deterministic polling tests (`src/main/omp/host-polling.test.ts`), and omp 19.7.0 protocol tests (`src/main/omp/tsp/session.test.ts`, `src/main/omp/tsp/hook-answers.test.ts`, `src/main/omp/tsp/view-state.test.ts`, `src/shared/tsp/question-match.test.ts`, `src/renderer/src/features/session-tools/ompDialogTsp.test.ts`, `src/renderer/src/features/tsp/nodes/NodeView.test.ts`, `src/main/services/omp-builtin-commands.test.ts`, `src/shared/ompUpdates.test.ts`).",
      ].join("\n")],
    },
  ],
};
