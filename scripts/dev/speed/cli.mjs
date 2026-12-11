import { resolve } from 'node:path';
import { SCENARIO_IDS, checkout as defaultCheckout } from './scenario.mjs';

const VALUE_FLAGS = new Set([
  '--source-root',
  '--seconds',
  '--output',
  '--root',
  '--port',
  '--main-port',
  '--scenario',
  '--scenarios',
  '--omp',
]);

const BOOLEAN_FLAGS = new Set([
  '--headless',
  '--production',
  '--all',
  '--include-main-loop',
  '--no-cpu-profile',
  '--allow-errors',
]);

export function resolveScenarioSelection(rawTokens, validScenarios = SCENARIO_IDS) {
  if (rawTokens.length === 0) {
    return { scenarios: ['default'], explicitAll: false };
  }
  const expanded = [];
  let explicitAll = false;
  for (const token of rawTokens) {
    for (const part of String(token).split(',')) {
      const id = part.trim();
      if (!id) continue;
      if (id === 'all') {
        explicitAll = true;
        for (const candidate of validScenarios) {
          if (!expanded.includes(candidate)) expanded.push(candidate);
        }
        continue;
      }
      if (!validScenarios.includes(id)) {
        throw new Error(`Unknown scenario "${id}". Valid scenarios: ${validScenarios.join(', ')}, all.`);
      }
      if (!expanded.includes(id)) expanded.push(id);
    }
  }
  if (expanded.length === 0) {
    throw new Error(`Scenario selector is empty. Valid scenarios: ${validScenarios.join(', ')}, all.`);
  }
  return { scenarios: expanded, explicitAll };
}

export function parseMeasureArgs(argv, options = {}) {
  const validScenarios = options.validScenarios ?? SCENARIO_IDS;
  const fallbackCheckout = options.checkout ?? defaultCheckout;
  const values = new Map();
  const flags = new Set();
  const rawScenarios = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (BOOLEAN_FLAGS.has(arg)) {
      flags.add(arg);
      if (arg === '--all') rawScenarios.push('all');
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`${arg} requires a value.`);
      }
      i++;
      if (arg === '--scenario' || arg === '--scenarios') {
        rawScenarios.push(next);
      } else {
        values.set(arg, next);
      }
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  const headless = flags.has('--headless');
  const production = flags.has('--production');
  const includeMainLoop = flags.has('--include-main-loop');
  const cpuProfile = !flags.has('--no-cpu-profile');
  const allowErrors = flags.has('--allow-errors');

  if (production && !headless) {
    throw new Error('--production requires --headless; Electron paths remain development-only.');
  }
  if (values.has('--source-root') && !production) {
    throw new Error('--source-root requires --production.');
  }

  const seconds = Number(values.get('--seconds') ?? 30);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error('--seconds must be positive.');
  }

  const { scenarios, explicitAll } = resolveScenarioSelection(rawScenarios, validScenarios);
  if (!headless && (scenarios.length > 1 || explicitAll)) {
    throw new Error('Multi-scenario mode requires --headless.');
  }

  const root = values.has('--root') ? resolve(values.get('--root')) : null;
  const port = values.has('--port') ? Number(values.get('--port')) : null;
  const mainPort = values.has('--main-port') ? Number(values.get('--main-port')) : null;
  const isValidPort = value => Number.isInteger(value) && value >= 1 && value <= 65535;

  if (port !== null && !isValidPort(port)) {
    throw new Error('--port must be an integer between 1 and 65535.');
  }
  if (mainPort !== null && !isValidPort(mainPort)) {
    throw new Error('--main-port must be an integer between 1 and 65535.');
  }
  if (!headless && (!root || port === null || mainPort === null)) {
    throw new Error('Electron: --root <prepared root> --port <CDP> --main-port <Node inspector> required.');
  }

  const sourceRoot = resolve(values.get('--source-root') ?? fallbackCheckout);
  const output = resolve(values.get('--output') ?? '/tmp/vomp-speed-result.json');
  const ompBin = values.has('--omp') ? resolve(values.get('--omp')) : null;
  const multiScenario = scenarios.length > 1 || explicitAll || includeMainLoop;

  return {
    headless,
    production,
    sourceRoot,
    seconds,
    output,
    root,
    port,
    mainPort,
    scenarios,
    explicitAll,
    multiScenario,
    includeMainLoop,
    cpuProfile,
    allowErrors,
    ompBin,
  };
}
