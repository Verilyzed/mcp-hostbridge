export type FolderInfo =
  | { exists: false }
  | { exists: true; isDirectory: boolean; /** Canonical path with symlinks resolved. */ realPath: string };

export interface HostFolderInspector {
  inspect(path: string): Promise<FolderInfo>;
  homeDir(): string;
}

/** Native "choose folder" dialog on the host; optional. */
export interface FolderPicker {
  pick(): Promise<string | null>;
}
