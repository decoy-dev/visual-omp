# Upstream oh-my-pi PR blueprints

visual-omp runs live chats through `omp` in a PTY with the Tern Surface Protocol (TSP), collab WebSocket events, and an extension bridge (`src/main/omp/native-extension.ts`). Direct comparison with `oh-my-pi` v19.4.11 found seven blockers that prevent switching hosted sessions to `--mode rpc-ui`: `ctx.sessionModes` is `undefined`, `CollabController` requires `InteractiveModeContext`, `--no-pty` disables auto-title, auto-graph, Mermaid/SVG embeds, and out-replies, `--restore` exits with `CliUsageError` in RPC mode, `/schedule` and idle recaps require interactive mode, `ctx.ui.custom()` is stubbed, and around 30 interactive slash commands lack RPC handlers.

Keeping the PTY host until RPC mode reaches parity avoids those regressions. Six narrow upstream pull requests to `can1357/oh-my-pi` would retire the remaining file-registry polls, child CLI spawns, localhost encryption overhead, and internal subpath imports in visual-omp. See [the architecture index](../ARCHITECTURE.md) for the surrounding modules.

## PR 1: Collab room link and change event on ExtensionAPI

### Motivation

`src/main/omp/host-room.ts` (`HostRoomController`) drives collab discovery and the `omp collab list --json` and `omp collab link <id> --json` fallback, while `src/main/omp/collab-registry.ts` (`discoverCollabRoomHost`) reads `~/.omp/run/collab-hosts/<entryId>.json`, speaks `omp`'s internal Unix-socket/named-pipe NDJSON handshake, and calls `findRoomHost` in `src/main/omp/room-host.ts`. On Windows, an `omp.exe` Bun launcher spawns a child `bun.exe` that holds the room, so `findRoomHost` must match across candidate PIDs and timestamps.

### Proposed upstream surface

Expose `ctx.collab?.getLink()` returning `{ roomId: string; controlUrl: string; viewUrl: string; generation: number } | null` on `ExtensionContext`, and emit a `collab_room_changed` extension event on `ExtensionAPI` whenever a room opens, rotates, or closes.

### Minimal verification check

Start an interactive `omp` session with an extension that logs `ctx.collab?.getLink()` and listens to `pi.on("collab_room_changed", ...)`. Verify the event fires with a matching `controlUrl` and incremented `generation` on initial room join and after `/collab` room replacement without spawning `omp collab`.

### Fallback and compatibility

`native-extension.ts` can feature-detect `collab_room_changed` and `ctx.collab?.getLink`. Until older `omp` versions age out of `MIN_OMP_VERSION`, `host-room.ts` and `collab-registry.ts` retain registry exchange and `omp collab link --json` when no extension room link arrives.

## PR 2: Tree navigation and fork methods on ExtensionContext

### Motivation

In `v19.4.11`, `navigateTree`, `branch`, and `fork` exist on `ExtensionCommandContext` rather than `ExtensionContext`. Because visual-omp triggers saved forks from React buttons outside slash commands, `src/main/omp/fork.ts` spawns a short-lived `omp --resume <file> --mode rpc` subprocess, sends `fork` and `get_state`, and waits up to five seconds for lease release before opening the new tab. Live rewinding runs `/tree` and drives semantic TSP overlays in `src/renderer/src/features/session-tools/navigateTsp.ts` through `host:tsp-event` (`TSP_ACTIONS.tab`), `host:tsp-tree-activate` (`HostInputController.tspTreeActivate` in `src/main/omp/host-input.ts`), and `host:tsp-answer`.

### Proposed upstream surface

Expose `navigateTree(targetId, options?)`, `branch(entryId?)`, and `fork(entryId?)` directly on `ExtensionContext` (returning `{ sessionFile, sessionId, cancelled }`), or via documented `ExtensionAPI` session-control helpers usable from custom extension message handlers.

### Minimal verification check

Call `ctx.fork(entryId)` and `ctx.navigateTree(entryId)` from an HTTP or pipe callback registered in an extension startup hook (outside a registered slash command handler). Confirm the new JSONL session file exists on disk, session leases update, and the resolved payload includes `{ sessionFile, sessionId, cancelled: false }`.

### Fallback and compatibility

Guard calls with `typeof ctx.fork === "function"` in `native-extension.ts` and fall back to `forkSavedSession` in `src/main/omp/fork.ts` for prior releases.

## PR 3: Custom save path on resolvePlanReview

### Motivation

`ctx.resolvePlanReview(reviewId, action)` supports approving, compacting, refining, or saving a plan review, while picking `"save"` with a custom copy filename still opens an interactive prompt inside omp's TUI. `src/renderer/src/features/session-tools/planReviewTsp.ts` drives that Save-as flow by sending TSP text-input events and waiting for screen transitions.

### Proposed upstream surface

Accept an optional `path` option on `ctx.resolvePlanReview(reviewId, "save", { path?: string })` (and matching TSP payload support) so extensions can write the plan copy directly to a chosen target path and resolve without opening a secondary terminal prompt.

### Minimal verification check

Trigger plan review in fixture mode, call `ctx.resolvePlanReview(id, "save", { path: "/tmp/custom-plan.md" })`, assert the markdown file is written at that exact path, and confirm no interactive filename prompt opens in the TUI.

