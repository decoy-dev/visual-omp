import type { Plugin } from 'vite';
import { parse } from '@babel/parser';

interface NestedTimedRule {
  parent: string;
  variable: string;
  metric: string;
}

interface ObjectMethodTimedRule {
  variable: string;
  method: string;
  metric: string;
}

interface FileRule {
  suffix: string;
  timed?: Record<string, string>;
  profiled?: Record<string, string>;
  nestedTimed?: readonly NestedTimedRule[];
  objectMethodTimed?: readonly ObjectMethodTimedRule[];
}

export const SPEED_FILE_RULES: readonly FileRule[] = [
  {
    suffix: '/features/panes/derive.ts',
    timed: {
      helpersOf: 'helpersOf',
      helpersByCall: 'helpersByCall',
      transcriptItems: 'transcriptItems',
      backgroundJobs: 'backgroundJobs',
      todoUpdates: 'todoUpdates',
      fileEdits: 'fileEdits',
      chatOutputs: 'chatOutputs',
    },
  },
  { suffix: '/state/history.ts', timed: { parseSessionHistory: 'parseSessionHistory' } },
  {
    suffix: '/chat/transcript/turns.ts',
    timed: { transcriptLayout: 'transcriptLayout', liveLayoutEntries: 'liveLayoutEntries' },
  },
  { suffix: '/chat/transcript/localRuns.ts', timed: { nativeRuns: 'nativeRuns' } },
  { suffix: '/ui/rich-content.ts', timed: { hydrateRichContent: 'hydrateRichContent' } },
  { suffix: '/ui/diagram-source.ts', timed: { figurePalette: 'figurePalette' } },
  { suffix: '/ui/mermaid-render.ts', timed: { renderMermaid: 'renderMermaid' } },
  {
    suffix: '/collab/lib/codec.ts',
    timed: { open: 'collab.codec.open', asStrict: 'collab.codec.asStrict' },
  },
  { suffix: '/features/live-preview/subjects.ts', timed: { deriveSubjects: 'deriveSubjects' } },
  {
    suffix: '/features/live-preview/store.ts',
    objectMethodTimed: [{ variable: 'useLivePreview', method: 'update', metric: 'useLivePreview.update' }],
  },
  {
    suffix: '/features/live-preview/Tracker.tsx',
    profiled: { Tracker: 'LivePreviewTracker' },
    nestedTimed: [{ parent: 'trackSession', variable: 'run', metric: 'LivePreviewTracker.run' }],
  },
  { suffix: '/chat/ChatView.tsx', profiled: { ChatView: 'ChatView' } },
  { suffix: '/chat/SessionHeader.tsx', profiled: { SessionHeader: 'SessionHeader', WorkChip: 'WorkChip' } },
  { suffix: '/chat/composer/Composer.tsx', profiled: { Composer: 'Composer' } },
  {
    suffix: '/chat/transcript/Transcript.tsx',
    profiled: { Transcript: 'Transcript', TranscriptBody: 'TranscriptBody' },
  },
  {
    suffix: '/features/panes/TasksPane.tsx',
    profiled: { TasksPane: 'TasksPane', HelperList: 'HelperList', HelperRow: 'HelperRow' },
  },
  { suffix: '/features/panes/OutputsPane.tsx', profiled: { OutputsPane: 'OutputsPane' } },
  {
    suffix: '/features/panes/DiffPane.tsx',
    profiled: { DiffPane: 'DiffPane', DiffView: 'DiffView', FileSection: 'FileSection' },
  },
  { suffix: '/shell/Dock.tsx', profiled: { Dock: 'Dock' } },
  { suffix: '/shell/StatusBar.tsx', profiled: { StatusBar: 'StatusBar', OmpItem: 'OmpItem' } },
  {
    suffix: '/transcript/Markdown.tsx',
    profiled: { Markdown: 'Markdown', StreamingMarkdown: 'StreamingMarkdown' },
  },
];

interface TextEdit {
  start: number;
  end: number;
  text: string;
}

