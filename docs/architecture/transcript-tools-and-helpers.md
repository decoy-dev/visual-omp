# Transcript, tool renderers and helper views

The renderer manages open chat tabs, virtualized transcripts, rich tool renderers, isolated bash visualization and helper tracking through shared controller stores and lazy chunks. See [the architecture index](../ARCHITECTURE.md) for related guides.

## Open chats, tab lifecycle and saved summaries

`SessionController` (`src/renderer/src/state/session.ts` and supporting `session*.ts` modules) drives each live host or read-only file follower, while `src/renderer/src/state/app.ts` tracks open `tabs` (`Current chats`) and persisted layouts (`src/renderer/src/state/savedLayout.ts`). `releaseKeepsNumbers` (`state/chatSelection.ts`) releases view-only saved chats on navigation unless an already-open tab follows later in tab order (preserving keyboard shortcut numbers) or the side panel was opened or resized (`keepsChatOpen` in `state/dockLayout.ts`).

Closed saved chats enter a bounded reopen stack (`closedChats.ts`) retaining text drafts and dock layouts; launching the app validates persisted tabs via `normalizeRestoredChatSelection` and starts on Home. Default folders resolve in main (`src/shared/chatFolder.ts`, `/tmp` on POSIX and `os.tmpdir()` on Windows), and `main/omp/sessions.ts` / `main/omp/session-prompts.ts` scan up to 64 KiB (streaming up to 4 MiB / 4,096 lines when needed) for 240-character prompt previews and newest user timestamps (`lastPromptAt`).

Rewind Undo (`features/session-tools/rewindUndo.ts`) stores the preceding leaf ID and displaced draft and restores through `/tree` navigation whenever the session stays on that rewound branch without sent input, generation/epoch changes or an ineligible user-request parent leaf.

## Virtualized transcript and rich content

`TranscriptBody` (`src/renderer/src/chat/transcript/Transcript.tsx`, `TranscriptRow.tsx`, `transcriptWindow.tsx`) renders bounded windows of transcript entries so long sessions avoid mounting every historical row simultaneously. Scrolling follows pinned bottoms via `useScrollFollow` (`src/renderer/src/ui/motion.tsx`), anchoring layout shifts from collapsing helper cards, immediately stopping on user upward scroll or wheel/key/touch input, using instant writes for in-place form transitions, and exposing a floating jump-to-bottom button when scrolled up. Interrupted tail assistant turns expose inline `Continue` and `Retry` actions.

Rich reply rendering spans shared helpers in `src/renderer/src/transcript/` and `src/renderer/src/ui/`:

- **Sanitized SVG and Mermaid:** `ui/rich-content.ts` and `ui/DiagramPreview.tsx` pass fenced SVG through an element/attribute allowlist (stripping scripts, animation, foreign objects and external links) and display them as isolated `<img>` figures with horizontal keyboard-focusable scrolling. Incomplete SVG fences use omp's partial repair helper. Lazy Mermaid diagrams are pre-filtered by `ui/mermaid-source.ts` (stripping directives and rejecting image shapes or resource styles after YAML parsing matching Mermaid's loader) and laid out inside temporary sandboxed iframes before SVG sanitization.
- **Hex color swatches:** `transcript/colors.ts` and `ColorText.tsx` add zero-height `aria-hidden` checker swatches beside hex codes in Markdown text, inline code, user text, thinking blocks and question choices without inserting copied text.
- **Table charts:** `ui/charts/table-chart.ts` and `ui/Chart.tsx` reuse vendored MIT `@oh-my-pi/pi-tui` numeric analysis (`ui/charts/vendor/omp/`) and `always` local planning across 22 chart kinds without making hidden model judge calls, drawing accessible tables above charts and delaying end-of-reply charts until prose follows or streaming ends.
- **Remote and local media:** `transcript/render.ts` and `ui/remote-images.ts` replace external Markdown/HTML images with inert host placeholders that load only on explicit click (`referrerPolicy="no-referrer"`), resolve relative raw HTML image paths against the chat folder (`panes:readFile` up to 8 MiB), convert raw `<iframe>` tags into link cards, and allow clicking user-attached images (`UserMessage.tsx`) to open a full-size dialog preview.

## Transcript entries, completions and fallbacks

`notices.ts` and `NoticeRow.tsx` parse displayed `custom_message` entries into job, IRC, process-exit, advisor, skill and generic notices, stripping wrapper markup in Normal view and keeping raw text in Verbose disclosures. User shell (`!` / `!!`) and Python (`$` / `$$`) executions (`RunRow.tsx`, `localRuns.ts`, `NativeRunRows.tsx`) display entry timestamps via `TranscriptTime`, retain deferred `nativeTail` blocks before the next turn, and maintain a host/generation/epoch occurrence ledger so saved results replace matching live native rows at most once.

`replyText` (`chat/transcript/turns.ts`) treats flagged narration thinking blocks (`ThinkingContent.narration`) and `out://` write or `details.replies` interim strings as prose across playout, file links and `AnnouncementTracker` (`announcements.ts`, `ReplyAnnouncer.tsx`). Assistant messages, thinking disclosures, tool steps and timed notices display compact locale times and interval bounds (`localDay.ts` refreshes dates at midnight and resume).

