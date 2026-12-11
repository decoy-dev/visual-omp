import { existsSync } from 'node:fs';
import { join } from 'node:path';

export function chromeCandidates(platform = process.platform, env = process.env) {
  if (env.CHROME_BIN) return [env.CHROME_BIN];
  if (platform === 'darwin') {
    return ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  }
  if (platform === 'linux') {
    return [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    ];
  }
  if (platform === 'win32') {
    return [
      env.ProgramFiles && join(env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      env['ProgramFiles(x86)'] && join(env['ProgramFiles(x86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
      env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ].filter(Boolean);
  }
  return [];
}

export function resolveChromeBinary({ platform = process.platform, env = process.env, exists = existsSync } = {}) {
  if (env.CHROME_BIN) {
    if (!exists(env.CHROME_BIN)) {
      throw new Error(`CHROME_BIN does not exist: ${env.CHROME_BIN}`);
    }
    return env.CHROME_BIN;
  }
  const candidates = chromeCandidates(platform, env);
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  throw new Error(
    `No Chrome/Chromium executable found for ${platform}. Checked: ${candidates.join(', ') || '(none)'}. Set CHROME_BIN to override.`,
  );
}
