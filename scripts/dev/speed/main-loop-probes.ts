import { execFile, execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { constants as fsConstants, existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import {
  access,
  appendFile,
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { build, type Plugin } from 'esbuild';

export type ProbeScale = 'default' | 'quick';
export type ProbeName = 'sessions' | 'recaps' | 'mnemopi' | 'coldStart';

export const ALL_PROBE_NAMES: readonly ProbeName[] = ['sessions', 'recaps', 'mnemopi', 'coldStart'];

export interface HostMetadata {
  timestamp: string;
  gitHead: string | null;
  gitDirty: boolean;
  nodeVersion: string;
  platform: NodeJS.Platform;
  arch: string;
  cpus: number;
  cpuModel: string | null;
  totalMemoryMiB: number;
  loadAvg: number[];
}

export interface EventLoopLagStats {
  samples: number;
  minMs: number | null;
  meanMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  maxMs: number | null;
}

export interface TimedMetrics {
  wallMs: number;
  cpuUserMs: number;
  cpuSystemMs: number;
  eventLoopLag: EventLoopLagStats;
}

export interface TimedResult<T> extends TimedMetrics {
  result: T;
}

export interface FsCounts {
  readdir: number;
  stat: number;
  lstat: number;
  open: number;
  readFile: number;
  createReadStream: number;
  realpathSync: number;
}

export interface SqliteCounts {
  opens: number;
  prepares: number;
  queries: string[];
}

export interface SessionsPhaseMetrics extends TimedMetrics {
  fsCounts: FsCounts;
  resultCount: number;
}

export interface SessionsProbeReport {
  fixture: {
    projectCount: number;
    expandedProjectCount: number;
    regularFiles: number;
    continuationChains: number;
    totalFiles: number;
    totalBytes: number;
    continuationBytes: number;
  };
  invariants: {
    observedConversations: number;
    expectedConversations: number;
    chromeSessionExcluded: boolean;
    byte0TitlePreserved: boolean;
    continuationFolded: boolean;
    latePreviewRecovered: boolean;
    pinnedCountMatches: boolean;
  };
  coldScan: SessionsPhaseMetrics;
  steadyFanOut: SessionsPhaseMetrics;
  appendRescanSingle: SessionsPhaseMetrics;
  appendFanOut: SessionsPhaseMetrics;
}

export interface RecapsProbeReport {
  fixture: {
    activeTabCount: number;
    rowsPerTab: number;
    historicalRows: number;
    pollRounds: number;
    walBytesInitial: number;
  };
  coldPoll: TimedMetrics & { sqliteOpens: number; validNoticeCount: number };
  singleTickActiveTabs: TimedMetrics & { sqliteOpens: number; calls: number };
  steadyBurstPoll: TimedMetrics & {
    calls: number;
    perCallMs: number;
    sqliteOpens: number;
  };
  walAppendRefresh: TimedMetrics & {
    observedUpdatedRecap: boolean;
    walBytesAfterAppend: number;
    sqliteOpens: number;
  };
}

export interface MnemopiQueryMetrics {
  iterations: number;
  meanMs: number;
  p95Ms: number;
  maxMs: number;
  sqliteOpens: number;
  totalRows: number;
  returnedRows: number;
  usesLikeWildcard: boolean;
  eventLoopLag: EventLoopLagStats;
}

export interface MnemopiLockCaseReport extends TimedMetrics {
  holdMs: number;
  blockedMainLoop: boolean;
  sqliteOpens: number;
}

export interface MnemopiProbeReport {
  fixture: {
    sharedWorkingRows: number;
    sharedEpisodicRows: number;
    sharedFactRows: number;
    sharedAnnotations: number;
    secondaryBankRows: number;
    needleRows: number;
  };
  emptyQuery: MnemopiQueryMetrics;
  filteredQuery: MnemopiQueryMetrics;
  scopesScan: TimedMetrics & {
    bankCount: number;
    totalEntries: number;
    sqliteOpens: number;
    usesLikeWildcard: boolean;
  };
  lockContention: {
    skipped: boolean;
    readUnderExclusiveLock: MnemopiLockCaseReport | null;
    writeUnderImmediateLock: MnemopiLockCaseReport | null;
  };
}

export interface ColdStartProbeReport {
  prefsLoad: TimedMetrics & {
    projectCount: number;
    symlinkCount: number;
    realpathSyncCalls: number;
    projectPathBatchMs: number;
    projectPathBatchRealpathCalls: number;
  };
  userEnv: {
    status: 'ok' | 'skipped' | 'timeout' | 'error';
    platform: NodeJS.Platform;
    shell: string | null;
    wallMs: number | null;
    envVarCount: number | null;
    shellSkippedOnWin32: boolean;
    reason?: string;
  };
  locateOmp: {
    status: 'ok' | 'skipped' | 'timeout' | 'error';
    binaryPath: string | null;
    version: string | null;
    supported: boolean | null;
    pathProbeDirCount: number;
    pathProbeMs: number;
    wallMs: number | null;
    reason?: string;
  };
  mainBundle: {
    status: 'ok' | 'skipped' | 'timeout' | 'error';
    indexJsBytes: number | null;
    totalMainBytes: number | null;
    preloadBytes: number | null;
    files: { name: string; bytes: number }[];
    compileMs: number | null;
    coldRequireMs: number | null;
    reason?: string;
  };
}

export interface MainLoopProbesMap {
  sessions?: SessionsProbeReport;
  recaps?: RecapsProbeReport;
  mnemopi?: MnemopiProbeReport;
  coldStart?: ColdStartProbeReport;
}

export interface MainLoopReport {
  schemaVersion: 1;
  scale: ProbeScale;
  host: HostMetadata;
  probes: MainLoopProbesMap;
  totalWallMs: number;
  errors: string[];
}

export interface MainLoopRunOptions {
  checkoutRoot?: string;
  scale?: ProbeScale;
  only?: readonly ProbeName[];
  ompBin?: string | null;
  skipLockContention?: boolean;
  tempRoot?: string;
  signal?: AbortSignal;
}

export interface ProbeOptions {
  checkoutRoot?: string;
  scale?: ProbeScale;
  ompBin?: string | null;
  skipLockContention?: boolean;
  tempRoot?: string;
  signal?: AbortSignal;
}

interface CounterGlobals {
  __vompSpeedFsCounts?: FsCounts;
  __vompSpeedSqliteCounts?: SqliteCounts;
}

const DEFAULT_CHECKOUT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

const activeProbeTempDirs = new Set<string>();
const activeProbeChildren = new Set<ChildProcess>();

interface MainLoopProbeLockWaiter {
  acquire: () => void;
  aborted: boolean;
}

let mainLoopProbeLocked = false;
const mainLoopProbeWaiters: MainLoopProbeLockWaiter[] = [];

function assertProbeNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error('Main-loop probe interrupted during shutdown.');
  }
}

function releaseMainLoopProbeLock(): void {
  while (mainLoopProbeWaiters.length > 0) {
    const next = mainLoopProbeWaiters.shift();
    if (!next) break;
    if (!next.aborted) {
      next.acquire();
      return;
    }
  }
  mainLoopProbeLocked = false;
}

async function withMainLoopProbeLock<T>(
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  assertProbeNotAborted(signal);
  if (mainLoopProbeLocked) {
    await new Promise<void>((resolveWait, rejectWait) => {
      const waiter: MainLoopProbeLockWaiter = {
        aborted: false,
        acquire: () => {
          signal?.removeEventListener('abort', onAbort);
          resolveWait();
        },
      };
      const onAbort = (): void => {
        waiter.aborted = true;
        const index = mainLoopProbeWaiters.indexOf(waiter);
        if (index >= 0) mainLoopProbeWaiters.splice(index, 1);
        rejectWait(new Error('Main-loop probe interrupted during shutdown.'));
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      mainLoopProbeWaiters.push(waiter);
    });
  } else {
    mainLoopProbeLocked = true;
  }

  try {
    assertProbeNotAborted(signal);
    return await fn();
  } finally {
    releaseMainLoopProbeLock();
  }
}

function createProbeTempDir(prefix: string, baseDir?: string): string {
  const dir = realpathSync(mkdtempSync(join(baseDir ?? tmpdir(), prefix)));
  activeProbeTempDirs.add(dir);
  return dir;
}

async function removeProbeTempDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  activeProbeTempDirs.delete(dir);
}

function trackProbeChild(child: ChildProcess): () => void {
  activeProbeChildren.add(child);
  const untrack = (): void => {
    activeProbeChildren.delete(child);
  };
  child.once('exit', untrack);
  child.once('close', untrack);
  return untrack;
}

export function cleanupActiveMainLoopProbesSync(): void {
  for (const child of activeProbeChildren) {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    } catch {
      // Ignore already-exited child processes.
    }
  }
  activeProbeChildren.clear();

  for (const dir of [...activeProbeTempDirs]) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      activeProbeTempDirs.delete(dir);
    } catch {
      if (!existsSync(dir)) {
        activeProbeTempDirs.delete(dir);
      }
    }
  }
}

function counterGlobals(): CounterGlobals {
  return globalThis as unknown as CounterGlobals;
}