function isMemoCallee(callee: { type: string; name?: string; property?: { type: string; name?: string } }): boolean {
  if (callee.type === 'Identifier' && callee.name === 'memo') return true;
  if (callee.type === 'MemberExpression' && callee.property?.type === 'Identifier' && callee.property.name === 'memo') {
    return true;
  }
  return false;
}

function addTimingEdits(edits: TextEdit[], bodyStart: number, bodyEnd: number, metric: string): void {
  edits.push({
    start: bodyStart + 1,
    end: bodyStart + 1,
    text: '\nconst __speedStart = performance.now(); try {\n',
  });
  edits.push({
    start: bodyEnd - 1,
    end: bodyEnd - 1,
    text: `\n} finally { (globalThis as unknown as { __vompSpeed?: { cost(name: string, ms: number): void } }).__vompSpeed?.cost(${JSON.stringify(metric)}, performance.now() - __speedStart); }\n`,
  });
}

function findObjectExpressionInInit(node: unknown): { properties: readonly unknown[] } | null {
  if (!node || typeof node !== 'object') return null;
  const record = node as { type?: string; body?: unknown; arguments?: readonly unknown[] };
  if (record.type === 'ObjectExpression') {
    return record as unknown as { properties: readonly unknown[] };
  }
  if (record.type === 'ArrowFunctionExpression' || record.type === 'FunctionExpression') {
    const body = record.body as { type?: string; body?: readonly { type?: string; argument?: unknown }[] } | undefined;
    if (body?.type === 'ObjectExpression') {
      return body as unknown as { properties: readonly unknown[] };
    }
    if (body?.type === 'BlockStatement' && Array.isArray(body.body)) {
      for (const stmt of body.body) {
        if (stmt.type === 'ReturnStatement') {
          const nested = findObjectExpressionInInit(stmt.argument);
          if (nested) return nested;
        }
      }
    }
  }
  if (record.type === 'CallExpression' && Array.isArray(record.arguments)) {
    for (const arg of record.arguments) {
      const nested = findObjectExpressionInInit(arg);
      if (nested) return nested;
    }
  }
  return null;
}

