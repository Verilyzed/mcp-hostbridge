import type { ValueProviderId } from '../domain/palette';
export type FolderInfo =
  | { exists: false }
  | { exists: true; isDirectory: boolean; /** Canonical path with symlinks resolved. */ realPath: string };

export interface HostFolderInspector {
  inspect(path: string): Promise<FolderInfo>;
  homeDir(): string;
  /** Names of the folder's direct entries (for stack detection). */
  /**
   * Entries below `path` up to `maxDepth` levels, as relative `/`-separated
   * paths. Skips symlinks, hidden folders and build/dependency folders.
   */
  listTree(path: string, maxDepth: number): Promise<string[]>;
  /**
   * Resolves `path` (relative to `root`) with symlinks followed and returns the
   * canonical path only if it stays inside `root`; otherwise null.
   */
  resolveInside(root: string, path: string): Promise<string | null>;
}

export type ConfigFileState =
  | { state: 'missing' }
  | { state: 'present'; text: string; hash: string }
  /** e.g. `.hostbridge` is a symlink or the file is too large. Never followed. */
  | { state: 'unsafe'; reason: string };

/** Reads and writes `<project>/.hostbridge/project.json` without following symlinks. */
export interface ProjectConfigStore {
  read(projectRoot: string): Promise<ConfigFileState>;
  /** Writes the text and returns its hash. */
  write(projectRoot: string, text: string): Promise<string>;
}

/** Native "choose folder" dialog on the host; optional. */
export interface FolderPicker {
  pick(): Promise<string | null>;
}

/** One allowed value read from the project, with what it stands for (a script's body), if known. */
export interface ProjectValue {
  value: string;
  detail: string | null;
}

/**
 * Reads allowed param values from files in a worktree (see VALUE_PROVIDERS):
 * Melos scripts, npm scripts. Files are agent-writable in mounted mode, so
 * values are checked again on every run and details shown at approval.
 * Missing files give an empty list; unreadable ones throw.
 */
export interface ProjectValueReader {
  read(provider: ValueProviderId, root: string): Promise<ProjectValue[]>;
}
