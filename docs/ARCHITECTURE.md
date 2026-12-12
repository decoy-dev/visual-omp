# visual-omp architecture

## Overview

This document describes current behavior. App-hosted chats use omp's Tern Surface Protocol (TSP) by default on macOS, Linux and Windows. Settings > Advanced offers "Classic omp terminal" for new chats; the switch is off by default. Classic adapters remain while that setting exists. The migration and dated platform evidence are tracked in [TSP-MIGRATION.md](TSP-MIGRATION.md).

```mermaid
flowchart LR
  subgraph Renderer [Renderer (React)]
    UI[Chat / panes / screens]
    GC[Collab guest client<br/>(AES-GCM, vendored from collab-web)]
    TS[Semantic omp screen / native controls]
    XT[xterm.js terminal sheet<br/>classic hosts]
  end
  subgraph Main [Electron main (Node)]
    SH[SessionHost]
    RL[Loopback relay<br/>127.0.0.1 + ::1, per session]
    CLI[OmpCli / ConfigFiles / Git / Files]
    IDX[SessionsIndex]
  end
  PTY[[omp in node-pty<br/>TSP or classic]]
  UI -- IPC --> SH
  SH -- TSP events / guarded paste and keys --> PTY
  PTY -- TSP documents --> SH -- IPC --> TS --> UI
  PTY -- classic screen bytes --> SH -- IPC --> XT
  PTY -- collab host ws --> RL -- ws --> GC --> UI
  CLI -- spawn --> OMP[(omp CLI subcommands)]
  IDX -- reads --> FS[(omp data root / sessions)]
```

Each open chat has a **SessionController**. Open chats are the `tabs` list in
`src/renderer/src/state/app.ts`, initially in order of opening and manually reorderable through `moveTab`. The existing saved layout persists that order. `shell/Sidebar.tsx` presents this as Current chats and
also lists saved chats in the Projects tree. A controller starts or adopts a **SessionHost** when omp runs for that
chat; viewing saved history alone needs no host. `releaseKeepsNumbers` in `state/chatSelection.ts` decides release:
when the user moves to another chat, a saved chat that was only viewed (no host, no sent input, no draft or
attachments, no open omp terminal) is released unless a chat that was already open appears later in Current chats,
which keeps every ⌘ number stable. A viewed chat whose side panel is open, or was resized, also stays open
(`keepsChatOpen` in `state/dockLayout.ts`), so the panel is there when the user comes back. Closing a saved chat adds it to the
reopen stack with its text draft and side panel layout. Reopen closed chat restores the last eligible entry without
starting omp. `normalizeRestoredChatSelection` in the same file
repairs the persisted layout on launch: it drops chats that can't be restored, keeps a valid split, and keeps the
project last shown (else the focused chat's). The app then always opens on Home (`features/home`), with the open
chats back in the sidebar; pages are not restored. Split view can show two chats, each with its own controller.

The status bar uses `statusItems` for every entry, including locked omp recovery and update controls.
`shared/statusBarPreference.ts` normalizes the single app-wide `statusBar` preference on load and write, retaining
the existing defaults and preventing recovery ids from being hidden. `shell/statusbar/layout.ts` orders
each side by saved ids, then registry order. Appearance and the lazy right-click checklist share those rules.
Layouts also record `seen` ids. Layouts saved by 0.7.8 without that record treat its existing
registrations as seen; new optional ids receive their hidden default once. Normalization records
the current ids so enabling a newly introduced item remains enabled after saving and reloading.
The optional focused-chat components load from their own chunk: context reads collab usage,
model and thinking reuse the composer readers, queue reads `SessionView.queue`, time reads
`workingSince` with the existing duration formatter, and helpers use the Tasks `runningHelpers` rule.
Prompt cache reads only the current host, epoch and generation's `omp.composer.cache` segment.
Its label and two-line tooltip quote omp's `aria` and `title`, preserving inferred predictions,
cache-miss reasons and resend bounds without deriving them from billed usage. Missing facts,
classic hosts and unavailable or stale documents render no item.
The Appearance list, its reorder and visibility helpers, and the complete right-click menu load lazily.
Their labels and optional metric formatting use the deferred settings translation namespace.
Empty status-item wrappers use the CSS empty state to remove their flex box, without suppressing
populated recovery controls. Settings' move buttons share `moveStatusItem` with keyboard and drag.

New chats without an explicit project use `app:info.defaultChatFolder`, computed in main by the pure
`shared/chatFolder.ts` rule: `/tmp` on macOS and Linux, and `os.tmpdir()` on Windows. The app store loads it
alongside preferences; `newChat()` also requests it when called before initialization finishes. The sidebar
button calls `newChat()` without a project. The `chat.new` command uses its explicit session's folder (the
focused chat for keyboard and menu commands, the originating chat for `/new`), or the visible project
overview's folder. Home and pages use the default. Project actions and split-view creation pass their folder
explicitly. Session grouping uses the header's `cwd`, not the encoded directory name: existing macOS `/tmp`
chats have `cwd: "/tmp"` inside `--private-tmp--`, so the default keeps that spelling.

Saved-chat summaries keep the existing 64 KiB head read. When that window has no
displayable user prompt, `main/omp/sessions.ts` streams at most the first 4 MiB
and 4,096 lines, parsing only records up to 1 MiB, and stops at the first prompt.
The preview remains capped at 240 characters. This recovers prompts after large
opening memory, image or skill entries without loading a whole large transcript.
The existing per-file modification-time cache also retains fallback results.
Files that exceed these scan limits can still have no preview.

Recent ordering uses `SessionSummary.lastPromptAt`, the newest message you sent, which
`main/omp/session-prompts.ts` reads from the session file. The first read of a file goes back
from its end in 64 KiB steps until it finds one, keeping at most 64 KiB of a line while it reads
back to the line's start and noting whether the rest of that line marked it as omp's own. Later
changes read only the bytes omp appended since the last complete line. The scan records the
file's inode and the 64 bytes before its end. A change that appended nothing, a replaced or
shrunken file, one that grew by more than 8 MiB, and, as a heuristic for rewrites, one whose
bytes before the old end differ, is read back from its end again. Matching is byte-level
(`{"type":"message"` at the line start and `"message":{"role":"user"`), so omp's own entries
and quoted JSON in text never count, and user messages omp marks `attribution: "agent"` or
`synthetic` are skipped. `allSessions()` takes the newest time across a conversation's
continuation copies, or its earliest copy's creation time when none has one, returns
conversations in that order (Home's recent list keeps it), and `ProjectSummary.lastActivity`
is the newest `lastPromptAt` of the project's chats.

Home's folder selection is stored with its text and attachments in `useComposerDrafts`. `visitHome` keeps
the folder of an unfinished draft and resets an empty draft to the platform default. The mounted composer
subscribes to Home navigation too, so a quick return during its exit animation follows the same rule.
`sendHome` keeps the draft intact while the leave guard awaits a decision and clears its text, attachments
and chosen folder only after a chat starts. A cancelled or failed start leaves the draft unchanged.
The picker includes the default before it has saved chats and reads its settings through the same
project-scoped configuration calls as other folders. Choosing or registering a folder for the Home draft
leaves `activeProject` unchanged.

Each open chat also has its own side panel layout (open or closed, pane, width), held in `useApp`'s `docks` map keyed
by open-chat id; the rules are defined in `state/dockLayout.ts`. The key is the open-chat id rather than the session
file because a new chat has no file until omp writes one, `/new` and `/resume` change the file of the same chat, and
an id identifies one place in the window. A fork opens as a new chat and starts with its panel closed; a rewind stays
in the same chat and keeps its panel; a saved chat opened from the sidebar is a new open chat with a closed panel,
while Reopen closed chat brings back the panel it closed with; a chat moved to another folder before it sent anything
keeps its panel layout, but not its Files view, which goes with the old id. Home and project overviews share one
layout under a reserved key (`OVERVIEW_DOCK`). `currentDock` and `dockKey` read the layout on show (the focused
chat's); `showPane` and `toggleDock` take the scope a request came from (an open-chat id or `OVERVIEW_DOCK`), and
callers that wait on IPC, such as the terminal starters, fix that scope before awaiting. A toggle closes only a panel
that is on screen and otherwise brings it into view. Only layouts that differ from the default are stored, a chat's
layout is dropped when the chat closes, and `partialize` keeps the layouts of the restored chats and the overview, so
the map holds at most the open chats plus the shared overview entry. On launch `state/savedLayout.ts` reads the saved
layout field by field with explicit type checks: a field that is missing or of the wrong type keeps its default and a damaged chat
entry is dropped. The Files pane's viewer tabs, expanded folders and tree width follow the same scope in
`features/panes/files-store.ts` (not persisted, dropped with the chat, and a request from a chat that has closed
writes nothing).

Rewind Undo retains the preceding leaf and composer text in `session-tools/rewindUndo.ts`.
It reuses the same `/tree` navigation and screen-activity drive lease in classic and TSP hosts.
This follows omp 18.18.6's `SelectorController.#undoRewind`, which calls `navigateTree` without
a branch summary and restores the displaced draft. The existing path also works on omp 18.15.
The toast's dismissal callback releases its controller subscriptions. Sent-input events, new
entries, work starting, another displayed branch, session identity changes and host generation
or TSP epoch changes invalidate it. A preceding user-request leaf is ineligible because omp
navigates to that entry's parent rather than restoring that exact leaf.
Classic hosts also omit Undo for a preceding entry without a supported painted-row probe.

Live visual previews use `features/live-preview/`, whose tracker loads through `lazyView` and subscribes to every open chat's controller while `livePreview` is enabled. Snapshot callbacks coalesce work at 100 ms; `subjects.ts` derives the current turn's subjects from collab and watcher changes. A small per-tab store keeps selection and final frames independently of Outputs visibility. Format adapters load dynamically, and the stage limits updates to each adapter's `maxFps`. The Outputs badge reads the same store. `livePreviewOpenOutputs` defaults off and opens only the originating chat's panel.

The live stage measures the pane budget after its chrome, while adapters report intrinsic content height and any required minimum. Compact previews end after their content, returning space to saved output sections in the outer scroll; viewport adapters retain the available height. Video reserves a width-limited 8rem player minimum and lets the outer pane scroll when its picture, tiles and controls cannot fit. Selecting a saved image or PDF replaces the stage with a full-height viewer. The sequence adapter reuses `fs:list` for its declared folder, keeps at most twelve matching regular files in numeric order and streams visible thumbnails through file-only grants. Its large frame retains the revision-safe image adapter, while the available height determines how many thumbnail rows fit.

`main/features/preview.ts` registers the `vomp-preview:` protocol and turn-scoped watcher. Per-subject tokens grant a narrow asset root or individually named files in broad folders. The protocol resolves and checks file paths and symlinks, caps reads, serves in-memory partial HTML, and applies a response CSP that blocks scripts and network requests. Before the HTML adapter shows a new revision, `preview:prepare` reads that document once under the same grant, containment and size checks and keeps the copy, which the frame's request for that revision receives; main keeps the two newest prepared revisions per token, so a missing or oversized save keeps the last good frame. Main cancels preview-page navigation and reports HTTP or HTTPS destinations for an explicit browser action. The watcher follows non-broad project roots and named output paths, filters supported visual files, and reports stable saves through `preview:changed`; its final debounced read completes after the turn and its background jobs end. It reports each path in the spelling the renderer gave (for example `/tmp/...` rather than macOS's `/private/tmp/...`), so a save matches the path omp's call named. A named path that does not exist yet is followed from its nearest existing folder, without a recursive watch of a broad folder, until the path appears. Replacing the named paths subscribes to the new ones at once and keeps the retiring ones until their pending reads finish, and on Linux the watcher reads each newly subscribed folder once, so saves made around a subscription change are not lost.

The Files viewer also renders saved `.html` and `.htm` files through the lazy HTML adapter, independently of the `livePreview` preference and its tracker. A normal file probe still distinguishes files from folders before choosing the adapter. Preview is the default; the existing segmented control switches to syntax-colored Source, remembered per viewer tab until it closes. The adapter owns and revokes its protocol token and handles blocked web navigation for that token, so the browser offer also works with the tracker off. Its persistent notice explains that scripts and network access are disabled. Open in browser reuses `app:openFile` with an HTML-only browser target, local-file validation and the existing native trust confirmation.

Local media viewers share that protocol instead of copying whole files over IPC. `panes:inspect` returns media metadata or the first 2 MiB of text through one nonblocking handle, refusing folders and special files. Files routes MP4, M4V, MOV and WebM to native video controls, and MP3, M4A, AAC, WAV, Ogg, Opus and FLAC to native audio controls. Images and PDFs, including saved Outputs, expanded views and image sequences, stream from checked handles without a total-byte cap. PDF requests check the header; `preview:prepare` also checks the final 1,024 bytes for a live PDF's EOF marker. Neither check validates the cross-reference structures. Native codec and document support still decide whether a file can render.

Live PDF preparation keeps immutable revisions on disk because a revision URL that rereads the source cannot restore earlier bytes after an overwrite. Main copies from the checked source handle in 64 KiB chunks, refuses a file that changes during copying, checks the copied header and EOF marker, and returns a child file-only grant through `preview:prepare`. The adapter retains the current and preceding checked revisions. An incomplete or unreadable save leaves the current viewer unchanged. If the iframe reports an error, its handler restores the preceding revision; Chromium's PDF plugin may not report document-parsing failures this way, so automatic detection of those failures is not guaranteed. The adapter revokes failed and obsolete children. Parent revocation cancels preparation and revokes all children, whose private files are removed. Preparations are serialized through cleanup with one replaceable pending request, and at most three child snapshots may coexist for the current, preceding and candidate frames. Saved Files and Outputs PDF views still stream the source directly without these revision copies.


`preview:grant` with `fileOnly: true` grants only the opened canonical path, ignoring asset-root and related-file widening. The existing containment, opened-inode checks, abort handling and revocation protect these requests too. Mounted views own their grants, including late responses; the last mounted image-cache consumer releases its grant. Changing the chat remounts its Files viewer. Blob-image IPC returns a signature-checked file grant rather than base64. Rasterized SVG transcript thumbnails release their temporary grants after drawing a small PNG. Only explicit copy/save actions rasterize a full displayed image, retaining the 40-million-pixel canvas guard to avoid a second oversized pixel allocation.

The existing stream reservations now cover all media: four per grant and sixteen globally, with 64 KiB byte-bounded queues and 8 MiB open-ended ranges. Image-grid and PDF requests wait for capacity without opening descriptors; abort and revocation release their waiters. Native players retain the existing `429` overload response. SVG responses stream without ranges because namespace repair changes byte offsets. Repair examines only the first 64 KiB chunk, preserving UTF-8 byte boundaries and declaring xlink for later chunks without unbounded buffering of XML prologs; a root beyond that chunk needs its own namespace declaration. Model attachment transfer retains its bounded 8 MiB payload reader, and Office conversion retains its bounded snapshot reader. Neither is used for local media viewing.


`services/default-browser.ts` resolves the default HTTPS browser before that confirmation: Launch Services supplies its app bundle on macOS, Windows supplies its HTTPS ProgId and registered executable command, and Linux supplies its desktop entry through `xdg-settings`. Discovery uses `execFile`, and browser launches receive the checked file through direct argument arrays with no shell. macOS uses `open -a`; Windows and Linux launch the selected executable detached, so the browser can remain open without a timeout. Unsupported templates or unavailable browser discovery retain the file-association fallback, explicitly described in the confirmation because that association may select an editor.
Linux desktop-entry discovery and macOS application checks use POSIX path functions explicitly.
Linux URI fields use POSIX file URLs regardless of the test host.

HTML entrypoints retain their existing intent: transcript file chips and rows, turn summaries, Files tree and folder entries, Outputs file rows, and Open in file/tool/Changes context menus all reach the same Files viewer. Changes row clicks still select a diff. The command palette's file results and non-image composer attachments insert `@` mentions; they do not open files. Explicit reveal and default-app actions remain separate. Grants use the project or the page's narrow folder for relative CSS and images; home and temporary-folder roots remain restricted.

Preferred code editor discovery and launching (`main/services/editors.ts`) expose `app:editors` and `app:openInEditor` over a fixed allowlist (`vscode`, `vscode-insiders`, `cursor`, `zed`, `windsurf`, `sublime`, `webstorm`) stored in `AppPreferences.preferredEditor`. Discovery checks `userEnv()` PATH binaries (rejecting Windows `.cmd`/`.bat` and extensionless POSIX shims), macOS `.app` bundles and bundled CLIs, and Windows native `.exe` installs including versioned JetBrains WebStorm folders. Launches validate canonical regular files and bounded 1-based line numbers and spawn directly without a shell, falling back to `openFile` when `preferredEditor` is `null`.

Live chat handoff export (`sessions:exportHandoff`) validates the saved session file, canonicalized working-folder identity (across symlinks, macOS `/private` aliases and Windows casing) and committed handoff entry before writing through a per-source write lock and atomic temp-file hard-link publish, while renderer live-handoff orchestration (`handoffNewChat.ts`) enforces live host, generation and session ownership before and after export. Pending `/schedule` prompts flow from omp's journal through `native-extension.ts` -> `native-bridge.ts` -> `HostState` (carrying both bounded rows and uncapped `scheduledPromptsTotal`) for live hosts, and fall back to saved `history.all` for followed read-only views; `workInFlight` includes pending scheduled prompts for close/quit guards while `activeTurnWork` excludes them for idle stale-chat restarts.

Linked worktree management extends `git:worktrees` with optional `{ status: true }` (running `git status --porcelain=v1 -z --untracked-files=all` per non-bare, non-prunable copy) and hardens `git:worktreeRemove` to validate listed linked non-main/non-bare/unlocked targets, reserve the canonical worktree in `main/git/worktree-guard.ts` across the idle check, watcher suspension and git removal (rejecting overlapping parent/child reservations symmetrically), reject copies with live main-process hosts, starting or running terminals (`listActiveTerminalCwds`) or active saved-session handoffs, run git from `main.path`, and suspend/restore `watch.ts` file watchers using canonical path keys around removal (keeping the reservation held across watcher restoration on failure via the owning exempt token). While a reservation is active, `startHost`, `startTerminal`, `watchRepo` and `SavedSessionHandoffService.handoff` refuse to start inside the reserved copy (an already-running chat elsewhere that runs omp-owned `/move` or `/wt` into the copy mid-removal is outside app startup control). `term:kill` (`main/terminals.ts`) resolves only after confirmed `onExit` for a spawned terminal, escalates on POSIX after a grace period, and rejects on signalling failures or timeout while keeping the terminal tracked. The lazy `WorktreesSheet` fails closed on unknown chat states (`stateKnown`), in-flight handoffs, unresolved canonical identities (batched by 100 within `fileRefs` limits) and failed `term:kill` or `host:stop` teardown.

For A2's packaged process-isolation investigation only, the main-process `VOMP_PREVIEW_ISOLATION_TEST=1` startup switch and an absolute fixture-file path permit inline scripts in prepared saved revisions of that single file. Main returns the test flag with the prepared revision; the lazy HTML adapter mirrors it with `sandbox="allow-scripts"`, without same-origin permission. Other revisions and files keep the normal policy. The switch enables loopback inspectors for the evidence collector and requires an absolute scratch app profile even in packaged builds. See the A2 procedure and pending decision in `docs/LIVE-PREVIEW.md`; this does not enable Phase 2 scripts in normal use.
The fixture pin uses native synchronous canonicalization, matching asynchronous grant reads on
Windows when its temporary directory contains an 8.3 short-name alias.

Video previews use the same grants and scripts-off policy, with MP4/M4V, WebM and MOV responses streamed from the checked file handle. Explicit and suffix byte ranges retain their requested extent; only open-ended ranges stop after at most 8 MiB. Each grant owns its active streams, which are destroyed on request abort or revocation. `subjects.ts` derives render subjects and tool-reported progress from running bash and eval calls. Growing media publishes on a 750 ms watcher deadline without requiring writes to stop. The lazy adapter seeks a hidden candidate to its newest decoded frame during rendering and promotes that same element, preserving the previous picture until it is ready. Saved playback retains the person's position and adds six display-only key frames. Frame sequences require a recognized command pattern; the watcher coalesces them to the newest stable image and current count. An explicit ffmpeg input sequence supplies a labeled image fallback until its movie decodes. Manim's logged completed animation clips use the render's identity and individual file grants; unrelated partial-movie cache files stay excluded.

Video requests reserve capacity before path checks or file opening: at most four per grant and sixteen across all grants, including pending opens. Excess requests return `429` without opening a file. Reservations release after refusal or descriptor cleanup, including abort and revocation. A file that grows never sends beyond the original response extent, and premature EOF errors the response body instead of completing a short response. FFmpeg totals use the recognized invocation's tokenized input and output option scopes; ambiguous limits leave the total unknown. A progress bar stays indeterminate whenever the total is unknown, including manim's animation-local percentage.

Office previews read owner-checked grant snapshots over `preview:readBinary`, with a 32 MiB cap and central/local ZIP validation in main. Revision-owned workers count actual inflated bytes, enforce the ZIP limits and verify CRCs before parsing. DOCX package rewriting uses namespace-aware XML parsing before `docx-preview` runs; a second detached-DOM sanitizer precedes attachment in an isolated shadow root. Non-abortable DOCX renders are serialized and stale results are discarded. XLSX keeps SheetJS's workbook in its worker and returns bounded text windows to a row-and-column virtualized read-only grid. Office adapters, parsers and workers are absent from the initial renderer graph.

DOCX retains `docx-preview` page dimensions and margins, with a host `ResizeObserver` scaling each complete page to the available width without reflow. The same adapter sizes pages in the stage and expanded layer. XLSX gives the grid the stage's remaining flex height; only the grid scrolls, so sheet selection and stage controls stay visible.

`preview-office.ts` owns one LibreOffice conversion and one replaceable queued request across the app. Its injected runtime detects the login-shell PATH and platform install locations. PPTX is rewritten by a bounded Node worker, then only that snapshot is written into a private token/revision directory. The converter uses an independent profile with macros and active content disabled, untrusted referer links blocked and HTTP/HTTPS proxies pointing at a closed loopback port. Input/output are capped at 32 MiB, conversion times out after 60 seconds and the runtime kills the process tree on cancellation. Grant revocation removes partial and completed output. The app does not install LibreOffice.
Cancellation confirms process-tree termination within a separate five-second deadline. If taskkill fails, the process group remains alive or teardown does not answer, the shared profile is quarantined: queued requests settle with an unavailable result and later conversions cannot spawn. The UI asks the person to stop the remaining preview process before restarting visual-omp.
Revocation waits for the active conversion and its file cleanup before removing the token directory.
Only the approved shutdown coordinator closes the service, so cancelling Quit leaves previews usable.
It awaits conversion teardown, pending removals and scratch-root deletion before the final `app.quit()`.
A six-second deadline permits exit while preserving scratch files when teardown remains unconfirmed.
Repeated quit requests cannot bypass the pending cleanup.


Stop and redirect uses the controller's existing `holdQueue` before `abort`. The renderer waits for `working` to clear, then uses the composer draft API to prepend the correction prefix and focus that tab. Composer send and Escape notifications release the hold; a ten-second stop deadline releases it without modifying the draft.
The main chat header's Continue action requires the running host's current-generation native version to be at least 18.18.2. `state/continue.ts` checks editor readiness and the current branch's interrupted tail. On omp 19.4.8 and later (hosts reporting `SessionState.continueShortcuts`), `SessionController.continueTurn` sends collab `{ t: "resume" }`, so Continue works when `input.continueShortcuts` omits the `.` shortcut. Older omp releases (18.18.2 through 19.4.7) keep `host:submit` with `.` and steer mode, bypassing collab prompts, app message history and ordinary submission tracking. Its room-scoped queue acknowledgement waits for a new turn or a newer assistant request timestamp, including when collab keeps `working` true across the interruption. Helper conversations have no Continue action.

The opt-in `visualProofs` preference is offered by the lazy `features/live-preview/ProofsSetting.tsx` in General. `main/features/skills.ts` registers `proofs:status` and `proofs:set` beside the existing skill handlers. `services/visual-proofs.ts` writes only its marked `SKILL.md` under `ompAgentDir()/skills/visual-proofs`, so omp's normal native discovery and the existing Settings > Skills & plugins listing handle it. Availability reuses `SkillService.nativeUserAvailability` and the existing filter attribution. Managed writes are serialized, personal files and linked paths are refused, startup repairs older managed versions when opted in, and file changes broadcast `skills:changed`. The skill requests the cheapest proof, prints its absolute path and calls `ask`, waiting for an explicit Yes before a full render. This is model-followed guidance, with token and possible provider-credit costs, rather than an app-enforced gate.

Host startup awaits `visualProofsReady()` through `gateHostStart`, after the skills feature starts its reconciliation. With proofs off, no reconciliation work runs. An unavailable skill remains a nonfatal diagnostic, so it does not prevent chats from starting. Every ownership-conflict path, including a status refresh after a personal replacement, persists the preference as off while preserving the personal file. Moving that file away and restarting therefore does not reinstall the managed skill without another opt-in.

Each SessionHost:

1. Allocates a loopback WebSocket relay on a free port (listening on `127.0.0.1` and `::1` only).
2. Writes a per-session config overlay (`collab.autoStart: control`,
   `collab.relayUrl: ws://localhost:<port>`, `collab.displayName`, plus a fixed status line style:
   `symbolPreset: unicode` and `statusLine` preset `full` for TSP or `default` for classic, separator
   `powerline`, thinking level as a word) into a private temporary directory and spawns
   `omp --config <overlay> --extension <private bridge> [--resume <file>]` in a node-pty with the project as cwd. Crash recovery uses `--restore <file>` instead.
   Main selects TSP at host launch on macOS, Linux and Windows unless the app preference
   `classicPresentation` is on through Settings > Advanced > Classic omp terminal.
   `VOMP_TSP=1` forces TSP and `VOMP_TSP=0` forces classic as developer overrides on every platform.
   A running host keeps its choice until omp restarts in it. Classic session tools read the model and thinking segment
   from the painted screen, so the overlay still pins the status line for both presentations.
   TSP uses omp's own full preset to request optional cache diagnostics without sending unsupported
   segment ids to older engines. omp 18.15 and 18.16 omit the cache fact. The preset's other facts
   do not become native status items or replace the app's collab and semantic composer readers.
   Classic hosts also pin `composer.shape: box`; TSP hosts keep the user's composer shape.
   The reader accepts both the boxed composer and omp's default band composer, including narrow bands
   that omit the model segment while leaving the editor usable. A theme's symbol overrides still apply
   after the preset. The user's own `config.yml` is never modified for this. Classic readiness reads a
   fresh non-hidden overlay count from the debug tree and refuses input when that state is unavailable.
   A missing status line without an open overlay reports a read failure. Main logs only a candidate
   status border with composer structure, once per host and at most 2,048 characters. It logs null
   when no composer-context candidate is available, without copying dialog titles or transcript boxes.
   Of the feature pins reviewed for 0.7, table charting and startup worktree creation remain overridden for hosted chats. `tui.autoGraph: "always"` charts tables with
   omp's local rules, which the app draws natively, and avoids the model judge calls of `auto` and
   `smart`, whose chart plans collab does not carry. `worktree.onStart: "off"` stays until omp exposes
   outer input readiness, because a startup worktree question could otherwise meet an early keystroke.
   Interim `out://` replies, SVG, next-message predictions, idle recaps and worktree exit choices follow the user's omp settings and appear natively. Suggestions follow omp's default: off through omp 18 and on from omp 19.0.0, which sends one extra request after each finished turn. The composer's Suggestions switch writes `composer.predictions` in omp's global config through the same service as Advanced; the app does not inject a prediction overlay or keep a separate preference. omp's own config watcher applies saved changes live in either presentation.
   The overlay also carries a chat's own compaction point. Main stores these points by omp session id in
   `chat-compaction.json` in the app's profile (`services/chat-compaction.ts`). A host that resumes a session
   reads the session id from the file before launch and starts omp with that session's
   `compaction.thresholdTokens` in the overlay. When omp reports another session (resume, `/new`, branch),
   `ChatCompactionOverlay` rewrites the overlay with that session's point, or without one, in order with any
   Save. `host:setCompactAt` names the generation and session id the point was chosen for and is refused once
   either changes. omp's config watcher polls a changed `--config` file every 500 ms before its 200 ms quiet
   period in omp 19.2+ (after only the 200 ms quiet period in omp 18.15 to 19.1). The app cannot observe that
   reload, so a prompt waits until every queued overlay write has finished and 800 ms have passed since the last
   one. A failed overlay write holds prompts until a rewrite of
   the current session's point succeeds, and a prompt whose chat changes generation, session or semantic screen
   while it waits is refused. The store keeps a change only once it is on disk; an unreadable file is reported,
   left untouched, and chats run on omp's own settings. The overlay outranks the global and project
   config; a model's own `compaction.modelThresholds` entry still replaces the chat's point, as it replaces
   omp's global point, so the per-model extended-window opt-in is untouched. Settings › General writes the
   global point to `compaction.thresholdTokens` through the config service. An omp the app does not host,
   such as one followed from a terminal, does not use a chat's point.
   The host overlay sets `update.auto: false`, so app-hosted chats never let omp update itself in
   the background while leaving the user's global `~/.omp/agent/config.yml` untouched for terminal use.
   In-app omp update checks and runs are capped at `MAX_SUPPORTED_OMP_VERSION` (`src/shared/ompUpdates.ts`,
   re-exported from `src/main/omp/locate.ts`): upstream releases above that ceiling keep
   `updateAvailable` false (`requiresAppUpdate: true`) and direct the user to update visual-omp first,
   while startup detection (`ompStatus`) continues to require only `>= MIN_OMP_VERSION` so users who
   update omp from the terminal can still run it. Once per main-process launch inside `consumeOutcome`,
   forward visual-omp upgrades trigger a background `omp update` when `omp update --check` reports
   an eligible supported update. That check covers both in-app updates recorded in `update-pending.json`
   and external forward jumps above stored `lastAppVersion` (or fallback `update-check.json`
   `currentVersion`), emitting `updates:omp:started` and reusing the shared `ompRun` state. Rollbacks,
   reinstalls, failed updates, install-method switches, externally managed installs and unpackaged
   builds without a `VOMP_UPDATE_FEED` `ompUpdateCommand` are skipped, and both the 10-second and
   30-minute scheduled `checkOmp` polls skip network checks while an `omp update` run is active.
   Because `omp update` provides no version-pinning flag, `MAX_SUPPORTED_OMP_VERSION` is a
   preflight gate before spawning `omp update` rather than pinning the downloaded version if upstream
   publishes a newer release between check and installation. `TERM_PROGRAM=tern` selects TSP,
   not a managed installation; omp only skips its background installer for an actual managed
   binary, Nix or a source checkout. Update checks and a network-independent minute refresh
   read installed omp via `ompStatus(true)`. The native extension reports its public `VERSION`;
   the renderer compares current-generation snapshots with the installed version to track stale
   chats, including updates outside the app. A once-per-version notice opens installed omp's
   `/changelog last 1` through its RPC builtin dispatcher, keeping notes reachable despite quiet startup.
   App preferences retain observed, pending and acknowledged engine versions independently of omp's
   hidden startup marker. About keeps a permanent notes action, and notes acknowledgment never
   clears stale-chat identity. Bulk restart reserves its operation before preparation, checks
   `workInFlight` again at command submission or host shutdown, and confirms the replacement host's
   current-generation `ompVersion`, not just a changed room generation.
   Changes to the installed version or resolved executable path invalidate main's project model
   catalogs before notifying the renderer. Mounted model pickers and settings reload their metadata,
   including capabilities, thinking choices, context windows and prices. Changing the omp path
   preference runs a status check immediately. In-app updates refresh at installer completion;
   external updates refresh through the existing network-independent minute check or another
   explicit status read. Running hosts retain the context and usage facts their own omp reports,
   and recorded costs are never recalculated from a newer catalog.
   Model availability warnings require a successfully loaded current catalog. While the catalog
   loads or after a read failure, Settings preserves saved selectors without marking them
   unavailable. A successfully loaded empty catalog still identifies missing assignments.
3. When the omp host connects to the relay (`/r/<roomId>?role=host`), SessionHost resolves the
   room key with `omp collab list --json` + `omp collab link <instanceId> --json`, matching the
   link's room id, and hands the control link to the renderer. The registry pid is not always the
   spawned pid: on Windows, a `bun install -g` omp is Bun's `omp.exe` launcher, and its `bun.exe`
   child hosts the room. So `main/omp/room-host.ts` asks hosts with the spawned pid first, then
   hosts that connected after the spawn, and skips hosts whose link names another relay.
   One malformed registry entry does not hide the others. After 40 fast attempts the host shows
   "Could not connect to omp's live session." and keeps retrying from 2 s, doubling to 30 s, while
   the room stays open and current. A room omp opens while the current one is still open waits:
   the current room's close attaches it, after the same link check. Room closes, attachments,
   slow retries and ignored early opens write `collab-room` diagnostics.
4. The renderer's guest client joins the room and exposes a live snapshot (header, entries,
   streaming message, active tools, subagent progress, model/thinking/context state, pending
   `select`/`editor` UI requests) through `useSyncExternalStore`.
   **Publishing is paced by what supersedes itself.** Helper progress, `agents`, `state`,
   `message_update`, `tool_execution_update` and non-final snapshot chunks only bring newer visual
   state, so the client applies them at once but publishes them together: on the next display
   frame (or within 250 ms) for a chat on screen, and within one second otherwise. Progress keeps
   only the newest report per helper between publishes. Any frame that changes the connection
   phase, a turn's working, continuing or async-wait state, completion evidence, the idle
   candidate, the active or background tool set, the helper roster (`id:status`), a helper's
   progress status (including its first report, which close and quit guards count) or the
   thinking event publishes immediately, as do all other frame kinds (entries, questions,
   lifecycle, notices, errors). Immediate publishes are not paced, and each carries every pending
   change, so consumers never see state out of order. `state/app.ts` marks a chat on screen when
   the window is visible, the view is the chat area and the chat is the active or split chat.
   **The relay bounds what it holds for a local guest.** Before each send, `GuestBacklog` checks
   the guest's `bufferedAmount`. Above 128 MiB it drops the guest. Above 4 MiB it measures 5-second
   windows and drops a guest whose buffer did not shrink across one, or that has stayed above
   4 MiB for 60 s. A guest still downloading a large welcome snapshot is kept while its buffer
   shrinks, within those 128 MiB and 60 s limits; a guest that cannot download within them keeps
   reconnecting. A dropped guest is terminated rather than closed, since a close frame would queue
   behind the backlog; it reconnects as an ordinary connection loss, omp sends it current state and
   re-sends open questions, and main writes a `collab-resync` diagnostic. The sharing bridge's
   upstream sends are not covered. Before this, an unread backlog grew to about 800 MB in main, the
   chat showed state 45 minutes old, and main stalled long enough for omp to drop its relay
   connection.
   **Slow-window warning.** `main/features/window-health.ts` watches the main window with
   `WindowHealth` (`main/services/window-health.ts`): a `window:ping` heartbeat every 2 s, at most
   one unanswered, answered by the renderer through `window:heartbeat`. Heartbeats start only after
   the page reports `window:ready` (its listener is installed) and stop while a new page loads, so a
   slow load is never judged. It also samples every chat's largest guest
   `bufferedAmount` (`hostBacklogs`, sampled with each heartbeat since `GuestBacklog` only checks
   before a send); and `collab-resync` drops (`onCollabResync`). A slowdown starts when a heartbeat
   is unanswered for 10 s or three answers in a row take over 2 s, when one chat keeps more than
   4 MiB waiting for 15 s (a snapshot that drains sooner does not count), or when one chat resyncs
   twice within 60 s. It ends after 10 s of answers under 500 ms, every backlog under 1 MiB and no
   new resync. Main sends `window:health` (the slowdown or null); a heartbeat unanswered for 30 s
   also gets one native dialog per slowdown (Keep waiting, Reload window). Memory and CPU are not
   judged: the past slowdowns were updates the window could not keep up with, and the RAM figure
   (working sets) missed the 2.4 GB footprint of the 0.7.8 incident. A hidden or minimized window
   is not judged, and showing it, sleep or a new page start over with 10 s of grace. Reloading
   (`window:reload`, asked natively first since omp form text is not kept) and Close idle chats
   (`window:healthActed`) hold off a new warning for 60 s, across the reload.
   **Host-directed resync from omp 18.18.7** uses the existing protocol 3 error frame with
   `resync: true`; relay close codes and snapshot chunk grammar are unchanged. The guest sends
   `hello` on that same socket, clears question authority and in-flight transcript reads, and
   retains published transcript entries until the complete snapshot replaces them. Refused
   welcomes and stalled post-join snapshots retry within omp's three-rejoins-per-five-minutes
   policy; exhaustion ends the connection with the host error or local timeout reason.
   Ordinary errors from older hosts keep their existing behavior. Questions that become unavailable use the existing
   `ui-request-end` frame, which retires the card and prevents late responses.
