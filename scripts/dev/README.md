# Development scripts

## Release tour

Before tagging a release, the owner tests a development build with ready-made chats for its changes. The integration owner runs the tour from the commit being considered for release:

```sh
npm run tour
```

The default manifest is `tours/1.1.0.mjs`. Select another release with `npm run tour -- --release X.Y.Z` after adding its manifest. The 1.0.7, 1.0.6, 1.0.5, 1.0.4, 1.0.3, 1.0.2, 1.0.1, 1.0.0, 0.9.0, 0.8.15, 0.8.14, 0.8.13, 0.8.12, 0.8.10, 0.8.5, 0.8.4, 0.8.3, 0.8.2, 0.8.1, 0.8.0, 0.7.18, 0.7.17, 0.7.16, 0.7.14, 0.7.13, 0.7.12, 0.7.11 and 0.7.10 patch tours and extended 0.7.9 tour remain available with their release flags. Close any existing development instance first. The tour starts `npm run dev`; subagents must use the headless preparation command instead.

### Requirements

Use Node.js 22 or later, the repository's existing dependencies, Python 3 as `python3`, and git. The default 1.1.0 tour requires omp 19.9.1 (pass an omp 19.9.1 executable with `--omp /absolute/path/to/omp` if PATH points at an older build) to verify `Settings > About` version reporting, `/text-tools`, `/dose`, updated `/extended-context` and `/reload`, model presets, 10-category context breakdowns, media and 3D mesh previews, permission gating, thinking headlines, `ShellView`, unified `BtwCard` asides, and usage updates. The 1.0.7 tour requires omp 19.8.11 (pass an omp 19.8.11 executable with `--omp /absolute/path/to/omp` if PATH points at an older build) to verify `Settings > About` version reporting alongside the `1.0.7` TSP stream filtering and bounded in-place recovery checks. The 1.0.6 tour requires omp 19.8.11 (pass an omp 19.8.11 executable with `--omp /absolute/path/to/omp` if PATH points at an older build) to verify `Settings > About` version reporting alongside the `1.0.6` pinned omp update checks. The 1.0.5 tour requires omp 19.8.11 (pass an omp 19.8.11 executable with `--omp /absolute/path/to/omp` if PATH points at an older build) to verify `Settings > About` version reporting, `/usage` `[:credit-id]` hints from `19.8.10`, `BtwNote` separation from mid-turn asides, guarded floating PTY console actions, and multi-credit reset selection. The 1.0.4 tour requires omp 19.8.9 (pass an omp 19.8.9 executable with `--omp /absolute/path/to/omp` if PATH points at an older build) to verify `Settings > About` version reporting, `/wrapped` removal on `19.8.4+`, folded aside cards, and `omp 19.8.9` parity checks. The 1.0.3 tour requires omp 19.8.2 (pass an omp 19.8.2 executable with `--omp /absolute/path/to/omp` if PATH points at an older build) to verify `Settings > About` version reporting and `/live` descriptions directly alongside the `1.0.3` Windows update warning and `omp 19.8.2` parity checks. The 1.0.2 tour requires omp 19.7.1 (pass an omp 19.7.1 executable with `--omp /absolute/path/to/omp` if PATH points at an older build) to verify `Settings > About` version reporting directly alongside the `1.0.2` inline action updates. The 1.0.1 tour requires omp 19.7.0 (pass an omp 19.7.0 executable with `--omp /absolute/path/to/omp` if PATH points at an older build) to test `/refresh`, Tern dialog updates and Settings > About version reporting directly alongside the v1.0.1 fixes. The 1.0.0 and 0.9.0 tours require omp 19.6.1 (while the 0.8.15 tour needs omp 19.4.11) to check the v1.0.0 redesign alongside `/precise`, `Persistent` thinking effort, `/modelpreset clear`, `/perf`, `/debug`, `/secrets`, `/branch`, `/compact`, `/resume` `@agy`, `/shake`, `/schedule`, `/pause`, `/session info`, `/tan`, `/add-dir` and Settings > About version reporting directly (pass an omp 19.6.1 executable with `--omp /absolute/path/to/omp` if PATH points at an older build). The 0.8.14 tour needs omp 19.4.8 to check collab Continue resume (`input.continueShortcuts: []`), `/cd`, `/loop` and Settings > About version reporting directly (pass an omp 19.4.8 executable with `--omp /absolute/path/to/omp` if PATH points at an older build). The 0.8.13 tour needs omp 19.4.4 to check `/sampling`, `/secrets`, `/session unpin` and Settings > About directly (pass an omp 19.4.4 executable with `--omp /absolute/path/to/omp` if PATH points at an older build). The 0.8.12 tour needs omp 19.4.0 or later for `/schedule` prompts; pass an omp 19.4.1 executable with `--omp /absolute/path/to/omp` to verify the 19.4.1 version report directly in Settings > About. The 0.8.10 tour needs omp 19.4.0 or later for swipe-card `<booldeck>` forms, modeless `@` mention pickers, `/ultrafast`, `/schedule` and the 690K compaction ceiling. The 0.8.5 tour needs omp 19.1.0 or later for plan review and bash step mode. If PATH omp is older, pass a separate executable with `--omp /absolute/path/to/omp`. The 0.8.4 tour needs omp 19.0.0 or later for its `?` side-question shortcut; its other chats work with omp 18.18.3 or later. The remaining minimums are omp 18.22.1 for the 0.8.3 Wrap lines check, 18.22.0 for the 0.8.2 model switcher and plan review, 18.18.3 for the 0.8.1 HTML-form questions, 18.19.0 for 0.8.0, and 18.18.8 for 0.7.18. The 0.7.16 and 0.7.14 tours use omp 18.18.7. The 0.7.13 tour uses 18.18.6; the 0.7.12 tour uses 18.18.3 for HTML-form questions; earlier tours use 18.17.0. The small 1.1.0, 1.0.7, 1.0.6, 1.0.5, 1.0.4, 1.0.3, 1.0.2, 1.0.1, 1.0.0, 0.9.0, 0.8.15, 0.8.14, 0.8.13, 0.8.12, 0.8.10, 0.8.5, 0.8.4, 0.8.3, 0.8.2, 0.8.1, 0.8.0, 0.7.18 and 0.7.17 tours need neither ffmpeg nor LibreOffice. The 0.7.13 and 0.7.12 tours require ffmpeg with libx264 for their large-video samples. The 0.7.16, 0.7.14, 0.7.11 and 0.7.10 tours need neither ffmpeg nor LibreOffice. The extended 0.7.9 tour requires ffmpeg with libx264, and LibreOffice is needed for its Office-conversion Quit check. No dependency installation or provider sign-in is part of preparation.

To select a separate omp installation without changing the owner's installation, pass `--omp /absolute/path/to/omp` or set `OMP_FIXTURE_BINARY`. The tour uses that executable for preparation, saves it in `tour.json` and the scratch app profile's omp preference, and prepends its directory to the isolated PATH for generators and the development app. `--resume` reuses the saved executable and PATH selection. Without an absolute executable path, PATH keeps its existing behavior. For the 0.7.16 tour with a separate omp 18.18.7 binary:

```sh
npm run tour -- --prepare-only --release 0.7.16 --omp /tmp/omp-18.18.7-bin/omp
```

### What the command prepares

The command creates a new temporary root and starts the loopback fixture provider on a free port. It runs omp in `rpc-ui` mode against local fixture models to create sessions and outputs. It gives each chat its check title through omp's `set_session_name` RPC command, parses the saved JSONL and checks expected output files. When a manifest includes questions, helpers or recorded tool-card examples, it also prepares their declared fixture data. It writes:

- `tour.json`, containing the release, omp version, chat paths, tools and questions.
- `tour-layout.json`, containing the app's Current chats and each chat's side panel.
- `app-profile/preferences.json`, which skips first-run setup in this disposable profile, enables live previews and disables crash reporting.

The development app reads `VOMP_TOUR_CHATS=<absolute tour-layout.json>` through `app:info`. This startup option is ignored when `app.isPackaged` is true. It requires an absolute `VOMP_DEV_PROFILE`, a matching fixture marker, and seed file, profile, chat and session paths inside the fixture root, with symlinks resolved. Main returns an allowlisted layout whose active project comes from its validated tabs; arbitrary seed fields and expanded project paths are discarded. The renderer reuses its saved-layout parser and session controllers, opens the first chat and puts every tour chat in Current chats. The normal layout then persists through the app's own localStorage. No DevTools connection is required.


### The 1.1.0 tour

Each chat runs in its own folder under the tour root. Run the tour with omp 19.9.1 (`--omp /path/to/omp` if PATH points at an older build).

| Chat | Checks |
| --- | --- |
| 01 omp 19.9.1 commands, presets, and context | Open **Settings > About** to confirm `v1.1.0`, `omp 19.9.1` and the `19.4.0` floor, verify `/text-tools`, `/dose` and updated `/extended-context` and `/reload` entries (97 active builtins out of 101 catalog entries), inspect the model picker Presets section (`/modelpreset switch` and `/modelpreset clear`), inspect the 10-category context breakdown and live compaction tick marks with `aria-describedby`, and check omp's default TSP prompts for `paste.autoFileThreshold` and `text-tool-call-consent`. |
| 02 Media previews, 3D meshes, and permissions | Inspect the recorded `generate_media`, `read` (`mediaPath` on `assets/tetra.obj`) and `eval` (`mediaPaths` on `assets/triangle.stl`) cards, confirm lazy `MeshPreview` rendering, `UnsupportedMeshCard` wrapping and native `<audio>`/`<video preload="metadata">` playback via `vomp-preview:` grants, keep `eval` audio and 3D paths in `relatedPaths` for Outputs, and check **Settings > Permissions** gating `media` on `omp >= 19.9.0` (or unknown) and `generate_image` on `omp < 19.9.0`. |
| 03 Thinking headlines, ShellView, asides, and usage | Check flowing headline-only reasoning summaries, left-aligned `ShellView` with right-side markers and `< 480px` container wrapping, unified `BtwCard` mid-turn asides, `omp.ask.card` and `omp.swipe-deck` dock exclusion, scoped `changed-default` card keyboard controls, `omp.mcp.line` and `omp.mcp.auth-link` recognition, Codex purchased credits, Stencil `tier: "media"` status-bar exclusion, StepFun provider labels, Devin `ACU` and `Spend (USD)` qualifiers, default `<email>'s Organization` suppression, and **Settings > About > Read release notes** for `v1.1.0`. |
| Covered by tests | `ompUpdates.test.ts`, `omp-builtin-commands.test.ts`, `compat.live.test.ts`, `session.test.ts`, `btw.test.ts`, `view-state.test.ts`, `btwAsides.test.ts`, `NodeView.test.ts`, `parse.test.ts`, `planUsage.test.ts`, `PlanLimits.test.tsx`, `PlanUsageStatus.test.tsx`, `pickers.test.ts`, `ContextControls.test.tsx`, `tools.test.ts`, `preview-protocol.test.ts`, `PermissionsSection.test.ts`, `MeshPreview.test.ts`, `media-source.test.ts`, `derive.test.ts`, `subjects.test.ts`, `eval.test.ts`, `read.test.ts`, `ThinkingBlock.test.tsx`, `ShellView.test.ts`, `releaseHighlights.test.ts`, `release-notes.test.mjs` and `release-tour.test.mjs`. |