Model fallbacks (`collab/lib/modelFallback.ts`, `ModelFallbackNotice.tsx`) trigger on `resolvedModelIsFallback === true` and quote `retryRecovery` errors only when `recovery: "model"` and matching `supersededBy` evidence exist. The shared `ModelList` and `modelTree.ts` organize providers, families and versions into a searchable ARIA tree while keeping `selected` and fallback-served `displayed` identities distinct; OpenRouter normalizes known upstream namespaces without rewriting selectors. New fallbacks share `ReplyAnnouncer` announcements while keeping loaded history and reconnects silent.

Turn completion and background waits (`GuestClient` and `SessionController` completion tracking in `state/completion.test.ts`) distinguish `agent_end.awaitingAsyncWork` from foreground completion (`isTerminal`, `willContinue`, `yielded`). Foreground idle requires corroboration from an additional host state sample or owner-scoped SDK poll after 1.5 seconds (never silence alone) before emitting `finished` notifications or running queued sends; background waits stay active under Waiting for background jobs until SDK samples report no running jobs or queued async deliveries.

## Tool renderers and settled bash output recovery

`src/renderer/src/tool-render/tools/` provides structured views for `eval` (`details.cells[].views`), Submit Result, MCP progress (`details.progress` and `mcp_progress`), line-range/jq Read selectors (including colon ranges), browser targets, GitHub/GitLab multi-stage pipeline checks (`gitlab.tsx`), `task.steps` numbered stages, `job`/`wait` retry status (`job.tsx`), LSP parsed locations/diagnostics (paged by 24 rows in `lsp-result.ts`) and web search failures. Settled tool calls without result payloads display a neutral settled state without triggering automatic recovery.

When collab explicitly marks a finished bash result as shortened, `savedBashOutput.ts` requests recovery from main against that exact host generation and physical session file (caching up to 128 entries / 8 MiB per controller). Main coalesces queued requests in global batches of up to 16 calls, validates canonical session-root containment without following symlinks (`main/omp/session-tool-output.ts`), reads up to 64 MiB (16 MiB per line) and returns up to 256 KiB automatically or 1 MiB on explicit Load saved output clicks, never mixing results across files or generations.

## Live and saved bash visualization

Live bash cards (`LiveShellProvider`, `useShellCommandHost`, `ShellView.tsx`) and `Jobs` step shells use `src/shared/tsp/shell.ts` to project canonical `shell-viz` presentations (Pseudo, Raw, split panes, selection, display layers, replay and `omp 19.1+` `steps` focus mode) validated at `TspSession` and bounded at 2 MiB JSON / 50,000 segments. Saved and followed bash results run through an isolated per-window native presentation worker (`main/omp/shell-visualization*.ts`) preserving execution `cwd`, `cd` separators, and paginated `RunByteValues` trace inspection (25 values per page, 4,096 inspected bytes per value, 1 MiB prefix budget).

`stopShellVisualizations()` joins the main shutdown coordinator with a six-second teardown deadline, enforcing process-ownership barriers across close failures. On Windows, a PowerShell monitor creates an unnamed, non-inheritable kill-on-close Job Object shared by up to four trace handles and samples cumulative member RSS (1024 MiB job cap, 160 MiB monitor cap, 1-second cold sample budget, closing within 200 ms job drain and 250 ms monitor exit). Detailed native acceptance checklists remain in [BASH-VISUALIZATION.md](../BASH-VISUALIZATION.md).

## Helper views, file following and job derivation

`features/panes/helperFocus.ts` and the lazy `HelperFocusView` inspect helper transcripts using the shared `TranscriptBody` component plus `helperTranscript.ts` (formatting assignments, `omp 19.0+` `task.steps` step prompts, IRC messages and notices). `sessions:helperFile` (`main/omp/helper-file.ts`) verifies symlink-free canonical containment under `<parent stem>/<qualified helper id>.jsonl`, and `SessionTail` (`main/omp/tail.ts`) rechecks device/inode identity on every reopen while `state/sessionFiles.ts` deduplicates cached file reads and reference-counted tail subscriptions across saved and helper readers (clearing failed deferred import sentinels so retry reloads the file).

Helper message queues (`helperConversation.ts`) gate sends until the writable guest reports registry `idle` or `parked` with no running/aborted lifecycle, rechecking identity after AES-GCM encryption immediately before socket write without buffering across reconnects or terminated guests. Rebinding across a host generation change requires confirmation in the replacement guest's live snapshot; already-dispatched failures stay visible and isolated from fresh sends.

`features/panes/derive/` (`helpers.ts`, `jobs.ts`, `edits.ts`, `outputs.ts`, `todo.ts`, `transcript.ts`) shares status derivation across `SessionHeader`, `TasksPane`, `HelperStrip` and transcript rows using `ompRunning(view)`:

- Ended collab tool IDs move into `backgroundTools` so late progress frames never restore a foreground spinning state.
- `backgroundJobs` combines saved/live partial deliveries (`partialResult.details.async.state`), extracts first top-level shell commands via `commandSummary`, formats `jobWidgets.ts` charts via `JobWidget.tsx`, merges SDK `intent`/caption metadata within epoch limits, and dispatches Stop/Stop all via `sendSlashCommand` (`/jobs kill ...`) without interrupting foreground turns.
