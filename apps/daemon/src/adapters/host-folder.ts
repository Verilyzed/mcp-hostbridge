import { createHash, randomBytes } from 'node:crypto';
import { constants as fsc } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type {
  ConfigFileState,
  FolderInfo,
  FolderPicker,
  HostFolderInspector,
  ProcessRunner,
  ProjectConfigStore,
} from '@hostbridge/core';

const inside = (child: string, root: string) => child === root || child.startsWith(root.endsWith(sep) ? root : root + sep);

export class NodeFolderInspector implements HostFolderInspector {
  async inspect(path: string): Promise<FolderInfo> {
    try {
      const real = await realpath(path);
      const info = await stat(real);
      return { exists: true, isDirectory: info.isDirectory(), realPath: real };
    } catch {
      return { exists: false };
    }
  }
  homeDir() {
    return homedir();
  }
  async listTree(path: string, maxDepth: number): Promise<string[]> {
    const out: string[] = [];
    let level = [''];
    for (let depth = 0; depth <= maxDepth && level.length && out.length < MAX_TREE; depth++) {
      const next: string[] = [];
      for (const rel of level) {
        let entries: import('node:fs').Dirent[];
        try {
          entries = await readdir(join(path, rel), { withFileTypes: true });
        } catch {
          continue;
        }
        for (const e of entries) {
          if (out.length >= MAX_TREE) break;
          const child = rel ? `${rel}/${e.name}` : e.name;
          out.push(child);
          // Dirents of symlinks are not directories: links are never followed.
          if (e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) next.push(child);
        }
      }
      level = next;
    }
    return out;
  }
  async resolveInside(root: string, path: string): Promise<string | null> {
    try {
      const realRoot = await realpath(root);
      const real = await realpath(resolve(realRoot, path));
      return inside(real, realRoot) ? real : null;
    } catch {
      return null;
    }
  }
}

const MAX_CONFIG_BYTES = 256 * 1024;
/** Stack detection never needs more than this, and must stay fast on huge folders. */
const MAX_TREE = 5000;
/** Build and dependency folders: never where a project's own markers are. */
const SKIP_DIRS = new Set(['node_modules', 'build', 'dist', 'Pods', 'DerivedData', 'vendor', 'target', 'coverage']);
const sha256 = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

/**
 * `.hostbridge/project.json` lives in a folder the agent can write, so neither
 * the directory nor the file may be a symlink: reading would leak, writing would
 * clobber a host file outside the project.
 */
export class FileProjectConfigStore implements ProjectConfigStore {
  async read(projectRoot: string): Promise<ConfigFileState> {
    const dir = join(projectRoot, '.hostbridge');
    const file = join(dir, 'project.json');
    const dirInfo = await lstat(dir).catch(() => null);
    if (!dirInfo) return { state: 'missing' };
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return { state: 'unsafe', reason: '.hostbridge is not a plain folder' };
    const info = await lstat(file).catch(() => null);
    if (!info) return { state: 'missing' };
    if (info.isSymbolicLink() || !info.isFile()) return { state: 'unsafe', reason: 'project.json is not a plain file' };
    if (info.size > MAX_CONFIG_BYTES) return { state: 'unsafe', reason: 'project.json is larger than 256 KB' };
    const handle = await open(file, fsc.O_RDONLY | fsc.O_NOFOLLOW).catch(() => null);
    if (!handle) return { state: 'unsafe', reason: 'project.json cannot be opened safely' };
    try {
      const text = await handle.readFile({ encoding: 'utf8' });
      return { state: 'present', text, hash: sha256(text) };
    } finally {
      await handle.close();
    }
  }

  async write(projectRoot: string, text: string): Promise<string> {
    const root = await realpath(projectRoot);
    const dir = join(root, '.hostbridge');
    const dirInfo = await lstat(dir).catch(() => null);
    if (!dirInfo) await mkdir(dir, { mode: 0o755 });
    else if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) throw new Error('.hostbridge is not a plain folder');
    const tmp = join(dir, `.project.json.${randomBytes(6).toString('hex')}.tmp`);
    // O_EXCL: never follows or reuses an existing path.
    const handle = await open(tmp, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o644);
    try {
      await handle.writeFile(text, 'utf8');
    } finally {
      await handle.close();
    }
    if (!inside(await realpath(tmp), root)) {
      await rm(tmp, { force: true });
      throw new Error('.hostbridge moved outside the project while writing');
    }
    await rename(tmp, join(dir, 'project.json'));
    return sha256(text);
  }
}

/** macOS "Choose Folder" dialog via osascript. */
export class MacFolderPicker implements FolderPicker {
  constructor(private readonly runner: ProcessRunner) {}
  async pick(): Promise<string | null> {
    const r = await this.runner.run(
      ['/usr/bin/osascript', '-e', 'POSIX path of (choose folder with prompt "Choose a project folder for HostBridge")'],
      { timeoutMs: 10 * 60_000 },
    );
    if (r.exitCode !== 0) return null; // cancelled
    const path = r.stdout.trim().replace(/\/$/, '');
    return path || null;
  }
}
