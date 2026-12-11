// Loaded explicitly over CDP from Vite. This file is not in the production app graph.
import { GuestClient } from '../collab/lib/client';
import { controllerFor, useApp } from '../state/app';
import { DEFAULT_DOCK } from '../state/dockLayout';
import { useLivePreview } from '../features/live-preview/store';
import { useComposerDrafts } from '../chat/composer/drafts';
import type { HostState } from '@shared/ipc';
import type {
  AssistantContent,
  AssistantMessage,
  HostFrame,
  MessageEntry,
  SessionEntry,
  SessionHeader,
  SessionState,
  ToolResultMessage,
} from '../collab/wire';

type Scenario = {
  root: string;
  projectPath: string;
  scenario?: string;
  mainTabId?: string;
  wsLink?: string | null;
  header: SessionHeader;
  entries: SessionEntry[];
  helpers: { id: string; file: string; text: string }[];
  assistant: AssistantMessage;
  state: SessionState;
  tabs: { id: string; sessionFile: string }[];
  composerSeed?: { drafts: Record<string, string> };
  streamIntervalMs: number;
  helperIntervalMs: number;
  appendIntervalMs: number;
};

interface Probe {
  frame(kind: string, ms: number, subscribers: number): void;
  cost(name: string, ms: number): void;
  delivery(lagMs: number): void;
  count(name: string, delta?: number): void;
}

type BurstMode = 'text' | 'tools' | 'mermaid-open' | 'mermaid-post-fence';

interface BurstOptions {
  seconds: number;
  mode?: BurstMode;
  withHelpers?: boolean;
  streamMs?: number;
  helperMs?: number;
  appendMs?: number;
  toolUpdateMs?: number;
}

interface ReplayState {
  entries: number;
  helperCount: number;
  tick: number;
  counter: number;
  appended: number;
  sourceEnded: boolean;
  mode: string;
  guestPhase: string;
  noticesCount: number;
  hasWsDoneNotice: boolean;
}

interface Replay {
  start(seconds: number): void;
  stop(): void;
  open(id: string): Promise<void>;
  tasks(): Promise<void>;
  showPane(paneId: string): Promise<void>;
  streamBurst(options: BurstOptions): Promise<void>;
  commitCurrentStream(): Promise<void>;
  seedComposerDrafts(): void;
  runIpcTraffic(seconds: number): Promise<{ invokes: number; emits: number }>;
  state(): ReplayState;
}

const scope = window as unknown as {
  __vompSpeed?: Probe;
  __vompSpeedReplay?: Replay;
  __speedPreloadEmit?: (channel: string, payload: unknown) => void;
};
const probe = () => scope.__vompSpeed;

const nextPaint = () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  return promise;
};

const MERMAID_OPEN_CHUNKS = [
  'Architecture pipeline overview:\n\n',
  '```mermaid\n',
  'flowchart LR\n',
  '  A[Input Delta] --> B[MarkdownBlocks]\n',
  '  B --> C[HydrateRichContent]\n',
  '  C --> D[FigurePalette]\n',
];

const MERMAID_CLOSE_AND_TABLE = [
  '  D --> E[MermaidQueue]\n',
  '```\n\n',
  '| Stage | Cost | Status |\n',
  '| --- | --- | --- |\n',
  '| Parse | 4ms | ok |\n',
  '| Draw | 14ms | ok |\n\n',
  'Streaming prose continues after the closed flowchart fence. ',
].join('');

const MERMAID_SECOND_DIAGRAM = [
  '\n\n```mermaid\n',
  'sequenceDiagram\n',
  '  participant S as Stream\n',
  '  participant H as Hydrator\n',
  '  S->>H: append block\n',
  '  H-->>S: render svg\n',
  '```\n\n',
  'Follow-up explanation after the second diagram: ',
].join('');

