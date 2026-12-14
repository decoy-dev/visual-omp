import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import WebSocket from 'ws';
import { describe, expect, it } from 'vitest';
import { transformSpeedModule } from './plugin';
import { importRoomKey, open as webCryptoOpen, seal as webCryptoSeal } from '../../../src/renderer/src/collab/lib/codec';
import { packEnvelope, parseCollabLink, unpackEnvelope } from '../../../src/renderer/src/collab/lib/link';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const SPEED_DIR = join(REPO_ROOT, 'scripts/dev/speed');

interface ChromeModule {
  chromeCandidates(platform?: NodeJS.Platform, env?: Record<string, string | undefined>): string[];
  resolveChromeBinary(options?: {
    platform?: NodeJS.Platform;
    env?: Record<string, string | undefined>;
    exists?: (path: string) => boolean;
  }): string;
}

interface ParsedMeasureArgs {
  headless: boolean;
  production: boolean;
  sourceRoot: string;
  seconds: number;
  output: string;
  root: string | null;
  port: number | null;
  mainPort: number | null;
  scenarios: string[];
  explicitAll: boolean;
  multiScenario: boolean;
  includeMainLoop: boolean;
  cpuProfile: boolean;
  allowErrors: boolean;
  ompBin: string | null;
}

interface CliModule {
  parseMeasureArgs(argv: string[], options?: { validScenarios?: readonly string[]; checkout?: string }): ParsedMeasureArgs;
  resolveScenarioSelection(
    rawTokens: string[],
    validScenarios?: readonly string[],
  ): { scenarios: string[]; explicitAll: boolean };
}

interface PreparedScenario {
  root: string;
  scenario: string;
  mainTabId: string;
  tabs: { id: string; sessionFile: string }[];
  entries: unknown[];
  helpers: { id: string; file: string; text: string }[];
  state: { isStreaming: boolean };
  prefs: { livePreview: boolean };
  docks: Record<string, { open: boolean; pane: string; width: number }>;
  git: { diff: { files: unknown[] } } | null;
  composerSeed: { drafts: Record<string, string> } | null;
  projectFiles: string[];
  cloneIpc: boolean;
}

interface ScenarioModule {
  SCENARIO_IDS: readonly string[];
  prepareScenario(root?: string, options?: { scenario?: string; wsLink?: string | null }): Promise<PreparedScenario>;
}

interface WsReplayServerHandle {
  link: string;
  port: number;
  roomId: string;
  keyBuf: Buffer;
  writeTokenBuf: Buffer;
  waitForClient(timeoutMs?: number): Promise<void>;
  startBurst(options?: {
    seconds?: number;
    streamMs?: number;
    helperMs?: number;
    appendMs?: number;
    toolUpdateMs?: number;
  }): Promise<void>;
  stats(): {
    connections: number;
    hellosReceived: number;
    framesReceived: number;
    framesSent: number;
    snapshotChunksSent: number;
    transcriptFetchesServed: number;
  };
  close(): Promise<void>;
}

interface WsReplayServerModule {
  sealEnvelope(keyBuf: Buffer, frame: unknown, peerId?: number): Buffer;
  openEnvelope(keyBuf: Buffer, raw: Buffer): { peerId: number; frame: unknown };
  startWsReplayServer(data: PreparedScenario): Promise<WsReplayServerHandle>;
}

async function loadMjs<T>(filename: string): Promise<T> {
  return (await import(pathToFileURL(join(SPEED_DIR, filename)).href)) as T;
}