### The 1.0.7 tour

Each chat runs in its own folder under the tour root. Run the tour with omp 19.8.11 (`--omp /path/to/omp` if PATH points at an older build).

| Chat | Checks |
| --- | --- |
| 01 TSP stream filtering and in-place recovery | Open **Settings > About** to confirm `v1.0.7`, `omp 19.8.11` and the `19.4.0` floor, review early TSP verb filtering (`acceptVerbs: TSP_ACCEPTED_VERB_SET`), the 16 MiB chunked payload cap, bounded overflow tombstones (`MAX_TSP_DISCARDED_CHUNKS = 64`), 30-second idle chunk eviction (`DEFAULT_TSP_CHUNK_TIMEOUT_MS`) with `resetChunks()` on fresh `hello` epochs, embedded `ESC` truncation recovery under Windows ConPTY, bounded in-place semantic screen recovery via `reportTransportError` and `suppressOpErrors`, and **Settings > About > Read release notes** for `v1.0.7`. |
| Covered by tests | `src/main/omp/tsp/stream.test.ts`, `src/main/omp/tsp/session.test.ts`, `src/main/omp/host.test.ts`, `releaseHighlights.test.ts`, `release-notes.test.mjs` and `release-tour.test.mjs`. |

### The 1.0.6 tour

Each chat runs in its own folder under the tour root. Run the tour with omp 19.8.11 (`--omp /path/to/omp` if PATH points at an older build).

| Chat | Checks |
| --- | --- |
| 01 Pinned omp updates when upstream exceeds the ceiling | Open **Settings > About** to confirm `v1.0.6`, `omp 19.8.11` and the `19.4.0` floor, confirm capped updates show `v19.8.11 is available for this version of visual-omp. omp v19.8.12 needs a newer version of visual-omp.` with **Update omp** enabled (via `VOMP_UPDATE_FEED` or tests), verify Setup shows the pinned installer command and post-upgrade auto-updates run for capped updates, review pinned bun, npm, mise and signed Stencil binary installs plus Homebrew and Nix pre-flight refusal, and open **Settings > About > Read release notes** for `v1.0.6`. |
| Covered by tests | `ompUpdates.test.ts`, `AboutSection.omp.test.ts`, `UpdateSheets.omp.test.ts`, `SetupScreen.test.ts`, `updates.installed.test.ts`, `updates.omp.test.ts`, `src/main/services/omp-pinned.test.ts`, `src/main/features/updates/omp-pinned.test.ts`, `releaseHighlights.test.ts`, `release-notes.test.mjs` and `release-tour.test.mjs`. |

### The 1.0.5 tour

Each chat runs in its own folder under the tour root. Run the tour with omp 19.8.11 (`--omp /path/to/omp` if PATH points at an older build).

| Chat | Checks |
| --- | --- |
| 01 omp 19.8.11 commands, BtwNote and console guards | Open **Settings > About** to confirm `v1.0.5`, `omp 19.8.11` and the `19.4.0` floor, type `/` to verify `/usage` shows the `[:credit-id]` reset hint and subcommand usage from `19.8.10`, review `BtwNote` replies wrapped in `SideAnswerShell` kept distinct from mid-turn asides plus inline `→` steer summaries, visible non-`muted` spans (`mono` styled by `NodeView.tsx`) and balanced backtick normalization, and confirm guarded `minimize` and `kill` console actions, `TerminalWindow` and `Minus` icons, `omp.btw.inject.action`, and read-only `btw-*` actions. |
| 02 Multi-credit resets and Fireworks Nexus usage | Review multi-credit saved reset selection (`ResetDialog` radio selector, `:credit-id` validation, account-level spend locking and `ResetFlow.spend()` eligibility checks; live spending requires signed-in accounts with banked resets), Usage updates (**Fireworks Nexus**, `meta.subscriptionPlan` fallback, clamped multi-account free-fraction pooling and over-100% styling), and **Settings > About > Read release notes** for `v1.0.5`. |
| Covered by tests | `ompUpdates.test.ts`, `omp-builtin-commands.test.ts`, `compat.live.test.ts`, `view-state.test.ts`, `btw.test.ts`, `tsp/session.test.ts`, `btwAsides.test.ts`, `state/session.test.ts`, `NodeView.test.ts`, `usage/parse.test.ts`, `usage/resets.test.ts`, `extensions/usage/resets.test.ts`, `planUsage.test.ts`, `releaseHighlights.test.ts`, `release-notes.test.mjs` and `release-tour.test.mjs`. |

### The 1.0.4 tour

Each chat runs in its own folder under the tour root. Run the tour with omp 19.8.9 (`--omp /path/to/omp` if PATH points at an older build).

| Chat | Checks |
| --- | --- |
| 01 omp 19.8.9 commands, folded asides and live voice | Open **Settings > About** to confirm `v1.0.4`, `omp 19.8.9` and the `19.4.0` floor, type `/` to verify `/wrapped` is hidden on `19.8.4+` (95 active builtins out of 99 catalog entries), and review minimizable/folded `omp.btw.aside` cards (accessible disclosure button name, kept `request` rows, error note tone, multi-line anchor preservation and `readOnly` suppression) plus guarded `aside-toggle` and `omp.app.live.controls` live voice actions (live voice calls require a realtime voice provider). |
| 02 Session role storage and kWh/debt usage | Review **Settings > Models & roles** compatibility with `modelRoleStorage: "session"` (file-based edits and preset undo default to `"global"` without an explicit scope), Usage names and formatting (**Neuralwatt**, **Sarvam Token Factory**, **SubQ**, four-decimal `kWh` amounts and negative USD debt balances; live balances require signed-in accounts), and **Settings > About > Read release notes** for `v1.0.4`. |
| Covered by tests | `ompUpdates.test.ts`, `omp-builtin-commands.test.ts`, `compat.live.test.ts`, `config.fallbacks.test.ts`, `usage/parse.test.ts`, `planUsage.test.ts`, `btwAsides.test.ts`, `view-state.test.ts`, `session.test.ts`, `NodeView.test.ts`, `releaseHighlights.test.ts`, `release-notes.test.mjs` and `release-tour.test.mjs`. |

### The 1.0.3 tour

Each chat runs in its own folder under the tour root. Run the tour with omp 19.8.2 (`--omp /path/to/omp` if PATH points at an older build).

| Chat | Checks |
| --- | --- |
| 01 Silent Windows NSIS updates and legacy warning | Open **Settings > About** to confirm `v1.0.3`, `updates with the Windows installer`, `omp 19.8.2`, and the amber warning noting an older all-users install at `C:\Program Files\visual-omp`; review `electron-builder.yml` (`oneClick: true`, `perMachine: false`, `$PLUGINSDIR\app-64.7z` Scoop archive), silent `will-quit` execution (`--updated /S --force-run /currentuser`), `cancelPendingAppUpdateLaunch` rollback recovery, immediate `nsis` `notUpdated` outcomes, and HKLM `WINDOWS_NSIS_APP_GUID` queries verified by tests. |
| 02 omp 19.8.2 aside cards, btw-inject and live voice | Type `/live` to verify `Start realtime voice mode (Codex or Stencil Cloud)` and confirm `19.8.2` in **Settings > About**; review bordered inline `omp.btw.aside` cards (no left-edge stripe), `BtwToMain` deduplication, count-based `steeringTarget: "aside"` settlement, `btw-inject` user-turn boundaries, `stencil` (`omp pass`) usage/reset parsing, and Wrapped `s`/`g` export key forwarding verified by unit tests. |
| Covered by tests | `after-pack.test.mjs`, `updates.test.ts`, `updates.download.test.ts`, `updates.nsis.test.ts`, `AboutSection.rollback.test.ts`, `btwAsides.test.ts`, `view-state.test.ts`, `NodeView.test.ts`, `NoticeRow.test.ts`, `notices.test.ts`, `turns.test.ts`, `find.test.ts`, `tree.test.ts`, `history.test.ts`, `subjects.test.ts`, `state/tsp/notices.test.ts`, `session.test.ts`, `ompUpdates.test.ts`, `omp-builtin-commands.test.ts`, `OmpScreen.test.ts`, `parse.test.ts`, `resets.test.ts` and `release-tour.test.mjs`. |

### The 1.0.2 tour

Each chat runs in its own folder under the tour root. Run the tour with omp 19.7.1 (`--omp /path/to/omp` if PATH points at an older build).

| Chat | Checks |
| --- | --- |
| 01 omp 19.7.1 reload, Wrapped and screen parity | Type `/rel` and `/wrap` to verify `/reload` (`[tree] [keep]`, `/refresh` alias) and `/wrapped [year]`, click **Refresh context** in the context popover to verify `/reload` on 19.7.1+ and slash cache invalidation, open `/wrapped` to check `omp.app.screen` keyboard forwarding and `omp.title` display headings while `Tab`, `Escape` and controls stay local, and review generic overlay `meta`/`end` headers and seasonal startup `omp.overlay.wrapped` coverage. |
| 02 Inline tool actions, About and README | Hover or focus the folded `bash`, `read` and `edit` group (`3 tool calls` in Normal view: **Copy**, **Rewind to here**, **Fork from here**) and switch Transcript view to Verbose for individual `bash` (**Copy**, **Rewind to here**, **Fork from here**) and `read`/`edit` (**Rewind to here**, **Fork from here**) rows without blank gaps underneath, check **Settings > About** (`1.0.2`, `omp 19.7.1`, `19.4.0` floor), and confirm `README.md`, `assets/readme/banner.png` and the ten 25 fps WebP demos in `docs/images/` show the 1.0 interface. |
| Covered by tests | `WrappedOfferBanner.test.tsx`, `ContextControls.test.tsx`, `NodeView.test.ts`, `OmpScreen.test.ts`, `Transcript.actions.test.tsx`, `session.test.ts`, `view-state.test.ts`, `omp-builtin-commands.test.ts`, `ompUpdates.test.ts` and `slash.test.ts`. |

### The 1.0.1 tour

Each chat runs in its own folder under the tour root. Run the tour with omp 19.7.0 (`--omp /path/to/omp` if PATH points at an older build).