export async function install(data: Scenario) {
  if (!import.meta.env.DEV) throw new Error('Speed replay requires a development build.');
  const mainTabId = data.mainTabId ?? 'speed-heavy';
  const session = controllerFor(mainTabId);
  if (!session || useApp.getState().tabs.some(tab => !tab.id.startsWith('speed-'))) {
    throw new Error('Only the isolated speed layout may be replayed.');
  }
  // A viewed history tab otherwise releases itself when the main chat opens.
  useApp.setState(state => {
    const existingLight = state.docks['speed-light'];
    if (existingLight && existingLight.width !== DEFAULT_DOCK.width) return state;
    return {
      docks: { ...state.docks, 'speed-light': { ...DEFAULT_DOCK, width: DEFAULT_DOCK.width + 1 } },
    };
  });
  if (session.getSnapshot().host) throw new Error('The speed fixture must not have a real omp host.');

  const mainSessionFile =
    data.tabs.find(tab => tab.id === mainTabId)?.sessionFile ?? data.tabs[0]?.sessionFile ?? '';
  const useRealWs = Boolean(data.wsLink);
  const hostLink =
    data.wsLink ?? 'ws://127.0.0.1:1/r/speedreplay01.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

  const host: HostState = {
    hostId: 'speed-replay',
    sessionId: data.header.id,
    sessionFile: mainSessionFile,
    cwd: data.projectPath,
    phase: 'live',
    generation: 1,
    transport: 'tsp',
    link: hostLink,
    error: null,
    tui: null,
    pid: null,
    exitCode: null,
    cols: 120,
    rows: 40,
  };

  if (useRealWs) {
    session.attach(host);
  } else {
    const connect = GuestClient.prototype.connect;
    GuestClient.prototype.connect = function () {};
    try {
      session.attach(host);
    } finally {
      GuestClient.prototype.connect = connect;
    }
  }

  const guest = session.guestClient();
  if (!guest) throw new Error('Replay could not attach the recorded guest.');

  const offPreview = useLivePreview.subscribe(() => {
    probe()?.count('livePreview.storeChanges');
  });

  const apply = (frame: HostFrame) => {
    const before = performance.now();
    guest.applyFrameForTest(frame);
    probe()?.frame(
      frame.t === 'bus' ? frame.channel : frame.t === 'event' ? frame.event.type : frame.t,
      performance.now() - before,
      0,
    );
  };

  let tick = 0;
  const updateHelpers = () => {
    for (const [index, helper] of data.helpers.entries()) {
      apply({
        t: 'bus',
        channel: 'task:subagent:progress',
        data: {
          index,
          agent: 'scout',
          task: `Inspect batch ${index}`,
          sessionFile: helper.file,
          progress: {
            index,
            id: helper.id,
            agent: 'scout',
            task: `Inspect batch ${index}`,
            status: 'running',
            stage: `Reading source ${tick}`,
            completionPercent: tick % 100,
            lastIntent: 'Reading recorded source',
            currentTool: 'read',
            currentToolArgs: 'src/fixture.ts',
            recentTools: [],
            recentOutput: [`Progress ${tick}`],
            toolCount: tick,
            requests: tick + 1,
            tokens: tick * 100,
            cost: 0,
            durationMs: tick * data.helperIntervalMs,
          },
        },
      });
    }
  };

  if (useRealWs) {
    const deadline = Date.now() + 15_000;
    while (
      guest.getSnapshot().phase !== 'live' ||
      guest.getSnapshot().entries.length < data.entries.length
    ) {
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for WebSocket snapshot (${guest.getSnapshot().phase}, ${guest.getSnapshot().entries.length}/${data.entries.length}).`,
        );
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  } else {
    const agents = data.helpers.map(helper => ({
      id: helper.id,
      displayName: helper.id,
      kind: 'sub' as const,
      status: 'running' as const,
      hasSessionFile: true,
      createdAt: Date.now(),
      lastActivity: Date.now(),
    }));
    apply({
      t: 'welcome',
      proto: 3,
      header: data.header,
      state: data.state,
      agents,
      entryCount: data.entries.length,
    } as HostFrame);
    apply({ t: 'snapshot-chunk', entries: data.entries, final: true });
    if (data.helpers.length > 0) updateHelpers();
    // Keep the real queued incremental helper reader and parsers, replacing only transport.
    guest.fetchTranscript = async (id, offset) => {
      const before = performance.now();
      const helper = data.helpers.find(item => item.id === id);
      if (!helper) throw new Error(`Unknown fixture helper ${id}`);
      const bytes = new TextEncoder().encode(helper.text);
      const result = {
        kind: 'rows' as const,
        text: new TextDecoder().decode(bytes.subarray(offset)),
        newSize: bytes.length,
      };
      probe()?.cost('fixture.fetchTranscript', performance.now() - before);
      return result;
    };
  }

  const clock = new Worker(new URL('./speedClock.worker.ts', import.meta.url), { type: 'module' });
  const ready = Promise.withResolvers<void>();
  clock.onmessage = event => {
    if (event.data.kind === 'ready') ready.resolve();
  };
  clock.onerror = event => ready.reject(new Error(event.message));
  await ready.promise;

  let streamText = '';
  let streamTimestamp = Date.now();
  let counter = 0;
  let appended = 0;
  let sourceEnded = false;
  let activeMode: BurstMode = 'text';
  let burstDone: (() => void) | null = null;
  let stopOnBurstEnd = false;

  // Tool streaming mode state.
  let toolSequence = 0;
  let toolPhase: 'streaming-call' | 'executing-tool' = 'streaming-call';
  let currentToolCallId: string | null = null;
  let currentToolTicks = 0;
  let currentToolOutput = '';
  let lastEndedToolId: string | null = null;
  let toolStreamTicks = 0;

  // Mermaid streaming mode state.
  let mermaidOpenIndex = 0;
  let mermaidPostTicks = 0;
  let mermaidSecondInserted = false;

  // IPC traffic timers.
  const ipcTimers: ReturnType<typeof setInterval>[] = [];
  let ipcStopped = false;

  const helperParents = new Map<string, string | null>(
    data.helpers.map(helper => {
      const last = helper.text.trim().split('\n').at(-1);
      const parsed = last ? (JSON.parse(last) as SessionEntry) : null;
      return [helper.id, parsed?.id ?? null];
    }),
  );
  let parentId: string | null = data.entries.at(-1)?.id ?? null;

  const buildTextMessage = (): AssistantMessage => ({
    ...data.assistant,
    content: [{ type: 'text', text: streamText }],
    timestamp: streamTimestamp,
    stopReason: 'stop',
  });

  const buildToolCallMessage = (callId: string): AssistantMessage => {
    const content: AssistantContent[] = [
      { type: 'text', text: streamText || 'Preparing streaming tool invocation.' },
      {
        type: 'toolCall',
        id: callId,
        name: 'bash',
        arguments: {
          command: 'npm test -- --reporter=verbose',
          i: 'Running streaming fixture command',
        },
        intent: 'Running streaming fixture command',
      },
    ];
    return {
      ...data.assistant,
      content,
      timestamp: streamTimestamp,
      stopReason: 'toolUse',
    };
  };

  const commitAssistantEntry = (completed: AssistantMessage): void => {
    apply({ t: 'event', event: { type: 'message_end', message: completed } });
    const entry: MessageEntry = {
      type: 'message',
      id: `speed-live-${++appended}`,
      parentId,
      timestamp: new Date().toISOString(),
      message: completed,
    };
    parentId = entry.id;
    apply({ t: 'entry', entry });
    streamText = '';
    streamTimestamp = Date.now();
  };

  const commitToolResultEntry = (callId: string, text: string): void => {
    const toolResult: ToolResultMessage = {
      role: 'toolResult',
      toolCallId: callId,
      toolName: 'bash',
      content: [{ type: 'text', text }],
      details: {},
      isError: false,
      timestamp: Date.now(),
    };
    const entry: MessageEntry = {
      type: 'message',
      id: `speed-tool-res-${++appended}`,
      parentId,
      timestamp: new Date().toISOString(),
      message: toolResult,
    };
    parentId = entry.id;
    apply({ t: 'entry', entry });
  };

  const appendHelperLines = () => {
    const template = buildTextMessage();
    for (const helper of data.helpers) {
      const id = `${helper.id}-live-${tick}-${appended}`;
      helper.text +=
        JSON.stringify({
          type: 'message',
          id,
          parentId: helperParents.get(helper.id) ?? null,
          timestamp: new Date().toISOString(),
          message: {
            ...template,
            timestamp: Date.now(),
            content: [{ type: 'text', text: `Helper progress ${tick}.` }],
          },
        }) + '\n';
      helperParents.set(helper.id, id);
    }
  };

  const finishActiveTool = () => {
    if (!currentToolCallId) return;
    const callId = currentToolCallId;
    const finalText = currentToolOutput || `Tool ${callId} output completed.\n`;
    apply({
      t: 'event',
      event: {
        type: 'tool_execution_end',
        toolCallId: callId,
        toolName: 'bash',
        result: { content: [{ type: 'text', text: finalText }], details: {} },
        isError: false,
      },
    });
    commitToolResultEntry(callId, finalText);
    lastEndedToolId = callId;
    currentToolCallId = null;
    currentToolTicks = 0;
    currentToolOutput = '';
    toolPhase = 'streaming-call';
    toolStreamTicks = 0;
  };

  clock.onmessage = (event: MessageEvent<{ kind: string; sentAt: number }>) => {
    const lag = performance.timeOrigin + performance.now() - event.data.sentAt;
    scope.__vompSpeed?.delivery(lag);

    if (event.data.kind === 'stream') {
      if (activeMode === 'text') {
        streamText += `the quick brown fox keeps streaming ${counter++} `;
        apply({ t: 'event', event: { type: 'message_update', message: buildTextMessage() } });
      } else if (activeMode === 'tools') {
        if (toolPhase === 'streaming-call') {
          if (!currentToolCallId) {
            currentToolCallId = `speed-stream-tool-${++toolSequence}`;
            streamText = `Running tool cycle ${toolSequence}: `;
            streamTimestamp = Date.now();
            toolStreamTicks = 0;
          }
          toolStreamTicks++;
          streamText += `step ${counter++} `;
          const msg = buildToolCallMessage(currentToolCallId);
          apply({ t: 'event', event: { type: 'message_update', message: msg } });
          if (toolStreamTicks >= 12) {
            commitAssistantEntry(msg);
            apply({
              t: 'event',
              event: {
                type: 'tool_execution_start',
                toolCallId: currentToolCallId,
                toolName: 'bash',
                args: {
                  command: 'npm test -- --reporter=verbose',
                  i: 'Running streaming fixture command',
                },
                intent: 'Running streaming fixture command',
              },
            });
            toolPhase = 'executing-tool';
            currentToolTicks = 0;
            currentToolOutput = '';
          }
        } else {
          // Concurrent assistant follow-up text while tool runs.
          streamText += `watching tool output ${counter++} `;
          apply({ t: 'event', event: { type: 'message_update', message: buildTextMessage() } });
        }
      } else if (activeMode === 'mermaid-open') {
        if (mermaidOpenIndex < MERMAID_OPEN_CHUNKS.length) {
          streamText += MERMAID_OPEN_CHUNKS[mermaidOpenIndex++] ?? '';
        } else {
          streamText += `  %% streaming open node comment ${counter++}\n`;
        }
        apply({ t: 'event', event: { type: 'message_update', message: buildTextMessage() } });
      } else if (activeMode === 'mermaid-post-fence') {
        if (mermaidPostTicks === 0) {
          if (!streamText.includes('```mermaid')) {
            streamText = MERMAID_OPEN_CHUNKS.join('');
          }
          streamText += MERMAID_CLOSE_AND_TABLE;
        } else if (!mermaidSecondInserted && mermaidPostTicks >= 40) {
          mermaidSecondInserted = true;
          streamText += MERMAID_SECOND_DIAGRAM;
        } else {
          streamText += `token ${counter++} `;
        }
        mermaidPostTicks++;
        apply({ t: 'event', event: { type: 'message_update', message: buildTextMessage() } });
      }
    } else if (event.data.kind === 'tool-update') {
      if (activeMode === 'tools' && toolPhase === 'executing-tool' && currentToolCallId) {
        currentToolTicks++;
        currentToolOutput += `line ${currentToolTicks}: ok (${counter++})\n`;
        apply({
          t: 'event',
          event: {
            type: 'tool_execution_update',
            toolCallId: currentToolCallId,
            toolName: 'bash',
            args: {
              command: 'npm test -- --reporter=verbose',
              i: 'Running streaming fixture command',
            },
            partialResult: {
              content: [{ type: 'text', text: currentToolOutput }],
              details: { tick: currentToolTicks },
            },
          },
        });
        if (lastEndedToolId && currentToolTicks % 10 === 0) {
          apply({
            t: 'event',
            event: {
              type: 'tool_execution_update',
              toolCallId: lastEndedToolId,
              toolName: 'bash',
              args: { command: 'npm test -- --reporter=verbose' },
              partialResult: {
                content: [{ type: 'text', text: `late background update ${currentToolTicks}\n` }],
                details: { late: true },
              },
            },
          });
        }
        if (currentToolTicks >= 32) {
          finishActiveTool();
        }
      }
    } else if (event.data.kind === 'helper') {
      tick++;
      updateHelpers();
    } else if (event.data.kind === 'stream-source-end') {
      sourceEnded = true;
      if (stopOnBurstEnd) {
        clock.postMessage({ kind: 'stop' });
        if (activeMode === 'tools' && toolPhase === 'executing-tool') {
          finishActiveTool();
        }
        const resolveBurst = burstDone;
        burstDone = null;
        resolveBurst?.();
      }
    } else if (event.data.kind === 'append') {
      if (activeMode === 'text') {
        const completed = buildTextMessage();
        if (streamText) {
          commitAssistantEntry(completed);
        }
        appendHelperLines();
      } else if (activeMode === 'tools') {
        appendHelperLines();
      }
    }
  };

  const open = async (id: string) => {
    if (!useApp.getState().tabs.some(tab => tab.id === id)) {
      throw new Error(`The fixture chat ${id} was released.`);
    }
    useApp.getState().activateTab(id);
    await nextPaint();
    if (useApp.getState().activeTabId !== id) {
      throw new Error(`The fixture did not activate ${id}.`);
    }
  };

  const showPane = async (paneId: string) => {
    useApp.getState().showPane(paneId, session.tabId);
    await nextPaint();
  };

  const stop = () => {
    ipcStopped = true;
    for (const timer of ipcTimers) clearInterval(timer);
    ipcTimers.length = 0;
    offPreview();
    clock.postMessage({ kind: 'stop' });
    clock.onmessage = null;
    clock.terminate();
  };

  let started = false;
  const start = (seconds: number) => {
    if (started) throw new Error('Prepare a fresh replay before starting another stream.');
    started = true;
    activeMode = 'text';
    stopOnBurstEnd = false;
    sourceEnded = false;
    apply({ t: 'event', event: { type: 'agent_start' } });
    clock.postMessage({
      kind: 'start',
      streamMs: data.streamIntervalMs,
      helperMs: data.helperIntervalMs,
      appendMs: data.appendIntervalMs,
      streamForMs: seconds * 1000,
    });
  };

  const streamBurst = async (options: BurstOptions): Promise<void> => {
    activeMode = options.mode ?? 'text';
    stopOnBurstEnd = true;
    sourceEnded = false;
    if (activeMode === 'mermaid-open') {
      streamText = '';
      streamTimestamp = Date.now();
      mermaidOpenIndex = 0;
      mermaidPostTicks = 0;
      mermaidSecondInserted = false;
    } else if (activeMode === 'mermaid-post-fence') {
      mermaidPostTicks = 0;
      mermaidSecondInserted = false;
    } else if (activeMode === 'tools') {
      toolPhase = 'streaming-call';
      currentToolCallId = null;
      currentToolTicks = 0;
      currentToolOutput = '';
      toolStreamTicks = 0;
    }
    apply({ t: 'event', event: { type: 'agent_start' } });
    const done = Promise.withResolvers<void>();
    burstDone = done.resolve;
    clock.postMessage({
      kind: 'start',
      streamMs: options.streamMs ?? data.streamIntervalMs,
      helperMs: options.withHelpers === false ? 0 : (options.helperMs ?? data.helperIntervalMs),
      appendMs: options.appendMs ?? (activeMode === 'text' ? data.appendIntervalMs : 0),
      streamForMs: options.seconds * 1000,
      toolUpdateMs: options.toolUpdateMs ?? (activeMode === 'tools' ? 25 : 0),
    });
    await done.promise;
  };

  const commitCurrentStream = async (): Promise<void> => {
    clock.postMessage({ kind: 'stop' });
    if (activeMode === 'tools' && toolPhase === 'executing-tool') {
      finishActiveTool();
    }
    if (streamText) {
      commitAssistantEntry(buildTextMessage());
    }
    apply({ t: 'event', event: { type: 'agent_end', isTerminal: true } });
    await nextPaint();
  };

  const seedComposerDrafts = (): void => {
    const store = useComposerDrafts.getState();
    const drafts = data.composerSeed?.drafts ?? {};
    for (const [tabKey, draftText] of Object.entries(drafts)) {
      store.setDraft(tabKey, draftText);
    }
    store.setDraft(mainTabId, '');
  };

  const runIpcTraffic = async (seconds: number): Promise<{ invokes: number; emits: number }> => {
    let invokes = 0;
    let emits = 0;
    const channels = ['app:metrics', 'native:snapshot', 'git:status', 'sessions:recent'] as const;
    let channelIdx = 0;

    const invokeTick = () => {
      if (ipcStopped) return;
      const channel = channels[channelIdx++ % channels.length];
      invokes++;
      if (channel === 'app:metrics') {
        void window.vomp.invoke('app:metrics', false);
      } else if (channel === 'native:snapshot') {
        void window.vomp.invoke('native:snapshot', 'speed-replay');
      } else if (channel === 'git:status') {
        void window.vomp.invoke('git:status', data.projectPath);
      } else {
        void window.vomp.invoke('sessions:recent', 36);
      }
      if (channelIdx % 4 === 0) {
        invokes++;
        void window.vomp.invoke('panes:scanMade', []);
      }
    };
    invokeTick();
    const invokeTimer = setInterval(invokeTick, 100);
    ipcTimers.push(invokeTimer);

    const emitTick = () => {
      if (ipcStopped) return;
      if (scope.__speedPreloadEmit) {
        emits++;
        scope.__speedPreloadEmit('native:changed', {
          hostId: 'speed-replay',
          snapshot: {
            modes: null,
            theme: null,
            ompVersion: '19.4.11',
            location: { cwd: data.projectPath, sessionFile: mainSessionFile, sessionId: data.header.id },
            sessionAccounts: null,
            asyncJobs: [],
            scheduledPrompts: [],
            scheduledPromptsTotal: 0,
            asyncJobsGeneration: 1,
          },
        });
      }
    };
    emitTick();
    const emitTimer = setInterval(emitTick, 250);
    ipcTimers.push(emitTimer);

    await new Promise(resolve => setTimeout(resolve, seconds * 1000));
    clearInterval(invokeTimer);
    clearInterval(emitTimer);
    return { invokes, emits };
  };

  const replay: Replay = {
    start,
    stop,
    open,
    tasks: () => showPane('tasks'),
    showPane,
    streamBurst,
    commitCurrentStream,
    seedComposerDrafts,
    runIpcTraffic,
    state: () => {
      const snap = guest.getSnapshot();
      return {
        entries: snap.entries.length,
        helperCount: snap.agents.length,
        tick,
        counter,
        appended,
        sourceEnded,
        mode: session.getSnapshot().mode,
        guestPhase: snap.phase,
        noticesCount: snap.notices.length,
        hasWsDoneNotice: snap.notices.some(n => n.message === '__speed_ws_done__'),
      };
    },
  };
  scope.__vompSpeedReplay = replay;
  return replay.state();
}
