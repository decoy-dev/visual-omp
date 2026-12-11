import { readFile, writeFile, mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { initializeFixture } from '../../live-preview-fixture/environment.mjs';

export const checkout = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const sampleDir = join(checkout, 'src/renderer/src/collab/lib/fixtures');

export const SCENARIO_IDS = [
  'default',
  'live-preview-dock',
  'tool-stream',
  'mermaid-stream',
  'ws-ipc',
  'composer-typing',
  'transcript-scroll-500',
];

const INLINE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH1cAAAAASUVORK5CYII=';

export function buildGitFixture(projectPath) {
  const files = [];
  const diffFiles = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (let index = 0; index < 6; index++) {
    const filePath = `src/renderer/src/batch-${index}.ts`;
    const kind = index === 5 ? 'added' : 'modified';
    const hunks = [];
    let fileAdditions = 0;
    let fileDeletions = 0;
    const patchLines = [
      `diff --git a/${filePath} b/${filePath}`,
      kind === 'added' ? 'new file mode 100644' : 'index 1111111..2222222 100644',
      kind === 'added' ? '--- /dev/null' : `--- a/${filePath}`,
      `+++ b/${filePath}`,
    ];

    for (let hunkIndex = 0; hunkIndex < 2; hunkIndex++) {
      const oldStart = 10 + hunkIndex * 40;
      const newStart = 10 + hunkIndex * 42;
      const lines = [];
      let oldLine = oldStart;
      let newLine = newStart;
      const pushLine = (lineKind, text) => {
        lines.push({
          kind: lineKind,
          text,
          oldLine: lineKind === 'add' ? null : oldLine++,
          newLine: lineKind === 'del' ? null : newLine++,
          noNewline: false,
        });
        if (lineKind === 'add') fileAdditions++;
        if (lineKind === 'del') fileDeletions++;
      };

      pushLine('context', `export interface BatchMetrics${index}_${hunkIndex} {`);
      pushLine('context', '  readonly count: number;');
      pushLine('context', '  readonly elapsedMs: number;');
      if (kind !== 'added') {
        pushLine('del', `  readonly label: string; // previous batch ${index} label`);
        pushLine('del', `  readonly cached: boolean; // legacy flag ${hunkIndex}`);
      }
      pushLine('add', `  readonly label: string; // updated batch ${index} summary label`);
      pushLine('add', `  readonly cached: boolean; // memoized flag ${hunkIndex}`);
      pushLine('add', `  readonly revision: number; // hunk ${hunkIndex} counter`);
      pushLine('context', '}');
      pushLine('context', `export function computeBatch${index}_${hunkIndex}(input: readonly number[]): number {`);
      pushLine('context', '  let total = 0;');
      if (kind !== 'added') {
        pushLine('del', '  for (const item of input) total += item * 2;');
        pushLine('del', '  return Math.round(total);');
      }
      pushLine('add', `  for (let i = 0; i < input.length; i++) total += (input[i] ?? 0) * ${hunkIndex + 3};`);
      pushLine('add', '  const normalized = Number.isFinite(total) ? Math.round(total) : 0;');
      pushLine('add', '  return normalized;');
      pushLine('context', '}');

      const oldLinesCount = lines.filter(l => l.kind !== 'add').length;
      const newLinesCount = lines.filter(l => l.kind !== 'del').length;
      const header = `@@ -${oldStart},${oldLinesCount} +${newStart},${newLinesCount} @@ export function computeBatch${index}_${hunkIndex}`;
      hunks.push({
        header,
        oldStart,
        oldLines: oldLinesCount,
        newStart,
        newLines: newLinesCount,
        section: `export function computeBatch${index}_${hunkIndex}`,
        lines,
      });
      patchLines.push(header);
      for (const line of lines) {
        const prefix = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' ';
        patchLines.push(`${prefix}${line.text}`);
      }
    }

    totalAdditions += fileAdditions;
    totalDeletions += fileDeletions;

    files.push({
      path: filePath,
      origPath: null,
      kind,
      index: kind === 'added' ? 'added' : null,
      worktree: kind === 'added' ? null : 'modified',
      conflict: null,
      submodule: false,
      additions: fileAdditions,
      deletions: fileDeletions,
      binary: false,
    });

    diffFiles.push({
      path: filePath,
      origPath: null,
      kind,
      untracked: false,
      binary: false,
      oldMode: kind === 'added' ? null : '100644',
      newMode: '100644',
      additions: fileAdditions,
      deletions: fileDeletions,
      hunks,
      patch: patchLines.join('\n') + '\n',
      truncated: false,
    });
  }

  return {
    repo: {
      isRepo: true,
      root: projectPath,
      gitDir: join(projectPath, '.git'),
      commonDir: join(projectPath, '.git'),
      isLinkedWorktree: false,
      hasCommits: true,
      remotes: [{ name: 'origin', url: 'https://github.com/example/speed-fixture.git' }],
      hasRemote: true,
      github: {
        remote: 'origin',
        host: 'github.com',
        owner: 'example',
        repo: 'speed-fixture',
        webUrl: 'https://github.com/example/speed-fixture',
      },
    },
    status: {
      root: projectPath,
      branch: 'main',
      head: 'abcdef1234567890abcdef1234567890abcdef12',
      detached: false,
      unborn: false,
      upstream: 'origin/main',
      ahead: 1,
      behind: 0,
      operation: null,
      files,
      totals: {
        files: files.length,
        staged: 1,
        unstaged: files.length - 1,
        untracked: 0,
        conflicted: 0,
        additions: totalAdditions,
        deletions: totalDeletions,
      },
    },
    diff: {
      root: projectPath,
      base: 'HEAD',
      files: diffFiles,
    },
    log: [
      {
        sha: 'abcdef1234567890abcdef1234567890abcdef12',
        shortSha: 'abcdef1',
        subject: 'feat: batch fixture diff baseline',
        body: '',
        author: 'Speed Fixture',
        authorDate: '2026-11-06T12:00:00.000Z',
        files: 6,
        additions: totalAdditions,
        deletions: totalDeletions,
      },
      {
        sha: '1234567890abcdef1234567890abcdef12345678',
        shortSha: '1234567',
        subject: 'chore: seed initial fixture modules',
        body: '',
        author: 'Speed Fixture',
        authorDate: '2026-11-05T12:00:00.000Z',
        files: 4,
        additions: 120,
        deletions: 12,
      },
      {
        sha: '0987654321fedcba0987654321fedcba09876543',
        shortSha: '0987654',
        subject: 'chore: initialize fixture repository',
        body: '',
        author: 'Speed Fixture',
        authorDate: '2026-11-04T12:00:00.000Z',
        files: 2,
        additions: 48,
        deletions: 0,
      },
    ],
  };
}

function buildComposerSeed() {
  const drafts = {};
  const chunk =
    'Draft notes for comparing streaming latency, diff rendering, and keyboard responsiveness across project files. ';
  for (let i = 0; i < 8; i++) {
    drafts[`speed-bg-${i}`] = `Tab ${i}: ` + chunk.repeat(18);
  }
  return { drafts };
}

function buildProjectFiles() {
  const files = [
    'src/renderer/src/ui/motion.tsx',
    'src/renderer/src/chat/composer/Composer.tsx',
    'src/renderer/src/chat/composer/drafts.ts',
    'src/renderer/src/chat/transcript/Transcript.tsx',
    'src/renderer/src/features/panes/OutputsPane.tsx',
    'src/renderer/src/features/panes/DiffPane.tsx',
    'src/renderer/src/features/panes/TasksPane.tsx',
    'src/renderer/src/features/live-preview/Tracker.tsx',
    'src/renderer/src/shell/Dock.tsx',
    'src/renderer/src/shell/StatusBar.tsx',
  ];
  for (let i = 0; files.length < 2000; i++) {
    const mod = String(Math.floor(i / 20)).padStart(3, '0');
    const file = String(i % 20).padStart(3, '0');
    files.push(`src/features/mod-${mod}/file-${file}.ts`);
  }
  return files;
}

export async function prepareScenario(root, options = {}) {
  const scenario = options.scenario ?? 'default';
  if (!SCENARIO_IDS.includes(scenario)) {
    throw new Error(`Unknown scenario "${scenario}". Valid scenarios: ${SCENARIO_IDS.join(', ')}.`);
  }
  const wsLink = options.wsLink ?? null;

  root = root ? await realpath(root) : await realpath(await mkdtemp(join(tmpdir(), 'vomp-speed-')));
  const env = await initializeFixture(root, 'http://127.0.0.1:1/v1');
  const frames = (
    await Promise.all(
      ['completion-astra', 'completion-bash', 'completion-wait'].map(async name =>
        (await readFile(join(sampleDir, `${name}.jsonl`), 'utf8'))
          .trim()
          .split('\n')
          .map(line => JSON.parse(line).frame),
      ),
    )
  ).flat();
  const welcome = structuredClone(frames.find(frame => frame.t === 'welcome'));
  const recorded = frames.filter(frame => frame.t === 'entry').map(frame => frame.entry);
  const assistant = recorded.find(entry => entry.message?.role === 'assistant');
  const tool = recorded.find(entry => entry.message?.role === 'toolResult');
  if (!assistant || !tool) throw new Error('Recorded omp message templates are missing.');

  const projectPath = join(root, 'work');
  const sessionDir = join(env.PI_CODING_AGENT_DIR, 'sessions', '--speed-fixture--');
  await mkdir(sessionDir, { recursive: true });
  const image = INLINE_PNG_BASE64;
  let sequence = 0;

  function entries(count, prefix) {
    let parentId = null;
    const rows = [];
    const push = message => {
      const id = `${prefix}-${++sequence}`;
      const entry = {
        type: 'message',
        id,
        parentId,
        timestamp: new Date(1793952000000 + sequence * 1000).toISOString(),
        runtime: { version: '19.4.11' },
        message,
      };
      rows.push(entry);
      parentId = id;
    };
    for (let turn = 0; rows.length < count; turn++) {
      push({
        role: 'user',
        content: [
          { type: 'text', text: `Inspect batch ${turn}. Include code and tool evidence.` },
          ...(turn % 80 === 0 ? [{ type: 'image', data: image, mimeType: 'image/png' }] : []),
        ],
        timestamp: 1793952000000 + sequence * 1000,
      });
      const name = ['bash', 'read', 'grep', 'edit', 'write', 'eval', 'todo', 'task'][turn % 8];
      const id = `${prefix}-call-${turn}`;
      const args =
        name === 'bash'
          ? { command: 'printf "fixture evidence\\n"', i: 'Inspecting fixture evidence' }
          : name === 'eval'
            ? { code: 'print(42)', language: 'py', i: 'Calculating fixture result' }
            : name === 'task'
              ? { tasks: [{ agent: 'scout', task: 'Inspect recorded fixture', name: `PastHelper${turn}` }] }
              : name === 'todo'
                ? { phases: [{ name: 'Inspect', tasks: [{ content: 'Read source', status: 'completed' }] }] }
                : {
                    path: `src/batch-${turn}.ts`,
                    pattern: 'fixture',
                    content: 'export const fixture = 42;',
                    i: 'Inspecting recorded source',
                  };
      push({
        ...structuredClone(assistant.message),
        content: [
          { type: 'thinking', thinking: `Checking batch ${turn} against the recorded session shape.` },
          {
            type: 'text',
            text: `Batch ${turn} has a bounded update.\n\n\`\`\`typescript\nexport function batch${turn}(value: number) {\n  return value * 2;\n}\n\`\`\`\n\nThe next tool records the evidence.`,
          },
          { type: 'toolCall', id, name, arguments: args },
        ],
        stopReason: 'toolUse',
        timestamp: 1793952000000 + sequence * 1000,
      });
      push({
        ...structuredClone(tool.message),
        toolCallId: id,
        toolName: name,
        content: [
          {
            type: 'text',
            text: `Fixture ${name} result for batch ${turn}.\n` + 'export const value = 42;\n'.repeat(12),
          },
        ],
        details: name === 'todo' ? args : {},
        isError: false,
        timestamp: 1793952000000 + sequence * 1000,
      });
      push({
        ...structuredClone(assistant.message),
        content: [
          {
            type: 'text',
            text: `Batch ${turn} is complete.\n\n- Read the source\n- Checked the tool result\n- Kept the update local\n\n\`\`\`json\n{"batch":${turn},"ok":true}\n\`\`\``,
          },
        ],
        stopReason: 'stop',
        timestamp: 1793952000000 + sequence * 1000,
      });
    }
    return rows.slice(0, count);
  }

  function appendGeneratedImages(rows, count) {
    let parentId = rows.at(-1)?.id ?? null;
    for (let i = 0; i < count; i++) {
      const callId = `speed-gen-img-${i + 1}`;
      const callEntryId = `heavy-img-call-${++sequence}`;
      rows.push({
        type: 'message',
        id: callEntryId,
        parentId,
        timestamp: new Date(1793952000000 + sequence * 1000).toISOString(),
        runtime: { version: '19.4.11' },
        message: {
          ...structuredClone(assistant.message),
          content: [
            { type: 'text', text: `Rendering visual output ${i + 1}.` },
            {
              type: 'toolCall',
              id: callId,
              name: 'generate_image',
              arguments: { prompt: `Speed fixture preview image ${i + 1}` },
            },
          ],
          stopReason: 'toolUse',
          timestamp: 1793952000000 + sequence * 1000,
        },
      });
      parentId = callEntryId;
      const resultEntryId = `heavy-img-res-${++sequence}`;
      rows.push({
        type: 'message',
        id: resultEntryId,
        parentId,
        timestamp: new Date(1793952000000 + sequence * 1000).toISOString(),
        runtime: { version: '19.4.11' },
        message: {
          ...structuredClone(tool.message),
          toolCallId: callId,
          toolName: 'generate_image',
          content: [{ type: 'text', text: `Generated preview image ${i + 1}.` }],
          details: {
            images: [{ type: 'image', data: image, mimeType: 'image/png' }],
          },
          isError: false,
          timestamp: 1793952000000 + sequence * 1000,
        },
      });
      parentId = resultEntryId;
    }
    return rows;
  }

  const isScroll500 = scenario === 'transcript-scroll-500';
  const mainTabId = isScroll500 ? 'speed-scroll-500' : 'speed-heavy';
  const mainTitle = isScroll500 ? '500-entry scroll fixture' : 'Heavy speed fixture';
  const mainEntries = isScroll500 ? entries(500, 'scroll500') : entries(1400, 'heavy');
  if (scenario === 'live-preview-dock' || scenario === 'ws-ipc') {
    appendGeneratedImages(mainEntries, 4);
  }

  const header = {
    ...welcome.header,
    id: isScroll500 ? 'speed-scroll-500' : 'speed-heavy-1816',
    cwd: projectPath,
    title: mainTitle,
  };
  const sessionFile = join(
    sessionDir,
    isScroll500 ? '2026-11-06_speed-scroll-500.jsonl' : '2026-11-06_speed-heavy.jsonl',
  );
  const jsonl = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
  await writeFile(sessionFile, jsonl([header, ...mainEntries]));

  const helperDir = sessionFile.replace(/\.jsonl$/, '');
  await mkdir(helperDir, { recursive: true });
  const helpers = [];
  const helperCount = isScroll500 ? 0 : 4;
  for (let i = 0; i < helperCount; i++) {
    const id = `SpeedHelper${i + 1}`;
    const file = join(helperDir, `${id}.jsonl`);
    const text = jsonl([{ ...header, id, title: id }, ...entries(350, id)]);
    await writeFile(file, text);
    helpers.push({ id, file, text });
  }

  const lightFile = join(sessionDir, '2026-11-06_speed-light.jsonl');
  const light = entries(12, 'light');
  await writeFile(lightFile, jsonl([{ ...header, id: 'speed-light', title: 'Light speed fixture' }, ...light]));

  const tabs = [
    { id: mainTabId, title: mainTitle, sessionFile, projectPath },
    { id: 'speed-light', title: 'Light speed fixture', sessionFile: lightFile, projectPath },
  ];

  const livePreview = scenario === 'live-preview-dock' || scenario === 'tool-stream' || scenario === 'ws-ipc';
  const docks =
    scenario === 'live-preview-dock' || scenario === 'ws-ipc'
      ? {
          [mainTabId]: { open: true, pane: 'outputs', width: 440 },
          'speed-light': { open: false, pane: 'diff', width: 421 },
        }
      : scenario === 'tool-stream'
        ? {
            [mainTabId]: { open: true, pane: 'tasks', width: 440 },
            'speed-light': { open: false, pane: 'diff', width: 421 },
          }
        : {};

  const prefs = {
    setupCompleted: true,
    tourCompleted: true,
    sendCrashReports: false,
    livePreview,
    livePreviewOpenOutputs: false,
    newUserApproval: 'done',
  };

  const layout = {
    tabs,
    activeTabId: tabs[1].id,
    activeProject: projectPath,
    splitTabId: null,
    focusedSplit: 'primary',
    sidebarOpen: true,
    unseenChats: {},
    docks,
  };

  const seed = join(root, 'speed-layout.json');
  await writeFile(seed, JSON.stringify(layout));
  await writeFile(join(env.VOMP_DEV_PROFILE, 'preferences.json'), JSON.stringify(prefs));

  const git = scenario === 'live-preview-dock' || scenario === 'ws-ipc' ? buildGitFixture(projectPath) : null;
  const composerSeed = scenario === 'composer-typing' ? buildComposerSeed() : null;
  const projectFiles = scenario === 'composer-typing' ? buildProjectFiles() : [];
  const isStreaming = scenario !== 'composer-typing' && scenario !== 'transcript-scroll-500';

  const data = {
    root,
    seed,
    projectPath,
    scenario,
    mainTabId,
    tabs,
    header,
    entries: mainEntries,
    light,
    helpers,
    assistant: assistant.message,
    state: { ...welcome.state, cwd: projectPath, sessionName: header.title, isStreaming },
    provenance: ['completion-astra.jsonl', 'completion-bash.jsonl', 'completion-wait.jsonl'],
    streamIntervalMs: 20,
    helperIntervalMs: 250,
    appendIntervalMs: 2000,
    prefs,
    layout,
    docks,
    git,
    composerSeed,
    projectFiles,
    wsLink,
    cloneIpc: scenario === 'ws-ipc',
  };
  await writeFile(join(root, 'speed-scenario.json'), JSON.stringify(data));
  return data;
}

if (process.argv.includes('--prepare')) {
  const scenarioIdx = process.argv.indexOf('--scenario');
  const scenario = scenarioIdx >= 0 ? process.argv[scenarioIdx + 1] : 'default';
  const data = await prepareScenario(undefined, { scenario });
  console.log(
    JSON.stringify(
      {
        scenario: data.scenario,
        root: data.root,
        seed: data.seed,
        mainTabId: data.mainTabId,
        entries: data.entries.length,
        helpers: data.helpers.length,
      },
      null,
      2,
    ),
  );
}