export function transformSpeedModule(
  code: string,
  id: string,
  onError: (message: string) => never = message => {
    throw new Error(message);
  },
): { code: string; map: null } | null {
  const path = id.replaceAll('\\', '/');
  if (!path.includes('/src/renderer/src/') || !/\.(ts|tsx)$/.test(path) || /\.(test|spec)\./.test(path)) {
    return null;
  }

  const isSessionFile = path.endsWith('/state/session.ts');
  const rule = SPEED_FILE_RULES.find(candidate => path.endsWith(candidate.suffix));
  if (!isSessionFile && !rule) return null;

  let result = code;
  if (isSessionFile) {
    const needle = 'for (const listener of this.#listeners) listener();';
    if (!code.includes(needle)) {
      onError('SessionController notification boundary changed. Update the speed probe.');
    }
    result = code.replace(
      needle,
      '(window as unknown as { __vompSpeed?: { notify(count: number): void } }).__vompSpeed?.notify(this.#listeners.size);\n\t\t' +
        needle,
    );
    if (!rule) return { code: result, map: null };
  }

  const ast = parse(result, { sourceType: 'module', plugins: ['typescript', 'jsx'] });
  const edits: TextEdit[] = [];
  const wrappers: string[] = [];
  let hasProfiled = false;
  const matchedObjectMethods = new Set<string>();
  const matchedNested = new Set<string>();

  for (const statement of ast.program.body) {
    const isExported = statement.type === 'ExportNamedDeclaration';
    const declaration = isExported ? statement.declaration : statement;
    if (!declaration) continue;

    if (declaration.type === 'FunctionDeclaration' && declaration.id && declaration.body) {
      const name = declaration.id.name;
      const bodyStart = declaration.body.start;
      const bodyEnd = declaration.body.end;
      const idStart = declaration.id.start;
      const idEnd = declaration.id.end;

      const timedMetric = rule?.timed?.[name];
      if (timedMetric && bodyStart !== null && bodyStart !== undefined && bodyEnd !== null && bodyEnd !== undefined) {
        addTimingEdits(edits, bodyStart, bodyEnd, timedMetric);
      }

      const profileId = rule?.profiled?.[name];
      if (
        profileId &&
        bodyStart !== null &&
        bodyStart !== undefined &&
        idStart !== null &&
        idStart !== undefined &&
        idEnd !== null &&
        idEnd !== undefined
      ) {
        hasProfiled = true;
        const zeroArgs = declaration.params.length === 0;
        const paramSig = zeroArgs ? '' : `props: Parameters<typeof __speedBody_${name}>[0]`;
        const propArg = zeroArgs ? 'null' : 'props';
        const callback = `onRender: (id: string, phase: string, ms: number) => (window as unknown as { __vompSpeed?: { profile(id: string, phase: string, ms: number): void } }).__vompSpeed?.profile(id, phase, ms)`;
        const body = `return __speedCreate(__speedProfiler, { id: ${JSON.stringify(profileId)}, ${callback} }, __speedCreate(__speedBody_${name}, ${propArg}));`;
        edits.push({ start: idStart, end: idEnd, text: `__speedBody_${name}` });
        wrappers.push(`${isExported ? 'export ' : ''}function ${name}(${paramSig}) { ${body} }`);
        edits.push({
          start: bodyStart + 1,
          end: bodyStart + 1,
          text: `\n(window as unknown as { __vompSpeed?: { render(name: string): void } }).__vompSpeed?.render(${JSON.stringify(profileId)});\n`,
        });
      }

      if (rule?.nestedTimed) {
        for (const nestedRule of rule.nestedTimed) {
          if (nestedRule.parent !== name) continue;
          for (const inner of declaration.body.body) {
            if (inner.type !== 'VariableDeclaration') continue;
            for (const decl of inner.declarations) {
              if (decl.id.type !== 'Identifier' || decl.id.name !== nestedRule.variable) continue;
              const init = decl.init;
              if (
                (init?.type === 'ArrowFunctionExpression' || init?.type === 'FunctionExpression') &&
                init.body.type === 'BlockStatement' &&
                init.body.start !== null &&
                init.body.start !== undefined &&
                init.body.end !== null &&
                init.body.end !== undefined
              ) {
                addTimingEdits(edits, init.body.start, init.body.end, nestedRule.metric);
                matchedNested.add(`${nestedRule.parent}.${nestedRule.variable}`);
              }
            }
          }
        }
      }
      continue;
    }

    if (declaration.type === 'VariableDeclaration') {
      for (const item of declaration.declarations) {
        const varName = item.id.type === 'Identifier' ? item.id.name : null;

        if (rule?.objectMethodTimed && varName) {
          for (const omRule of rule.objectMethodTimed) {
            if (omRule.variable !== varName) continue;
            const obj = findObjectExpressionInInit(item.init);
            if (!obj) continue;
            for (const prop of obj.properties) {
              if (!prop || typeof prop !== 'object') continue;
              const rec = prop as {
                type?: string;
                key?: { type?: string; name?: string };
                body?: { start?: number | null; end?: number | null };
                value?: { type?: string; body?: { type?: string; start?: number | null; end?: number | null } };
              };
              if (rec.key?.type !== 'Identifier' || rec.key.name !== omRule.method) continue;
              if (
                rec.type === 'ObjectMethod' &&
                rec.body?.start !== null &&
                rec.body?.start !== undefined &&
                rec.body?.end !== null &&
                rec.body?.end !== undefined
              ) {
                addTimingEdits(edits, rec.body.start, rec.body.end, omRule.metric);
                matchedObjectMethods.add(`${omRule.variable}.${omRule.method}`);
              } else if (
                rec.type === 'ObjectProperty' &&
                (rec.value?.type === 'FunctionExpression' || rec.value?.type === 'ArrowFunctionExpression') &&
                rec.value.body?.type === 'BlockStatement' &&
                rec.value.body.start !== null &&
                rec.value.body.start !== undefined &&
                rec.value.body.end !== null &&
                rec.value.body.end !== undefined
              ) {
                addTimingEdits(edits, rec.value.body.start, rec.value.body.end, omRule.metric);
                matchedObjectMethods.add(`${omRule.variable}.${omRule.method}`);
              }
            }
          }
        }

        if (item.init?.type === 'CallExpression' && isMemoCallee(item.init.callee)) {
          const first = item.init.arguments[0];
          if (
            !first ||
            (first.type !== 'FunctionExpression' && first.type !== 'ArrowFunctionExpression')
          ) {
            continue;
          }
          const fnName = first.type === 'FunctionExpression' && first.id ? first.id.name : varName;
          if (!fnName) continue;
          const profileId = rule?.profiled?.[fnName];
          const timedMetric = rule?.timed?.[fnName];

          if (
            timedMetric &&
            first.body.type === 'BlockStatement' &&
            first.body.start !== null &&
            first.body.start !== undefined &&
            first.body.end !== null &&
            first.body.end !== undefined
          ) {
            addTimingEdits(edits, first.body.start, first.body.end, timedMetric);
          }

          if (
            profileId &&
            first.start !== null &&
            first.start !== undefined &&
            first.end !== null &&
            first.end !== undefined
          ) {
            hasProfiled = true;
            const zeroArgs = first.params.length === 0;
            const paramSig = zeroArgs ? '' : `props: Parameters<typeof __speedBody_${fnName}>[0]`;
            const propArg = zeroArgs ? 'null' : 'props';
            const callback = `onRender: (id: string, phase: string, ms: number) => (window as unknown as { __vompSpeed?: { profile(id: string, phase: string, ms: number): void } }).__vompSpeed?.profile(id, phase, ms)`;
            const renderCall =
              first.body.type === 'BlockStatement'
                ? ''
                : `(window as unknown as { __vompSpeed?: { render(name: string): void } }).__vompSpeed?.render(${JSON.stringify(profileId)}); `;
            const body = `${renderCall}return __speedCreate(__speedProfiler, { id: ${JSON.stringify(profileId)}, ${callback} }, __speedCreate(__speedBody_${fnName}, ${propArg}));`;
            // Keep memo at the original binding: only its render callback gains a Profiler boundary.
            edits.push({
              start: first.start,
              end: first.start,
              text: `((__speedBody_${fnName}) => function ${fnName}(${paramSig}) { ${body} })(`,
            });
            edits.push({ start: first.end, end: first.end, text: ')' });
            if (
              first.body.type === 'BlockStatement' &&
              first.body.start !== null &&
              first.body.start !== undefined
            ) {
              edits.push({
                start: first.body.start + 1,
                end: first.body.start + 1,
                text: `\n(window as unknown as { __vompSpeed?: { render(name: string): void } }).__vompSpeed?.render(${JSON.stringify(profileId)});\n`,
              });
            }
          }
        }
      }
    }
  }

  if (rule?.objectMethodTimed) {
    for (const omRule of rule.objectMethodTimed) {
      const key = `${omRule.variable}.${omRule.method}`;
      if (!matchedObjectMethods.has(key)) {
        onError(`Speed probe target ${key} not found in ${rule.suffix}. Update scripts/dev/speed/plugin.ts.`);
      }
    }
  }
  if (rule?.nestedTimed) {
    for (const nestedRule of rule.nestedTimed) {
      const key = `${nestedRule.parent}.${nestedRule.variable}`;
      if (!matchedNested.has(key)) {
        onError(`Speed probe target ${key} not found in ${rule.suffix}. Update scripts/dev/speed/plugin.ts.`);
      }
    }
  }

  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  }
  if (hasProfiled) {
    result =
      'import { Profiler as __speedProfiler, createElement as __speedCreate } from "react";\n' +
      result +
      (wrappers.length > 0 ? '\n' + wrappers.join('\n') : '');
  }
  return { code: result, map: null };
}

/** Opt-in serve transform. No probe calls or Profiler wrappers enter a production build. */
export function speedProbe(): Plugin {
  return {
    name: 'vomp:speed-probe',
    apply: 'serve',
    enforce: 'pre',
    transform(code, id) {
      return transformSpeedModule(code, id, message => this.error(message));
    },
  };
}
