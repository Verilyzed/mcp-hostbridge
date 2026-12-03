export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  /** Returns a new unique id with the given prefix, e.g. `prj_…`. */
  next(prefix: 'prj' | 'wt' | 'sbx' | 'run' | 'apr' | 'src' | 'req'): string;
}

export interface ContentHasher {
  /** Lower-case hex SHA-256 of the UTF-8 text. */
  sha256(text: string): string;
}

export interface Timers {
  /** Calls fn after ms; returns a cancel function. */
  after(ms: number, fn: () => void): () => void;
}

/** Private scratch files on the host (git bundles in transit). */
export interface TempFiles {
  /** A new, empty, private file path; `dispose` deletes it. */
  create(label: string): Promise<{ path: string; dispose(): Promise<void> }>;
}

/** Runs long operations after the request that started them has returned. */
export interface BackgroundTasks {
  run(name: string, task: () => Promise<void>): void;
}