| Chat | Checks |
| --- | --- |
| 01 omp 19.7.0 commands, dialogs and parity | Check `/` slash completion for `/refresh` (and cache refresh after `/refresh` or clicking **Refresh context** in the context popover), inspect the recorded expired `wait` row (`Wait timed out` with a struck icon and no extra detail body) alongside recorded `edit` tool output, check commit hash chips such as `4c9286c` beside plain hex code spans, confirm button-only hook confirmations show `Yes` and `No` in order without leaking empty `omp.dock.dialog` wrappers to **View omp screen**, check dock approval prompts without `omp.approval.choices`, and verify live/manual `/live` voice turns (`live-transcript`), `live-delegation` notices, semantic closeable icon tabs, hidden menu items, expired tool headings and stacked hatched meters. |
| 02 Memory list width, About and test notes | Open **Settings > Memory** across **Memories** and **Mental models** to verify both lists track the `clamp(192px, 38%, 280px)` width cleanly alongside their reader panes, check **Settings > About** (`1.0.1`, `omp 19.7.0`, `19.4.0` floor), and review the cross-platform test notes and macOS README capture scope (`docs/images/` WebP recordings and `assets/readme/banner.png` require running a live Electron build on macOS). |
| Covered by tests | `session.test.ts`, `hook-answers.test.ts`, `question-match.test.ts`, `view-state.test.ts`, `ompDialogTsp.test.ts`, `NodeView.test.ts`, `omp-builtin-commands.test.ts`, `ompUpdates.test.ts`, `MemorySection.test.tsx`, `files.test.ts`, `mnemopi.test.ts`, `main-loop.test.ts`, `watch.linux.test.ts`, `locate.test.ts`, `windows-probe.test.ts` and `host-polling.test.ts`. |

### The 1.0.0 tour

Each chat runs in its own folder under the tour root. Run the tour with omp 19.6.1 (`--omp /path/to/omp` if PATH points at an older build).

| Chat | Checks |
| --- | --- |
| 01 Redesign shell, composer and profiles | Check Prism Aperture mark, Aqua Prism palette (`Schibsted Grotesk` and `Sono`), ink sidebar with folder icons and normal-flow project rows, `ChatStatusMark` icons, `24px` status bar, `1040x660` min window size, single-row composer with `@lobehub/icons` provider marks, `.vo-composer-ring` + red Stop ring, `344px` Context popover (`84px` donut) and `AccountButton` monograms. |
| 02 Attached dock, pane glide and side questions | Inspect the flush `400px` side panel (`296` to `640px`), `36px` top rail click-expanded pill and bottom hover tooltips, `PresenceSwap` replace transitions, `420px` split column floor, and frosted `/btw` drawer. |
| 03 Frosted settings modal, search and themes | Open centered frosted **Settings** modal (`vo-frost-modal`), test `Tab` focus trap, global UI + `cfg://` search with project scope switch and leave guard preservation, header SWR sync pill, Appearance theme presets (`Aqua Prism` through `Rose`) and Providers monogram swatches. |
| 04 Home screen, setup wizard and About | Inspect Home `44px` active mark over radial veil and staggered `PingField`, **Help > Run setup again** borderless `SetupWizard` footer + `MiniShell`, and **Settings > About** (`1.0.0`, `omp 19.6.1`, `19.4.0` floor). README captures remain deferred to `1.0.1`. |
| Covered by tests | `palette.test.ts`, `themes.test.ts`, `SettingsPage.test.tsx`, `useOmpSettings.test.ts`, `swrCache.test.ts`, `Shortcuts.test.ts`, `Sidebar.test.ts`, `Dock.test.ts`, `app.dock.test.ts`, `savedLayout.test.ts`, `BtwMotionComposition.test.ts`, `prefs.test.ts` and `AccountButton.test.ts`. |

### The 0.9.0 tour

Each chat runs in its own folder under the tour root. Run the tour with omp 19.6.1 (`--omp /path/to/omp` if PATH points at an older build).

| Chat | Checks |
| --- | --- |
| 01 Action bar, retry and queue | Check reply action bar (**Copy** submenu, **Rewind to here**, **Fork from here**), use **Stop reply** on `fixture helper-work` to test inline **Retry**, queue a **Send now** steering prompt to verify the banner and badge clear on completion (`BUG-01`), switch the four core panel tabs in one click (and **Outputs** under **More panels**), type `helper` into `Filter files…`, and verify project-scoped shell tabs in **Terminal**. |
| 02 Context breakdown, options and schedule | Click the composer context ring for **What uses context** and `/shake` (**Trim context now**), switch `/fast`, `/ultrafast` or `/slow` from composer runtime options, schedule a message via **Schedule message…**, and run `/pause` to check **Agents paused.** and **Resume**. |
| 03 Chat-scoped commit, roots and notes | Open **Commit changes** (from the status bar branch menu or Command Palette) to verify **Only this chat's changes** isolates `chat-edited.ts` from `peer-edited.ts`, run `/add-dir ../extra-root` to verify multi-root folders in **Files**, and add inline margin notes via a line's `+` gutter button in **Files**. |
| 04 Learned skills, mental models and commands | Inspect **Settings > Skills & plugins** (**Learned** filter) and **Settings > Memory** (**Mental models** tab), test `/session info`, `/secrets`, `/precise`, `Persistent` thinking effort, `/modelpreset clear`, `/resume @agy` and `/tan`, and check **Settings > About** for `visual-omp 0.9.0` and `omp 19.6.1` (`19.4.0` floor, Classic terminal retired). |
| Covered by tests | `Transcript.actions.test.tsx`, `sessionQueue.test.ts`, `QueueTray.test.ts`, `Dock.test.ts`, `FilesPane.test.ts`, `ErrorBoundary.test.tsx`, `ContextControls.test.tsx`, `RuntimeOptions.test.tsx`, `SchedulePopover.test.tsx`, `QueueTray.scheduled.test.tsx`, `SessionDialogs.test.tsx`, `PlanReviewCard.test.ts`, `TreeSheet.test.ts`, `app-protocol.test.ts`, `app-origin.test.ts`, `after-pack.test.mjs`, `ipc-schemas.test.ts`, `main-data-client.test.ts`, `socket.worker.test.ts`, `window.test.ts`, `virtualLines.test.ts`, `idleHibernation.test.ts`, `predict.test.ts`, and `compat.live.test.ts`. |

### The 0.8.15 tour

Each chat runs in its own folder under the tour root. Run the tour with omp 19.4.11 (`--omp /path/to/omp` if PATH points at an older build).

| Chat | Checks |
| --- | --- |
| 01 Ask result images | Expand both recorded `ask` cards (question-list card and `Visual check` form card), confirm each displays a teal PNG thumbnail below its answer, and click a thumbnail to verify it opens in the in-app zoomable image viewer without opening an external browser tab. |
| 02 Published background bash jobs | Inspect the **Tasks** side panel (open by default) and confirm both published `cmd &` child jobs (`npm run dev` and `tail -f app.log`) appear under Background jobs with `npm run dev` completed (`built ok`, exit code `0`) and `tail -f app.log` separated into its own row. |
| 03 Slash commands and omp 19.4.11 | Type `/` to check `/perf` and the updated `/branch` description; type `/perf ` to check `[days]` and `/resume ` to check `@agy`; type `/debug ` to check the 14 debug subcommands; type `/secrets ` to check `/secrets rm <name>\|#<n>`; type `/compact ` to check `handoff`, `shake`, `smolscan`, `remote`, `snapcompact` and `soft` (with session-gated `spotlight` omitted on the fixture model); and open **Settings > About** to confirm `omp 19.4.11`. |
| Covered by tests | `src/renderer/src/tool-render/tools/ask.test.ts` covers `ask` result images, `blob:sha256` `panes:readBlob` loading and unmount cleanup; `src/renderer/src/features/panes/derive.test.ts` and `src/renderer/src/features/panes/TasksPane.test.ts` cover promoted bash `partialResult.content`, `details.backgroundJobs` children, cross-process `session_exit` and `processStartedAt` archiving, live poll timestamp guards and process-scoped Tasks row keys; `src/main/omp/native-composer.test.ts`, `src/renderer/src/chat/composer/ComposerTags.test.tsx` and `src/renderer/src/chat/composer/ComposerCompact.test.tsx` cover live `/compact ` completion, `spotlight` gating and Escape cancellation; `src/main/features/skills/parse.test.ts` and `src/main/features/mcp/settings.test.ts` cover `enabledExtensions` precedence and atomic YAML updates; `src/renderer/src/features/extensions/usage/planUsage.test.ts` covers **Google AI Ultra**; `src/renderer/src/features/tsp/OmpScreen.test.ts` covers `prefs` menu-row editing and `runs: 2` tape-row rendering while `npm run typecheck` checks vendored TSP and wire type additions (`TspTapeCommand`, `SessionState.isCompacting` and `isRetrying`, `AgentProgress` bash commands and 14 `omp.*` roles); `src/main/services/omp-builtin-commands.test.ts` and `src/shared/ompUpdates.test.ts` cover built-in commands and the `19.4.11` ceiling; and `src/main/omp/compat.live.test.ts` checks live RPC commands with `OMP_BIN` and compares the collab protocol number against matching source when `OMP_WIRE_SOURCE` is set. |

### The 0.8.14 tour

Each chat runs in its own folder under the tour root. Run the tour with omp 19.4.8 (`--omp /path/to/omp` if PATH points at an older build).

| Chat | Checks |
| --- | --- |
| 01 Background job retry status | Expand the recorded `wait` card and confirm the first running job displays `retrying 2/5 in 4.2s: rate limit 429`, the second running job displays `retrying 1/3` without a wait duration or colon, and the completed job suppresses its stale retry field. |
| 02 Continue with empty shortcuts | With `input.continueShortcuts: []` configured in the tour's `config.yml`, send `fixture helper-work`, click **Stop** while the bash step runs, then open the **chat header menu** (`...`) and select **Continue** to confirm collab `{ t: "resume" }` resumes the turn without appending a literal `.` message. |
| 03 Slash commands and omp 19.4.8 | Type `/` to check the `/cd` alias for `/move` and updated `/loop` description (one-time steering while running, `/loop <prompt>` to replace its prompt, bare `/loop` to disable it), and open **Settings > About** to confirm the selected `omp 19.4.8` version is displayed. |
| Covered by tests | `src/renderer/src/tool-render/tools/job.test.ts` covers `wait`/`job` snapshot retry lines; `src/renderer/src/collab/lib/client.test.ts`, `src/renderer/src/state/session.test.ts`, `src/renderer/src/state/continue.test.ts`, `src/main/omp/native-extension.test.ts` and `src/main/omp/tsp/retire.live.test.ts` cover collab `{ t: "resume" }`, empty `continueShortcuts`, error recovery and `< 19.4.8` fallback; `src/renderer/src/features/session-tools/navigate-tsp.test.ts` and `retire.live.test.ts` cover `/tree` Branches-to-All switching for entries omitted from **Branches**; `src/renderer/src/features/panes/helperJobs.test.ts` covers file-identity and record-boundary rotation resets; `src/main/omp/tsp/session.test.ts` covers main ignoring stylesheet `s` frames and keeping unadvertised `el` fallbacks; `src/renderer/src/features/tsp/nodes/NodeView.test.ts` and `OmpScreen.test.ts` cover `newspaper` startup changelog card icons, muted card `meta` subtitles and `omp.picker.sessions` fork trees (with `col.count` typed in `src/shared/tsp.ts` without rendering the count); `src/main/services/omp-builtin-commands.test.ts` and `src/shared/ompUpdates.test.ts` cover `/cd`, `/loop` and the `19.4.8` support ceiling (`ompUpdate: false` always shows already up to date in the tour). |

