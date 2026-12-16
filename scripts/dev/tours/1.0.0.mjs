// Release tour for visual-omp 1.0.0 (cohesive visual redesign, frosted Settings modal, attached dock, single-row composer, and sidebar flow):
// 1. Prism Aperture mark, Aqua Prism palette (Schibsted Grotesk + Sono), ink sidebar with animated status marks, normal-flow project rows, single-row composer and account monograms
// 2. Attached 400px dock, click-expanded 36px top rail pill with bottom hover tooltips, PresenceSwap replace glide, 420px split floor, and frosted /btw drawer
// 3. Centered frosted Settings modal, grouped rail, global search across UI + cfg:// with scope switch and SWR status, Appearance color presets and Providers monogram swatches
// 4. Home screen 44px active mark, radial veil over staggered PingField, borderless SetupWizard footer, Settings > About (1.0.0), and test-backed coverage notes

const text = value => value ? [{ type: "text", text: value }] : [];

const brandShellSetup = [
  "git init -q",
  "git checkout -q -b main",
  "mkdir -p src",
  "printf '# visual-omp 1.0.0\\n\\nRedesigned desktop app for omp 19.4.0 through 19.6.1.\\n' > README.md",
  "printf 'export const palette = \"aqua-prism\";\\n' > src/theme.ts",
  "git add README.md src/theme.ts",
  "git -c user.name=Tour -c user.email=tour@example.invalid commit -q -m 'Initial commit'",
  "printf 'export const palette = \"aqua-prism\";\\nexport const accent = \"#087e9b\";\\n' > src/theme.ts",
].join(" && ");

const dockFilesSetup = [
  "mkdir -p src",
  "printf 'export const DOCK_DEFAULT = 400;\\nexport const PANE_MIN = 420;\\n' > src/dock.ts",
  "printf 'Side panel and /btw verification notes.\\n' > notes.md",
].join(" && ");

const recordedThemeTools = [
  {
    name: "edit",
    args: { path: "src/theme.ts" },
    result: {
      content: text("Updated src/theme.ts"),
      details: {
        path: "src/theme.ts",
        diff: [
          "@@ -1 +1,2 @@",
          " export const palette = \"aqua-prism\";",
          "+export const accent = \"#087e9b\";",
        ].join("\n"),
      },
    },
  },
];

