# Process boundaries, security and data sources

visual-omp separates subprocess ownership, filesystem access, network connections and untrusted content across Electron's main, preload and renderer processes. The [architecture index](../ARCHITECTURE.md) lists all sibling guides.

## Process isolation and IPC

The Electron main process owns every subprocess, file handle and network socket. The renderer process runs sandboxed with context isolation and reaches main only through the typed preload API exposed at `window.vomp` (`src/preload/index.ts`). Packaged builds serve the renderer from `vomp-app://app/index.html` (`src/main/services/app-protocol.ts`) rather than `file://`. The protocol handler rejects traversal segments and excludes build metadata under path confinement with `X-Content-Type-Options: nosniff`. Model output and Markdown render in the DOM without Node access. Web and mail links open externally through main, while existing local reply targets open in the chat's Files pane.

Every `ipcMain.handle` call passes through `src/main/ipc.ts` (`handle`, `handleWithEvent` and `handleLazy`). Main verifies that `event.senderFrame` equals `event.sender.mainFrame` and matches the app's allowed origin (`src/main/services/app-origin.ts`). In packaged builds `app-origin.ts` checks `vomp-app://app`, and in development it checks the dev server URL. `src/shared/ipc-channels.ts` declares the compile-time and runtime channel allowlist (`INVOKE_CHANNEL_MAP`), and `src/main/ipc-schemas.ts` validates arguments for every invoke channel with Zod before invoking the feature handler. Remote error helpers (`src/shared/errors.ts`) preserve error messages and strip Electron's invoke prefix at display boundaries. Browser permission handlers deny all requests except audio capture from the main-frame app document, popup windows are blocked, and packaged builds ignore `ELECTRON_RENDERER_URL`.

Main registers lazy feature handlers via `handleLazy` so heavier feature modules load on first valid invocation after schema validation.

## Relay and live sharing

The per-session WebSocket relay (`src/main/omp/relay.ts`) binds only on loopback (`127.0.0.1` and `::1`), accepts origin-free omp host connections and browser connections from the app's exact origin, caps frames at 16 MiB and refuses to reopen an ended room. Because omp normalizes relay URLs to an origin, relays do not carry private path tokens without an upstream protocol change.

Live sharing in `src/main/features/collab.ts` observes `SessionHost` updates in main so it tracks room replacement across generations without requiring a mounted Share dialog. Project settings override global settings when resolving sharing endpoints. Before publishing through a relay or browser client other than the default `my.omp.sh` endpoints, main displays both endpoint URLs in a native confirmation dialog; cancellation leaves the room private.

A share retains its approved endpoints across room replacements. Room closure clears obsolete control and view URLs; the next resolved host link publishes a replacement bridge, updates both links and flags the link change so remote browsers reconnect through the new URL. Explicit Stop sharing or host exit turns off automatic publication, and stopping or replacing a host while endpoint consent is pending cancels publication. Stopping sharing unpublishes the bridge without rotating omp's room credentials, so republishing the unchanged room restores the same control and view URLs and keeps existing QR codes valid; the Invite dialog explains this behavior while shared and while stopped. Chat payloads are encrypted end to end, though connection metadata remains visible to the relay.

One Electron `powerSaveBlocker` (`prevent-app-suspension`) covers all active shares without preventing display sleep or lid-close suspension. Stopping the final share, host exit or terminal bridge failure releases the blocker. `ShareQr` and `qrcode-generator` load only with the lazy Share dialog, generate codes locally with fixed high-contrast light/dark tokens and send no keys to external QR services.

## Executables, session leases and forks

`src/main/services/executable.ts` resolves app-selected executables before spawning them. PATH search inspects only absolute directories containing regular executable files so empty or relative entries cannot pick binaries from the active project folder. POSIX builds check execute bits; Windows builds inspect case-insensitive environment keys, `.com` and `.exe` suffixes or exact extensionless targets, rejecting drive-relative and root-relative paths while supporting symlinks. Interactive terminals resolve their shell separately and pass the user's shell command directly. An explicit omp binary override keeps its normalized absolute path across version checks and later commands.

Ownership detection in `src/main/omp/elsewhere.ts` checks `omp session lease --json` first when `omp 19.5.0` or later is installed, then inspects omp's OS-level session-id lease under `run/session-owners` (including `$XDG_STATE_HOME` when set) for any session ID the broker reports as free so older omp processes are still caught:

- **macOS:** observes the open `flock` sidecar descriptor.
- **Linux:** checks both the legacy abstract socket registry and the `F_OFD_SETLK` OFD-locked sidecar independently so an unreadable `/proc/net/unix` does not mask an active sidecar holder, while marking a session free only when both checks clear.
- **Windows:** opens the existing global mutex without creating or waiting on it, reporting unknown if inspection fails.

