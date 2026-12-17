// Release tour for visual-omp 1.0.2 (omp 19.7.1 compatibility, Wrapped parity, inline tool/thinking hover actions, and refreshed README demos):
// 1. omp 19.7.1 compatibility, /reload and /wrapped commands, Wrapped offer banner, omp.app.screen key forwarding, omp.title, and overlay meta/end header rows
// 2. Inline hover actions on trailing tool rows and thinking blocks, Settings > About (1.0.2 / omp 19.7.1), and 25 fps README demos

const text = value => value ? [{ type: "text", text: value }] : [];

const wrappedSetup = [
  "git init -q",
  "git checkout -q -b main",
  "mkdir -p src",
  "printf '# omp 19.7.1 checks\\n\\nSupports omp 19.4.0 through 19.7.1.\\n' > README.md",
  "printf 'export const maxSupportedOmp = \"19.7.0\";\\n' > src/compat.ts",
  "git add README.md src/compat.ts",
  "git -c user.name=Tour -c user.email=tour@example.invalid commit -q -m 'Initial commit'",
  "printf 'export const maxSupportedOmp = \"19.7.1\";\\nexport const refreshCommand = \"/reload\";\\n' > src/compat.ts",
].join(" && ");

const inlineActionsSetup = [
  "mkdir -p docs",
  "printf '# Inline actions and 1.0.2 checks\\n\\nHover or focus tool rows to reveal inline actions.\\n' > docs/notes.md",
].join(" && ");

const recordedCompatTools = [
  {
    name: "edit",
    args: { path: "src/compat.ts" },
    result: {
      content: text("Updated src/compat.ts for omp 19.7.1"),
      details: {
        path: "src/compat.ts",
        diff: [
          "@@ -1 +1,2 @@",
          "-export const maxSupportedOmp = \"19.7.0\";",
          "+export const maxSupportedOmp = \"19.7.1\";",
          "+export const refreshCommand = \"/reload\";",
        ].join("\n"),
      },
    },
  },
];

const recordedInlineTools = [
  {
    name: "bash",
    args: { i: "Checking tour notes", command: "cat docs/notes.md" },
    result: {
      content: text("# Inline actions and 1.0.2 checks\n\nHover or focus tool rows to reveal inline actions."),
      details: { exitCode: 0 },
    },
  },
  {
    name: "read",
    args: { path: "docs/notes.md" },
    result: {
      content: text("# Inline actions and 1.0.2 checks\n\nHover or focus tool rows to reveal inline actions."),
      details: { resolvedPath: "docs/notes.md" },
    },
  },
  {
    name: "edit",
    args: { path: "docs/notes.md" },
    result: {
      content: text("Updated docs/notes.md"),
      details: {
        path: "docs/notes.md",
        diff: [
          "@@ -3 +3 @@",
          "-Hover or focus tool rows to reveal inline actions.",
          "+Hover or focus tool rows to reveal inline Rewind and Fork controls, plus Copy on bash rows.",
        ].join("\n"),
      },
    },
  },
];

export default {
  version: "1.0.2",
  updateFixture: { ompUpdate: false },
  models: [
    { id: "second", name: "Second fixture", reasoning: false },
  ],
  chats: [
    {
      id: "omp-19-7-1-wrapped",
      title: "01 omp 19.7.1 reload, Wrapped and screen parity",
      pane: "diff",
      setup: wrappedSetup,
      files: ["README.md", "src/compat.ts"],
      recordedTools: recordedCompatTools,
      prompts: [[
        "fixture notes",
        "Check omp 19.7.1 compatibility, /reload and /wrapped commands, and Wrapped offer and screen parity.",
        "",
        "1. Type `/rel` and `/wrap` in the composer to verify `/reload` (`[tree] [keep]`, retaining `/refresh` as an alias) and `/wrapped [year]` appear in slash completion, and click **Refresh context** in the context popover to confirm `/reload` runs on omp 19.7.1+ and refreshes slash command completion (`ContextControls.test.tsx`, `omp-builtin-commands.test.ts`, `ompUpdates.test.ts`, `slash.test.ts`).",
        "2. Open `/wrapped` to check `omp.app.screen` keyboard forwarding and `omp.title` display heading typography while `Tab`, `Escape`, and interactive controls stay local (`OmpScreen.test.ts`), alongside generic overlay `meta` and `end` header rendering (`NodeView.test.ts`).",
        "3. Seasonal startup `omp.overlay.wrapped` handling is covered by unit tests (`WrappedOfferBanner.test.tsx`, `session.test.ts`, `view-state.test.ts`) confirming the banner claims the overlay above the composer in `live` and `starting` modes without auto-opening the omp screen sheet, dismisses on **Not now** or restart, and hands off to `omp.app.screen` on **Play**.",
      ].join("\n")],
    },
    {
      id: "inline-tool-actions-about",
      title: "02 Inline tool actions, About and README",
      pane: "files",
      setup: inlineActionsSetup,
      files: ["docs/notes.md"],
      recordedTools: recordedInlineTools,
      prompts: [[
        "fixture notes",
        "Check inline hover actions on tool rows, Settings > About (1.0.2 and omp 19.7.1), and updated README recordings.",
        "",
        "1. Hover or focus the folded `bash`, `read`, and `edit` group (`3 tool calls` in Normal view) to confirm **Copy**, **Rewind to here**, and **Fork from here** appear inline over the trailing timestamp without blank rows underneath; then switch Transcript view to Verbose to inspect inline actions on the individual `bash` (**Copy**, **Rewind to here**, **Fork from here**) and `read`/`edit` (**Rewind to here**, **Fork from here**) rows, while the prose reply below keeps its bottom action bar (`Transcript.actions.test.tsx` also covers inline actions beside thinking block toggle buttons).",
        "2. Open **Settings > About** to confirm `visual-omp 1.0.2` and supported `omp 19.7.1` (`19.4.0` minimum floor).",
        "3. Review that `README.md`, `assets/readme/banner.png`, and the ten 25 fps WebP recordings in `docs/images/` show the 1.0 interface.",
      ].join("\n")],
    },
  ],
};