### The 0.8.13 tour

Each chat runs in its own folder under the tour root. Run the tour with omp 19.4.4 (`--omp /path/to/omp` if PATH points at an older build).

| Chat | Checks |
| --- | --- |
| 01 Structured prompts, Copy and Find | Open `rich-text-checks.md` in Files for the exact search strings (kept outside the transcript), inspect the recorded `UserMessage.richText` chips (`@s:stripe_key`, `Secret #2`, `Image #4`, `Video #1`, `^Claude Opus`, `/skill:deploy`, `Fallback Docs`, expanded nested paste), verify Copy message copies sanitized chip labels rather than raw masked content, and press `Cmd+F` (`Ctrl+F`) to verify Find in chat matches rendered labels while returning 0 matches for masked content. |
| 02 Incomplete bash output warnings | Verify collapsed bash headers read `(output incomplete)` for both exit-0 (`npm run build`) and exit-1 (`npm test`) runs, then expand both and the nested `grep` bash card to confirm the amber **Output incomplete** badge appears in each. |
| 03 Slash commands and omp 19.4.4 | Type `/` to check `/sampling`, `/secrets`, `/model [model]`, `/switch` (`:speed`), `/slow [on|off]` and `/session unpin`, run `/sampling`, `/dirs` and `/secrets list`, and open **Settings > About** to confirm `omp 19.4.4`. |
| Covered by tests | `src/renderer/src/chat/transcript/Transcript.test.ts`, `Transcript.memo.test.tsx` and `find.test.ts` cover `UserMessage.richText` chips, Copy and Find masking; `src/renderer/src/chat/friendly.test.ts`, `ToolCard.test.ts` and `src/renderer/src/tool-render/tools/bash.test.ts` cover `details.outputIncomplete`; `src/main/services/omp-builtin-commands.test.ts` and `src/main/omp/compat.live.test.ts` cover omp 19.4.2 through 19.4.4 slash commands and live RPC/wire parity; `src/shared/tsp/command-panels.test.ts` covers span hovercard, link and status-mark guards; `src/renderer/src/features/extensions/usage/planUsage.test.ts` covers **OpenCode Console**, **Umans AI** and **MiniMax CN**; `src/shared/ompUpdates.test.ts` covers the `19.4.4` support ceiling. |

### The 0.8.12 tour

Each chat runs in its own folder under the tour root. Run the tour with omp 19.4.0 or later (`--omp /path/to/omp` if PATH points at an older build).

| Chat | Checks |
| --- | --- |
| 01 Handoff to new chat | Test saved-chat handoff from the header menu or `Cmd+K` before sending (verifying the timed row and unsent `@` mention in the new chat), then send `fixture notes` and test live `/handoff` from the composer context ring or header menu. |
| 02 Find in chat | Press `Cmd+F` (or Chat > Find in Chat), search `zebra-token` to verify automatic expansion/collapse of folded tool cards and re-reveal after manual collapse, switch scopes across `All`, `Prompts` (`canary-prompt`) and `Tools`, and confirm `Escape` isolation with Side questions. |
| 03 Scheduled prompts and close guards | Send `fixture notes` and two `/schedule` prompts to check the composer Scheduled tray with inline Cancel, sidebar hover preview summary, and tab close / Quit warnings (without offering "Always stop working chats when quitting" while scheduled prompts exist). |
| 04 Chat diff filter and code editor | Switch Changes between **This chat** (`chat-edited.ts`) and **All changes** (`chat-edited.ts` + `peer-edited.ts`), verify draft comment preservation across filter switches, pick an editor in **Settings > General > Code editor**, and open a changed hunk line directly in that editor. |
| 05 Separate copies (worktrees) | Open **Manage separate copies…** from the status bar branch menu, Project overview or `Cmd+K`, inspect clean, dirty and locked worktrees created inside the tour root, open a new chat in `separate-copies-clean`, and remove the dirty and clean copies with confirmation and teardown guards. |
| 06 omp 19.4.1 and tool cards | Check **Settings > About** (pass an omp 19.4.1 binary with `--omp` to review 19.4.1 directly), recorded omp 19.4 tool cards, and sidebar hover previews across all tour chats. |
| Covered by tests | `src/renderer/src/features/tsp/nodes/NodeView.test.ts`, `src/main/omp/tsp/session.test.ts`, `src/shared/tsp/ask-form.test.ts`, `src/renderer/src/chat/transcript/Transcript.test.ts` and `src/shared/ompUpdates.test.ts` cover omp 19.4.1 `attachment` nodes, form `action:<id>` dismiss actions, `read-gallery`/`status-block` roles, `Thought for` thinking durations and the 19.4.1 support ceiling; `src/renderer/src/features/session-tools/handoffNewChat.test.ts` and `src/main/omp/session-handoff.test.ts` cover live and saved handoffs; `src/renderer/src/chat/transcript/TranscriptFindBar.test.tsx` and `find.test.ts` cover Find in chat; `src/renderer/src/chat/composer/QueueTray.scheduled.test.tsx`, `src/main/omp/host.test.ts` and `src/main/omp/native-bridge.test.ts` cover scheduled prompts and close/quit guards; `src/renderer/src/features/panes/chatDiffFiles.test.ts` and `src/main/services/editors.test.ts` cover the chat diff filter and preferred code editor; `src/main/git/worktrees.test.ts`, `worktree-guard.test.ts`, `watch.suspend.test.ts` and `src/renderer/src/features/git/WorktreesSheet.test.ts` cover linked worktrees and guarded removal. |

### The 0.8.10 tour

Each chat runs in its own folder under the tour root. Run the tour with omp 19.4.0 or later (`--omp /path/to/omp` if PATH points at an older build).

| Chat | Checks |
| --- | --- |
| 01 Send, mentions and commands | Send `fixture notes` to confirm native extension loading succeeds on omp 19.4.0 with no `PiTuiImportError` or `omp did not arm its input observation` error. Type `@notes` or send `fixture notes check @notes.md and #30` to confirm modeless `@` mention pickers do not block Send or open the omp screen. Type `/` to confirm `/ultrafast` and `/schedule` appear beside updated `/fast`, `/computer`, `/reload-plugins` and `/skills`, then check `? fixture notes` Side questions and Files. |
| 02 Booldeck swipe cards and forms | Send `fixture booldeck` and confirm Question 1 of 3 renders the `<mark>` highlight, `<kbd>` inline code and Mermaid diagram source with `Ship`, `Hold` and `Skip` choices and no Other input. Check `Skip (2)` disambiguation and **Skip this question** on Question 2, finish Question 3, then test `fixture booldeck` with `⌘J` in the omp screen and `fixture form` as a regression check. |
| 03 GitLab and tool cards | The saved `fixture notes` chat appends synthetic recorded tool cards in omp 19.3/19.4 formats beside existing `github` run-watch and nested `bash` cards: GitLab `pipeline_watch` across stages with `(allowed to fail)` and failed log tails, `mr_checkout` (`!42`, `reused`), `search_code` and an answered `<booldeck>` `ask` card. |
| 04 Compaction 690K ceiling and models | Send `fixture notes` on `Wide 1M fixture` (`1,000,000` context window), confirm the composer context ring shows `Default: 690K`, and verify **Settings > Models & roles > Compaction limits** previews `690K` (`The trigger is fixed.`) for blank while leaving `1m` (`850K`), `80%` (`800K`) and `f800k` (`800K`) uncapped. Switch to `Second fixture` and back to confirm model switching. |
| 05 Plan review, bash steps and About | Saved `fixture bash-visualization` cards open in Pseudo/Raw; send `fixture bash-visualization` again to check live step mode, run `/plan fixture plan-review` to verify Plan Review and open **Settings > About** to verify `19.4.0` with no automatic omp update toggle. |
| Covered by tests | `src/main/omp/native-extension.test.ts` and `src/main/omp/compat.live.test.ts` cover `omp 19.3/19.4` extension loading; `src/main/omp/tsp/view-state.test.ts` and `input.test.ts` cover `omp.mention-picker` and swipe-deck actions; `src/renderer/src/tool-render/tools/gitlab.test.ts` covers `gitlab` cards; `src/renderer/src/tool-render/tools/askForm.context.test.ts`, `askForm.test.ts`, `FormContext.test.ts`, `askSeries.test.ts`, `askSeriesStore.test.ts` and `AskSeriesCard.test.tsx` cover `<booldeck>`, `<mark>` and Mermaid context; `src/renderer/src/features/manage/roles/compactionModel.test.ts` and `src/renderer/src/features/compaction/ChatCompaction.test.ts` cover the 690K ceiling; `src/renderer/src/features/extensions/usage/planUsage.test.ts` covers `Kimi Global`, `ArkaneCloud` and Copilot AI Credits; `src/shared/ompUpdates.test.ts` covers the `19.4.0` support cap. |

### The 0.8.4 tour

Each chat runs in its own folder under the tour root. The 02 and 03 chats run their fixtures during preparation, so their saved replies show the checks when the app opens. Run the tour with omp 19.0.0 or later, which 04 needs.

| Chat | Checks |
| --- | --- |
| 01 Question form series | Send `fixture form`: the card shows Question 1 of 4 and no terminal key hints, and its footer holds Previous question, Skip and Next in one row. Previous question and Next question keep answers, Skip this question keeps the form's text for the headline, and Send answers sends all four at once. Send `fixture form` again and choose Cancel form and stop reply from the ⋯ menu beside the progress: omp stops its reply and the ask row reads Form was cancelled. On omp 19, Open omp screen while the card waits shows omp's own question card with no unknown-element notices. |
| 02 Pictures in replies | The saved `fixture embeds` reply shows two cards side by side at 45% width, one named by a relative path and one by its full path, a web image behind Load image, and link cards for a local page and example.com. |
| 03 File links from an earlier folder | The saved `fixture earlier-folder` reply names `Client Files/Return Email/return-email.txt`, relative to `earlier-folder-files` beside the chat's folder, which omp read earlier by its full path. The path is a link and opens the file. |
| 04 Side questions with ? | Send `? fixture notes What should I check first?`: Side questions opens with the question and the local model's answer, and the chat takes its next message right away. Once omp has started, a draft that starts with `?` and a question shows a note under the message box that it goes to omp as a side question. |
| Covered by tests | omp 19's raw output footer on bash cards (`src/renderer/src/tool-render/tools/bash.test.ts`), a waiting ask's row after a reload (`src/renderer/src/chat/transcript/Transcript.test.ts`, `askSeries.test.ts`), the `?` shortcut by the chat's omp version (`src/renderer/src/state/session.test.ts`, `src/main/omp/host.test.ts`, `src/renderer/src/chat/composer/composer.test.ts`), the helpers mark while omp blocks in `wait` (`src/renderer/src/shell/hooks.test.ts`), omp 19's question card in the omp screen (`src/main/omp/tsp/fixture-vocabulary.test.ts`, `src/shared/tsp/ask-form.test.ts`), the cancelled-form row (`src/renderer/src/chat/friendlyAsk.test.ts`), earlier tool folders for file links (`src/main/services/fileRefs.test.ts`, `src/renderer/src/chat/transcript/replyLinks.test.ts`) and form series layout and replay (`test-support/tsp/main/ui-gate.test.ts` with `TSP_UI_GATE=1` and `TSP_FORM_LAYOUT_GATE=1`, `src/renderer/src/chat/transcript/askSeriesStore.test.ts`, `AskSeriesCard.test.tsx`). |

