# Renderer loading, performance and packaging

visual-omp keeps startup cost bounded by isolating heavy features, schemas, icons and translations behind lazy chunks while preserving state continuity across hidden windows and packaged builds. See [the architecture index](../ARCHITECTURE.md) for sibling guides.

## Lazy chunks and error recovery

`src/renderer/src/registry/lazy.tsx` wraps dynamic imports (`lazyView`, `lazyPage`) with cached loading promises read via React `use()`, so idle-preloaded modules (`src/renderer/src/registry/idle.ts`) mount synchronously without showing a fallback and failed loads clear their cache and throw `LoadError` (`registry/loadError.ts`).

Every side panel pane (`Changes`, `Files`, `Preview`, `Outputs`, `Tasks`, `Plan`, `Terminal`, Side questions), the main transcript (`Transcript`), helper focus view (`HelperFocusView`), release-notes Markdown viewer (`ReleaseNotesViewer`), two-stage update sheets (`UpdateSheets.tsx`), `SetupWizard`, `HelpPage`, `ProjectOverview`, folder chooser, session mode sheets (`ModeSheets.tsx`) and inline preview/chart/Mermaid/KaTeX adapters load on demand outside the initial renderer entry. Lightweight state and badges (`features/panes/paneVisible.ts`, `paneMotion.ts`, `badges.tsx`, `plan-review.ts`, `features/projects/folders/homeDir.ts`) stay separate from pane UI chunks so entry code never pulls in panel implementations or `panes/common.tsx`.

Translation namespaces (`src/renderer/src/i18n/index.ts`) keep startup keys in synchronous namespaces while loading larger bodies (`settings`, `context`, `projectDetails`, `helperFocus`, `shellVisualization`, `sessionDialogs`) lazily via `useDeferredTranslation` backed by the idle scheduler. `i18n` tests enforce disjoint keys between synchronous and deferred namespaces. Because i18next caches failed loads, `i18n/index.ts` tracks failed namespaces independently and throws `LoadError` so `LoadBoundary` shows uniform retry recovery across Settings sections, pages, `Dock`, `SheetHost` (`LoadFailedDialog`, `DialogLoadFailed`), compact inline notices (`LoadFailedNotice`), silent background fallbacks (`LoadFailedSilently`), large-resume confirmation dialogs, and a root `App` boundary.

## Bundle guard, Phosphor pruning and schema split

`npm run build` runs `electron-vite build` and `scripts/guard-renderer-bundle.mjs` (`npm run guard:renderer`), emitting `out/renderer/renderer-chunks.json` and `renderer-bundle-size.json`. The bundle guard enforces three invariants:

1. **Chunk exclusions:** Initial entry imports must exclude `features/tsp/`, helper conversation drivers and file-follow loaders, `CHANGELOG.md`, heavy Office/preview parsers and runtime Zod.
2. **Entry size ceiling:** Entry chunk growth cannot exceed 20,000 bytes over the recorded v0.7.6 baseline (`1,591,722` bytes, ceiling `1,611,722` bytes in `scripts/renderer-classic-baseline.json`).
3. **Phosphor icon weight pruning:** The build transform and `scripts/phosphor-weights.test.ts` retain `regular` weights globally and allow extra icon weights only where explicitly declared in `scripts/phosphor-weights.ts` with static local JSX props, exempting only explicit dynamic container props in `Stage.tsx` and `registry/lazy.tsx`.

Runtime Zod validation for TSP frames and IPC arguments (`src/shared/tsp-host.schema.ts`, `src/shared/tsp/*.schema.ts`, `src/main/ipc-schemas.ts`) executes only in main; renderer modules share TypeScript types with type-only imports (`src/shared/tsp-host.ts`), keeping Zod absent from the entry chunk (only the lazy session-tree viewer imports Zod on demand).

## Hidden-window rendering and streaming performance

To limit renderer CPU and layout work during fast streams and background operation without interrupting background correctness:

- **Visibility gating and selection:** `state/visualSnapshot.ts` provides `useVisualSnapshot` and `useVisualSelection`. When `document.visibilityState` is `hidden`, snapshot hooks hold their last rendered identity and skip React notifications until the document becomes visible again, catching up once with the latest snapshot rather than replaying queued intermediate frames.
- **Stable selectors and memoization:** Composer, `SessionHeader`, work chips, tool rows, sidebar rows and settled transcript entries select narrow slices and key Framer Motion layout projections (`ui/motion.tsx`) on structural state, disabling layout projection under reduced motion.
- **Branch caching and reveal pacing:** `chat/branch.ts` caches displayed branches weakly by immutable entry array and leaf identity; controller TSP notice stores skip rebuilds during text-only streaming deltas; `chat/transcript/pace.ts` suspends reveal animation frames while hidden and snaps to the newest blocks in `useLayoutEffect` before visible paint.
- **Windowing and worker offload:** `transcriptWindow.tsx` windows long transcripts around calibrated row heights, `virtualLines.ts` virtualizes large code/diff files, `collab.worker.ts` moves WebSocket framing and AES-GCM encryption off the main renderer thread, and CSS compositor animations render working halos (`GlowBorder` / `.vo-working`) and spinners (`Spinner`). Meanwhile, session controllers, collab processing, preview watchers, TSP question sync, ask-series replay, completion diagnostics, audio cues and unread badges stay active while hidden.

## Packaging, Windows ConPTY and Electron fuses

`electron.vite.config.ts` externalizes native dependencies while bundling pure-JavaScript main and preload packages from `devDependencies`. Only native `node-pty` stays in `dependencies` for `electron-builder.yml` packaging (`electronLanguages` retains `en` and `en-US`, source maps stay excluded from packaged resources, and main compilation strips optional `ws` `bufferutil`/`utf-8-validate` bare requires).

On Windows, `scripts/stage-conpty.mjs` copies `conpty.dll` and `OpenConsole.exe` from `node_modules/node-pty/third_party/conpty/` into `node_modules/node-pty/build/Release/conpty` during `beforePack` and `afterExtract`, and `scripts/after-pack.mjs` verifies unpacked binary existence and PE machine architecture (`x64`/`arm64`) before setting Electron fuses. On host exit, `src/main/omp/windows-pty-cleanup.ts` closes retained `node-pty` streams and awaits conout worker thread termination without calling native kill twice.

`scripts/after-pack.mjs` configures Electron fuses before macOS signing (`electron-builder.yml` sets `mac.identity: "-"` and `hardenedRuntime: false`, while `scripts/sign-mac.mjs` signs with `VOMP_MAC_IDENTITY` in releases or ad hoc locally; see [RELEASING.md](../RELEASING.md) for signing and cask quarantine details):

- Disables `RunAsNode` on macOS while keeping it enabled on Windows only where `node-pty`'s `child_process.fork` console descendant cleanup needs Electron's Node mode until `node-pty` provides a non-fork path.
- Disables `GrantFileProtocolExtraPrivileges` across platforms because packaged builds serve the renderer over `vomp-app://` rather than `file://`.
- Disables `EnableNodeOptionsEnvironmentVariable` and `EnableNodeCliInspectArguments` across platforms.
- Enables `OnlyLoadAppFromAsar` and `EnableEmbeddedAsarIntegrityValidation`, leaving unpacked native `node-pty` binaries outside the ASAR integrity check.
- Windows CI validates TSP APC and OSC 877 transport health via `scripts/windows-tsp-ci.mjs` before packaging and verifies both x64 and arm64 package layouts.

## Rich reply rendering and chart adapters

`ui/rich-content.ts` hydrates sanitized SVG and lazy Mermaid blocks (`ui/mermaid-source.ts`) after partial-source repair and sandboxed iframe layout, while `ui/charts/` embeds vendored MIT `@oh-my-pi/pi-tui` chart logic (verified by `scripts/check-vendor-checksums.mjs`) so rich Markdown, table charts and hex color swatches share one chunked pipeline with zero Node access.
