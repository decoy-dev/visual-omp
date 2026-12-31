# omp commands in visual-omp

This page records how visual-omp handles each omp slash command and the menus those commands open. The catalog was reviewed against omp v19.9.1 and covers supported omp versions from v19.4.0 onward: it holds 101 builtin commands and 11 aliases, and the slash menu offers the 97 that omp 19.9.1 has, plus the skills, custom commands, extension commands, MCP prompts and file commands a project provides. Commands, aliases, subcommands, hints and descriptions newer or older than the installed omp are filtered to match the installed version: `/unpin` needs omp v18.17.0, `/commit` needs v18.20.1, the background `/handoff` description applies from v19.0.0, `/ultrafast` needs v19.3.0, `/schedule` and `/compact handoff` need v19.4.0, `/sampling`, `/secrets`, `/model [model]` and `/slow [on|off]` need v19.4.2, `/session unpin` needs v19.4.3, `/cd` (alias of `/move`) needs v19.4.7, `/debug` subcommands, `/secrets rm #<n>` and the updated `/branch` description apply from v19.4.9, `/perf` and the expanded `/compact` modes (`shake`, `smolscan`, plus `spotlight` when the live session offers it) need v19.4.10, `/resume` `@agy` applies from v19.4.11, `/handoff --local` and its description apply from v19.5.0, `/precise` and `/effort persistent` need v19.6.0, `/modelpreset clear` needs v19.6.1, `/refresh` applies in v19.7.0, `/reload [tree] [keep]` (keeping `/refresh` as an alias and replacing both `/refresh` and `/reload-plugins`) and `/wrapped [year]` need v19.7.1, the updated `/live` description applies from v19.8.2, the updated `/usage` reset hint and subcommand usage (`[:credit-id]`) apply from v19.8.10, `/text-tools` needs v19.8.12, `/dose` needs v19.8.13, the updated `/extended-context`, `/reload` and `/reload keep` descriptions apply from v19.8.15, `/seance` was removed in v18.20.3, and `/wrapped` was removed in v19.8.4 (while omp's RPC command list added `/plan` in v19.8.3 and `/goal`, `/guided-goal` and `/loop` in v19.8.7). When the app cannot read omp's version, the menu keeps all commands with the current aliases, hints and active subcommands.

Each app-hosted chat runs omp in a pseudo-terminal. macOS, Linux and Windows use Tern Surface Protocol (TSP) with semantic editor actions, native cards, an omp screen for unclaimed menus or output, and collab for the transcript and questions. Windows hosts use node-pty's bundled ConPTY. Legacy Classic omp terminal presentation and `VOMP_TSP` overrides have been retired.

## How a slash line is handled

1. **Slash menu.** Typing `/` in the composer lists the commands omp accepts in this project, with descriptions, aliases and a source label for anything that is not a builtin. After `/name ` the menu lists that command's subcommands and its argument hint. The descriptions are omp's own text. The list comes from omp's `get_available_commands` request over a short-lived RPC process in the project folder, merged with a builtin catalog in `src/main/services/omp-builtin-commands.ts`, because omp's RPC list leaves out about 40 builtins that only exist in the terminal interface and describes the rest in the syntax of its editor integrations. The catalog's entries therefore win for builtins. The main process keeps a folder's list until skills, plugins, MCP servers, providers or settings change, asks omp again for a minute after a `/mcp`, `/skills`, `/plugins`, `/plugin`, `/marketplace`, `/reload-plugins`, `/refresh` or `/reload` line runs, and never keeps the builtin-only fallback it returns when omp can't be asked.
2. **Routing.** `routeSlash` (`src/renderer/src/features/session-tools/slash.ts`) handles a line in the app when the table below gives it a native or guarded treatment. Everything else goes to omp.
3. **Results.** `sendSlashCommand` (`session-tools/typed.ts`) submits the line through TSP. Chats collect known outcomes from new or changed semantic feedback and keep other output as notices or unclaimed omp content. Commands that start a turn, change the session or replace the editor do not produce a result row. Result rows are anchored after the last displayed message at submission, can be dismissed, and are not saved. `/btw` uses the side-answer presentation described below.
4. **Dialogs.** Generic lists, confirmations, one-line inputs and multi-line editors use the omp dialog card (`session-tools/OmpDialogCard.tsx`), which reads semantic hook documents and sends declared actions. Questions matched to a collab request use their existing chat question card, with guarded arbitration for local answers. Plan Review has its own card.
5. **Omp sheet.** Unclaimed semantic menus, screen-mode panels and other output open in the TSP omp screen after the same unattended state persists for 300 ms. Internal app-driven model, navigation and configuration interactions suppress new automatic openings until their operation ends. Typed native commands and deliberate native path or live-board handoffs retain immediate opening after native presentation claims register. Explicit View actions and Cmd+J remain immediate. Native departure closes only automatically opened sheets, without a closing delay. The app's transcript and composer remain separate.

File commands with YAML frontmatter `side: true` use omp's side-answer output. Since omp's RPC command listing omits this flag, the hosted native extension asks omp's public `discoverSlashCommands` SDK at submission time. That lookup retains enabled user and project providers, nested bare names, namespace aliases and source precedence. Registered extension, custom and skill commands and builtin names retain precedence over file-side metadata. Discovery failure preserves the draft instead of guessing from a directory scan. Chats send file commands through the semantic editor and retain their output in the semantic presentation; the native Side questions route applies to `/btw`.

The TSP omp screen provides semantic controls and raw keys only for focused fallback content; it is not a general terminal prompt. In the tables and design notes below, **Sheet** means the semantic omp screen.

While omp works, Enter queues pass-through slash commands. Send now, from the composer or a queued row, submits them through omp's editor without waiting for the main turn. omp dispatches its builtins before its streaming-message queue, so commands such as `/btw`, `/fast status`, `/queue` and `/tan` can run during that turn; individual commands still apply omp's own restrictions. If submission fails, a queued row returns to its original position and a notification gives the reason. A direct send keeps its draft.

An approval blocks slash routing before either app controls or
omp commands are invoked. Ordinary messages remain available and let omp deny the approval and
continue with that message. Open omp menus and screen-mode settings retain their separate close-menu
and close-screen instructions.
Rename, export, compact, handoff and jobs-kill results use
new or changed semantic feedback after submission. Cleanse reads its settled panel outcome.
The Result keeps omp's literal text and printed export path. Completed compaction and handoff content stays in its collab transcript row,
which says "Handed off" or "Context summarized" and opens to the document omp continues from, with Copy.
omp does not save a /handoff document as a separate file; it replaces the earlier context in place, and
the messages before it stay in the chat. While omp writes a handoff or summary, the working row and session
header show omp's own label ("Generating handoff…", "Compacting context…") with elapsed time and Stop.
Feedback delivered to a result row or native presentation is omitted from the separate notice
projection, including the "Session compacted" toast that only restates a completed handoff.
Undisplayed output returns to notices with its arrival anchor. A quiet jobs-kill
waits 1.5 seconds before releasing the queue. Other pass-through commands retain new or changed
public main-region text, Markdown, rows and links in command-labelled Result rows. This includes
folder and worktree moves, context resets, SSH mutations, MCP connection reports and authorization
instructions, extension or custom-command exceptions, and the bound dashboard URL from `/stats`.
Unchanged earlier output, hidden fields, collab-source session status toasts and content already
presented by collab or a native card are excluded. Output can arrive after omp's editor becomes available; attribution ends at the next
input or a host, room or protocol-epoch change. Results keep their arrival position without opening
the omp screen or moving focus. Printed paths and URLs offer Copy, and existing local paths offer
Show in folder through the app's existing reveal action. Dashboard and authorization URLs remain
selectable and copyable when omp's declared browser action cannot be sent safely.
The redundant Open dashboard control label is omitted when the Result already presents its URL; omp's other output remains readable.

Read-only reports from `/tools`, `/changelog`, `/jobs full`, `/advisor status`, `/dirs`, `/secrets list`, memory reports,
SSH help/list and MCP listings retain omp's title and body in Result rows. The app closes the
report through its declared Close action only after its native Result owns the exact report.
Unsupported report content and additional actions stay in the omp screen.
Reports consisting of omp Markdown use the chat's Markdown renderer, including tables, headings
and code blocks. Long reports start within a bounded reading area and can expand. Copy result
copies the complete original Markdown. Text-only reports and earlier Result rows remain plain text.
Unclaimed semantic dock panels also open that screen, including the active `/omfg` and `/cleanse`
boards. Their questions keep their existing cards. Settled outcomes remain in Result rows after
the boards close: cleanse distinguishes Clean, Diagnostics remain, No runnable checker, Cancelled
and Error. Omfg retains its failure details or saved rule path, with Copy path and Show in folder
when the file exists. Background chats retain feedback without opening the current chat's screen.

`/btw` is routed to the originating chat's Side questions pane. Bare `/btw` opens
history; `/btw <question>` starts a side answer through omp's semantic editor. The pane reads
live frames and watches omp's history files without writing them. Follow up uses omp's topic
selection and follow-up field. Put away closes the overlay without stopping an answer; Stop side
answer sends omp's declared stop action and then closes it. Main-turn Stop remains collab abort.
The pane has no delete control. An optional steering prompt is injectable only while omp
declares that action.

## Treatments

- **Native**: the app handles the line with its own screen or control. Most native screens never involve omp. Mode switches use the app-hosted extension's `ctx.sessionModes` controls; restart, export and fork use omp's existing command paths.
- **Result**: the line goes to omp and what omp prints shows as a result row.
- **Card**: omp opens a generic dialog, which the omp dialog card draws.
- **Sheet**: omp opens a screen with no app counterpart, which the semantic omp screen shows. The design notes below record where a native version belongs.
- **Guarded**: the line is not sent, because it would break how the app hosts omp. A warning explains why and offers the app's way to do it.

## Commands

The table describes the form without arguments unless it shows one.

| Command | Treatment |
|---|---|
| `/settings` | Native: Settings |
| `/setup`, `/providers`, `/login`, `/logout` | Native: Settings → Providers. `/login <provider>` and `/logout <provider>`: Sheet (omp's sign-in dialog and account list). `/login <redirect URL>`: Result |
| `/model`, `/models`, `/modelpreset` | Native: Settings → Models & roles. `/model <model>` (omp 19.4.2+) and `/modelpreset <args>` (including `/modelpreset clear` on omp 19.6.1+): Result |
| `/switch` | Native: the composer's model picker. `/switch <model>`: Result |
| `/effort` | Native: the composer's thinking picker. `/effort <level>` (including `persistent` on omp 19.6.0+): Result |
| `/usage`, `/usage show` | Native: Usage & limits. `/usage reset <target>`: Result; `/usage reset` alone: Sheet |
| `/agents` | Native: Settings → Helpers |
| `/mcp`, `/mcp add` | Native: Settings → Connected tools. Other subcommands: Result |
| `/skills`, `/skills help`, `/skills learned` | Native: Settings → Skills & plugins (`/skills learned` selects the **Learned** filter). Other subcommands: Result |
| `/plugins`, `/plugin`, `/marketplace`, `/marketplace install` | Native: Skills & plugins, Plugins tab. Other subcommands: Result |
| `/memory`, `/memory view`, `/memory mm`, `/memory mm list` | Native: Settings → Memory (`mm` and `mm list` open the **Mental models** tab). Other subcommands: Result |
| `/tree`, `/branch`, `/rewind` | Native: the session tree |
| `/goal`, `/loop` | Native: the goal and loop dialogs. `/goal pause`, `resume`, `drop`: native extension controls. Other arguments: Result, and Card for omp's goal prompts |
| `/plan`, `/vibe`, `/precise` | Native: the plan, vibe and precise (`omp 19.6.0+`) toggles. With a prompt: Result (a turn) |
| `/pause` | Native: toggles pause for the active chat (**Agents paused.** banner with **Resume**). With arguments: Result |
| `/tan` | Native: opens the **Start a tangential task** dialog. With arguments: Result |
| `/new`, `/share`, `/export`, `/restart` | Native: new chat, Share dialog, export, restart. `/export` and `/export --themes` prefer an absolute chat-folder path, then Downloads for whitespace paths; CLI export is the last fallback. `/export <path>`: Result |
| `/hotkeys` | Native: Settings → Shortcuts, which lists the app's shortcuts |
| `/fork` | Native: fork into a new chat. `/fork pane`, `window`, `tab`: Guarded, offering a fork in a new chat |
| `/git` | Native: the Changes pane. `/git <revision>`: Sheet |
| `/hub`, `/subagents`, `/jobs` | Native: the Tasks pane lists helpers and background jobs, with helper-owned jobs beneath their helper. Only this chat's own running jobs offer Stop and Stop all, sent as `/jobs kill <id>` and `/jobs kill all` through Send now. `/jobs <args>`, including `/jobs full`: Result |
| `/exit`, `/quit`, `/q` | Native: close this chat, with its usual confirmations |
| `/delete`, `/session delete` | Native: the sidebar's move-to-trash confirmation for this chat |
| `/session info` | Native: **Session info** sheet (session id, model, context usage, transcript file and location actions) |
| `/resume`, `/resume @claude`, `/resume @codex`, `/resume @agy` | Bare `/resume`: Native sidebar chat search. `/resume @claude`, `@codex`, or `@agy` (omp 19.4.11+): Native **Import a chat** sheet. `/resume <id>`: Result (the chat reconnects to that session) |
| `/collab`, `/collab start`, `view`, `stop`, `/collab <relay URL>`, `/leave` | Guarded, offering Share → Live invite. `/collab list` and `/collab status`: Result |
| `/join <link>` | Guarded: joining another room would replace this chat with someone else's session, and the app cannot open another person's chat as a guest yet |
| `/move`, `/cd` | With a destination: Result with the full destination path. Without one: Sheet for omp's directory picker. The current chat follows omp's destination folder and session file (`/cd` from omp 19.4.7+). From omp 19.5.0, moving an empty session adds no move notice to the transcript; the app does not read that notice, so the chat still follows the move. |
| `/wt`, `/worktree` | Result with the full worktree path, branch and carried-changes summary. omp creates and owns the worktree, and the current chat follows it. Startup and exit worktree confirmations use native dialogs. |
| `/compact`, `/handoff`, `/guided-goal`, `/rename`, `/plan-review` | Result (the chat menu and command palette also offer Continue in new chat with handoff to export omp's handoff summary into a fresh chat's composer) |
| `/handoff --local` | Result with the brief's file path (omp 19.5.0+; earlier omp versions treat `--local` as focus instructions for a normal handoff). omp writes a continuation brief to a session artifact file without calling a model or compacting the session. The brief lists the task, tool outcomes and paths from tool calls, and leaves out reasoning and raw tool output |
| `/secrets`, `/secrets list` | Native: **Secrets** sheet (masked secret handles, omp 19.4.2+). `/secrets rm` (with `#<n>` for session-only secrets from omp 19.4.9+): Result; `/secrets add` prompts: Card |
| `/schedule` | Result (omp 19.4.0+); the composer's **Schedule message…** popover creates scheduled prompts natively, and pending items appear in the composer queue tray with inline `/schedule cancel <id>` and close/quit warnings on owning chats |
| `/advisor`, `/advisor on`, `off`, `status`, `dump` | Result. `/advisor configure`: native Advisor sheet |
| `/unpin [session id]` | Result. Removes a chat's resume-list pin; `/session pin <account>` and `/session unpin` (omp 19.4.3+) manage its preferred OAuth account. The sidebar already shows resume-list pins. |
| `/security`, `/fast`, `/ultrafast`, `/slow`, `/skillful`, `/text-tools`, `/extended-context`, `/computer`, `/browser`, `/prewalk`, `/sampling`, `/dose`, `/ratchet`, `/force`, `/queue`, `/retry`, `/clear`, `/fresh`, `/shake`, `/refresh`, `/reload`, `/trace`, `/dump`, `/open`, `/ssh`, `/add-dir`, `/remove-dir`, `/dirs`, `/pin`, `/reload-plugins`, `/changelog`, `/tools`, `/stats`, `/todo`, `/record`, `/forget-approvals`, `/session pin <account>`, `/session unpin` | Result |
| `/omfg`, `/cleanse` | Sheet for their live boards, Card for their dialogs, then Result for their settled outcomes. Omfg keeps the saved rule path; cleanse reports omp's final diagnostic outcome. |
| `/commit [instructions]` | Result (a turn): omp hands the agent a summary of the changes it and its helpers made and asks it to commit only those. It needs omp's eval tool and the `commit.enabled` setting; the **Commit changes** sheet adds **Only this chat's changes** scoping natively |
| `/extensions`, `/status`, `/session`, `/session pin`, `/copy`, `/debug`, `/perf`, `/live`, `/annotate`, `/wrapped [year]` | Sheet (`/perf` from omp 19.4.10+; returns a Result when no report is available or the day count is invalid. `/wrapped` is available in omp 19.7.1 through 19.8.3 and removed in 19.8.4; the seasonal startup offer shows a native banner with **Play** and **Not now**, and choosing **Play** or running `/wrapped` opens the presentation in Sheet with `s` and `g` keys forwarded for Wrapped exports) |
| `/context` | Sheet: omp opens a read-only viewer for context usage and detailed content (context breakdown and `/shake` trims are also directly in the composer context ring popover on omp 19.4.10+) |
| `/btw <question>` | Opens Side questions and asks omp there; bare `/btw` opens its history. When `steeringTarget` is set to `aside` in omp 19.8.2+, running and settled aside cards render inline in the transcript (with minimize and expand toggles on omp 19.8.9+); `BtwNote` replies wrapped in `SideAnswerShell` (omp 19.8.10+) stay distinct from mid-turn asides, folded inline steer summaries and `mono` spans are parsed on omp 19.8.11+, unified `BtwCard` mid-turn asides (omp 19.8.15+) classify by header accent badge first with multi-turn parsing and `btw-expand`/`btw-fold` toggles, and injected questions render as `btw-inject` cards |
| `/todo edit` | Sheet: omp opens the file in the external editor set by `$VISUAL` or `$EDITOR`, which runs inside omp's terminal |
| `/local [name]` | Sheet: omp opens a session `local://` file in `$EDITOR`, with a file picker when no name is given |
| Skills (`/skill:<name>`), custom commands (`/review`, `/green`, `/init`, `/autoresearch`), extension commands, MCP prompts (`/<server>:<prompt>`), file commands | Listed in the slash menu and sent to omp. Their dialogs reach the app over collab and show in the question card; fullscreen screens such as `/annotate` use the sheet. Thrown handler errors printed by omp remain visible in command Result rows. |

Shortcut-only features such as Shift+Tab, Ctrl+P and double Esc are covered by the thinking picker, the model picker and the session tree. Other terminal keys remain available in focused TSP fallback content that forwards raw keys.

## Design notes for sheet and guarded commands

These notes record where a native version of each sheet or native command lives, or why the sheet stays. Until a native version exists, its omp content uses the semantic omp screen.

- **`/extensions`**: The omp sheet retains the current extension UI, because Settings already covers Providers, Connected tools and Skills & plugins. A later Extensions overview section in Settings would link to those three sections and add the live tool list for the current chat.
- **`/session info`**: A native **Session info** dialog from `/session info`, the Command Palette, or the chat menu shows the session id, file path, model, message counts and token use, with **Show file** (revealing the session file) and **Copy** (copying the Session ID).
- **`/session pin`**: The composer's account picker lists the current provider's stored OAuth accounts as radio rows when there are at least two. It sends an explicit `/session pin OAuth credential #<id>` and waits for omp's active-account state. Choices are disabled while omp replies. Typing bare `/session pin` still opens omp's own account selector in the sheet.
- **`/copy`**: The message hover action bar includes a **Copy** submenu for **Copy message**, **Copy code**, **Copy command** and **Copy link** in the style of the code block Copy button. `/copy code`, `/copy cmd` and `/copy link` also continue to work via result rows.
- **`/btw`**: Side questions opens a bottom drawer over the originating chat's transcript and composer. omp's own Copy, Branch and Follow up actions remain available there with omp's restrictions.
- **`/debug`**: A Diagnostics section on the Help page remains the target home for per-action diagnostics (open the artifact folder, recent logs, system info, dump the session, test terminal protocols, clear the artifact cache), with a confirmation before clearing.
- **`/pause`**: Bare `/pause` and Command Palette's **Pause agents** toggle pause cleanly via native controls, showing the **Agents paused.** banner with **Resume** as its primary action.
- **`/live`**: The omp sheet retains omp's UI, because live voice needs a realtime audio path the app does not have. A later native version would be a composer voice mode with a level meter and Stop.
- **`/annotate`**: In **Files**, clicking a line's `+` gutter button (**Comment on line N**) adds an in-memory margin note directly into the composer draft alongside line comments in **Changes**. In **Plan review**, clicking **Annotate line N** stores in-memory margin notes sent on **Refine with a comment** or **Send notes to refine** (writing to the composer draft only as a fallback when native refinement is unavailable); full-screen `/annotate` invocations remain in the omp sheet.
- **`/todo edit`**: An Edit checklist sheet would list each task with a text field, a state mark and a delete action, reusing the task card's data. The other `/todo` subcommands already work with result rows.
- **`/local`**: The omp sheet retains omp's session-file picker and external-editor content, using raw keys for focused fallback content in TSP. A future session-files view could reuse the Files pane's viewer and editing controls.
- **`/context`**: Typing `/context` opens omp's read-only viewer in the omp sheet, while clicking the composer's context ring opens native **What uses context** breakdowns and **Trim context now** (`/shake` toggles) directly on omp 19.4.10+.
- **`/usage reset`**: Usage & limits offers Spend a reset on each account that holds saved resets, with a confirmation because a spent reset cannot be returned (DESIGN §4.18). The page sends omp's own `/usage reset <provider>/<credential id>` to a short-lived omp, so no chat is involved. Typed in a chat without a target, the command still opens omp's account picker in the omp sheet.
- **`/advisor configure`**: The Advisor sheet opens from Configure advisors in the work modes menu. It edits the project-root or active agent-directory `WATCHDOG.yml` (or the existing `.yaml`), with per-advisor models, tool access, instructions, cadence (`turn` or `agent-end`, every Nth eligible update) and catch-up (`off`, `1`, `3`, `5`, `strict`). Saving applies the persisted roster through omp's own editor callback while the chat is ready; otherwise the sheet offers Apply saved configuration. Turn advisor on and Turn advisor off retain omp's session toggle. Open file uses the desktop's file association for raw editing.
- **`/git <revision>`**: Selecting a commit in the **Changes** history opens its read-only first-parent diff natively; explicit `/git <revision>` commands still use the omp sheet.
- **Session toggles** (`/fast`, `/ultrafast`, `/slow`, `/skillful`, `/extended-context`, `/computer`, `/browser`, `/prewalk`): The composer's **Runtime options** popover toggles reply speed (`/slow`, `/fast`, `/ultrafast`), `/extended-context` and `/prewalk` natively through `NativeBridge` service-tier controls and command submission, while remaining toggles continue via typed slash commands.
- **Reports** (`/tools`, `/jobs full`, `/changelog`, `/advisor status`, `/dirs`, `/secrets list`, memory reports, SSH help/list and MCP listings): Supported read-only reports show omp's title and complete body in expandable Result rows. Unknown content or additional actions retain the omp screen. Permanent homes remain the Tasks pane for jobs, Settings → Memory for memory reports, and Help for tools and changelog.
- **Guarded commands**: The app hosts the collab room that mirrors omp into the chat, so starting, restarting or stopping a room from omp, or leaving it, would disconnect the app, and `/join` would replace the chat with another session. `/fork pane`, `window` and `tab` need a terminal multiplexer, which the app does not have; plain `/fork` and split view cover the same needs. Folder and worktree moves are supported through the host extension's owning-session location.

## Keeping this current

The builtin catalog is a copy of omp's registry at the version named in its header. When omp adds a builtin, the command still works when typed, and its description appears once omp lists it over RPC or the catalog is refreshed from omp's `packages/coding-agent/src/slash-commands/`. A refreshed entry records the omp version that added it (`addedIn`), and a command omp drops keeps its entry with the version that removed it (`removedIn`), so older supported omp still offers it.