function emptyFsCounts(): FsCounts {
  return {
    readdir: 0,
    stat: 0,
    lstat: 0,
    open: 0,
    readFile: 0,
    createReadStream: 0,
    realpathSync: 0,
  };
}

function resetFsCounts(): FsCounts {
  const counts = emptyFsCounts();
  counterGlobals().__vompSpeedFsCounts = counts;
  return counts;
}

function readFsCounts(): FsCounts {
  return { ...(counterGlobals().__vompSpeedFsCounts ?? emptyFsCounts()) };
}

function resetSqliteCounts(): SqliteCounts {
  const counts: SqliteCounts = { opens: 0, prepares: 0, queries: [] };
  counterGlobals().__vompSpeedSqliteCounts = counts;
  return counts;
}

function readSqliteCounts(): SqliteCounts {
  const current = counterGlobals().__vompSpeedSqliteCounts;
  return current
    ? { opens: current.opens, prepares: current.prepares, queries: [...current.queries] }
    : { opens: 0, prepares: 0, queries: [] };
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * fraction));
  return sorted[idx] ?? 0;
}

export function collectHostMetadata(checkoutRoot: string = DEFAULT_CHECKOUT): HostMetadata {
  let gitHead: string | null = null;
  let gitDirty = false;
  try {
    gitHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: checkoutRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
  } catch {
    gitHead = null;
  }
  try {
    const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
      cwd: checkoutRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    gitDirty = status.length > 0;
  } catch {
    gitDirty = false;
  }
  const cpuList = os.cpus();
  return {
    timestamp: new Date().toISOString(),
    gitHead,
    gitDirty,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    cpus: cpuList.length,
    cpuModel: cpuList[0]?.model ?? null,
    totalMemoryMiB: Math.round(os.totalmem() / (1024 * 1024)),
    loadAvg: os.loadavg().map(value => Math.round(value * 1000) / 1000),
  };
}

export async function measureEventLoop<T>(fn: () => T | Promise<T>): Promise<TimedResult<T>> {
  const eld = monitorEventLoopDelay({ resolution: 1 });
  eld.enable();
  await sleep(10);
  eld.reset();
  await sleep(5);

  const cpuStart = process.cpuUsage();
  const wallStart = performance.now();
  let result: T;
  try {
    result = await fn();
  } finally {
    // Capture at least one post-work poll turn before disabling the histogram.
    await sleep(10);
    eld.disable();
  }
  const wallMs = performance.now() - wallStart;
  const cpu = process.cpuUsage(cpuStart);

  const samples = eld.count;
  const eventLoopLag: EventLoopLagStats =
    samples === 0
      ? { samples: 0, minMs: null, meanMs: null, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null }
      : {
          samples,
          minMs: roundMs(eld.min / 1e6),
          meanMs: roundMs(eld.mean / 1e6),
          p50Ms: roundMs(eld.percentile(50) / 1e6),
          p95Ms: roundMs(eld.percentile(95) / 1e6),
          p99Ms: roundMs(eld.percentile(99) / 1e6),
          maxMs: roundMs(eld.max / 1e6),
        };

  return {
    result,
    wallMs: roundMs(wallMs),
    cpuUserMs: roundMs(cpu.user / 1000),
    cpuSystemMs: roundMs(cpu.system / 1000),
    eventLoopLag,
  };
}

function stripResult<T>(timed: TimedResult<T>): TimedMetrics {
  return {
    wallMs: timed.wallMs,
    cpuUserMs: timed.cpuUserMs,
    cpuSystemMs: timed.cpuSystemMs,
    eventLoopLag: timed.eventLoopLag,
  };
}

interface BundleOptions {
  checkoutRoot: string;
  outFile: string;
  entryContents: string;
  shimEnvForOmp?: boolean;
  countFs?: boolean;
  countSqlite?: boolean;
  signal?: AbortSignal;
}

