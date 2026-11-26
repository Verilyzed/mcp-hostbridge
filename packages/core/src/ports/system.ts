export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  /** Returns a new unique id with the given prefix, e.g. `prj_…`. */
  next(prefix: 'prj' | 'wt' | 'sbx'): string;
}

/** Runs long operations after the request that started them has returned. */
export interface BackgroundTasks {
  run(name: string, task: () => Promise<void>): void;
}
