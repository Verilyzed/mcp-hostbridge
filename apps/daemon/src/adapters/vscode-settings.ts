import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { credentialBridgeName, type EditorSettingsInspector, VSCODE_CREDENTIAL_BRIDGES } from '@hostbridge/core';

interface SettingsFile {
  /** Shown to the user: "default profile" or the profile's name. */
  profile: string;
  path: string;
}

/**
 * Reads VS Code's user settings on the Mac: the default profile and every
 * profile VS Code lists in globalStorage/storage.json with its own settings
 * (a profile can share the default one's). Folders under profiles/ that VS
 * Code does not list are not profiles a window can use. If that list cannot
 * be read, every folder counts (fail closed). A bridge counts as on unless the
 * file sets it to false: that is VS Code's default. A file that cannot be
 * parsed fails closed.
 */
export class VsCodeUserSettings implements EditorSettingsInspector {
  constructor(private readonly userDir: string) {}

  async credentialBridgesOn(): Promise<string[]> {
    const on: string[] = [];
    for (const file of await this.#files()) {
      const text = await readFile(file.path, 'utf8').catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return '{}';
        throw e;
      });
      const settings = parseJsonc(text, file.path);
      for (const b of VSCODE_CREDENTIAL_BRIDGES) {
        const name = credentialBridgeName(b);
        if (settings[name] !== false) on.push(`${name} is on in the ${file.profile} (${file.path})`);
      }
    }
    return on;
  }

  async #files(): Promise<SettingsFile[]> {
    const files: SettingsFile[] = [{ profile: 'default profile', path: join(this.userDir, 'settings.json') }];
    const listed = await this.#listedProfiles();
    if (listed) {
      for (const p of listed) if (!p.sharesDefaultSettings) files.push({ profile: `profile "${p.name}"`, path: join(this.userDir, 'profiles', p.folder, 'settings.json') });
      return files;
    }
    const folders = await readdir(join(this.userDir, 'profiles'), { withFileTypes: true }).catch(() => []);
    for (const f of folders) if (f.isDirectory()) files.push({ profile: `profile folder ${f.name}`, path: join(this.userDir, 'profiles', f.name, 'settings.json') });
    return files;
  }

  /** The profiles VS Code knows, from globalStorage/storage.json; null when that cannot be read. */
  async #listedProfiles(): Promise<{ name: string; folder: string; sharesDefaultSettings: boolean }[] | null> {
    let data: unknown;
    try {
      data = JSON.parse(await readFile(join(this.userDir, 'globalStorage', 'storage.json'), 'utf8'));
    } catch (e) {
      // No storage.json at all: VS Code has never stored a profile.
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null;
    }
    const list = (data as { userDataProfiles?: unknown }).userDataProfiles;
    if (list === undefined) return [];
    if (!Array.isArray(list)) return null;
    const profiles: { name: string; folder: string; sharesDefaultSettings: boolean }[] = [];
    for (const raw of list) {
      const p = raw as { name?: unknown; location?: unknown; useDefaultFlags?: { settings?: unknown } };
      const folder = profileFolder(p.location);
      if (!folder) return null;
      profiles.push({ name: typeof p.name === 'string' ? p.name : folder, folder, sharesDefaultSettings: p.useDefaultFlags?.settings === true });
    }
    return profiles;
  }
}

/** A profile's folder under profiles/: stored as the folder name, or as a URI object. */
function profileFolder(location: unknown): string | null {
  const raw = typeof location === 'string' ? location : (location as { path?: unknown; fsPath?: unknown } | null)?.path ?? (location as { fsPath?: unknown } | null)?.fsPath;
  if (typeof raw !== 'string' || raw === '') return null;
  const folder = basename(raw);
  return /^[A-Za-z0-9._-]+$/.test(folder) && folder !== '.' && folder !== '..' ? folder : null;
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
