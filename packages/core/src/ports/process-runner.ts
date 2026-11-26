export interface ProcessRunOptions {
  cwd?: string;
  /** Exact environment for the child. Adapters must not inherit anything else. */
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Cap per stream; output beyond it is dropped and `truncated` is set. */
  maxOutputBytes?: number;
}

export interface ProcessRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

/** Runs one program with an argv array. Never through a shell. */
export interface ProcessRunner {
  run(argv: readonly string[], opts?: ProcessRunOptions): Promise<ProcessRunResult>;
}
