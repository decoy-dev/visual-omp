// Release tour for visual-omp 1.0.3 (silent Windows NSIS updates and legacy HKLM install detection):
// 1. One-click NSIS packaging (oneClick: true, perMachine: false), silent will-quit installer launches,
//    aborted-quit rollback recovery, immediate nsis notUpdated outcomes, and legacy all-users install warnings

const text = value => value ? [{ type: "text", text: value }] : [];

const nsisSetup = [
  "mkdir -p docs",
  "printf '# Windows silent updates (1.0.3)\\n\\nOne-click NSIS updates run silently on will-quit with --updated /S --force-run /currentuser.\\n' > docs/windows-updates.md",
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
        "1. Open **Settings > About** to confirm `v1.0.3`, `updates with the Windows installer`, `omp 19.7.1`, and the amber warning noting an older all-users copy at `C:\\Program Files\\visual-omp` with instructions to uninstall it from Windows Settings > Apps (`AboutSection.rollback.test.ts`).",
        "2. Review packaging in `electron-builder.yml` (`oneClick: true`, `perMachine: false`, `deleteAppDataOnUninstall: false`, checked by `after-pack.test.mjs`) alongside Scoop compatibility (`$PLUGINSDIR\\app-64.7z`).",
        "3. Silent installer execution on `will-quit` (`--updated /S --force-run /currentuser`), `shell.openPath` fallback, aborted-quit rollback via `cancelPendingAppUpdateLaunch`, immediate `nsis` `notUpdated` reporting, and HKLM `WINDOWS_NSIS_APP_GUID` registry checks require a packaged Windows build to exercise end to end and are verified in `updates.nsis.test.ts`, `updates.download.test.ts`, and `updates.test.ts`.",
      ].join("\n")],
    },
  ],
};
