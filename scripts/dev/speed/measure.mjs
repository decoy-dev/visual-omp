import WebSocket from 'ws';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { SCENARIO_IDS, checkout, prepareScenario } from './scenario.mjs';
import { resolveChromeBinary } from './chrome.mjs';
import { parseMeasureArgs } from './cli.mjs';
import { startWsReplayServer } from './ws-replay-server.mjs';
import {
  cleanupActiveMainLoopProbesSync,
  collectHostMetadata,
  runMainLoopProbes,
} from './main-loop-probes.ts';
import { requireFixture } from '../../live-preview-fixture/environment.mjs';

const options = parseMeasureArgs(process.argv.slice(2));
const {
  headless,
  production,
  sourceRoot,
  seconds,
  output,
  root: electronRoot,
  port: electronPort,
  mainPort: electronMainPort,
  scenarios: selectedScenarios,
  multiScenario,
  includeMainLoop,
  cpuProfile: cpuProfileEnabled,
  allowErrors,
  ompBin,
} = options;

const modeLabel = production
  ? 'headless Chrome production measurement renderer'
  : headless
    ? 'headless Chrome development renderer'
    : 'Electron development renderer';

const ownedTempDirs = new Set();
const shutdownTempDirs = new Set();
const activeResources = {
  vite: null,
  viteListen: null,
  chrome: null,
  page: null,
  main: null,
  wsServer: null,
};
const viteClosePromises = new WeakMap();
let cleaningAll = null;
let shuttingDown = false;
let shutdownExitCode = null;
let signalReceived = false;
let fatalError = null;
let fatalErrorLogged = false;
let rejectionsSilenced = false;
const shutdownController = new AbortController();

function silenceShutdownRejections() {
  if (rejectionsSilenced) return;
  rejectionsSilenced = true;
  process.on('unhandledRejection', () => {});
}

function finishShutdown(fallbackExitCode) {
  if (!signalReceived && fatalError && !fatalErrorLogged) {
    fatalErrorLogged = true;
    console.error(fatalError);
  }
  sweepShutdownTempDirsSync();
  process.exit(shutdownExitCode ?? fallbackExitCode);
}

function registerOwnedTempDir(dir) {
  ownedTempDirs.add(dir);
  shutdownTempDirs.add(dir);
}

function sweepShutdownTempDirsSync() {
  cleanupActiveMainLoopProbesSync();
  for (const dir of new Set([...ownedTempDirs, ...shutdownTempDirs])) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Ignore already-removed directory.
    }
  }
  ownedTempDirs.clear();
  shutdownTempDirs.clear();
}

function assertNotShuttingDown() {
  if (shuttingDown) {
    throw new Error('Measurement interrupted during shutdown.');
  }
}

async function terminateChrome(proc) {
  if (!proc) return;
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const exit = once(proc, 'exit');
  try {
    proc.kill('SIGTERM');
  } catch {
    return;
  }
  const exited = await Promise.race([exit.then(() => true), sleep(3000, false)]);
  if (!exited && proc.exitCode === null && proc.signalCode === null) {
    try {
      proc.kill('SIGKILL');
    } catch {
      return;
    }
    await Promise.race([exit, sleep(2000)]);
  }
}

async function removeTempDir(dir) {
  if (!dir) return;
  ownedTempDirs.delete(dir);
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  if (!shuttingDown) {
    shutdownTempDirs.delete(dir);
  }
}

async function cleanupScenarioResources(resources) {
  if (resources.page) {
    if (!shuttingDown) {
      await Promise.race([resources.page.evaluate('window.__vompSpeedReplay?.stop()').catch(() => {}), sleep(2000)]);
    }
    try {
      resources.page.close();
    } catch {
      // Ignore already-closed page websocket.
    }
    if (activeResources.page === resources.page) activeResources.page = null;
    resources.page = null;
  }
  if (resources.main) {
    try {
      resources.main.close();
    } catch {
      // Ignore already-closed node inspector websocket.
    }
    if (activeResources.main === resources.main) activeResources.main = null;
    resources.main = null;
  }
  if (resources.wsServer) {
    await resources.wsServer.close().catch(() => {});
    if (activeResources.wsServer === resources.wsServer) activeResources.wsServer = null;
    resources.wsServer = null;
  }
  if (resources.chrome) {
    await terminateChrome(resources.chrome);
    if (activeResources.chrome === resources.chrome) activeResources.chrome = null;
    resources.chrome = null;
  }
  await Promise.all([removeTempDir(resources.profile), removeTempDir(resources.scenarioRoot)]);
  resources.profile = null;
  resources.scenarioRoot = null;
}

async function stopViteBundledEsbuild() {
  try {
    const req = createRequire(import.meta.url);
    const vitePkg = req.resolve('vite/package.json');
    const viteEsbuildPath = req.resolve('esbuild', { paths: [dirname(vitePkg)] });
    const viteEsbuild = req(viteEsbuildPath);
    if (typeof viteEsbuild?.stop === 'function') {
      await Promise.race([Promise.resolve(viteEsbuild.stop()).catch(() => {}), sleep(1000)]);
    }
  } catch {
    // Ignore when Vite or its bundled esbuild is unavailable or uninitialized.
  }
}

async function closeViteServer(server) {
  if (!server) return;
  const existing = viteClosePromises.get(server);
  if (existing) return existing;
  const closing = (async () => {
    await Promise.race([server.close().catch(() => {}), sleep(2000)]);
    const envs = server.environments ? Object.values(server.environments) : [];
    if (envs.length > 0) {
      await Promise.race([
        Promise.allSettled(envs.map(env => env?.depsOptimizer?.close?.())),
        sleep(2000),
      ]);
    }
    await stopViteBundledEsbuild();
  })();
  viteClosePromises.set(server, closing);
  return closing;
}

async function cleanupAll() {
  if (cleaningAll) return cleaningAll;
  cleaningAll = (async () => {
    if (activeResources.page) {
      if (!shuttingDown) {
        await Promise.race([
          activeResources.page.evaluate('window.__vompSpeedReplay?.stop()').catch(() => {}),
          sleep(2000),
        ]);
      }
      try {
        activeResources.page.close();
      } catch {
        // Ignore.
      }
      activeResources.page = null;
    }
    if (activeResources.main) {
      try {
        activeResources.main.close();
      } catch {
        // Ignore.
      }
      activeResources.main = null;
    }
    if (activeResources.wsServer) {
      await Promise.race([activeResources.wsServer.close().catch(() => {}), sleep(2000)]);
      activeResources.wsServer = null;
    }
    if (activeResources.chrome) {
      await terminateChrome(activeResources.chrome);
      activeResources.chrome = null;
    }
    if (activeResources.viteListen) {
      await Promise.race([activeResources.viteListen.catch(() => {}), sleep(2000)]);
      activeResources.viteListen = null;
    }
    if (activeResources.vite) {
      const server = activeResources.vite;
      await closeViteServer(server);
      if (activeResources.vite === server) activeResources.vite = null;
    } else if (headless && !production) {
      await stopViteBundledEsbuild();
    }
    const dirs = [...ownedTempDirs];
    ownedTempDirs.clear();
    await Promise.all(
      dirs.map(dir => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})),
    );
  })();
  return cleaningAll;
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    signalReceived = true;
    const signalExitCode = signal === 'SIGINT' ? 130 : 143;
    shutdownExitCode = signalExitCode;
    process.exitCode = signalExitCode;
    if (shuttingDown) return;
    shuttingDown = true;
    shutdownController.abort();
    silenceShutdownRejections();
    void cleanupAll().finally(() => {
      finishShutdown(signalExitCode);
    });
  });
}

