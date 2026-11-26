import type {
  ExecOpts,
  ExecResult,
  SandboxCapabilities,
  SandboxRef,
  SandboxSpec,
  SandboxStatus,
} from '../domain/sandbox';

/**
 * A backend that creates, starts, stops and mounts sandboxes (VMs or containers).
 * Every implementation must pass the suite in packages/providers/contract.
 */
export interface SandboxProvider {
  readonly id: string;
  detect(): Promise<boolean>;
  capabilities(): SandboxCapabilities;
  /** Creates the sandbox; it may or may not be running afterwards. */
  create(spec: SandboxSpec): Promise<SandboxRef>;
  start(ref: SandboxRef): Promise<void>;
  stop(ref: SandboxRef): Promise<void>;
  /** Idempotent: removing a missing sandbox succeeds. */
  remove(ref: SandboxRef): Promise<void>;
  exec(ref: SandboxRef, argv: readonly string[], opts?: ExecOpts): Promise<ExecResult>;
  status(ref: SandboxRef): Promise<SandboxStatus>;
  /** All sandboxes this provider knows, for reconciliation and idempotent create. */
  list(): Promise<SandboxRef[]>;
}

/** How a human attaches a terminal. Not a lifecycle concern. */
export interface TerminalAccess {
  attachArgv(ref: SandboxRef, cwd: string, command: readonly string[]): string[];
}

/** Thrown by provider adapters; use cases convert it into a domain error. */
export class SandboxProviderError extends Error {
  constructor(
    message: string,
    readonly detail?: { argv?: readonly string[]; exitCode?: number; stderr?: string },
  ) {
    super(message);
    this.name = 'SandboxProviderError';
  }
}