async function bundleTarget(options: BundleOptions): Promise<string> {
  const { checkoutRoot, outFile, entryContents, shimEnvForOmp = false, countFs = false, countSqlite = false, signal } =
    options;
  assertProbeNotAborted(signal);

  const plugin: Plugin = {
    name: 'vomp-speed-main-probe',
    setup(buildApi) {
      buildApi.onResolve({ filter: /^electron$/ }, () => ({
        path: 'electron',
        namespace: 'vomp-electron-shim',
      }));
      buildApi.onLoad({ filter: /.*/, namespace: 'vomp-electron-shim' }, () => ({
        contents: `
          function requireUserData() {
            const dir = process.env.VOMP_SPEED_USER_DATA;
            if (!dir) throw new Error('VOMP_SPEED_USER_DATA must be set for isolated speed probes.');
            return dir;
          }
          export const app = {
            getPath(name) {
              return requireUserData();
            },
            getVersion() { return '0.8.15'; },
            isPackaged: false,
          };
          export const BrowserWindow = { getAllWindows: () => [] };
          export const ipcMain = { handle: () => {}, removeHandler: () => {} };
          export default { app, BrowserWindow, ipcMain };
        `,
        loader: 'js',
      }));

      if (shimEnvForOmp) {
        buildApi.onResolve({ filter: /^\.\.\/env(?:\.ts)?$/ }, args => {
          const normalized = args.importer.replaceAll('\\', '/');
          if (normalized.includes('/src/main/omp/')) {
            return { path: 'vomp-synthetic-env', namespace: 'vomp-env-shim' };
          }
          return null;
        });
        buildApi.onLoad({ filter: /.*/, namespace: 'vomp-env-shim' }, () => ({
          contents: `
            export async function userEnv() {
              const agentDir = process.env.VOMP_SPEED_AGENT_DIR;
              if (!agentDir) throw new Error('VOMP_SPEED_AGENT_DIR must be set for isolated session probe.');
              return {
                PATH: process.env.PATH ?? '',
                PI_CODING_AGENT_DIR: agentDir,
              };
            }
            export function ptyEnv(env) {
              const out = {};
              for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
              return out;
            }
          `,
          loader: 'js',
        }));
      }

      if (countFs) {
        buildApi.onResolve({ filter: /^node:fs(\/promises)?$/, namespace: 'fs-counter' }, args => ({
          path: args.path,
          external: true,
        }));
        buildApi.onResolve({ filter: /^node:fs(\/promises)?$/ }, args => ({
          path: args.path,
          namespace: 'fs-counter',
        }));
        buildApi.onLoad({ filter: /^node:fs$/, namespace: 'fs-counter' }, () => ({
          contents: `
            import * as real from 'node:fs';
            export * from 'node:fs';
            function bump(key) {
              const counts = globalThis.__vompSpeedFsCounts;
              if (counts) counts[key] = (counts[key] ?? 0) + 1;
            }
            export function createReadStream(...args) {
              bump('createReadStream');
              return real.createReadStream(...args);
            }
            export function realpathSync(...args) {
              bump('realpathSync');
              return real.realpathSync(...args);
            }
            export default { ...real, createReadStream, realpathSync };
          `,
          loader: 'js',
        }));
        buildApi.onLoad({ filter: /^node:fs\/promises$/, namespace: 'fs-counter' }, () => ({
          contents: `
            import * as real from 'node:fs/promises';
            export * from 'node:fs/promises';
            function bump(key) {
              const counts = globalThis.__vompSpeedFsCounts;
              if (counts) counts[key] = (counts[key] ?? 0) + 1;
            }
            export function readdir(...args) { bump('readdir'); return real.readdir(...args); }
            export function stat(...args) { bump('stat'); return real.stat(...args); }
            export function lstat(...args) { bump('lstat'); return real.lstat(...args); }
            export function open(...args) { bump('open'); return real.open(...args); }
            export function readFile(...args) { bump('readFile'); return real.readFile(...args); }
            export default { ...real, readdir, stat, lstat, open, readFile };
          `,
          loader: 'js',
        }));
      }

      if (countSqlite) {
        buildApi.onResolve({ filter: /^node:sqlite$/, namespace: 'sqlite-counter' }, args => ({
          path: args.path,
          external: true,
        }));
        buildApi.onResolve({ filter: /^node:sqlite$/ }, args => ({
          path: args.path,
          namespace: 'sqlite-counter',
        }));
        buildApi.onLoad({ filter: /^node:sqlite$/, namespace: 'sqlite-counter' }, () => ({
          contents: `
            import * as real from 'node:sqlite';
            export * from 'node:sqlite';
            export class DatabaseSync extends real.DatabaseSync {
              constructor(...args) {
                super(...args);
                const counts = globalThis.__vompSpeedSqliteCounts;
                if (counts) counts.opens++;
              }
              prepare(sql, ...rest) {
                const counts = globalThis.__vompSpeedSqliteCounts;
                if (counts) {
                  counts.prepares++;
                  counts.queries.push(String(sql));
                }
                return super.prepare(sql, ...rest);
              }
            }
            export default { ...real, DatabaseSync };
          `,
          loader: 'js',
        }));
      }
    },
  };

  const built = await build({
    stdin: {
      contents: entryContents,
      resolveDir: checkoutRoot,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile: outFile,
    write: false,
    alias: {
      '@shared': join(checkoutRoot, 'src/shared'),
    },
    external: ['node:*'],
    plugins: [plugin],
    logLevel: 'silent',
  });

  assertProbeNotAborted(signal);
  const outputFile = built.outputFiles[0];
  if (!outputFile) {
    throw new Error(`esbuild produced no output for ${outFile}`);
  }
  await mkdir(resolve(outFile, '..'), { recursive: true });
  await writeFile(outFile, outputFile.contents);

  return outFile;
}

async function withEnv(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<void>,
): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of saved.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

interface SessionsBundleApi {
  allSessions(): Promise<
    {
      id: string;
      file: string;
      cwd: string;
      title: string | null;
      preview: string | null;
      pinned?: boolean;
      previousSessionIds?: string[];
    }[]
  >;
  listProjects(): Promise<{ path: string; sessionCount: number }[]>;
  recentSessions(limit: number): Promise<unknown[]>;
  listSessions(cwd: string): Promise<unknown[]>;
  findSessionFile(sessionId: string): Promise<string | null>;
  sessionsDir(env?: NodeJS.ProcessEnv): string;
  userEnv(): Promise<NodeJS.ProcessEnv>;
}

async function runSessionsProbeUnlocked(options: ProbeOptions = {}): Promise<SessionsProbeReport> {
  assertProbeNotAborted(options.signal);
  const checkoutRoot = options.checkoutRoot ?? DEFAULT_CHECKOUT;
  const scale: ProbeScale = options.scale ?? 'default';
  const root = createProbeTempDir('vomp-speed-main-sessions-', options.tempRoot);

  try {
    const projectCount = scale === 'quick' ? 3 : 6;
    const expandedProjectCount = scale === 'quick' ? 2 : 4;
    const regularPerProject = scale === 'quick' ? 3 : 10;
    const continuationChains = scale === 'quick' ? 1 : 2;
    const contEntriesCount = scale === 'quick' ? 90 : 1150;
    const contPayloadPad = 'x'.repeat(scale === 'quick' ? 2200 : 2500);

    const agentDir = join(root, 'agent');
    const sessionsRoot = join(agentDir, 'sessions');
    const userDataDir = join(root, 'userData');
    const projectsRoot = join(root, 'projects');
    await mkdir(sessionsRoot, { recursive: true });
    await mkdir(userDataDir, { recursive: true });
    await mkdir(projectsRoot, { recursive: true });

    const projectPaths: string[] = [];
    for (let p = 0; p < projectCount; p++) {
      const dir = join(projectsRoot, `proj-${p}`);
      await mkdir(dir, { recursive: true });
      projectPaths.push(await realpath(dir));
    }

    let totalFiles = 0;
    let totalBytes = 0;
    let continuationBytes = 0;
    const regularIds: string[] = [];
    const byte0Ids = new Set<string>();
    let latePreviewId = '';
    let chromeSessionId = '';
    const continuationFiles: { parentId: string; contId: string; contFile: string }[] = [];
    let baseTime = 1793952000000;

    const writeSessionFile = async (file: string, lines: string[]): Promise<number> => {
      const content = lines.join('\n') + '\n';
      await writeFile(file, content, 'utf8');
      const size = Buffer.byteLength(content, 'utf8');
      totalFiles++;
      totalBytes += size;
      return size;
    };

    const padText = 'Regular session line payload for realistic file sizing. '.repeat(20);

    for (let p = 0; p < projectCount; p++) {
      const projectCwd = projectPaths[p]!;
      const bucketDir = join(sessionsRoot, `--proj-${p}--`);
      await mkdir(bucketDir, { recursive: true });

      for (let i = 0; i < regularPerProject; i++) {
        const id = `reg-p${p}-s${i}`;
        regularIds.push(id);
        const lines: string[] = [];
        const hasByte0Title = i % 2 === 0;
        if (hasByte0Title) {
          byte0Ids.add(id);
          lines.push(JSON.stringify({ type: 'title', title: `Byte0 Title ${id}` }));
        }
        const createdIso = new Date((baseTime += 5000)).toISOString();
        lines.push(
          JSON.stringify({
            type: 'session',
            id,
            cwd: projectCwd,
            timestamp: createdIso,
            ...(hasByte0Title ? {} : { title: `Header Title ${id}` }),
          }),
        );

        const isLatePreview = p === 0 && i === regularPerProject - 1;
        if (isLatePreview) {
          latePreviewId = id;
          lines.push(
            JSON.stringify({
              type: 'custom_message',
              id: `${id}-big-custom`,
              parentId: null,
              timestamp: new Date((baseTime += 1000)).toISOString(),
              customType: 'context-seed',
              content: 'P'.repeat(72 * 1024),
              display: false,
            }),
          );
        }

        const firstPromptText = isLatePreview
          ? `Late preview prompt for ${id}`
          : `Prompt for ${id}: inspect module ${i}`;
        lines.push(
          JSON.stringify({
            type: 'message',
            id: `${id}-u0`,
            parentId: null,
            timestamp: new Date((baseTime += 1000)).toISOString(),
            message: { role: 'user', content: [{ type: 'text', text: firstPromptText }], timestamp: baseTime },
          }),
        );

        const turns = scale === 'quick' ? 4 : 17;
        for (let t = 0; t < turns; t++) {
          lines.push(
            JSON.stringify({
              type: 'message',
              id: `${id}-a${t}`,
              parentId: `${id}-u0`,
              timestamp: new Date((baseTime += 1000)).toISOString(),
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: `Reply ${t}: ${padText}` }],
                timestamp: baseTime,
              },
            }),
          );
          lines.push(
            JSON.stringify({
              type: 'message',
              id: `${id}-u${t + 1}`,
              parentId: `${id}-a${t}`,
              timestamp: new Date((baseTime += 1000)).toISOString(),
              message: {
                role: 'user',
                content: [{ type: 'text', text: `Follow-up ${t}: ${padText}` }],
                timestamp: baseTime,
              },
            }),
          );
        }

        await writeSessionFile(join(bucketDir, `2026-11-06_${id}.jsonl`), lines);
      }

      if (p === 0) {
        chromeSessionId = 'chrome-origin-session';
        await writeSessionFile(join(bucketDir, '2026-11-06_chrome-origin.jsonl'), [
          JSON.stringify({
            type: 'session',
            id: chromeSessionId,
            cwd: projectCwd,
            timestamp: new Date((baseTime += 1000)).toISOString(),
            title: 'Chrome side panel session',
            origin: 'chrome',
          }),
          JSON.stringify({
            type: 'message',
            id: 'chrome-u0',
            parentId: null,
            timestamp: new Date((baseTime += 1000)).toISOString(),
            message: { role: 'user', content: 'Should be excluded', timestamp: baseTime },
          }),
        ]);
      }

      if (p < continuationChains) {
        const parentId = `cont-parent-${p}`;
        const contId = `cont-child-${p}`;
        const sharedTurnId = `cont-shared-turn-${p}`;
        const parentLines: string[] = [
          JSON.stringify({
            type: 'session',
            id: parentId,
            cwd: projectCwd,
            timestamp: new Date((baseTime += 1000)).toISOString(),
            title: `Continuation chain ${p}`,
          }),
          JSON.stringify({
            type: 'message',
            id: `${parentId}-u0`,
            parentId: null,
            timestamp: new Date((baseTime += 1000)).toISOString(),
            message: { role: 'user', content: `Start chain ${p}`, timestamp: baseTime },
          }),
        ];
        const parentEntryCount = scale === 'quick' ? 20 : 120;
        for (let k = 0; k < parentEntryCount; k++) {
          parentLines.push(
            JSON.stringify({
              type: 'message',
              id: `${parentId}-m${k}`,
              parentId: `${parentId}-u0`,
              timestamp: new Date((baseTime += 1000)).toISOString(),
              message: { role: 'assistant', content: [{ type: 'text', text: contPayloadPad }], timestamp: baseTime },
            }),
          );
        }
        const sharedLine = JSON.stringify({
          type: 'message',
          id: sharedTurnId,
          parentId: `${parentId}-m${parentEntryCount - 1}`,
          timestamp: new Date((baseTime += 1000)).toISOString(),
          message: { role: 'assistant', content: [{ type: 'text', text: `Shared turn ${p}` }], timestamp: baseTime },
        });
        parentLines.push(sharedLine);
        await writeSessionFile(join(bucketDir, `2026-11-06_${parentId}.jsonl`), parentLines);

        const contLines: string[] = [
          JSON.stringify({
            type: 'session',
            id: contId,
            cwd: projectCwd,
            timestamp: new Date((baseTime += 1000)).toISOString(),
            title: `Continuation chain ${p}`,
            continuationOf: parentId,
          }),
          JSON.stringify({
            type: 'message',
            id: `${contId}-u0`,
            parentId: null,
            timestamp: new Date((baseTime += 1000)).toISOString(),
            message: { role: 'user', content: `Continued chain ${p}`, timestamp: baseTime },
          }),
          sharedLine,
        ];
        for (let k = 0; k < contEntriesCount; k++) {
          contLines.push(
            JSON.stringify({
              type: 'message',
              id: `${contId}-m${k}`,
              parentId: sharedTurnId,
              timestamp: new Date((baseTime += 1000)).toISOString(),
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: `Chunk ${k}: ${contPayloadPad}` }],
                timestamp: baseTime,
              },
            }),
          );
        }
        const contFile = join(bucketDir, `2026-11-06_${contId}.jsonl`);
        const contBytes = await writeSessionFile(contFile, contLines);
        continuationBytes += contBytes;
        continuationFiles.push({ parentId, contId, contFile });
      }
    }

    const pinnedIds = [
      ...regularIds.slice(0, Math.min(5, regularIds.length)),
      ...(continuationFiles[0] ? [continuationFiles[0].parentId] : []),
    ];
    await writeFile(join(agentDir, 'session-pins.json'), JSON.stringify(pinnedIds), 'utf8');
    await writeFile(
      join(userDataDir, 'preferences.json'),
      JSON.stringify({
        setupCompleted: true,
        archivedSessions: regularIds.length > 1 ? [regularIds[regularIds.length - 1]] : [],
        extraProjects: [],
      }),
      'utf8',
    );

    const bundleFile = await bundleTarget({
      checkoutRoot,
      outFile: join(root, 'bundles', 'sessions-probe.mjs'),
      entryContents: `
        export { allSessions, listProjects, recentSessions, listSessions, findSessionFile } from './src/main/omp/sessions.ts';
        export { sessionsDir } from './src/main/omp/paths.ts';
        export { userEnv } from './src/main/omp/sessions-env-reexport-placeholder';
      `.replace(
        "export { userEnv } from './src/main/omp/sessions-env-reexport-placeholder';",
        "export async function userEnv() { return { PATH: process.env.PATH ?? '', PI_CODING_AGENT_DIR: process.env.VOMP_SPEED_AGENT_DIR }; }",
      ),
      shimEnvForOmp: true,
      countFs: true,
      signal: options.signal,
    });

    let report: SessionsProbeReport | null = null;
    await withEnv(
      {
        VOMP_SPEED_USER_DATA: userDataDir,
        VOMP_SPEED_AGENT_DIR: agentDir,
      },
      async () => {
        const api = (await import(pathToFileURL(bundleFile).href)) as SessionsBundleApi;
        const resolvedEnv = await api.userEnv();
        const resolvedSessionsDir = await realpath(api.sessionsDir(resolvedEnv));
        const expectedSessionsDir = await realpath(sessionsRoot);
        if (resolvedSessionsDir !== expectedSessionsDir || !resolvedSessionsDir.startsWith(root)) {
          throw new Error(
            `Isolation failure: sessionsDir resolved to ${resolvedSessionsDir}, expected ${expectedSessionsDir}`,
          );
        }

        const expectedConversations = projectCount * regularPerProject + continuationChains;

        resetFsCounts();
        const coldScan = await measureEventLoop(() => api.allSessions());
        const coldFs = readFsCounts();
        const conversations = coldScan.result;

        const byId = new Map(conversations.map(item => [item.id, item]));
        const byte0SampleId = [...byte0Ids][0];
        const byte0Sample = byte0SampleId ? byId.get(byte0SampleId) : undefined;
        const lateSample = byId.get(latePreviewId);
        const firstChain = continuationFiles[0];
        const contSummary = firstChain ? byId.get(firstChain.contId) : undefined;
        const pinnedCount = conversations.filter(item => item.pinned).length;

        const invariants = {
          observedConversations: conversations.length,
          expectedConversations,
          chromeSessionExcluded: !byId.has(chromeSessionId),
          byte0TitlePreserved: byte0Sample?.title === `Byte0 Title ${byte0SampleId}`,
          continuationFolded:
            Boolean(firstChain) &&
            !byId.has(firstChain!.parentId) &&
            Boolean(contSummary?.previousSessionIds?.includes(firstChain!.parentId)),
          latePreviewRecovered: lateSample?.preview === `Late preview prompt for ${latePreviewId}`,
          pinnedCountMatches: pinnedCount === pinnedIds.length,
        };

        const expandedProjects = projectPaths.slice(0, expandedProjectCount);
        const runFanOut = async (): Promise<number> => {
          const wave1 = await Promise.all([
            api.listProjects(),
            api.recentSessions(36),
            api.listSessions(projectPaths[0]!),
            api.findSessionFile(firstChain?.contId ?? regularIds[0]!),
          ]);
          const wave2 = await Promise.all(expandedProjects.map(p => api.listSessions(p)));
          return wave1.length + wave2.length;
        };

        resetFsCounts();
        const steadyFanOut = await measureEventLoop(runFanOut);
        const steadyFs = readFsCounts();

        const appendAndBumpMtime = async (file: string, suffix: string): Promise<void> => {
          const line =
            JSON.stringify({
              type: 'message',
              id: `appended-${suffix}`,
              parentId: null,
              timestamp: new Date(Date.now()).toISOString(),
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: `Appended turn ${suffix} for F-13 rescan timing.` }],
                timestamp: Date.now(),
              },
            }) + '\n';
          await appendFile(file, line, 'utf8');
          const info = await stat(file);
          const nextTime = new Date(info.mtimeMs + 2000);
          await utimes(file, nextTime, nextTime);
        };

        const targetContFile = firstChain!.contFile;
        await appendAndBumpMtime(targetContFile, 'single');
        resetFsCounts();
        const appendRescanSingle = await measureEventLoop(() => api.allSessions());
        const appendSingleFs = readFsCounts();

        await appendAndBumpMtime(targetContFile, 'fanout');
        resetFsCounts();
        const appendFanOut = await measureEventLoop(runFanOut);
        const appendFanOutFs = readFsCounts();

        report = {
          fixture: {
            projectCount,
            expandedProjectCount,
            regularFiles: projectCount * regularPerProject,
            continuationChains,
            totalFiles,
            totalBytes,
            continuationBytes,
          },
          invariants,
          coldScan: { ...stripResult(coldScan), fsCounts: coldFs, resultCount: conversations.length },
          steadyFanOut: { ...stripResult(steadyFanOut), fsCounts: steadyFs, resultCount: steadyFanOut.result },
          appendRescanSingle: {
            ...stripResult(appendRescanSingle),
            fsCounts: appendSingleFs,
            resultCount: appendRescanSingle.result.length,
          },
          appendFanOut: { ...stripResult(appendFanOut), fsCounts: appendFanOutFs, resultCount: appendFanOut.result },
        };
      },
    );

    return report!;
  } finally {
    await removeProbeTempDir(root);
  }
}

