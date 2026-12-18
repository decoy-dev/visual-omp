// Release tour for visual-omp 1.0.3 (silent Windows NSIS updates, legacy HKLM install detection, and omp 19.8.2 compatibility):
// 1. One-click NSIS packaging (oneClick: true, perMachine: false), silent will-quit installer launches,
//    aborted-quit rollback recovery, immediate nsis notUpdated reporting, and legacy all-users install warnings
// 2. omp 19.8.2 compatibility: /live description update, omp.btw.aside inline transcript cards, btw-inject turns,
//    steeringTarget aside settlement, stencil usage and resets, and Wrapped s/g export key forwarding

const text = value => value ? [{ type: "text", text: value }] : [];

const nsisSetup = [
  "mkdir -p docs",
  "printf '# Windows silent updates (1.0.3)\\n\\nOne-click NSIS updates run silently on will-quit with --updated /S --force-run /currentuser.\\n' > docs/windows-updates.md",
].join(" && ");

const compat1982Setup = [
  "git init -q",
  "git checkout -q -b main",
  "mkdir -p src",
  "printf '# omp 19.8.2 checks\\n\\nSupports omp 19.4.0 through 19.8.2.\\n' > README.md",
  "printf 'export const maxSupportedOmp = \"19.7.1\";\\n' > src/compat.ts",
  "git add README.md src/compat.ts",
  "git -c user.name=Tour -c user.email=tour@example.invalid commit -q -m 'Initial commit'",
  "printf 'export const maxSupportedOmp = \"19.8.2\";\\nexport const steeringAsideSupport = true;\\n' > src/compat.ts",
].join(" && ");

const recordedCheckTools = [
  {
    name: "read",
    args: { path: "docs/windows-updates.md" },
    result: {
      content: text("# Windows silent updates (1.0.3)\n\nOne-click NSIS updates run silently on will-quit with --updated /S --force-run /currentuser."),
      details: { resolvedPath: "docs/windows-updates.md" },
    },
  },
];

const recordedCompat1982Tools = [
  {
    name: "edit",
    args: { path: "src/compat.ts" },
    result: {
      content: text("Updated src/compat.ts for omp 19.8.2"),
      details: {
        path: "src/compat.ts",
        diff: [
          "@@ -1 +1,2 @@",
          "-export const maxSupportedOmp = \"19.7.1\";",
          "+export const maxSupportedOmp = \"19.8.2\";",
          "+export const steeringAsideSupport = true;",
        ].join("\n"),
      },
    },
  },
];

export default {
  version: "1.0.3",
  updateFixture: {
    ompUpdate: false,
    method: "nsis",
    legacyMachineInstallDir: "C:\\Program Files\\visual-omp",
  },
  models: [
    { id: "second", name: "Second fixture", reasoning: false },
  ],
  chats: [
    {
      id: "nsis-silent-updates-about",
      title: "01 Silent Windows NSIS updates and legacy warning",
      pane: "files",
      setup: nsisSetup,
      files: ["docs/windows-updates.md"],
      recordedTools: recordedCheckTools,
      prompts: [[
        "fixture notes",
        "Review visual-omp 1.0.3 Windows NSIS silent update changes and the legacy all-users warning in Settings > About.",
        "",
        "1. Open **Settings > About** to confirm `v1.0.3`, `updates with the Windows installer`, `omp 19.8.2`, and the amber warning noting an older all-users copy at `C:\\Program Files\\visual-omp` with instructions to uninstall it from Windows Settings > Apps (`AboutSection.rollback.test.ts`).",
        "2. Review packaging in `electron-builder.yml` (`oneClick: true`, `perMachine: false`, `deleteAppDataOnUninstall: false`, checked by `after-pack.test.mjs`) alongside Scoop compatibility (`$PLUGINSDIR\\app-64.7z`).",
        "3. Silent installer execution on `will-quit` (`--updated /S --force-run /currentuser`), `shell.openPath` fallback, aborted-quit rollback via `cancelPendingAppUpdateLaunch`, immediate `nsis` `notUpdated` reporting, and HKLM `WINDOWS_NSIS_APP_GUID` registry checks require a packaged Windows build to exercise end to end and are verified in `updates.nsis.test.ts`, `updates.download.test.ts`, and `updates.test.ts`.",
      ].join("\n")],
    },
    {
      id: "omp-19-8-2-asides-live",
      title: "02 omp 19.8.2 aside cards, btw-inject and live voice",
      pane: "diff",
      setup: compat1982Setup,
      files: ["README.md", "src/compat.ts"],
      recordedTools: recordedCompat1982Tools,
      prompts: [[
        "fixture notes",
        "Verify omp 19.8.2 compatibility, updated /live metadata, inline aside cards, btw-inject user-turn cards, stencil billing, and Wrapped export keys.",
        "",
        "1. Type `/live` in the composer to verify `Start realtime voice mode (Codex or Stencil Cloud)` appears on omp 19.8.2+, and open **Settings > About** to confirm the supported ceiling reads `19.8.2` (`19.4.0` minimum floor, checked in `ompUpdates.test.ts` and `omp-builtin-commands.test.ts`).",
        "2. Review inline `omp.btw.aside` transcript cards (rounded card border with no left-edge stripe, live spinner, request/error/note rows, `BtwToMain` deduplication, and count-based `steeringTarget: \"aside\"` settlement even when slot ids reuse or repeat) alongside `btw-inject` (`From side question`) user-turn boundaries across history, turns, Find in chat, session tree, subjects, and TSP notices (`btwAsides.test.ts`, `view-state.test.ts`, `NodeView.test.ts`, `NoticeRow.test.ts`, `notices.test.ts`, `turns.test.ts`, `find.test.ts`, `tree.test.ts`, `history.test.ts`, `subjects.test.ts`, `session.test.ts`).",
        "3. Confirm `stencil` (`omp pass`) usage and saved reset account coverage (`parse.test.ts`, `resets.test.ts`) plus Wrapped `s` and `g` export key forwarding (`OmpScreen.test.ts`).",
      ].join("\n")],
    },
  ],
};
