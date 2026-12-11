import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { measureEventLoop, runMainLoopProbes } from './main-loop-probes';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

function listMainProbeTempDirs(): Promise<string[]> {
  return readdir(tmpdir()).then(entries => entries.filter(name => name.startsWith('vomp-speed-main-')));
}

describe('main-loop-probes.ts', () => {
  it('measures synchronous event loop blocking accurately after histogram priming', async () => {
    const timed = await measureEventLoop(() => {
      const end = performance.now() + 28;
      while (performance.now() < end) {
        // Busy spin to verify event loop delay observation.
      }
      return 'done';
    });

    expect(timed.result).toBe('done');
    expect(timed.wallMs).toBeGreaterThanOrEqual(20);
    expect(timed.eventLoopLag.samples).toBeGreaterThan(0);
    expect(timed.eventLoopLag.maxMs).not.toBeNull();
    expect(timed.eventLoopLag.maxMs!).toBeGreaterThanOrEqual(15);
    expect(timed.eventLoopLag.minMs!).toBeLessThan(1000);
  });

  it('runs all 4 probes in quick scale with strict isolation, valid invariants, and clean temp cleanup', async () => {
    const beforeTemps = new Set(await listMainProbeTempDirs());
    const report = await runMainLoopProbes({ checkoutRoot: REPO_ROOT, scale: 'quick' });

    expect(report.schemaVersion).toBe(1);
    expect(report.scale).toBe('quick');
    expect(report.errors).toEqual([]);
    expect(report.host.cpus).toBeGreaterThan(0);
    expect(report.host.nodeVersion).toBe(process.version);
    expect(report.host.loadAvg).toHaveLength(3);

    const sessions = report.probes.sessions!;
    expect(sessions.invariants.observedConversations).toBe(sessions.invariants.expectedConversations);
    expect(sessions.invariants.chromeSessionExcluded).toBe(true);
    expect(sessions.invariants.byte0TitlePreserved).toBe(true);
    expect(sessions.invariants.continuationFolded).toBe(true);
    expect(sessions.invariants.latePreviewRecovered).toBe(true);
    expect(sessions.invariants.pinnedCountMatches).toBe(true);
    expect(sessions.appendFanOut.fsCounts.readdir).toBeGreaterThan(0);
    expect(sessions.appendRescanSingle.fsCounts.createReadStream).toBeGreaterThan(0);

    const recaps = report.probes.recaps!;
    expect(recaps.coldPoll.validNoticeCount).toBe(recaps.fixture.activeTabCount);
    expect(recaps.steadyBurstPoll.calls).toBe(15);
    expect(recaps.steadyBurstPoll.sqliteOpens).toBe(15);
    expect(recaps.walAppendRefresh.observedUpdatedRecap).toBe(true);

    const mnemopi = report.probes.mnemopi!;
    expect(mnemopi.emptyQuery.totalRows).toBe(250);
    expect(mnemopi.emptyQuery.usesLikeWildcard).toBe(true);
    expect(mnemopi.filteredQuery.totalRows).toBe(mnemopi.fixture.needleRows);
    expect(mnemopi.scopesScan.bankCount).toBe(2);
    expect(mnemopi.lockContention.skipped).toBe(false);
    expect(mnemopi.lockContention.readUnderExclusiveLock?.blockedMainLoop).toBe(true);
    expect(mnemopi.lockContention.writeUnderImmediateLock?.blockedMainLoop).toBe(true);

    const coldStart = report.probes.coldStart!;
    if (process.platform === 'win32') {
      expect(coldStart.prefsLoad.realpathSyncCalls).toBe(0);
      expect(coldStart.prefsLoad.projectPathBatchRealpathCalls).toBe(0);
    } else {
      expect(coldStart.prefsLoad.realpathSyncCalls).toBeGreaterThan(0);
      expect(coldStart.prefsLoad.projectPathBatchRealpathCalls).toBeGreaterThan(0);
    }
    expect(coldStart.userEnv.status).toBe('ok');
    expect(coldStart.locateOmp.pathProbeDirCount).toBe(20);
    expect(coldStart.locateOmp.pathProbeMs).toBeGreaterThanOrEqual(0);

    const afterTemps = (await listMainProbeTempDirs()).filter(name => !beforeTemps.has(name));
    expect(afterTemps).toEqual([]);
  }, 45_000);

  it('outputs strictly valid JSON on stdout from main-loop.mjs --json', async () => {
    const cliPath = join(REPO_ROOT, 'scripts/dev/speed/main-loop.mjs');
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
      execFile(
        process.execPath,
        [cliPath, '--json', '--scale', 'quick', '--only', 'recaps'],
        { cwd: REPO_ROOT, timeout: 30_000, windowsHide: true },
        (error, stdout, stderr) => {
          if (error && typeof error.code !== 'number') {
            rejectRun(error);
            return;
          }
          resolveRun({ code: error ? Number(error.code) : 0, stdout, stderr });
        },
      );
    });

    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      schemaVersion: number;
      scale: string;
      errors: string[];
      probes: { recaps?: { steadyBurstPoll: { sqliteOpens: number } } };
    };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.scale).toBe('quick');
    expect(parsed.errors).toEqual([]);
    expect(parsed.probes.recaps?.steadyBurstPoll.sqliteOpens).toBe(15);
  }, 35_000);

  it('honors an explicit missing --omp path as skipped without falling through to ambient binaries', async () => {
    const cliPath = join(REPO_ROOT, 'scripts/dev/speed/main-loop.mjs');
    const missingOmp = join(tmpdir(), 'vomp-nonexistent-omp-bin-test');
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
      execFile(
        process.execPath,
        [cliPath, '--omp', missingOmp, '--only', 'coldStart', '--scale', 'quick', '--json'],
        { cwd: REPO_ROOT, timeout: 35_000, windowsHide: true },
        (error, stdout, stderr) => {
          if (error && typeof error.code !== 'number') {
            rejectRun(error);
            return;
          }
          resolveRun({ code: error ? Number(error.code) : 0, stdout, stderr });
        },
      );
    });

    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      errors: string[];
      probes: {
        coldStart?: {
          locateOmp: { status: string; binaryPath: string | null; reason?: string };
        };
      };
    };
    expect(parsed.errors).toEqual([]);
    expect(parsed.probes.coldStart?.locateOmp.status).toBe('skipped');
    expect(parsed.probes.coldStart?.locateOmp.binaryPath).toBeNull();
    expect(parsed.probes.coldStart?.locateOmp.reason).toContain(missingOmp);
  }, 40_000);

  it('rejects empty --only selectors such as "," with a non-zero exit code', async () => {
    const cliPath = join(REPO_ROOT, 'scripts/dev/speed/main-loop.mjs');
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
      execFile(
        process.execPath,
        [cliPath, '--only', ',', '--scale', 'quick', '--json'],
        { cwd: REPO_ROOT, timeout: 15_000, windowsHide: true },
        (error, stdout, stderr) => {
          if (error && typeof error.code !== 'number') {
            rejectRun(error);
            return;
          }
          resolveRun({ code: error ? Number(error.code) : 0, stdout, stderr });
        },
      );
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/--only requires at least one probe name/);
  }, 20_000);
});