### The 0.8.5 tour

Each chat runs in its own folder under the tour root. The saved chats use the local fixture provider. Run the tour with omp 19.1.0 or later for the plan review and bash step checks.

| Chat | Checks |
| --- | --- |
| 01 Send now tray | The tour turns off omp's bash auto-background (`bash.autoBackground.enabled`), because omp 19.1 otherwise moves a running bash command to the background as soon as a Send now message arrives and delivers the message at once. Send `fixture helper-work` to start a local bash loop that runs for about 45 seconds. While it runs, send four one-line messages with ⌘↵. The section `Sending 4 messages at omp's next step.` shows three rows, a pulsing dot and the `Sending next` label. Choose `Show 1 more` to reveal the fourth row, then choose `Show fewer messages`. After the loop finishes, send `fixture helper-work` again and send a two-line message with ⌘↵: `Check the running step.` on the first line and `Restore both lines after Escape.` on the second. The message appears as one row and stays in the section until omp records it. Open the omp screen with ⌘J and press Escape while the row waits. omp returns the message to its editor, visual-omp restores both lines to the composer, and the row clears. |
| 02 Plan review with omp 19.1 | Send `/plan fixture plan-review`. omp 19.1 submits the plan with its `propose` command, and the plan review card offers Approve and run and Approve and compact first. Open More options and confirm Refine with a comment is available. Choose Save plan as… and cancel the file name form. Then choose Approve and run. The local fixture model replies once. |
| 03 Bash step mode | The saved `fixture bash-visualization` calls open as history, which shows no live step output. Send `fixture bash-visualization` again and expand the third bash call of the new reply. Click a step in its command view: the step is highlighted, and its output replaces the bash run output under the command view. Choose Show all output to return to the full bash run output. Use the Left and Right arrow keys to move between the row's targets and press Enter or Space to choose one. An expandable chip, if the row has one, expands without selecting a step. Replay remains available on the card. |
| 04 Nested tools and intent labels | The saved `fixture notes` chat contains four synthetic examples built in omp 19.1.1's result formats. Expand the first bash card to see its nested grep card. Its label reads Searching the source. The next bash card shows a `read --help` row. The edit card shows Markdown descriptions under its `# <path>` sections and combines repeated sections for one path. The completed job row reads Preparing the release, using the text before the first colon in its intent. |
| 05 Question card with omp 19 | Send `fixture form` and open the omp screen with ⌘J while the question waits. omp's card there keeps its own selection, so a pick in it does not show in the app's question card. Click Beta to pick it, choose Answer this question under Platforms to check and confirm macOS and Windows have check marks, then choose Submit. The app's question card closes, and the ask row records Beta for Release channel. |
| Covered by tests | `src/renderer/src/features/extensions/usage/planUsage.test.ts` covers amounts without a percentage limit and organization accounts. `src/main/omp/sessions.test.ts` covers Chrome side-panel sessions, `src/main/omp/elsewhere.test.ts` covers Linux ownership through the lock sidecar, `src/renderer/src/chat/transcript/CommandResultRow.test.ts` covers `/omfg` saved paths and Show in folder, and `src/renderer/src/features/tsp/OmpScreen.test.ts` covers the Jobs panel source menu's radio rows. `src/renderer/src/state/session.test.ts` and `src/renderer/src/chat/composer/QueueTray.test.ts` cover Send now delivery, the three-row Show more control, multiline rows and Escape recovery. `scripts/live-preview-fixture/server.test.mjs` and `src/renderer/src/features/session-tools/PlanReviewCard.test.ts` cover plan review submission and the review card. `src/renderer/src/features/shell-visualization/ShellView.test.ts`, `src/renderer/src/features/shell-visualization/live.test.ts` and `src/shared/tsp/shell.test.ts` cover step navigation, including text between steps and expandable chips, selected step output and the shell protocol. `src/renderer/src/tool-render/tools/bash.test.ts`, `src/renderer/src/tool-render/tools/job.test.ts`, `src/renderer/src/tool-render/tools/edit.test.ts` and `src/renderer/src/features/panes/derive.test.ts` cover nested bash tools, job labels, magic edit sections and intent labels. `src/renderer/src/features/tsp/nodes/NodeView.test.ts`, `src/shared/tsp/ask-form.test.ts` and `src/main/omp/tsp/session.test.ts` cover the omp question card. Bash images and AST edits in Outputs and Changes are covered by `src/renderer/src/features/panes/derive.test.ts` and `src/renderer/src/tool-render/toolCommands.test.ts`, and bash images in Live preview by `src/renderer/src/features/live-preview/subjects.test.ts`. |


### The 0.8.3 tour

Each chat runs in its own folder under the tour root, so every chat is its own project. A chat's `setup` command runs in that folder with the fixture environment's bash before preparation: 04 and 08 create a small git repository with an uncommitted change, and 07 creates a `rename-me` folder.

| Chat | Checks |
| --- | --- |
| 01 Robot mark | Send `fixture helpers`: omp starts six helpers and ends its own reply while they work. The row's spinner turns into the pulsing robot without a reload, and the header says Waiting for background jobs. When the helper results come back, omp starts a new turn and replies. |
| 02 Busy chat A, 03 Busy chat B | Send `fixture helper-work` in both. While they work, busy-a and busy-b keep their places in Projects, and each chat's rows show a brief teal wash when omp adds to that chat, except the chat on screen. Afterwards, a message sent in the lower project moves it to the top once. |
| 04 Project page | Open the project-page project: canvas background, folder icon in the project's color, the Chats card, Instructions and settings beside Git (branch tour-sample, 1 file changed with line counts), unboxed examples; the cards stack in a narrow window. |
| 05 Color themes | Settings, Appearance, Colors: presets in light and dark, an edited preset saved as My Ocean, Reset, a light sidebar with dark text, the contrast warning, rename, duplicate, delete and Undo. |
| 06 Question form | Send `fixture form`: checking a box keeps the card's height, and after Platforms to check the shorter Release note headline question gets a shorter card while the chat stays at the bottom. Then send `fixture form-context`: the first question shows the form's introduction, the Proposals heading, a numbered list with a working link and the group's name Pick three to build, with a description under each option; the Review note step shows only its own line. |
| 07 Folder for new chats | Settings, General, Folder for new chats; Home's Use for new chats; New chat starts there. With the chat's `rename-me` folder chosen and then renamed, New chat starts nothing and offers Choose… and Use default. |
| 08 Diff wrap | Open the omp screen and send `/git`: the long changed line in notes.md wraps, and turning Wrap lines off keeps it on one row. |
| Covered by tests | The helpers mark while omp waits (`src/renderer/src/shell/hooks.test.ts`, `src/renderer/src/state/session.test.ts`), the message-time scanner and continuation copies (`src/main/omp/session-prompts.test.ts`, `src/main/omp/sessions.test.ts`), the row wash (`src/renderer/src/ui/rowCue.test.ts`), theme derivation, contrast and ordered theme changes (`src/renderer/src/theme/palette.test.ts`, `src/renderer/src/features/manage/settings/themeEdits.test.ts`), form context parsing and display (`src/renderer/src/tool-render/tools/askForm.context.test.ts`, `src/renderer/src/chat/transcript/FormContext.test.ts`, `src/renderer/src/chat/transcript/AskFormQuestion.test.ts`), Turn off automatic updates in the omp-updated notice (`src/renderer/src/features/onboarding/updates.installed.test.ts`; the tour cannot replace the installed omp), and form question heights (`test-support/tsp/main/ui-gate.test.ts` with `TSP_UI_GATE=1` and `TSP_FORM_LAYOUT_GATE=1`). |

### The 0.8.2 tour

| Chat | Checks |
| --- | --- |
| 01 Model switch | Choose Second fixture in the composer's model picker. The picker closes, the composer shows Second fixture and no notice says omp has a menu open; send `fixture notes`, then choose Live preview fixture again. |
| 02 Side questions | Send `/btw fixture notes What should I check first?`. Side questions opens with the question and the local model's answer; a second question asked from the pane appears under the first. |
| 03 Plan review | Send `/plan fixture plan-review`; the local model writes a short plan and submits it. Save plan as… turns the card's footer into a file-name form; Save copy and Cancel both return to the same review. Refine with a comment closes the review and keeps plan mode. Send `fixture plan-review` for a new review and choose Approve and run; the local model replies once. |
| 04 Commands and tool cards | The slash menu lists `/commit` and not `/seance`. Recorded grep cards warn "binary matches: 2 files" at 0 matches and "binary matches: 1 file" beside a match; the first todo card names 2 tasks and the second names its one task. |
| 05 Summarize at | After `fixture notes` starts omp, the context ring's Summarize this chat at slider saves 64K, which the status line reports and which returns after the chat is closed and reopened; Use default restores the default point. Settings, General, Summarize at saves 32k, which the chat's status line reports until the chat's own 64K outranks it. |
| Covered by tests | Classic parsing of the bare Save row (`src/renderer/src/features/session-tools/screen.test.ts`, retired in 0.9.0 with Classic mode), `/seance` before omp 18.20.3 and `/unpin` from omp 18.17.0 (`src/main/services/omp-builtin-commands.test.ts`), side questions on omp 18.15.0 and 18.22.0 (`src/main/omp/tsp/btw.test.ts`), the collab rejoin after a failed welcome (`src/renderer/src/collab/lib/client.test.ts`), and compaction points across resume, session changes and rapid Save and Reset (`src/main/omp/chat-compaction-overlay.test.ts`). That omp applies a changed point without restarting was checked against omp 18.22.0 directly, because the fixture provider reports no token usage and its context stays far below any point. |

### The 0.8.1 tour

