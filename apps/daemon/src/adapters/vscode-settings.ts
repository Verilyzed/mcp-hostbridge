import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { credentialBridgeName, type EditorSettingsInspector, VSCODE_CREDENTIAL_BRIDGES } from '@hostbridge/core';

/**
 * Reads VS Code's user settings on the Mac (default profile and every other
 * profile, since each has its own settings file). A bridge counts as on unless
 * a file sets it to false: that is VS Code's default. Fails closed on a file
 * that cannot be parsed.
 */
export class VsCodeUserSettings implements EditorSettingsInspector {
  constructor(private readonly userDir: string) {}

  async credentialBridgesOn(): Promise<string[]> {
    const files = [join(this.userDir, 'settings.json')];
    const profiles = await readdir(join(this.userDir, 'profiles'), { withFileTypes: true }).catch(() => []);
    for (const p of profiles) if (p.isDirectory()) files.push(join(this.userDir, 'profiles', p.name, 'settings.json'));

    const on: string[] = [];
    for (const file of files) {
      const text = await readFile(file, 'utf8').catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return '{}';
        throw e;
      });
      const settings = parseJsonc(text, file);
      for (const b of VSCODE_CREDENTIAL_BRIDGES) {
        const name = credentialBridgeName(b);
        if (settings[name] !== false) on.push(`${name} is on in ${file}`);
      }
    }
    return on;
  }
}

/** VS Code's own folder of user settings on this platform. */
export function defaultVsCodeUserDir(home: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'darwin' ? join(home, 'Library/Application Support/Code/User') : join(home, '.config/Code/User');
}

/** settings.json is JSON with comments and trailing commas; only the top-level object matters here. */
export function parseJsonc(text: string, file = 'settings.json'): Record<string, unknown> {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i] as string;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  out = out.replace(/,(\s*[}\]])/g, '$1');
  let data: unknown;
  try {
    data = out.trim() ? JSON.parse(out) : {};
  } catch {
    throw new Error(`${file} is not valid JSON`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${file} is not a settings object`);
  return data as Record<string, unknown>;
}
