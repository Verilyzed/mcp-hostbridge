import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import type { FolderInfo, FolderPicker, HostFolderInspector, ProcessRunner } from '@hostbridge/core';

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
}

/** macOS "Choose Folder" dialog via osascript. */
export class MacFolderPicker implements FolderPicker {
  constructor(private readonly runner: ProcessRunner) {}
  async pick(): Promise<string | null> {
    const r = await this.runner.run(
      [
        '/usr/bin/osascript',
        '-e',
        'POSIX path of (choose folder with prompt "Choose a project folder for HostBridge")',
      ],
      { timeoutMs: 10 * 60_000 },
    );
    if (r.exitCode !== 0) return null; // cancelled
    const path = r.stdout.trim().replace(/\/$/, '');
    return path || null;
  }
}