| Chat | Checks |
| --- | --- |
| 01 Question form height | Send `fixture form` and answer Release channel and Platforms to check. The shorter Release note headline question keeps the card's height with its text box under the title and its hint and buttons at the bottom of the card, with no empty space below the buttons. Answer the headline and Review depth, the last question; the card closes after that answer. The local fixture provider answers, and no external model provider is contacted. |
| 02 Close chats | Send `fixture helper-work`, which keeps omp working for about 45 seconds. Meanwhile, Close all chats in the Current chats menu lists this chat as working and offers Close idle chats; cancel it. With the chat still working (send `fixture helper-work` again if it finished), Select chats, check this chat and 03 Spare chat and choose Close: the dialog asks to close 2 chats, and Close idle chats closes only 03 Spare chat, with a message that 1 selected chat stays open. ⌘⇧T reopens 03 Spare chat. |
| 03 Spare chat | An idle chat for the 02 check to close. |
| 04 Slow-window warning | Run Test slow-window warning from the command palette (development builds only), which holds the heartbeat answers for 45 seconds. About 10 seconds in, "visual-omp is responding slowly" offers Close idle chats and Reload window; Reload window asks natively, then reloads and reconnects the chats. After a minute's cooldown, a second run left alone shows the 30-second "visual-omp is not responding" dialog (Keep waiting), and the warning goes away about 10 seconds after the test ends. |
| Covered by tests | The buttons stay at the bottom of the retained height when a shorter question follows (`test-support/tsp/main/ui-gate.test.ts` with `TSP_UI_GATE=1` and `TSP_FORM_LAYOUT_GATE=1`). An idle close skips a chat that becomes idle or starts working while its dialog is open, draft losses for the idle choice are figured separately, a different bulk close waits for the running one, search keeps the selection controls, and ⌘1-⌘9 do nothing from a selection checkbox (`quit.test.ts`, `app.close.test.ts`, `Sidebar.test.ts`). |

### The 0.8.0 tour

The tour needs omp 18.19.0 or later, because its scratch configuration turns on omp's `task.steps`. It also turns on `display.shellVisualization`, which is omp's default.

