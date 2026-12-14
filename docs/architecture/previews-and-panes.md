# Live previews, panes and git review

visual-omp isolates per-chat side panels, status-bar items, sandboxed preview content, Office viewers, editor/browser launches, git review and linked worktrees behind capability-scoped stores and main-process grants. See [the architecture index](../ARCHITECTURE.md) for sibling guides.

## Side panel, status bar and page navigation

Each open chat owns its own side panel (`Dock`) layout (open state, selected pane, panel width) keyed by open-chat ID in `src/renderer/src/state/dockLayout.ts`, while Home and project overviews share `OVERVIEW_DOCK`. Keys follow the UI slot rather than the session file path so `/new`, `/resume` and folder transfers keep panel state without leaking across forks or newly opened history tabs; `src/renderer/src/state/savedLayout.ts` validates persisted fields individually on startup. `features/panes/files-store.ts` stores Files viewer tabs, expanded folders and tree widths under the same chat scope without persisting them.

`shell/Dock.tsx` provides direct one-click pane tabs in a labeled toolbar (`Changes`, `Files`, `Preview`, `Outputs`, `Tasks`, `Plan`, `Terminal`, and TSP `/btw` side questions) wrapped in error and lazy-load boundaries, with resize handles (`ResizeHandle`) shared across both the panel edge and the Files tree splitter (`FilesPane.tsx`).

`shell/StatusBar.tsx` and `shell/statusbar/layout.ts` order left and right status items from `shared/statusBarPreference.ts`, preventing recovery controls from being hidden and tracking `seen` IDs so newly registered optional items apply their initial visibility defaults once. Focused-chat status items (`ChatStatusItems.tsx`, `PromptCacheStatus.tsx`) load in their own lazy chunk and read collab usage, active models/effort, queue counts, `workingSince`, running helper counts, and current-generation `omp.composer.cache` nodes.

`ui/Page.tsx` owns the page-navigation slot store. `PageFrame` portals the Back control into `shell/Sidebar.tsx`, keeping project and chat lists mounted (hiding them only in settings nav mode while rendering Back inline whenever the sidebar closes) and focusing page titles after lazy mounts unless focus already moved.

## Live visual previews and `vomp-preview:` protocol

Live visual previews load through `lazyView` in `features/live-preview/`. When `livePreview` is enabled, `Tracker.tsx` subscribes to open chat controllers with 100 ms coalescing, derives active subjects from collab calls and file watchers (`subjects.ts`) and drives lazy format adapters inside `Stage.tsx` capped at each adapter's `maxFps`. When `livePreviewOpenOutputs` is enabled, the panel opens only for the originating chat. Opt-in visual proofs (`ProofsSetting.tsx`, `main/services/visual-proofs.ts`) gate host startup via `gateHostStart` only when switched on.

`main/features/preview.ts` and `main/services/preview-protocol.ts` register the `vomp-preview:` custom protocol and turn-scoped file watcher (`preview-watch.ts`):

- **Scoped grants and CSP:** Per-subject tokens grant either a narrow project/page asset root or explicit files (`fileOnly: true` ignores sibling assets and relative widening). Protocol handlers validate canonical targets, refuse symlinks outside containment, verify opened inodes and apply scripts-off, network-blocking Content Security Policy headers.
- **Atomic HTML and PDF revisions:** `preview:prepare` reads HTML updates and live PDFs once under containment checks; HTML tokens retain the newest two prepared snapshots so incomplete or oversized writes keep the prior frame, while live PDF tokens copy 64 KiB chunks into isolated disk revisions (up to three concurrent child grants for current, preceding and candidate frames) after verifying header and 1,024-byte EOF markers so overwrites never corrupt rendered pages.
- **Navigation and watcher boundaries:** Main cancels preview frame navigation and reports blocked HTTP/HTTPS destinations for explicit browser offers (`redirect.ts`). Turn watchers ignore broad project/temp roots for named paths, normalize macOS `/private/tmp` spelling back to renderer paths, keep retiring paths alive until pending reads settle and read newly watched folders once on Linux so updates around subscription switches are not lost. The `VOMP_PREVIEW_ISOLATION_TEST=1` harness flag (documented in [LIVE-PREVIEW.md](../LIVE-PREVIEW.md)) stays restricted to explicit A2 test fixtures in scratch profiles.

## Media streaming and Office document viewers

