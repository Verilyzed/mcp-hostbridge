export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  /** Returns a new unique id with the given prefix, e.g. `prj_…`. */
  next(prefix: 'prj' | 'wt' | 'sbx' | 'run' | 'apr' | 'src' | 'req'): string;
}

export interface Timers {
  /** Calls fn after ms; returns a cancel function. */
  after(ms: number, fn: () => void): () => void;
}

/** Runs long operations after the request that started them has returned. */
export interface BackgroundTasks {
  run(name: string, task: () => Promise<void>): void;
}
