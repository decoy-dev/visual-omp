// Headless-only Electron boundary. The full application and controllers remain real.
(() => {
  const data = window.__speedScenario;
  const listeners = new Map();
  const now = Date.now();
  let watchSeq = 0;
  let grantSeq = 0;

  const defaultStatusBar = {
    hidden: ['chat.context', 'chat.model', 'chat.thinking', 'chat.queue', 'chat.time', 'chat.helpers', 'chat.cache'],
    order: [],
  };

  const prefs = {
    setupCompleted: true,
    tourCompleted: true,
    sendCrashReports: false,
    livePreview: false,
    livePreviewOpenOutputs: false,
    liveThinking: true,
    visualProofs: false,
    ompPath: null,
    newUserApproval: 'done',
    transcriptMode: 'normal',
    theme: 'light',
    colorTheme: 'default',
    customThemes: [],
    textScale: 100,
    reducedMotion: 'off',
    pinnedProjects: [],
    archivedSessions: [],
    extraProjects: [],
    projectColors: {},
    notifications: false,
    voiceInput: false,
    classicPresentation: false,
    expiredSignInsShown: [],
    newChatFolder: null,
    preferredEditor: null,
    sidebarSort: { by: 'recent', groupByProject: true },
    statusBar: defaultStatusBar,
    ...(data.prefs ?? {}),
  };

  const layout = data.layout ?? {
    tabs: data.tabs,
    activeTabId: data.activeTabId ?? 'speed-light',
    activeProject: data.projectPath,
    splitTabId: null,
    focusedSplit: 'primary',
    sidebarOpen: true,
    unseenChats: {},
    docks: data.docks ?? {},
  };

  const emit = (channel, payload) => {
    const set = listeners.get(channel);
    if (set) {
      for (const callback of set) callback(payload);
    }
    window.__vompSpeed?.count?.('ipc.eventsEmitted');
  };
  window.__speedPreloadEmit = emit;

  const entriesByFile = new Map();
  const mainTab = data.tabs?.[0];
  const lightTab = data.tabs?.[1];
  if (mainTab?.sessionFile) entriesByFile.set(mainTab.sessionFile, data.entries ?? []);
  if (lightTab?.sessionFile) entriesByFile.set(lightTab.sessionFile, data.light ?? []);

  const sessionSummaries = () =>
    (data.tabs ?? []).map((tab, index) => {
      const ts = now - index * 60_000;
      const rows = entriesByFile.get(tab.sessionFile) ?? [];
      return {
        id: tab.id,
        file: tab.sessionFile,
        cwd: tab.projectPath ?? data.projectPath,
        title: tab.title ?? tab.id,
        createdAt: ts,
        updatedAt: ts,
        lastPromptAt: ts,
        parentSession: null,
        continuationOf: null,
        preview: tab.title ?? 'Speed fixture',
        archived: false,
        pinned: false,
        messageCount: rows.length,
      };
    });

  const sessionJsonl = file => {
    const rows = entriesByFile.get(file) ?? data.light ?? [];
    return JSON.stringify(data.header) + '\n' + rows.map(row => JSON.stringify(row)).join('\n') + '\n';
  };

  const nativeSnapshot = () => ({
    modes: null,
    theme: null,
    ompVersion: data.ompVersion ?? '19.4.11',
    location: {
      cwd: data.projectPath,
      sessionFile: mainTab?.sessionFile ?? null,
      sessionId: data.header?.id ?? 'speed-heavy',
    },
    sessionAccounts: null,
    asyncJobs: [],
    scheduledPrompts: [],
    scheduledPromptsTotal: 0,
    asyncJobsGeneration: 1,
  });

  const previewUrl = pathHint => {
    const token = `speed-grant-${++grantSeq}`;
    const extMatch = typeof pathHint === 'string' ? pathHint.match(/\.[A-Za-z0-9]+$/) : null;
    const ext = extMatch ? extMatch[0].toLowerCase() : '.html';
    const origin =
      typeof location !== 'undefined' && location.protocol && location.protocol.startsWith('http')
        ? location.origin
        : 'http://127.0.0.1';
    return { token, url: `${origin}/__vomp_speed_preview/${token}${ext}`, assetRoot: true };
  };

  const defaultGitRepo = {
    isRepo: false,
    root: null,
    gitDir: null,
    commonDir: null,
    isLinkedWorktree: false,
    hasCommits: false,
    remotes: [],
    hasRemote: false,
    github: null,
  };

  const defaultGitStatus = {
    root: data.projectPath,
    branch: null,
    head: null,
    detached: false,
    unborn: true,
    upstream: null,
    ahead: 0,
    behind: 0,
    operation: null,
    files: [],
    totals: { files: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0, additions: 0, deletions: 0 },
  };

  const handle = (channel, args) => {
    switch (channel) {
      case 'app:prefs:get':
        return { ...prefs };
      case 'app:prefs:set': {
        Object.assign(prefs, args[0] ?? {});
        const updated = { ...prefs };
        emit('app:prefs', updated);
        return updated;
      }
      case 'app:info':
        return {
          version: data.appVersion ?? '0.8.15',
          platform: data.platform ?? 'darwin',
          arch: data.arch ?? 'x64',
          homeDir: data.root + '/home',
          defaultChatFolder: data.projectPath,
          tourLayout: layout,
          isDev: true,
        };
      case 'app:metrics':
        return { cpuPercent: 0, memoryBytes: 0 };
      case 'app:editors':
        return [];
      case 'app:emojiPanelSupported':
        return false;
      case 'app:visibility':
      case 'app:attention':
      case 'app:confirmQuit':
      case 'app:notify':
      case 'app:completionDiagnostic':
      case 'app:window:setTitle':
      case 'app:setTitle':
      case 'window:ready':
      case 'window:heartbeat':
      case 'window:healthActed':
        return undefined;
      case 'window:reload':
        return false;
      case 'omp:status':
        return {
          found: true,
          supported: true,
          version: data.ompVersion ?? '19.4.11',
          minVersion: '19.4.0',
          path: '/fixture/omp',
          problem: null,
          refused: false,
          installCommand: '',
        };
      case 'project:paths':
        return Array.isArray(args[0]) ? [...args[0]] : [];
      case 'project:recent':
      case 'project:places':
      case 'project:rules':
        return [];
      case 'project:defaults':
        return { parentDir: data.root };
      case 'sessions:projects':
        return [
          {
            path: data.projectPath,
            name: 'Speed fixture',
            sessionCount: (data.tabs ?? []).length,
            lastActivity: now,
            exists: true,
          },
        ];
      case 'sessions:recent':
      case 'sessions:list':
        return sessionSummaries();
      case 'sessions:snapshot': {
        const expanded = Array.isArray(args[0]) ? args[0] : [];
        const limit = typeof args[1] === 'number' ? args[1] : 36;
        const summaries = sessionSummaries();
        const byProject = {};
        for (const cwd of expanded) {
          byProject[cwd] = summaries.filter(item => item.cwd === cwd);
        }
        return {
          projects: [
            {
              path: data.projectPath,
              name: 'Speed fixture',
              sessionCount: (data.tabs ?? []).length,
              lastActivity: now,
              exists: true,
            },
          ],
          recent: summaries.filter(item => !item.archived).slice(0, Math.max(0, limit)),
          byProject,
        };
      }
      case 'sessions:read':
        return sessionJsonl(args[0]);
      case 'sessions:resolve':
        return args[0];
      case 'sessions:size':
        return entriesByFile.has(args[0]) ? sessionJsonl(args[0]).length : null;
      case 'sessions:summary':
        return sessionSummaries().find(item => item.file === args[0]) ?? null;
      case 'sessions:find':
      case 'sessions:helperFile':
        return null;
      case 'sessions:ownership':
        return 'free';
      case 'sessions:follow':
        return undefined;
      case 'sessions:promptHistory':
        return [];
      case 'host:list':
        return [];
      case 'host:tsp-snapshot':
      case 'host:tui-focus':
        return null;
      case 'host:screen':
        return [];
      case 'host:buffer':
        return '';
      case 'host:prepare-restart':
        return false;
      case 'host:tsp-resize':
      case 'host:tsp-questions':
      case 'host:tsp-event':
      case 'host:tsp-answer':
      case 'host:tsp-advisor':
      case 'host:tsp-tree-activate':
      case 'host:resize':
      case 'host:stop':
      case 'host:keys':
      case 'host:paste':
      case 'host:submit':
      case 'host:write':
      case 'host:ack-submission':
      case 'host:ack-editor-restore':
      case 'host:retry-editor-restore':
      case 'host:take-editor-restore':
      case 'host:setCompactAt':
      case 'host:statusUnreadable':
        return undefined;
      case 'native:snapshot':
        return nativeSnapshot();
      case 'native:sessionAccounts':
      case 'native:asyncWork':
      case 'native:terminalTheme':
        return null;
      case 'config:list':
        return {
          cwd: args[0] ?? null,
          agentDir: data.root + '/home/.omp/agent',
          globalFile: data.root + '/home/.omp/agent/config.yml',
          projectFile: args[0] ? args[0] + '/.omp/config.yml' : null,
          settings: [],
        };
      case 'config:get':
        return {
          key: String(args[0] ?? ''),
          value: false,
          defaultValue: false,
          type: 'boolean',
          source: 'default',
        };
      case 'config:watch':
      case 'config:unwatch':
        return undefined;
      case 'config:approval':
        return {
          cwd: args[0] ?? null,
          mode: 'yolo',
          supportedModes: ['always-ask', 'write', 'yolo'],
          modeSource: 'default',
          policies: [],
          unrecognized: [],
        };
      case 'config:roles':
        return {
          cwd: args[0] ?? null,
          storage: 'global',
          storageSource: 'default',
          defaultThinkingLevel: 'auto',
          roles: [],
        };
      case 'config:models':
      case 'config:models:refresh':
      case 'config:presets':
      case 'commands:list':
      case 'models:list':
        return [];
      case 'session:tools':
        return { model: null, thinking: null };
      case 'composer:retainPredictions':
      case 'composer:releasePredictions':
      case 'composer:predictFeedback':
      case 'composer:cancelAssist':
      case 'composer:ackPrediction':
      case 'composer:voiceStop':
      case 'composer:paste':
        return undefined;
      case 'composer:predictWord':
      case 'composer:tuiPrediction':
      case 'composer:takePrediction':
      case 'composer:retryPrediction':
      case 'composer:thumbnail':
        return null;
      case 'composer:predictionCaptures':
      case 'composer:commands':
      case 'composer:pickFiles':
        return [];
      case 'composer:assist':
        return { items: null, keywords: [] };
      case 'composer:slashCommands':
        return { commands: [], complete: true };
      case 'composer:isSideCommand':
        return false;
      case 'git:repo':
        return data.git?.repo ?? defaultGitRepo;
      case 'git:status':
        return data.git?.status ?? defaultGitStatus;
      case 'git:diff':
        return data.git?.diff ?? { root: data.projectPath, base: 'HEAD', files: [] };
      case 'git:log':
        return data.git?.log ?? [];
      case 'git:watch':
      case 'git:unwatch':
        return undefined;
      case 'gh:prStatus':
        return null;
      case 'gh:auth':
        return {
          installed: false,
          loggedIn: false,
          host: 'github.com',
          account: null,
          accounts: [],
          problem: null,
        };
      case 'fs:resolveRefs': {
        const refs = Array.isArray(args[0]?.refs) ? args[0].refs : [];
        return refs.map(ref => (ref === data.projectPath ? { path: data.projectPath, kind: 'folder' } : null));
      }
      case 'fs:files':
        return data.projectFiles ?? [];
      case 'fs:list':
        return data.files?.[args[0]] ?? [];
      case 'fs:exists':
      case 'fs:usableDirectory':
        return args[0] === data.projectPath;
      case 'panes:scanMade':
        return Array.isArray(args[0]) ? args[0].map(() => []) : [];
      case 'panes:thumbnail':
      case 'panes:readBlob':
      case 'panes:planFile':
        return null;
      case 'panes:readFile':
        return { kind: 'text', text: '', size: 0 };
      case 'panes:inspect':
        return { kind: 'text', text: '', size: 0, truncated: false };
      case 'preview:watch':
        return `speed-watch-${++watchSeq}`;
      case 'preview:watchNamed':
      case 'preview:unwatch':
      case 'preview:live':
      case 'preview:saved':
      case 'preview:revoke':
        return undefined;
      case 'preview:grant':
        return previewUrl(typeof args[0] === 'string' ? args[0] : args[0]?.path);
      case 'preview:prepare':
        return { ok: true, policy: { scripts: false, network: false } };
      case 'preview:officeTools':
        return { libreOffice: false };
      case 'preview:readBinary':
        return { ok: false, reason: 'missing' };
      case 'updates:omp:installed':
      case 'updates:omp:lastRun':
      case 'updates:app:outcome':
      case 'updates:app:operation':
      case 'updates:app:switchInfo':
        return null;
      case 'usage:limits':
        return {
          generatedAt: Date.now(),
          reports: [],
          accountsWithoutUsage: [],
          disabledCredentials: [],
          capacity: {},
        };
      case 'extensions:spend': {
        const daysCount = Math.max(1, Number(args[0] ?? 7));
        return {
          generatedAt: Date.now(),
          days: Array.from({ length: daysCount }, (_, i) => ({
            date: '2026-11-06',
            start: 1793923200000 + i * 86_400_000,
            cost: 0,
            tokens: 0,
            requests: 0,
          })),
          chats: [],
          totals: { cost: 0, tokens: 0, requests: 0, chats: 0 },
          skippedFiles: 0,
        };
      }
      case 'providers:list':
        return { connected: [], available: [] };
      case 'skills:list':
      case 'agents:list':
        return [];
      case 'collab:shared':
        return null;
      case 'btw:list':
        return {
          hostId: String(args[0] ?? ''),
          generation: 1,
          revision: 0,
          epoch: 0,
          topics: [],
          overlay: null,
        };
      default:
        window.__speedUnhandled.add(channel);
        return null;
    }
  };

  window.__speedUnhandled = new Set();
  window.vomp = {
    __speedWrapped: true,
    platform: data.platform ?? 'darwin',
    pathForFile(file) {
      return file?.name ?? '';
    },
    on(channel, callback) {
      const set = listeners.get(channel) || new Set();
      listeners.set(channel, set);
      set.add(callback);
      return () => set.delete(callback);
    },
    async invoke(channel, ...args) {
      const before = performance.now();
      try {
        const raw = handle(channel, args);
        return data.cloneIpc && raw !== undefined ? structuredClone(raw) : raw;
      } finally {
        window.__vompSpeed?.ipc?.(channel, performance.now() - before);
      }
    },
  };
})();