| Chat | Checks |
| --- | --- |
| 01 Bash visualizations | The prepared `fixture bash-visualization` chat shows three saved bash calls, restored by the app's isolated presentation process. Pseudo is selected and Raw is beside it. The first two calls keep / as their working folder and their leading `cd / &&` and `cd /;` separators in both views. Recorded byte values in the second call shows the newline and the invalid byte separately from omp's command. The third call shows the values recorded for NAME and COUNT, the failed `false` in its pipeline, and a loop to step through with Replay, Previous event and Latest. Display options and the Original/Pseudo split change only the presentation. Send `fixture bash-visualization` again to watch the third call's rows update while its loop runs. |
| 02 Helper steps | The prepared helper received its work as two steps. Expand the task card and check both steps, titled Step 1/2 and Step 2/2, and the 2 steps badge. A saved helper card has no open action, so send `fixture steps` again and open the new helper (omp numbers a repeated name, such as TourHelper-2) from Tasks or its card. Its conversation shows Step 1 of 2 and Step 2 of 2 with each step's text and none of omp's closing instructions to the helper. |
| 03 Tool cards: omp 18.19.0 formats | Recorded examples; no GitHub request is made and no browser starts. The GitHub card shows a progress line under each job with steps (4/4 steps complete, the failed step #4 Check formatting, and 3/4 #3 Build installers in progress), each opening the job's ordered steps, while the notify job keeps its single row. The browser cards show connected http://127.0.0.1:9222 with target Release notes, and webkit. The task card lists ReleaseReader's two steps beside its scout badge and ReleaseWriter's single task. |
| Covered by tests | The presentation process's private environment and disabled session and tools, request deadlines, refusal of damaged or oversized traces, and the card's ordinary output when restoration fails (`src/main/omp/shell-visualization-worker.test.ts`, `src/main/omp/shell-visualization.test.ts`, `src/renderer/src/features/shell-visualization/SavedShell.test.ts`). |
| Covered by tests | Browser cards for an executable path in `app` and for the `app` object of omp before 18.19.0 (`src/renderer/src/tool-render/tools/browser.test.ts`). |
| Covered by tests | Windows process ownership for the presentation process: one PowerShell monitor per window owns omp in a kill-on-close job object, with separate 1024 MiB and 160 MiB memory watchdogs and a 250 ms close window (`src/main/omp/shell-visualization-windows.test.ts`, `src/main/omp/shell-visualization-worker.test.ts`). The Windows VM gate results and the owner's decisions are in `docs/BASH-VISUALIZATION.md`; this macOS tour does not repeat them. |
| Covered by tests | Read selectors that use a colon as the range dash inside a comma list, which omp 18.19.0 accepts (`src/renderer/src/tool-render/tools/read.test.ts`). The app's transcript row shows the path as omp received it, so a tour card would not show the split. |

### The 0.7.18 tour

| Chat | Checks |
| --- | --- |
| 01 Many changed files | Send `fixture many-files`. While the background bash job writes 2,200 small files and an SVG under `Many small files/`, type in the message box and check that typing stays responsive and the window does not freeze. Open Outputs and confirm the SVG appears as a visual file. Check that the background command stops showing as running after its job ends, and that its three HTTPS addresses are not listed as files. |

### The 0.7.17 tour

| Chat or regression | Checks |
| --- | --- |
| 01 Expired sign-in notice | At launch, check the warning for `expired@example.com`, then choose Open Providers and confirm the Anthropic account needs sign-in. Quit the development app, reopen the tour with its resume command and confirm the warning does not repeat. This synthetic OAuth credential is seeded only in the tour's isolated `data/omp/agent.db`. |
| 02 Saving a setting | Send `fixture cfg-save`. Confirm one chat question card displays the setting name as code, with no duplicate omp dialog or omp screen. Choose Deny and confirm the completed turn does not say `Changed 1 file`. |
| 03 Question form | Send `fixture form` and answer it in the chat's question card. Confirm the omp screen stays closed, the card closes after the last answer and the transcript records the answers. The tour runs omp 18.18.9, which gives an `ask` question outside a `<fieldset>` its own tab. |
| Covered by tests | Saved option notes (`src/renderer/src/tool-render/tools/askForm.test.ts`), because the app's omp screen keeps omp's Note button unavailable; the helpers folder from the shell's `PI_CODING_AGENT_DIR` (`src/main/features/agents/service.test.ts`); waits that omp cut short, shown as "interrupted by message" with omp 18.18.9's result shape (`src/renderer/src/tool-render/tools/job.test.ts`); and the command catalog without the retired Smithery subcommands (`src/main/services/omp-builtin-commands.ts`, checked by `omp-builtin-commands.test.ts`). |

Preparation runs omp before seeding the expired credential so omp creates its own auth database.

### The 0.7.16 tour

| Chat | Checks |
| --- | --- |
| 01 Grep patterns | The prepared `fixture grep-patterns` writes two files and searches them with character classes, groups, quantifiers and alternation. Patterns are highlighted, the single-file search does not repeat 1 file and the empty search has one 0 matches line. |
| 02 Undo a rewind | Send two marked `fixture notes` messages, rewind to the first and choose Undo in the toast. Undo requires a restorable prior tree leaf. The second message returns and the omp screen stays closed. Rewind again and begin a new message; Undo disappears when the input or chat state changes. |
| 03 Continue | Send `fixture timestamps`, stop its first foreground bash call and choose Continue from the main chat's header menu. The turn resumes without adding a user message. Continue requires omp 18.18.2 or later. |
| 04 Helper cards in narrow chats | Open the side panel, narrow the window and send `fixture helpers`. Visible cards keep their width; extra cards move into the overflow control, which opens Tasks. |
| 05 Shortcut glyphs and omp screen | Choose Second fixture for this session only and inspect the notice's shortcut. Its key glyphs are readable without empty boxes. Leave omp errors and other output alone; the omp screen stays closed until you request it. Press Cmd+J and type /extensions to check explicit opening. View question in omp screen opens it when a question offers that action. |

Preparation saves the grep results and creates the remaining chats with replay steps. It does not establish interaction, timing or rendering acceptance. Both fixture models use the local provider. The explicit-only omp screen policy also applies to classic chats; the local fixture does not produce rate-limit errors.

### The 0.7.14 tour

| Chat | Checks |
| --- | --- |
| 01 Switching models reports success | Switch between Second fixture, Live preview fixture and Thinking fixture several times, including immediately after Restart omp from the chat menu. Each switch changes the selected model, shows no error toast, closes the model menu and keeps the omp screen closed. |
| 02 Busy helpers stay connected on omp 18.18.7 | Send `fixture helpers` and check that the transcript and Tasks stay current and the chat stays live throughout. After the six helpers finish, send `fixture notes` and check that the chat replies and retains its transcript. |

The extra models use the local provider with no model credits. Preparation creates both saved chats; the owner starts helpers and checks interactions in the app. A backlog resync requires the app to fall behind, for example on a slow machine, so there is nothing extra to trigger by hand. The automated live test verified rejoining on omp 18.18.7 with a deliberately paused receiver and a request flood; its evidence is `~/vomp-checks/collab-backlog/live-18.18.7-count.json`. Ordinary helper activity does not establish that a resync occurred.

### The 0.7.13 tour

| Chat | Checks |
| --- | --- |
| 01 Switching models keeps the omp screen closed | Choose Second fixture, Live preview fixture and Thinking fixture from the composer's model menu, change Thinking to High, send two short messages and choose Rewind to here on the last one. The omp screen stays closed throughout. Typing /extensions opens it immediately. |
| 02 Helper conversations are clearly marked | Send `fixture helpers` and open TourWorker1's conversation from its Tasks row. Check the teal band names the helper and parent chat, the small Back button's tooltip names the parent chat, the message box says Message helper TourWorker1 and the header says Parent chat: followed by the chat title. Back returns to the chat. |
| 03 File rows and command results | The prepared `fixture bigmedia` reply shows project-relative `Large Media Files/...` file rows that open the side-panel viewer. A second `fixture link` reply contains `[View the revised card](<Client Ads/08-card.png>)` and `[notes](./notes.md)`; clicking each opens its local file in the side-panel viewer. /stats shows the dashboard address with Copy URL and no duplicate Open dashboard line. After Restart omp, Settings > Models & roles should show no unavailable-model warning while the model list loads; repeat if loading finishes too quickly to inspect. |
| 04 Finishing a form question | Send `fixture form` and answer all four questions. The last answer should close the card without a jump, and the ask row should retain the answers. |
| 05 omp questions stay in the chat card | Type /reset-question to show a synthetic saved Claude reset question with a second line of account detail and described Yes and No options. The question stays in the chat card and the omp screen stays closed. Answer Yes and check the result notice. No reset is redeemed and no account preference changes. |

The extra models use the same local provider and zero-cost configuration as `fixture/preview`. Helpers and questions cannot stay interactive across preparation, so their numbered checks ask the owner to start them in the app. Preparation establishes the saved chats and file samples; it does not establish interaction timing or rendering acceptance.

The 0.7.13 manifest writes `reset-question.ts` into the scratch agent directory's `extensions/` folder. Live chats discover it through omp's normal extension loading. Its `/reset-question` command calls `ctx.ui.select` with a multi-line question and option descriptions, then `ctx.ui.notify` with the choice. The account, reset and remaining time are synthetic. This extension makes no provider request and writes no account preference.

### The 0.7.12 tour

| Chat | Checks |
| --- | --- |
| 01 Handoff progress and documents | /handoff shows omp's Generating handoff… label with time and Stop in the working row and header, then a Handed off row that opens to the document with Copy. Stop reports Handoff cancelled. /compact ends with a Context summarized row that opens to its summary. The fixture model streams a handoff over about eight seconds, and the scratch configuration keeps almost no recent context verbatim so a short chat has something to hand off. |
| 02 Helper cards above the composer | Sending `fixture helpers` starts six local helpers. The compact row shows at most four cards with name, time and Stop, a +N overflow and See all tasks, and a brief cue on activity. |
| 03 Roll back to an earlier version | The development build poses as a Homebrew copy. The successful-update notice offers Roll back to v0.7.10+rollback-tour, Settings > About offers Roll back…, and the verified download-only path saves and reveals a 26-byte sample in the scratch profile's Downloads folder. |
| 04 Questions as forms (omp 18.18.3) | Sending `fixture form` asks a radio group, a checkbox group, a text field and a list as one HTML form. The question card asks them in turn with preselected answers and a free-text Other choice, and the ask row shows each recorded answer. `fixture colors` keeps its hex swatches. |
| 05 Large local files in Files | `fixture bigmedia` creates a 60 MB video, a 23 MB PNG padded with a valid private chunk, a 109 MB PDF and a 3.3 MB text file in the chat's `Large Media Files/` subfolder. The final reply names that directory once and lists four bare file names with spaces; click a file name in the reply to open the side-panel viewer. Files plays, shows and opens the media, which the viewer refused before this release, and shows the text file's first 2 MB with a note. |
| 06 Slash command results stay in the chat | /tools, /changelog, /jobs full, /advisor status, /stats, /clear, /ssh list and /cleanse report in the chat as result rows; report commands no longer open the omp screen. The fixture folder has no checker, so /cleanse asks in the omp screen what to detect, and cancelling leaves its No runnable checker outcome in the chat. |
| 07 Large chat: start over with a handoff | The saved chat is padded past 32 MiB with one `custom` extension-state entry (`padBytes`), which omp keeps out of the model's context. Sending a message opens the large-chat dialog; Start new chat with its handoff box checked opens a new chat that writes a handoff from the old one and sends it as a file mention with the message. |

The rollback samples come from the manifest's `updateFixture`. `{{fixtureHealth}}` in a release becomes the local provider's `/health` URL, whose fixed body matches the declared size and SHA-256, so the app's checksum verification runs without a published installer. `method` and the other optional feed fields pass into the development feed, `ompUpdate: false` reports omp as up to date, and `pendingUpdate` is written to the scratch profile's `update-pending.json` on every launch, including `--resume`, because the app consumes it when it shows the successful-update notice. The brew command in the feed only prints a refusal. A development build started with an absolute `VOMP_DEV_PROFILE`, as every tour is, keeps downloads and exports in that profile's `Downloads` folder, so the sample never reaches your own Downloads. The development build must report 0.7.12 for the notice and About checks; the release commit sets that version.

### The 0.7.11 patch tour

This earlier tour opens one chat for each change:

| Chat | Checks |
| --- | --- |
| 01 Release notes | Settings > About > Read release notes opens the bundled 0.7.11 notes with the two approved headline rows. Older 0.7.9 and 0.7.0 notes exercise category groups, including Changed. Review update opens a clearly labeled 0.7.12 sample with an Important notice, two headlines and shuffled categories that the viewer orders with icons and counts. |
| 02 File mentions | Pick, drag from Finder, Cmd-click in Files and select a palette file result. The project contains a valid ZIP, text files with spaces and a name containing double quotes. Check whole quoted chips and sent-message links. Sending `fixture mentions` with a readable sample produces a local receipt only when omp supplies its marker content. |
| 03 Tool results | The existing `fixture bash-trace` workload creates large settled results. If collab fully omits one, check the neutral mark and Result unavailable label in Verbose view, and the omission notice in Normal view. Shortened or recovered results do not establish this check. The chat names the ToolCard and Transcript regressions when no omission occurs. |

The owner must run the release build versioned 0.7.11 with the approved `## [0.7.11]` CHANGELOG section before checking its installed-version notes. Preparation does not change release files. The sample feed contains only an unpublished 0.7.12 release with no installers; close the viewer without choosing installation. `prepareUpdateFixture` copies the sample's GitHub-shaped body into `update-feed.json`; the app's normal update-check path retains it for This update. The older entries in this tour use bundled notes because `VOMP_UPDATE_FEED` replaces GitHub. Ordinary development runs without that variable prefer published GitHub bodies when available and fall back to bundled notes.

`fixture mentions setup` creates the samples using Python's standard ZIP library. The prepared second message sends a quoted text-file mention and preparation requires the provider's content receipt. Each chat's first message includes numbered owner steps; the file-mention message includes its exact scratch folder path for Finder. omp stores auto-reads as `fileMention` messages, which visual-omp currently does not display as separate Read rows. The receipt confirms file content reached the model request without claiming model-backed interpretation.

### The 0.7.10 patch tour

This earlier tour opens two chats:

| Chat | Checks |
| --- | --- |
| 01 Saved chats | Home's Recent chats and Projects discover the sessions under `$XDG_DATA_HOME/omp`. Reopen from Home, send a marked prompt with the supplied `frames.png` attached, recall it with Up and reopen the saved transcript image. Usage & limits discovers the prepared nonzero token usage at zero estimated cost. |
| 02 Composer and helpers | Replay `fixture helpers`, queue a helper message and retain a main draft. After a replacement room attaches, check input recovery or the five-second Restart omp fallback. If the connection ends, check stopped helpers, a selectable failed message with copy guidance, an explicit Stop error and Restart omp relaunching the chat. |

The scratch environment sets `XDG_DATA_HOME` to `<tour-root>/data` and creates `data/omp` before starting omp. On macOS and Linux, sessions use `data/omp/sessions`, prompt history uses `data/omp/history.db` and image blobs use `data/omp/blobs`; configuration remains in `home/.omp/agent`. Windows retains its agent-directory behavior. The image-capable `fixture/xdg` model accepts the attachment locally without analyzing it or using provider credits. The image and persisted prompt-history checks intentionally ask the owner to send one message through the app so omp records both through its normal input path.

A same-process, same-session, same-epoch room replacement cannot be forced by the fixture, and there is no supported dev or fixture control to end only the chat connection without stopping omp. The app blocks `/collab stop` to protect its hosted room. Do not use Stop omp or kill the process as a substitute. The recovery chat distinguishes ordinary reconnecting from an ended connection, asks the owner to copy a failed helper message before restarting, and checks that old messages are not sent automatically into the replacement helper scope. Checks without a relevant connection change remain unexercised. Live room-replacement evidence comes from `src/main/omp/tsp/semantic-report.live.test.ts`; the helper ended-state and message behavior have focused regression tests. Preparation establishes saved chats and workload input only.

### The 0.7.9 extended tour

Select `--release 0.7.9` for its 17 chats. Each first message names its checks:

| Chat | Checks |
| --- | --- |
| 01 Video | Two renders replace `out.mp4`; live frames advance during a render. Every second render flips the test pattern horizontally so replacement is visible. Compare video, the tall poster, the frame sequence and Word in short and tall Outputs panes. Compact previews end after their content, with saved outputs directly below; saved image and PDF viewers replace the stage and return with Back or Escape. |
| 02 Word | Page proportions, margins, pane resizing and complete-preview retention during truncated saves. |
| 03 Spreadsheet | The workbook fills its pane and keeps sheet tabs visible while the large grid scrolls. |
| 04 HTML | Fit width, 100%, Phone, Pause following and Show latest, plus Files preview isolation. |
| 05 Helper | The main transcript stays pinned as the helper card changes; scrolling up stops following. The helper reply streams over 15 seconds. Tasks offers one conversation button per helper row, with messaging inside that view and a separate Stop action while running. Before a messageable helper's file exists, its conversation says "No conversation yet. You can still send a message." |
| 06 Composer | Compact settings, Suggestions, `/unpin`, `^fixture/reasoner:` effort completion and keyword highlights, tooltips and disabling. |
| 07 Prompt cache | Enable the status item, send `fixture cache` twice, inspect a hit, then wait fifteen seconds for an expired miss with resend size. |
| 08 Tool cards | Recorded omp 18.17 LSP source context, diagnostic counts and server failures, plus failed search providers. |
| 09 Bash | Large saved output recovery, artifact instructions and the Load saved output fallback. |
| 10 Settings | Manual-only skill patterns, omp automatic updates, What's new in omp, an installed-update notice and a safe installer-contention retry. |
| 11 Office Quit | Cancel and confirm Quit during PPTX conversion. Run this last; confirming Quit ends the tour. |
| 12-15 Retained checks | Hex swatches and questions, image sequences, saved process exits and the previous command checklist. |
| 16 Timestamps | Three 45-second bash calls give a collapsed tool group a first-to-latest time range, full times on hover or focus and each call's own time when expanded. |
| 17 Many helpers | Six helpers produce local output while you check that chats stay current and respond to input. |

DOCX and XLSX record a truncated-save run, then restore a complete file for startup. To check retention, keep Outputs open, send `fixture docx` or `fixture xlsx` again, select another output or chat and return. Headless preparation cannot establish rendering acceptance.

The video chat also creates `frames.png` and a dependency-free `sample.pdf` for saved-viewer checks. Select `frames.png` from the live stage's chips to inspect compact sizing, then open it from the saved output tiles to replace the stage. Back returns to its tile. Open the PDF tile and use Escape to return. The helper's pre-file state can be brief; the tour describes checking it when the conversation opens before omp supplies its file, and does not claim preparation establishes that timing.

The tour's scratch models include `fixture/reasoner` with low, medium, high and max efforts, and `fixture/cache` with a twelve-second cache lifetime. Cache warming is off. The loopback provider reports deterministic usage with 10,000 cache-read tokens on the second send. The running omp process owns the prediction and expiry timer; repeat the sends in the app because preparation exits its generators.

The tool-card chat identifies its examples as recorded. Their text and details follow omp 18.17's `lsp/tool.ts` and `web/search/index.ts` formats and the renderer's LSP and search tests. Preparation validates the appended JSONL and its call/result pairs. It starts no language server and makes no web request. Local source files are not generated for these illustrative targets.

Two fixture skills are created only under the scratch agent directory. `tour-manual-*` initially hides `tour-manual-review` from the model catalog. The settings chat asks you to add and remove `tour-catalog-*` for the other skill. Generators disable skills; restarted app chats use the scratch catalog.

The disposable app preferences seed a previous observed omp version of 18.16.0. Startup with the required 18.17 or later uses the normal installed-version notice path. This does not replace omp.

The runner sets the development-only `VOMP_UPDATE_FEED` to the scratch `update-feed.json`, including simulated `ompCheck` output and an `ompUpdateCommand` that invokes only `simulate-omp-update.mjs` in that root. App release checks return an empty release list. The script writes a local marker and updates its own feed; it never invokes omp, an installer or a network command.

To check installer contention on macOS or Linux:

1. In Settings > About, choose Check for updates, then Update omp. The feed reports a simulated next patch version.
2. The first attempt prints `Another omp update is already running; try again once it finishes.` and exits with code 1. Confirm the dialog explains another installer is running and offers Try again without reporting success.
3. Choose Try again. The script succeeds, the busy explanation clears and the engine's installed version stays unchanged. The following simulated check reports it is up to date.

Resume preserves the marker and feed so it does not repeat the refusal after success. A fresh preparation resets the two-attempt check. The current development hook invokes `/bin/sh`, so this simulation is a macOS/Linux check. Automatic installation and notices after replacing a running engine still need separate checks.

Multiple stored OAuth accounts, model-backed Auto effort selection, phone sharing, Windows conversion cleanup, packaged installers and performance measurements still require their own checks. The account-name check is explicit in the composer chat. The Office chat requires LibreOffice and asks you to repeat if conversion finishes too quickly; macOS Quit and Cancel do not establish the Windows working-folder result.

### Extending this tour

Keep new checks with their existing area in `tours/0.7.9.mjs`: Outputs stage-height checks go in video, Word, spreadsheet and HTML; transcript timestamp checks go in timestamps; rendering-speed comparisons go in the retained commands chat with a separate measured result; bash visualization goes in bash-trace. Add a separate chat only for a separate area. Release-only models, skills, configuration and app preferences are declared at the top of the manifest. `tour-fixtures.mjs` prepares those additions and records offline tool results; it does not change the ordinary fixture profile. The timestamp chat has a three-minute generation timeout for its two-minute-fifteen-second local run.

Questions and helpers cannot remain interactive across a generator process exit. Send `fixture colors` or `fixture helper` again in the app to inspect the question or open a live helper conversation from Tasks. Send `fixture video`, `fixture html` or `fixture sequence` again for their live updates. The provider remains available until the development build exits. Quit the development app when finished; the runner closes its server and keeps the scratch files for inspection.

The process-exit chat uses `fixture process` to start a named Python process which becomes ready and exits with code 1. A second command keeps omp running long enough to record that exit. Restart omp in the saved chat and send `fixture notes`: the historical exit row should remain, without a repeated new failure notice below the chat.

### Prepare without Electron

```sh
npm run tour -- --prepare-only
```

Preparation exits after saving and checking the tour. It prints the exact command to restart its local provider and open that prepared profile:

```sh
npm run tour -- --resume /absolute/path/to/printed-tour-root
```

Resume uses the original provider port and retains the scratch configuration and app preferences. If that port is occupied, stop its earlier tour first. Resume restores the manifest's initial Current chats and side panels; changes made while reviewing remain in their session files. It does not regenerate output files. To regenerate, run the command without `--resume` for a fresh root.

### Isolation and acceptance

The tour uses `live-preview-fixture/environment.mjs` for a separate HOME, omp agent directory, XDG folders, temporary folder and visual-omp development profile. It does not copy the owner's `~/.omp`, credentials, rules, skills or extensions. The initial generators explicitly disable context files and extension discovery. Live chats discover the 0.7.13 scratch extension alongside omp's bundled features and the app's native bridge; the owner's extensions remain outside the isolated HOME and chat folders. The scratch models file points to the local provider and sets every configured model role to `fixture/preview`. Fixture replies and their helper replies use no paid model service. Files produced by tools remain under the tour's chat folders.

The command checks its generation inputs and outputs. The owner still checks rendering and interactions before approving the release. The settings chat names checks that need a phone, stored OAuth accounts, a model-backed Auto choice, Windows, packaged builds or a measurement. The tour does not simulate those acceptance results. Phone sharing is started only by the owner and can use the network.

Keep the printed root while reviewing evidence. After the development app and provider have stopped, remove only that disposable directory when it is no longer needed. Nothing in the tour deletes or modifies the installed visual-omp app or the owner's ordinary profile.

### Tests

Run the tour and fixture unit tests without Electron:

```sh
node --test scripts/dev/*.test.mjs scripts/live-preview-fixture/*.test.mjs
npx vitest run src/main/services/release-tour.test.ts
```

These tests cover manifest and argument handling, layout construction, session validation, development-only startup boundaries and fixture calls. Use headless preparation as the integration check against the installed omp binary. UI acceptance belongs to the owner.

## Rollback checks without Electron

Run the opt-in headless check from a worktree with its existing dependencies:

```sh
VOMP_ROLLBACK_CHECK_DIR=/absolute/evidence-folder npx vitest run scripts/dev/rollback/check.test.ts
```

The check starts Chrome with a disposable profile and Vite with a private dependency cache,
then stops both. `CHROME_BIN` can select Chrome. It saves 24 light and dark screenshots covering
About, the successful-update notice, Past versions for installer, Homebrew and Scoop copies,
verified managed downloads, and global Scoop guidance with a retained version.

The fixture preload forwards app update IPC to the production main handlers through a private
loopback server. Main reads a temporary `VOMP_UPDATE_FEED`; its fetch boundary rejects external
network requests. Four flow checks cover a verified download, an existing higher rollback boundary,
a missing published digest, and boundary restoration after a checksum failure. `evidence.json`
records preference transitions, persisted boundaries, download results and shell calls. Installer
reveal is recorded at the Electron shell boundary; installers and package-manager commands never run.
No installed copy, package-manager records or ordinary omp profile is used.

Scoop screenshots use Windows platform data on macOS with the host platform's fixture asset.
Explorer reveal and the published NSIS installer still require Windows checks. The owner reviews
the screenshots and confirms the release's native behavior separately.

## Heavy-chat speed measurement

This is measurement only. It does not change application behavior or start omp. The fixture expands the recorded omp 18.16 collab messages in `src/renderer/src/collab/lib/fixtures/` into a 1,400-entry JSONL chat and four 350-entry helper files under an isolated scratch agent directory. It includes prose, code, thinking, eight tool kinds and five small images. A second 12-entry chat is used for switching.

Run the renderer capture without Electron:

```sh
node scripts/dev/speed/measure.mjs --headless --seconds 30 --output /tmp/vomp-speed-headless.json
```

It starts an isolated headless Chrome and Vite server with a private dependency cache, then stops both. `CHROME_BIN` can select a Chrome executable. Node must support native TypeScript stripping. The app's full renderer and controllers run with a fixture preload; only Electron IPC and helper transcript transport are replaced.

For Electron, close the existing development instance first. Prepare a fresh scratch root, then use the root printed by preparation in two terminals:

```sh
node scripts/dev/speed/scenario.mjs --prepare
node scripts/dev/speed/launch.mjs --root /absolute/printed/root --port 9335 --main-port 9336
```

```sh
node scripts/dev/speed/measure.mjs --root /absolute/printed/root --port 9335 --main-port 9336 --seconds 30 --output /tmp/vomp-speed-electron.json
```

Keep the fixture window visible and unoccluded. The measurement never launches or raises Electron. It checks the main process's isolated agent directory, profile and `VOMP_SPEED=1`, and binds the renderer inspector to that process with a challenge before loading the replay. Do not send messages in these synthetic chats. Quit the scratch development app when finished. Use a fresh preparation for another capture.

The identical replay feeds host-shaped frames through the real `GuestClient.applyFrameForTest` and `SessionController.attach` paths: a text update every 20 ms for the requested duration, four helper progress frames every 250 ms, and a new main entry every two seconds while text arrives. Helper transcripts grow every two seconds through the later phases. A dedicated worker owns the producer clock, so renderer saturation does not silently lower the offered rate. Text production stops independently at 30 seconds by default; the capture waits for that burst to drain, then scrolls and switches chats with helpers still updating. JSON and the summary distinguish offered duration from capture wall time. Delivery lag and applied-frame counts expose backlog. This isolates renderer costs; it excludes websocket encryption, omp, disk and main-process IPC CPU. Helper reads retain the real incremental reader and parser, with an in-memory byte-sliced transport. Tasks remains open for ten seconds so repeated growing-file reads occur.

Output includes JSON, a short `.txt` summary, a final Tasks screenshot and streaming, scrolling and Tasks `.cpuprofile` files. Each phase records CDP main-thread task, script, layout and style durations; frame intervals; long tasks; React commits; component render counts; collab update counts; notifications per update; and probe callback overhead. Actual React `Profiler` boundaries wrap ChatView, SessionHeader, Composer, Transcript, TranscriptBody, TasksPane, HelperList and HelperRow only in the opt-in serve transform. Their `actualDuration` measures each subtree per commit. These inclusive timings overlap and must not be added together. Render counts include StrictMode's development double invocation and cover only these named components. The injected DevTools hook records root commits without walking stale fibers. Function timers cover the backlog's helper derivation, whole-chat layout and helper-file parsing suspects.

`VOMP_SPEED=1` enables the serve-only Vite transform. No probe call, replay import or Profiler wrapper is emitted into the application's production module graph. The replay module is loaded only by CDP and refuses production builds. A normal dev run does not collect data. Production bundle limits remain unchanged. The first-paint measurement starts on activating the already-loaded heavy chat, not on disk read or application startup. Timings come from development React with StrictMode and a CPU sampler, not a production build.

### Production renderer comparison

```sh
node scripts/dev/speed/measure.mjs --headless --production --seconds 30 --output /tmp/vomp-speed-production.json
```

`--production` builds and serves an isolated, minified production-React measurement renderer without StrictMode. Build output, source maps and the dependency cache stay in a unique temporary directory, outside `out/`. The dedicated measurement entry imports the replay and overrides its development guard only within that harness graph; shipping builds never import it. React Profiler durations, component render counts and subscriber metrics are unavailable and omitted, not reported as zero. CDP CPU profiles, root commits, frame intervals, long tasks and replay statistics remain available.

`--source-root /absolute/frozen/source` selects a preserved copy containing `src/renderer`, `src/shared` and `CHANGELOG.md`; dependencies resolve from the existing checkout without copying node_modules. JSON records React's version, renderer bundle type and root mode to establish the production/no-StrictMode boundary. Do not overlap captures with builds or other CPU measurements.

### Live omp pacing capability

```sh
node scripts/dev/speed/pace-probe.mjs --seconds 30 --repeats 2 --output /tmp/vomp-pace/evidence.json
```

This starts isolated omp processes, not Electron. It compares the app's actual TSP hello `features: []` with `features: ["pace"]` in ABBA order through the production SessionHost, encrypted collab and development app renderer. It counts provider content deltas, native frames, collab updates and visible text changes, and records CPU windows and screenshots. `--omp` selects an executable; `--source` selects a frozen renderer source copy. Its default source sends 140-character bursts every 600 ms, exposing omp's native reveal work between provider bursts.

The recorded omp 18.17 comparison reduced native frames and CPU, with unchanged source/collab counts and typical 16.8 ms visible-change gaps. One pace trial contained a 683 ms visible stall coincident with delayed source/collab delivery. The cause was not established, so the application continues to advertise no pacing capability. This probe is evidence for a future decision, not an opt-in or a subjective display-smoothness guarantee.