export default {
  version: "1.0.0",
  updateFixture: { ompUpdate: false },
  models: [
    { id: "second", name: "Second fixture", reasoning: false },
  ],
  chats: [
    {
      id: "brand-shell-composer",
      title: "01 Redesign shell, composer and profiles",
      pane: "diff",
      setup: brandShellSetup,
      files: ["README.md", "src/theme.ts"],
      recordedTools: recordedThemeTools,
      prompts: [[
        "fixture notes",
        "Check the Prism Aperture brand mark, Aqua Prism palette (Schibsted Grotesk and Sono), ink sidebar with folder icons and normal-flow project rows, single-row composer, and account monograms.",
        "",
        "1. Inspect the titlebar, ink sidebar, and `24px` status bar (`10.5px` monospace): expand and scroll project groups under **Projects** to confirm rows remain in normal flow without overlapping headers, check folder glyphs beside project names, and note `ChatStatusMark` states (orbital working ring, breathing robot for helper runs, pulsing gold question icon, green unseen finish ring).",
        "2. Resize the window toward its `1040x660` minimum bounds to confirm controls and sidebar elements stay clear without crowding.",
        "3. Inspect the single-row composer toolbar: check `@lobehub/icons` brand-colored `ProviderMark` triggers, the four-bar `ThinkingGlyph`, the `.vo-composer-ring` single focus border (and spectral halo + red `.vo-stop-stroke` progress ring while replying to `fixture helper-work`), and click the context ring to inspect the compact `344px` Context popover with its `84px` donut chart.",
        "4. With two or more OAuth accounts for a provider, confirm `AccountButton` renders a 1 to 2 letter colored monogram badge in the toolbar and opens **Customize profile colors…**.",
      ].join("\n")],
    },
    {
      id: "dock-panels-btw",
      title: "02 Attached dock, pane glide and side questions",
      pane: "files",
      setup: dockFilesSetup,
      files: ["src/dock.ts", "notes.md"],
      prompts: [[
        "fixture notes",
        "Check the flush attached 400px side panel, 36px top rail, replace-mode transitions, split-view column floor, and frosted /btw drawer.",
        "",
        "1. Confirm the side panel attaches flush (`400px` default, draggable from `296px` to `640px`) and switch tabs in the `36px` top rail (**Changes**, **Files**, **Tasks**, **Terminal**, plus **More panels**): inactive tabs show only their icon with a floating bottom hover tooltip (and no rail scrollbars), while clicking a tab expands its active pill label.",
        "2. Watch pane and chat switches use `PresenceSwap` (`mode=\"replace\"`) without an empty flash, and open split view (`Cmd+\\` / `Ctrl+\\`) to confirm each column enforces a `420px` minimum width with subtle dim opacity on the unfocused pane.",
        "3. Run `/btw` in a live chat to inspect the frosted bottom drawer over the dimmed transcript and confirm Escape or Done puts it away cleanly.",
      ].join("\n")],
    },
    {
      id: "settings-modal-themes",
      title: "03 Frosted settings modal, search and themes",
      pane: "tasks",
      prompts: [[
        "fixture notes",
        "Check the centered frosted Settings modal, grouped rail navigation, global search across UI and cfg:// keys, live SWR sync pill, Appearance palettes, and Providers swatches.",
        "",
        "1. Open **Settings** (`Cmd+,` / `Ctrl+,`): confirm the centered frosted modal (`vo-frost-modal`), grouped rail (**App**, **Agent**, **Context & tools**, **System**), header `Synced` / `Saving…` / `Sync failed` SWR status pill, explicit close button, backdrop dismissal, `Escape` closing, and `Tab` focus trapping.",
        "2. Type `monogram` or `display.` in the modal search box: confirm curated controls and live `cfg://` keys appear together, the header shows **Where these settings apply** when a project is active, and unsaved section drafts still trigger **Discard your changes?** when leaving search for another section.",
        "3. Open **Settings > Appearance > Colors** to switch between `Aqua Prism`, `Ocean`, `Forest`, `Plum`, `Ember` and `Rose`, and open **Settings > Providers** to adjust per-account monogram color swatches.",
      ].join("\n")],
    },
    {
      id: "home-setup-about",
      title: "04 Home screen, setup wizard and About",
      pane: "files",
      setup: "printf '# visual-omp 1.0.0\\n\\nRequires omp 19.4.0 through 19.6.1.\\n' > notes.md",
      files: ["notes.md"],
      prompts: [[
        "fixture notes",
        "Check the Home screen radial veil and staggered spectral PingField, Setup wizard footer, Settings > About (1.0.0), and test coverage notes.",
        "",
        "1. Switch to **Home**: confirm the `44px` active Prism Aperture mark and `HomeComposer` read cleanly over the radial veil and staggered spectral `PingField` background animation in light and dark modes.",
        "2. Choose **Help > Run setup again** to inspect the borderless `SetupWizard` footer margins and updated `MiniShell` preview.",
        "3. Open **Settings > About** to verify `visual-omp 1.0.0` and `omp 19.6.1` (`19.4.0` minimum floor). Note: regenerating `assets/readme/` GIFs and banners is deferred to `1.0.1`, and `build/icon.icns` regeneration from `assets/icon-macos.svg` runs on macOS via `iconutil`.",
        "4. Test-backed checks not exercised by this fixture: Aqua Prism and preset theme WCAG contrast and palette derivation (`src/renderer/src/theme/palette.test.ts`, `src/shared/themes.test.ts`), centered Settings modal focus trap, leave guard, SWR cache and shortcut isolation (`src/renderer/src/features/manage/settings/SettingsPage.test.tsx`, `src/renderer/src/features/manage/settings/useOmpSettings.test.ts`, `src/renderer/src/features/manage/swrCache.test.ts`, `src/renderer/src/features/palette/Shortcuts.test.ts`), sidebar normal-flow rows (`src/renderer/src/shell/Sidebar.test.ts`), dock layout and split selection (`src/renderer/src/shell/Dock.test.ts`, `src/renderer/src/state/app.dock.test.ts`, `src/renderer/src/state/savedLayout.test.ts`), `/btw` motion composition (`src/renderer/src/features/btw/BtwMotionComposition.test.ts`), and `accountColors` preference validation (`src/main/prefs.test.ts`, `src/renderer/src/features/session-tools/AccountButton.test.ts`).",
      ].join("\n")],
    },
  ],
};
