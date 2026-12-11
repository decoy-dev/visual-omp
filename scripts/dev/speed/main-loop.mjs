import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
  ALL_PROBE_NAMES,
  cleanupActiveMainLoopProbesSync,
  runMainLoopProbes,
} from './main-loop-probes.ts';

let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const exitCode = signal === 'SIGINT' ? 130 : 143;
    cleanupActiveMainLoopProbesSync();
    process.exit(exitCode);
  });
}

function parseArgs(argv) {
  let json = false;
  let output = null;
  let scale = 'default';
  let only = undefined;
  let ompBin = null;
  let skipLockContention = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--no-lock-contention') {
      skipLockContention = true;
    } else if (arg === '--output') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('--output requires a path.');
      output = resolve(next);
    } else if (arg === '--scale') {
      const next = argv[++i];
      if (next !== 'default' && next !== 'quick') {
        throw new Error('--scale must be "default" or "quick".');
      }
      scale = next;
    } else if (arg === '--only') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('--only requires a comma-separated list.');
      const items = [...new Set(next.split(',').map(part => part.trim()).filter(Boolean))];
      if (items.length === 0) {
        throw new Error('--only requires at least one probe name.');
      }
      for (const item of items) {
        if (!ALL_PROBE_NAMES.includes(item)) {
          throw new Error(`Unknown probe "${item}". Valid probes: ${ALL_PROBE_NAMES.join(', ')}.`);
        }
      }
      only = items;
    } else if (arg === '--omp') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('--omp requires a path.');
      ompBin = resolve(next);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { json, output, scale, only, ompBin, skipLockContention };
}

function formatSummary(report) {
  const lines = [
    `Main-loop benchmark (${report.scale}) on ${report.host.platform}/${report.host.arch} Node ${report.host.nodeVersion}`,
    `Total wall: ${report.totalWallMs.toFixed(1)} ms`,
  ];
  const { sessions, recaps, mnemopi, coldStart } = report.probes;
  if (sessions) {
    lines.push(
      `sessions: cold ${sessions.coldScan.wallMs.toFixed(1)} ms (${sessions.coldScan.fsCounts.readdir} readdir), append single ${sessions.appendRescanSingle.wallMs.toFixed(1)} ms (lag max ${sessions.appendRescanSingle.eventLoopLag.maxMs ?? 'n/a'} ms), append fan-out ${sessions.appendFanOut.wallMs.toFixed(1)} ms (${sessions.appendFanOut.fsCounts.createReadStream} streams)`,
    );
  }
  if (recaps) {
    lines.push(
      `recaps: ${recaps.steadyBurstPoll.calls} steady polls in ${recaps.steadyBurstPoll.wallMs.toFixed(1)} ms (${recaps.steadyBurstPoll.sqliteOpens} sqlite opens), wal refresh ok=${recaps.walAppendRefresh.observedUpdatedRecap}`,
    );
  }
  if (mnemopi) {
    lines.push(
      `mnemopi: emptyQuery mean ${mnemopi.emptyQuery.meanMs.toFixed(2)} ms (LIKE=${mnemopi.emptyQuery.usesLikeWildcard}), readLock lag max ${mnemopi.lockContention.readUnderExclusiveLock?.eventLoopLag.maxMs ?? 'n/a'} ms, writeLock lag max ${mnemopi.lockContention.writeUnderImmediateLock?.eventLoopLag.maxMs ?? 'n/a'} ms`,
    );
  }
  if (coldStart) {
    lines.push(
      `coldStart: prefs ${coldStart.prefsLoad.wallMs.toFixed(1)} ms (${coldStart.prefsLoad.realpathSyncCalls} realpathSync), userEnv ${coldStart.userEnv.wallMs ?? 'n/a'} ms, locateOmp ${coldStart.locateOmp.wallMs ?? 'skipped'} ms, mainBundle ${coldStart.mainBundle.indexJsBytes ?? 'skipped'} B / require ${coldStart.mainBundle.coldRequireMs ?? 'skipped'} ms`,
    );
  }
  if (report.errors.length > 0) {
    lines.push(`Errors (${report.errors.length}): ${report.errors.join('; ')}`);
  }
  return lines.join('\n') + '\n';
}

const opts = parseArgs(process.argv.slice(2));
const report = await runMainLoopProbes({
  scale: opts.scale,
  only: opts.only,
  ompBin: opts.ompBin,
  skipLockContention: opts.skipLockContention,
});

const serialized = JSON.stringify(report, null, 2) + '\n';
if (opts.output) {
  await mkdir(dirname(opts.output), { recursive: true });
  await writeFile(opts.output, serialized, 'utf8');
}

if (opts.json) {
  process.stdout.write(serialized);
} else {
  process.stdout.write(formatSummary(report));
}

if (report.errors.length > 0) {
  process.exitCode = 1;
}