5. **Ordinary TSP input uses semantic editor state and actions.** The host sends `send` events
   where supported and uses guarded paste and key paths for attachments and other editor input.
   Shell/Python prefixes, follow-up queueing and pass-through slash commands remain omp-owned.
   Classic input uses bracketed paste and Enter. Both presentations serialize application input
   and reject stale host, generation or surface scope. While an `ask` question waits, user messages
   use the collab prompt path described below.
   Classic image pastes hold the serialized host input boundary until omp's public editor text
   reports a new image token for each escaped path. The trusted extension counts tokens using
   omp's current image symbol; the wrapper does not decode the image. A recognized read failure
   keeps omp's diagnostic and compares the exact editor text before restoring a text-only draft.
   The original message and attachments remain queued for an explicit retry. If an earlier image
   attached, the editor changed unexpectedly or acknowledgement is unavailable, the existing
   stranded-image hold requires recovery because public editor text replacement cannot remove
   pending image payloads. The public editor API does not expose a cursor position to restore.
   Each image adds native-extension editor jobs and classic-debug reads. Editor jobs wait for the
   extension's 250 ms poll after its preceding tick, while pending attachment acknowledgement is
   sampled again after 40 ms with an eight-second deadline per image. Unavailable extension state
   or unsupported token formatting blocks submission, preventing a rejected path from being sent
   as prompt text.
   The standalone classic success captures in `src/main/omp/fixtures/{18.15.0,18.16.0}/` run
   the production helper, private native bridge and debug client with the actual titanium theme.
   Its public image symbol is `📷`; the captured editor tokens are `📷 #1 ` and `📷 #1 📷 #2 `.
   The loopback provider receives one image in the first user message and two distinct images
   in the next user message, alongside the earlier image retained in conversation history.
   The guest channel also carries UI-request answers, abort and subagent commands. Slash lines first go
   through `routeSlash` (`session-tools/slash.ts`), which opens the app's own screen for commands
   it covers and refuses the few that would break the hosted session (`/collab` and `/join`).
   The rest go through `sendSlashCommand` (`session-tools/typed.ts`). TSP hosts submit through
   the semantic editor, collect known command outcomes and new public main-region text into
   command Result rows, and retain other output as notices. Main-output capture continues after
   editor readiness, stops at the next input or identity change, and compares visible semantic
   versions so an unchanged replay creates no new row. Exact Result-owned versions are omitted
   from the omp screen; an added control or unsupported action returns that content to fallback.
   Classic hosts type the line and read results above the painted editor.
   The composer's slash menu lists omp's `get_available_commands` (a short-lived `omp --mode rpc`
   in the project folder, cached per folder) merged with the builtin catalog in
   `src/main/services/omp-builtin-commands.ts`.
   Model-tag completion captures omp's own provider through the SDK `addAutocompleteProvider` hook
   without changing it. The private bridge asks only for a whitespace-delimited `^` token, preserving
   omp's model scope, ordering, literal colon ids and supported effort suffixes. Keyword decorations
   use omp's optional registry, prose ranges and effective `magicKeywords.*` setting handles.
   Decorations are keyed by draft text, host, generation and settings revision; caret movement requests
   only completion and preserves valid decorations. Cleanup cancels queued bridge reads. Keyword and
   completion failures are isolated, and input text is unchanged.
   TSP hook dialogs and Plan Review use semantic documents and declared actions; collab-matched
   questions keep their existing chat cards. Unclaimed content opens in the semantic omp screen.
   Classic `OmpDialogCard` reads painted dialogs and answers with keys, keeping the terminal sheet
   closed while a native card handles them. `docs/COMMANDS.md` lists every command's handling.
6. `/restart`, `/new`, `/resume`, branching and forking start a new collab room (new generation);
   SessionHost re-resolves the link and the renderer reconnects.
   omp 18.14 also rotates the room when a conversation continues in a sibling file, so reconnect
   updates the tab's saved file. Same-id folder and worktree moves do not rotate that room: the
   owning extension reports its current cwd, session id and allocated file to the private bridge.
   SessionHost follows that location and exposes a file only after it exists. The controller and
   persisted tab update their folder and file together. Other processes' continuation headers
   never establish this live host's destination.
   A nonzero startup exit can retain recognized diagnostic lines above the editor, bounded to
   eight lines and 1,200 characters. Capture stops when the host connects, input is sent or the
   debug channel reports interactive focus. Live terminal output, composer drafts and status
   chrome are excluded. A startup diagnostic naming the requested missing resume file offers a
   fresh chat in the same folder.
   A nonzero exit without a `session_exit` recorded since the latest room opened offers
   **Continue where omp stopped**. The explicit action starts `omp --restore <file>`; an ordinary
   restart keeps `--resume`. The collab client seeds `agent_start.resumedToolCallIds` from saved
   assistant calls, including events received before the snapshot finishes.

The session menu, palette and bare typed `/export` share `session-tools/export.ts`; typed
`/export --themes` calls the same action with the theme flag. After editor readiness, the action reads
the controller's current session file and working folder. Main's `share:defaultExport` builds
omp's default filename through `services/share.ts` using an absolute native path. Without whitespace,
it returns `/export [--themes] <absolute path>` for the live host, preserving its full export state.
When that path contains whitespace, main tries the same filename in `app.getPath("downloads")`.
If the Downloads destination is whitespace-free, it returns a live slash command with the theme
flag intact; the success toast explains the folder choice. If both destinations contain whitespace,
main runs `omp --export <exact session file> <absolute chat-folder output>` through `runOmp`,
which uses the existing binary locator, user environment and shell-free `execFile` with a three-minute
timeout. CLI writes are serialized by resolved destination, with the in-flight entry removed in
`finally` so failed writes permit retry. This fallback requires `Exported to: ` completion output.
Its success toast discloses that it uses default themes and excludes the live system prompt and
tool list. Both paths retain Show file, and slash-result parsing preserves Windows drive-letter colons.
Explicit typed output paths remain omp-owned. The Share dialog retains its separate Save export.

Persistence evidence from the installed omp 18.16.0 bundle
(`~/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js`): in
`packages/coding-agent/src/session/session-manager.ts`, `SessionManager.appendMessage` inserts an
entry and invokes its persistence path before `onEntryAppended` notifies collab. The default
disk storage in `session/session-storage.ts` supplies `appendSync`, which loops over
`fs.writeSync` until the complete serialized entry has been written. Initial publication and
rewrites use `writeLinesSync` and synchronous temporary-file rename. Its writer's `flush` checks
stored errors; it does not add an `fsync` or a pending append buffer. Thus successful completed
entries are already visible to a separate CLI reader before their collab notification. This
establishes read visibility for the default local disk store, without a crash-durability guarantee.
`readyEditor` only establishes input readiness; the fallback relies on omp's synchronous local
persistence ordering, without adding a delay or copying the transcript itself.

Large saved chats: before `SessionController.#start()` launches omp on a saved file, it asks main for the
file's size (`sessions:size`, a `stat` that returns null when the file can't be read). At
`LARGE_RESUME_BYTES` (32 MiB, `registry/guards.ts`) or more, it waits on the resume guard that
`features/session-tools/index.ts` installs. `largeResume.tsx` queues one question at a time;
the dialog and replacement-chat handoff controller load from separate chunks. The threshold is a
precautionary heuristic, not an omp limit. Start new chat offers a checked handoff option. With it,
the replacement chat opens in the same folder and takes the submitted message and attachments exactly
once. The controller passes the exact submitted message through the resume request, and a declined
start consumes only that transferred send. A concurrent send sharing the start still returns unsent.
Without a transfer, `ResumeDeclinedError` keeps the controller in its saved view; `reportFailure`,
the command runner and the composer drop it without an error, the omp screen closes, and a window
`unhandledrejection` listener drops it for fire-and-forget callers.
`routeSlash` starts omp before the app commands that need it (`/restart`, `/plan`, `/vibe`, `/export` and the
`/goal` actions) in a chat without a running omp, so a decline rejects to the composer and the typed line
comes back. A controller that saw its omp live or adopted a running host, and a file approved earlier in
this renderer, skip the question. The ownership check and the question are repeated until both hold for the
same file, so an approval never covers a linked copy it did not name, and closing the chat aborts a pending
question before `dispose` waits for the start. In-process restarts, `/resume` typed to omp, the fork and
rename RPC processes and `sessions:read` are outside the check.

`largeHandoff.tsx` holds the replacement chat's pending send, blocks composer submission and shows a
timed status row with Cancel. `sessions:handoff` runs omp's own RPC handoff on the source saved file,
with ambient tools, LSP, extensions, skills, rules, context files and title generation disabled.
Main checks the source identity and lease, waits for RPC exit, then writes the newly committed handoff
compaction summary into the source chat's artifact folder as `handoff-<timestamp>.md`, replacing the
ISO timestamp's colons and periods with hyphens. The renderer submits one quoted file mention followed
by the pending text and its images. Changed drafts prevent automatic submission. Failure, timeout and
cancellation retain the draft and require Send without handoff or Try again. Closing the source after
transfer leaves the replacement operation running; closing the replacement cancels its RPC and ignores
late results. Approved app shutdown stops active handoff processes.
Submission uses `SessionController.sendWithOwnership`, which distinguishes host submission from the
controller queue taking the exact text and images. Only that ownership receipt removes the duplicate
handoff draft. Queue-owned delivery failures remain visible with the existing retry, edit, remove and
image-recovery controls. Transferred queue entries require another explicit send after every failure,
including a failed explicit retry; readiness, later messages and restart never resend them automatically.
Try again confirms teardown of the previous operation id before allocating another one. Unconfirmed
termination keeps its source reservation and process handle available for another Cancel or Quit.
The replacement row shows "Stopping the previous handoff…" during that cleanup. Failed approved
shutdown reports the cleanup error and permits a later Quit attempt without abandoning the child.


Ask interruption: `pendingAsk` in `state/session.ts` requires a live writable mirror and a request matching
a running ask's question, options and sentinels, or its custom-answer editor. Enter, Send now and queued-row
Send now send those messages through `GuestClient.sendPrompt`, in both classic and TSP chats. omp 18.15
attributes guest prompts to the user and aborts only the ask dialog with steering reason `user`; IRC and
background completions leave the dialog open. The app waits for `ui-request-end` and the tool result instead
of answering or cancelling the request locally. Prompts retain their original ask routing intent and connection
identity across asynchronous writes. The socket validates that identity again after encryption, immediately
before sending; a prompt is never buffered or replayed across reconnect. A refused send restores its draft
and images together, or preserves the failed message in the app queue when a newer draft occupies the composer.
Classic image attachments reuse `panes:readFile`, whose image reader opens one handle, checks its size and
reads at most that size plus one byte. Growth is refused and pathname replacement cannot switch the content.
The original raster blocks travel with the prompt, so no paste enters the selector's search field. Only the
app guest's matching `collab-prompt` text acknowledges that send. Other extension dialogs retain guarded
answers; classic approvals keep their existing sending-denies path and TSP approvals remain guarded.
The exact ask result `Ask interrupted by message` has a neutral Closed mark.

Ordinary host submissions carry a per-message id until their outcome is known. The controller
keeps the original text, images and acknowledgement scope until collab supplies positive delivery
evidence or main reports an explicit rejection. Main arms the trusted extension's public `input`
observer before writing, so a repainted old error cannot establish ownership by itself.
Missing-model and missing-credential errors require the exact restored draft before it is cleared.
Expanded image markers are matched only with the observed submission's exact attachment count,
numbered leading markers and unchanged authored text. Classic diagnostics may pass through only
those owned, numbered preview cards immediately above the editor.
Classic recovery uses the public editor API's synchronous compare, clear and verification; TSP
recovery uses a scoped, observed-length edit and waits for its semantic echo. An empty ordinary
editor, elapsed time or an unrelated error never establishes rejection. The `.` and `c` shortcuts
can report `Nothing to resume` with an empty editor only after a fresh public SDK observation
established an idle, empty branch with no pending messages.

The controller keeps an explicitly rejected message as one queue row with its original images and
omp's diagnostic. Only that submission's acknowledgement hold is released; other sends and newer
composer drafts remain unchanged. The row waits for an explicit retry or removal. Main retains
failure receipts until the controller acknowledges retaining them, including replayed host state.
A changed or unreadable editor stays untouched. Until an exact restored draft establishes ownership,
main retains the submission's acknowledgement hold and publishes no rejection receipt. A failed
compare/clear after that exact match retains the relaunch-required input hold. Native input-watch
expiry only removes observation state; it does not reject input.
The 18.15 path, which leaves no restored ordinary draft, does not gain a fabricated rejection.
A rejected classic prompt with already attached image payloads also requires relaunch: the public
text API cannot discard those payloads. The message and original app attachments remain queued;
clearing their display tokens alone would risk sending the old images with a later message.

Every classic submission checks the exact hidden draft. It permits only an empty editor or the exact
image tokens staged by that host's application paste in the current generation. For tracked sends,
one native-extension job reads the editor, arms its scoped input observer and reads the editor again,
without yielding inside omp. This replaces three sequential bridge jobs with one bridge cycle.
The extension polls 250 ms after its preceding tick finishes, so a send can wait up to that interval
plus any in-flight tick and loopback HTTP work. Main has no existing push channel to wake that timer.
The standalone gate's five fresh-host classic samples on 2026-11-03 measured median submission-to-input
receipt time decreasing from 762.42 to 260.64 ms on omp 18.16.0 and from 773.43 to 255.44 ms on
18.15.0. That interval includes controller/main work, polling, PTY input handling and the matching
public input notification's HTTP return to main; it excludes startup and provider request latency.
These observations measure the complete guarded send path rather than isolating CPU cost.
Arming has a five-second deadline; exact recovery editor requests have a ten-second deadline, and
TSP clear confirmation has an eight-second deadline. These deadlines never establish a rejection.
Unavailable observation blocks the write and returns the original ordinary message to its app draft
for a later attempt. If images were already staged when arming fails, relaunch is required because
the public text API cannot discard their pending payloads. No fallback sends unobserved text.
The safeguard itself makes zero provider requests; rejection phases in the opt-in standalone gate
also make zero provider requests. Successful retries use the gate's scripted loopback provider.
Classic Close and Quit check the hidden editor too: nonempty or unreadable editor state selects
SDK shutdown rather than appending `/exit`.

Composer compaction: the context popover calls `SessionController.send("/compact")`. While omp works,
the line joins the visible app queue and follows the same slash delivery as a typed queued command.
The app does not send Ctrl+Q or depend on omp's separate queued-compaction state.

Host side-channel notices: `main/omp/host-observations.ts` decodes omp's OSC 7501 root status and reads the session's `session_recaps` journal in read-only mode, keeping only the newest non-blank recap. The owning extension publishes `historyDbPath`; it uses omp's injected `getAgentDir()` and the matching 18.14 profile, `PI_CONFIG_DIR` and existing-XDG-data-root rules from the tested `history-path.ts` resolver. Standalone omp does not resolve the public pi-utils package from an extension, so that resolver is embedded rather than imported there. A locked or temporarily unreadable journal retains the last successful notices. Blocked and error records drive chat marks, and their message text is used for the existing question and completion notifications. Startup model-substitution warnings are captured from recognized warning rows above the editor, with painted word wrapping joined and partial paints deduplicated. Input ends that startup capture. `features/host-notices` presents warnings in every transcript view without adding model messages, and the recap only while it is newer than the newest user or assistant message on any branch, including a reply still streaming (`latestMessageAt` in `chat/transcript/notices.ts`).

Worktree shutdown: the host lets omp apply its own keep, remove and ask policy. Only omp's exact startup and exit worktree confirmation shapes open native dialogs, with Keep as the default and omp's risk description retained. Application text, image pastes, image-only Enter, native text-dialog answers and application keys are serialized; closing rejects queued application input before any further write. Native text-dialog answers use `host:paste`; raw `host:write` is reserved for TerminalMirror's intentional terminal-sheet bytes. `withEditorInput` holds the same lock across an exact editor transfer, provides non-reentrant guarded keys and rejects expired transaction access. A failed editor transfer can gate composed text and pastes while leaving recovery and Stop available. An outstanding startup Create decision becomes No when closing supersedes it. Closing tracks an exit request, its painted acknowledgement, the owning extension's teardown event and terminal-status clear. Room presence or closure establishes none of those boundaries. Unacknowledged requests and stalled editor-input drains offer a native Keep waiting or Stop omp now choice after four seconds; later observed phases offer it after fifteen seconds without a phase change. Active worktree confirmations pause that deadline. There is no automatic force-kill: teardown and subsequent worktree removal cannot be safely separated by room closure, so only an explicit Stop omp now can interrupt them. That explicit termination is itself bounded, and an unconfirmed stop keeps the host tracked. A parented native dialog can be dismissed when omp exits concurrently.

Startup readiness remains an omp API gap. A live collab snapshot can precede the editor's submit gate and the outer startup worktree choice. Classic debug values and screen text do not expose that outer readiness flag. Preflight protects a worktree question already painted or being answered; it cannot establish that a later startup question will not appear. The app does not automatically resend an unacknowledged submission. See the parity findings for the source trace.

TSP is the default presentation for app-hosted chats on macOS, Linux and Windows. Main reads
the app preference `classicPresentation` at host launch; it defaults to `false`. Settings > Advanced >
Classic omp terminal turns it on for chats started or restarted afterwards. Developer overrides
`VOMP_TSP=1` and `VOMP_TSP=0` force TSP and classic respectively on every platform, taking
precedence over the preference. Running hosts keep their presentation.
Windows TSP hosts alone set node-pty's `useConptyDll: true`, using the app's bundled
`OpenConsole.exe` and `conpty.dll`; classic hosts use the system ConPTY. Phase 6 manual criteria
5 and 6 passed on the owner's Windows ARM VM with x64 emulation on 2026-11-04, with the
cross-build, synthetic input and unexercised SmartScreen differences recorded and accepted in
[TSP-MIGRATION.md](TSP-MIGRATION.md). Classic hosts and painted-screen adapters remain while
the setting exists. File-based terminal-follow is unchanged; any later classic removal is the owner's decision.

