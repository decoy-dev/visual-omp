# visual-omp architecture

## Overview

visual-omp wraps the `omp` (oh-my-pi) coding agent in an Electron and React desktop application. All app-hosted sessions run through `omp`'s Tern Surface Protocol (TSP) on macOS, Linux and Windows (using `node-pty`'s bundled ConPTY on Windows) paired with the encrypted collab guest channel over a per-session loopback relay. Classic terminal-mirror adapters, `@xterm/headless`, `TuiDebugClient`, `classicPresentation` and `VOMP_TSP` overrides have been retired; historical migration records remain in [TSP-MIGRATION.md](TSP-MIGRATION.md).

Supported binaries require `MIN_OMP_VERSION` (`"19.4.0"` in `src/main/omp/locate.ts`). In-app `omp` update checks and runs target up to `MAX_SUPPORTED_OMP_VERSION` (`"19.8.11"` in `src/shared/ompUpdates.ts`), while externally updated newer binaries continue to run.

```mermaid
flowchart LR
  subgraph Renderer["Renderer (React)"]
    UI["Chat, panes and screens"]
    GC["Collab guest client and worker (AES-GCM)"]
    TS["Semantic omp screen and native controls"]
  end
  subgraph Main["Electron main (Node)"]
    SH["SessionHost and TSP applier"]
    RL["Loopback relay (127.0.0.1 and ::1)"]
    CLI["OmpCli, IPC schemas, Git and Services"]
    IDX["SessionsIndex and data worker"]
  end
  PTY[["omp in node-pty (TSP)"]]
  OMP[("omp CLI subcommands")]
  FS[("omp data root and sessions")]
  UI -- IPC --> SH
  SH -- "TSP events, guarded paste and keys" --> PTY
  PTY -- TSP documents --> SH -- IPC --> TS --> UI
  PTY -- collab host ws --> RL -- ws --> GC --> UI
  CLI -- spawn --> OMP
  IDX -- reads --> FS
```

Each open chat has a `SessionController` (`src/renderer/src/state/session.ts`) that starts or adopts a `SessionHost` only when a live `omp` process is needed. Viewing saved history and read-only terminal follows reads JSONL session files directly without spawning `omp`.

## Subsystem guides

| Guide | Topics covered |
|---|---|
| [Process boundaries, security and data sources](architecture/process-boundaries-and-data.md) | Sandbox and IPC allowlist/schemas, relay sharing, executable checks, session leases, forks, worker offloading, file references, providers, session storage and compatibility |
| [Session hosts, TSP and collab](architecture/hosts-tsp-and-collab.md) | `SessionHost` lifecycle, config overlays, idle hibernation, collab pacing and `GuestBacklog`, TSP surfaces and claims, D10 question arbitration, semantic input, HTML `ask` forms and native bridge extensions |
| [Transcript, tools and helpers](architecture/transcript-tools-and-helpers.md) | Tab lifecycle, virtualized transcript windows, scroll following, rich SVG/Mermaid/charts/media, tool renderers, saved bash output recovery, isolated bash visualization and helper tracking |
| [Live previews, panes and git review](architecture/previews-and-panes.md) | Per-chat Dock layouts, status bar, `vomp-preview:` protocol, streaming media and Office viewers, editor and browser launches, live handoffs and linked worktree management |
| [Renderer loading, performance and packaging](architecture/renderer-loading-and-packaging.md) | Lazy chunks, deferred i18n namespaces, `LoadBoundary` recovery, bundle guard ceiling, Phosphor pruning, hidden-window snapshots, Windows ConPTY and Electron fuses |
| [Updates, rollback and diagnostics](architecture/updates-and-diagnostics.md) | Release checks, SHA-256 verification, anonymous check counts, Homebrew and Scoop switching, rollback skips, Crashpad, redacted logs, opt-out Sentry reports and streaming benchmarks |
| [Upstream oh-my-pi PR blueprints](architecture/upstream-omp-prs.md) | Focused upstream PR specifications to retire local registry, fork, save-path, localhost encryption, internal subpath, and RPC polling workarounds |

Related project documents:

- [SPEC.md](SPEC.md) for product behavior and feature scope
- [DESIGN.md](DESIGN.md) for visual tokens, layout scale and motion rules
- [COMMANDS.md](COMMANDS.md) for slash commands and keyboard shortcuts
- [VOICE.md](VOICE.md) for editorial and UI copy standards
- [LIVE-PREVIEW.md](LIVE-PREVIEW.md) and [BASH-VISUALIZATION.md](BASH-VISUALIZATION.md) for feature verification protocols
- [RELEASING.md](RELEASING.md) for signing, notarization, installers and release steps

## Source layout

```
src/
  shared/        IPC allowlist/types, semver, themes, rollback, preview package and TSP projection helpers
  main/          Electron main: app lifecycle, origin/schema-checked IPC, windows, menu and quit flow
    features/    Domain IPC handlers (advisor, agents, collab, config, git, mcp, memory, panes, preview, updates, usage)
    git/         Git subprocess wrappers, file watchers, commit generation and worktree guards
    omp/         Host modules, TSP session applier/driver, relay, CLI wrappers, locator, leases and session index
    services/    Diagnostics, editors, default browser, preview protocol/Office runtime, app metrics and update digests
    workers/     Node worker thread runtime for session scanning, spend aggregation and memory queries
  preload/       Context-isolated window.vomp bridge and API declarations
  renderer/src/  React application
    chat/        Composer, queues, history drafts and virtualized transcript rows/question presenters
    collab/      Vendored collab guest client, Web Worker transport and wire helpers (MIT, see NOTICE)
    tool-render/ Structured tool call renderers (eval, bash, read, search, GitHub/GitLab, tasks, jobs)
    shell/       Window frame, title bar, sidebar, Dock panel, SheetHost and status bar
    features/    Lazy-loaded panes, live previews, onboarding, setup wizard, settings, pages and session tools
    registry/    Feature registries, lazy chunk loaders, idle scheduler and LoadBoundary components
    state/       App store, SessionController modules, idle hibernation, TSP stores, history and layout normalization
    transcript/  Shared Markdown, math, syntax and color-swatch rendering helpers
    ui/          Design-system primitives, menus, charts, motion hooks and PageFrame navigation slots
    i18n/        Eager and deferred locale namespaces
    theme/       Design tokens (ink chrome, light default sheet, dark theme and high-contrast palettes)
```
