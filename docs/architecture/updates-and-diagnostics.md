# Updates, rollback and diagnostics

visual-omp checks official GitHub releases for app updates and installers, gates compatible `omp` updates against tested ceilings, records redacted local diagnostics, and sends opt-out crash reports under bounded deadlines. See [the architecture index](../ARCHITECTURE.md) for sibling guides.

## App updates, telemetry count and reinstalls

`main/features/updates.ts` (split into `main/features/updates/app-check.ts`, `app-install.ts`, `install-switch.ts`, `omp.ts` and `shared.ts`) and `main/services/updates.ts` query the official `decoy-dev/visual-omp` GitHub Releases API, ignoring drafts and unversioned tags and showing prereleases only when the running app itself runs a prerelease version. Asset downloads verify content length and GitHub SHA-256 checksum digests (`main/services/updates.ts` and `main/features/updates/app-install.ts`) via atomic partial-file writes before launching installers (`updates:app:download`).

On fresh packaged checks (excluding cached reads, release-note fetches, development builds and tests), `main/services/update-count.ts` sends a non-blocking POST (`version`, `platform`, `arch`) with a five-second timeout to the standalone Cloudflare Worker (`workers/update-count`, storing aggregate `daily_counts` rows in D1; see [the update-count Worker README](../../workers/update-count/README.md)).

`updates:app:reinstallInfo` queries fresh release metadata (`reinstallAvailability`) to distinguish development or manual builds from eligible exact-version direct installers, Homebrew casks (`brew reinstall --cask visual-omp`), or Scoop packages (`scoop update visual-omp --force`).

## Package-manager switching and rollback

`main/services/install-operation.ts` serializes all updates, reinstalls and package-manager transfers through shared `updates:app:operation` broadcasts so conflicting renderer controls disable while asynchronous preparation runs.

For unmanaged disk-image and NSIS installations, `main/features/updates/install-switch.ts` and `main/services/install-switch.ts` coordinate switching to Homebrew or Scoop:

- **Homebrew (macOS):** Probes discovered Homebrew prefixes for existing cask links, permits `--adopt` only when destination versions match, refuses forced overwrites on mismatched targets, and verifies cask link, version and executable before reopening after quit.
- **Scoop (Windows):** Inspects `SCOOP`, `%USERPROFILE%\scoop`, Scoop `global_path`, `SCOOP_GLOBAL`, `%ProgramData%\scoop` and PATH shims, generates a per-profile `scoop-switch.ps1` runner (`scripts/dev/scoop-switch-script.mjs` prints the same generator output for offline verification), installs/verifies `decoy-dev/visual-omp`, runs the NSIS uninstaller safely with `/S /KEEP_APP_DATA ... --updated _?=<installDir>` so app profiles remain untouched, and records phased status into `scoop-switch-result.json` and `update-pending.json`.

Rollback (`shared/rollback.ts`) selects eligible earlier published releases with SHA-256 digests. Package-manager installs use a verified download-only flow (`shell.showItemInFolder`) rather than running installers automatically, persisting `appUpdateSkipThrough` via `flushPrefs()` so background update checks (`effectiveUpdateSkip`, `updateIsAvailable`) skip the left-behind version until a newer version runs or `updates:app:resume` clears it. Explicit **Check for updates** checks pass `includeSkipped: true` without erasing the stored skip.

Forward visual-omp upgrades trigger a one-time background `omp update` inside `consumeOutcome` when eligible within `MAX_SUPPORTED_OMP_VERSION` (`"19.4.11"`), while tracking acknowledgments and stale running chats across restarts.

## Crash and freeze diagnostics

`main/services/diagnostics/runtime.ts` initializes before renderer startup, preparing `<profile>/logs/crashes` asynchronously within a 1.5-second startup budget so Electron's Crashpad `crashReporter` monitors subsequent processes without bundling a heavy Sentry runtime SDK at startup.

`diagnostics/log.ts` projects operational events onto strict schemas in plain text (`diagnostics.log` plus `.1` rotation capped at 1 MiB each and a 256-line async queue that drops new lines rather than stalling the main thread on disk errors). Event logs record app/omp versions, platform tags, unresponsive stall durations, renderer and Chromium service exits (with exit codes/reasons), random-ID host start/exit timings, `collab-room` transitions, `collab-resync` backlogs, five-minute `app.getAppMetrics()` working-set samples, visibility transitions and `chat-completion` diagnostics (`app:completionDiagnostic`, rate-limited to 30 lines/minute and sending numeric tuples rather than text). Event logs exclude chat content, file paths outside bounded sanitized references, credentials, environment variables and raw exception stacks (retaining only error categories and identity hashes).

Abnormal renderer deaths reload the window once after follower and preview cleanup; a second death within 60 seconds leaves the window stopped until manual recovery so reload loops cannot spin. Uncaught main exceptions and unhandled rejections log through `uncaughtExceptionMonitor` without exiting. Confirmed stalls reaching 10 seconds write `pending-hang.json` so a forced kill still reports the stall duration on the next launch.

`diagnostics/sentry.ts` sends schema-filtered crash, exception and >=10-second stall events plus up to 200 log lines (64 KiB cap, home paths rewritten to `~`, max 10 distinct events/hour and 3 concurrent uploads, 5-second total deadline) in packaged builds or development builds configured with `VOMP_SENTRY_DSN`. `sendCrashReports` defaults on and updates both `crashReporter.setUploadToServer()` and the envelope sender immediately, aborting in-flight uploads when switched off. Settings > About (`app:openLogs`) opens `<profile>/logs` via `shell.openPath` and documents manual review before sharing diagnostic bundles, while Settings > Advanced toggles `sendCrashReports`. Development verification uses `VOMP_DEV_PROFILE`, `VOMP_DIAGNOSTICS_TEST=1`, `VOMP_SENTRY_DSN` and `window.vomp.invoke("app:diagnosticsTest", "event" | "renderer-crash")`.

## Streaming performance measurement harness

Development scripts `scripts/dev/stream-provider.mjs`, `scripts/dev/launch-fixture-app.mjs` and `scripts/dev/measure-stream.mjs` measure renderer thread activity, JS heap usage and main-process CPU deltas across visible and hidden streaming phases inside isolated scratch profiles. The local `fixture/preview` provider requires no external API keys, the measurement script verifies a main-window challenge token across CDP and the main Node inspector before touching any process, and each run writes one-second phase summaries (`TaskDuration`, `ScriptDuration`, `JSHeapUsedSize`, `document.visibilityState` and process CPU time) to JSON for regression comparison.