export function runSessionsProbe(options: ProbeOptions = {}): Promise<SessionsProbeReport> {
  return withMainLoopProbeLock(options.signal, () => runSessionsProbeUnlocked(options));
}

interface RecapsBundleApi {
  readSessionRecaps(file: string, sessionId: string): { id: string; kind: string; text: string }[] | null | Promise<{ id: string; kind: string; text: string }[] | null>;
}

async function runRecapsProbeUnlocked(options: ProbeOptions = {}): Promise<RecapsProbeReport> {
  assertProbeNotAborted(options.signal);
  const checkoutRoot = options.checkoutRoot ?? DEFAULT_CHECKOUT;
  const scale: ProbeScale = options.scale ?? 'default';
  const root = createProbeTempDir('vomp-speed-main-recaps-', options.tempRoot);

  try {
    const activeTabCount = scale === 'quick' ? 3 : 5;
    const rowsPerTab = scale === 'quick' ? 10 : 40;
    const historicalRows = scale === 'quick' ? 30 : 200;
    const pollRounds = scale === 'quick' ? 5 : 20;

    const historyDir = join(root, 'history');
    await mkdir(historyDir, { recursive: true });
    const dbPath = join(historyDir, 'history.db');

    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE IF NOT EXISTS session_recaps (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          cwd TEXT NOT NULL,
          recap TEXT NOT NULL,
          created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
        );
        CREATE INDEX IF NOT EXISTS idx_session_recaps_session ON session_recaps(session_id, created_at);
      `);
      db.exec('BEGIN');
      const insert = db.prepare(
        'INSERT INTO session_recaps (session_id, cwd, recap, created_at) VALUES (?, ?, ?, ?)',
      );
      const baseEpoch = 1793952000;
      for (let t = 0; t < activeTabCount; t++) {
        for (let r = 0; r < rowsPerTab; r++) {
          insert.run(`tab-${t}`, `/tmp/proj-${t}`, `Recap ${r} for tab-${t}: finished check ${r}.`, baseEpoch + r);
        }
      }
      for (let b = 0; b < 5; b++) {
        insert.run('tab-0', '/tmp/proj-0', '   \n\t  ', baseEpoch + rowsPerTab + b + 1);
      }
      for (let h = 0; h < historicalRows; h++) {
        insert.run(`hist-${h % 25}`, '/tmp/proj-hist', `Historical recap ${h}.`, baseEpoch - h - 1);
      }
      db.exec('COMMIT');
      // Extra uncheckpointed WAL transaction so history.db-wal exists on disk.
      insert.run('tab-1', '/tmp/proj-1', 'Latest WAL recap for tab-1.', baseEpoch + rowsPerTab + 10);
    } finally {
      db.close();
    }

    const walBytesInitial = await stat(`${dbPath}-wal`).then(info => info.size, () => 0);

    const bundleFile = await bundleTarget({
      checkoutRoot,
      outFile: join(root, 'bundles', 'recaps-probe.mjs'),
      entryContents: `export { readSessionRecaps } from './src/main/omp/host-observations.ts';`,
      countSqlite: true,
      signal: options.signal,
    });
    const api = (await import(pathToFileURL(bundleFile).href)) as RecapsBundleApi;
    const tabIds = Array.from({ length: activeTabCount }, (_, idx) => `tab-${idx}`);

    resetSqliteCounts();
    const coldPoll = await measureEventLoop(async () => {
      let valid = 0;
      for (const id of tabIds) {
        const res = await api.readSessionRecaps(dbPath, id);
        if (Array.isArray(res) && res.length === 1 && res[0]?.kind === 'recap') valid++;
      }
      return valid;
    });
    const coldSqlite = readSqliteCounts();

    resetSqliteCounts();
    const singleTick = await measureEventLoop(async () => {
      for (const id of tabIds) {
        await api.readSessionRecaps(dbPath, id);
      }
      return tabIds.length;
    });
    const singleTickSqlite = readSqliteCounts();

    resetSqliteCounts();
    const steadyBurst = await measureEventLoop(async () => {
      let calls = 0;
      for (let round = 0; round < pollRounds; round++) {
        for (const id of tabIds) {
          await api.readSessionRecaps(dbPath, id);
          calls++;
        }
        await sleep(2);
      }
      return calls;
    });
    const steadySqlite = readSqliteCounts();

    const updatedText = 'Fresh WAL recap after append check.';
    const writer = new DatabaseSync(dbPath);
    try {
      writer.exec('PRAGMA wal_autocheckpoint = 0;');
      writer
        .prepare('INSERT INTO session_recaps (session_id, cwd, recap, created_at) VALUES (?, ?, ?, ?)')
        .run('tab-0', '/tmp/proj-0', updatedText, 1793959999);
    } finally {
      writer.close();
    }
    const walBytesAfterAppend = await stat(`${dbPath}-wal`).then(info => info.size, () => 0);

    resetSqliteCounts();
    const walRefresh = await measureEventLoop(() => api.readSessionRecaps(dbPath, 'tab-0'));
    const walSqlite = readSqliteCounts();
    const observedUpdatedRecap =
      Array.isArray(walRefresh.result) && walRefresh.result[0]?.text === updatedText;

    return {
      fixture: {
        activeTabCount,
        rowsPerTab,
        historicalRows,
        pollRounds,
        walBytesInitial,
      },
      coldPoll: {
        ...stripResult(coldPoll),
        sqliteOpens: coldSqlite.opens,
        validNoticeCount: coldPoll.result,
      },
      singleTickActiveTabs: {
        ...stripResult(singleTick),
        sqliteOpens: singleTickSqlite.opens,
        calls: singleTick.result,
      },
      steadyBurstPoll: {
        ...stripResult(steadyBurst),
        calls: steadyBurst.result,
        perCallMs: roundMs(steadyBurst.wallMs / Math.max(1, steadyBurst.result)),
        sqliteOpens: steadySqlite.opens,
      },
      walAppendRefresh: {
        ...stripResult(walRefresh),
        observedUpdatedRecap,
        walBytesAfterAppend,
        sqliteOpens: walSqlite.opens,
      },
    };
  } finally {
    await removeProbeTempDir(root);
  }
}

export function runRecapsProbe(options: ProbeOptions = {}): Promise<RecapsProbeReport> {
  return withMainLoopProbeLock(options.signal, () => runRecapsProbeUnlocked(options));
}

interface MnemopiBundleApi {
  listMnemopiEntries(
    path: string,
    key: string,
    options: { query?: string; limit?: number; offset?: number },
  ): { entries: unknown[]; total: number } | Promise<{ entries: unknown[]; total: number }>;
  deleteMnemopiEntry(
    path: string,
    ref: { backend: 'mnemopi'; key: string; kind: 'working' | 'episodic' | 'fact'; item: string },
  ): void | Promise<void>;
  mnemopiScopes(options: {
    dbPath: string;
    bank: string | null;
    knownCwds: readonly string[];
    active: boolean;
  }): Promise<{ entryCount: number }[]>;
}

async function runWithSqliteLockHolder(
  dbPath: string,
  journalMode: 'DELETE' | 'WAL',
  lockStatement: 'BEGIN EXCLUSIVE' | 'BEGIN IMMEDIATE',
  holdMs: number,
  onLocked: () => Promise<void>,
): Promise<void> {
  const script = `
    import { DatabaseSync } from 'node:sqlite';
    const [dbPath, mode, lockStmt, holdRaw] = process.argv.slice(1);
    const holdMs = Number(holdRaw);
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = ' + mode);
    db.exec(lockStmt);
    process.stdout.write('LOCKED\\n');
    setTimeout(() => {
      try { db.exec('COMMIT'); } catch {}
      try { db.close(); } catch {}
      process.exit(0);
    }, holdMs);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, dbPath, journalMode, lockStatement, String(holdMs)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const untrackChild = trackProbeChild(child);
  const exitPromise = once(child, 'exit');
  const hardTimeout = setTimeout(() => {
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore already exited child.
    }
    setTimeout(() => {
      try {
        if (child.exitCode === null) child.kill('SIGKILL');
      } catch {
        // Ignore already exited child.
      }
    }, 500);
  }, holdMs + 3000);

  try {
    let stdout = '';
    const locked = Promise.withResolvers<void>();
    child.stdout.on('data', chunk => {
      stdout += String(chunk);
      if (stdout.includes('LOCKED')) locked.resolve();
    });
    child.once('exit', code => {
      if (!stdout.includes('LOCKED')) {
        locked.reject(new Error(`SQLite lock holder exited early with code ${code ?? 'null'}`));
      }
    });
    await locked.promise;
    await onLocked();
  } finally {
    clearTimeout(hardTimeout);
    if (child.exitCode === null && child.signalCode === null) {
      const exited = await Promise.race([exitPromise.then(() => true), sleep(holdMs + 1000, false)]);
      if (!exited) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore.
        }
        const termExited = await Promise.race([exitPromise.then(() => true), sleep(1000, false)]);
        if (!termExited) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore.
          }
          await exitPromise;
        }
      }
    } else {
      await exitPromise;
    }
    untrackChild();
  }
}