Both presentations run the same omp session, private extension and collab relay in a hidden PTY.
A TSP launch sets `TERM_PROGRAM=tern`, removes `PI_TUI_NATIVE`, and reads raw PTY bytes. Its
incremental splitter removes only TSP APC messages before the existing non-TSP byte paths.
Chunk bodies are joined as bytes before UTF-8 decoding. If a chat does not work with the omp
screen, turn on Classic omp terminal in Settings > Advanced, then start a chat or restart omp in it.

Before its first surface opens, a TSP host captures recognized startup failures directly from the
non-TSP byte path. Incremental UTF-8 decoding preserves split characters; escape parsing discards
CSI controls and OSC, DCS and APC payloads without retaining them. Failure text is bounded to
eight lines and 1,200 characters. The first surface, collab connection or application input ends
capture. TSP startup diagnostics and warnings never inspect painted rows: post-surface warnings
use the notice projection below. Classic screen diagnostics and raw TSP failures share the same
recognition and exact requested-resume-file comparison, including omp 18.15.0's quoted missing
session message. That classification preserves Start a fresh chat in the same folder; other
startup failures retain Start omp again. The credential-free `startup-missing-resume` recording
contains only pre-TUI error bytes, with an empty TSP journal and no emitted input.

`src/main/omp/tsp/` applies frames with omp 18.15.0's MIT-licensed reference document applier,
unchanged upstream since 18.14.0. Hello advertises `TSP_ADVERTISED_KINDS` (the `TSP_KINDS`
vocabulary minus `web`, `buttons`, `doc` and `el`) so omp uses fallback presentations such as
semantic pickers where interactive document editors, web frames or CSS-styled `el` graphs are
unsupported; the wire parser still accepts all `TSP_KINDS` so unconditional emitters do not
break the stream, and the semantic renderer covers each kind or its documented fallback.
The terminal feature list remains empty, so blob caching, scoped stylesheets, aside layout and
semantic scrolling are not advertised, and `TspSession.receive` ignores unadvertised verbs (`b`, `s`). The reply grants two credits per surface and an APC body limit of 65,536
bytes. Applied frames receive cumulative acknowledgments, which may coalesce to the newest
applied sequence while the writer is occupied. Ordinary terminal replies, including DA1, follow
the hello reply through the ordered protocol queue. Width, theme and motion are carried in hello
before negotiation and sent as events afterward. All PTY writes use the host's atomic writer.
Protocol housekeeping bypasses the application transaction and closing gates so an editor
transfer or graceful shutdown cannot block credits.

Native buttons reuse the app's Button and IconButton, including keycaps, pressed state,
disabled reasons and busy indicators. Only registered click actions are sent; disabled and busy
buttons remain inert. Segmented tabs reuse the app's segmented control. Code `nums` preserves
non-contiguous source numbering with gap rows and falls back to `start` when invalid.
The recording baseline is `src/main/omp/tsp/fixtures/18.15.0/`, recorded with the standalone release
in scratch profiles and protected by byte/CR/SHA-256 integrity manifests. Model-dependent input
recordings opt into the recorder's per-scenario loopback OpenAI script. The image scenario also
records an attached collab replica's user message; no owner profile or provider credentials are read.
Deferred shell and eval runs arrive in `main` through omp's `nativeTail`; their unclaimed
`omp.bash` and `omp.eval` blocks appear under Other omp output rather than in the dock.

Every newly negotiated hello starts a protocol epoch, clears the live documents and rejects
input addressed to an earlier epoch, including when omp replaces itself inside the existing PTY.
Collab room generations are separate: a room transition retains protocol documents but invalidates
their input authority. Initial collab attachment may adopt the startup document. Later generations
require a fresh frame for each surface after the new room becomes live; a frame for one surface
cannot promote another retained tree. When a lost room is replaced by the same registry instance,
process id and session id within the same TSP epoch, main evicts the inline surface and sends
TSP `gone`. omp recreates it from its current UI, so an idle editor need not wait for an unrelated
paint. Recovery waits at most five seconds for an authoritative frame, including while a fullscreen
surface remains open; an `open` without a frame does not settle it. Failure exposes Restart omp.
Queued refreshes recheck room, epoch and session scope; even an A to B to A session change
invalidates the original recovery. Session switches, process replacements and new epochs never
reuse that recovery scope. A protocol close with `keep: true` retains read-only
main content. Snapshots distinguish live, transitioning, failed and exited state. Process exit
invalidates presentation authority even when no protocol close arrived.

