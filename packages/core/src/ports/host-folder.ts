export type FolderInfo =
  | { exists: false }
  | { exists: true; isDirectory: boolean; /** Canonical path with symlinks resolved. */ realPath: string };

export interface HostFolderInspector {
  inspect(path: string): Promise<FolderInfo>;
  homeDir(): string;
  /** Names of the folder's direct entries (for stack detection). */
  listEntries(path: string): Promise<string[]>;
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