describe('chrome.mjs', () => {
  it('uses CHROME_BIN override when present and throws when missing', async () => {
    const { resolveChromeBinary } = await loadMjs<ChromeModule>('chrome.mjs');
    const custom = join('custom', 'chrome');
    expect(
      resolveChromeBinary({
        platform: 'linux',
        env: { CHROME_BIN: custom },
        exists: (p: string) => p === custom,
      }),
    ).toBe(custom);
    expect(() =>
      resolveChromeBinary({ platform: 'linux', env: { CHROME_BIN: custom }, exists: () => false }),
    ).toThrow(/CHROME_BIN does not exist/);
  });

  it('uses macOS Chrome default on darwin', async () => {
    const { chromeCandidates, resolveChromeBinary } = await loadMjs<ChromeModule>('chrome.mjs');
    const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    expect(chromeCandidates('darwin', {})).toEqual([mac]);
    expect(resolveChromeBinary({ platform: 'darwin', env: {}, exists: (p: string) => p === mac })).toBe(mac);
  });

  it('walks Linux fallback order and selects first existing binary', async () => {
    const { chromeCandidates, resolveChromeBinary } = await loadMjs<ChromeModule>('chrome.mjs');
    const expected = [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    ];
    expect(chromeCandidates('linux', {})).toEqual(expected);
    expect(
      resolveChromeBinary({
        platform: 'linux',
        env: {},
        exists: (p: string) => p === '/usr/bin/chromium',
      }),
    ).toBe('/usr/bin/chromium');
  });

  it('constructs Windows candidates with path.join and throws clear error if none exist', async () => {
    const { chromeCandidates, resolveChromeBinary } = await loadMjs<ChromeModule>('chrome.mjs');
    const pf = resolve('C-ProgramFiles');
    const pfx86 = resolve('C-ProgramFiles-x86');
    const local = resolve('C-LocalAppData');
    const winCandidates = chromeCandidates('win32', {
      ProgramFiles: pf,
      'ProgramFiles(x86)': pfx86,
      LOCALAPPDATA: local,
    });
    expect(winCandidates).toEqual([
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pfx86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ]);
    expect(
      resolveChromeBinary({
        platform: 'win32',
        env: { LOCALAPPDATA: local },
        exists: (p: string) => p === join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      }),
    ).toBe(join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    expect(() => resolveChromeBinary({ platform: 'linux', env: {}, exists: () => false })).toThrow(
      /No Chrome\/Chromium executable found for linux/,
    );
  });
});

describe('cli.mjs', () => {
  it('preserves backwards-compatible single-scenario defaults', async () => {
    const { parseMeasureArgs } = await loadMjs<CliModule>('cli.mjs');
    const parsed = parseMeasureArgs(['--headless', '--seconds', '3']);
    expect(parsed.headless).toBe(true);
    expect(parsed.production).toBe(false);
    expect(parsed.seconds).toBe(3);
    expect(parsed.scenarios).toEqual(['default']);
    expect(parsed.multiScenario).toBe(false);
    expect(parsed.includeMainLoop).toBe(false);
    expect(parsed.cpuProfile).toBe(true);
    expect(parsed.allowErrors).toBe(false);
  });

  it('supports --scenarios all, --all, repeatable --scenario, --include-main-loop, and --no-cpu-profile', async () => {
    const { parseMeasureArgs } = await loadMjs<CliModule>('cli.mjs');
    const { SCENARIO_IDS } = await loadMjs<ScenarioModule>('scenario.mjs');

    const allParsed = parseMeasureArgs([
      '--headless',
      '--scenarios',
      'all',
      '--include-main-loop',
      '--no-cpu-profile',
      '--allow-errors',
    ]);
    expect(allParsed.scenarios).toEqual([...SCENARIO_IDS]);
    expect(allParsed.multiScenario).toBe(true);
    expect(allParsed.includeMainLoop).toBe(true);
    expect(allParsed.cpuProfile).toBe(false);
    expect(allParsed.allowErrors).toBe(true);

    const subset = parseMeasureArgs([
      '--headless',
      '--scenario',
      'live-preview-dock',
      '--scenarios',
      'ws-ipc,composer-typing',
    ]);
    expect(subset.scenarios).toEqual(['live-preview-dock', 'ws-ipc', 'composer-typing']);
    expect(subset.multiScenario).toBe(true);

    const singleNamed = parseMeasureArgs(['--headless', '--scenario', 'mermaid-stream']);
    expect(singleNamed.scenarios).toEqual(['mermaid-stream']);
    expect(singleNamed.multiScenario).toBe(false);
  });

  it('validates invalid flag combinations and unknown scenario IDs', async () => {
    const { parseMeasureArgs, resolveScenarioSelection } = await loadMjs<CliModule>('cli.mjs');
    expect(() => parseMeasureArgs(['--production'])).toThrow(/--production requires --headless/);
    expect(() => parseMeasureArgs(['--headless', '--source-root', '/tmp/x'])).toThrow(
      /--source-root requires --production/,
    );
    expect(() => parseMeasureArgs(['--headless', '--seconds', '0'])).toThrow(/--seconds must be positive/);
    expect(() => parseMeasureArgs(['--headless', '--scenario', 'does-not-exist'])).toThrow(/Unknown scenario/);
    expect(() => resolveScenarioSelection(['all', 'bad-id'])).toThrow(/Unknown scenario/);
    expect(() => parseMeasureArgs(['--root', '/tmp/x'])).toThrow(/Electron:/);
  });

  it('validates --port and --main-port as integers in 1..65535', async () => {
    const { parseMeasureArgs } = await loadMjs<CliModule>('cli.mjs');
    const fakeRoot = resolve('fake-electron-root');

    expect(() => parseMeasureArgs(['--root', fakeRoot, '--port', '-1', '--main-port', '9229'])).toThrow(
      /--port must be an integer between 1 and 65535/,
    );
    expect(() => parseMeasureArgs(['--root', fakeRoot, '--port', '0', '--main-port', '9229'])).toThrow(
      /--port must be an integer between 1 and 65535/,
    );
    expect(() => parseMeasureArgs(['--root', fakeRoot, '--port', '70000', '--main-port', '9229'])).toThrow(
      /--port must be an integer between 1 and 65535/,
    );
    expect(() => parseMeasureArgs(['--root', fakeRoot, '--port', '9222', '--main-port', '0'])).toThrow(
      /--main-port must be an integer between 1 and 65535/,
    );
    expect(() => parseMeasureArgs(['--root', fakeRoot, '--port', '1.5', '--main-port', '9229'])).toThrow(
      /--port must be an integer between 1 and 65535/,
    );

    const valid = parseMeasureArgs(['--root', fakeRoot, '--port', '9222', '--main-port', '9229']);
    expect(valid.port).toBe(9222);
    expect(valid.mainPort).toBe(9229);
  });
});

describe('preload.js contract smoke', () => {
  it('handles all critical IPC channels without leaving unhandled channels', async () => {
    const source = await readFile(join(REPO_ROOT, 'scripts/dev/speed/preload.js'), 'utf8');
    const scenarioData = {
      root: '/tmp/vomp-preload-test',
      projectPath: '/tmp/vomp-preload-test/work',
      tabs: [
        {
          id: 'speed-heavy',
          title: 'Heavy',
          sessionFile: '/tmp/heavy.jsonl',
          projectPath: '/tmp/vomp-preload-test/work',
        },
        {
          id: 'speed-light',
          title: 'Light',
          sessionFile: '/tmp/light.jsonl',
          projectPath: '/tmp/vomp-preload-test/work',
        },
      ],
      header: {
        type: 'session',
        id: 'speed-heavy',
        cwd: '/tmp/vomp-preload-test/work',
        timestamp: '2026-11-06T00:00:00.000Z',
      },
      entries: [
        {
          type: 'message',
          id: 'm1',
          parentId: null,
          timestamp: '2026-11-06T00:00:01.000Z',
          message: { role: 'user', content: 'hi', timestamp: 1 },
        },
      ],
      light: [
        {
          type: 'message',
          id: 'l1',
          parentId: null,
          timestamp: '2026-11-06T00:00:01.000Z',
          message: { role: 'user', content: 'light', timestamp: 1 },
        },
      ],
      prefs: { livePreview: true },
      docks: { 'speed-heavy': { open: true, pane: 'outputs', width: 440 } },
      projectFiles: ['src/a.ts', 'src/b.ts'],
      cloneIpc: true,
    };

    const ipcCalls: string[] = [];
    const counts = new Map<string, number>();
    const sandbox: Record<string, unknown> = {
      __speedScenario: scenarioData,
      location: { protocol: 'http:', origin: 'http://127.0.0.1:5173' },
      performance,
      structuredClone,
      __vompSpeed: {
        ipc(channel: string) {
          ipcCalls.push(channel);
        },
        count(name: string, delta = 1) {
          counts.set(name, (counts.get(name) ?? 0) + delta);
        },
      },
    };
    sandbox.window = sandbox;
    vm.runInNewContext(source, sandbox);

    const vomp = sandbox.vomp as {
      __speedWrapped: boolean;
      platform: string;
      pathForFile(file: { name?: string }): string;
      on(channel: string, cb: (payload: unknown) => void): () => void;
      invoke(channel: string, ...args: unknown[]): Promise<unknown>;
    };
    const unhandled = sandbox.__speedUnhandled as Set<string>;

    expect(vomp.__speedWrapped).toBe(true);
    expect(vomp.pathForFile({ name: 'demo.png' })).toBe('demo.png');

    const prefEvents: unknown[] = [];
    const off = vomp.on('app:prefs', payload => prefEvents.push(payload));

    const prefs = (await vomp.invoke('app:prefs:get')) as Record<string, unknown>;
    expect(prefs.livePreview).toBe(true);
    expect(prefs.expiredSignInsShown).toEqual([]);
    expect(prefs.colorTheme).toBe('default');
    expect(Array.isArray(prefs.customThemes)).toBe(true);

    const updatedPrefs = (await vomp.invoke('app:prefs:set', { theme: 'dark' })) as Record<string, unknown>;
    expect(updatedPrefs.theme).toBe('dark');
    expect(prefEvents).toHaveLength(1);
    off();

    const info = (await vomp.invoke('app:info')) as Record<string, unknown>;
    expect(info.homeDir).toBe('/tmp/vomp-preload-test/home');
    expect(info.arch).toBe('x64');

    expect(await vomp.invoke('project:paths', ['/a', '/b'])).toEqual(['/a', '/b']);
    const configList = (await vomp.invoke('config:list', scenarioData.projectPath)) as { settings: unknown[] };
    expect(Array.isArray(configList.settings)).toBe(true);

    const refs = (await vomp.invoke('fs:resolveRefs', {
      refs: [scenarioData.projectPath, '/other'],
      bases: [],
    })) as ({ path: string; kind: string } | null)[];
    expect(refs).toEqual([{ path: scenarioData.projectPath, kind: 'folder' }, null]);

    expect(await vomp.invoke('panes:scanMade', ['a', 'b'])).toEqual([[], []]);
    const grant = (await vomp.invoke('preview:grant', '/tmp/chart.png')) as { url: string; token: string };
    expect(grant.url).toMatch(/^http:\/\/127\.0\.0\.1:5173\/__vomp_speed_preview\/speed-grant-\d+\.png$/);
    expect(await vomp.invoke('preview:prepare', grant.token)).toEqual({
      ok: true,
      policy: { scripts: false, network: false },
    });

    const channelsToVerify: [string, unknown[]][] = [
      ['omp:status', []],
      ['sessions:projects', []],
      ['sessions:recent', [36]],
      ['sessions:list', [scenarioData.projectPath]],
      ['sessions:read', ['/tmp/heavy.jsonl']],
      ['sessions:read', ['/tmp/light.jsonl']],
      ['sessions:size', ['/tmp/heavy.jsonl']],
      ['sessions:ownership', ['/tmp/heavy.jsonl']],
      ['native:snapshot', ['speed-replay']],
      ['config:get', ['foo']],
      ['config:approval', [scenarioData.projectPath]],
      ['config:roles', [scenarioData.projectPath]],
      ['usage:limits', []],
      ['extensions:spend', [7]],
      ['git:repo', [scenarioData.projectPath]],
      ['git:status', [scenarioData.projectPath]],
      ['git:diff', [scenarioData.projectPath]],
      ['git:log', [scenarioData.projectPath]],
      ['fs:files', [scenarioData.projectPath]],
      ['preview:watch', [{ folder: scenarioData.projectPath }]],
      ['composer:assist', ['hello']],
      ['composer:slashCommands', []],
      ['window:ready', []],
      ['updates:omp:installed', []],
      ['updates:omp:lastRun', []],
      ['updates:app:outcome', []],
    ];
    for (const [channel, args] of channelsToVerify) {
      await vomp.invoke(channel, ...args);
    }

    expect([...unhandled]).toEqual([]);
    expect(ipcCalls.length).toBeGreaterThan(25);
    expect(counts.get('ipc.eventsEmitted')).toBe(1);
  });
});

describe('scenario.mjs all 7 scenarios', () => {
  it('prepares every scenario ID with exact scenario-specific configuration', async () => {
    const { SCENARIO_IDS, prepareScenario } = await loadMjs<ScenarioModule>('scenario.mjs');
    const tempBase = await mkdtemp(join(tmpdir(), 'vomp-speed-test-scenarios-'));
    try {
      for (const id of SCENARIO_IDS) {
        const subDir = await mkdtemp(join(tempBase, `${id}-`));
        const data = await prepareScenario(subDir, { scenario: id });
        expect(data.scenario).toBe(id);
        expect(data.tabs.every(t => t.id.startsWith('speed-'))).toBe(true);

        if (id === 'default') {
          expect(data.docks).toEqual({});
          expect(data.prefs.livePreview).toBe(false);
          expect(data.entries).toHaveLength(1400);
          expect(data.helpers).toHaveLength(4);
        } else if (id === 'live-preview-dock') {
          expect(data.prefs.livePreview).toBe(true);
          expect(data.docks['speed-heavy']).toEqual({ open: true, pane: 'outputs', width: 440 });
          expect(data.git?.diff.files).toHaveLength(6);
          expect(data.entries.length).toBeGreaterThan(1400);
        } else if (id === 'tool-stream') {
          expect(data.prefs.livePreview).toBe(true);
          expect(data.docks['speed-heavy']).toEqual({ open: true, pane: 'tasks', width: 440 });
        } else if (id === 'ws-ipc') {
          expect(data.cloneIpc).toBe(true);
          expect(data.prefs.livePreview).toBe(true);
          expect(data.git?.diff.files).toHaveLength(6);
        } else if (id === 'composer-typing') {
          expect(data.state.isStreaming).toBe(false);
          expect(Object.keys(data.composerSeed?.drafts ?? {})).toHaveLength(8);
          expect(data.projectFiles).toHaveLength(2000);
        } else if (id === 'transcript-scroll-500') {
          expect(data.mainTabId).toBe('speed-scroll-500');
          expect(data.entries).toHaveLength(500);
          expect(data.helpers).toHaveLength(0);
        }
      }

      await expect(prepareScenario(undefined, { scenario: 'invalid-scenario' })).rejects.toThrow(/Unknown scenario/);
    } finally {
      await rm(tempBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe('plugin.ts AST transforms', () => {
  it('instruments real target renderer files cleanly including 0-param, memo, ObjectMethod, and nested functions', async () => {
    const readSrc = (rel: string) => readFile(join(REPO_ROOT, 'src/renderer/src', rel), 'utf8');

    const statusBar = transformSpeedModule(
      await readSrc('shell/StatusBar.tsx'),
      join(REPO_ROOT, 'src/renderer/src/shell/StatusBar.tsx'),
    );
    expect(statusBar?.code).toContain('function OmpItem() {');
    expect(statusBar?.code).toContain('export function StatusBar() {');
    expect(statusBar?.code).toContain('__speedCreate(__speedBody_StatusBar, null)');
    expect(statusBar?.code).toContain('__speedCreate(__speedBody_OmpItem, null)');

    const tracker = transformSpeedModule(
      await readSrc('features/live-preview/Tracker.tsx'),
      join(REPO_ROOT, 'src/renderer/src/features/live-preview/Tracker.tsx'),
    );
    expect(tracker?.code).toContain('export function Tracker() {');
    expect(tracker?.code).toContain('id: "LivePreviewTracker"');
    expect(tracker?.code).toContain('.cost("LivePreviewTracker.run"');

    const store = transformSpeedModule(
      await readSrc('features/live-preview/store.ts'),
      join(REPO_ROOT, 'src/renderer/src/features/live-preview/store.ts'),
    );
    expect(store?.code).toContain('.cost("useLivePreview.update"');

    const markdown = transformSpeedModule(
      await readSrc('transcript/Markdown.tsx'),
      join(REPO_ROOT, 'src/renderer/src/transcript/Markdown.tsx'),
    );
    expect(markdown?.code).toContain('id: "Markdown"');
    expect(markdown?.code).toContain('id: "StreamingMarkdown"');

    const diffPane = transformSpeedModule(
      await readSrc('features/panes/DiffPane.tsx'),
      join(REPO_ROOT, 'src/renderer/src/features/panes/DiffPane.tsx'),
    );
    expect(diffPane?.code).toContain('id: "DiffPane"');
    expect(diffPane?.code).toContain('id: "DiffView"');
    expect(diffPane?.code).toContain('id: "FileSection"');

    const codec = transformSpeedModule(
      await readSrc('collab/lib/codec.ts'),
      join(REPO_ROOT, 'src/renderer/src/collab/lib/codec.ts'),
    );
    expect(codec?.code).toContain('.cost("collab.codec.open"');
    expect(codec?.code).toContain('.cost("collab.codec.asStrict"');
    expect(codec?.code).not.toContain('(window');

    const derive = transformSpeedModule(
      await readSrc('features/panes/derive.ts'),
      join(REPO_ROOT, 'src/renderer/src/features/panes/derive.ts'),
    );
    expect(derive?.code).toContain('.cost("transcriptItems"');
    expect(derive?.code).toContain('.cost("todoUpdates"');
    expect(derive?.code).toContain('.cost("fileEdits"');
    expect(derive?.code).toContain('.cost("chatOutputs"');

    const session = transformSpeedModule(
      await readSrc('state/session.ts'),
      join(REPO_ROOT, 'src/renderer/src/state/session.ts'),
    );
    expect(session?.code).toContain('.notify(this.#listeners.size)');

    const reactMemoArrow = transformSpeedModule(
      `import React from 'react'; export const OutputsPane = React.memo(({ session }: { session: unknown }) => <div />);`,
      join(REPO_ROOT, 'src/renderer/src/features/panes/OutputsPane.tsx'),
    );
    expect(reactMemoArrow?.code).toContain('id: "OutputsPane"');
    expect(reactMemoArrow?.code).toContain('__speedBody_OutputsPane');

    const untouched = transformSpeedModule(
      'export const x = 1;',
      join(REPO_ROOT, 'src/renderer/src/features/unrelated.ts'),
    );
    expect(untouched).toBeNull();
  });
});

describe('ws-replay-server.mjs AES-256-GCM wire parity', () => {
  it('interoperates byte-for-byte with collab/lib/codec.ts and serves encrypted handshake + fetch-transcript', async () => {
    const { prepareScenario } = await loadMjs<ScenarioModule>('scenario.mjs');
    const { openEnvelope, sealEnvelope, startWsReplayServer } =
      await loadMjs<WsReplayServerModule>('ws-replay-server.mjs');
    const tempDir = await mkdtemp(join(tmpdir(), 'vomp-speed-test-ws-'));
    let server: WsReplayServerHandle | null = null;
    try {
      const data = await prepareScenario(tempDir, { scenario: 'ws-ipc' });
      server = await startWsReplayServer(data);

      const parsed = parseCollabLink(server.link);
      expect('error' in parsed).toBe(false);
      if ('error' in parsed) throw new Error(parsed.error);

      const cryptoKey = await importRoomKey(parsed.key);
      const serverSealed = sealEnvelope(server.keyBuf, { t: 'bye', reason: 'parity-check' }, 7);
      const unpacked = unpackEnvelope(new Uint8Array(serverSealed));
      expect(unpacked?.peerId).toBe(7);
      const webOpened = await webCryptoOpen(cryptoKey, unpacked!.payload);
      expect(webOpened).toEqual({ t: 'bye', reason: 'parity-check' });

      const webSealed = packEnvelope(0, await webCryptoSeal(cryptoKey, { t: 'hello', proto: 3, name: 'test' }));
      const nodeOpened = openEnvelope(server.keyBuf, Buffer.from(webSealed));
      expect(nodeOpened.peerId).toBe(0);
      expect(nodeOpened.frame).toEqual({ t: 'hello', proto: 3, name: 'test' });

      const ws = new WebSocket(`${parsed.wsUrl}?role=guest`);
      ws.binaryType = 'arraybuffer';
      const received: Record<string, unknown>[] = [];
      const transcriptReply = Promise.withResolvers<Record<string, unknown>>();

      await new Promise<void>((resolveOpen, rejectOpen) => {
        ws.once('open', () => resolveOpen());
        ws.once('error', rejectOpen);
      });

      ws.on('message', async raw => {
        const bytes = new Uint8Array(raw as ArrayBuffer);
        const env = unpackEnvelope(bytes);
        if (!env) return;
        const frame = (await webCryptoOpen(cryptoKey, env.payload)) as Record<string, unknown>;
        received.push(frame);
        if (frame.t === 'transcript') transcriptReply.resolve(frame);
      });

      const hello = packEnvelope(0, await webCryptoSeal(cryptoKey, { t: 'hello', proto: 3, name: 'visual-omp' }));
      ws.send(hello);
      await server.waitForClient(5000);

      const firstHelper = data.helpers[0];
      expect(firstHelper).toBeDefined();
      const fetchReq = packEnvelope(
        0,
        await webCryptoSeal(cryptoKey, {
          t: 'fetch-transcript',
          reqId: 42,
          agentId: firstHelper!.id,
          fromByte: 0,
        }),
      );
      ws.send(fetchReq);

      const transcript = await transcriptReply.promise;
      expect(transcript.reqId).toBe(42);
      expect(typeof transcript.text).toBe('string');
      expect((transcript.text as string).length).toBeGreaterThan(100);
      expect(received.some(f => f.t === 'welcome')).toBe(true);
      expect(received.some(f => f.t === 'snapshot-chunk' && f.final === true)).toBe(true);

      const stats = server.stats();
      expect(stats.hellosReceived).toBe(1);
      expect(stats.snapshotChunksSent).toBeGreaterThanOrEqual(7);
      expect(stats.transcriptFetchesServed).toBe(1);

      ws.close();
    } finally {
      await server?.close();
      await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('survives encrypted JSON null and primitive frames without throwing or hanging close()', async () => {
    const { prepareScenario } = await loadMjs<ScenarioModule>('scenario.mjs');
    const { sealEnvelope, startWsReplayServer } = await loadMjs<WsReplayServerModule>('ws-replay-server.mjs');
    const tempDir = await mkdtemp(join(tmpdir(), 'vomp-speed-test-ws-null-'));
    let server: WsReplayServerHandle | null = null;
    try {
      const data = await prepareScenario(tempDir, { scenario: 'ws-ipc' });
      server = await startWsReplayServer(data);
      const parsed = parseCollabLink(server.link);
      if ('error' in parsed) throw new Error(parsed.error);

      const ws = new WebSocket(`${parsed.wsUrl}?role=guest`);
      await new Promise<void>((resolveOpen, rejectOpen) => {
        ws.once('open', () => resolveOpen());
        ws.once('error', rejectOpen);
      });

      ws.send(sealEnvelope(server.keyBuf, null, 0));
      ws.send(sealEnvelope(server.keyBuf, 42, 0));
      ws.send(sealEnvelope(server.keyBuf, 'not-an-object', 0));
      ws.send(sealEnvelope(server.keyBuf, { t: 'hello', proto: 3, name: 'after-null' }, 0));
      await server.waitForClient(3000);
      expect(server.stats().hellosReceived).toBe(1);

      ws.close();
      const closeOutcome = await Promise.race([
        server.close().then(() => 'closed'),
        sleep(2000, 'timed-out'),
      ]);
      server = null;
      expect(closeOutcome).toBe('closed');
    } finally {
      await server?.close();
      await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('stops burst timers and resolves startBurst() on abrupt disconnect and on server.close()', async () => {
    const { prepareScenario } = await loadMjs<ScenarioModule>('scenario.mjs');
    const { sealEnvelope, startWsReplayServer } = await loadMjs<WsReplayServerModule>('ws-replay-server.mjs');
    const tempDir = await mkdtemp(join(tmpdir(), 'vomp-speed-test-ws-burst-'));
    let server: WsReplayServerHandle | null = null;
    try {
      const data = await prepareScenario(tempDir, { scenario: 'ws-ipc' });
      server = await startWsReplayServer(data);
      const parsed = parseCollabLink(server.link);
      if ('error' in parsed) throw new Error(parsed.error);

      // Case 1: abrupt ws.terminate() mid-burst resolves startBurst() and halts interval sends.
      const ws1 = new WebSocket(`${parsed.wsUrl}?role=guest`);
      await new Promise<void>((resolveOpen, rejectOpen) => {
        ws1.once('open', () => resolveOpen());
        ws1.once('error', rejectOpen);
      });
      ws1.send(sealEnvelope(server.keyBuf, { t: 'hello', proto: 3, name: 'disconnect-test' }, 0));
      await server.waitForClient(3000);

      const burst1 = server.startBurst({ seconds: 10, streamMs: 15, helperMs: 40, appendMs: 200, toolUpdateMs: 20 });
      await sleep(80);
      ws1.terminate();

      const burst1Outcome = await Promise.race([burst1.then(() => 'resolved'), sleep(1500, 'hung')]);
      expect(burst1Outcome).toBe('resolved');
      const sentAfterDisconnect = server.stats().framesSent;
      await sleep(100);
      expect(server.stats().framesSent).toBe(sentAfterDisconnect);

      // Case 2: server.close() mid-burst resolves startBurst() immediately.
      const ws2 = new WebSocket(`${parsed.wsUrl}?role=guest`);
      await new Promise<void>((resolveOpen, rejectOpen) => {
        ws2.once('open', () => resolveOpen());
        ws2.once('error', rejectOpen);
      });
      ws2.send(sealEnvelope(server.keyBuf, { t: 'hello', proto: 3, name: 'close-test' }, 0));
      await sleep(50);

      const burst2 = server.startBurst({ seconds: 10, streamMs: 15, helperMs: 40, appendMs: 200, toolUpdateMs: 20 });
      await sleep(80);
      await server.close();
      server = null;

      const burst2Outcome = await Promise.race([burst2.then(() => 'resolved'), sleep(1500, 'hung')]);
      expect(burst2Outcome).toBe('resolved');
    } finally {
      await server?.close();
      await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('clears waitForClient() timer on resolve so Node exits immediately after close()', async () => {
    const wsServerUrl = pathToFileURL(join(SPEED_DIR, 'ws-replay-server.mjs')).href;
    const childScript = `
      import WebSocket from 'ws';
      import { sealEnvelope, startWsReplayServer } from ${JSON.stringify(wsServerUrl)};
      const data = {
        header: { type: 'session', id: 's1', cwd: '.', timestamp: new Date().toISOString() },
        state: { isStreaming: false },
        entries: [],
        helpers: [],
        assistant: { role: 'assistant', content: [] },
      };
      const srv = await startWsReplayServer(data);
      const waitP = srv.waitForClient(8000);
      const ws = new WebSocket(\`ws://127.0.0.1:\${srv.port}/r/\${srv.roomId}?role=guest\`);
      await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
      ws.send(sealEnvelope(srv.keyBuf, { t: 'hello', proto: 3, name: 'timer-test' }, 0));
      await waitP;
      ws.close();
      await srv.close();
      process.stdout.write('CLEAN_EXIT\\n');
    `;

    const started = performance.now();
    const run = await new Promise<{ code: number; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
      execFile(
        process.execPath,
        ['--input-type=module', '-e', childScript],
        { cwd: REPO_ROOT, timeout: 4000, windowsHide: true },
        (error, stdout, stderr) => {
          if (error && typeof error.code !== 'number') {
            rejectRun(error);
            return;
          }
          resolveRun({ code: error ? Number(error.code) : 0, stdout, stderr });
        },
      );
    });
    const elapsedMs = performance.now() - started;

    expect(run.code).toBe(0);
    expect(run.stdout.trim()).toBe('CLEAN_EXIT');
    expect(elapsedMs).toBeLessThan(3500);
  }, 10_000);
});
