// Release tour for visual-omp 1.0.6 (pinned omp updates when upstream exceeds the ceiling):
// 1. Settings > About, Setup, StatusBar, UpdateSheets and post-upgrade auto-updates offering and installing MAX_SUPPORTED_OMP_VERSION
// 2. Pinned bun, npm, mise and Stencil RSA-signed standalone installs, plus Homebrew and Nix pre-flight refusal

const text = value => value ? [{ type: "text", text: value }] : [];

const cappedUpdateSetup = [
  "git init -q",
  "git checkout -q -b main",
  "mkdir -p src",
  "printf '# Pinned omp update checks\\n\\nUpdates installed omp to MAX_SUPPORTED_OMP_VERSION when upstream omp moves past the ceiling.\\n' > README.md",
  "printf 'export const targetVersion: string | null = null;\\n' > src/omp-update.ts",
  "git add README.md src/omp-update.ts",
  "git -c user.name=Tour -c user.email=tour@example.invalid commit -q -m 'Initial commit'",
  "printf 'export const maxSupportedVersion = \"19.8.11\";\\nexport const targetVersion: string | null = maxSupportedVersion;\\n' > src/omp-update.ts",
].join(" && ");

const recordedCappedUpdateTools = [
  {
    name: "edit",
    args: { path: "src/omp-update.ts" },
    result: {
      content: text("Updated src/omp-update.ts to target maxSupportedVersion"),
      details: {
        path: "src/omp-update.ts",
        diff: [
          "@@ -1 +1,2 @@",
          "-export const targetVersion: string | null = null;",
          "+export const maxSupportedVersion = \"19.8.11\";",
          "+export const targetVersion: string | null = maxSupportedVersion;",
        ].join("\n"),
      },
    },
  },
];

export default {
  version: "1.0.6",
  updateFixture: { ompUpdate: false },
  models: [
    { id: "second", name: "Second fixture", reasoning: false },
  ],
  chats: [
    {
      id: "omp-capped-update",
      title: "01 Pinned omp updates when upstream exceeds the ceiling",
      pane: "diff",
      setup: cappedUpdateSetup,
      files: ["README.md", "src/omp-update.ts"],
      recordedTools: recordedCappedUpdateTools,
      prompts: [[
        "fixture notes",
        "Verify visual-omp 1.0.6 offers and installs the supported omp ceiling when upstream omp has already published a newer version.",
        "",
        "1. Open **Settings > About** to confirm `v1.0.6`, `omp 19.8.11`, and the `19.4.0` minimum floor. With `VOMP_UPDATE_FEED` or the unit tests (`ompUpdates.test.ts`, `AboutSection.omp.test.ts`, `UpdateSheets.omp.test.ts`, `updates.installed.test.ts`), confirm that when installed `omp` is older than `MAX_SUPPORTED_OMP_VERSION` (`19.8.11`) and upstream `omp` is newer (for example `19.8.12`), **Settings > About** displays `v19.8.11 is available for this version of visual-omp. omp v19.8.12 needs a newer version of visual-omp.` and keeps **Update omp** enabled.",
        "2. Check Setup (`SetupScreen.test.ts`) keeps **Update omp** enabled and shows the pinned installer command (`pinnedOmpInstallCommand`) when `currentVersion` is below `19.8.11` and upstream moved past it, and confirm post-upgrade automatic updates (`updates.omp.test.ts`) install the supported ceiling instead of skipping.",
        "3. Review pinned installation coverage in `src/main/services/omp-pinned.test.ts` and `src/main/features/updates/omp-pinned.test.ts`: bun global packages (including Windows `omp.bunx` shims), npm global packages (spawning `node.exe` and `npm-cli.js` without a shell on Windows), mise tools, Stencil RSA-signed standalone binaries with SHA-256 verification, atomic rename swap, `--version` check and rollback, and pre-flight refusal for Homebrew and Nix installs.",
        "4. Open **Settings > About > Read release notes** to confirm `v1.0.6` renders the overview, Highlights and Detailed changes (`releaseHighlights.test.ts`, `release-notes.test.mjs`).",
      ].join("\n")],
    },
  ],
};
