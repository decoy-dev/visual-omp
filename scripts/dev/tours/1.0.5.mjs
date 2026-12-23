// Release tour for visual-omp 1.0.5 (omp 19.8.11 compatibility):
// 1. Supported ceiling 19.8.11, /usage [:credit-id] metadata from 19.8.10, BtwNote separation from
//    mid-turn asides, inline folded steer summaries, mono spans, and guarded floating PTY console controls
// 2. Multi-credit saved reset spending, Fireworks Nexus label, subscriptionPlan fallback, clamped pooling, and over-100% styling

const text = value => value ? [{ type: "text", text: value }] : [];

const compat19811Setup = [
  "git init -q",
  "git checkout -q -b main",
  "mkdir -p src",
  "printf '# omp 19.8.11 checks\\n\\nSupports omp 19.4.0 through 19.8.11.\\n' > README.md",
  "printf 'export const maxSupportedOmp = \"19.8.9\";\\n' > src/compat.ts",
  "git add README.md src/compat.ts",
  "git -c user.name=Tour -c user.email=tour@example.invalid commit -q -m 'Initial commit'",
  "printf 'export const maxSupportedOmp = \"19.8.11\";\\nexport const consoleOverlayGuards = true;\\n' > src/compat.ts",
].join(" && ");

const usageMultiCreditSetup = [
  "mkdir -p docs",
  "printf '# Usage and multi-credit reset checks (1.0.5)\\n\\nAdds multi-credit saved reset selection with :credit-id targeting, Fireworks Nexus labeling, subscriptionPlan fallback, clamped multi-account pooling, and over-100% usage styling.\\n' > docs/omp-19811-checks.md",
].join(" && ");

const recordedCompat19811Tools = [
  {
    name: "edit",
    args: { path: "src/compat.ts" },
    result: {
      content: text("Updated src/compat.ts for omp 19.8.11"),
      details: {
        path: "src/compat.ts",
        diff: [
          "@@ -1 +1,2 @@",
          "-export const maxSupportedOmp = \"19.8.9\";",
          "+export const maxSupportedOmp = \"19.8.11\";",
          "+export const consoleOverlayGuards = true;",
        ].join("\n"),
      },
    },
  },
];

const recordedUsageMultiCreditTools = [
  {
    name: "read",
    args: { path: "docs/omp-19811-checks.md" },
    result: {
      content: text("# Usage and multi-credit reset checks (1.0.5)\n\nAdds multi-credit saved reset selection with :credit-id targeting, Fireworks Nexus labeling, subscriptionPlan fallback, clamped multi-account pooling, and over-100% usage styling."),
      details: { resolvedPath: "docs/omp-19811-checks.md" },
    },
  },
];

export default {
  version: "1.0.5",
  updateFixture: { ompUpdate: false },
  models: [
    { id: "second", name: "Second fixture", reasoning: false },
  ],
  chats: [
    {
      id: "omp-19-8-11-asides-console",
      title: "01 omp 19.8.11 commands, BtwNote and console guards",
      pane: "diff",
      setup: compat19811Setup,
      files: ["README.md", "src/compat.ts"],
      recordedTools: recordedCompat19811Tools,
      prompts: [[
        "fixture notes",
        "Verify visual-omp 1.0.5 compatibility with omp 19.8.11, `/usage` reset hints, `BtwNote` separation from mid-turn asides, and guarded floating PTY console controls.",
        "",
        "1. Open **Settings > About** to confirm `v1.0.5`, `omp 19.8.11`, and the `19.4.0` minimum floor (`ompUpdates.test.ts`). Type `/` in the composer to verify `/usage` shows the `[:credit-id]` reset hint and subcommand usage from `19.8.10` (`omp-builtin-commands.test.ts`; `compat.live.test.ts` checks RPC builtin presence).",
        "2. Review `BtwNote` replies wrapped in `SideAnswerShell` (`omp.btw.aside` with `omp.btw.aside.turn`, note actions or a leading `btw` label on `omp 19.8.10+`) kept distinct from mid-turn asides, inline `→` steer summaries and visible non-`muted` spans (including `mono` styled by `NodeView.tsx`) on folded aside headers (`omp 19.8.11+`), and balanced inline backtick normalization when matching aside questions (`view-state.test.ts`, `btw.test.ts`, `btwAsides.test.ts`, `state/session.test.ts`).",
        "3. Confirm the floating PTY console overlay (`omp.overlay.console`, `omp.console.head`, `omp.console.command`) enforces guarded `minimize` and `kill` actions, maps `TerminalWindow` and `Minus` icons, registers `omp.btw.inject.action`, and marks `btw-copy-conversation`, `btw-expand`, `btw-reply`, `btw-steer` and `btw-inject` as read-only (`tsp/session.test.ts`, `NodeView.test.ts`).",
      ].join("\n")],
    },
    {
      id: "usage-multi-credit-fireworks",
      title: "02 Multi-credit resets and Fireworks Nexus usage",
      pane: "files",
      setup: usageMultiCreditSetup,
      files: ["docs/omp-19811-checks.md"],
      recordedTools: recordedUsageMultiCreditTools,
      prompts: [[
        "fixture notes",
        "Review multi-credit saved reset selection, Usage provider labeling and pooling updates, and bundled v1.0.5 release notes.",
        "",
        "1. Review multi-credit saved reset spending (`omp 19.8.10+` `nextCreditId` and `credits`): when banked credits clear different limits, `ResetDialog` displays a radio selector with eligibility notes, `usage:spendReset` validates and passes `:credit-id`, main locks concurrent spends per account, and `ResetFlow.spend()` enforces credit eligibility before calling omp. Live spending requires signed-in accounts with banked resets (`usage/parse.test.ts`, `usage/resets.test.ts`, `extensions/usage/resets.test.ts`).",
        "2. Check Usage display updates: **Fireworks Nexus** (`fireworks-nexus`), `meta.subscriptionPlan` fallback when `meta.planType` is absent, and clamped per-account free-fraction pooling on multi-account fallback windows (keeping single-account fractions exact), verified in `planUsage.test.ts`, plus red over-100% usage text in `PlanLimits.tsx`.",
        "3. Open **Settings > About > Read release notes** to confirm `v1.0.5` renders the overview, Highlights and Detailed changes cleanly (`releaseHighlights.test.ts`, `release-notes.test.mjs`).",
      ].join("\n")],
    },
  ],
};
