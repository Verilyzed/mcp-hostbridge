import type {
  ExecOpts,
  ExecResult,
  SandboxCapabilities,
  SandboxRef,
  SandboxSpec,
  SandboxStatus,
} from '../domain/sandbox';
import type { LineProcess } from './process-runner';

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
  /** Starts a long-running process in the sandbox whose stdio stays connected to the host. */
  spawn(ref: SandboxRef, argv: readonly string[], opts?: { user?: string }): LineProcess;
  status(ref: SandboxRef): Promise<SandboxStatus>;
  /** All sandboxes this provider knows, for reconciliation and idempotent create. */
  list(): Promise<SandboxRef[]>;
}

/** How an editor attaches over SSH (VS Code Remote-SSH). Not a lifecycle concern. */
export interface RemoteEditorAccess {
  /** The ssh host of this sandbox as the Mac's ssh config knows it, e.g. `<machine>@orb`. */
  sshHost(ref: SandboxRef): string;
}

/** The Mac's effective ssh client config for a host (`ssh -G`): option name (lower case) -> values. */
export interface SshConfigInspector {
  effective(host: string): Promise<Map<string, string[]>>;
}

/**
 * The Mac's VS Code user settings, read before a sandbox gets a VS Code window.
 * Returns what still lets a remote window use this Mac's git credentials
 * (see VSCODE_CREDENTIAL_BRIDGES), e.g. `git.terminalAuthentication in <file>`;
 * empty when nothing does.
 */
export interface EditorSettingsInspector {
  credentialBridgesOn(): Promise<string[]>;
}

/** How a human attaches a terminal. Not a lifecycle concern. */
export interface TerminalAccess {
  attachArgv(ref: SandboxRef, cwd: string, command: readonly string[], user?: string): string[];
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