All local media views stream over `vomp-preview:` rather than loading whole binaries across IPC (`panes:inspect` caps text previews at 2 MiB and rejects directories/special files). Stream reservations enforce four active streams per grant and 16 globally (returning HTTP `429` or waiting in bounded 64 KiB queues, capping open-ended byte ranges at 8 MiB and destroying open handles immediately on abort or revocation). SVG responses stream without ranges while repairing namespaces across the first 64 KiB chunk.

Media and Office adapters load dynamically outside the initial renderer entry:

- **Images, audio, video and frame sequences:** Growing video streams publish on a 750 ms deadline while promoting hidden decoded candidates without blanking the previous frame; sequence adapters reuse `fs:list` (up to 12 numerically ordered images) via file-only grants. Model image attachments keep an independent 8 MiB reader.
- **DOCX and XLSX (`shared/preview-office*.ts`, `features/panes/media.tsx`):** Main validates ZIP central/local directories within a 32 MiB cap over `preview:readBinary`; revision-owned Web Workers verify CRCs and inflated byte counts, rewrite DOCX XML namespaces before `docx-preview` layout inside a detached sanitized shadow root (scaled by `ResizeObserver`), and expose XLSX sheets through virtualized row/column grids.
- **PPTX via LibreOffice (`main/features/preview.ts`, `main/services/preview-office.ts`, `preview-office-process.ts`):** Main serializes one active conversion and one replaceable queued request into a macro-disabled, referer-blocked, loopback-proxied LibreOffice profile with a 60-second timeout and 32 MiB limits. Cancellation confirms process-tree exit within five seconds (quarantining the converter profile on failure), and app shutdown awaits pending cleanup inside the six-second quit coordinator deadline.

## Files viewer, external apps, exports and schedules

The Files pane (`FilesPane.tsx`) renders saved `.html` and `.htm` files via the lazy HTML preview/source viewer independently of the `livePreview` toggle, owning and revoking its own token and offering Open in browser via `app:openFile`.

Default browser resolution (`main/services/default-browser.ts`) queries Launch Services (macOS), HTTPS ProgId/executable commands (Windows) or `xdg-settings` (Linux) with shell-free `execFile` and POSIX path handling, falling back with explicit warning text when an operating-system association may point to an editor. Preferred code editors (`main/services/editors.ts`) expose a fixed seven-editor allowlist (`vscode`, `vscode-insiders`, `cursor`, `zed`, `windsurf`, `sublime`, `webstorm`) across PATH executables (rejecting `.cmd`/`.bat` and extensionless POSIX shims), macOS `.app` bundles and native Windows binaries, launching canonical regular files and validated 1-based line numbers directly without a shell.

Live chat handoff export (`sessions:exportHandoff` in `main/omp/session-handoff.ts` and `session-tools/handoffNewChat.ts`) validates session identity, canonical cwd and committed entries under per-source locks and atomic hard-link writes while enforcing live host ownership before and after export. Pending `/schedule` prompts flow from omp's journal through `native-extension.ts` and `native-bridge.ts` (`scheduledPrompts.ts`), counting toward `workInFlight` for close/quit prompts while excluding idle stale-chat restarts (`activeTurnWork`).

## Git review, diff virtualization and linked worktrees

`features/panes/git-store.ts` and `commit-history.ts` share live `git:status` across Changes and its badge, refresh diffs on `git:changed`, and paginate `git:log` (default 30, maximum 100) against an immutable verified commit SHA so concurrent commits never shift page boundaries. `git:diff` accepts verified 7-to-64-hex commits across SHA-1, SHA-256 and detached HEAD, reusing `DiffPane.tsx`, `DiffHunk.tsx` and `virtualLines.ts` line virtualization for read-only commit inspection.

Linked worktree deletion (`git:worktreeRemove`, `main/git/worktree-guard.ts`, `WorktreesSheet`) validates non-main, non-bare, unlocked worktrees, acquires symmetric parent/child canonical reservations across idle checks (`assertWorktreeIdle` rejecting running omp hosts, active `listActiveTerminalCwds` terminals and active handoffs), suspends `watch.ts` repo watchers under canonical keys, runs `git` from `main.path` and waits for confirmed `term:kill` process termination before removing the tree. Completed-turn file summaries (`features/panes/derive/edits.ts`, `turns.ts`) count file-backed `write` calls carrying `resolvedPath` or local paths while ignoring `touchesNoFiles` and URL-only writes.