Startup import menus can open before omp creates its first collab room. Main assigns framed
documents in that state to generation zero and permits their ordinary semantic controls.
The semantic sheet uses that snapshot authority while the collab-backed session mode is still
`starting`; its separate followed/read-only flag continues to disable input. The classic terminal
mirror retains its existing live-session mode gate.
The first relay `onHostOpen` callback permanently ends that startup allowance for the host,
before link resolution completes. A protocol restart before that callback retains the allowance;
a later restart or room reconnect does not restore it. The input lock checks the same lifetime
condition immediately before writing. Hook dialogs remain display-only until a connected mirror
can arbitrate them. omp installs its collab host before the relay connects, retains collab-aware
pending requests and replays them to a writable guest on join. Input and confirm hooks without a
replicated request become locally answerable once a connected empty mirror can arbitrate
([controller](https://github.com/can1357/oh-my-pi/blob/v18.14.0/packages/coding-agent/src/collab/controller.ts#L88-L107),
[retention](https://github.com/can1357/oh-my-pi/blob/v18.14.0/packages/coding-agent/src/collab/host.ts#L344-L391),
[join replay](https://github.com/can1357/oh-my-pi/blob/v18.14.0/packages/coding-agent/src/collab/host.ts#L842-L852)).

Renderer-originated semantic events and raw keys enter the existing application transaction lock.
Main rechecks the host's collab generation and protocol epoch at the writer. Semantic events also
validate their addressed live surface and node. `host:tsp-event` parses a strict typed subset of events.
Unknown action names are refused again at the serialized TSP writer before any action bytes are sent.
The writer also rechecks that model and thinking targets still declare their requested click
action, and that an activated picker item still exists and is enabled.
Acknowledgments, resize, theme and motion remain main-owned. Raw fallback keys and Escape use
the guarded `host:keys` route with generation and epoch. Malformed operation tuples and nested
node shapes are rejected before the reference applier. Protocol failures are shown by the omp
screen without replacing collab or OSC as the authority for chat status.

TSP submission uses semantic `send` only when omp advertised it and the main editor under `dock`
explicitly has `sendable: true`. `src/main/omp/tsp/composer.ts` projects exact text, UTF-16 cursor,
ghost text, editor/surface ids, omp queue pills and ask/approval/panel ownership. `SessionHost`
publishes these facts on the existing snapshot channel and host state. Shell and Python prefixes
travel unchanged through `send`, including `!!`; large messages use the protocol's chunk encoder.
Non-sendable editors, open menus, screen-mode surfaces and stale targets have distinct refusal reasons.

A rich ask replaces the editor with `omp.editor.ask` or `omp.editor.ask.hidden`. The existing
`ask-editor` availability and matched-hook `questionReqId` permit only that current collab ask's
prompt path. Lifecycle, closing and transfer guards still apply before those exceptions.
An approval is identified by `omp.approval.choices`; ordinary messages submit through omp's
composer so it denies the request and steers. Slash commands and model/thinking actions refuse
while approval waits. Other hook dialogs retain the guarded answer path and D10 policy.

Follow-up submission writes one len-checked `edit` and Ctrl+Q through the same atomic writer.
Images clear the editor and paste bracketed image paths one at a time, waiting for each new image
node under `omp.composer.chips`, then append the prompt text and submit in one atomic write.
This keeps omp's image markers before the text, with its own separating space. `send` is excluded
because omp omits staged images. Protocol credits continue during each attachment wait.
When omp reports a rejected image paste, a public len-checked `edit` restores the pre-send text
and UTF-16 cursor, removes pasted path text and its autocomplete, and confirms the original image
count. `TspImageSubmissionError` distinguishes confirmed restoration from recovery still required;
its message retains that classification across IPC and quotes omp's failure text. Confirmed failures
remain in the app queue with text and images for an explicit action, without automatic retry or a
stranded-image notice. An uncertain paste, changed editor or unconfirmed restoration retains the
stranded-image gate.
Application pastes retain the bracketed-paste path. `EditorInputTransaction.edit` provides exact
semantic edits under the same host lock; all transaction access expires when the callback returns.

The app queue also waits for omp's `omp.queue.item` nodes and editor ownership. Escape pins the
original editor and waits for omp to append queued text. Main retains an identified restoration record
before the len-checked clear and publishes it through the semantic snapshot and host state. The
renderer inserts it with a persisted per-draft receipt and acknowledges once clear confirmation arrives.
Failures retain the exact text with a retry action, and replacements are left unchanged. Application
pastes hold the host input lock until reflected; follow-up preserves attached image markers. Undo sends
the advertised `undo` event. Classic input retains its original paste, key and exact-transfer paths.
Hosted controls use their specific semantic consumers and the generic omp screen for unclaimed
documents. Expected refusals do not become persistent chat errors.
TSP queue busy/drain decisions ignore cached classic overlay counts and use semantic queue,
editor ownership and availability facts exclusively. A classic overlay hold also releases when
a ready TSP host replaces it, preventing stale debug state from stopping queued delivery.

TSP Go here opens omp's session tree and activates the current selector with the exact session
entry id. When omp's picker omits the target entry from `items` or hides it in `order` (such as
under omp 19.4.5's default Branches tab), `navigateSemantic` switches to the declared `all` tab
and waits for the entry to appear before activating it. The main writer rechecks selector
identity, item presence, disabled state, current filter, room generation and protocol epoch
immediately before the event. A mounted, busy TreeSheet claims
only that selector while its pinned scope remains current. Other callers retain the generic omp
screen. The optional branch-summary hook chooses No summary through guarded local answering,
or through collab when the question is replicated. Ambiguous questions stay unanswered.
Navigation requires fresh success feedback, selector departure and the restored editor. Its exact
text uses the same retained transfer and persisted composer receipt as Escape restoration before
a length-checked semantic clear. Existing app drafts are preserved. Tree navigation reads no
painted rows and sends no Ctrl+C. Classic tree row prediction and key delivery are unchanged.
The pinned `tree-navigate` and `tree-navigate-summary` recordings include the branched tree,
optional summary question, whitespace and Unicode draft restoration, clear and clean exit.

The TSP composer model menu retains the shared provider, family and version tree. Selecting a
version opens omp's session-only picker with `status.model`, then activates the exact
`provider/model` item. Success requires both the addressed picker to close and collab to report
that provider and model id. If the composer has no model action, the picker lacks the exact
item, or its Task/Main toggle (`task`) is on, the app uses semantic `/switch <selector>` after
safely closing its own picker. Disabled items are refused. omp 18.22.0's switcher opens above the
composer and declares only the `task` toggle, without the earlier `use` and `close` actions; omp
still handles `activate` and the `close` action, so the driver no longer requires either
declaration. Ordinary confirmation waits eight seconds. A live `omp.working` row containing
a progress node holds the operation until compaction ends, reports an error or loses its host,
room or epoch scope, regardless of duration. After compaction ends, collab has a bounded
eight-second confirmation interval. New semantic error rows end the wait.
The native selector has a 30-second readiness bound: a cold host can delay its first picker
publication well beyond the action write, so typed fallback must not compete with that pending
action after only a short UI settle. New semantic errors and scope/read-only invalidation end this
readiness wait immediately. The bound applies before activation, not to ordinary model confirmation.
The driver owns only model pickers opened after its composer action in the same host, room and
epoch. After typed fallback confirms, it keeps its drive lease for a one-second late-picker grace,
or until that picker is closed. Before an unbounded compaction watch, the same bounded grace
finishes first. A picker still present at confirmation is closed through the `close` action;
removal has a 2.5-second bound and a failed close leaves the native screen reachable. Pre-existing
user pickers are never activated or closed. Error exits also clean up an owned picker when its scope
remains valid, without retrying a refused or ineffective close.
A close rejected after omp independently retires that picker is successful cleanup only when the
same scoped watch proves that exact surface/node has departed within the existing 2.5-second bound.
It does not resend the close or treat a replacement room as proof. A still-present picker preserves
the original write error, and model success still requires collab confirmation of the requested target.
Thinking combines the composer's effort `level` with collab's configured selector and sends one
`thinking.cycle` action at a time until the requested selector is confirmed. omp can show Auto's
resolved effort in the semantic node. The complete selector from the latest collab thinking event
is authoritative for Auto and concrete levels, regardless of semantic update order. The guest also
retains that event's `resolved` field: only classifier completion supplies it, while a selection event's
`thinkingLevel` can be provisional. A collab model-identity change invalidates the cached event, since
omp reapplies Auto and can clear its resolution without a new event when its provisional effort stays
the same. A shared observation keyed by session controller also invalidates an unchanged event when
omp's displayed effort changes from a concrete level to pending Auto, covering same-model Auto
reapplication. It survives consumer remounts and is shared by the toolbar and optional status item.
A newly received classifier event while the display was already pending remains authoritative before
its display update arrives. The observation resets when the host identity or generation changes;
weak controller keys release it when the session is no longer referenced.
`thinkingState` combines this with the TSP effort node or classic
status line and the latest thinking entry on the displayed branch after a reconnect. A displayed
`auto` means pending classification; a concrete provisional value is labelled accordingly. Saved
entries report their recorded effort without inventing a classifier marker. Toolbar, Auto menu row
and optional status item share `ThinkingLabel`, including accessible names and neutral Low emphasis.
The menu and action confirmation use the configured selector reader, including when leaving Auto
for the effort it already displays. Repeating a selector ends the cycle with an unsupported-level explanation.
Before any configured-selector receipt, omp can display Off while its selector is unset. The first
cycle materializes Off without changing that glyph. Its first matching collab receipt counts as
progress once; later duplicate receipts do not. The per-step confirmation deadline remains 2.5 seconds.
Both controls refuse pending approvals with a distinct message, and waits stop after a host,
room generation or protocol epoch change. Classic model switching and Shift+Tab cycling retain
their existing paths.

The Advisor sheet applies project and user files for TSP chats through semantic
`/advisor configure`. omp 18.15.0 describes roleless advisor prefs on a screen surface when
prefs is advertised; the registered `omp.overlay.advisor` list route is also supported.
`host:tsp-advisor` binds the prepared scope and current declared actions at the serialized
writer, alongside host, room generation, epoch, surface, question and approval checks.
Save and Close share one write. The app waits for physical page departure and a fresh
scope-matching saved status before finishing the unchanged main-owned preservation transaction.
Only the active apply driver claims that exact advisor page. Roleless prefs recognition requires
a screen surface without an explicit role, the recorded title and file section, and complete
file-action declarations. Active editors, malformed shapes and duplicate candidates stay
unclaimed. Manual pages and unrelated screen content remain available in the omp screen.
Fresh advisor errors and timeouts finalize preservation once and release claims and subscriptions,
including when Close is refused. No advisor TSP path reads painted rows. The no-model
`advisor-apply` and `advisor-apply-project` recordings capture both scopes; consumer and
main-writer replays cover application, failure and stale-scope behavior.

The shared session-tools status source polls painted screens only for classic hosts. A TSP host
gets an initial native mode snapshot and `native:changed` updates, preserving Goal status and the
permission button's work-mode label without the 1-second or 450 ms screen timer. Approval policy
continues to use its existing config source. Explicit refreshes also use native mode facts, and the
painted read helper refuses TSP locally before IPC. Lifecycle revisions cancel old polling and
discard in-flight painted results across reconnect and transport round trips.
A classic readiness read that resolves after TSP host replacement refuses before requesting
debug focus from the replacement. Direct TSP status-read errors also refuse locally.

Phase 4j also enforces the read boundary in main. `SessionHost.screenReadAttempts()` returns
the lifetime list of refused painted-screen or debug reads for a TSP host, including attempts
after exit. The public screen, buffer, focus, paint and debug-value readers record before
refusing. The debug client checks the same guard before connecting or sending `info`, `tree`,
`text` or `values`, so an internal call cannot bypass the audit. Direct xterm buffer readers
for classic startup and shutdown carry the guard too. TSP still feeds non-protocol bytes to
xterm for OSC status and terminal-probe replies; parsing those bytes does not inspect painted
rows. The existing 500 ms main timer updates native session location, recaps and appearance,
with its debug-focus branch restricted to classic hosts.

`tsp/retire.live.test.ts` is the installed-omp retirement gate, enabled by `OMP_BIN` on macOS
and Linux. It retains one production host, PTY and collab guest through startup, a scripted
message, a slash overlay, a hook answer, tree navigation, model/thinking changes, Plan Review
and shutdown, checking the attempted-read ledger throughout. Its loopback provider is shared
with the fixture recorder. The release watcher runs this gate with compatibility checks.
The live host test does not mount the renderer. `ComposerPolling.test.ts` separately mounts
the renderer consumers and checks that neither classic screen-poll timer starts over
60 simulated seconds, including when stale classic overlay counts are present.

TSP Plan Review uses `src/shared/tsp/plan-review.ts` to project the live overlay's title, complete
Markdown body, option ids, disabled choices and execution tiers into the existing native card.
Decisions activate `omp.plan.options`; tier changes select `omp.plan.strategy`. The card stays
disabled through omp's committed spinner, including compaction. Refine restores the app's comment
draft only after the review leaves. Auto retains `config:approval:setMode`, and leaving plan mode
retains the extension's session-mode control.
The Plan pane and badge use the same documents; Approve activates the execute option, and See all
options opens the omp screen, which releases the card's presentation claim. Save opens omp's
unclaimed path dialog, where its Save action finishes the operation. Claims are scoped to a mounted,
visible consumer's host, epoch, surface and node; hidden pages and split panes release them.
Annotation choosers and unfamiliar interactive states stay in the omp screen. Writes re-read
the enabled option after an awaited permission change. Completion tracks physical node departure;
covered or temporarily unsupported reviews keep waiting, while scope or lifecycle invalidation
cancels the operation without a success message, comment focus or extension plan exit.
omp 18.22.0 changed the review's options. Save and quit became Save (`saveCopy`), which asks omp's
"Save plan" prompt for a file name and keeps the review open; the card offers Save plan as… and ends
its wait once a prompt covers the review. `planSavePrompt` projects only the recorded prompt: layout
nodes, one editable path input, at most one "Empty saves to" line, and enabled Cancel and Save buttons,
sitting directly over a projectable review. The card then keeps presenting the review and claims the
prompt, which keeps the omp screen from opening on it. Any other covering prompt is left unclaimed, and
the card opens the omp screen on it as Save and stop does. The card's form reads the prompt again before
each write: it sends an `edit` of the path when one was typed, waits up to two seconds for omp to show
that path in the same prompt, and only then sends Save; Cancel sends the prompt's Cancel. It finishes
once the prompt node leaves. Refine is listed only
while omp's own review has annotations or deleted sections. Without it, the card's Refine with a
comment sends Cancel, which closes the review and keeps plan mode as a Refine without feedback did
before, then restores the comment draft. Under Tern omp draws the review as an editable, commentable `doc` with an Approve split button (`buttons`, `menu`); `TSP_ADVERTISED_KINDS` in `src/main/omp/tsp/session.ts` advertises `menu` (for omp 19.1's Jobs panel source selector, guarded to enabled declared `source:<id>` items) while keeping `doc`, `buttons` and `web` excluded so omp still sends this list-based review instead. Classic chats press Escape for Refine when it is not listed,
parse the bare Save row, and keep Save and stop, which is disabled because omp no longer offers it;
Save plan as… is available in TSP chats only.
The native hook card also reads TSP documents; other unclaimed omp UI remains available in the omp screen.

TSP `/btw` is a native Side questions pane. `src/main/omp/btw-history.ts` reads omp's
`<session artifacts>/btw-history/entry-<id>.json` and optional `.title` files, including focused
helper histories under `btw-history/sessions/<owning-session-id>/`. The watcher handles missing
and recreated directories without creating them and logs malformed records before skipping them.
The app never writes a sidecar. The shared `tsp/btw.ts` projection reads the live overlay's
questions, turns, streaming Markdown, status labels, physical list ids and declared actions.
`btw-state.ts` reconciles those frames with durable ids, titles and timestamps, assigns `live:N`
where a lone topic omits its id and retains an alias while its sidecar becomes visible. Old running
checkpoints read at process resume show Interrupted. A current side answer never completes on a
quiet timer.
Record identity includes both `scope` and `id`, because a main record and a focused helper record
may have the same id. Main/helper view ownership and a unique document/record match establish
the current overlay's history scope. Ambiguous records remain separate. Aliases retain the
complete scoped identity, and only topics established as part of that overlay can select a
physical item or invoke its follow-up, stop or steering controls. Other helper histories remain
readable and copyable.

`btw:list` and `btw:changed` carry revisioned host/room/epoch snapshots. Ask, select, follow-up,
stop, close and optional inject operations run under SessionHost's application-input lock.
Every mutating request carries the renderer's room generation and protocol epoch; main repeats
those checks after acquiring the input lock and before each protocol write.
Topic mutations also carry the selected `{ scope, id }`. Main repeats topic ownership before
each action, so a reused raw id cannot redirect an in-flight request to another helper.
`btw-driver.ts` uses Phase 3 `send` and len-checked `edit`, waits for each document transition
and consults Phase 4e command outcomes for explicit failures. From omp 18.21.0, Tern answers
`/btw <question>` in a note in its transcript (`omp.btw.note`) instead of opening the
history overlay. Ask then waits for either the overlay's turn (earlier omp) or a new note, and after
a note submits `/btw`, which omp opens on the question it is answering. The notes stay in omp's
transcript; the app shows the same topic in Side questions. Follow-up retries retain their draft;
main input remains refused while omp's overlay owns it. Side Stop sends stop and close, while
main-turn Stop remains an independent collab abort with no side action. Both the 18.15.0 and
installed 18.16.0 scripted main-abort recordings left the side answer running until its scripted
response completed. The pane describes the current published status.

The pane claims only the exact supported overlay while visibly displaying its selected scoped
topic. A new overlay or topic selects its current answer; reading another topic releases the claim.
The pane registers eagerly, and slash routing flushes its mount before asking omp. Pane transitions
enter Side questions immediately, including the expanded narrow layout, while keeping the shared
motion presets. Shared `PresenceSwap` replacement entry takes exiting content out of layout
until its exit finishes, so it cannot divide the panel or main area. Other destinations retain
their existing wait transition. If the document arrives before its history snapshot, a read-only document preview
owns that exact supported overlay until the scoped native controls are ready. This prevents the
generic screen from opening between the document and history IPC events.
Interactive history and composer controls remain in a lazy chunk; its read-only fallback also
claims the supported topic it displays, so chunk loading cannot open the generic screen.
Hidden panes and covering screens also release it, and unfamiliar controls remain in the omp screen.
A supported empty history also registers ownership while the pane shows its empty state and
question field. Reading a different saved topic leaves that empty native overlay unclaimed.
Hiding the pane releases both active ownership and consumer availability, restoring the generic
screen. `BtwEmptyComposition.test.ts` covers these transitions with the recorded empty overlay,
the actual app store, native pane, OverlayWatcher and semantic sheet.
The optional 18.16.0 `omp.btw.inject` block displays a steering prompt. Inject into main is
available only when the overlay declares it, and the writer checks that declaration again.
The pane has no delete action. Classic `/btw` retains its terminal-sheet route.
Renderer drafts are retained under their original host, room generation, epoch and scoped topic.
Displaced drafts are readable in Saved drafts and can be copied explicitly. Operation ownership
prevents late completions from clearing newer draft state, and history mutation stays disabled
until the operation finishes. Replay feeds sidecar checkpoints with recorded frames through the
production state controller; terminal projection assertions run before completed records are merged.
The main composer names the side-question blocker and offers explicit Put away, retaining its draft.
Send never dismisses the side overlay automatically.

The composer does not start its 600 ms painted next-message prediction poll for TSP hosts.
It displays the published editor `ghost` and accepts Tab through the existing exact extension
capture, compare, clear and recovery path. Main waits for the semantic editor to reflect Tab before
reading the trusted draft. Transport changes hide stale offers. Independent word completion remains
available. The prediction recording covers ghost, Tab insertion and clear. The manual Electron and
IME gate remains unverified.

omp 18.16.0's optional `composer.predictionAlternatives` keeps the existing transfer contract:
the first Tab inserts one exact message, and the extension clear removes it before another Tab
can open the alternatives list. The opt-in `prediction-transfer.live.test.ts` uses production
`SessionHost`, its overlay and native bridge against an isolated scripted provider, covering
classic and TSP transfers, repeated capture, second-Tab selection and upstream TSP prefix filtering.
Run it with `OMP_BIN` and `VOMP_PREDICTION_ALTERNATIVES_LIVE=1` against 18.16.0 or later.
The supported minimum and committed recording baseline remain 18.15.0.

The 18.16 editor node still publishes only the current `ghost`; neither its props nor its debug
values contain the full prediction array. After insertion, its ghost becomes a `Tab N more`
hint over a nonempty draft, which the transfer's empty-editor guard excludes. A second Tab
exposes an `omp.autocomplete` overlay containing `omp.select`, a list and complete item labels.
Those nodes remain unclaimed and use the generic omp screen. Native alternatives UI would need
a separate transaction: retain the inserted draft, open that list, select an observed item id,
wait for the list to close, then capture and clear the exact replacement through the bridge.
It must not resend Tab after an ambiguous acknowledgement or reconstruct choices from ghost text.
An upstream editor-props array would let the app filter choices before insertion without opening
omp's list. The app continues offering the first prediction only; filtering across the other choices
and an alternatives picker are not implemented.

Pass-through slash commands use the same semantic submission path for immediate and queued delivery.
Their readiness checks main's published send availability and document-owned overlays or screen
surfaces. A per-command document subscription holds the queue while omp owns the editor, then
releases it when the main editor is available again or a turn starts. Host exit, room generation
changes and protocol epochs end the old hold. An unchanged sendable editor settles after 600 ms,
allowing omp to publish a command's overlay after submission. Unrelated updates do not restart this
timer. It releases input ownership without asserting command success or answer completion.
Readiness waits up to eight seconds for a sendable editor and preserves main's refusal reason.
An editor-back hold also ends if its initial snapshot is unavailable. Typed pass-through keeps
explicit screen-request intent while its editor interaction runs, so required native UI opens
without the unattended settle. Internal app command submission holds a drive lease only while
writing; editor-back and result watchers cannot hide UI the user must operate.
Known command feedback uses `src/shared/tsp/command-result.ts`: a local transaction pins host,
room generation, protocol epoch and each surface's sequence before semantic submission, then
accepts only semantic content changes in status toasts, error notices and completed compaction
sections. Style, TTL, collapsed state and descendant ids do not establish new feedback.
Compaction completion requires a matching completed heading, a nonempty summary and omp's
settled marker. Subscriptions start before the send call, including feedback delivered during
its IPC response. Command-specific patterns distinguish success, failure and cancellation;
jobs-kill feedback is bound to its requested job. Quiet jobs-kill may complete after 1.5 seconds.
A command without matching output ends without asserting success after five seconds unless
omp still publishes a working row or loader. Scope changes cancel the old result.
Typed outcomes use the existing literal result row and its classic shaping. Completed summaries
stay in collab's transcript row; separate later status messages remain notices. Native results
carry semantic status independently of their text prefix. Their presentation callback confirms
display before notice consumption; native export displays failures and preserves the complete
printed path in its Show action. A missing consumer returns the feedback to notices.
Cleanse dialogs keep their semantic screen and input ownership until answered. Unrecognized slash commands retain
the generic editor watch and notices. Classic result parsing is unchanged. Direct TSP slash lines
sent through the session controller use slash delivery, so commands without a collab user entry
or turn never enter message acknowledgement. Security commands continue to use notices.

TSP shutdown uses the existing native stages and exit records. It sends Escape for an open omp
overlay or screen only when no live hook node exists, waits for the main editor to become
available, then sends `/exit` through semantic `send`. Acknowledgment is the closing-status toast,
closure of the addressed surface, or process exit. Closing a settings surface alone does not
acknowledge `/exit`. A live hook, regardless of arbitration state or region, blocks shutdown's raw
Escape and preserves the existing deadline and native force-stop decision.

Startup worktree creation remains disabled. During application-driven shutdown, renderer hook
controls remain unavailable with "This chat is closing." Main recognizes the exact live exit
worktree confirm through `tsp/worktree.ts`, reusing the shared hook projection and activation
helpers. The existing operating-system dialog preserves omp's risk text verbatim, with Keep as
the default and cancel choice. Keep activates No; Remove activates Yes. This narrow main-owned
answer path revalidates the question's full shape and detail, current host, generation and protocol
epoch inside the serialized writer. The shared question arbitrator guards both dialog opening and
the final activation, then records the answer in the same ownership set used by ordinary hook
answers. Matched, ambiguous, settling and already-answering questions remain excluded, including
retained remote ownership across disconnect. Only an otherwise unowned exact exit question gets
the narrow disconnected-shutdown allowance. It waits for physical node departure before continuing.
Time spent in that native dialog does not advance the shutdown deadline, and a written answer
is never automatically retried. Other hooks retain the no-raw-Escape rule and native force-stop
decision. A typed `/exit` during a live session keeps the ordinary arbitrated native hook card;
only application-driven shutdown authorizes the operating-system dialog.
The no-model `worktree-exit-ask` and `worktree-exit-ask-remove` recordings create owned worktrees
in isolated scratch git repositories, dirty a tracked file and complete both choices with
`activate`. `worktree-start-ask` records startup evidence without changing the hosted override.

If ten seconds elapse from spawn without a supported hello, main marks the TSP host failed once
output has been observed. A supported hello starts a separate five-second deadline for the first
surface, including after an optimistic surface is withdrawn and omp falls back to classic rows.
Failure sets `tspFailed`, exposes "omp did not start its semantic screen", and offers
Restart omp. It does not automatically retry, kill omp or switch renderer modes. An explicit restart of
a failed host awaits the existing stop stages, then launches omp again with the saved session file;
the visible history and input recall are retained while the new collab room connects. Stop or
launch errors are shown, and a failed stop prevents relaunch.

TSP Restart first asks main to prepare the current host generation and protocol epoch. A live menu with an enabled declared Close or Cancel action is dismissed through that exact semantic control, then main waits for the editor to become available before the controller types `/restart`. Autocomplete without a declared dismissal, failed protocols and a semantic screen that is not live for the current generation (omp between rooms, or a closed room nothing replaced) use the existing explicit stop and saved-session relaunch path. Hook and approval controls are never answered by generic restart preparation. A failed stop prevents relaunch. A closing host, a stale host or generation, or a changed protocol epoch while the screen is live refuses preparation.

When the collab guest has terminally ended, Restart skips semantic preparation and uses explicit
stop and saved-session relaunch in both TSP and classic chats. It rechecks an ended guest after
pending preparation, rather than sending `/restart` through `whenLive()` on a mirror that cannot
return. Ordinary reconnecting guests retain their existing restart path.

Classic image failures that require recovery also use explicit stop and saved-session relaunch, since typing `/restart` could append it to the rejected path or partially staged input. Main latches this state when its attachment helper fails, so ordinary Close and Quit also avoid editor submission. The private bridge requests the public SDK `ctx.shutdown()` path, which reaches omp's normal shutdown and worktree-exit planning without pressing Enter or writing `/exit`. Missing acknowledgement or stalled shutdown retains the existing explicit native stop decision. The fallback resumes the saved session and retains the app queue. Confirmed text-only restoration keeps the normal classic restart path.

`host:tsp-snapshot` returns the complete per-host documents main last published, with an ordered
revision, protocol epoch, lifecycle state and send availability. Later changes arrive as
`host:tsp-patch` events (`shared/tsp/patch.ts`): every snapshot field in full, and for each surface
only the nodes whose kind, props or child order changed since the previous revision. Main finds them
by identity against its previous publish. That comparison is cheap because the vendored applier
caches each node's export and clears only the changed path, so successive snapshots share unchanged
subtrees. Frame publishes wait in a 16 ms batching window and leave as one patch; any other update
publishes at once with the waiting frames, and `host:tsp-snapshot` publishes waiting frames before it
answers. TSP publication sends `host:state` only when its TSP fields change; other host changes still
send it as before. The reason is size: omp's document holds the whole transcript (about 1.6 MB for a
chat of about 1,400 entries), and sending it whole for each streamed update kept the renderer
saturated. A streamed update to one text node now sends that node.

In the renderer, `state/tsp/hosts.ts` keeps one document store per host, fed by one IPC listener
for all hosts. A host's store reads the published snapshot when first subscribed, applies patches by
rebuilding only the changed nodes and their ancestors (other nodes keep their identity), and reads
again when a patch does not follow its revision. A read's result and the patches that arrived during
it reach subscribers as one update. A copy that a failed read leaves missing or behind is hidden and
reported through `failed()`; two timed retries follow, and the next patch or subscriber reads again.
The store is released a microtask after its last subscriber leaves. `useTsp`, the notice and question
controllers, command watches, the BTW drawer and the inspector all read that store. Shared view-state
derivations identify overlays, screen surfaces, focus, the composer and unclaimed output.
The role/action registry declares consumer capabilities and interaction overrides. Mounted visible
renderer consumers acquire exact host/epoch/surface/node presentation claims through
`state/tsp/presentation-claims.tsx`. Hidden chat pages, hidden split panes, modal sheets and
unmounted consumers release their claims, restoring the generic omp screen with its existing
arbitration restrictions. Notice projections and always-present composer model/effort consumers retain static claims.
These channels retain the trusted app-window IPC boundary and main-owned host lookup.

For TSP hosts, every existing terminal-sheet entry point opens the lazy-loaded **omp screen**.
The palette title and hint, status menu and tree fallback action use omp screen wording for TSP;
classic chats keep terminal wording. The existing sheet frame, expand control and labelled focus
region remain. The title includes an overlay's heading when present, and semantic overlays expose
dialogs named by that heading. Opening the sheet focuses its content region; closing returns focus
to that chat's composer. Its neutral subtitle is "View omp menus and settings for this chat."
When omp has no readable unclaimed output, the sheet explains that no menu is open and how to
open one, while retaining the raw outline disclosure.
The renderer draws layers, screen-mode surfaces and unclaimed dock nodes. Unclaimed main content
that collab does not replicate appears under "Other omp output"; omp's main transcript and composer
are excluded. Lists expose selection semantics, tree row clicks stay local until confirmation,
and forms send typed events. Markdown, code, diffs, JSON and progress
reuse shared renderers. Media remains a placeholder while blobs are unavailable. Known kinds keep
their renderer when a role is unknown, so form and layout containers show their children normally.
Unknown actions disable only their own control, with an explanatory tooltip and one log entry.
Known picker actions, selection, preference controls and descendants remain available. Rows, ANSI
and genuinely unknown kinds use a readable mono fallback with guarded raw keys while focused.
Escape from a focused fallback also reaches omp through the guarded key route.
Rows and ANSI keep browser keyboard focus without emitting a semantic `focus` event: omp already
owns their raw-key target. Ordinary semantic input/editor controls retain their protocol focus events.
The normal view never dumps node props as JSON;
the raw outline disclosure contains that developer metadata. Hook input omits omp's inherited
`> ` terminal prefix because the native app field already supplies its own chrome.

Semantic overlays, dock panels and screen surfaces do not open the omp screen on their
own. Opening requires a current explicit screen request, such as Cmd+J, a View action or
a typed command requesting a native screen. Rate-limit errors, task output and leftover
pickers never create that intent.
Supported hook dialogs are claimed while a mounted visible native `OmpDialogCard` presents them,
with the same public props and presentation as classic. Matched hooks use the visible collab
question card's exact request ownership. Unmatched or unsupported dialogs also require an
explicit screen request. View actions and the palette open the hook with its arbitration
restrictions. Disabled options remain inert under
pointer and double-click input, and keyboard navigation skips them. Other uncertain arbitration
states remain display-only in the native card. A local answer sends one guarded transaction:
item-id activation, full-range UTF-16 edit followed by submit, or declared cancel/close with Escape
fallback. The card stays busy until its addressed node leaves. Losing answers whose node already
closed receive the existing calm completion message. Full lists retain every item, without a hidden
options notice or terminal offer. Local dialogs do not alter chat status.
Unfinished native hook input/editor text is shared with the generic omp screen through
the memory-only `state/tsp/hook-drafts.ts` cache. Cancel and presentation unmount retain
the draft for reopening that exact hook. Its identity includes host, generation, epoch,
surface, hook/field ids, field kind, title and detail; a different question or a changed
engine prefill cannot receive an earlier answer. Successful submission clears the draft.
The cache retains at most 64 recently edited hook drafts and does not persist them across
app restarts. Existing question arbitration and guarded answer transactions remain unchanged.
The shared pure helpers in `src/shared/tsp/dialogs.ts` expose role lookup, event construction,
hook facts and node-departure predicates. `ompDialogTsp.ts` adapts presentation and provides the
generation/epoch-scoped document-subscription completion wait. Presentation claims never remove
input ownership: main availability, shutdown and slash watches query physical overlays with
`openOverlay(surfaces, true)`. The normal projection omits claimed nodes.
An available-consumer registration is separate from active suppression. A sheet covering a native
hook card reveals the generic hook, but Escape closes the sheet without cancelling that hook.
When no native consumer is available, the generic guarded cancellation path remains unchanged.
Availability is scoped to the same exact target, releases on hidden ancestors or unmount, and
grants no input authority.
Requested sheet opening uses native-consumer availability as well as active presentation
claims. Availability remains stable while a sheet covers a hook or plan card. The watcher
re-reads registrations after sibling layout effects register consumers. Dock rows and
ANSI fallbacks remain available when the user opens the sheet, but never open it themselves.
`state/tsp/screen-activity.ts` records exact-scope app-drive leases and explicit screen-request
intent. Model selection, thinking cycles, internal navigation, advisor configuration and native
app operations hold leases before their first write and release on completion, failure or scope
invalidation, including while IPC or advisor finalization is still pending. Nested leases
postpone requested openings until the last releases. Releasing a drive lease does not
request a screen for any leftover content. Long command watches do not hold drive leases;
generic command writers release after submission, and model selection releases its picker lease
before prolonged background-compaction observation.
Explicit View actions and Cmd+J remain immediate. Typed native commands, Plan Review Save's
path handoff and explicitly requested live boards retain immediate opening after native layout
claims register. A lease never closes an existing sheet or grants input authority.
A request lease authorizes one opening. The watcher consumes that permission before
opening, while retaining its lifecycle until the command finishes. Dismissing a sheet
does not let a later patch reuse the same request; a new explicit request can reopen it.
Short explicit handoffs queue an exact candidate and minimum native revision. Only the watcher
consumes that request after the same current frame has rendered and sibling layout claims
registered. An overlapping drive postpones it; a changed scope, candidate or visibility cancels
it and releases its subscriptions. This preserves explicit startup handoffs without enabling
unattended startup opening. No animation-frame timing assumption opens a sheet directly.
`features/palette/auto-screen.ts` identifies candidates for exact explicit handoffs.
The watcher rechecks host scope, consumer availability, visibility and request intent
before opening. There is no automatic opening timer. Native departure closes a
command-opened sheet immediately; manually opened sheets retain their ownership.
Other overlays and focused raw fallbacks keep their guarded Escape handling.
With no open omp overlay, screen or focused raw fallback, Escape closes the sheet.
Closing the sheet itself does not answer omp, and focus returns to that chat's composer.
"Show raw outline" discloses read-only document diagnostics below the semantic content; normal
screen controls remain available above it. Failed and exited TSP hosts offer Restart omp.

`src/shared/tsp/question-match.ts` provides conservative question arbitration in main. Main and the
renderer read native questions with `src/shared/tsp/hook-questions.ts`; only main matches them, which
keeps the Markdown parser that matching uses out of the renderer's startup chunk.
The renderer mirrors all pending collab requests, including locally answered requests awaiting
`ui-request-end`, through `host:tsp-questions`. Main validates the host, protocol epoch, room
generation and monotonically increasing mirror revision. Matching authority is scoped to the guest
client, its connection identity and the host generation and epoch observed for each request.
Disconnect and welcome invalidate matching authority while preserving existing completion guards. Room rotation and protocol epoch changes
exclude requests observed in an earlier scope without clearing the visible collab question or queue.
A transient disconnect preserves those visible requests until welcome, following the existing
collab lifecycle. If a delayed TSP snapshot makes a request's epoch uncertain, diagnostic matching
stays unavailable while the original collab `reqId` answer path remains available. Matching requires
mutual uniqueness of title, field and option data. Select titles include the native picker's subtitle
or the selector card's detail node, because omp splits a multi-line question across those properties
while collab retains the complete title string. Whitespace normalization preserves all detail text,
including account distinctions; option labels and available descriptions must still agree. omp's
selectors render the first title line, option labels and descriptions as inline Markdown (pi-tui
`plainInline`), so `` save `path` `` arrives in collab with code marks and in the native node without
them. Selector comparisons accept either the literal source or its rendering by
`shared/tsp/inline-markdown.ts`, which follows omp's marked-based renderer for plain text, code,
emphasis, links, escapes and entities. Sources with HTML, math, strikethrough, breaks, images or other
blocks have no rendering, so only the literal comparison applies to them. Detail lines, text-entry
titles and ask-form fields compare literally.
A matched node remains in settling state until both its request and node have ended.
Snapshots expose `questionMatches`, including diagnostic
`nodeFirstSeenMs` and, once matched, `requestFirstSeenMs`. Both use main's single monotonic clock
and retain first observations through completion; they do not establish input authority.

From omp 18.18.3, HTML `ask` forms are parsed from `html` and presented as an answer series. The renderer
holds the first collab request while the user reviews each field. Previous question and Next question
keep answers local until Send answers begins replay. The card shows progress only when the form has
two or more questions. It renders safe form context, option descriptions, enabled choices, and text
inputs or textareas. It hides form guest `helpText`, including omp's terminal key hints.

Skip this question restores the field's default and advances. On the last question it sends the
answers. Skip is unavailable when a single-choice field has no preselected option, a required
checkbox group has no preselected boxes, or a required text field is empty. Cancel form and stop
reply cancels the held request without form values. omp closes the form and ends its reply.
Single choices replay by enabled-option wire label, including disambiguation suffixes. Other uses
the field editor. Checkbox replay toggles from omp's `checkedIndices` until the saved set matches,
then sends Next. Text uses the field editor. A mismatch, including a validation re-ask title,
stops replay and shows the live field card for the remaining questions with the existing fallback
note. The live fallback card also hides form guest key hints. Saved `questions[]` calls keep their
existing renderer and replay.
The renderer parses `form.html` in an inert template into safe paragraphs, headings, ordered and
unordered lists, and inline runs for text, strong, emphasis, code and validated links. Ordered
lists use decimal markers; unordered lists use bullets. It assigns text before a field to the
next field, non-label fieldset text to its first field and trailing text to the last field. A
fieldset legend that differs from the request title appears as a context heading at its position in document order; a legend
used as the title is omitted. Context blocks matching the request title are also omitted. Only
absolute HTTP, HTTPS and mailto links open through `app:openExternal`; clicks keep the app
window on the chat. Scripts, styles, frames, images and SVG stay outside the context blocks,
while the saved-card picture summary remains separate. The renderer presents option labels
and descriptions separately. It matches the full normalized option label omp sends. The matched label retains `<br>` line breaks.

The transcript renders omp 18.18.8 option labels and note text from `details.notes[]`
below the answer with the same name and question. Malformed notes are ignored;
results without notes keep their existing output. Native `omp.ask.note` content and
the `save-note` action remain display-only. Note editors and option detail spans leave
form recognition and question matching unchanged.

The recorded `18.18.3/ask-html-form` fixture contains the native dock form, all seven guest
requests and the saved session with one tool result. Main projects that dock's field labels,
preceding text, section titles, field kinds and option rows for conservative request matching.
An editor request must match a text field or a choice field with an eligible Other row.
A visible matched collab card claims the complete ask root when the shared projection
recognizes its form, Review or collapsed view. Only HTML forms may replace a request
binding while their native node stays unchanged; ordinary hooks keep their node-departure
settlement guard.
Claims decide which native form content is duplicated in a manually opened omp screen.
Ask forms never open that screen automatically. Unsupported or uncertain forms remain
visible in the chat with an explicit View question in omp screen action. Other native
dialogs follow the same explicit-opening policy. omp supplies no common form request
id across the two channels, so matching still uses content and established node identity.

The form series and live fallback presenters are keyed by the `ask` tool call and host
generation rather than each guest request. While the person edits, the series holds omp's first
request and sends no answers. Its per-chat driver stays bound to the same collab room, host
generation and guest client. It sends saved answers only while the mirror is live, current,
writable and fully downloaded. The driver records each request id before responding; a repeated
request or a mismatch stops replay and returns control to the live fallback card.

The live `FormQuestionCard` remains for forms the series cannot represent and for replay
fallbacks. After it answers a field, collab retires that request before the next field and main's
replacement match arrive. The card keeps the previous field visible during that gap. A capture
guard ignores pointer and activation-key events for the retired request without disabling or
dimming its choice and footer buttons; the group reports its busy and unavailable state to
assistive technology. Editors remain disabled while waiting.
Both presenters claim the physical form root when it matches the visible request. The claim
follows a matched or settling binding on the same form, scoped to the host, generation, protocol
epoch and source HTML. Missing nodes, uncertain matching, a different form or hidden or
unmounted presentation release ownership. The completed call keeps its disabled presenter
until the paired native node departs, so result delivery cannot briefly reveal a second form.
In `omp 19.4.0`, HTML forms can also contain `<booldeck>` swipe-card decks (`yes`/`no` and `Skip`), `<mark>` highlights and `<pre class="mermaid">` blocks; the parser, form series and fallback card present deck cards sequentially after any named fields and keep nested `<card>` inputs isolated from form fields.
omp 19.0.0 shows a question as a card in its transcript (`omp.ask.card`) instead of a form in
place of the editor, so there is no form root to claim. Both presenters then follow the collab
requests alone, as in classic chats. In the omp screen, omp's card stays usable: a fold's
`open:<question>` and a pill's `pick:<question>:<option>` are sent only for the control inside a
visible card that declares that exact action (`isAskCardAction` and the guard in
`TspSession.send`). A fold holds its pills, so `NodeView` keeps the pills as their own buttons and
draws the fold's click as a separate button named by omp's title, "Answer this question".

In the live fallback card, `FormQuestionCard` reuses the question and option nodes across guest
request ids. `questionPresentation` derives a pending ask from its writable active form and keeps
it active during request gaps. The header subtitle, composer placeholder and question hint retain
their question text, and the working row remains absent until the ask ends. `pendingAsk` still
requires a current request before granting prompt authority. Completion or cancellation clears
the pending presentation; a completed card says it is closing until its paired native node
departs.

A submitted field starts a new fallback step even if its title and options repeat. Changes to
request kind, title, selection mode or option labels also start a step. A changed form source
resets it. Form guest `helpText` is hidden in both the series and fallback cards. Option
descriptions and checkbox state updates keep the current fallback step. The card and its
surrounding form area retain their tallest measured heights within the current step. They keep
those minimums during field edits and width changes and until the next request or closing status.
A shorter step gets its own measurement. While a minimum is held, the card stacks as a column
and keeps its hint and buttons in a bottom group (`mt-auto`). Editor focus and radio-key
navigation use `preventScroll`.
The composer retains only the form's displayed question id across request gaps and delayed
native matches. Actual `uiRequest` readiness still controls submission; the cached display
id grants no input authority. Its question tray and hint remain in place instead of showing
a second blocked-status row. Transcript following uses instant writes for the in-place form
presenter, without changing normal streamed-response easing or reader-controlled unpinning.
The composer's Stop/Send set uses the same pending presentation. A form-scoped display
cache preserves its previous send-button appearance through ask-specific readiness gaps;
submission independently checks the current request and native readiness, including before
the next visual snapshot. This cache grants no input authority.
`chat/transcript/formPresentation.ts` reads the current scoped native form and its existing
active or available presentation claim. That identity retains the composer question id and
keeps the working row absent while a completed form is still presented. Send-readiness
changes cannot erase the retained question id. A stale ask-only availability reason cannot
insert a replacement status row after native departure; actual submission guards still use it.
In-place forms leave outside the ordinary question exit animation. Their question tray and
the following working-row segment resolve geometry synchronously, while legacy questions
and ordinary queue disclosures retain their existing motion. Transcript layout effects and
instant ResizeObserver following repair pinned geometry before paint through the departure
commit. An unpinned reader receives no scroll writes.



omp 18.18.4 and 18.18.5 nest the form inside a scrolling list and expose only the active
question tab's fields. `askFormPresentation` recognizes that body, Review's answers without
a form body, and the collapsed Show/Cancel row. Established form ownership survives those
known views as settling; new requests are not declared matched merely because a form exists.
Collab remains the sole answer path and completes every named field even while the local
dialog stays on tab zero or Review. Native Next, Show, Hide and indexed edit actions in the
explicit screen path require a current declaration inside an ask root; tab ids must still
exist. The app does not drive the paired native Submit as a second submission path.




While the chat is open, native hook dialogs are answerable only with a connected,
current-host, current-epoch, current-generation collab mirror reporting no pending request, a
unique live dialog target and an `unmatched` arbitration result. Matched dialogs direct the reader to the chat's question card;
ambiguous, unavailable and settling dialogs remain display-only with their reason. omp 18.14.0
omits the hook role from its ordinary selector and confirm picker, so the registry also recognizes
its roleless `options` picker with row layout and exactly the declared `confirm` and `close` actions.
Recorded non-hook workflows guard that classifier.

D10 was decided by the owner on 2026-11-02. Main refuses local input once a request is mirrored as
matched or ambiguous. Before that mirror arrives, local input remains permitted by the owner's
decision, and upstream arbitration decides which result completes the question. The accepted
trade-off is that the app can briefly offer both answer controls when channel delivery is delayed;
omp's `#raceCollabDialog` accepts the first result and aborts the other branch. Consequences can
include a chat question card that appears and closes at once, or a losing submission or cancellation
error. This is weaker than an exactly-one-answer-path guarantee. A local submission that finds its
node already gone shows a calm completion message while the screen updates.

Main recorded manual Electron evidence on 2026-11-02 using this worktree with `VOMP_TSP=1` and
the fixture extension in a scratch project:
- Hook input from the omp screen delivered the exact text `café ✓ answer`.
- Hook confirm answered No from the omp screen and delivered `false`.
- A collab-aware select request reached main 1.7 ms before its node. It was matched with display-only
  omp screen controls; Escape did not cancel the question, and the chat card delivered `Second option`.
- An editor request reached main 1.3 ms before its node, was matched, and delivered an unchanged
  card answer containing a newline.
- With collab delivery deliberately delayed by 4 seconds, the node was first and unmatched. omp
  accepted the local `Fourth option` answer. The late request appeared as a card until the delayed
  `ui-request-end`, which carried the same delivery delay, removed it.
- Dropping collab while a matched select was open produced unavailable arbitration and disabled
  controls. Reconnection re-sent the same `reqId`, restored the match and delivered the card answer.
- A separate browser guest was not covered. Across three naturally ordered runs, requests preceded
  nodes by 1.3 to 2.5 ms. These observations preserve D10's documented limitations.

`host:tsp-answer` enters the existing application-input lock, then derives native events from the
current document at the serialized writer. Main rechecks generation, epoch, live surface, node
presence and unmatched arbitration immediately before writing. A choice activates its item id;
a text response replaces the observed UTF-16 range with `edit`, then submits using omp's declared
button. Both text events share one writer operation. Cancel uses omp's declared cancel or close
action, or Escape when neither exists. Raw fallback keys and generic semantic events remain
blocked while a hook dialog is open. Escape for a unique local dialog uses the guarded answer path.
A local response stays in answering state until its node leaves. Matched responses wait for both
collab settlement and node departure; neither path offers a second answer while completion waits.
Hook picker search is visibly unavailable while raw-key question input is blocked; the option list
remains selectable.
Collab questions retain their existing controls. Classic hosts are unchanged.

At the Phase 2 checkpoint, local hook answering and recorded workflow replay were implemented;
live ordering, sharing, packaged and manual acceptance were still open. That historical record
does not establish completion of the later FLIP release checks.
TSP-only warning/error rows and status toasts are projected by each chat's controller-owned
subscription into existing transcript notice rows with literal, whitespace-preserving text. The
session-only model status replaces omp's terminal shortcut with the app's shared `ui/KeyCombinations`
keycaps: Command+Shift+M on macOS and Ctrl+Shift+M on Windows and Linux. The recorded omp 18.15.0
model-switch toast contains the private-use Nerd Font character U+F0635, which has no glyph in
bundled Geist or Geist Mono. Other notice text and projection identity remain unchanged.
After the current room's collab snapshot is synchronized, new notices use its displayed branch and leaf
for the anchor and user-prompt turn. Notices received during snapshot download wait for that
attribution. Reused toast nodes update their existing row without moving an assigned anchor.
Displayed custom messages are matched through their parent ancestry; collab notice events use
the displayed turn when received. Matching text suppresses the projection within that attributed
turn. Status notices whose exact text announces that the app's own guest name joined or left the
collab session are omitted; other guests' notices remain visible. Notice rows inside an `omp.activity`
node are skipped: omp 18.16 draws saved transcript entries there, such as a supervised process's
exit, in its own wording, and redraws them when it resumes a chat. Collab supplies those entries,
so projecting them repeated the chat's old process exits after the first message of a restarted
chat. Epochs clear rows; room and session changes also discard pending attribution and retain
observed node text to avoid repeating unchanged notices. These behaviors have recorded startup/
usage and synthetic ordering, rewind and literal-rendering coverage. Disposing the controller removes its subscription. The role registry claims
these notice nodes, keeping the generic omp screen from duplicating them.
Command feedback is held provisionally with its arrival-time anchor. Only the first matching
outcome is reserved. The typed result row or native presentation callback commits consumption
after displaying it. Rejection, supersession or cancelled collection releases undisplayed rows,
without moving their original anchor. Additional matching feedback after the first outcome
uses the ordinary notice path, including while the editor hold is still pending.
The Phase 2 preview acceptance record, including full overlay replay, live hook and
extension-fallback recordings, sharing parity, packaged checks and manual criteria, remains in
`TSP-MIGRATION.md`. The FLIP changes the launch default without asserting new acceptance
evidence. There is no new user setting and no replacement of the transcript or collaboration channel.



Composer assistance: `main/omp/predict.ts` keeps one lazy no-session RPC child per retained folder for `predict_word` and `predict_word_feedback`, using the id-correlated transport in `main/omp/rpc.ts`. Mounted composers retain their folder separately, so split composers share one child and the last release closes it. Settings changes close children without dropping those owners; closing the last window or quitting closes all children and clears ownership. Auto resolves to local n-grams; SmolLM and Apple remain omp-owned local choices. No word-completion request sends a provider prompt. Both word and dictation children apply the shared MCP-discovery isolation as the final temporary overlay, disable extension/context/rule/skill loading and scrub inherited execution and host-control environment variables.

Dictation: `main/omp/dictation.ts` allows one microphone capture across the app. It lazily starts a no-session RPC child for the explicit microphone action, with a private temporary `stt.enabled: true` overlay before the mandatory isolation overlay. It forwards `dictation_state`, `dictation_transcript` and `dictation_end` frames by capture id, and sends `dictation_stop` while startup is pending or recording is active. The child closes when the capture ends or the app quits, and the overlays are removed. Unexpected transport termination publishes one terminal error and releases the capture, including after the start response has completed. The renderer waits for `recording`, treats a stop during startup as cancellation, and preserves available non-cancelled text even when omp also reports an error. The former keybinding-write, chat-restart and TUI-editor polling path is removed.

Next-message predictions remain opt-in and make an extra model request that counts toward usage. Painted ghost text only identifies the displayed offer. `prediction-transfer.ts` holds the host's serialized application-input transaction, checks fresh overlays, generation and the exact empty draft, then registers recovery state before sending Tab. The trusted extension reads the complete draft through `ctx.ui.getEditorText()`; main retains that exact string before requesting a synchronous compare, clear and verification through `ctx.ui.setEditorText()`. No painted-row reconstruction or Ctrl+C participates. Ambiguous Tab acknowledgements, failed reads or clears block composed input until exact recovery confirms the editor is clear. Captures remain in main until acknowledged, and the renderer persists saved copies for explicit insertion or dismissal when its draft, mode or room changes. The user's omp setting determines whether predictions run.

File-side commands are resolved on demand inside the already-running hosted omp. The trusted native extension calls the public `discoverSlashCommands` SDK with the active cwd, preserving enabled providers, user/project toggles, nested bare names, namespace aliases and source precedence. Runtime extension, custom and skill commands retain precedence through `pi.getCommands()`, and the app excludes its builtin catalog's names and aliases. The private bridge carries this read separately from mode changes; failure preserves the submitted draft rather than guessing from a filesystem scan.

The host writes `native-extension.ts` (`visual-omp-native.mjs`) and its sibling `visual-omp-legacy-keywords.mjs` module into its private temporary directory and loads `visual-omp-native.mjs` only with the app-hosted omp's `--extension` flag. Because `omp 19.3.0+` validates extension imports statically and rejects `@oh-my-pi/pi-tui/*` subpaths removed from the host binary, `visual-omp-native.mjs` reads `getCurrentThemeName` directly from `@oh-my-pi/pi-coding-agent` and resolves the older `18.15` to `19.1` keyword module dynamically through the sibling file rather than a direct specifier literal. `native-bridge.ts` binds an authenticated HTTP endpoint to IPv4 loopback, rejects browser origins, validates snapshots and accepts explicit mode requests. The extension reads `ctx.sessionModes.getState()`, reports `mode_changed`, and calls `ctx.sessionModes.set()` without submitting a model prompt. omp's disabled, conflict and busy responses remain authoritative. Helpers cannot report into this bridge. The bridge URL is removed from the tool environment during the main session and restored at shutdown for omp's spawn-based restart.

The chat account picker (`session-tools/AccountButton.tsx` and `accounts.ts`) is lazy-loaded in the composer tools row. The same trusted extension reads `ctx.modelRegistry.authStorage.oauth.accounts(provider, sessionId)` for the current model provider. `native-accounts.ts` allowlists only the durable credential id, omp-formatted identity label and active flag; credentials never cross the bridge. Initial reads, menu opening and provider changes request `credentials.reload()` through `native:sessionAccounts`; periodic native snapshots follow routing changes without another token refresh or renderer timer. Room changes clear pending reads and account state. Renderer reads require matching host generation, session id and selected provider. Choosing an account sends `/session pin OAuth credential #<id>` through `SessionController.command` in classic and TSP hosts after editor readiness and a second scope and idle check. The stable identity form avoids ordinal changes after sign-in or sign-out. A five-second bounded read waits for omp's active SDK identity; accepting editor input alone never confirms a pin.

The account scope and idle guard also passes through `SessionController.command` to its existing `beforeSubmit` hook. That hook runs inside the serialized write after earlier writes and `whenLive()` finish, immediately before `host:submit`, so a queued pin cannot reach a replacement host, session or provider or a newly started reply.

omp 18.16's [session command](https://github.com/can1357/oh-my-pi/blob/v18.16.0/packages/coding-agent/src/slash-commands/builtin-session.ts) accepts a one-based number, exact email, account id or its `OAuth credential #<id>` label; `active` selects the current account. Bare `/session pin` opens omp's selector in TUI presentations and lists accounts in RPC. Explicit arguments report through omp's status output in classic and TSP chats. There is no unpin subcommand. A streaming session refuses the pin, and every pin applies to the current model provider. omp's [credential persistence](https://github.com/can1357/oh-my-pi/blob/v18.16.0/packages/coding-agent/src/session/credential-pin.ts) appends a hashed `credential_pin` entry after an assistant turn, then restores that serving identity using its last-use time. A manual pin does not immediately add that session-file entry, and usage-limit routing can still select another account. `omp usage accounts --json` lists provider, identity key and optional organization name for helper-pool configuration, without the session's active flag or durable credential id. General usage data and a fresh short-lived RPC process cannot identify the active account of a different running host, so the picker uses that host's SDK state.

The same extension reads named theme JSON through the public `@oh-my-pi/pi-tui/theme/loader` export, which the 18.14 binary resolves from its compiled module map. omp's `resolveVarRefs` and `ansi256ToHex` resolve the terminal section before it reaches main. This covers bundled themes as well as custom themes, without a second theme catalog. The terminal mirror uses the section's background, foreground and ANSI palette. Missing fields use the active TUI colours. In-memory themes and an ambiguous preview without a readable name have no terminal section available.

`features/advisor.ts` edits the same repo-root or user `WATCHDOG.yml`/`.yaml` files as omp's configuration editor. Raw instructions and explicit tool lists round-trip; stale or malformed files refuse writes. The native Advisor sheet applies a saved roster by opening omp's configuration editor, choosing the requested scope and invoking Save & apply, so omp performs discovery and rebuilds its own advisors without a restart or an enablement toggle. The app confirms omp's saved message before reporting application success.

Advisor application uses a main-owned preservation transaction. It reserves the configuration path against other app saves, records the original bytes, and recognizes omp's intervening write only when its complete comment-free data matches the known canonical projection. A second read checks for intervening changes before atomic restoration. Unexplained edits retain the current file and require Reload. A lone explicit `default` advisor temporarily receives its existing turn cadence so omp cannot mistake it for a synthetic, roster-less default. Multiline CRLF normalization is recognized while the original bytes are retained. The sheet receives the refreshed authoritative baseline after application.

Terminal-theme extraction failures retain the last usable palette or active TUI colours. They cannot prevent mode/location publication or mode-request processing. Pending Advisor application is held per controller and scope, so closing the sheet or switching scope does not lose its Apply action. Reload uses the same discard confirmation as closing.

The native bridge is not a same-user process isolation boundary. A leaked URL token can consume queued requests, forge their results and publish false mode or location snapshots. HTTP has no route for enqueueing a mode transition; enqueueing remains main-process IPC authority. `OMP_TUI_DEBUG` remains an unresolved keystroke-authority exposure to inherited tool and MCP environments. Removing it currently breaks omp's TUI stop/start and restart paths; scoped environment filtering requires an omp change.

## Process boundaries
- **Main** owns every subprocess, file system access and network socket. Renderer is sandboxed,
  context-isolated, and reaches main only through the typed preload API (`window.vomp`).
- Model/Markdown content is rendered without Node access. Web and mail links open externally via main; existing local reply targets open in the chat's Files pane.
- One writer per session: a session live in another omp process opens read-only (from its JSONL).

IPC requests are accepted only from the app's configured main-frame document. Browser permission handlers deny all requests except audio capture from that document, and Preview cannot open popup windows. Packaged builds ignore `ELECTRON_RENDERER_URL`. The loopback relay accepts origin-free omp connections and browser connections from the app's exact origin, limits frames to 16 MiB and never reopens an ended room. omp 18.14 normalizes relay URLs to an origin, so it cannot carry a private path token without an upstream protocol change.

Sharing retains omp's project-before-global endpoint precedence. Before publishing through a relay or browser client other than the default `my.omp.sh` endpoints, main shows both endpoint URLs in a native confirmation dialog. Cancellation leaves the room private. Installer downloads retain GitHub's asset digest and validate supplied SHA256 checksums before renaming the partial file or reporting completion. Each response chunk is written completely, and a zero-progress disk write fails the download. Older assets without a digest retain their existing HTTPS trust checks.

Live sharing in `main/features/collab.ts` observes `onHostState` updates in main, so it follows room
replacement without a mounted dialog or renderer. A share retains its approved relay and browser
endpoints across generations. Room closure clears the obsolete control and view links; the next
resolved host link publishes a replacement bridge, replaces both browser links and marks the link
changed. The remote browser must reconnect through that new link. Explicit Stop sharing or an exited
host disables automatic publication. Concurrent Start sharing calls share one pending request, and
stopping or replacing a host while endpoint consent is pending cancels publication.
Stop sharing unpublishes the bridge without changing omp's room credentials. Publishing that unchanged
room again restores the same control and view URLs, so previously copied links and QR codes work
again. The Invite dialog discloses this while shared and while stopped. Chat content is encrypted;
connection metadata remains visible to the relay.

One Electron `powerSaveBlocker` with `prevent-app-suspension` covers all active shares, including
room replacement and network reconnection. Stopping the last share, host exit or a terminal bridge
failure releases it. It does not keep the display on or override lid-close suspension. The share
state reports sleep prevention to the dialog. `ShareQr` and `qrcode-generator` are imported only by
the lazy Share dialog; generation runs locally and never sends the room key to a QR service. Fixed
QR color tokens preserve black modules and a white quiet zone in either theme.

Executable selection: `main/services/executable.ts` resolves app-selected tools before spawning them. PATH discovery considers fully absolute directories and regular executable files, so an empty or relative PATH entry cannot select a program from the project folder. POSIX checks execute permission. Windows uses case-insensitive environment keys, native `.com` and `.exe` suffixes plus exact extensionless files, and rejects drive-relative and root-relative search paths. Symlinked installations remain supported. The terminal resolves its shell executable separately and passes the user's requested shell command through unchanged. An explicit omp path keeps its normalized absolute identity across version detection and later project commands.

Ownership: `main/omp/elsewhere.ts` reads omp 18.14's machine-global session-id lease under `run/session-owners`, including the shared XDG state root when present. macOS observes the persistent `flock` sidecar's open descriptor; Linux checks the legacy abstract socket registry (omp 18.14 through 19.0.0) and the persistent `F_OFD_SETLK` OFD-locked sidecar (omp 19.0.1 and later) independently so an unreadable `/proc/net/unix` does not mask an active sidecar holder while `free` requires both checks; Windows opens the existing global mutex without creating or waiting on it. Linux and Windows names use pi-natives' two seeded xxh64 hashes of the absolute sidecar path. A missing or unreadable header or lease uses the existing descriptor and terminal-breadcrumb fallback; Windows reports unknown when its mutex check cannot be completed. A header id makes file aliases meet the same lease, but a matching app host id alone never establishes ownership. macOS and Linux exclude an app host only when its PID is the observed holder. omp owns the final write-time decision and creates a continuation if another process claimed the lease meanwhile. omp's public lease CLI and RPC report `held` and `unknown` without identifying the holder, so older omp versions keep using the OS lease checks directly for PID-based own-host attribution. omp 19.5.0 moved session leases from OS locks to its daemon broker and keeps no OS lock for a session. When the installed omp is 19.5.0 or later, the detector first runs `omp session lease --json -- <ids>` for files with a valid header id. A `held` id is reported as `elsewhere` unless a running app host's current session file matches that file (normalized case-insensitively on Windows), because a host that resumed the same id while another process held it writes a sibling file. A free id still runs the OS lease checks above to detect an older omp. An `unknown` id, or a failed or unparseable reply from omp 19.5.0+, also checks OS locks for `elsewhere`, then routes any non-`elsewhere` result to the descriptor and breadcrumb fallback (never accepting `free` from a missing OS lock). omp's probe reports a session as free while its daemon has not started or cannot start, as omp's own resume picker does; in a live omp 19.5.1 check on Linux, the daemon was running before the session wrote its file.

Forks: `main/omp/fork.ts` resolves the current continuation, starts a short-lived RPC process with `--resume`, calls `fork(entryId?)`, then reads that process's new session identity with `get_state`. It waits for confirmed process termination before handing the copy to the renderer, so the snapshot process has released its lease. Shutdown escalates after three seconds and refuses the handoff after five seconds if exit remains unconfirmed. The renderer opens the copied session without typing `/fork`, `/resume` or `/tree` into the source host. The isolated 18.14 fixture tests preserve the live source's bytes and nanosecond mtime for whole-session, user-message and assistant-message forks. The source keeps its original lease. Extensions, tools, skills, rules, context files and title generation are disabled in the snapshot process.

Transcript file references use `fs:resolveRefs` (`main/services/fileRefs.ts`), which resolves exact paths directly and handles exact relative references in two tiers. The primary tier checks reply directories, the chat folder and matching Outputs from that turn; tool bases form the fallback tier when the primary tier finds no target. A primary ambiguity leaves the reference unresolved.
Within each tier, the resolver checks exact candidates before trying a repeated leading folder name, and skips that form when the remaining path contains `..`. On Windows, the resolver splits the reference on backslashes.
For an abbreviated final component containing U+2026, main lists existing candidate parents:
folders named earlier in the reply, latest first, then the chat and output bases, followed by tool
bases, or the single parent of an absolute or home-relative path. The first eligible folder with matches must contain exactly one
matching regular file or folder. Bounded directory handles skip hidden entries and symlinks, discard
oversized or incomplete listings, never recurse and never read file contents. `FILE_REF_LIMITS` caps
folder entries and total directory reads. The renderer retains the abbreviated label and uses the
resolved absolute path for opening, its tooltip and Copy path.

Local Markdown anchors join that same reference pass. Their href is percent-decoded once before
`fs:resolveRefs`, including relative paths and absolute POSIX paths containing spaces. A resolved
anchor retains its authored label and uses the file-chip click handler and originating chat's
Files viewer. HTTP(S) and mail links retain external dispatch. Missing local targets retain their
anchor and external dispatch, which main ignores because the href has no allowed external scheme.
`file:` URLs remain unsupported by the Markdown renderer.

Git review: `features/panes/git-store.ts` shares live `git:status` between the Changes pane and its uncommitted-only badge. Working diffs follow `git:changed`; `commit-history.ts` retains loaded history across clean/dirty views and commit selection, and refreshes it only when status reports a new HEAD. `git:log` accepts a folder, optional `limit` (default 30, maximum 100), `skip`, and a verified hexadecimal `head` snapshot, returning history with full and short SHAs, subjects, bodies, author names, ISO author dates and first-parent change totals. Every renderer page requests 30 commits against the same immutable SHA, so a commit between requests cannot shift the page boundary. A new HEAD refreshes the previously loaded window through bounded pages; unchanged-HEAD file events reuse existing rows without recomputing statistics. Main uses NUL-framed metadata plus `--shortstat`, preserving separators in commit messages; an unborn HEAD returns an empty list. `git:diff` retains its work-tree behavior unless `commit` is supplied. Main accepts 7-64 hexadecimal characters and verifies the object as a commit with `rev-parse --verify --end-of-options`, supporting SHA-1, SHA-256 and detached HEAD. It compares the commit with its first parent or the repository's empty tree. Historical diffs reuse `GitDiff` and the renderer's existing file viewer, with Discard, comments and Review code unavailable. Commit metadata wraps in a bounded scrolling region while Back remains visible. Initial line tokenization and emphasis use only the displayed line budget; Show all lines expands that budget.


The renderer builds completed-turn file summaries in `features/panes/turns.ts` from `fileEdits` and `editTotals` in `features/panes/derive.ts`. A successful `write` counts only when its result reports `resolvedPath` or its original path is not a URL, and `touchesNoFiles` results are excluded. This lets file-backed internal URLs count when omp identifies their local path, while config changes, peer messages, remote SSH writes and conflict writes without a resolved path do not count as changed files. `chatOutputs` uses resolved local paths for file-backed writes and ignores URL-only or file-free writes. Older results that name a plain local path remain supported.

## Source layout
```
src/
  shared/        IPC contract types shared by main, preload and renderer
  main/          Electron main: app lifecycle, windows, menu, quit guard, services
    omp/         locator, session host, relay, CLI wrappers, config files, sessions index
  preload/       contextBridge API
  renderer/src/  React app
    collab/      vendored omp collab guest client + wire contracts (MIT, see NOTICE)
    tool-render/ tool call renderers (friendly summary + details)
    shell/       window frame: title bar, sidebar, floating side panel, status bar
    chat/        session header, transcript, composer, tool summaries and turn summaries
    features/    panes, pages (Settings, Usage & limits, Help, project pages) and other features
    registry/    feature registries and lazy component loaders for commands, pages, panes, sheets and status items
    state/       app store, session controllers, navigation, dock visibility and leave guard
    ui/          component library, including PageFrame, menus, motion and page navigation slots
    i18n/        locale files
    theme/       design tokens (light default, dark, ink chrome regions)
```

Tool details: `tool-render/tools/eval.tsx` replaces exact, ordered output spans from `details.cells[].views` with tables, lazy JSON field trees or the shared Markdown renderer. Views absent from truncated output keep no separate preview. The Submit Result renderer uses accepted `details.data` and `details.type` when available and retains the submitted fields with omp's rejection text on failure. Live tool cards pass structured partial results to their renderer while the explicit running state remains authoritative. MCP progress comes from `details.progress` or eval `statusEvents` with `op: "mcp_progress"`; counters without totals are never treated as percentages. Read-card paths separate jq query selectors from the file reference and preserve percent-decoded `+` operators. Read-card line selectors follow omp's grammar. From omp 18.19.0 that grammar also accepts a colon as the range dash inside a comma list (`a.ts:20:40,85:100` reads lines 20-40 and 85-100). Browser cards read omp 18.19.0's string `app` (a keyword, CDP endpoint or executable path) and top-level `target`, and still read the older `app` object. GitHub run-watch cards show omp 18.19.0's per-job step progress, with the ordered steps in a disclosure that starts closed; a job without `steps` keeps its single row. `tool-render/tools/gitlab.tsx` renders GitLab (`omp 19.3.0+`) merge request checkouts, searches and CI pipeline watch views across stages, allowed-to-fail jobs and failed job logs. Task cards show each `steps` spawn (`task.steps`) as numbered stages. Job and wait cards (`tool-render/tools/job.tsx`) show omp 19.4.7's running-job `retry` attempt count, backoff duration and truncated error text.

LSP details use omp's `request`, `action`, `serverName` and `success` fields when available. omp 18.15-18.17 supplies locations and diagnostics as formatted text, so `tool-render/tools/lsp-result.ts` parses its numbered source context and grouped diagnostic files without querying servers or reading files separately. Location headers take precedence over diagnostic-looking source lines. Counts cover all parsed rows and files; server failures, unverified files, partial failures and unparsed output remain visible. Result rows page in groups of 24. Web search details retain successful output and sources, then list `details.failures` in omp's provider order with each reason and optional HTTP status.

Settled bash output recovery: `chat/transcript/savedBashOutput.ts` recognizes omp's exact collab content-elision markers, ignoring trace-only shrinking and output length. `TranscriptBody` provides the current physical session file and host-generation identity; helper focus supplies its own registered file. Automatic requests and outcomes are retained by exact file, generation and toolCallId across card remounts, with at most 128 entries and 8 MiB of serialized content. Pending requests are shared, explicit manual retries can upgrade them, and stale replies cannot replace newer outcomes. The main reader serializes scans globally and coalesces queued same-file requests into batches of at most 16 calls, with at most 128 queued requests. It validates inferred or currently reported project-session directories and registered helper paths, verifies the session header and opened file identity, and returns content without details or trace. Reads are limited to 64 MiB of session data and 16 MiB per JSONL line; response content is limited to 256 KiB automatically and 1 MiB after an explicit request. Unavailable or oversized reads retain the existing output and expose Load saved output in the expanded card.

A settled tool call with no result uses the existing neutral status mark and a result-unavailable summary. Running calls retain precedence, and a result received later supplies its success or failure state. Canonical collab omission notices remain visible; absence alone does not trigger saved-output recovery.

Saved-output authorization uses the shared filesystem-only sessions root described below and never starts omp to resolve it. It additionally reads current main-owned hosted session files and opened saved-chat followers. Each reported primary file permits its containing project-session directory, with only direct session filenames allowed there; registered helper files keep their separate validation. These reports are read from existing host and follower registries rather than cached. A request cannot authorize its own path, and removing the final report for a directory revokes that additional authority. Files under the inferred sessions root remain readable without a host or follower.

Saved-output containment compares the canonical configured session root with the canonical requested file before checking the project/file shape. Ancestor aliases such as `/tmp` and `/private/tmp` can therefore identify the same physical session. Project buckets and transcript files still reject symbolic links, and the configured root mapping, canonical destination and opened file identity are revalidated after reading.

Live bash visualization uses `shared/tsp/shell.ts` to validate omp's canonical presentation and match a shell child to its containing `omp.tool.bash` tool/card key. The main transcript provides host id, generation and protocol epoch through `LiveShellProvider`; saved and helper transcripts omit that live scope. `ToolCard` retains C28's saved-output recovery and extends its renderer host through `useShellCommandHost`, replacing only the command pane. Collab continues to supply ordinary output, images, minimizer attribution and the outer result state. Pseudo is omp's default, while Raw, display layers, selection, split and retained-history replay send the canonical `shell-viz` action vocabulary. In omp 19.1, `shell` nodes in live bash cards and the Jobs sheet support step mode (`steps: true`), focused step highlighting (`focus`), and pinned step output (`output`/`outputFor` under `LiveShellContent.tsx`); `ShellView` hides Details in step mode, keeps Replay on live bash cards, hides Replay on Jobs step shells (`allowReplay={false}`), and navigates unique step keys (`executionNode ?? node`), while `assertShellEvent` restricts Jobs step-mode shells to `select:`, `view:`, `layer:`, `expand:` and `split`.

`TspSession` validates shell actions against the current target, visible ancestry, node lifetime and bounded presentation at the serialized writer. Unknown values, stale or replaced nodes and wrong targets fail before writing. Main snapshots replace malformed or oversized shell props with same-id unavailable markers before renderer IPC, preserving ordinary output siblings and later valid-update recovery. Presentations are bounded to 2 MiB JSON, 50,000 segments, 1,024 segments per row, 64 KiB row text and 16 KiB per value. Indexes and validation results are cached by immutable document/presentation identity.

The command viewer and its text namespace load lazily. Exact availability and active presentation claims remain scoped to a shell node; unmatched descendants stay inspectable in the generic screen. Call-specific selectors keep presentation revisions below the outer card. Command pages default to 12 preview rows and mount at most 200 rows across split panes; Details pages mount at most 50 entries. Suspended viewers retain measured height, including during saved-handle restoration. The TSP path launches no restoration process. File-backed results and classic active/background collab traces use one isolated, bounded native presentation process per window. Snapshot replacement preserves replay by event sequence and rejects obsolete source revisions. A refusal affects its own handle, while process loss fails closed; cancellation can restart the isolated worker without invalidating healthy sibling cards. Idle native state releases while the visible frame and source remain available for an explicit action. `BASH-VISUALIZATION.md` records the remaining installed-runtime and browser acceptance gates.

omp 18.18 execution context remains separate from the chat's setting scope. The exact saved-result reader and observed collab selector retain per-result `cwd` and `cdSeparator`; the isolated service returns the execution folder with its frame while reading the visualization setting for the chat's folder. Live cards use the shell node's reported folder and result separator. The command pane draws that leading `cd` above the canonical rows, and Copy command still uses the original arguments. The lazy `RunByteValues` disclosure visits only declared `ShellTraceBytes` fields, without inspecting syntax archives. It decodes valid UTF-8 and escapes invalid bytes beside the unchanged native presentation, with 25 valid values per page and 4,096 inspected bytes per value. Each page has a 50,000-field/container and 1 MiB prefix-byte inspection budget; limits and uninspected tails remain explicit. Closed disclosures perform no trace-field traversal. Its copy distinguishes recorded values from replay state.

Visualization teardown is part of the approved app shutdown coordinator. `stopShellVisualizations()` immediately rejects new inspection requests, detaches window listeners and awaits active and already-closing services with a six-second deadline. Cleanup aggregation waits every predecessor/current close before propagating failures. Unconfirmed cleanup returns false and is warned before quit; it is not reported as success. A failed process-ownership barrier blocks replacement workers. On Windows, one compiler-free PowerShell monitor per active window-worker creates native API stubs with Reflection.Emit and launches omp atomically into an unnamed, non-inheritable kill-on-close Job Object. It is shared by up to four trace handles, not by the whole app. Native membership queries and retained process handles identify every sampled member. The watchdog applies 1024 MiB to all native job members and a separate 160 MiB threshold to the monitor; either breach stops both. Their combined 1184 MiB threshold multiplies across windows and permits sampling/termination overshoot. Missing monitor measurements fail closed. Sampling reuses that process rather than launching CIM queries. Cleanup requires an empty-job acknowledgement within 200 ms and the retained monitor process's exit within the same 250 ms close window, so an early acknowledgement leaves the monitor more of that window to exit. Before start authorization, cancellation can stop the monitor directly because no target or compiler exists. Missing confirmation preserves the private root and ownership barrier. Native Windows runtime verification remains a release gate.

Windows samples use the full existing one-second response budget, including the first cold sample. The former extra 80 ms script cutoff could reject a cold operation inside that budget. Fixed error phase/code fields identify deadline failures without raw exception text. Optional, bounded helper/member RSS diagnostics must sum to the complete measured total before Node separates the job and monitor charges; diagnostic omission for larger jobs never omits a member's charge. The VM fixture keeps a comparable zero-pressure baseline through a launcher -> one Node sentinel -> omp chain, while retaining nested-process identity and whole-job shutdown coverage. Its independent verifier can recover a failed metadata/memory query only by confirming exit through the same retained handle within the original 250 ms termination deadline. Live access denial and identity mismatch still fail. Heartbeat evidence correlates synchronous work, GC and event-loop delays without treating overlap as proof of cause.

The Windows gate separately measures parent responsiveness. Its bounded async-hook callback records identify resource kinds without retaining resource objects or protocol contents; main-thread CPU and monotonic wall time remain distinct. An isolated fixture-only Node thread streams the two preflight hashes and records an independent timer/CPU baseline while production startup runs. It has no inherited environment or execution arguments. Diagnostic overhead stays inside the unchanged 100 ms parent-heartbeat check. Callback overlap, low CPU and simultaneous cross-thread delays each remain observations rather than a claimed scheduling cause.

Independent gate RSS snapshots and production polls occur at different instants. Their diagnostic comparison permits 64 KiB per independently pinned process and records explicit capture windows; complete per-frame sums and the production 1024/160 MiB watchdogs retain exact bytes. Failure-finally passes the same original close-start plus 250 ms absolute deadline used by normal retained-handle verification. Later snapshots cannot restart that budget, and a live denial still fails.

`ui/Page.tsx` owns the page-navigation slot store. `PageFrame` portals Back into the slot rendered by `shell/Sidebar.tsx`; pages with section navigation, including Settings, portal the rail there and set nav mode, which hides the chat lists while keeping them mounted. Pages with Back only use back mode and keep the lists visible. With the sidebar hidden, Back and the rail render inline. Page and section focus moves to the title after lazy content mounts unless the reader moves focus first.

Transcript scrolling: `ui/motion.tsx` owns the shared `useScrollFollow` hook. Content and viewport resizes schedule one eased follow while the view is pinned. Browser anchoring can lower `scrollTop` when a helper card shrinks above the view, while appended entries already leave space below it; the resulting scroll event can arrive before or after the resize observer. The hook measures a retained content anchor's offset and viewport clamping to attribute layout movement before reading scroll direction. Unexplained upward movement, including browser find and focus navigation, releases the pin. Upward wheel, keyboard and touch input stop following before the browser scrolls; editing controls keep their own keys. Scrollbar gestures suspend following through mouseup, where the final position is reconciled before the gesture ends. App navigation calls `releaseScrollFollow` before scrolling to a question card. The scroll ledger still accounts for writes and reported transcript-window shifts. A scrolled-up view retains the new-activity action until the reader returns near the bottom or chooses the jump.

omp notices: `chat/transcript/notices.ts` parses displayed `custom_message` entries into typed notices (background jobs, IRC messages, process exits, advisor notes, skill use, other). It reads omp's structured `details` first and strips omp's wrapper markup only as a fallback, caching the result per entry. `chat/transcript/NoticeRow.tsx` renders them in main and helper transcripts, and `features/session-tools/tree.ts` uses `noticeSummary` for the session tree.

User executions: the collab wire union includes omp's `bashExecution` and `pythonExecution` messages. `chat/transcript/RunRow.tsx` presents their source as user-entered code, their result as the shared tool-style disclosure and their entry time through `TranscriptTime`. omp 18.15.0's shell and Python runners defer results completed while streaming; `AgentSession.prompt` flushes those results before a later prompt, and collab broadcasts them from `SessionManager.onEntryAppended`. Classic receives the persisted result at that boundary. TSP additionally publishes these components through `nativeTail` in the main document, including the deferred interval.

`chat/transcript/localRuns.ts` projects only current-generation data-first `omp.bash` and `omp.eval` nodes, outside replicated assistant subtrees. It matches saved occurrences by execution kind, source, exclusion flag, normalized output and outcome, consuming each saved occurrence once so repeated commands remain distinct. `NativeRunRows.tsx` retains the semantic result body and uses host/epoch/surface/node presentation claims. A saved replacement holds that claim only while its entry belongs to the rendered transcript window. The visibility provider, document visibility and covering omp screen release presentation ownership, leaving the generic screen available. Native run frames report elapsed time rather than wall-clock timestamps, so the shared timestamp appears only after an entry supplies one.

The generic main projection preserves `omp.tool.*` command and output children beneath user-run roots. Those child roles are reused execution details; treating them as replicated assistant calls would remove the fallback's readable source and result when a native claim is released.

Collab can append a result before the next native paint changes its row from Running. The transcript retains a committed occurrence ledger scoped to the host, generation and protocol epoch, with exact surface/node assignments. Entries already present when an unmatched node is observed running cannot replace that occurrence after it finishes. Established saved-entry assignments stay reserved when native nodes reorder or disappear, preventing another node from taking an earlier result. New assignments require a unique match in both directions; ambiguous results remain visible as native rows. A newly appended result can replace its running node before the final paint, and later document revisions retain that assignment.

Narration: `ThinkingContent.narration` is optional because ordinary thinking blocks carry no narration flag, including in saved chats. `replyText` in `chat/transcript/turns.ts` classifies flagged thinking as reply text for Markdown, file links, pacing, tool-group boundaries, helper conversations, the live activity label and completed-reply announcements. Unmarked thinking keeps its existing disclosure. omp 18.14's collab serializer preserves the complete message shape, so the flag survives replication.

Interim replies: `chat/friendly.ts` classifies `write` calls to `out://` and reads `details.replies` from foreground tool frames and saved results. `replyText` presents write content as assistant prose while its arguments grow. The shared transcript presents shell replies outside command disclosures, includes both transports in reply playout and file-reference resolution, and leaves reply writes out of step groups, their counts and completed-turn file summaries. Helper conversations use that same renderer. `AnnouncementTracker` announces complete write replies and each new foreground reply once; repeated frames, saved copies, loaded history and reconnect snapshots stay silent. Main's file-reference resolver and tool context targets refuse `out://` destinations. omp 18.14's `serializeReplicatedEvent` preserves partial `arguments.content`, and the collab guest keeps the cumulative message unchanged.


Model fallbacks: `collab/lib/modelFallback.ts` reads the displayed branch's `model_change.resolvedModelIsFallback === true`. omp 18.13.3's `session-manager.appendModelChange` writes that flag for retry-chain and usage-preflight changes. The `fallback` role alone is insufficient because omp also uses it when returning to the primary model. Manual choices, missing flags, account rotation and nearby limit errors do not establish a fallback. `chat/transcript/ModelFallbackNotice.tsx` shows the warning at the entry, and the composer derives its marker from the latest choice, keeping the original model through a fallback chain. A manual choice or primary restoration clears it. Live collab state supplies the selected model; saved entries supply it without a running omp.

omp's retry controller persists `retryRecovery` on failed assistant messages. When the first assistant message after a flagged change explicitly records `recovery: "model"` and its `supersededBy` provider/model matches the destination, the warning quotes that error and uses its source model. Other nearby errors remain separate. The quoted error retains any reset or retry information as historical text; the app computes no reset countdown. Provider-reported assistant content of type `fallback`, with `from.model` and `to.model`, gets its own warning within the reply. The composer shows that response's serving model until a later ordinary response or model choice replaces it.

The composer returns selected and displayed identities separately. `ModelList` compares against the selected identity, so a provider fallback displayed as the serving model can still be chosen explicitly. A provider fallback is displayed only while its source identity matches live selection. Retry-chain tracking distinguishes an unknown original from a chain that has not started.

`session-tools/modelTree.ts` derives the shared model menu's provider, family and version hierarchy from the available catalog. Its bounded Claude, GPT and Gemini naming rules require compatible identifiers, numeric versions and display names; unknown/custom names and singleton families remain direct model leaves. Only the OpenRouter host normalizes known upstream id namespaces, following omp's v18.15.0 bundled catalog. Host providers and catalog selectors are never rewritten. Aliases, dated snapshots and context-window variants remain separate leaves. Settings' role selector keeps its existing layout.

The shared `ModelList` in chat, Home and the advisor editor uses a combobox controlling a nested ARIA tree. It opens the selected identity's ancestors, searches provider/name/id across all descendants, and expands matching paths. Navigation tracks stable node keys rather than filtered indices; changing the query resets navigation and search-only disclosure, preserving the unfiltered disclosure state for clearing search. Collapsing a branch moves the active descendant to that branch. Home/End reach the first/last visible row. Only an explicit leaf applies a model. Group activation expands versions without choosing a default, and asynchronous switching retains its confirmation/refusal path. Completion uses the latest callback and does not run after the picker unmounts.

`chat/transcript/announcements.ts` tracks new fallback entries and provider blocks for `ReplyAnnouncer`, the existing polite live channel. The initial snapshot and the first snapshot after reconnect are silent. Provider blocks use response timestamp, block position and source/destination for deduplication across streaming and saved messages. New fallbacks and the latest reply received together share one announcement. The transcript remains `aria-live="off"`.

The installed omp's `retry_fallback_applied` session event includes `from`, `to`, `role` and `reason`, and the TUI prints its warning. However, 18.13.3's collab host event allowlist excludes that event, and `model_change` saves no reason. Consequently a live warning can name the fallback without explaining why, including a preflight quota switch with no failed request. The wrapper does not read provider APIs, classify a manual switch by timing, or invent a usage-limit cause. An omp improvement would replicate this existing event and persist its source, reason and optional structured reset time on the model-change entry. Existing unopened-result and notification rules remain tied to turn completion and questions.


Helper views: `features/panes/helperFocus.ts` holds each chat's focused helper and its return-focus target. Tasks, pinned helpers and transcript cards open the lazy `HelperFocusView` in that chat column. `TranscriptBody` accepts entries and presentation state without a session controller, sharing tool cards, thinking, notices, windowing and file links with the main transcript. `helperTranscript.ts` classifies only helper user entries into assignment, step prompts, IRC messages, harness notices and plain prompts. A step prompt (`task.steps`, omp 18.19.0) shows each `Step N of M` with its text, and omp's closing instruction to the helper is dropped, as the assignment preamble is. Recognition is strict: the first step, the number of steps and the closing line must match the prompt omp sends at that point (at most four prompts per helper), and a grouped prompt whose step text repeats a later step heading is ambiguous. Such messages keep their existing presentation as the assignment or a plain prompt. `helperConversation.ts` keeps a controller-scoped conversation and message queue after its view closes. Its raw controller subscription remains active while React snapshots pause in a hidden window.

Helper file following: `sessions:helperFile` resolves omp's `<parent stem>/<qualified helper id>.jsonl` convention, including nested companion folders. It rejects symbolic links at the helper directory, every nested directory and the transcript file, then registers the canonical file beneath the canonical helper root. `SessionTail` receives a validation callback for registered helper files. On every reopen, it checks containment and symlink components and compares the opened handle's device and inode with the permitted file before reading bytes, so replacing a file or nested folder with a symlink does not disclose its target. `state/sessionFiles.ts` shares cached history and reference-counted subscriptions between saved-chat controllers and helper conversations. Main's follower sends the initial reset and complete appended JSONL records; a second reader receives existing history without racing an independent read. A failed read remains visible with Try again.

If the deferred saved-chat reader import fails, the controller clears that attempt's sentinel while retaining its read-only state and ownership. Try following again retries the reader without starting omp or relaxing ownership. A close during import cancels the attempt before any subscription attaches. A later ownership check can also retry after a rejected import.

Helper messaging: omp 18.16's collab `agent-cmd chat` calls `ensureLive(id)` and `session.prompt(text, { streamingBehavior: "steer" })`; it has no conditional idle-only or follow-up option. `IrcBus.send` can consume an active waiter or inject a prompt. The inspected `agent://` protocol handler supplies read-only output resolution, and RPC's `follow_up` applies to its own session rather than a helper id. These interfaces provide no atomic helper-id idle-only delivery. The app therefore holds messages until the latest writable guest reports registry idle or parked, with no running progress or lifecycle and no aborted lifecycle. It checks the same state, operation identity and disposal again after encryption, immediately before the socket write. Aborted or ended helpers are refused rather than revived.

Preparation remains cancellable. Only the socket's post-write callback marks a message dispatched; running or completed turns observed during preparation cannot acknowledge it. Completion evidence is considered only after dispatch, with its lifecycle baseline captured at the final pre-write check. Only one message is dispatched until its helper turn finishes. The app never buffers or automatically replays across reconnect or a changed host generation. A failed or unconfirmed delivery stays visible for explicit retry; this is not an exactly-once guarantee.

An ended collab guest invalidates retained helper running and messaging authority across Tasks,
transcript cards, pinned rows and counts. An ordinary reconnect preserves that authority while
the guest expects to return. Queued helper messages fail visibly on terminal connection loss.
After a generation changes, the conversation retains its controller subscription but releases its
old file watcher and invalidates pending delivery. It rebinds only to the replacement client's own
completed live snapshot for the same parent session and file, with the same helper id confirmed
running or reported by that room's lifecycle stream. A parked transcript alone is insufficient:
helpers omitted from recovery remain ended. Rebinding follows the helper file again and preserves
the draft. Old queue rows remain failed and selectable, cannot be retried into the new binding and
do not block new messages; reopening the same conversation retains those rows.
A restored helper that finishes before the replacement guest joins can remain ended when its
welcome contains only parked state, because omp does not replay missed lifecycle frames. The app
does not interpret that absence as failure or as proof that recovery skipped the helper. omp still
delivers its result to the parent through its normal restored-job mechanism.
Helper Stop uses the connected writable
socket path, never buffers across reconnect, and reports rejected delivery through the existing
session-action error toast.

There remains an upstream race: a helper can start working or become aborted after the final local check but before omp handles the command. omp can then steer the newly running helper or revive the newly aborted helper. The app cannot make these two processes' checks atomic; the collab protocol would need a conditional idle-only command to remove this race. File watchers and cached helper history are released when focus closes; the independent message driver continues until its parent chat closes.

Helper activity: `derive.ts` holds `stripAssignmentPreamble` and `activityOf`, shared by Tasks and task cards. The helper's stage takes precedence over tool intents, and its completion estimate remains labelled. The visible Tasks pane still fetches helper files over collab through `helperJobs.ts` to derive background jobs, including folded helpers; branches with running jobs remain visible. The fold retains its hidden count while expanded. A terminal transcript error stops that reader and shows Background jobs unavailable; transient null responses remain retryable. Child jobs have no Stop control. Task rows use the neutral stopped mark when appropriate.

Helper definitions: `main/features/agents/parse.ts` follows omp 18.11's declaration rules. Only absent or null `tools` selects defaults; an empty or malformed value selects an empty built-in allowlist, with a warning for malformed declarations. The parser normalizes declared tools without adding `yield`, and preserves explicit `yield`, `structured` and `output` through reads, form edits and Duplicate. The editor's simple **Return structured results** switch changes only `structured`; output schemas remain unchanged. This avoids introducing a schema editor for an opaque omp-owned format. omp can add support tools and extension tools independently of the built-in allowlist.

Project discovery: `main/omp/project-discovery.ts` shares omp's home and temporary-root ceilings between helper discovery and the skills registry walk. Walks stop before home, `os.tmpdir()`, and, on POSIX, `/tmp` and `/var/tmp`, without inspecting their ancestors. Nested project folders remain eligible. A chat directly at a ceiling has no project helper destination or skills registry destination, and project creation/install choices are disabled with an explanation. Main also refuses those writes. Skill diagnostics omit ceiling-level project roots while retaining user roots and explicitly configured skill directories.

Running work: `ompRunning` in `derive.ts` says whether an omp process may still run the chat's helpers and jobs: this tab's omp starting, live or reconnecting, or another process during a read-only follow whose ownership is elsewhere or unknown. A follow that found the file free does not count, because the tab stays read-only until Continue here while no other process writes it. Unless progress or lifecycle reports a different outcome, `helpersOf` maps a helper omp keeps after its turn (registry `idle` or `parked`) to `done` with `messageable` set, so it shows Done and its conversation still accepts messages; one conversation entry appears when `hasTranscript` or `messageable` is true. It lists running helpers first and finished ones newest first, and `foldHelpers` picks the ones the Tasks pane shows before "Show earlier helpers". `transcriptHelperStates` reads each helper's last recorded state from task results, `job` and `wait` results and async-result deliveries, and marks work still running at an omp `session_exit` entry as stopped; `settleHelper` turns a working helper into stopped and clears `messageable` when omp is not running. `backgroundJobs(entries, ompLive, activeTools?)` applies the same rule to background jobs and returns each job's command, the intent from its call (omp records it on the tool call, and the model sends it as the `i` argument), its start time, omp's reported run time from a delivery or job snapshot, and the exit code from omp's closing "Command exited with code N" line, running jobs first. A delivery after a poll has settled a job keeps the poll's outcome and adds the final output, run time and exit code. `commandSummary` picks the first top-level step of a command that does something, using a small shell scanner that respects quotes, substitutions and here-documents and falls back to the first line when the quoting does not parse; job rows in the Tasks pane and job notices in the chat use it. `SessionHeader.tsx`, `TasksPane.tsx` and `Transcript.tsx` all pass `ompRunning(view)`, so the header chip, the Tasks pane and the transcript's task rows and helper cards agree.

Late background output: the collab client retains ended tool-call ids, including ids from saved results and terminal reconciliation. Later updates enter `backgroundTools` instead of `activeTools`, so they cannot restore a foreground working indicator. `backgroundJobs` reads both maps and uses `partialResult.details.async.state`; a saved settled poll or delivery takes precedence over an older live frame. The Tasks pane, its badge and the header chip share this derivation. Cancelled bash badges use the neutral treatment.

Job controls and widgets: the Tasks pane sends Stop and Stop all through `sendSlashCommand` with Send now, so omp handles `/jobs kill <id>` and `/jobs kill all` while a turn is busy. A job's folder comes from its bash call or session header. `jobWidgets.ts` reads the rendered widget snapshot retained in job/wait results and updates, and `JobWidget.tsx` renders its headline, stage, meters, values, status grid and text. Spark and bar blocks use the shared full `Chart`, with every sample and target preserved. The chart-data disclosure includes target labels and numeric values, and trend arrows retain Up or Down text for screen readers.

Job purposes and captions: `job` and `wait` rows prefer omp's `intent` over the command label, with the command as secondary text. `backgroundJobs` retains that purpose for bash and eval jobs first seen in a saved report or live partial result, including eval's automatic background frames and delivery-only results. The private extension reads `ctx.getAsyncJobSnapshot()` on its existing tick and sends only running jobs' ids, intents and captions, capped at 100 jobs and 24,000 encoded characters. It neither requests captions nor starts widget model calls; captions follow omp's `async.widgets` setting. The bridge issues a metadata epoch through its existing request poll and rotates it on teardown and before a new host generation. Obsolete snapshots cannot restore jobs or replace the current location. The Tasks pane reads this metadata once on mount and follows native change events, displaying a matching running job's caption in muted text. It accepts only metadata stamped for its live host generation and session; ignored old events cannot suppress the initial read.

Background waits: the collab host forwards `agent_end.awaitingAsyncWork` without removing the field. `GuestClient` retains it separately from foreground `working`; an idle state frame does not clear the wait. `SessionController` keeps the request working across that wait, so the sidebar stays active, the queue stays held and no finished notification or unopened-result mark appears until the wait ends. The chat header and working row say Waiting for background jobs, and Stop waiting sends collab's abort. A new run, a terminal settle or an abort clears the flag. While waiting, the controller requests fresh owner-scoped SDK samples through the private native bridge, including running jobs and queued or in-flight result deliveries. It clears the wait when omp is idle with neither background work nor queued messages, releasing the app queue after cancellation or quiet completion. Checks are scoped to the host generation and wait revision; cached job metadata and late results cannot end a later wait. Missing SDK data retains the wait. omp's welcome/state snapshot has no equivalent field, so reconnect cannot recover a wait that started before the guest joined.

Foreground completion: the collab wire retains `agent_end.isTerminal`, `willContinue` and `yielded`. `GuestClient` keeps a nonterminal end (`isTerminal === false` or `willContinue === true`) working across idle state frames, unless `awaitingAsyncWork` selects the separate background wait. A terminal end settles after 1.5 seconds without foreground activity. A state-only idle requires a fresh host observation after that interval, either another collab idle sample or an owner-scoped SDK sample requested by `SessionController`. Earlier samples cannot confirm completion or restart the interval. Silence alone cannot confirm completion. Assistant activity, a new run, streaming state or foreground tool activity cancels the candidate and invalidates outstanding SDK checks. Streaming state also recovers a missed continuation start. Active tools prevent a state sample from ending the run. Reconnect confirmation starts only after the snapshot becomes live, and Stop retains working until host evidence confirms idle. `SessionController` receives the resulting working-to-idle transition before it releases queued work or emits `finished`, which drives notifications and unopened-result marks. Fresh owner-scoped SDK confirmation can still settle an async wait immediately.

omp 18.16's collab host subscribes to its own session events. Its event filter forwards `agent_end` without removing continuation fields; helper completion uses separate agent-registry and task-bus frames. State frames sample `session.isStreaming` when the host's 100 ms coalescer fires, with a two-second interval during a run. `session.isStreaming` includes both the agent loop and admitted session work, including tool execution. The reported 2026-11-05 premature completion has no captured originating collab frame, so that frame remains unconfirmed. Isolated probes completed in-process task and astra-type helpers while the parent waited in `wait` and while it ran bash. The wait result reported direct delivery, and later results arrived through async-result messages. Neither probe reproduced the premature completion: state stayed streaming until the parent's terminal end. Complete collab frames are retained in `collab/lib/fixtures/completion-{wait,bash}.jsonl`; `state/completion.test.ts` replays their timing through the production client and controller to check queue delivery.

The exact Astra-definition probe copied the owner's agent declaration and prompt with only its
model changed to the local fixture. Its `completion-astra.jsonl` recording also retained streaming
through the helper's direct delivery to `wait`. omp's `sdk.ts` selects registry kind `sub` from task
depth or the parent task prefix, independently of the agent's name or prompt. The separate watchdog
advisor agents retain their own streaming state; their subscriber records assistant message ends
for usage and transcripts, while idle reports `advisor_yielded`. Saved `__advisor` transcripts are
registered as read-only `advisor` references. The probes did not confirm cross-session end forwarding.

Durations: `fmtDuration` in `collab/lib/format.ts` formats job notice rows (`NoticeRow.tsx`), background job tool rows (`tool-render/tools/job.tsx`) and helper cards (`task.tsx`). `parseOmpDuration` in `notices.ts` reads omp's compact duration text from a task result ("2m41s") when omp gives no millisecond value.

Approval settings: `config:approval` offers the four known omp 18.14 modes without capability probing. A recognized mode has its typed value; an unknown value has `mode: null` and is retained in `rawMode`, without rewriting config or substituting a permission policy. `config:approval:forget` invokes only `/forget-approvals` in a short-lived no-session RPC process and requires `command_output` plus `agentInvoked: false`. The command clears omp's persisted file and folder grants for all projects; another process's in-memory session grants remain until that process restarts. The Permissions page edits restricted-folder arrays in the selected scope and writes `computer.control` as one literal policy key.

Configuration layers: `main/features/config.ts` reads the global and project layers through `omp config list --scope global|project --json`. These reads include omp's project settings sources and retain raw path-scoped values; YAML remains only the comment-preserving write path. `parseConfigLayer` rebuilds the dotted registry paths while preserving record keys and withholding credentials.

Manual-only skills: the lazy Skills tab reads `skills.manualSkills` from the existing `config:list` registry snapshot and writes its all-projects list through `config:set`. The setting's presence gates the editor without a version check. Saving or resetting this key broadcasts the existing `config:changed` event, refreshing the listing and invalidating composer command caches. While mounted, the listing watches both global settings and the displayed project's config, reloading for changes to either and releasing its watcher references on unmount or folder changes. `SkillEntry.hidden` remains a direct projection of `omp skill list --json`'s `hide`, including frontmatter and omp's pattern matches. The renderer never matches these globs itself.

Model fallbacks: Models & roles reads `retry.fallbackChains` and the three behavior settings from the existing `omp config list --json` snapshot, including its global and project layers. Editors and dirty comparisons use the selected target layer; inherited or overriding effective chains remain visible in a separate read-only notice. Behavior controls show the selected layer's own or inherited value and identify any different effective value. `config:roles` also includes custom role keys that appear only in fallback chains. `config:roles:fallbacks` writes one role entry through the serialized, comment-preserving YAML transaction in the selected scope, defaulting to `modelRoleStorage` for callers that omit scope. Project config supports chains independently of that role-storage preference. The handler never copies the effective record into a file, so model-keyed chains, other scopes, malformed sibling entries and comments remain unchanged. Empty edits remove the key, matching omp's model hub; a null edit writes an explicit empty chain for any role, suppressing Default inheritance for chat roles or built-in fallback order for model-kind roles. Malformed parent mappings refuse writes. The renderer preserves unresolved selectors and malformed chains read-only, and stores a bare selector for inherited thinking or a suffixed selector for explicit effort. Existing `:auto` suffixes are preserved; new Auto picks remain absent, matching omp's model hub because retry fallback application treats Auto as inheritance. The behavior controls use `config:set` for `retry.modelFallback`, `retry.fallbackOn` and `retry.fallbackRevertPolicy`, filtering choices by omp's enum metadata. Web-role filtering shares the existing catalog limitation: omp's model JSON omits `webSearch`, so the wrapper cannot distinguish grounded-chat-capable models from other chat models and does not claim exact Web eligibility.

Model compaction: Models & roles requests window metadata explicitly. Main lists omp's models under two private, temporary config overlays, with `extendedContext` off and on and model thresholds disabled, so omp resolves standard and extended windows without catalog heuristics or changes to the owner's config. Ordinary model-list callers make no extra policy reads. Both catalogs and their enriched result share the existing config-invalidated cache. The renderer mirrors omp 18.14's base, fixed, percentage and reserve calculation for previews and confirms larger windows before writing the selected scope's model threshold entry. A plan records whether it applies only after per-model limits are enabled, so the preview, confirmation and pricing warning identify that future behavior.

Project instructions: `project:instructions` reads `contextFiles.extra` through omp, adds those project-root filenames alongside the built-in candidates and marks their content additive. The write handler re-reads the configured allowlist before editing, so a removed filename or arbitrary path is refused. The Instructions page can add filenames to this project's config while retaining inherited names and uses its existing editor and leave guard for the additional files. `shared/instructionFiles.ts` supplies the filename rules to its inline form validation and the main-process candidate validator; `config:set` validates `contextFiles.extra` before invoking the config writer.

## Renderer loading and packaging

`src/renderer/src/registry/lazy.tsx` wraps dynamic imports for pages, Settings sections, views and sheets. Feature entry points register lazy components; registry slots render these chunks on demand. Idle preloading and explicit `preload()` calls load components before they are opened when possible. Usage, Settings sections, xterm, KaTeX and other heavier features have separate chunks. In the v0.5.0 build, the uncompressed initial renderer entry chunk is approximately 1.56 MB, xterm approximately 331 KB and KaTeX approximately 262 KB. These figures are uncompressed build-output sizes of individual chunks.

Each lazy view always reads its cached loading promise through React's `use()`. When loading completes, the promise records React's fulfilled status and component value so idle-preloaded views render synchronously without a loading fallback. A failed load clears the cached promise and throws `LoadError`, preserving the existing retry boundary.

Every side panel pane (Changes, Files, Preview, Outputs, Tasks, Plan, Terminal and the TSP side chat) loads from its own chunk, on demand or during idle preloading, while the badges (`features/panes/badges.tsx`) load with the app so the pane selector can show counts before a pane opens. The plan badge and the Plan pane share `usePlanReviewPending` from `features/panes/plan-review.ts`. ChatView loads the main transcript through `lazyView`; loading and failure retain the same flex space, and a short failure region scrolls so Try again stays reachable without moving the composer upward. The helper focus view, conversation driver and message composer load in a separate chunk; only focus state, triggers and a small Back control remain eager. Shared file-follow subscriptions load on the first read-only follow, with cancellation guarding a close during import. The bundle guard rejects conversation implementation modules, file-follow code and helper-view translations anywhere in the entry's static dependency graph.

The release notes sheet loads in two stages, on first open or during idle preloading. The sheet itself comes with the update sheets chunk (`features/onboarding/UpdateSheets.tsx`) and shows nothing until that chunk loads. The release notes viewer, the bundled `CHANGELOG.md` text and its Markdown helpers come from a second chunk; until it loads, the sheet shows the notes dialog's frame with a skeleton, and closing it still reports the exit to the sheet host. The build guard rejects the changelog anywhere in the entry's static import closure, because the changelog grows with every release and would otherwise count against the entry allowance.

Screens, pages and sheets that most launches do not show register through `lazyView` or `lazyPage` too: the setup wizard, Help, the app and omp update sheets, the project overview, the folder chooser with its folder browser, and the session mode dialogs (`features/session-tools/ModeSheets.tsx`). When the first window opens on one of them (the setup wizard on a first run, or a restored project overview), its fallback shows until the chunk loads: a blank window in the chrome color for the setup wizard, and a skeleton in the overview's scroll column for the project overview. Pages show their frame, back link and skeleton while they load. The Settings page and its rail stay in the entry, because its sections already load from their own chunks and a lazy page would open without its rail. Home, composer tools, status items, notices and the global hosts (tour, quit, palette, terminal sheet) stay in the entry because they render with the first window. Small shared hooks are defined in separate modules so eager code does not import a lazy screen; for example `useHomeDir` is defined in `features/projects/folders/homeDir.ts` rather than the folder browser.

The Phosphor build transform retains `regular` for every icon definition and only the extra
weights named per definition in `scripts/phosphor-weights.ts`. `Name` and `NameIcon` exports
share a definition. `scripts/phosphor-weights.test.ts` checks production renderer `.ts` and
`.tsx` files, excluding tests and declarations, against an icon-authoring convention. Extra
weights must be explicit JSX props on imported icons or statically resolved const aliases,
using literals or conditional literal branches. The check rejects missing and unused
allowances, extra weights forwarded through props or React element constructors, and
unresolved icon props. Computed keys and getters cannot supply icon props. Context defaults
must be static, unmodified objects with an explicit regular weight; each nested provider
and const provider alias is checked. Ordinary chart objects with numeric weights are outside
the icon-construction checks. This is a source convention check, without arbitrary runtime
or cross-module dataflow inference. Keep extra-weight rendering local and explicit.
The check names four non-icon dynamic targets by file and exact expression: `adapter.Frame`
in `features/live-preview/Stage.tsx`, and `use(preload())`, `Fallback` and `Failure` in
`registry/lazy.tsx`. These existing preview and lazy-view boundaries may receive unresolved
ordinary props, but explicit or statically known weight-bearing props remain prohibited.
An unused boundary declaration fails the check.

TSP input validators are separate `shared/tsp-host.schema.ts` and `shared/tsp/*.schema.ts`
modules used by main. Shared renderer types derive from these schemas through type-only imports,
while document helpers remain free of runtime validation dependencies. Main's question mirror
uses `shared/tsp/question-arbitrator.ts` and retains the same zod validation. Startup notice
metadata, saved suggestion captures and saved window layouts use explicit field checks with
their existing fallback rules. The saved session-tree parser still uses zod in its lazy chunk;
zod is absent from the initial renderer entry and its static imports.

Translation namespaces used by startup code remain synchronous, including command titles, Settings rail
labels, pane badges, page-loading titles and folder-picker messages. The larger Settings section bodies,
context-tool editors, project detail screens and helper conversations use the deferred `settings`, `context`,
`projectDetails` and `helperFocus` namespaces. `i18n/index.ts` supplies these through a non-eager glob-backed i18next backend and queues
them with the import-free `registry/idle` scheduler. Their `useDeferredTranslation(namespace)` hooks
read the deferred namespace, then the eager namespace it was split from, and suspend within the
existing lazy-view boundary until loading settles. Pages and Settings sections show skeletons; project
dialogs have no loading frame and appear once ready. Deferred keys and their eager fallback keys are
disjoint. The i18n tests check that rule and verify translated first commits on successful loads.

i18next records a failed namespace load and does not load that namespace again, so `i18n/index.ts`
tracks failed loads itself and `useDeferredTranslation` throws a `LoadError` (`registry/loadError.ts`)
while its namespace is failed. `lazyView` turns a chunk that does not load into the same error. A
`LoadBoundary` (`registry/lazy.tsx`) catches only `LoadError` and shows its surface's failure state:
Settings sections show "Couldn't load this part of visual-omp" with Try again in place of their content,
and pages show it inside their frame with the back link. The side panel (`shell/Dock.tsx`) wraps the pane on
show in a boundary keyed by chat and pane, so a pane that does not load shows the same inline state while the
panel header still switches and closes panes. `SheetHost` (`shell/SheetHost.tsx`) wraps every sheet opened
through `openSheet` in a boundary that shows the message as a small dialog with Close (`LoadFailedDialog`).
That dialog takes part in sheet presence, so it closes and returns focus at once even when the failed sheet
had claimed presence before a nested part of it failed (`DialogLoadFailed`). The sidebar's Change icon and Rename
chat dialogs and the omp update dialog (also shown inline by setup) pass `DialogLoadFailed` as their `lazyView`
failure state. The helper focus view uses an inline load failure with Back to chat. The terminal sheet's omp
screen and xterm view, the setup wizard (on its ink cover, in chrome colors) and the project overview show the
inline state in their own frames. The side questions drawer follows its availability and keeps omp's side question
readable above a compact notice; its put-away needs the failed chunk, so "Show omp terminal" hands the question to
omp's own screen and releases the drawer's explicit request, leaving the drawer open only while omp presents the
question. Transcript node views and the inline terminals of setup, sign-in and updates show a compact
`LoadFailedNotice`, and the native question and plan cards keep the document readable above that notice. Parts with
nothing of their own to show use `LoadFailedSilently`: the live preview tracker (live previews do not start) and a
tool card's Watch action (the card works without it). The large saved chat questions and their host load with the
app (`features/session-tools/largeResume.tsx`); only the dialog loads from its own chunk, and if it does not load,
the failure dialog's Close answers no, so the chat never waits on a question it cannot show. Try again loads each
failed namespace through the app's own loader, adds it
with `addResourceBundle`, and renders the surface again; `lazyView` tries a failed chunk again on that render. Other
errors pass through the boundary. `App` wraps the window in a last `LoadBoundary` that fills it with the failure
state, so a future lazy view without a failure state cannot blank the window.
Registry consumers without an explicit namespace default to the already loaded `shell` namespace.

The FLIP build guard checks the initial renderer entry and its static import closure for any
`features/tsp/` modules. The semantic screen remains lazy; shared subscriptions, presentation
claims, labels and notice state use `state/tsp/` so ordinary chat state does not import its UI.
The native plan-review and omp-dialog cards also load through the existing lazy slot boundary.
Their synchronous `NativeCardPresentation` slots retain exact presentation ownership while the
interactive chunk loads and establishes its document subscription. A display-only fallback shows
the current title, body and choices without moving focus or submitting answers.
Rollup membership is recorded after writing the build, with sizes read from the emitted files.
`npm run build` and both distribution paths emit `out/renderer/renderer-chunks.json` and
`renderer-bundle-size.json`, and enforce at most 20,000 bytes of entry-chunk growth over the
measured release baseline, v0.7.6 (`f08786608844c54f2550c0de6b4d232634a7eafb`, 1,591,722 bytes).
`scripts/renderer-classic-baseline.json` keeps its filename and records the baseline, owner approval and reproduction commands.
These are guard requirements and historical baseline evidence; each build's report
provides its measured size when verification runs.
On 2026-11-03, the owner accepted a measured entry ceiling of 2,041,903 bytes for 0.7.5: Side questions
first-frame presentation and put-away on close (`/btw` opens and closes the pane without the omp screen),
the Suggestions switch below the composer and open-by-default shell and Python output.
On 2026-11-04, the owner accepted 2,044,096 bytes for the large saved chat warning: the resume check in
`state/session.ts`, its decline handling and its strings stay in the entry, and the dialog loads lazily.
On 2026-11-04, the owner approved a tighter baseline to preserve the renderer entry reductions. The
v0.7.6 tag was measured in a detached scratch worktree on 2026-11-05; its entry and the 20,000-byte
allowance set a 1,611,722-byte ceiling. This replaces the v0.7.4 baseline and both growth exceptions.
The baseline has no `acceptedGrowth`; the guard retains support for future explicitly approved growth
and still refuses eager TSP view modules.

`electron.vite.config.ts` bundles main and preload dependencies other than externalized packages. Pure-JavaScript main-process packages are devDependencies and are bundled into `out`; native `node-pty` remains a runtime dependency and is selectively included by `electron-builder.yml`. `electronLanguages` retains `en` and `en-US`; source maps are excluded from packaged output. `node-pty`'s package contents are trimmed to runtime files.

Windows packaging stages node-pty's bundled `conpty.dll` and `OpenConsole.exe` from the sole
`third_party/conpty/<version>/win10-<arch>` directory into `build/Release/conpty`. The
`scripts/stage-conpty.mjs` hook runs in `beforePack` and `afterExtract`: electron-builder 26.15.3
calls `beforePack` before native rebuild, so the second call restores the files after rebuild and
before the app copy. macOS targets do nothing. After packaging, `scripts/after-pack.mjs` requires
both files in `resources/app.asar.unpacked/node_modules/node-pty/build/Release/conpty` and checks
their PE machine fields against the target x64 or arm64 architecture before changing fuses.

Windows CI runs the no-model TSP transport probe with the Node-built addon before packaging,
then checks x64 and arm64 package layouts. The x64 smoke probe runs `visual-omp.exe` with
`ELECTRON_RUN_AS_NODE=1` and explicitly loads the unpacked, Electron-rebuilt node-pty. It repeats
hello, acknowledgments and chunked Unicode edit/send through APC and OSC 877. System ConPTY is
recorded separately regardless of whether it drops APC. Each framing runs in an independent child,
so an APC timeout cannot skip OSC. Initial and pre-cleanup snapshots and appended traffic journals
retain available evidence when setup, transport or cleanup fails; the coordinator records child
timeouts and saves each result separately. Download and layout failures have bounded diagnostic
JSON. Successfully written listings, hashes, diagnostics and byte captures are uploaded as the
`windows-conpty-evidence` artifact after ordinary step failures. Disk failures, runner loss or job
cancellation can prevent final evidence or upload. APC remains selected because both APC and
OSC 877 completed the recorded Node and packaged exchanges. These headless
checks do not establish installed UI behavior, child-process cleanup or Defender/SmartScreen
acceptance; those remain Windows-machine criteria in `docs/TSP-MIGRATION.md`.

Windows host exit now releases node-pty 1.1.0's retained JS transport through
`main/omp/windows-pty-cleanup.ts`. After the public PTY exit event, it destroys input/output
sockets and awaits the conout worker's termination. This guarded private adapter covers bundled
TSP and system-ConPTY classic hosts; it never calls native kill a second time. Upstream issues
887 and 947 document the worker/input-pipe gaps, and issue 983 documents native double-close.
The latest published 1.2.0 beta retains the worker gap, so the dependency remains 1.1.0.
The lifecycle CI recorder runs six production hosts per presentation in separate processes,
asserts no per-cycle MessagePort/worker growth, and requires natural recorder exit. Thread and
total handle counts remain evidence for review; the adapter does not claim to fix upstream's
separate native HPCON lifetime issue or replace installed-build process and pipe-handle checks.

`scripts/after-pack.mjs` flips Electron fuses before the existing macOS signing hook. Node-mode startup is disabled on macOS. Windows retains it because node-pty's existing console cleanup forks a Node-mode child with `ELECTRON_RUN_AS_NODE`; changing its PTY backend requires Windows testing. Node environment options and CLI inspection are disabled on both platforms; node-pty's cleanup fork supplies neither. App startup is restricted to ASAR and the embedded archive integrity check is enabled. Native node-pty files remain unpacked and outside the archive integrity check. The main bundle compiles out ws's optional `bufferutil` and `utf-8-validate` loaders, and packaging fails if either bare require is emitted. The macOS hardened runtime remains disabled under the existing signing policy.

Rich reply rendering: `ui/rich-content.ts` hydrates escaped SVG and Mermaid fence slots in saved, linked and streaming Markdown. `ui/DiagramPreview.tsx` provides the same renderer for SVG and MMD write previews. SVG passes through a static element and attribute allowlist, removes scripts, animation, foreign objects and external references, resolves omp's figure colors against the containing surface, and is displayed as an isolated image. Incomplete SVG fences use omp's unmodified partial-source repair before sanitization. The outer image exposes authored SVG names and descriptions, including Mermaid's accessibility references; generic names apply only when metadata and a caller label are absent. Figures retain natural pixel dimensions in named, keyboard-focusable horizontal scrollers. Mermaid loads on demand with HTML labels disabled. Before the engine sees source, `ui/mermaid-source.ts` removes configuration directives and rejects image shapes, embedded image markup and resource-bearing style declarations. Metadata uses the same `js-yaml` loader and `JSON_SCHEMA` as Mermaid's `addVertex`, with the same inline versus multiline wrapping, so escaped keys, escaped values and aliases are checked after decoding. Ordinary diagrams, textual URLs and link declarations remain eligible. Refused diagrams retain their source with an explanation. Mermaid performs layout inside its own temporary sandboxed iframe; the app decodes its returned data wrapper without inserting that HTML, sanitizes the extracted SVG, and displays only an isolated SVG image. Its stylesheet retains static drawing declarations. Theme changes redraw the images. This still depends on Mermaid's parser, sandbox implementation and browser layout engine; source rejection, the SVG sanitizer and the image context provide additional boundaries.

Color swatches: `transcript/colors.ts` decorates escaped text leaves with empty, aria-hidden swatch spans. The Marked text and inline-code renderers call it before HTML assembly, so streaming and saved replies share the same result while code fences and URL attributes are untouched. `ColorText.tsx` uses the same decoration for literal user and thinking text, question titles and choices, and saved ask answers. Its plain-text adapter preserves punctuation and backticks while excluding fenced text. Only hex values reach the CSS custom property; the checker pattern uses theme tokens. The borderless 0.95em squares are centered on the text's middle. The spans have zero height and contain no text, preserving line metrics and copied text.

Table charts load in a separate chunk. `ui/charts/vendor/omp/` preserves the unmodified MIT chart and SVG source modules from `@oh-my-pi/pi-tui` 18.15.0, with their source paths, license and provenance beside them. `ui/charts/table-chart.ts` uses the same numeric analysis, local plan and usefulness gate as omp's `always` mode, including all 22 chart kinds. Derived ratio and speedup columns are excluded when the table's values establish that they divide two other measures. The separate `render-chart.ts` adapter replaces the upstream line-chart gradient with a flat theme fill. The original accessible table remains above its named chart. A table at the end of a streaming reply waits until prose follows or the reply finishes. The reusable `ui/Chart.tsx` accepts omp's `ChartSpec` for job widgets. Its optional `domain` prop invokes the local line/bar adapter, which preserves widget bounds and includes reference marks beyond the observed samples without adding fabricated data points.

The catch is that omp's `smart` mode refines chart kind, columns, naming and meaning through its private TUI judge callback; `auto` uses that callback only when a native judge is available and otherwise keeps the local guess (`interactive-mode.ts`, `applyAutoGraphSetting`). Neither the selected chart plan nor the judge callback is replicated through collab. The app therefore uses local qualification only and performs no hidden model calls. Hosted chats must pin `tui.autoGraph` to `always`, which enables the prompt's chart guidance while bypassing the TUI judge, until omp replicates the selected chart plan or exposes a non-generative chart-planning API.

Remote Markdown and HTML images: `transcript/render.ts` emits inert placeholders with alt text, host and a Load image button for HTTP(S) and network-path sources. `ui/remote-images.ts` creates one image only after the placeholder's button is activated, with `referrerPolicy="no-referrer"`; other placeholders remain unloaded. Supported raster data URIs render inline. Relative raw HTML image paths resolve against the chat folder, and `~/` paths resolve against home; `panes:readFile` returns a data URL for supported image files up to 8 MiB. An unreadable file leaves its alt text and a Files link. Relative Markdown assets and trusted image data URLs keep their existing rendering. Raw `<iframe>` tags render as link cards. HTTP(S) cards use external link dispatch, and local HTML files open in the Files pane. The renderer reads only `src`, `alt`, `title`, `width` and `height` from raw `<img>` and `<iframe>` tags and escapes all other raw HTML. Image dimensions accept px, %, vw, vh, ch and em; one specified dimension keeps the image's aspect ratio, and maximum width stays within the message. Unsupported Markdown image schemes render only alt text. The CSP retains `img-src https:` for this explicit image-load path; it does not grant automatic image loading to Markdown. HTTP image loads remain blocked by the existing CSP.

## Data sources
| Need | Source |
|---|---|
| Live chat state | collab guest snapshot |
| Session history | `<omp-data-root>/sessions/<encoded-cwd>/<ts>_<id>.jsonl` (256-byte title slot, header, entry tree) |
| Settings | `omp config list/get/set --json` |
| Model roles, presets | `config.yml` `modelRoles` / `modelPresets` |
| Models | `omp models --json` |
| Agents | `~/.omp/agent/agents/*.md`, `<project>/.omp/agents/*.md`, bundled via `omp agents` |
| MCP | Saved definitions are read without project file/env substitutions or project settings initialization. Automatic checks resolve fresh user-source IDs in main, ignore renderer-supplied config and use neutral cwd. A project check requires a per-server click and native confirmation naming its scope, folder and destination. Only that server's substitutions resolve after approval. Sign-in re-reads the exact native scope, confirms before project settings or subprocesses, then runs omp's builtin in the selected folder with extensions, tools, LSP, skills, rules and context disabled. A root `disabledProviders` overlay excludes every MCP discovery provider registered in omp 18.14; direct native lookup still authorizes the chosen server and preserves omp's credential writes. |
| Usage/limits | `omp usage --json` supplies per-account limits and optional routing policy. Saved resets use `omp usage reset --json` and `omp usage reset <provider>/<credentialId>`; the CLI exit code determines success (`main/features/usage/resets.ts`). Structured account and organization identities select a unique target. Recorded usage comes from local session and subagent JSONL files through `main/features/extensions.ts` (`extensions:spend`, up to 371 days for the activity grid), with serialized scans and a shared parsed-transcript cache. `features/extensions/usage/limitsStore.ts` shares limits with the status bar. Stats reads omp's printed URL and reuses only its owned running process. It accepts credential-free HTTP URLs on localhost, 127.0.0.1 or [::1]; invalid output stops the child. |
| Working state | `SessionController` snapshots expose `workingSince`; tool elapsed time is shown only when a call has known start and result times. |
| App CPU and RAM | `app:metrics` uses the validated IPC handler and Electron `app.getAppMetrics()` for app processes only. `main/services/app-metrics.ts` computes cumulative CPU-second deltas over monotonic elapsed seconds divided by the logical CPU count (0% to 100% of total capacity), avoiding the unspecified core normalization of `percentCPUUsage`. It sums working-set KiB as bytes; shared pages may count more than once. Missing fields, process-set changes and first samples leave CPU unavailable. |
| Dock visibility | `state/app.ts` exports `useDockVisible()`, which accounts for pages and narrow layouts where chat takes precedence over the open dock, and `currentDock()`, the focused chat's panel layout. |
| Git | `git`, `gh` |
| App update metadata and installers | Main calls the official `decoy-dev/visual-omp` GitHub release API and trusted GitHub asset hosts. |
| Update-check counts | Main posts version, platform and architecture to `https://visual-omp-update-count.chris-216.workers.dev/v1/check` once per fresh packaged-app check. |

App resource polling belongs to `shell/useAppMetrics.ts`, which runs one polling loop every two seconds while mounted and visible. Each loop waits for its previous reply; visibility changes invalidate that loop's late replies and start a fresh generation. The native handler is synchronous. Hidden or minimized windows stop renderer polling through Electron's document visibility state; main also refuses native sampling while no window is visible and restored. Visibility resume resets the CPU baseline and history, and delayed polling after sleep starts a fresh interval. Main has no metrics timer. Only CPU and byte aggregates cross IPC, with no process IDs or command lines, persistence, network reporting, omp engine/tool inspection or whole-machine load collection. The renderer retains at most 30 entries younger than 60 seconds and preserves unavailable gaps in its trend. Electron's [CPUUsage](https://www.electronjs.org/docs/latest/api/structures/cpu-usage) and [MemoryInfo](https://www.electronjs.org/docs/latest/api/structures/memory-info) definitions document the native units; installed Electron 44.5.1 types expose cumulative CPU seconds as optional.

Provider identities: `main/features/providers.ts` creates connected rows only from a provider's own models, accounts or disabled credentials. Provider models, usage and login-method discovery run in `NEUTRAL_CWD` with extensions disabled, so background Settings reads omit extension-contributed methods and selected-project configuration. Explicit terminal sign-in retains the selected project. `get_login_providers` inherits an alias's authenticated flag but omits `storeCredentialsAs` (omp 18.14, `modes/rpc/rpc-mode.ts`), so exact alias-to-base grouping remains blocked on upstream metadata. Authenticated login entries without independent provider evidence remain sign-in methods instead of duplicate connected rows.

Stored sign-outs use omp 18.16's `get_logout_accounts { providerId }` and `logout { providerId, credentialId }` RPCs. The provider contract retains only label, detail, type, provider, credential id and active flag. Each account has its own confirmation. Main reloads the listing and validates the exact provider, credential id, type, label and detail in the same neutral RPC process before sending logout, then invalidates provider caches. Missing, changed or ambiguous accounts fail before removal. Older omp without the listing keeps provider status and offers no provider-wide fallback. Environment and config authentication have no stored-account Sign out action.

Expired sign-in notices (`features/extensions/usage/expiredSignIns.ts`) read `disabledCredentials` from the shared limits snapshot (`omp usage --json`). omp 18.18.8 lists there the OAuth credentials it disabled automatically after a refresh failure or upstream invalidation, unless an active credential has the same identity. `limitsStore.readUsageLimits` runs one passive read once omp is usable and setup is complete, and `observeUsageLimits` checks later snapshots without starting polling. omp's own sign-out causes (`SIGNED_OUT_CAUSE` in `shared/contracts/providers.ts`, also used by `main/features/providers.ts`) are skipped. Each notice records keys made of provider, omp's credential row id and disable time; no account identity is stored. A module-level set holds this run's keys until preferences save, so overlapping snapshots cannot repeat a notice, and a failed save only means a later launch reports those sign-ins again. Main deduplicates the keys in preferences (`expiredSignInsShown`) and keeps every one, because an evicted key would announce a listed sign-in again. On a profile without stored keys, the first check reports every sign-in omp currently lists. omp's JSON has no grant deadline for accounts with usage reports, so the app can report a sign-in only after omp disables it.

Sign-in transfer uses `omp auth export` and `omp auth import <file>` in `NEUTRAL_CWD` unconditionally, with no project argument in IPC. Native file dialogs run in main. Export stdout is written through a private sibling directory to a new file with mode 0600 where supported and renamed into place; credentials never cross IPC or enter logs. Both actions warn about plaintext secrets and refresh-token rotation before the picker opens. Import delegates validation and merging to omp, reports exit status without echoing sensitive output and invalidates provider/model caches. Auth-broker users must transfer on their broker host.

Saved and followed history resolve the active leaf with omp's replay rule in `state/history.ts`: the last entry's optional `activeLeafId` restores the branch interrupted by a late result or usage entry, and null clears the branch. The live mirror and Outputs use the same branch function, with an explicit tree selection taking precedence. A captured leaf omitted from collab is resolved through saved ancestry to its nearest carried ancestor. If the captured leaf is unavailable in both sources, the newest entry that selects itself is used. The session tree uses that resolver for its current marker and keyboard navigation order. The session index skips symlinked project buckets so an alias cannot list the same chats twice.

Session storage: `main/omp/history-path.ts` supplies one `resolveAgentDataDir` rule for filesystem readers and the embedded native extension's history database path. `main/omp/paths.ts` applies the effective login-shell environment on each call, with no cached root or omp subprocess. On macOS and Linux, a default agent directory uses `$XDG_DATA_HOME/omp` only when that path already exists; named profiles require its `profiles/<name>` path. Explicit custom agent directories and Windows retain their agent-root layout. Relative agent overrides resolve before comparison. Without XDG, the default remains `~/.omp/agent`. History listing and its watcher, saved pin and rename lookups, spend discovery and saved-output authorization share `sessionsDir`; prompt history and transcript images use the same data root for `history.db` and `blobs`. The pins file remains in the configuration agent directory, matching omp.

The app's effective environment is the login-shell environment returned by `userEnv`. It does not load omp's global, ancestor or project `.env` files, so storage variables supplied only by those files remain a known gap for offline filesystem discovery. The native extension resolves its own history database after omp has loaded that environment. No second `.env` loader or startup root-discovery process is introduced.

Saved conversation identity: `main/omp/sessions.ts` follows sibling `continuationOf` links keyed by their directory and session id, folding superseded files into the newest linked copy for sidebar, Home, project and search listings. A copy supersedes its predecessor only when it contains that predecessor's newest conversation entry, so an original that kept writing remains separate. Comparison ignores exit records and idle eval-state snapshots. Saved history, saved tree views, fork and export resolve old file paths through those links. Live room ids and live-host tree navigation retain the host's exact physical file, because another process's sibling does not establish this host's destination. Summary aliases associate an already open predecessor with its listed continuation without opening another tab.

Conversation deletion: `main/omp/session-trash.ts` first stops this app's hosts for the complete retained file set, then checks ownership of every transcript. Any external or unverified owner refuses the whole deletion before any file moves. Otherwise the newest file, every retained predecessor and each artifacts directory go individually to Electron's `shell.trashItem`. The files remain recoverable through the operating system's trash with their original restore paths. A partial filesystem failure identifies every path that could not be moved, while the remaining calls still run. Restoring the original files makes the session index fold the conversation again; there is no separate in-app restore store. Tests simulate restoration to those paths and do not establish native Finder Put Back behavior.

Session pins: `main/omp/session-pins.ts` reads the agent directory's `session-pins.json`; pin changes run the consumed `/pin <id>` builtin through a no-session RPC process. omp owns its shared cross-process file lock and atomic replacement. The app accepts only confirmed builtin output with `agentInvoked: false`, watches external pin-file changes and migrates existing app preference pins once without toggling already migrated ids. A failed migration retains its old preference data. Consolidated conversations retain pins on their older copies, and Unpin clears each retained pinned id.

Saved rename: `main/omp/session-rename.ts` refuses an app-owned or externally owned saved chat before starting a short-lived `--resume` RPC process. An initial `get_state` must match the requested file and id before `set_session_name` can run. omp writes the 256-byte `source: "user"` title slot, title-change entry and title index. A final `get_state`, the resulting saved summary and confirmed child termination establish the returned title, file and id. A write-time continuation returns its changed destination explicitly, and the dialog warns with that path. No model request or model override is selected. omp initialization failures remain visible, including a missing configured default model. The dialog does not open a chat tab.

## App updates, rollback and reinstall

`main/features/updates.ts` owns update checks, install-method detection and installer downloads.
`main/services/updates.ts` provides the pure release selection, semver skip and installer-trust
rules. Release-note entries can include their original GitHub `tag` and a `platformAsset` selected
with the same expected filename, platform, architecture and release-download URL checks as a
regular update. Drafts and unversioned tags are excluded; prereleases remain visible only when
the running version is itself a prerelease.

`main/services/update-count.ts` sends the update-check count without awaiting it, with a five-second
timeout and contained failures. Cached status reads, release-note fetches, development builds and
tests send no count. `workers/update-count` deploys the collector separately from Electron and its
TypeScript project. It validates a JSON body of at most 1 KiB, returns 204 and schedules a D1 upsert
through `ctx.waitUntil`. The `visual-omp-update-count` database stores only UTC day, version,
platform, architecture and count in `daily_counts`; optional channel input is validated and discarded.
Worker logs, invocation logs, traces and Logpush are disabled, and the code emits no request logs.
These totals measure checks, so they cannot identify unique installations. See
`workers/update-count/README.md` for deployment and the last-30-days query.

`updates:app:reinstallInfo` takes no arguments and returns `AppReinstallInfo` with the running
`version`, `available`, `reason` and `command`. Main fetches fresh official release metadata;
cached update availability cannot authorize a reinstall. The pure
`reinstallAvailability(releases, currentVersion, trust, isPackaged, method)` excludes development
builds (`development`) and manual installations (`unsupported`), then requires the exact current
version on the existing prerelease track (`missing-release`) and its trusted platform installer
(`missing-installer`). Drafts remain excluded. Main reports failed release lookups as `offline`.
Available results have a null reason. Direct installers have a null command; main supplies
commands for detected Homebrew and Scoop installations.

`main/features/updates/install-switch.ts` registers on-demand `updates:app:switchInfo`, `switchStart`,
`switchSettled` and `switchComplete` handlers for disk-image and Windows installer copies. `features/updates.ts` calls
it, and it stays in a subfolder because every top-level `features/*.ts` module must export `register()`
(`main/handlers.ts` calls each one at startup). Preparation is main-owned.
Homebrew probes every discovered prefix for existing cask links before choosing a fresh install,
so a disk-image copy beside a cask copy reuses that target. The destination version is inspected
independently of the running copy's path. A matching destination uses `--adopt`; an empty one
permits installation. A differing or unreadable destination version blocks the switch and asks
the person to update that copy through its existing update flow first. No switch command uses
forced replacement. Completion verifies the cask link, on-disk version and executable before
opening the target after the old process exits. Moving a separate old bundle to the Trash is opt-in.
Homebrew bundle reads use POSIX paths explicitly, while profile files use the host's native paths.
The switch and outcome tests exercise both POSIX and Windows host joins on every runner, with
literal target-platform app paths and native profile paths, so cross-platform CI catches separator assumptions.

`main/services/install-operation.ts` owns mutual exclusion for updates, reinstalls and transfers.
Main broadcasts `updates:app:operation`; the renderer uses that shared state to disable conflicting
actions, while main reserves it before asynchronous preparation. Downloads release it after
completion, cancellation or failure. Visible Homebrew commands release it after exit and update
verification. Transfer preparation failures release it, and restart reserves it again while
verifying the selected target. Switch outcomes check the install method and target version,
allowing a same-version adoption to count as success.

The isolated macOS feasibility check on 2026-11-05 cloned Homebrew under `/tmp/vomp-brew-scratch`
with separate cache, logs and temporary folders. The v0.7.6 arm64 release copied to
`/tmp/vomp-brew-apps` was accepted by `install --cask --adopt --appdir=...`. Changing only its
`CFBundleShortVersionString` to 0.7.5 caused adoption to fail and kept that copy at 0.7.5.
`install --cask --force` then replaced it with 0.7.6. The image was detached and all experiment
folders were removed; the owner's Homebrew and `/Applications` were unchanged.

Windows discovery checks `SCOOP`, `%USERPROFILE%\scoop`, Scoop's configured `global_path`,
`SCOOP_GLOBAL`, `%ProgramData%\scoop` and Scoop shim directories on PATH for an existing
`apps\visual-omp` before selecting a fresh installation. Probe and preparation reuse
`scoopGlobalPath()` from `features/updates.ts`, which reads `scoop/config.json` beneath
`XDG_CONFIG_HOME`, or `~/.config` when unset. The post-exit script rereads the same configuration
location and adds its current `global_path` to the roots. Main reserves the shared installation operation
while preparing and completing the switch, writes `scoop-switch.ps1` in the profile, and starts a
visible PowerShell console after quit using a short encoded file invocation.

`main/services/install-switch.ts` generates that script. It waits for the installer copy's
processes, adds the decoy-dev bucket when needed and installs or reuses `decoy-dev/visual-omp`.
Before removal, it verifies `visual-omp.exe`, `scoop-install.json` or `install.json`, the installed
manifest against the requested version and executable product version, and a resolving app path.
The bucket currently distributes the win-x64 installer, which Windows ARM64 runs through emulation.
Removal follows electron-builder's `installUtil.nsh`: copy the NSIS uninstaller to a unique temp
executable, run `/S /KEEP_APP_DATA /currentuser --updated _?=<installDir>` (or `/allusers` when the
machine registry identifies that location), wait, then delete the temp copy. `--updated` prevents
the compile-time `deleteAppDataOnUninstall` option from removing the profile; `--delete-app-data`
is never passed. No recursive installation-folder deletion is used as recovery.

Installation or verification failures reopen the original copy. Cleanup failures start the
verified Scoop copy and preserve the removal error. JSON result and plain phase log writes are
best effort and cannot stop the launch attempt or console error. A started process is reported
without claiming app readiness. The profile contains `scoop-switch-result.json` and its `.log`;
the existing `update-pending.json` records the next launch's outcome, including failure category.
Windows PowerShell's UTF-8 BOM is accepted by the outcome reader.

For VM validation, `scripts/dev/scoop-switch-script.mjs` prints the production generator's exact
output, without Electron, using Node 22.18 or later's native TypeScript support. Pass absolute Windows paths through `--install-dir`, `--profile`,
`--result-file` and `--scoop-root`; `--uninstaller` overrides the filename, `--global-root`
includes a configured global root, `--additional-root` adds another probe root, and `--pid`
selects the old process to wait for (default `-1`).
`--output switch.ps1` writes a file instead of stdout. Run the generated script with
`powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\switch.ps1 -DryLaunch` to perform
installation, verification and cleanup while skipping the final app start and interactive pause.
The result records `waiting`, `discovering`, `installing` when needed, `verifying`, `removing`,
`launching` and `finished` phases; the log retains the phase history.

The owner tested three sequences on Windows 11 ARM64 on 2026-11-05:
- Running the generated script with `-DryLaunch` against the released v0.7.6 NSIS installation
  added the decoy-dev bucket, installed Scoop v0.7.6 and verified it. The temporary uninstaller
  removed the HKCU uninstall key and installation folder, then its temporary executable was
  deleted. A profile marker remained, and the Start menu shortcut changed to Scoop Apps.
- A cross-built installer from this branch, with metadata version 0.7.6, completed the in-app
  sequence: About showed **Switch to Scoop**, **Continue in PowerShell** closed the app, the
  script completed every phase and started the Scoop copy. The profile remained and the NSIS
  copy was removed; the result recorded `finished` with launch `started`.
- Holding `resources.pak` open made the NSIS uninstaller return exit code 2. Electron-builder
  restored the installation folder, the result recorded failure category `cleanup`, the script
  selected the verified Scoop copy, and the temporary uninstaller was deleted.

A leftover Scoop app folder from a failed `scoop uninstall` is treated as an existing copy.
If it fails verification, the script keeps the installer copy. This behavior was accepted as safe.

`updates:app:download` takes an optional version. A strictly earlier version or the exact running version causes main to fetch
official GitHub release metadata again, find the requested published release on the running
version's release track, and select its trusted matching installer. The renderer cannot supply
an installer URL. Rollback and reinstall reuse the existing download, trusted redirect, byte-count
verification, optional supplied SHA256 digest validation and installer execution path. A supplied
digest must be supported and match; an absent digest remains compatible with older releases.
Disk-image and NSIS installations retain their installer execution path: macOS requires a manual
copy from the disk image and app restart, and Windows runs the installer after closing the app.
Homebrew and Scoop rollback use an explicit download-only argument. This mode accepts only an
earlier release with a published SHA-256 digest, verifies the download and calls
`shell.showItemInFolder`. `runInstaller` refuses download-only files. Preparation flushes
`max(existing boundary, running version)` to preferences; download failure or cancellation restores
the previous boundary. No pending installation outcome is recorded for this manual switch.
The release viewer explains uninstalling the managed copy without deleting app data, installing
the downloaded copy and returning to the latest package-manager version later.

`shared/rollback.ts` defines entry-point eligibility. About preselects its highest eligible earlier
release; a successful forward-update notice preselects its previous version when eligible.
The viewer revalidates the selected release before confirmation, and main freshly loads its
metadata before downloading.

Package-manager reinstall instructions preserve the existing package-manager installation
records. Homebrew's `brew reinstall --cask visual-omp` uses the currently published cask.
Scoop's `scoop update visual-omp --force` uses the bucket's current manifest; global installations
add `--global` and require an administrator PowerShell. Both commands may install a newer version
than the running app, so their dialog uses a generic reinstall heading and explicitly describes
that possibility. Saved chats and omp settings remain available. A replacement newer than
`appUpdateSkipThrough` clears that skip through the usual startup rule.

Same-version installer execution does not normalize or write the rollback boundary. It also
does not create a pending upgrade outcome, because a version comparison cannot establish whether
the same-version replacement completed.

The main-only stored preference `appUpdateSkipThrough: string | null` defaults to null. A confirmed
rollback persists the version being left before the installer is opened. `flushPrefs()` awaits
queued preference writes so an installer-triggered exit cannot discard that choice. Preferences
preserve unknown JSON fields when an earlier app version writes a known field. This permits a
rollback to retain newer preferences, although code before 0.7.1 does not honor the skip and can
still offer the version being left. Those versions require a user action to install an update.

`effectiveUpdateSkip(currentVersion, skippedThroughVersion)` clears the effective skip only when
the running semver is strictly newer than the stored ceiling. Equal versions, including differing
build metadata, retain it. `updateIsAvailable(latestVersion, currentVersion, skippedThroughVersion)`
requires a version newer than both the running version and any effective skip. The cached status
validator checks availability against the current skip, so a cache written before a rollback
cannot restore a suppressed update notice.

`updates:app:check` accepts `[force?, includeSkipped?]`. Background and default checks honor the
skip; the explicit **Check for updates** action sets `includeSkipped` to true without clearing the
stored choice. `AppUpdateStatus.skippedThroughVersion` exposes that choice for the About page and
release viewer. Before beginning a regular update, the renderer calls `updates:app:resume` with no
arguments to clear the skip explicitly. Direct current-version reinstall never calls this
operation and leaves the stored skip unchanged through download and installer execution. The
renderer retains both the target version and operation kind so the shared installer sheet keeps
reinstall labels and retries the same version after an error.

## Compatibility
The collab wire protocol is versioned (`COLLAB_PROTO`). On launch the app reads `omp --version` and
compares it with `MIN_OMP_VERSION` (`src/main/omp/locate.ts`), currently 18.15.0. Older binaries are
refused by the setup screen and by `ompPath`; only update checks and `omp update` may run them.
Executable discovery ignores relative PATH entries and normalizes an explicit override to an
absolute path before checking its version. Subsequent commands retain that checked absolute path,
so changing a child process's project folder cannot select another project-local omp executable.
The setup wizard uses the existing installer IPC for missing binaries and the About update dialog
for unsupported versions when a supported upgrade exists. It streams output and refreshes the
detected version on completion; managed installations name the application responsible for updating
omp, and when the latest upstream omp release exceeds `MAX_SUPPORTED_OMP_VERSION`
(`src/shared/ompUpdates.ts`), the setup step disables its update controls and directs the user to
update visual-omp first. Existing users whose omp is missing, unsupported or refused receive only
this install step. Startup discovery enforces no upper bound so users who update omp externally in a
terminal can continue running visual-omp, while in-app omp update checks and `updates:omp:run`
refuse to upgrade beyond `MAX_SUPPORTED_OMP_VERSION`.

Native first-run setup is renderer-owned, gated on loaded omp status and app preferences.
Fresh preferences set `setupCompleted: false`; an existing preferences file without the field
loads it as true. Explicit requests from Help or the command palette reopen the full wizard.
The sequence is welcome, conditional install or update, providers, default chat model,
permissions, app appearance and a done summary. Providers reuse omp discovery and `omp login`
in an inline terminal, with Skip until a provider connects and Continue afterward. The model
and permission choices use omp's global configuration path. The permission step keeps an
explicitly chosen mode, suggests Ask me first only while omp is on its default, and writes only a
changed mode; an unrecognized mode blocks Continue so it cannot be overwritten.
`SetupWizard` keeps `MiniShell` mounted between steps and feeds it current install, provider,
model, permission and appearance state. Welcome and Done are ink covers; content steps use a
split layout that becomes a single column below 900px. Appearance updates its local miniature
immediately and the control theme 240ms later. The transient `useSetup.handoff` flag lets `App`
mount `Shell` behind the existing wizard while its miniature scales to the viewport and fades.
After 700ms (140ms without transforms under reduced motion), the wizard unmounts. Finishing,
Exit setup or Esc persists
`setupCompleted: true` and dismisses setup. The existing tour waits until setup is completed,
no longer needed and a supported omp is available. Setup never writes omp's `setupVersion`,
so terminal glyph, composer and theme setup remain available. `ensureNewUserApproval`
remains the fresh-profile approval fallback when omp has no configured mode.

## Hidden-window rendering

`state/visualSnapshot.ts` provides `useVisualSnapshot`, the visibility-aware React subscription
used by chat views, composer controls, heavy panes, omp screen documents and live-output previews.
While `document.visibilityState` is `hidden`, its snapshot retains the last rendered identity and
source updates do not notify React. An unrelated parent render also reads that retained snapshot.
On `visibilitychange` to visible, React reads the latest source snapshot once, without replaying
intermediate revisions. A newly mounted view or a changed source starts from its current snapshot.
Source subscribe and snapshot functions must have stable identities for the lifetime of that source.

`useVisualSelection` applies a stable selector and equality check before React sees a changed
snapshot. Composer selects input, readiness, queue and history fields, not streaming text or helper
progress. SessionHeader selects title and status; its work chip subscribes separately to task and
helper inputs. Sidebar rows select their title, status and host availability. Memoized component
boundaries keep a streaming parent's render from bypassing those selections. Turn summaries retain
their local disclosure state and use a stable file-opening callback. These visual selections do not
replace controller delivery guards or semantic subscriptions.

The nested model, thinking, permission and account controls use their own selected inputs too.
Model selection ignores text/thinking tokens but observes provider and fallback-chain changes.
Account updates still validate native responses against the controller's current room and provider.

Settled transcript entry and summary memo boundaries include their entrance wrappers. They compare
entry identity, layout signatures, relevant tool results/progress and interaction callbacks, so a
text-only stream does not rebuild each settled Motion row. Local disclosure state, held-group keys,
and the existing scroll-follow and window-edge bookkeeping remain inside the same keyed tree.

`chat/branch.ts` shares a read-only branch projection by immutable entry-array identity, selected leaf
and saved-parent-map identity. It caches one leaf per source array with weak keys, rather than
retaining every historical branch. The controller-owned TSP notice store updates its collab
projection only when transcript, notices, displayed source, leaf or saved history changes; streaming
text and helper progress no longer invoke branch projection or rebuild notice indexes.

Sidebar, pinned-helper and Tasks list rows key Motion layout measurement to row order, presence and
structural state, including job status, visible caption/widget/error blocks and disclosure changes.
Progress text, counters and elapsed-time updates retain the same dependency key. Reduced motion
explicitly disables layout projection for these rows while keeping the existing fade behavior.

`chat/transcript/pace.ts` uses the same visibility predicate to suspend reveal frames. On return,
it receives the newest blocks and catches up in a layout effect before paint. A shared resume
epoch and first-frame catch-up window cover either subscription callback order, including a
render with older props before the gated parent refreshes. Subsequent visible chunks retain
normal pacing. Scroll following preserves a reader's scrolled-up position; a bottom-pinned
view follows the newest content.

This boundary does not change the stores or their ordinary subscriptions. Session controllers,
collab processing, TSP question synchronization, ask-series replay, preview tracking, completion
events, sounds, unopened-chat counts and native alerts continue while the window is hidden.
Visual hooks must not drive those semantic consumers. Main still sends TSP documents normally,
since native questions and notice bookkeeping need their current revisions while hidden.

## Crash and freeze diagnostics

`main/services/diagnostics/runtime.ts` is imported immediately after the profile identity. It
creates the profile's `logs/crashes` directory asynchronously, sets Electron's `crashDumps` path
before starting `crashReporter`, and keeps native dumps there whether automatic sending is on
or off. The first renderer waits at most 1.5 seconds for this setup, since Crashpad only monitors
subsequently created processes. If preparation times out, native reporting is skipped for the
whole launch, including when directory creation finishes later. Startup uses no Sentry SDK.

`diagnostics/log.ts` projects every event onto an explicit schema before writing one ISO-timed
plain-text line. `diagnostics.log` and its single `.1` rotation are capped at 1 MiB each, and the
pending queue holds at most 256 lines. All filesystem work is asynchronous and serialized; disk
failure drops pending lines rather than blocking the main thread or growing a retry queue.
The event log never records chat text, prompts, file contents, tokens, environment variables or
exception messages and stacks. Main exceptions retain a known error category and a hash of
their identity. `recent()` revalidates a bounded excerpt before a sender can use it.
Shutdown waits at most 1.5 seconds for the current log flush before continuing to quit.

Events include app version, platform, architecture, Electron version, effective default transport
and classic preference; the existing omp version lookup adds its result without another process.
Window responsiveness records the stall duration. Renderer deaths record reason, exit code and
the reload decision; child deaths record process type, reason, exit code and Chromium service
identifier, including GPU and utility processes. Host start and exit record only the random chat
id, transport, exit code or signal and uptime. `collab-room` records the chat id, the room state
(closed, attached, attach-retrying or ignored) and a link attempt count; `collab-resync` records
the chat id and how many bytes a dropped guest had waiting. Every five minutes, and on an unresponsive event,
main samples `app.getAppMetrics()` working-set KiB per process with pid and type, plus the active
host count. Preload observes top-level document visibility and sends only hidden or visible;
the main-frame origin-checked handler suppresses duplicate states.

Chat completion uses `app:completionDiagnostic` to record one `chat-completion` line per closing
edge or suppressed completion candidate. The line includes the random chat and edge identifiers,
the cause (`agent_end` with continuation flags, idle state, reconnect welcome, async-wait settlement
or host exit), client phase, elapsed milliseconds since the latest streaming state observation and
the latest count of running helpers. It records whether `finished` was emitted or suppressed,
the suppression reason and whether the notification subscriber requested a popup. Popup requests
do not establish operating-system delivery. The lazy renderer sender transmits only the random chat
identifier and a numeric tuple of cause codes, wire flags, counters and observation time. Main
validates the tuple, derives the diagnostic labels and elapsed time, creates the logged edge UUID,
and projects the expanded record before writing. It deduplicates renderer epoch/edge pairs with
bounded per-renderer retention and accepts at most 30 lines per rolling minute across renderers.
No message text, tool arguments or tokens enter this payload.


An abnormal renderer death reloads the window once after existing follower and preview cleanup.
Another death within 60 seconds of the preceding death leaves the window stopped, without an
automatic reload loop; a later death can recover again. Clean exits never trigger recovery.
Main exceptions are observed through `uncaughtExceptionMonitor`, preserving Electron's existing
exception handling. Unhandled rejections are recorded and retain a console warning. Neither
observer exits the app. Async persistence and sending are best-effort if the process terminates.

`diagnostics/sentry.ts` derives the native-minidump and envelope ingestion endpoints from one
public DSN constant. Packaged builds use that constant; development builds never send unless
`VOMP_SENTRY_DSN` explicitly overrides it. An empty or invalid DSN disables sending. The
`sendCrashReports` preference defaults on, is normalized to a boolean and updates both
`crashReporter.setUploadToServer()` and the envelope sender immediately; disabling it aborts
in-flight app-event requests. Local logging continues. The sender posts schema-filtered renderer
and child deaths, main exceptions and stalls lasting at least ten seconds, with at most 200 log
lines (64 KiB), a random profile installation id, release, environment and platform/architecture/
transport/classic tags. It replaces the home directory in strings with `~`, limits reporting to
ten distinct events per hour per launch and deduplicates repeated failures. At most three reports
can be in flight independently of that budget. Report preparation waits at most 1.5 seconds for
the event-log excerpt and installation id; the whole send has a five-second deadline, including
when the underlying filesystem promise or a fetch implementation never settles. Late preparation
cannot send a report. Requests are not retried; only their status is logged locally. The sender
does not add a user name, machine name or IP field. The Sentry organization has server-side data
scrubbing, default scrubbers and IP-address storage prevention enabled. These ingestion settings
do not guarantee that native crash reports exclude sensitive information.
Native crash uploads use Crashpad's separate one-per-hour rate limit; further dumps stay local.
Native annotations use Sentry's `sentry[release]`, `sentry[environment]` and `sentry[tags][...]`
keys. They retain launch-time defaults, while app-event tags follow current defaults.

A confirmed ten-second stall stores a small `pending-hang.json` marker. If the app is killed
before it becomes responsive, the next launch records and reports that confirmed duration as a
responsive event with `recovered: true`, then removes the marker. Downtime is never added to
the duration. Event logs exclude chat contents. Native crash reports may contain sensitive
information from process memory. The Advanced description states that reporting is automatic,
on by default, and can be turned off to keep diagnostics local.

Settings > About reuses `SettingRow` for Diagnostics. `app:openLogs` creates and opens only the
current profile's logs folder with `shell.openPath`; it never reads or uploads arbitrary files.
The description asks the person to review logs and crash reports before sharing, warns of
sensitive information and identifies Advanced as the control for automatic reporting. Opening
failure is shown inline. Settings > Advanced reuses `Switch` for Send crash reports.

### Developer reporting check

Use a separate development profile and explicitly enable both the DSN override and the test gate:

```sh
VOMP_DEV_PROFILE=visual-omp-sentry-check VOMP_DIAGNOSTICS_TEST=1 \
VOMP_SENTRY_DSN='https://f52f8fc21b3cc40f5c64a9ea23a0fd09@o4512380493037568.ingest.us.sentry.io/4512380498739200' npm run dev
```

Open View > Toggle Developer Tools and run these commands in its Console, one at a time:

```js
await window.vomp.invoke("app:diagnosticsTest", "event")
await window.vomp.invoke("app:diagnosticsTest", "renderer-crash")
```

The first produces a `diagnostics-test` envelope in Sentry's development environment. The second
deliberately crashes only the requesting renderer, which produces a native minidump and a
`renderer-gone` event, then uses the normal reload rule. The crash can interrupt that Console
request before its promise resolves. The handler rejects in packaged builds, ordinary development,
or with reporting switched off. Confirm reception in Sentry before treating ingestion as verified.

### Streaming CPU and heap measurement

The development-only scripts `scripts/dev/stream-provider.mjs` and `scripts/dev/measure-stream.mjs`
make the hidden-window experiment repeatable. The provider uses the existing live-preview fixture
environment, with all omp configuration and credentials isolated under an explicit scratch root.
It streams about 50 varied text chunks a second for `stress text`, including a changing counter
to avoid omp's repeated-cycle detector. `stress tools` issues up to `--rounds` bash calls that
print 400 lines each. Both modes use the local `fixture/preview` model and require no provider key.

The measurement script attaches to a running fixture app through renderer CDP and the main-process
Node inspector. It refuses a main process whose fixture environment does not match `--root`.
Before renderer mutations, a random challenge written through the verified main window's
`webContents` must be readable through the selected renderer inspector. Reloading requires a
fresh ownership check. Stop cleanup requires verified ownership and a prompt sent by this run.
The script completes setup in the isolated profile, waits for a laid-out empty composer and sends
the prompt. Before sampling, it polls for that visible chat's mounted transcript log and rendered
fixture assistant reply, excluding inert or hidden columns, composer text and user messages.
Readiness has a 30-second timeout rather than a fixed startup delay. It then samples N seconds
visible plus N seconds hidden. Without `--raise`, it never shows, restores
or focuses a window: the caller must keep the fixture visible during the first phase, and the
second phase calls `BrowserWindow.hide()`. It leaves the app hidden and stops the reply afterward.
The optional `--raise` is for an isolated test machine only. It permits showing, restoring and
focusing the fixture, including restoring its initial window state after measurement. The default
never raises the window and leaves its final visibility unchanged. No Electron launch described
here is safe to run on the owner's Mac while he works.

Run Electron checks inside the Windows 11 VM only after the owner gives a testing window.
The provider, launcher and measurement script must all run with Windows Node so native paths
and process CPU sampling match the app. Use a fresh scratch root for each run. The fixture preserves
Windows system paths and creates isolated
`APPDATA` and `LOCALAPPDATA` folders. The launcher passes `--user-data-dir=<root>\app-profile`,
so the normal `%APPDATA%\visual-omp` profile is untouched. Do not use an installed executable.
The inspector ports permit code execution and must remain on loopback.

Build baseline `c4c0571` and the changed checkout separately. Use the same x64 architecture in
the ARM64 VM for both comparisons, then test an ARM64 build separately when available. The
following PowerShell examples assume the changed scripts and their Node dependencies are
available at `C:\vomp-tools`, and the baseline checkout is at `C:\vomp-before`:

```powershell
$Tools = 'C:\vomp-tools'
$Checkout = 'C:\vomp-before'
$Root = Join-Path $env:TEMP 'vomp-stream-before'
Set-Location $Checkout
npx electron-vite build
npx electron-builder --win dir --x64 --publish never
node "$Tools\scripts\dev\stream-provider.mjs" --root "$Root" --seconds 240 --rounds 1000
```

Leave the provider running. In a second PowerShell terminal, set the same variables and copy
the unpacked app into the disposable fixture before starting it:

```powershell
Copy-Item (Join-Path $Checkout 'release\win-unpacked') (Join-Path $Root 'app') -Recurse
node "$Tools\scripts\dev\launch-fixture-app.mjs" --root "$Root" `
  --exe "$Root\app\visual-omp.exe" --enable-inspector
```

Release builds disable the Node CLI inspector fuse. `--enable-inspector` enables it only on a
copied Windows executable beneath the fixture root, with symlink containment checked before
changing it. It never changes the ordinary build output or installer. The launcher reconstructs
the fixture environment and adds `--disable-backgrounding-occluded-windows`, so window occlusion
cannot invalidate the visible phase. Explicitly hiding the window still changes document
visibility and pauses requestAnimationFrame. Do not pass `--disable-renderer-backgrounding`.

If launching through a scheduled task, run this in the signed-in VM user's PowerShell session.
The task starts the same launcher, which sets the environment itself:

```powershell
$Task = 'visual-omp-stream-fixture'
$Node = (Get-Command node).Source
$Arguments = '"{0}" --root "{1}" --exe "{2}" --enable-inspector' -f `
  "$Tools\scripts\dev\launch-fixture-app.mjs", $Root, "$Root\app\visual-omp.exe"
$Action = New-ScheduledTaskAction -Execute $Node -Argument $Arguments -WorkingDirectory $Tools
$Principal = New-ScheduledTaskPrincipal `
  -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive
Register-ScheduledTask -TaskName $Task -Action $Action -Principal $Principal -Force
Start-ScheduledTask -TaskName $Task
```

With the app visible in the VM, run this in a third PowerShell terminal using the same variables:

```powershell
node "$Tools\scripts\dev\measure-stream.mjs" --root "$Root" --port 9335 `
  --main-port 9336 --seconds 30 --prompt 'stress text' --output "$Root\measurement.json"
```

Show the hidden fixture manually in the VM afterward and check that it shows the newest text
and tools without replaying missed frames. Check hidden completion and question alerts, sounds
and unopened-chat badges too. Close the fixture app and stop the provider after each run; remove
the temporary scheduled task with `Unregister-ScheduledTask -TaskName $Task -Confirm:$false`
if used. Repeat with the changed checkout and a fresh `vomp-stream-after` root. Repeat both builds
with fresh roots and `--classic` on the measurement command for classic hosts, then with
`--prompt 'stress tools'` for tool-heavy replies. The provider duration must exceed both phases
plus host startup. For two-chat measurements, start a second fixture chat manually before measuring
a fresh composer in the first chat.

Each JSON report contains one-second samples of CDP `TaskDuration`, `ScriptDuration`,
`JSHeapUsedSize`, document visibility and main-process cumulative CPU time (`Get-Process` on
Windows, `ps` on macOS/Linux). Phase summaries report CPU deltas divided by elapsed wall time as
percentages of one core, plus starting and ending heap. CDP task/script durations measure the
renderer main thread; they are not whole-renderer process CPU. A retained Stop button while hidden
describes the frozen view and does not prove the provider is still streaming. Check the provider's
request log and duration alongside the report.

Expected effect, pending Electron measurement: hidden renderer task time should fall substantially
when streaming no longer reconciles the transcript and previews. Visible behavior should remain
unchanged. Main CPU and collab/TSP processing remain active, so no main-process CPU reduction is
claimed. Heap returning to baseline and the absence of Windows crashes still require longer runs;
this change does not establish the cause of the reported Windows freezes.