async function runMnemopiProbeUnlocked(options: ProbeOptions = {}): Promise<MnemopiProbeReport> {
  assertProbeNotAborted(options.signal);
  const checkoutRoot = options.checkoutRoot ?? DEFAULT_CHECKOUT;
  const scale: ProbeScale = options.scale ?? 'default';
  const root = createProbeTempDir('vomp-speed-main-mnemopi-', options.tempRoot);

  try {
    const sharedWorkingRows = scale === 'quick' ? 120 : 700;
    const sharedEpisodicRows = scale === 'quick' ? 80 : 500;
    const sharedFactRows = scale === 'quick' ? 50 : 300;
    const sharedAnnotations = scale === 'quick' ? 60 : 400;
    const secondaryBankRows = scale === 'quick' ? 30 : 150;
    const needleTarget = scale === 'quick' ? 10 : 35;
    const iterations = scale === 'quick' ? 3 : 10;
    const holdMs = scale === 'quick' ? 180 : 200;

    const fixtureSql = await readFile(
      join(checkoutRoot, 'src/main/features/memory/fixtures/mnemopi-bank.sql'),
      'utf8',
    );
    const insertStart = fixtureSql.search(/^INSERT INTO\s/m);
    if (insertStart <= 0) throw new Error('Could not extract DDL from mnemopi-bank.sql');
    const ddl = fixtureSql.slice(0, insertStart);

    const memoryDir = join(root, 'memory');
    const secondaryDir = join(memoryDir, 'banks', 'proj_bench_1');
    const syntheticProj = join(root, 'proj-bench-1');
    await mkdir(secondaryDir, { recursive: true });
    await mkdir(syntheticProj, { recursive: true });

    const dbPath = join(memoryDir, 'mnemopi.db');
    const secondaryDbPath = join(secondaryDir, 'mnemopi.db');
    const needle = 'needle-quantum-benchmark';
    let needleRows = 0;

    const populateBank = (
      targetPath: string,
      workingCount: number,
      episodicCount: number,
      factCount: number,
      annotCount: number,
      cwd: string,
      includeNeedles: boolean,
    ): string => {
      const db = new DatabaseSync(targetPath);
      let firstWorkingId = '';
      try {
        db.exec(ddl);
        db.exec('BEGIN');
        const insertWorking = db.prepare(
          `INSERT INTO working_memory (id, content, source, timestamp, session_id, metadata_json, memory_type, temporal_tags, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const insertEpisodic = db.prepare(
          `INSERT INTO episodic_memory (id, content, source, timestamp, session_id, metadata_json, memory_type, temporal_tags, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const insertFact = db.prepare(
          `INSERT INTO facts (fact_id, session_id, subject, predicate, object, timestamp, source_msg_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const insertAnnot = db.prepare(
          `INSERT INTO annotations (memory_id, kind, value, source, created_at) VALUES (?, ?, ?, ?, ?)`,
        );

        const baseMs = 1793952000000;
        const meta = JSON.stringify({ cwd });
        const workingNeedleQuota = includeNeedles ? Math.ceil(needleTarget * 0.5) : 0;
        const episodicNeedleQuota = includeNeedles ? Math.floor(needleTarget * 0.3) : 0;
        const factNeedleQuota = includeNeedles ? needleTarget - workingNeedleQuota - episodicNeedleQuota : 0;

        for (let i = 0; i < workingCount; i++) {
          const id = `wm_${String(i).padStart(5, '0')}`;
          if (i === 0) firstWorkingId = id;
          const hasNeedle = i < workingNeedleQuota;
          if (hasNeedle) needleRows++;
          const ts = new Date(baseMs + i * 1000).toISOString();
          insertWorking.run(
            id,
            `Working memory note ${i}: ${hasNeedle ? needle + ' ' : ''}module analysis and test hygiene check.`,
            'coding-agent-transcript',
            ts,
            `sess-${i % 8}`,
            meta,
            'episode',
            '["2026-11"]',
            ts,
          );
        }

        for (let i = 0; i < episodicCount; i++) {
          const id = `ep_${String(i).padStart(5, '0')}`;
          const hasNeedle = i < episodicNeedleQuota;
          if (hasNeedle) needleRows++;
          const ts = new Date(baseMs + (workingCount + i) * 1000).toISOString();
          insertEpisodic.run(
            id,
            `Episodic summary ${i}: ${hasNeedle ? needle + ' ' : ''}consolidated context summary for benchmark.`,
            'consolidation',
            ts,
            `sess-${i % 8}`,
            meta,
            'summary',
            '["2026-11"]',
            ts,
          );
        }

        for (let i = 0; i < factCount; i++) {
          const id = `fact_${String(i).padStart(5, '0')}`;
          const hasNeedle = i < factNeedleQuota;
          if (hasNeedle) needleRows++;
          const ts = new Date(baseMs + (workingCount + episodicCount + i) * 1000).toISOString();
          insertFact.run(
            id,
            `sess-${i % 8}`,
            `subject_${i}`,
            'tracks',
            hasNeedle ? `${needle} invariant ${i}` : `benchmark invariant ${i}`,
            ts,
            `wm_${String(i % Math.max(1, workingCount)).padStart(5, '0')}`,
            ts,
          );
        }

        for (let i = 0; i < annotCount; i++) {
          const memId = `wm_${String(i % Math.max(1, workingCount)).padStart(5, '0')}`;
          insertAnnot.run(memId, 'topic', `tag_${i % 25}`, 'benchmark', '2026-11-06 12:00:00');
        }

        db.exec('COMMIT');
      } finally {
        db.close();
      }
      return firstWorkingId;
    };

    const firstWorkingId = populateBank(
      dbPath,
      sharedWorkingRows,
      sharedEpisodicRows,
      sharedFactRows,
      sharedAnnotations,
      syntheticProj,
      true,
    );
    populateBank(secondaryDbPath, secondaryBankRows, 0, 0, 0, syntheticProj, false);

    const bundleFile = await bundleTarget({
      checkoutRoot,
      outFile: join(root, 'bundles', 'mnemopi-probe.mjs'),
      entryContents: `
        export { listMnemopiEntries, deleteMnemopiEntry, mnemopiScopes } from './src/main/features/memory/mnemopi.ts';
      `,
      countSqlite: true,
      signal: options.signal,
    });
    const api = (await import(pathToFileURL(bundleFile).href)) as MnemopiBundleApi;

    const runQueryBenchmark = async (query: string): Promise<MnemopiQueryMetrics> => {
      const samples: number[] = [];
      let totalRows = 0;
      let returnedRows = 0;
      resetSqliteCounts();
      const timed = await measureEventLoop(async () => {
        for (let i = 0; i < iterations; i++) {
          const start = performance.now();
          const res = await api.listMnemopiEntries(dbPath, '~shared', { query, limit: 50, offset: 0 });
          samples.push(performance.now() - start);
          totalRows = res.total;
          returnedRows = res.entries.length;
        }
      });
      const sqlCounts = readSqliteCounts();
      const sorted = samples.toSorted((a, b) => a - b);
      const meanMs = samples.reduce((sum, v) => sum + v, 0) / Math.max(1, samples.length);
      return {
        iterations,
        meanMs: roundMs(meanMs),
        p95Ms: roundMs(percentile(sorted, 0.95)),
        maxMs: roundMs(sorted.at(-1) ?? 0),
        sqliteOpens: sqlCounts.opens,
        totalRows,
        returnedRows,
        usesLikeWildcard: sqlCounts.queries.some(sql => /\bLIKE\s+\?/i.test(sql)),
        eventLoopLag: timed.eventLoopLag,
      };
    };

    const emptyQuery = await runQueryBenchmark('');
    const filteredQuery = await runQueryBenchmark(needle);

    resetSqliteCounts();
    const scopesTimed = await measureEventLoop(() =>
      api.mnemopiScopes({ dbPath, bank: null, knownCwds: [syntheticProj], active: true }),
    );
    const scopesSql = readSqliteCounts();
    const scopesScan = {
      ...stripResult(scopesTimed),
      bankCount: scopesTimed.result.length,
      totalEntries: scopesTimed.result.reduce((sum, scope) => sum + scope.entryCount, 0),
      sqliteOpens: scopesSql.opens,
      usesLikeWildcard: scopesSql.queries.some(sql => /\bLIKE\s+\?/i.test(sql)),
    };

    let readUnderExclusiveLock: MnemopiLockCaseReport | null = null;
    let writeUnderImmediateLock: MnemopiLockCaseReport | null = null;

    if (!options.skipLockContention) {
      assertProbeNotAborted(options.signal);
      const lockReadDb = join(root, 'lock-read.db');
      const lockWriteDb = join(root, 'lock-write.db');
      await copyFile(dbPath, lockReadDb);
      await copyFile(dbPath, lockWriteDb);

      assertProbeNotAborted(options.signal);
      await runWithSqliteLockHolder(lockReadDb, 'DELETE', 'BEGIN EXCLUSIVE', holdMs, async () => {
        assertProbeNotAborted(options.signal);
        resetSqliteCounts();
        const timed = await measureEventLoop(() =>
          api.listMnemopiEntries(lockReadDb, '~shared', { query: '', limit: 20, offset: 0 }),
        );
        const sqlCounts = readSqliteCounts();
        readUnderExclusiveLock = {
          ...stripResult(timed),
          holdMs,
          blockedMainLoop: (timed.eventLoopLag.maxMs ?? 0) >= holdMs * 0.5,
          sqliteOpens: sqlCounts.opens,
        };
      });

      assertProbeNotAborted(options.signal);
      await runWithSqliteLockHolder(lockWriteDb, 'WAL', 'BEGIN IMMEDIATE', holdMs, async () => {
        assertProbeNotAborted(options.signal);
        resetSqliteCounts();
        const timed = await measureEventLoop(() =>
          api.deleteMnemopiEntry(lockWriteDb, {
            backend: 'mnemopi',
            key: '~shared',
            kind: 'working',
            item: firstWorkingId,
          }),
        );
        const sqlCounts = readSqliteCounts();
        writeUnderImmediateLock = {
          ...stripResult(timed),
          holdMs,
          blockedMainLoop: (timed.eventLoopLag.maxMs ?? 0) >= holdMs * 0.5,
          sqliteOpens: sqlCounts.opens,
        };
      });
    }

    return {
      fixture: {
        sharedWorkingRows,
        sharedEpisodicRows,
        sharedFactRows,
        sharedAnnotations,
        secondaryBankRows,
        needleRows,
      },
      emptyQuery,
      filteredQuery,
      scopesScan,
      lockContention: {
        skipped: Boolean(options.skipLockContention),
        readUnderExclusiveLock,
        writeUnderImmediateLock,
      },
    };
  } finally {
    await removeProbeTempDir(root);
  }
}

export function runMnemopiProbe(options: ProbeOptions = {}): Promise<MnemopiProbeReport> {
  return withMainLoopProbeLock(options.signal, () => runMnemopiProbeUnlocked(options));
}

interface ExecResult {
  status: 'ok' | 'timeout' | 'error';
  stdout: string;
  stderr: string;
  reason?: string;
}

function runNodeChild(
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<ExecResult> {
  return new Promise(resolvePromise => {
    let untrackChild: (() => void) | null = null;
    const child = execFile(
      process.execPath,
      args,
      { env, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        untrackChild?.();
        if (!error) {
          resolvePromise({ status: 'ok', stdout, stderr });
          return;
        }
        const killed = (error as NodeJS.ErrnoException & { killed?: boolean }).killed === true;
        resolvePromise({
          status: killed ? 'timeout' : 'error',
          stdout,
          stderr,
          reason: error.message,
        });
      },
    );
    untrackChild = trackProbeChild(child);
  });
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    await access(candidate, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function runColdStartProbeUnlocked(options: ProbeOptions = {}): Promise<ColdStartProbeReport> {
  assertProbeNotAborted(options.signal);
  const checkoutRoot = options.checkoutRoot ?? DEFAULT_CHECKOUT;
  const root = createProbeTempDir('vomp-speed-main-coldstart-', options.tempRoot);

  try {
    const fakeHome = join(root, 'fake-home');
    const coldProfile = join(root, 'cold-profile');
    const dirsRoot = join(root, 'projects');
    const linksRoot = join(root, 'links');
    await mkdir(fakeHome, { recursive: true });
    await mkdir(coldProfile, { recursive: true });
    await mkdir(dirsRoot, { recursive: true });
    await mkdir(linksRoot, { recursive: true });

    const projectDirs: string[] = [];
    for (let i = 0; i < 15; i++) {
      const dir = join(dirsRoot, `proj-${i}`);
      await mkdir(dir, { recursive: true });
      projectDirs.push(dir);
    }

    const symlinkDirs: string[] = [];
    for (let i = 0; i < 5; i++) {
      const linkPath = join(linksRoot, `alias-${i}`);
      try {
        await symlink(projectDirs[i]!, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
        symlinkDirs.push(linkPath);
      } catch {
        symlinkDirs.push(projectDirs[i]!);
      }
    }

    const projectColors: Record<string, string> = {};
    for (let i = 0; i < 10; i++) projectColors[projectDirs[i]!] = 'blue';
    for (let i = 0; i < symlinkDirs.length; i++) projectColors[symlinkDirs[i]!] = 'green';

    await writeFile(
      join(coldProfile, 'preferences.json'),
      JSON.stringify({
        setupCompleted: true,
        extraProjects: projectDirs,
        pinnedProjects: projectDirs.slice(0, 8),
        projectColors,
        newChatFolder: projectDirs[0],
        archivedSessions: ['arch-1', 'arch-2'],
      }),
      'utf8',
    );

    const prefsBundle = await bundleTarget({
      checkoutRoot,
      outFile: join(root, 'bundles', 'prefs-probe.mjs'),
      entryContents: `
        export { getPrefs } from './src/main/prefs.ts';
        export { projectPath } from './src/main/omp/project-path.ts';
      `,
      countFs: true,
      signal: options.signal,
    });

    let prefsLoadReport: ColdStartProbeReport['prefsLoad'] | null = null;
    await withEnv({ VOMP_SPEED_USER_DATA: coldProfile }, async () => {
      resetFsCounts();
      const loadTimed = await measureEventLoop(async () => {
        const mod = (await import(pathToFileURL(prefsBundle).href)) as {
          getPrefs(): { extraProjects: string[] };
          projectPath(input: string): string;
        };
        mod.getPrefs();
        return mod;
      });
      const loadRealpaths = readFsCounts().realpathSync;

      const batchTargets = [...projectDirs, ...symlinkDirs];
      resetFsCounts();
      const batchStart = performance.now();
      for (const target of batchTargets) {
        loadTimed.result.projectPath(target);
      }
      const batchMs = performance.now() - batchStart;
      const batchRealpaths = readFsCounts().realpathSync;

      prefsLoadReport = {
        ...stripResult(loadTimed),
        projectCount: projectDirs.length,
        symlinkCount: symlinkDirs.length,
        realpathSyncCalls: loadRealpaths,
        projectPathBatchMs: roundMs(batchMs),
        projectPathBatchRealpathCalls: batchRealpaths,
      };
    });

    // 2. userEnv probe in isolated child process with synthetic HOME.
    assertProbeNotAborted(options.signal);
    const envBundle = await bundleTarget({
      checkoutRoot,
      outFile: join(root, 'bundles', 'env-probe.mjs'),
      entryContents: `export { userEnv } from './src/main/env.ts';`,
      signal: options.signal,
    });
    const envRunner = `
      import { performance } from 'node:perf_hooks';
      import { pathToFileURL } from 'node:url';
      const mod = await import(pathToFileURL(process.argv[1]).href);
      const start = performance.now();
      const resolved = await mod.userEnv();
      const wallMs = performance.now() - start;
      process.stdout.write(JSON.stringify({ wallMs, envVarCount: Object.keys(resolved).length }));
    `;
    const isWin = process.platform === 'win32';
    const childTempDir = join(root, 'tmp');
    await mkdir(childTempDir, { recursive: true });
    const winEnv: NodeJS.ProcessEnv = {};
    if (isWin) {
      for (const key of ['SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'SystemDrive'] as const) {
        const value = process.env[key];
        if (value !== undefined) winEnv[key] = value;
      }
      const appData = join(fakeHome, 'AppData', 'Roaming');
      const localAppData = join(fakeHome, 'AppData', 'Local');
      await mkdir(appData, { recursive: true });
      await mkdir(localAppData, { recursive: true });
      winEnv.APPDATA = appData;
      winEnv.LOCALAPPDATA = localAppData;
      winEnv.TEMP = childTempDir;
      winEnv.TMP = childTempDir;
    }
    const childBaseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '',
      ...(isWin
        ? winEnv
        : {
            SHELL: process.env.SHELL ?? (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash'),
            TMPDIR: childTempDir,
          }),
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      XDG_CONFIG_HOME: join(fakeHome, '.config'),
      XDG_DATA_HOME: join(fakeHome, '.local/share'),
      LANG: process.env.LANG ?? 'C.UTF-8',
    };
    const envExec = await runNodeChild(['--input-type=module', '-e', envRunner, envBundle], childBaseEnv, 5000);
    let userEnvReport: ColdStartProbeReport['userEnv'];
    if (envExec.status === 'ok') {
      const parsed = JSON.parse(envExec.stdout.trim()) as { wallMs: number; envVarCount: number };
      userEnvReport = {
        status: 'ok',
        platform: process.platform,
        shell: process.platform === 'win32' ? null : (childBaseEnv.SHELL ?? null),
        wallMs: roundMs(parsed.wallMs),
        envVarCount: parsed.envVarCount,
        shellSkippedOnWin32: process.platform === 'win32',
      };
    } else {
      userEnvReport = {
        status: envExec.status,
        platform: process.platform,
        shell: process.platform === 'win32' ? null : (childBaseEnv.SHELL ?? null),
        wallMs: null,
        envVarCount: null,
        shellSkippedOnWin32: process.platform === 'win32',
        reason: envExec.reason ?? envExec.stderr.trim(),
      };
    }

    // 3. locateOmp probe: 20-dir synthetic PATH probe + optional real ompStatus(true).
    assertProbeNotAborted(options.signal);
    const execBundle = await bundleTarget({
      checkoutRoot,
      outFile: join(root, 'bundles', 'executable-probe.mjs'),
      entryContents: `export { resolveExecutable } from './src/main/services/executable.ts';`,
      signal: options.signal,
    });
    const execApi = (await import(pathToFileURL(execBundle).href)) as {
      resolveExecutable(command: string, env?: NodeJS.ProcessEnv): Promise<string | null>;
    };

    const syntheticPathDirs: string[] = [];
    for (let i = 0; i < 20; i++) {
      const dir = join(root, 'path-probe', `dir-${i}`);
      await mkdir(dir, { recursive: true });
      syntheticPathDirs.push(dir);
    }
    const finalBinDir = join(root, 'path-probe', 'dir-final');
    await mkdir(finalBinDir, { recursive: true });
    const dummyName = process.platform === 'win32' ? 'omp.exe' : 'omp';
    const dummyBin = join(finalBinDir, dummyName);
    await writeFile(dummyBin, '#!/bin/sh\necho 19.4.11\n', 'utf8');
    if (process.platform !== 'win32') await chmod(dummyBin, 0o755);
    syntheticPathDirs.push(finalBinDir);

    const probeStart = performance.now();
    await execApi.resolveExecutable('omp', { PATH: syntheticPathDirs.join(delimiter) });
    const pathProbeMs = roundMs(performance.now() - probeStart);

    const explicitOmpBin = typeof options.ompBin === 'string' && options.ompBin.length > 0 ? options.ompBin : null;
    let candidateOmp: string | null = null;
    if (explicitOmpBin !== null) {
      if (await isExecutableFile(explicitOmpBin)) {
        candidateOmp = explicitOmpBin;
      }
    } else {
      const candidates = [
        process.env.VOMP_SPEED_OMP_BIN ?? null,
        process.platform === 'linux' ? '/tmp/vomp-omp-19.4.11/omp-linux-x64' : null,
        await execApi.resolveExecutable('omp', process.env),
      ].filter((value): value is string => Boolean(value));

      for (const candidate of candidates) {
        if (await isExecutableFile(candidate)) {
          candidateOmp = candidate;
          break;
        }
      }
    }

    let locateOmpReport: ColdStartProbeReport['locateOmp'];
    if (!candidateOmp) {
      locateOmpReport = {
        status: 'skipped',
        binaryPath: null,
        version: null,
        supported: null,
        pathProbeDirCount: 20,
        pathProbeMs,
        wallMs: null,
        reason:
          explicitOmpBin !== null
            ? `Explicit --omp binary is missing or not executable: ${explicitOmpBin}`
            : 'No omp binary available (pass --omp or set VOMP_SPEED_OMP_BIN).',
      };
    } else {
      const locateProfile = join(root, 'locate-profile');
      await mkdir(locateProfile, { recursive: true });
      await writeFile(
        join(locateProfile, 'preferences.json'),
        JSON.stringify({ setupCompleted: true, ompPath: candidateOmp }),
        'utf8',
      );
      const locateBundle = await bundleTarget({
        checkoutRoot,
        outFile: join(root, 'bundles', 'locate-probe.mjs'),
        entryContents: `export { ompStatus } from './src/main/omp/locate.ts';`,
        signal: options.signal,
      });
      const locateRunner = `
        import { performance } from 'node:perf_hooks';
        import { pathToFileURL } from 'node:url';
        const mod = await import(pathToFileURL(process.argv[1]).href);
        const start = performance.now();
        const status = await mod.ompStatus(true);
        const wallMs = performance.now() - start;
        process.stdout.write(JSON.stringify({ wallMs, version: status.version, supported: status.supported, found: status.found, problem: status.problem }));
      `;
      const locateExec = await runNodeChild(
        ['--input-type=module', '-e', locateRunner, locateBundle],
        { ...childBaseEnv, VOMP_SPEED_USER_DATA: locateProfile },
        10_000,
      );
      if (locateExec.status === 'ok') {
        const parsed = JSON.parse(locateExec.stdout.trim()) as {
          wallMs: number;
          version: string | null;
          supported: boolean;
          found: boolean;
          problem: string | null;
        };
        locateOmpReport = {
          status: parsed.found ? 'ok' : 'error',
          binaryPath: candidateOmp,
          version: parsed.version,
          supported: parsed.supported,
          pathProbeDirCount: 20,
          pathProbeMs,
          wallMs: roundMs(parsed.wallMs),
          ...(parsed.problem ? { reason: parsed.problem } : {}),
        };
      } else {
        locateOmpReport = {
          status: locateExec.status,
          binaryPath: candidateOmp,
          version: null,
          supported: null,
          pathProbeDirCount: 20,
          pathProbeMs,
          wallMs: null,
          reason: locateExec.reason ?? locateExec.stderr.trim(),
        };
      }
    }

    // 4. mainBundle probe: out/main/index.js bytes, V8 compile time, and cold require() time.
    const mainDir = join(checkoutRoot, 'out/main');
    const mainIndexFile = join(mainDir, 'index.js');
    const preloadIndexFile = join(checkoutRoot, 'out/preload/index.js');
    let mainBundleReport: ColdStartProbeReport['mainBundle'];
    const mainExists = await stat(mainIndexFile).then(info => info.isFile(), () => false);
    if (!mainExists) {
      mainBundleReport = {
        status: 'skipped',
        indexJsBytes: null,
        totalMainBytes: null,
        preloadBytes: null,
        files: [],
        compileMs: null,
        coldRequireMs: null,
        reason: 'out/main/index.js not built (run npm run build).',
      };
    } else {
      const entries = await readdir(mainDir, { withFileTypes: true });
      const files: { name: string; bytes: number }[] = [];
      let totalMainBytes = 0;
      let indexJsBytes = 0;
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const size = (await stat(join(mainDir, entry.name))).size;
        files.push({ name: entry.name, bytes: size });
        totalMainBytes += size;
        if (entry.name === 'index.js') indexJsBytes = size;
      }
      files.sort((a, b) => b.bytes - a.bytes);
      const preloadBytes = await stat(preloadIndexFile).then(info => info.size, () => null);
      const source = await readFile(mainIndexFile, 'utf8');
      const compileStart = performance.now();
      new vm.Script(source, { filename: mainIndexFile });
      const compileMs = roundMs(performance.now() - compileStart);

      const bundleProfile = join(root, 'bundle-profile');
      await mkdir(bundleProfile, { recursive: true });
      const requireRunner = `
        const Module = require('node:module');
        const { performance } = require('node:perf_hooks');
        const target = process.argv[1];
        const profileDir = process.env.VOMP_DEV_PROFILE;
        const noop = () => {};
        const emitter = () => ({ on: noop, once: noop, off: noop, removeListener: noop, emit: noop });
        const electronStub = {
          app: {
            ...emitter(),
            isPackaged: false,
            getPath: () => profileDir,
            setPath: noop,
            getVersion: () => '0.8.15',
            getName: () => 'visual-omp',
            setName: noop,
            requestSingleInstanceLock: () => false,
            whenReady: () => new Promise(() => {}),
            quit: noop,
            exit: noop,
            dock: { setBadge: noop, bounce: () => 0, setMenu: noop },
            setBadgeCount: () => false,
            isReady: () => false,
            setAppUserModelId: noop,
            commandLine: { appendSwitch: noop },
          },
          BrowserWindow: Object.assign(function BrowserWindow() {}, { getAllWindows: () => [], getFocusedWindow: () => null }),
          ClipboardItem: function ClipboardItem() {},
          Menu: { buildFromTemplate: () => ({}), setApplicationMenu: noop },
          Notification: Object.assign(function Notification() {}, { isSupported: () => false }),
          clipboard: { writeText: noop, readText: () => '', writeImage: noop },
          crashReporter: { start: noop, addExtraParameter: noop },
          dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true }), showMessageBox: async () => ({ response: 0 }) },
          ipcMain: { handle: noop, on: noop, removeHandler: noop, removeListener: noop },
          nativeImage: { createFromDataURL: () => ({ isEmpty: () => true }), createFromPath: () => ({ isEmpty: () => true }), createEmpty: () => ({ isEmpty: () => true }) },
          nativeTheme: { ...emitter(), shouldUseDarkColors: false, themeSource: 'system' },
          powerMonitor: { ...emitter() },
          powerSaveBlocker: { start: () => 0, stop: noop, isStarted: () => false },
          protocol: { registerSchemesAsPrivileged: noop, handle: noop },
          shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: noop, trashItem: async () => {} },
          systemPreferences: { ...emitter(), isTrustedAccessibilityClient: () => false },
        };
        const origLoad = Module._load;
        Module._load = function (request, parent, isMain) {
          if (request === 'electron') return electronStub;
          try {
            return origLoad.apply(this, arguments);
          } catch (error) {
            if (request === 'node-pty' && error && error.code === 'ERR_DLOPEN_FAILED') {
              return { spawn: () => { throw new Error('node-pty ABI fallback stub'); } };
            }
            throw error;
          }
        };
        const start = performance.now();
        require(target);
        const coldRequireMs = performance.now() - start;
        process.stdout.write(JSON.stringify({ coldRequireMs }));
        process.exit(0);
      `;
      const reqExec = await runNodeChild(
        ['-e', requireRunner, mainIndexFile],
        { ...childBaseEnv, VOMP_DEV_PROFILE: bundleProfile },
        10_000,
      );
      if (reqExec.status === 'ok') {
        const parsed = JSON.parse(reqExec.stdout.trim()) as { coldRequireMs: number };
        mainBundleReport = {
          status: 'ok',
          indexJsBytes,
          totalMainBytes,
          preloadBytes,
          files,
          compileMs,
          coldRequireMs: roundMs(parsed.coldRequireMs),
        };
      } else {
        mainBundleReport = {
          status: reqExec.status,
          indexJsBytes,
          totalMainBytes,
          preloadBytes,
          files,
          compileMs,
          coldRequireMs: null,
          reason: reqExec.reason ?? reqExec.stderr.trim(),
        };
      }
    }

    return {
      prefsLoad: prefsLoadReport!,
      userEnv: userEnvReport,
      locateOmp: locateOmpReport,
      mainBundle: mainBundleReport,
    };
  } finally {
    await removeProbeTempDir(root);
  }
}

export function runColdStartProbe(options: ProbeOptions = {}): Promise<ColdStartProbeReport> {
  return withMainLoopProbeLock(options.signal, () => runColdStartProbeUnlocked(options));
}

export async function runMainLoopProbes(options: MainLoopRunOptions = {}): Promise<MainLoopReport> {
  const checkoutRoot = options.checkoutRoot ?? DEFAULT_CHECKOUT;
  const scale: ProbeScale = options.scale ?? 'default';
  const selected = options.only && options.only.length > 0 ? options.only : ALL_PROBE_NAMES;
  const host = collectHostMetadata(checkoutRoot);
  const probes: MainLoopProbesMap = {};
  const errors: string[] = [];
  const totalStart = performance.now();

  if (!options.signal?.aborted) {
    try {
      await withMainLoopProbeLock(options.signal, async () => {
        const probeOpts: ProbeOptions = {
          checkoutRoot,
          scale,
          ompBin: options.ompBin ?? null,
          skipLockContention: options.skipLockContention ?? false,
          ...(options.tempRoot !== undefined ? { tempRoot: options.tempRoot } : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        };

        for (const name of selected) {
          if (options.signal?.aborted) break;
          try {
            if (name === 'sessions') {
              probes.sessions = await runSessionsProbeUnlocked(probeOpts);
            } else if (name === 'recaps') {
              probes.recaps = await runRecapsProbeUnlocked(probeOpts);
            } else if (name === 'mnemopi') {
              probes.mnemopi = await runMnemopiProbeUnlocked(probeOpts);
            } else if (name === 'coldStart') {
              probes.coldStart = await runColdStartProbeUnlocked(probeOpts);
            }
          } catch (error) {
            if (options.signal?.aborted) break;
            errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      });
    } catch (error) {
      if (!options.signal?.aborted) {
        throw error;
      }
    }
  }

  return {
    schemaVersion: 1,
    scale,
    host,
    probes,
    totalWallMs: roundMs(performance.now() - totalStart),
    errors,
  };
}