Linux and Windows derive lease names from two seeded xxh64 hashes of the canonical sidecar path (`src/main/omp/lease-name.ts`). When broker or header inspection fails or a session header is unreadable, `elsewhere.ts` falls back to writable descriptors and terminal-breadcrumb checks. A matching session header aligns aliased paths to one lease, and main attributes ownership to this app on macOS and Linux only when the observed holder PID matches an active host. omp resolves write races at save time by continuing in a sibling file.

Conversation forks (`src/main/omp/fork.ts`) resolve the active continuation chain, spawn a short-lived `--resume` RPC child with extensions, tools, skills, rules, context files and title generation disabled, call `fork(entryId?)`, and read the new session identity via `get_state`. Main waits up to five seconds for confirmed child exit (escalating after three seconds) so the snapshot process releases its lease before the renderer opens the copy, leaving the source file, nanosecond modification time and lease unchanged.

## Main-process worker offloading

Main delegates expensive disk scans and Mnemopi storage operations to a Node worker thread (`src/main/workers/main-data.worker.ts`) wrapped by `src/main/workers/main-data-client.ts` and `src/main/workers/main-data-runtime.ts`. Only `main-data-client.ts` imports the `?nodeWorker` entry point so standalone CI scripts that share `src/main/omp` helpers never pull in Electron worker bindings; unit tests leave the runtime unset and execute the same functions in process.

Worker operations cover physical session scanning and single-file summary reads (`scanPhysicalSessions`, `readSessionSummary`, `resolveSessionFile`), spend aggregation (`computeSpend`, with a 120-second timeout), prompt history and recap JSONL queries (`readPromptHistory`, `readSessionRecaps`), and scoped Mnemopi memory CRUD (`mnemopiScopes`, `listMnemopiEntries`, `readMnemopiEntry`, `deleteMnemopiEntry`). Fuzzy file matching (`src/shared/fuzzyFiles.ts`) runs with caller-supplied query limits rather than unbounded full-tree scans.

## Transcript file references and local links

`fs:resolveRefs` (`src/main/services/fileRefs.ts`) resolves exact file references directly and searches exact relative references across two tiers: reply directories, the chat folder and matching turn outputs first, then tool execution bases if the primary tier finds no match. Ambiguous primary matches stay unresolved. Within each tier, exact candidates precede repeated leading-folder stripping, skipping `..` traversals and normalizing Windows backslashes.

For abbreviated final path segments containing `U+2026`, main inspects bounded directory handles across earlier-named reply directories (latest first), chat/output roots and tool bases, skipping hidden entries and symlinks, aborting oversized scans (`FILE_REF_LIMITS`) and accepting a folder only when one regular file or subdirectory matches. Local Markdown anchors join the same pass after single-pass percent decoding, retaining authored link labels while missing local targets do nothing on external dispatch because main permits only allowed external URL schemes and `render.ts` excludes `file:` URLs.

## Data sources

| Need | Source |
|---|---|
| Live chat state | Collab guest snapshot (`SessionController`) |
| Session history | `<omp-data-root>/sessions/<encoded-cwd>/<ts>_<id>.jsonl` |
| Settings | `omp config list/get/set --json` |
| Model roles, presets | `config.yml` `modelRoles` and `modelPresets` |
| Models | `omp models --json` |
| Agents | `~/.omp/agent/agents/*.md`, `<project>/.omp/agents/*.md`, bundled via `omp agents` |
| MCP | Saved config definitions read with neutral cwd and per-server consent for project checks |
| Usage and limits | `omp usage --json` and `omp usage reset` (`main/features/usage/resets.ts`), local spend cache via `extensions:spend` (up to 371 days) |
| Working state | `SessionController` snapshots (`workingSince`) and explicit tool start/result timestamps |
| App CPU and memory | `app:metrics` (`main/services/app-metrics.ts`) computing cumulative CPU-second deltas divided by logical CPU count (0% to 100%) and summing working-set KiB |
| Dock visibility | `state/app.ts` (`useDockVisible`, `currentDock`, shared through `state/dockSelectors.ts`) |
| Git | `git` and `gh` subprocess wrappers |
| App updates and installers | Official `decoy-dev/visual-omp` GitHub Releases API and trusted GitHub asset hosts |
| Update-check counts | Anonymous version/platform/arch POST to Cloudflare Worker collector (`workers/update-count`) |

App resource polling belongs to `shell/useAppMetrics.ts`, which queries `app:metrics` every two seconds only while a window is mounted, visible and restored. Main refuses native sampling while hidden, drops stale pre-visibility replies and resets the CPU delta baseline on resume. Only aggregate CPU percentage and memory bytes cross IPC.

## Providers, accounts and authentication

`src/main/features/providers.ts` discovers provider models, usage and login methods in `NEUTRAL_CWD` with extensions disabled so background Settings reads stay isolated from project-specific extension config, while interactive terminal `omp login` runs inside the selected folder. Authenticated login entries without independent provider evidence remain sign-in methods rather than duplicate connected rows.