### Fallback and compatibility

Keep `planReviewTsp.ts` screen driving when `resolvePlanReview` omits custom `path` support on older binaries within the supported range.

## PR 4: Plaintext local parent-host transport option

### Motivation

Every localhost collab frame generated by `omp` is encrypted and authenticated with AES-256-GCM before crossing WebSocket frames through `LoopbackRelay` (`src/main/omp/relay.ts`) to Chromium's renderer Web Worker (`src/renderer/src/collab/lib/collab.worker.ts`), even when `omp` runs on the same machine as its desktop parent host (`visual-omp`). Removing redundant symmetric encryption and an extra WebSocket proxy hop lowers latency and CPU usage during high-throughput streaming and large session snapshots.

### Proposed upstream surface

Add an opt-in parent-host local transport mode (enabled by explicit startup flag or environment handshake such as `--collab-local-ipc <endpoint>`) delivering plaintext NDJSON collab frames over a private Unix domain socket (`0700` directory permissions and `0600` socket and credential files) or Windows named pipe between `omp` and the parent host on `127.0.0.1` / loopback. Keep AES-256-GCM encryption mandatory whenever remote share bridges or network relays are active.

### Minimal verification check

Launch `omp` with the local parent-host transport flag pointed at a temporary `0700` socket/pipe endpoint. Stream a 1,000-line tool output and verify frames arrive unencrypted across the local socket while a remote `/collab` share still requires and negotiates AES-256-GCM keys cleanly.

### Fallback and compatibility

Keep the `LoopbackRelay` WebSocket and `collab.worker.ts` AES-GCM path active for remote shares and for binaries that do not advertise the plaintext local transport capability.

## PR 5: Public package exports for helper modules and builtin commands

### Motivation

`src/main/omp/native-extension.ts` relies on deep internal subpath imports inside `@oh-my-pi/pi-tui` (`theme/loader`, `theme/color`, `theme/runtime`, and `theme/theme`) and inside `@oh-my-pi/pi-coding-agent` (`modes/magic-keywords`, `session/magic-keywords`, and `modes/settings`), which break when upstream reorganizes internal files. Separately, `src/main/services/omp-builtin-commands.ts` manually mirrors all 95 active top-level builtin slash commands from `v19.8.11` (99 catalog entries including removed `/seance`, `/refresh`, `/reload-plugins` and `/wrapped`) because `pi.getCommands()` omits builtins and `BUILTIN_SLASH_COMMAND_DEFS` is not exported from `@oh-my-pi/pi-coding-agent`.

### Proposed upstream surface

Re-export `theme/loader` and theme color helpers from `@oh-my-pi/pi-tui`'s package `exports` map, re-export `magic-keywords` helpers from `@oh-my-pi/pi-coding-agent`, and export `BUILTIN_SLASH_COMMAND_DEFS` (or include readonly builtin metadata in `pi.getCommands({ includeBuiltins: true })`) from `@oh-my-pi/pi-coding-agent`.

### Minimal verification check

Import `BUILTIN_SLASH_COMMAND_DEFS` and the documented `magic-keywords` and `theme/loader` entrypoints in TypeScript under `moduleResolution: "bundler"` and `"nodenext"` without deep relative dist paths. Confirm every builtin definition exposes `name`, `description`, `hint`, and subcommand specs.

### Fallback and compatibility

Retain the mirrored command table in `omp-builtin-commands.ts` and existing internal imports for versions older than the upstream release exporting these entrypoints, enforced by `compat.live.test.ts`.

## PR 6: Headless RPC capabilities and per-call config

### Motivation

Three gaps force `visual-omp` to keep extra background `omp` subprocesses running: `--mode rpc` disables terminal/extension behaviors needed by helpers, `predict_word` binds its `spelling.autocomplete` settings to the process startup `cwd` (`src/main/omp/predict.ts` therefore keeps an LRU cache of up to four `PersistentRpc` workers per workspace), and reading global or project configuration (`src/main/features/config.ts`) spawns `omp config list/get --json` processes because RPC exposes no config-read command.

### Proposed upstream surface

Add three backward-compatible RPC capabilities:
1. An opt-in `--rpc-interactive-features` flag permitting extensions and rendering hooks when hosted headless tools opt in.
2. An optional `cwd?: string` parameter on the `predict_word` RPC request that resolves `spelling.autocomplete` for that directory per call instead of binding the whole process to its startup directory.
3. A read-only `get_config` RPC command (`{ scope?: "global" | "project" | "effective", cwd?: string }`) returning parsed configuration values and sources without shell-spawning `omp config list`.

### Minimal verification check

Start one `omp --mode rpc` worker in a neutral folder, send two `predict_word` requests with distinct `cwd` arguments (one enabling autocomplete, one disabling it) plus a `get_config` call, and assert the worker returns folder-accurate settings and completions with a single process.

### Fallback and compatibility

Keep the bounded per-folder `PersistentRpc` LRU cache in `src/main/omp/predict.ts` and `omp config list/get --json` wrappers in `src/main/features/config.ts` until `omp` advertises these RPC fields in `get_state` or startup capability responses.
