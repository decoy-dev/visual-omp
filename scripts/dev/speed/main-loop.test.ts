import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  cleanupActiveMainLoopProbesSync,
  measureEventLoop,
  runMainLoopProbes,
  runMnemopiProbe,
} from './main-loop-probes';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

function listMainProbeTempDirs(baseDir: string): Promise<string[]> {
  return readdir(baseDir).then(entries => entries.filter(name => name.startsWith('vomp-speed-main-')));
}

function isolatedTempEnv(baseDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    TMPDIR: baseDir,
    TEMP: baseDir,
    TMP: baseDir,
  };
}

async function waitForProbeFile(baseDir: string, prefix: string, filename: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const entries = await readdir(baseDir).catch(() => []);
    for (const name of entries) {
      if (name.startsWith(prefix) && existsSync(join(baseDir, name, filename))) {
        return name;
      }
    }
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${prefix}*/${filename} inside ${baseDir}`);
}

function findLingeringProcesses(marker: string): string[] {
  if (process.platform === 'win32') return [];
  const output = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
  const selfPid = String(process.pid);
  return output
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0 && line.includes(marker) && !line.startsWith(`${selfPid} `));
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
    const isolatedTmp = await realpath(await mkdtemp(join(tmpdir(), 'vomp-main-loop-test-')));
    try {
      const report = await runMainLoopProbes({
        checkoutRoot: REPO_ROOT,
        scale: 'quick',
        tempRoot: isolatedTmp,
      });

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
      expect(sessions.appendRescanSingle.fsCounts.createReadStream).toBe(0);
      expect(sessions.appendRescanSingle.fsCounts.open).toBe(1);

      const recaps = report.probes.recaps!;
      expect(recaps.coldPoll.validNoticeCount).toBe(recaps.fixture.activeTabCount);
      expect(recaps.singleTickActiveTabs.sqliteOpens).toBe(0);
      expect(recaps.steadyBurstPoll.calls).toBe(15);
      expect(recaps.steadyBurstPoll.sqliteOpens).toBe(0);
      expect(recaps.walAppendRefresh.observedUpdatedRecap).toBe(true);

      const mnemopi = report.probes.mnemopi!;
      expect(mnemopi.emptyQuery.totalRows).toBe(250);
      expect(mnemopi.emptyQuery.usesLikeWildcard).toBe(false);
      expect(mnemopi.filteredQuery.totalRows).toBe(mnemopi.fixture.needleRows);
      expect(mnemopi.scopesScan.bankCount).toBe(2);
      expect(mnemopi.scopesScan.usesLikeWildcard).toBe(false);
      expect(mnemopi.lockContention.skipped).toBe(false);
      expect(mnemopi.lockContention.readUnderExclusiveLock?.blockedMainLoop).toBe(false);
      expect(mnemopi.lockContention.writeUnderImmediateLock?.blockedMainLoop).toBe(false);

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

      expect(await listMainProbeTempDirs(isolatedTmp)).toEqual([]);
    } finally {
      await rm(isolatedTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 45_000);

  it('outputs strictly valid JSON on stdout from main-loop.mjs --json', async () => {
    const cliPath = join(REPO_ROOT, 'scripts/dev/speed/main-loop.mjs');
    const isolatedTmp = await realpath(await mkdtemp(join(tmpdir(), 'vomp-main-loop-cli-')));
    try {
      const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
        execFile(
          process.execPath,
          [cliPath, '--json', '--scale', 'quick', '--only', 'recaps'],
          { cwd: REPO_ROOT, env: isolatedTempEnv(isolatedTmp), timeout: 30_000, windowsHide: true },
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
      expect(parsed.probes.recaps?.steadyBurstPoll.sqliteOpens).toBe(0);
      expect(await listMainProbeTempDirs(isolatedTmp)).toEqual([]);
    } finally {
      await rm(isolatedTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 35_000);

  it('honors an explicit missing --omp path as skipped without falling through to ambient binaries', async () => {
    const cliPath = join(REPO_ROOT, 'scripts/dev/speed/main-loop.mjs');
    const isolatedTmp = await realpath(await mkdtemp(join(tmpdir(), 'vomp-main-loop-omp-')));
    const missingOmp = join(isolatedTmp, 'vomp-nonexistent-omp-bin-test');
    try {
      const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
        execFile(
          process.execPath,
          [cliPath, '--omp', missingOmp, '--only', 'coldStart', '--scale', 'quick', '--json'],
          { cwd: REPO_ROOT, env: isolatedTempEnv(isolatedTmp), timeout: 35_000, windowsHide: true },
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
      expect(await listMainProbeTempDirs(isolatedTmp)).toEqual([]);
    } finally {
      await rm(isolatedTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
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

  it('synchronously sweeps active probe temp dirs and kills active child processes via cleanupActiveMainLoopProbesSync()', async () => {
    const isolatedTmp = await realpath(await mkdtemp(join(tmpdir(), 'vomp-main-loop-sync-cleanup-')));
    const controller = new AbortController();
    const probePromise = runMnemopiProbe({
      checkoutRoot: REPO_ROOT,
      scale: 'default',
      tempRoot: isolatedTmp,
      signal: controller.signal,
    });
    // Attach a rejection handler immediately so aborting mid-probe never triggers an unhandled rejection.
    const settled = probePromise.catch(() => null);

    try {
      const observedDir = await waitForProbeFile(isolatedTmp, 'vomp-speed-main-mnemopi-', 'lock-read.db', 15_000);
      expect(observedDir).toMatch(/^vomp-speed-main-mnemopi-/);
      await sleep(40);

      controller.abort();
      cleanupActiveMainLoopProbesSync();

      // Directory must already be gone synchronously before awaiting probe unwind.
      expect(await listMainProbeTempDirs(isolatedTmp)).toEqual([]);

      await settled;
      await sleep(100);
      expect(await listMainProbeTempDirs(isolatedTmp)).toEqual([]);
      expect(findLingeringProcesses(isolatedTmp)).toEqual([]);
    } finally {
      controller.abort();
      cleanupActiveMainLoopProbesSync();
      await settled;
      await rm(isolatedTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 30_000);

  it.skipIf(process.platform === 'win32')(
    'exits 143 with zero leaked temp dirs or lingering children when standalone main-loop.mjs receives double SIGTERM',
    async () => {
      const cliPath = join(REPO_ROOT, 'scripts/dev/speed/main-loop.mjs');
      const isolatedTmp = await realpath(await mkdtemp(join(tmpdir(), 'vomp-main-loop-sigterm-')));
      const child = spawn(process.execPath, [cliPath, '--scale', 'default', '--only', 'mnemopi', '--json'], {
        cwd: REPO_ROOT,
        env: isolatedTempEnv(isolatedTmp),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      try {
        const exitPromise = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
        const observedDir = await waitForProbeFile(isolatedTmp, 'vomp-speed-main-mnemopi-', 'lock-read.db', 15_000);
        expect(observedDir).toMatch(/^vomp-speed-main-mnemopi-/);
        await sleep(40);

        child.kill('SIGTERM');
        await sleep(40);
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGTERM');
          } catch {
            // Child already exited on the first signal.
          }
        }

        const [code, signal] = await Promise.race([
          exitPromise,
          sleep(10_000).then(() => {
            throw new Error('Timed out waiting for main-loop.mjs to exit after double SIGTERM.');
          }),
        ]);

        expect(code).toBe(143);
        expect(signal).toBeNull();
        expect(await listMainProbeTempDirs(isolatedTmp)).toEqual([]);

        await sleep(100);
        expect(findLingeringProcesses(isolatedTmp)).toEqual([]);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore already-exited child.
          }
        }
        await rm(isolatedTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    },
    30_000,
  );

  it('serializes concurrent in-process runMainLoopProbes calls without counter corruption or env races', async () => {
    const dirA = await realpath(await mkdtemp(join(tmpdir(), 'vomp-main-loop-concurrent-a-')));
    const dirB = await realpath(await mkdtemp(join(tmpdir(), 'vomp-main-loop-concurrent-b-')));
    try {
      const [reportA, reportB] = await Promise.all([
        runMainLoopProbes({ checkoutRoot: REPO_ROOT, scale: 'quick', tempRoot: dirA }),
        runMainLoopProbes({ checkoutRoot: REPO_ROOT, scale: 'quick', tempRoot: dirB }),
      ]);

      for (const report of [reportA, reportB]) {
        expect(report.errors).toEqual([]);
        expect(report.probes.recaps?.steadyBurstPoll.sqliteOpens).toBe(0);
        expect(report.probes.sessions?.coldScan.fsCounts.readdir).toBe(4);
        expect(report.probes.mnemopi?.lockContention.readUnderExclusiveLock?.blockedMainLoop).toBe(false);
      }

      expect(await listMainProbeTempDirs(dirA)).toEqual([]);
      expect(await listMainProbeTempDirs(dirB)).toEqual([]);
    } finally {
      await Promise.all([
        rm(dirA, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
        rm(dirB, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
      ]);
    }
  }, 90_000);
});