Stored per-account sign-outs call `get_logout_accounts` and `logout` RPCs in the neutral RPC process after revalidating exact provider, credential ID, type, label and detail; credentials never cross IPC. `expiredSignIns.ts` inspects `disabledCredentials` from `omp usage --json`, skips omp's own `SIGNED_OUT_CAUSE` entries, deduplicates notifications per launch and persists shown keys under `expiredSignInsShown`.

Sign-in transfer runs `omp auth export` and `omp auth import <file>` in `NEUTRAL_CWD` with native file dialogs in main, writing exported data atomically through a private sibling directory with mode `0600` after warning about plaintext secrets and refresh-token rotation. Credentials never enter logs or IPC payloads.

## Session storage, continuation folding, pins and edits

`src/main/omp/history-path.ts` and `src/main/omp/paths.ts` resolve omp's agent and data roots from the login-shell environment (`userEnv`) on each lookup without caching or spawning omp: on macOS and Linux, `$XDG_DATA_HOME/omp` is used when that directory exists (with `profiles/<name>` for named profiles), falling back to `~/.omp/agent`. Because `userEnv` does not source project `.env` files, environment overrides defined only inside `.env` are resolved only inside hosted omp sessions (`native-extension.ts` publishes `historyDbPath`).

Saved and followed transcripts resolve their active branch leaf in `src/renderer/src/state/history.ts` using omp's replay rule (`activeLeafId`), walking saved ancestry when collab omits an intermediate node. `main/omp/sessions.ts` folds `continuationOf` sibling copies into the newest conversation entry once the successor contains the predecessor's latest non-exit entry, while live hosts keep their own exact physical file.

Conversation deletion (`main/omp/session-trash.ts`) stops app hosts for the complete continuation chain, verifies every file's ownership lease is clear, and moves each file and artifacts directory to the OS trash via `shell.trashItem`. Pins read `session-pins.json` and mutate via `/pin <id>` in a no-session RPC child (`main/omp/session-pins.ts`). Saved renames (`main/omp/session-rename.ts`) refuse externally held files, verify exact `get_state` identity in a `--resume` RPC process and call `set_session_name` to update omp's 256-byte title slot and index.

## MCP, agents, skills and project configuration

MCP inspection (`src/main/features/mcp/`) reads saved configuration without loading project scripts or environment substitutions for background checks, using a root `disabledProviders` overlay during discovery and requiring an explicit native confirmation naming scope, folder and destination before resolving project-scoped server checks or running built-in MCP sign-in.

Helper definitions (`src/main/features/agents/parse.ts`) follow omp declaration rules: only absent or null `tools` selects defaults, empty or malformed values yield an empty built-in allowlist with warnings, and explicit `yield`, `structured` and `output` schemas round-trip unchanged. `src/main/omp/project-discovery.ts` stops helper and skill directory walks before home and temporary-root ceilings (`/tmp`, `/var/tmp`, `os.tmpdir()`). `project:instructions` manages `contextFiles.extra` with filename validation shared in `src/shared/instructionFiles.ts`.

Configuration layers (`src/main/features/config.ts`) read global and project settings via `omp config list --scope global|project --json` and write changes through comment-preserving YAML transactions (`parseConfigLayer` reconstructs dotted paths while withholding credentials). Approval settings (`config:approval`) handle the four known modes (`always-ask`, `always-ask-cached`, `write`, `yolo`), preserve unknown modes raw, and run `/forget-approvals` through `config:approval:forget` with `agentInvoked: false`. Manual-only skills (`skills.manualSkills`), retry fallback chains (`config:roles:fallbacks`), extended-context compaction previews (queried via dual config overlays with `extendedContext` toggled) and Settings Permissions follow the same layered config rules.

## Compatibility and first-run onboarding

The collab wire protocol is versioned (`COLLAB_PROTO`). At startup, `src/main/omp/locate.ts` runs `omp --version` and checks it against `MIN_OMP_VERSION` (currently `"19.4.0"`). Older binaries are rejected by `ompPath` and the setup screen; only update checks and `omp update` can run them. In-app omp update checks and installs are capped at `MAX_SUPPORTED_OMP_VERSION` (`src/shared/ompUpdates.ts`, currently `"19.8.11"`). When installed omp is below `MAX_SUPPORTED_OMP_VERSION` and upstream omp has published a newer release, visual-omp still offers and installs `MAX_SUPPORTED_OMP_VERSION` via bun, npm, mise or Stencil's signed standalone binary (`src/main/services/omp-pinned.ts` and `src/main/features/updates/omp-pinned.ts`), verifying the release manifest signature with Stencil's pinned RSA key and keeping Homebrew and Nix installs unpinned; externally installed newer omp binaries still run.

First-run setup (`SetupWizard` and `MiniShell`) gates on loaded omp status and `setupCompleted`. It walks through welcome, conditional omp install or update, provider authentication (`omp login` in an inline terminal), default model, permissions (defaulting new profiles via `ensureNewUserApproval` while refusing to overwrite unrecognized modes) and app appearance before transitioning into the main window.