process.on('uncaughtException', error => {
  if (shuttingDown) return;
  shuttingDown = true;
  fatalError = error;
  shutdownExitCode ??= 1;
  process.exitCode = shutdownExitCode;
  shutdownController.abort();
  silenceShutdownRejections();
  void cleanupAll().finally(() => {
    finishShutdown(1);
  });
});

process.on('exit', () => {
  try {
    if (
      activeResources.chrome &&
      activeResources.chrome.exitCode === null &&
      activeResources.chrome.signalCode === null
    ) {
      activeResources.chrome.kill('SIGKILL');
    }
  } catch {
    // Ignore already-exited browser process.
  }
  try {
    sweepShutdownTempDirsSync();
  } catch {
    // Ignore cleanup errors during process exit.
  }
});

function formatConsoleArg(arg) {
  if (!arg) return '';
  if (typeof arg.description === 'string') return arg.description;
  if (arg.value !== undefined) return String(arg.value);
  return String(arg.type ?? '');
}

async function connect(url, report) {
  const socket = new WebSocket(url);
  await once(socket, 'open');
  let sequence = 0;
  const pending = new Map();
  socket.on('message', raw => {
    const message = JSON.parse(String(raw));
    if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params?.exceptionDetails ?? {};
      const description = details.exception?.description ?? details.text ?? 'Uncaught exception';
      report.errors.push(description);
      report.pageErrors.push({
        text: details.text ?? description,
        description,
        url: details.url ?? null,
        lineNumber: details.lineNumber ?? null,
        columnNumber: details.columnNumber ?? null,
      });
    } else if (message.method === 'Runtime.consoleAPICalled' && message.params?.type === 'error') {
      const formattedArgs = (message.params.args ?? []).map(formatConsoleArg);
      report.consoleErrors.push({
        type: 'error',
        text: formattedArgs.join(' '),
        args: formattedArgs,
      });
    } else if (message.method === 'Log.entryAdded' && message.params?.entry?.level === 'error') {
      const entry = message.params.entry;
      report.logErrors.push({
        source: entry.source ?? 'other',
        level: entry.level,
        text: entry.text ?? '',
        url: entry.url ?? null,
      });
    }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error(JSON.stringify(message.error)));
    else request.resolve(message.result);
  });
  socket.on('close', () => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('Inspector disconnected'));
    }
    pending.clear();
  });
  const send = (method, params = {}) => {
    const { promise, resolve, reject } = Promise.withResolvers();
    const id = ++sequence;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timed out`));
    }, 60000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
    return promise;
  };
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value;
  };
  const until = async (expression, timeoutMs = 60000) => {
    const deadline = Date.now() + timeoutMs;
    while (!(await evaluate(expression))) {
      if (!allowErrors && report.pageErrors.length > 0) {
        throw new Error(report.pageErrors.at(-1).description);
      }
      if (Date.now() > deadline) throw new Error(`Timed out: ${expression}`);
      await sleep(100);
    }
  };
  return { send, evaluate, until, close: () => socket.close() };
}

async function target(port, type) {
  const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then(response => response.json());
  const match = targets.find(item => item.type === type && !item.url.startsWith('devtools:'));
  if (!match?.webSocketDebuggerUrl) throw new Error(`No ${type} inspector on ${port}`);
  return match;
}

function percentile(sorted, fraction) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * fraction));
  return sorted[idx] ?? null;
}

function summarize(raw, before, after) {
  const wallSeconds = Math.max(raw.wallMs / 1000, 0.0001);
  const sorted = raw.frames.toSorted((a, b) => a - b);
  const summary = {
    ...raw,
    frameCount: sorted.length,
    frameP50Ms: percentile(sorted, 0.5),
    frameP95Ms: percentile(sorted, 0.95),
    frameMaxMs: sorted.at(-1) ?? null,
    framesOver50Ms: sorted.filter(ms => ms > 50).length,
    mainThreadBusyPercent: (100 * (after.TaskDuration - before.TaskDuration)) / wallSeconds,
    scriptMsPerSecond: (1000 * (after.ScriptDuration - before.ScriptDuration)) / wallSeconds,
    layoutMsPerSecond: (1000 * (after.LayoutDuration - before.LayoutDuration)) / wallSeconds,
    styleMsPerSecond: (1000 * (after.RecalcStyleDuration - before.RecalcStyleDuration)) / wallSeconds,
    commitsPerSecond: raw.commits / wallSeconds,
    longTaskCount: raw.longTasks.length,
    longTaskMs: raw.longTasks.reduce((sum, task) => sum + task.duration, 0),
  };
  if (!production) {
    const components = Object.entries(raw.components ?? {})
      .map(([name, data]) => ({ name, ...data, actualMsPerSecond: data.actualMs / wallSeconds }))
      .sort((a, b) => b.actualMs - a.actualMs);
    Object.assign(summary, {
      componentRendersPerUpdate: raw.updates
        ? components.reduce((sum, component) => sum + component.renders, 0) / raw.updates
        : null,
      notificationsPerUpdate: raw.updates ? raw.notifications / raw.updates : null,
      subscriberMax: Math.max(0, ...(raw.subscriberCounts ?? [])),
      topComponents: components.slice(0, 25),
    });
  }
  const paintSamples = raw.keystrokes?.paintMs ?? [];
  if (paintSamples.length > 0) {
    const sortedPaint = paintSamples.toSorted((a, b) => a - b);
    const sortedCommit = (raw.keystrokes?.commitMs ?? []).toSorted((a, b) => a - b);
    const count = paintSamples.length;
    const composerRenders = raw.components?.Composer?.renders ?? null;
    const storageWrites = raw.counters?.['Storage.setItem'] ?? 0;
    const heightZeroWrites = raw.counters?.['Style.heightZeroWrites'] ?? 0;
    summary.keystrokeSummary = {
      count,
      commitCount: sortedCommit.length,
      commitP50Ms: percentile(sortedCommit, 0.5),
      commitP95Ms: percentile(sortedCommit, 0.95),
      commitMaxMs: sortedCommit.at(-1) ?? null,
      paintP50Ms: percentile(sortedPaint, 0.5),
      paintP95Ms: percentile(sortedPaint, 0.95),
      paintMaxMs: sortedPaint.at(-1) ?? null,
      composerRendersPerKeystroke: composerRenders !== null ? composerRenders / count : null,
      storageWritesPerKeystroke: storageWrites / count,
      heightZeroWritesPerKeystroke: heightZeroWrites / count,
    };
  }
  return summary;
}

async function startSharedServer() {
  if (!headless) return null;
  assertNotShuttingDown();
  if (production) {
    const { productionRenderer } = await import('./production.mjs');
    assertNotShuttingDown();
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'vomp-speed-production-')));
    registerOwnedTempDir(workspace);
    const server = await productionRenderer({ sourceRoot, checkout, workspace });
    if (shuttingDown) {
      await closeViteServer(server);
      throw new Error('Measurement interrupted during shutdown.');
    }
    activeResources.vite = server;
    return { url: server.url, productionBuild: server.evidence };
  }
  const { createServer } = await import('vite');
  const { default: react } = await import('@vitejs/plugin-react');
  const { default: tailwindcss } = await import('@tailwindcss/vite');
  const { speedProbe } = await import('./plugin.ts');
  const { speedServerMiddleware } = await import('./production.mjs');
  assertNotShuttingDown();
  const viteCacheDir = realpathSync(mkdtempSync(join(tmpdir(), 'vomp-speed-vite-')));
  registerOwnedTempDir(viteCacheDir);
  const allowedNodeModules = await realpath(join(checkout, 'node_modules'));
  assertNotShuttingDown();
  const beforeSigterm = new Set(process.listeners('SIGTERM'));
  const beforeStdinEnd = new Set(process.stdin.listeners('end'));
  const detachViteListeners = () => {
    for (const fn of process.listeners('SIGTERM')) {
      if (!beforeSigterm.has(fn)) process.removeListener('SIGTERM', fn);
    }
    for (const fn of process.stdin.listeners('end')) {
      if (!beforeStdinEnd.has(fn)) process.stdin.removeListener('end', fn);
    }
  };
  let server;
  try {
    server = await createServer({
      configFile: false,
      root: join(checkout, 'src/renderer'),
      cacheDir: viteCacheDir,
      plugins: [speedProbe(), speedServerMiddleware({ onConfigure: detachViteListeners }), react(), tailwindcss()],
      resolve: {
        alias: {
          '@shared': join(checkout, 'src/shared'),
          '@': join(checkout, 'src/renderer/src'),
          '@oh-my-pi/pi-wire': join(checkout, 'src/shared/wire/index.ts'),
          '@oh-my-pi/pi-utils/marked': 'marked',
          '@oh-my-pi/pi-utils/math-delimiters': join(checkout, 'src/renderer/src/collab/math-delimiters.ts'),
        },
      },
      server: {
        host: '127.0.0.1',
        port: 0,
        hmr: false,
        fs: { allow: [checkout, allowedNodeModules] },
      },
    });
  } finally {
    detachViteListeners();
  }
  activeResources.vite = server;
  if (shuttingDown) {
    await closeViteServer(server);
    if (activeResources.vite === server) activeResources.vite = null;
    throw new Error('Measurement interrupted during shutdown.');
  }
  const listenPromise = server.listen();
  activeResources.viteListen = listenPromise;
  try {
    await listenPromise;
  } finally {
    if (activeResources.viteListen === listenPromise) activeResources.viteListen = null;
  }
  if (shuttingDown) {
    await closeViteServer(server);
    if (activeResources.vite === server) activeResources.vite = null;
    throw new Error('Measurement interrupted during shutdown.');
  }
  return { url: server.resolvedUrls.local[0], productionBuild: null };
}

async function dispatchTextKeystrokes(page, chars, delayMs = 18) {
  for (const ch of chars) {
    await page.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: ch,
      text: ch,
      unmodifiedText: ch,
    });
    await page.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: ch,
    });
    await page.evaluate('new Promise(resolve => requestAnimationFrame(() => resolve()))');
    if (delayMs > 0) await sleep(delayMs);
  }
}

async function dispatchSpecialKey(page, params, delayMs = 18) {
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...params });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: params.key, code: params.code });
  await page.evaluate('new Promise(resolve => requestAnimationFrame(() => resolve()))');
  if (delayMs > 0) await sleep(delayMs);
}

async function runScenario(scenarioId, sharedServer, hostMeta, chromeBinary) {
  const startedAt = new Date().toISOString();
  const report = {
    startedAt,
    timestamp: startedAt,
    host: hostMeta,
    selectedScenarios: [scenarioId],
    scenarioId,
    mode: modeLabel,
    seconds,
    phases: [],
    errors: [],
    pageErrors: [],
    consoleErrors: [],
    logErrors: [],
    notes: [
      scenarioId === 'ws-ipc'
        ? 'Real loopback WebSocket with AES-256-GCM sealing/opening and concurrent IPC calls.'
        : 'Deterministic GuestClient.applyFrameForTest replay, actual controller/store/components.',
      scenarioId === 'ws-ipc'
        ? 'Includes WebSocket frame parsing, WebCrypto AES-GCM decryption, JSON.parse, and IPC traffic.'
        : 'Host, encryption and IPC CPU are excluded. Helper transcript transport is an in-memory incremental byte slice.',
      production
        ? 'Ordinary production React without StrictMode; no component Profiler or subscriber transform. CDP sampler, commit hook and replay frame timing remain measurement overhead.'
        : 'Development React, StrictMode and opt-in profiling add overhead; do not treat as production latency.',
    ],
  };

  if (sharedServer?.productionBuild) {
    report.productionBuild = sharedServer.productionBuild;
  }

  const resources = {
    chrome: null,
    page: null,
    main: null,
    wsServer: null,
    profile: null,
    scenarioRoot: null,
  };

  const metrics = async () =>
    Object.fromEntries((await resources.page.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));

  const phase = async (label, action, duration = 0, captureProfile = false) => {
    await resources.page.evaluate(`window.__vompSpeed.reset(${JSON.stringify(label)})`);
    const before = await metrics();
    const shouldProfile = captureProfile && cpuProfileEnabled;
    if (shouldProfile) await resources.page.send('Profiler.start');
    const started = Date.now();
    await action();
    if (duration) await sleep(duration);
    const after = await metrics();
    const raw = await resources.page.evaluate('window.__vompSpeed.read()');
    if (raw.visibility !== 'visible') {
      throw new Error(`The ${label} capture became hidden. Keep the fixture window visible.`);
    }
    if (shouldProfile) {
      const { profile } = await resources.page.send('Profiler.stop');
      const profileSuffix = multiScenario ? `-${scenarioId}-${label}` : `-${label}`;
      const profilePath = output.replace(/\.json$/, '') + `${profileSuffix}.cpuprofile`;
      await mkdir(dirname(profilePath), { recursive: true });
      await writeFile(profilePath, JSON.stringify(profile));
      const costs = new Map();
      const nodes = new Map(profile.nodes.map(node => [node.id, node]));
      for (const [index, id] of (profile.samples ?? []).entries()) {
        const frame = nodes.get(id)?.callFrame;
        if (!frame) continue;
        const key = JSON.stringify(frame);
        costs.set(key, (costs.get(key) ?? 0) + (profile.timeDeltas?.[index] ?? 1000) / 1000);
      }
      report.profiles ||= [];
      report.profiles.push({
        phase: label,
        file: profilePath,
        topFunctions: [...costs]
          .map(([key, selfMs]) => ({
            ...JSON.parse(key),
            selfMs,
            msPerSecond: selfMs / Math.max((Date.now() - started) / 1000, 0.001),
          }))
          .sort((a, b) => b.selfMs - a.selfMs)
          .slice(0, 80),
      });
    }
    const summary = summarize(raw, before, after);
    report.phases.push(summary);
    console.log(
      `[${scenarioId}] ${label}: busy ${summary.mainThreadBusyPercent.toFixed(1)}%, p95 ${summary.frameP95Ms?.toFixed(1)} ms, ${summary.commitsPerSecond.toFixed(1)} commits/s, ${summary.longTaskCount} long tasks`,
    );
    return summary;
  };

  try {
    let data;
    let url;

    if (headless) {
      assertNotShuttingDown();
      const scenarioRoot = realpathSync(mkdtempSync(join(tmpdir(), 'vomp-speed-')));
      resources.scenarioRoot = scenarioRoot;
      registerOwnedTempDir(scenarioRoot);
      data = await prepareScenario(scenarioRoot, { scenario: scenarioId });
      assertNotShuttingDown();

      if (scenarioId === 'ws-ipc') {
        resources.wsServer = await startWsReplayServer(data);
        activeResources.wsServer = resources.wsServer;
        assertNotShuttingDown();
        data.wsLink = resources.wsServer.link;
        await writeFile(join(data.root, 'speed-scenario.json'), JSON.stringify(data));
        assertNotShuttingDown();
      }

      url = sharedServer.url;
      resources.profile = realpathSync(mkdtempSync(join(tmpdir(), 'vomp-speed-chrome-')));
      registerOwnedTempDir(resources.profile);
      assertNotShuttingDown();
      const binary = chromeBinary ?? resolveChromeBinary();
      resources.chrome = spawn(
        binary,
        [
          '--headless=new',
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-background-timer-throttling',
          '--disable-renderer-backgrounding',
          '--disable-background-networking',
          '--disable-dev-shm-usage',
          '--remote-debugging-port=0',
          `--user-data-dir=${resources.profile}`,
          'about:blank',
        ],
        { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
      );
      activeResources.chrome = resources.chrome;
      assertNotShuttingDown();

      const ready = Promise.withResolvers();
      let text = '';
      const timer = setTimeout(() => ready.reject(new Error(`Chrome did not start: ${text}`)), 20000);
      resources.chrome.once('error', error => {
        clearTimeout(timer);
        ready.reject(error);
      });
      resources.chrome.stderr.on('data', bytes => {
        text += bytes;
        const match = text.match(/DevTools listening on (ws:\/\/\S+)/);
        if (match) {
          clearTimeout(timer);
          ready.resolve(new URL(match[1]));
        }
      });
      const endpoint = await ready.promise;
      const newTarget = await fetch(`http://${endpoint.host}/json/new?about:blank`, { method: 'PUT' }).then(
        response => response.json(),
      );
      resources.page = await connect(newTarget.webSocketDebuggerUrl, report);
      activeResources.page = resources.page;
      const preload = await readFile(new URL('./preload.js', import.meta.url), 'utf8');
      await resources.page.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `window.__speedScenario=${JSON.stringify(data)};\n${preload}`,
      });
    } else {
      await requireFixture(electronRoot);
      data = JSON.parse(await readFile(join(electronRoot, 'speed-scenario.json'), 'utf8'));
      resources.main = await connect((await target(electronMainPort, 'node')).webSocketDebuggerUrl, report);
      activeResources.main = resources.main;
      const identity = await resources.main.evaluate(
        '({agentDir: process.env.PI_CODING_AGENT_DIR, profile: process.env.VOMP_DEV_PROFILE, speed: process.env.VOMP_SPEED})',
      );
      if (
        identity.agentDir !== join(electronRoot, 'home/.omp/agent') ||
        identity.profile !== join(electronRoot, 'app-profile') ||
        identity.speed !== '1'
      ) {
        throw new Error('Inspector is not the explicitly opted-in isolated speed fixture.');
      }
      const selected = await target(electronPort, 'page');
      if (!/^http:\/\/(localhost|127\.0\.0\.1):\d+/.test(selected.url)) {
        throw new Error('A Vite development renderer is required.');
      }
      resources.page = await connect(selected.webSocketDebuggerUrl, report);
      activeResources.page = resources.page;
      url = selected.url;
      const electron = `process.getBuiltinModule('module').createRequire(process.cwd() + '/package.json')('electron')`;
      const challenge = `speed-${Date.now()}-${Math.random()}`;
      await resources.main.evaluate(
        `(async()=>{ const windows=${electron}.BrowserWindow.getAllWindows().filter(w=>w.webContents.getURL()===${JSON.stringify(url)}); if(windows.length!==1)throw Error('Expected one matching fixture window'); await windows[0].webContents.executeJavaScript(${JSON.stringify(`window.__speedIdentity=${JSON.stringify(challenge)}`)}); })()`,
      );
      if ((await resources.page.evaluate('window.__speedIdentity')) !== challenge) {
        throw new Error('Renderer does not belong to verified fixture process.');
      }
    }

    report.root = data.root;
    report.scenario = {
      id: scenarioId,
      availableScenarios: SCENARIO_IDS,
      mainTabId: data.mainTabId ?? 'speed-heavy',
      entries: data.entries.length,
      helperEntries: 350,
      helpers: data.helpers.length,
      provenance: data.provenance,
      streamIntervalMs: data.streamIntervalMs,
      helperIntervalMs: data.helperIntervalMs,
      appendIntervalMs: data.appendIntervalMs,
    };
    report.notes.push(
      'The worker offers text for the requested seconds, then stops text while helpers keep updating. Streaming wallMs includes draining queued updates. Delivery lag distinguishes renderer backlog from a slower producer.',
    );
    report.browser = await resources.page.send('Browser.getVersion');
    await resources.page.send('Runtime.enable');
    await resources.page.send('Page.enable');
    await resources.page.send('Log.enable');
    await resources.page.send('Performance.enable');
    await resources.page.send('Profiler.enable');
    await resources.page.send('Profiler.setSamplingInterval', { interval: 1000 });
    await resources.page.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.__speedProduction=${production};\n` + (await readFile(new URL('./probe.js', import.meta.url), 'utf8')),
    });
    await resources.page.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await resources.page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await resources.page.send('Page.navigate', { url });
    await resources.page.until("!!document.querySelector('[role=log]')");

    const installReplay = async () => {
      if (production) {
        await resources.page.until('typeof window.__vompSpeedInstall === "function"');
        await resources.page.evaluate(`window.__vompSpeedInstall(${JSON.stringify(data)})`);
        report.reactEvidence = await resources.page.evaluate('window.__vompSpeed.reactEvidence()');
        if (
          !report.reactEvidence.renderers.length ||
          report.reactEvidence.renderers.some(renderer => renderer.bundleType !== 0) ||
          !report.reactEvidence.rootModes.length ||
          report.reactEvidence.strictMode
        ) {
          throw new Error('Expected ordinary production React with committed non-StrictMode roots.');
        }
      } else {
        const moduleUrl = '/src/dev/speedReplay.ts';
        await resources.page.evaluate(
          `import(${JSON.stringify(moduleUrl)}).then(module => module.install(${JSON.stringify(data)}))`,
        );
      }
      if (data.helpers.length > 0) {
        await resources.page.until(`window.__vompSpeedReplay?.state().helperCount === ${data.helpers.length}`);
      } else {
        await resources.page.until('Boolean(window.__vompSpeedReplay)');
      }
    };

    if (scenarioId !== 'ws-ipc') {
      await installReplay();
    }

    if ((await resources.page.evaluate('document.visibilityState')) !== 'visible') {
      throw new Error('Keep the fixture window visible and unoccluded during capture.');
    }

    const openMainChat = async (phaseLabel = 'open-heavy', settleMs = 500) => {
      const mainTabId = data.mainTabId ?? 'speed-heavy';
      await phase(
        phaseLabel,
        async () => {
          const timing = await resources.page.evaluate(
            `(async()=>{ const start=performance.now(); await window.__vompSpeedReplay.open(${JSON.stringify(mainTabId)}); const log=document.querySelector('[role=log]'); if(!log?.textContent.includes('Batch')) throw Error('Main transcript is not painted'); return { firstTranscriptPaintMs:performance.now()-start, mountedRows:log.children.length, dataRows:log.querySelectorAll('[data-row]').length, scrollHeight:log.scrollHeight }; })()`,
          );
          report.open = timing;
        },
        settleMs,
      );
    };

    if (scenarioId === 'default') {
      await openMainChat('open-heavy', 500);
      await phase(
        'streaming',
        async () => {
          await resources.page.evaluate(`window.__vompSpeedReplay.start(${seconds})`);
          await sleep(seconds * 1000);
          await resources.page.until('window.__vompSpeedReplay.state().sourceEnded');
          report.streamEndState = await resources.page.evaluate('window.__vompSpeedReplay.state()');
        },
        0,
        true,
      );
      await phase(
        'scrolling',
        async () => {
          for (let step = 0; step < 100; step++) {
            const point = await resources.page.evaluate(
              `(()=>{const log=document.querySelector('[role=log]');const box=log.getBoundingClientRect();return {x:box.x+box.width/2,y:box.y+box.height/2};})()`,
            );
            await resources.page.send('Input.dispatchMouseEvent', {
              type: 'mouseWheel',
              ...point,
              deltaX: 0,
              deltaY: step < 70 ? -650 : 650,
            });
            await sleep(50);
          }
        },
        0,
        true,
      );
      await phase(
        'switch-chat',
        async () => {
          report.switch = await resources.page.evaluate(
            `(async()=>{let start=performance.now();await window.__vompSpeedReplay.open('speed-light');const lightMs=performance.now()-start;start=performance.now();await window.__vompSpeedReplay.open('speed-heavy');return {lightMs,heavyMs:performance.now()-start};})()`,
          );
        },
        500,
      );
      await phase('tasks', () => resources.page.evaluate('window.__vompSpeedReplay.tasks()'), 10000, true);
      report.finalState = await resources.page.evaluate('window.__vompSpeedReplay.state()');
      report.tasksEvidence = await resources.page.evaluate(
        `({ text: document.querySelector('[data-tour="dock"]')?.textContent, helperRows: [...(document.querySelector('[data-tour="dock"]')?.querySelectorAll('li') ?? [])].filter(row => row.textContent.includes('SpeedHelper')).length })`,
      );
      if (report.tasksEvidence.helperRows !== 4) {
        throw new Error('Tasks did not render all four helpers.');
      }
      const streaming = report.phases.find(item => item.label === 'streaming');
      if (
        !streaming?.updates ||
        !streaming.commits ||
        (!production &&
          (!streaming.subscriberMax || !streaming.topComponents.some(component => component.name === 'TranscriptBody')))
      ) {
        throw new Error(
          production
            ? 'Production capture lacks collab updates or React commits.'
            : 'Capture lacks collab updates, subscriber instrumentation or React Profiler commits. Start the fixture with VOMP_SPEED=1.',
        );
      }
    } else if (scenarioId === 'live-preview-dock') {
      const subSeconds = Math.max(2, Math.round(seconds / 2));
      await openMainChat('open-heavy', 500);
      await resources.page.until(
        `Boolean(document.querySelector('[data-tour="dock"]')) && document.querySelectorAll('[data-tour="dock"] [data-output]').length > 0`,
      );
      const outputsCount = await resources.page.evaluate(
        `document.querySelectorAll('[data-tour="dock"] [data-output]').length`,
      );
      await phase(
        'stream-dock-outputs',
        () =>
          resources.page.evaluate(
            `window.__vompSpeedReplay.streamBurst({ seconds: ${subSeconds}, mode: 'text', withHelpers: true })`,
          ),
        200,
        true,
      );
      await resources.page.evaluate(`window.__vompSpeedReplay.showPane('diff')`);
      await resources.page.until(`document.querySelectorAll('[data-tour="dock"] [data-context-changes]').length > 0`);
      const diffFilesCount = await resources.page.evaluate(
        `document.querySelectorAll('[data-tour="dock"] [data-context-changes]').length`,
      );
      await phase(
        'stream-dock-diff',
        () =>
          resources.page.evaluate(
            `window.__vompSpeedReplay.streamBurst({ seconds: ${subSeconds}, mode: 'text', withHelpers: true })`,
          ),
        200,
        true,
      );
      await resources.page.evaluate(`window.__vompSpeedReplay.showPane('tasks')`);
      await resources.page.until(
        `[...(document.querySelector('[data-tour="dock"]')?.querySelectorAll('li') ?? [])].filter(row => row.textContent.includes('SpeedHelper')).length === 4`,
      );
      await phase(
        'stream-dock-tasks',
        () =>
          resources.page.evaluate(
            `window.__vompSpeedReplay.streamBurst({ seconds: ${subSeconds}, mode: 'text', withHelpers: true })`,
          ),
        200,
        true,
      );
      const helperRows = await resources.page.evaluate(
        `[...(document.querySelector('[data-tour="dock"]')?.querySelectorAll('li') ?? [])].filter(row => row.textContent.includes('SpeedHelper')).length`,
      );
      report.dockEvidence = { outputsCount, diffFilesCount, helperRows };
      report.finalState = await resources.page.evaluate('window.__vompSpeedReplay.state()');
    } else if (scenarioId === 'tool-stream') {
      await openMainChat('open-heavy', 500);
      const toolPhase = await phase(
        'tool-streaming',
        () =>
          resources.page.evaluate(
            `window.__vompSpeedReplay.streamBurst({ seconds: ${seconds}, mode: 'tools', withHelpers: true, streamMs: 20, toolUpdateMs: 25, helperMs: 250 })`,
          ),
        200,
        true,
      );
      if (!(toolPhase.frameKinds.tool_execution_start > 0) || !(toolPhase.frameKinds.tool_execution_update > 0)) {
        throw new Error('Tool stream scenario did not emit tool_execution_start and tool_execution_update frames.');
      }
      report.finalState = await resources.page.evaluate('window.__vompSpeedReplay.state()');
    } else if (scenarioId === 'mermaid-stream') {
      await openMainChat('open-heavy', 400);
      await phase(
        'mermaid-open-fence',
        () =>
          resources.page.evaluate(
            `window.__vompSpeedReplay.streamBurst({ seconds: ${Math.min(2, seconds)}, mode: 'mermaid-open', withHelpers: false, appendMs: 0 })`,
          ),
        100,
      );
      await phase(
        'mermaid-post-fence-stream',
        () =>
          resources.page.evaluate(
            `window.__vompSpeedReplay.streamBurst({ seconds: ${seconds}, mode: 'mermaid-post-fence', withHelpers: false, appendMs: 0 })`,
          ),
        100,
        true,
      );
      await phase(
        'mermaid-settled',
        async () => {
          await resources.page.evaluate('window.__vompSpeedReplay.commitCurrentStream()');
          await resources.page.until(
            `document.querySelectorAll('[data-diagram="mermaid"][data-drawn] img').length >= 1 && document.querySelectorAll('[data-diagram="mermaid"][data-pending]').length === 0`,
            20000,
          );
        },
        300,
      );
      report.mermaidEvidence = await resources.page.evaluate(`(() => {
        const all = [...document.querySelectorAll('[data-diagram="mermaid"]')];
        const drawn = all.filter(el => el.hasAttribute('data-drawn') && el.querySelector('img')).length;
        const failed = all.filter(el => !el.hasAttribute('data-drawn') && !el.hasAttribute('data-pending')).length;
        return { totalDiagrams: all.length, drawnDiagrams: drawn, failedDiagrams: failed };
      })()`);
      if (report.mermaidEvidence.drawnDiagrams < 1 || report.mermaidEvidence.failedDiagrams > 0) {
        throw new Error(`Mermaid diagram rendering failed: ${JSON.stringify(report.mermaidEvidence)}`);
      }
      report.finalState = await resources.page.evaluate('window.__vompSpeedReplay.state()');
    } else if (scenarioId === 'ws-ipc') {
      const handshakePhase = await phase(
        'ws-handshake-snapshot',
        async () => {
          await installReplay();
          const timing = await resources.page.evaluate(
            `(async()=>{ const start=performance.now(); await window.__vompSpeedReplay.open('speed-heavy'); const log=document.querySelector('[role=log]'); if(!log?.textContent.includes('Batch')) throw Error('Heavy transcript is not painted'); return { firstTranscriptPaintMs:performance.now()-start, mountedRows:log.children.length, scrollHeight:log.scrollHeight }; })()`,
          );
          report.open = timing;
        },
        300,
      );
      const handshakeWsStats = resources.wsServer.stats();
      if (handshakeWsStats.hellosReceived < 1 || handshakeWsStats.framesSent < 1) {
        throw new Error(`WS handshake did not exchange encrypted worker frames: ${JSON.stringify(handshakeWsStats)}`);
      }
      if ((handshakePhase.counters['SubtleCrypto.decrypt'] ?? 0) > 0) {
        throw new Error(
          `Expected 0 main-thread SubtleCrypto.decrypt calls during WS handshake (A-49), got ${handshakePhase.counters['SubtleCrypto.decrypt']}`,
        );
      }
      const streamPhase = await phase(
        'ws-ipc-streaming',
        async () => {
          const [, ipcStats] = await Promise.all([
            resources.wsServer.startBurst({ seconds }),
            resources.page.evaluate(`window.__vompSpeedReplay.runIpcTraffic(${seconds})`),
          ]);
          await resources.page.until(
            'window.__vompSpeedReplay.state().hasWsDoneNotice',
            Math.max(45000, seconds * 10000),
          );
          report.ipcTrafficStats = ipcStats;
        },
        200,
        true,
      );
      if ((streamPhase.counters['SubtleCrypto.decrypt'] ?? 0) > 0) {
        throw new Error(
          `Expected 0 main-thread SubtleCrypto.decrypt calls during WS streaming (A-49), got ${streamPhase.counters['SubtleCrypto.decrypt']}`,
        );
      }
      await phase(
        'ws-tasks-fetch',
        async () => {
          await resources.page.evaluate(`window.__vompSpeedReplay.showPane('tasks')`);
          await sleep(3000);
        },
        0,
      );
      report.wsServerStats = resources.wsServer.stats();
      if (report.wsServerStats.hellosReceived < 1 || report.wsServerStats.transcriptFetchesServed < 1) {
        throw new Error(`WS replay server stats incomplete: ${JSON.stringify(report.wsServerStats)}`);
      }
      report.finalState = await resources.page.evaluate('window.__vompSpeedReplay.state()');
    } else if (scenarioId === 'composer-typing') {
      await openMainChat('open-heavy', 400);
      await resources.page.evaluate('window.__vompSpeedReplay.seedComposerDrafts()');
      await resources.page.until(
        `(() => { const ta = document.querySelector('[data-tour="composer"] textarea'); return Boolean(ta && !ta.disabled); })()`,
      );
      await resources.page.evaluate(`(() => {
        const ta = document.querySelector('[data-tour="composer"] textarea');
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      })()`);

      const line1 =
        'Measure composer typing responsiveness across multi-tab drafts while resizing textarea height cleanly.';
      const line2 = 'Second line check 1234567';
      const backspaceCount = 10;
      const expectedValue = `${line1}\n${line2.slice(0, line2.length - backspaceCount)}`;

      const typingPhase = await phase(
        'composer-typing',
        async () => {
          await resources.page.evaluate('window.__vompSpeed.trackKeys(true)');
          try {
            await dispatchTextKeystrokes(resources.page, line1, 16);
            await dispatchSpecialKey(
              resources.page,
              { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 8, text: '\r', unmodifiedText: '\r' },
              18,
            );
            await dispatchTextKeystrokes(resources.page, line2, 16);
            for (let b = 0; b < backspaceCount; b++) {
              await dispatchSpecialKey(
                resources.page,
                { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
                16,
              );
            }
          } finally {
            await resources.page.evaluate('window.__vompSpeed.trackKeys(false)');
          }
        },
        150,
        true,
      );

      const typedValue = await resources.page.evaluate(
        `document.querySelector('[data-tour="composer"] textarea')?.value ?? ''`,
      );
      if (typedValue !== expectedValue) {
        throw new Error(
          `Composer textarea mismatch. Expected ${JSON.stringify(expectedValue)}, got ${JSON.stringify(typedValue)}.`,
        );
      }
      if (!typingPhase.keystrokeSummary || typingPhase.keystrokeSummary.count < 100) {
        throw new Error(`Expected >= 100 measured keystrokes, got ${typingPhase.keystrokeSummary?.count ?? 0}.`);
      }

      await phase(
        'composer-mention-typing',
        async () => {
          await resources.page.evaluate('window.__vompSpeed.trackKeys(true)');
          try {
            await dispatchTextKeystrokes(resources.page, ' @motion', 25);
            await resources.page.until(
              `Boolean(document.querySelector('[role="listbox"]') || document.querySelectorAll('[role="option"]').length > 0)`,
              5000,
            );
          } finally {
            await resources.page.evaluate('window.__vompSpeed.trackKeys(false)');
          }
        },
        150,
      );

      report.composerEvidence = await resources.page.evaluate(`(() => {
        const ta = document.querySelector('[data-tour="composer"] textarea');
        const options = document.querySelectorAll('[role="option"]');
        return {
          finalTextLength: ta?.value.length ?? 0,
          mentionPopupOpened: Boolean(document.querySelector('[role="listbox"]') || options.length > 0),
          mentionOptionCount: options.length,
        };
      })()`);
      report.finalState = await resources.page.evaluate('window.__vompSpeedReplay.state()');
    } else if (scenarioId === 'transcript-scroll-500') {
      await openMainChat('open-scroll-500', 500);
      const initialStats = await resources.page.evaluate(`(() => {
        const log = document.querySelector('[role=log]');
        return {
          dataRows: log.querySelectorAll('[data-row]').length,
          contentChildren: log.firstElementChild?.children.length ?? log.children.length,
          scrollHeight: log.scrollHeight,
          scrollTop: log.scrollTop,
        };
      })()`);

      const samples = [];
      let peakDataRows = initialStats.dataRows;
      let earlierLoadsTriggered = 0;
      let previousRows = initialStats.dataRows;
      let reachedTop = false;

      await phase(
        'scroll-500-up-down',
        async () => {
          for (let step = 0; step < 140; step++) {
            const state = await resources.page.evaluate(`(() => {
              const log = document.querySelector('[role=log]');
              const box = log.getBoundingClientRect();
              const hasEarlierButton = [...log.querySelectorAll('button')].some(b => /show earlier/i.test(b.textContent ?? ''));
              return {
                x: box.x + box.width / 2,
                y: box.y + box.height / 2,
                scrollTop: log.scrollTop,
                scrollHeight: log.scrollHeight,
                dataRows: log.querySelectorAll('[data-row]').length,
                contentChildren: log.firstElementChild?.children.length ?? log.children.length,
                hasEarlierButton,
              };
            })()`);
            if (state.dataRows > peakDataRows) peakDataRows = state.dataRows;
            if (state.dataRows > previousRows) {
              earlierLoadsTriggered++;
              previousRows = state.dataRows;
            }
            if (step % 5 === 0) {
              samples.push({
                step,
                direction: 'up',
                scrollTop: state.scrollTop,
                scrollHeight: state.scrollHeight,
                dataRows: state.dataRows,
                contentChildren: state.contentChildren,
              });
            }
            if (state.scrollTop <= 1 && !state.hasEarlierButton) {
              reachedTop = true;
              break;
            }
            await resources.page.send('Input.dispatchMouseEvent', {
              type: 'mouseWheel',
              x: state.x,
              y: state.y,
              deltaX: 0,
              deltaY: -900,
            });
            await sleep(40);
          }

          for (let step = 0; step < 60; step++) {
            const state = await resources.page.evaluate(`(() => {
              const log = document.querySelector('[role=log]');
              const box = log.getBoundingClientRect();
              return {
                x: box.x + box.width / 2,
                y: box.y + box.height / 2,
                scrollTop: log.scrollTop,
                scrollHeight: log.scrollHeight,
                dataRows: log.querySelectorAll('[data-row]').length,
                contentChildren: log.firstElementChild?.children.length ?? log.children.length,
              };
            })()`);
            if (state.dataRows > peakDataRows) peakDataRows = state.dataRows;
            if (step % 5 === 0) {
              samples.push({
                step,
                direction: 'down',
                scrollTop: state.scrollTop,
                scrollHeight: state.scrollHeight,
                dataRows: state.dataRows,
                contentChildren: state.contentChildren,
              });
            }
            await resources.page.send('Input.dispatchMouseEvent', {
              type: 'mouseWheel',
              x: state.x,
              y: state.y,
              deltaX: 0,
              deltaY: 900,
            });
            await sleep(40);
          }
        },
        0,
        true,
      );

      const finalDataRows = await resources.page.evaluate(
        `document.querySelector('[role=log]')?.querySelectorAll('[data-row]').length ?? 0`,
      );
      report.scrollEvidence = {
        entryCount: data.entries.length,
        initialDataRows: initialStats.dataRows,
        peakDataRows,
        finalDataRows,
        reachedTop,
        earlierLoadsTriggered,
        samples,
      };
      if (!reachedTop || peakDataRows <= initialStats.dataRows) {
        throw new Error(`500-entry scroll did not load earlier history to top: ${JSON.stringify(report.scrollEvidence)}`);
      }
      report.finalState = await resources.page.evaluate('window.__vompSpeedReplay.state()');
    }

    if (!multiScenario) {
      report.screenshot = output.replace(/\.json$/, '') + '.png';
      await mkdir(dirname(report.screenshot), { recursive: true });
      await writeFile(
        report.screenshot,
        Buffer.from((await resources.page.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'),
      );
    }

    report.unhandledHeadlessChannels = headless
      ? await resources.page.evaluate('[...window.__speedUnhandled]')
      : undefined;
    if (production) {
      report.reactEvidence = await resources.page.evaluate('window.__vompSpeed.reactEvidence()');
    }

    if (
      !allowErrors &&
      (report.pageErrors.length > 0 || report.consoleErrors.length > 0 || report.logErrors.length > 0)
    ) {
      const firstError =
        report.pageErrors[0]?.description ??
        report.consoleErrors[0]?.text ??
        report.logErrors[0]?.text ??
        'Unknown error';
      throw new Error(
        `Scenario ${scenarioId} recorded browser errors (page=${report.pageErrors.length}, console=${report.consoleErrors.length}, log=${report.logErrors.length}): ${firstError}`,
      );
    }
  } catch (error) {
    if (!shuttingDown) {
      report.failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
      if (resources.page) {
        report.failureContext = await resources.page
          .evaluate('({ text: document.body.innerText.slice(0, 5000), unhandled: [...(window.__speedUnhandled ?? [])] })')
          .catch(() => null);
      }
      console.error(`[${scenarioId}] FAILED:\n${report.failure}`);
    }
  } finally {
    await cleanupScenarioResources(resources);
  }

  return report;
}

function formatSingleSummary(report) {
  const openLine = report.failure
    ? `FAILED: ${report.failure}`
    : report.open
      ? `First transcript paint: ${report.open.firstTranscriptPaintMs.toFixed(1)} ms`
      : 'First transcript paint: n/a';
  const summary =
    [
      report.mode,
      `Scenario (${report.scenarioId}): ${report.root ?? 'n/a'}`,
      openLine,
      ...report.phases.map(
        item =>
          `${item.label}: ${item.mainThreadBusyPercent.toFixed(1)}% busy, p95 ${item.frameP95Ms?.toFixed(1)} ms, ${item.commitsPerSecond.toFixed(1)} commits/s, ${item.longTaskCount} long tasks${production ? '' : `, ${item.notificationsPerUpdate?.toFixed(1) ?? 'n/a'} notifications/update`}`,
      ),
      `Browser errors: page=${report.pageErrors.length}, console=${report.consoleErrors.length}, log=${report.logErrors.length}`,
      `JSON: ${output}`,
    ].join('\n') + '\n';
  const captureWindow =
    report.phases
      .filter(item => item.label === 'streaming')
      .map(
        item =>
          `Offered text burst: ${seconds}s; capture including backlog drain: ${(item.wallMs / 1000).toFixed(1)}s; delivered text updates: ${item.frameKinds.message_update ?? 0}`,
      )
      .join('\n') + '\n';
  const costs = production
    ? 'Component render counts/durations and subscriber metrics: absent (ordinary production React, no transforms).\n'
    : report.phases
        .filter(item => Array.isArray(item.topComponents) && item.topComponents.length > 0)
        .flatMap(item => [
          `${item.label} profiled subtrees (inclusive, overlapping):`,
          ...item.topComponents
            .slice(0, 5)
            .map(
              component =>
                `  ${component.name}: ${component.actualMsPerSecond.toFixed(1)} ms/s, ${component.renders} renders, ${component.commits} commits`,
            ),
        ])
        .join('\n') + '\n';
  return summary + captureWindow + costs;
}

function formatCombinedSummary(combined) {
  const lines = [
    combined.mode,
    `Scenarios (${combined.selectedScenarios.length}): ${combined.selectedScenarios.join(', ')}`,
    `Passed: ${combined.summary.passedScenarios}/${combined.summary.totalScenarios}`,
    `Browser errors: page=${combined.summary.totalPageErrors}, console=${combined.summary.totalConsoleErrors}, log=${combined.summary.totalLogErrors}, unhandledChannels=${combined.summary.totalUnhandledChannels}`,
  ];
  for (const id of combined.selectedScenarios) {
    const item = combined.scenarios[id];
    if (!item) continue;
    lines.push(`- ${id}: ${item.failure ? 'FAILED' : 'OK'} (${item.phases.length} phases)`);
  }
  if (combined.mainProcess) {
    lines.push(
      `Main process probes: ${Object.keys(combined.mainProcess.probes).join(', ')} (errors=${combined.mainProcess.errors.length}, wall=${combined.mainProcess.totalWallMs.toFixed(1)} ms)`,
    );
  }
  lines.push(`JSON: ${output}`);
  return lines.join('\n') + '\n';
}

let finalOutputObject = null;
let finalTextSummary = '';

try {
  const chromeBinary = headless ? resolveChromeBinary() : null;
  const hostMeta = collectHostMetadata(checkout);
  const sharedServer = await startSharedServer();

  if (!multiScenario) {
    const scenarioId = selectedScenarios[0];
    const singleReport = await runScenario(scenarioId, sharedServer, hostMeta, chromeBinary);
    finalOutputObject = singleReport;
    finalTextSummary = formatSingleSummary(singleReport);
    if (!shuttingDown && singleReport.failure) process.exitCode = 1;
  } else {
    const startedAt = new Date().toISOString();
    const scenariosMap = {};
    let passedScenarios = 0;
    let failedScenarios = 0;
    let totalPageErrors = 0;
    let totalConsoleErrors = 0;
    let totalLogErrors = 0;
    let totalUnhandledChannels = 0;

    for (const scenarioId of selectedScenarios) {
      if (shuttingDown) break;
      const scenarioReport = await runScenario(scenarioId, sharedServer, hostMeta, chromeBinary);
      scenariosMap[scenarioId] = scenarioReport;
      if (scenarioReport.failure) failedScenarios++;
      else passedScenarios++;
      totalPageErrors += scenarioReport.pageErrors.length;
      totalConsoleErrors += scenarioReport.consoleErrors.length;
      totalLogErrors += scenarioReport.logErrors.length;
      totalUnhandledChannels += scenarioReport.unhandledHeadlessChannels?.length ?? 0;
    }

    let mainProcess = undefined;
    if (includeMainLoop && !shuttingDown) {
      mainProcess = await runMainLoopProbes({
        checkoutRoot: checkout,
        scale: 'default',
        ompBin,
        signal: shutdownController.signal,
      });
    }

    const mainProcessErrors = mainProcess?.errors.length ?? 0;
    const combined = {
      schemaVersion: 1,
      timestamp: startedAt,
      startedAt,
      mode: modeLabel,
      seconds,
      host: hostMeta,
      selectedScenarios: [...selectedScenarios],
      scenarios: scenariosMap,
      ...(mainProcess ? { mainProcess } : {}),
      summary: {
        totalScenarios: selectedScenarios.length,
        passedScenarios,
        failedScenarios,
        totalPageErrors,
        totalConsoleErrors,
        totalLogErrors,
        totalUnhandledChannels,
        mainProcessErrors,
      },
    };
    finalOutputObject = combined;
    finalTextSummary = formatCombinedSummary(combined);
    if (!shuttingDown && (failedScenarios > 0 || mainProcessErrors > 0)) {
      process.exitCode = 1;
    }
  }
} catch (error) {
  if (!shuttingDown) {
    process.exitCode = 1;
    const failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
    finalOutputObject = { startedAt: new Date().toISOString(), mode: modeLabel, seconds, failure };
    finalTextSummary = `FAILED: ${failure}\n`;
    console.error(failure);
  }
} finally {
  await cleanupAll();
  if (finalOutputObject && !shuttingDown) {
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, JSON.stringify(finalOutputObject, null, 2) + '\n');
    await writeFile(output.replace(/\.json$/, '') + '.txt', finalTextSummary);
    console.log(finalTextSummary);
  }
}

// Vite's native development tooling can retain background handles after close().
// All owned browsers, sockets and servers have been closed before this CLI exits.
if (shuttingDown) {
  finishShutdown(143);
}
process.exit(process.exitCode ?? 0);
