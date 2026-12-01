export interface ProcessRunOptions {
  cwd?: string;
  /** Exact environment for the child. Adapters must not inherit anything else. */
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Cap per stream; output beyond it is dropped and `truncated` is set. */
  maxOutputBytes?: number;
  /** Written to stdin, then stdin is closed. */
  stdin?: string;
  /** Streams this host file to stdin instead (binary-safe, e.g. a git bundle). */
  stdinFile?: string;
  /**
   * Streams stdout into this host file instead of `stdout` (binary-safe). Past
   * `maxOutputBytes` the process is killed and `truncated` is set.
   */
  stdoutFile?: string;
}

export interface ProcessRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

/** A long-running child with line-based stdio (used for the in-sandbox relay). */
export interface LineProcess {
  /** Writes one line (a trailing newline is added). Returns false once the process is gone. */
  writeLine(line: string): boolean;
  onLine(handler: (line: string) => void): void;
  onStderr(handler: (text: string) => void): void;
  onExit(handler: (code: number | null) => void): void;
  kill(): void;
}

export interface ProcessSpawner {
  spawn(argv: readonly string[], opts?: { env?: Record<string, string>; cwd?: string }): LineProcess;
}

/** Runs one program with an argv array. Never through a shell. */
export interface ProcessRunner {
  run(argv: readonly string[], opts?: ProcessRunOptions): Promise<ProcessRunResult>;
}
