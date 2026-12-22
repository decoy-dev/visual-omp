// Release tour for visual-omp 1.0.4 (omp 19.8.9 compatibility):
// 1. Supported ceiling 19.8.9, /wrapped removal in 19.8.4, RPC builtins (plan, goal, guided-goal, loop),
//    minimizable/folded omp.btw.aside cards with aside-toggle, and guarded omp.app.live.controls voice actions
// 2. modelRoleStorage: "session" compatibility plus Neuralwatt, Sarvam Token Factory, SubQ, kWh, and USD debt usage

const text = value => value ? [{ type: "text", text: value }] : [];

const compat1989Setup = [
  "git init -q",
  "git checkout -q -b main",
  "mkdir -p src",
  "printf '# omp 19.8.9 checks\\n\\nSupports omp 19.4.0 through 19.8.9.\\n' > README.md",
  "printf 'export const maxSupportedOmp = \"19.8.2\";\\n' > src/compat.ts",
  "git add README.md src/compat.ts",
  "git -c user.name=Tour -c user.email=tour@example.invalid commit -q -m 'Initial commit'",
  "printf 'export const maxSupportedOmp = \"19.8.9\";\\nexport const foldedAsideSupport = true;\\n' > src/compat.ts",
].join(" && ");

const roleUsageSetup = [
  "mkdir -p docs",
  "printf '# Role storage and usage checks (1.0.4)\\n\\nAccepts modelRoleStorage session while defaulting file edits without an explicit scope to global, and parses kWh and USD debt balances.\\n' > docs/omp-1989-checks.md",
].join(" && ");

const recordedCompat1989Tools = [
  {
    name: "edit",
    args: { path: "src/compat.ts" },
    result: {
      content: text("Updated src/compat.ts for omp 19.8.9"),
      details: {
        path: "src/compat.ts",
        diff: [
          "@@ -1 +1,2 @@",
          "-export const maxSupportedOmp = \"19.8.2\";",
          "+export const maxSupportedOmp = \"19.8.9\";",
          "+export const foldedAsideSupport = true;",
        ].join("\n"),
      },
    },
  },
];

const recordedRoleUsageTools = [
  {
    name: "read",
    args: { path: "docs/omp-1989-checks.md" },
    result: {
      content: text("# Role storage and usage checks (1.0.4)\n\nAccepts modelRoleStorage session while defaulting file edits without an explicit scope to global, and parses kWh and USD debt balances."),
      details: { resolvedPath: "docs/omp-1989-checks.md" },
    },
  },
];

export default {
  version: "1.0.4",
  updateFixture: { ompUpdate: false },
  models: [
    { id: "second", name: "Second fixture", reasoning: false },
  ],
  chats: [
    {
      id: "omp-19-8-9-asides-commands",
      title: "01 omp 19.8.9 commands, folded asides and live voice",
      pane: "diff",
      setup: compat1989Setup,
      files: ["README.md", "src/compat.ts"],
      recordedTools: recordedCompat1989Tools,
      prompts: [[
        "fixture notes",
        "Verify visual-omp 1.0.4 compatibility with omp 19.8.9, updated command filtering, minimizable inline side-answer cards, and guarded live voice controls.",
        "",
        "1. Open **Settings > About** to confirm `v1.0.4`, `omp 19.8.9`, and the `19.4.0` minimum floor (`ompUpdates.test.ts`). Type `/` in the composer to verify `/wrapped` is hidden on `19.8.4+` (95 active builtins out of 99 catalog entries, while kept for `19.7.1` through `19.8.3` with `WrappedOfferBanner`). RPC checks cover `plan` from `19.8.3` and `goal`, `guided-goal` and `loop` from `19.8.7` (`omp-builtin-commands.test.ts`, `compat.live.test.ts`).",
        "2. Review minimizable inline `omp.btw.aside` cards on `omp 19.8.9+`: open cards expose **Minimize side answer**, folded `omp.btw.aside.folded` bars keep the visible title, question and status inside the disclosure button's accessible name, `request` rows remain visible while folded, notes accept error tone (`Failed`), settled anchors survive multi-line whitespace collapse, and `readOnly` views omit toggle buttons (`btwAsides.test.ts`, `view-state.test.ts`, `session.test.ts`).",
        "3. Confirm guarded `aside-toggle` and live voice actions (`model`, `mic`, `speaker`, `mute`, `end`) inside `omp.app.live` and `omp.app.live.controls`, plus `batch`, `switchModel` and `links` wire fields and read-only `tray.switchModel` and `tray.batch.*` actions. Live voice calls require a realtime voice provider and are covered by tests (`NodeView.test.ts`, `session.test.ts`, `view-state.test.ts`).",
      ].join("\n")],
    },
    {
      id: "role-storage-kwh-usage",
      title: "02 Session role storage and kWh/debt usage",
      pane: "files",
      setup: roleUsageSetup,
      files: ["docs/omp-1989-checks.md"],
      recordedTools: recordedRoleUsageTools,
      prompts: [[
        "fixture notes",
        "Review session-scoped model role storage compatibility, new Usage providers and balance formatting, and bundled v1.0.4 release notes.",
        "",
        "1. Open **Settings > Models & roles** to verify settings load cleanly when `modelRoleStorage` is set to `\"session\"` (added in `omp 19.8.7`). Reading returns `\"session\"`, while file-based edits and preset undo fall back to `\"global\"` when no explicit scope is supplied (`config.fallbacks.test.ts`).",
        "2. Check Usage provider labels and formatting updates: **Neuralwatt** (`neuralwatt`), **Sarvam Token Factory** (`sarvam`) and **SubQ** (`subq`), barless `kWh` amounts formatted up to four decimal places, and negative USD remaining balances shown as debt (such as `$1.50 debt`). Live provider balances require signed-in accounts and are verified in `usage/parse.test.ts` and `planUsage.test.ts`.",
        "3. Open **Settings > About > Read release notes** to confirm `v1.0.4` displays the overview, Highlights and Detailed changes cleanly (`releaseHighlights.test.ts`, `release-notes.test.mjs`).",
      ].join("\n")],
    },
  ],
};
