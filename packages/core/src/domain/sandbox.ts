import { z } from 'zod';
import { WorkspaceMode } from './worktree';

/** Where the agent works in every sandbox: the mounted folder, or the isolated clone. */
export const WORKSPACE_GUEST_PATH = '/workspace';

export interface SandboxMount {
  hostPath: string;
  guestPath: string;
}

export interface SandboxSpec {
  /** Provider-visible name, `hb-<slug>`. */
  name: string;
  /** Provider-specific image, e.g. `ubuntu` for OrbStack. */
  image: string;
  /** The ONLY host folders the sandbox may see. */
  mounts: SandboxMount[];
  /** Block other sandboxes and host IPs; keep internet egress. */
  isolateNetwork: boolean;
}

export const SandboxRef = z.object({
  providerId: z.string(),
  /** Stable provider identity (OrbStack machine id). */
  id: z.string(),
  name: z.string(),
});
export type SandboxRef = z.infer<typeof SandboxRef>;

export const SandboxStatus = z.enum(['running', 'stopped', 'missing', 'unknown']);
export type SandboxStatus = z.infer<typeof SandboxStatus>;

export interface SandboxCapabilities {
  /** Can mount ONLY the given folders (required for mounted mode). */
  exclusiveMounts: boolean;
  /** Can restrict egress. */
  networkPolicy: boolean;
  snapshots: boolean;
}

export interface ExecOpts {
  user?: string;
  /** Written to the program's stdin, then stdin is closed. */
  stdin?: string;
  /** Streams this host file to stdin (binary-safe; git bundles). */
  stdinFile?: string;
  /** Streams stdout into this host file (binary-safe); `stdout` is then empty. */
  stdoutFile?: string;
  /** Cap for `stdoutFile`; past it the program is killed and `truncated` is set. */
  maxStdoutBytes?: number;
  cwd?: string;
  timeoutMs?: number;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Output went past a cap. */
  truncated?: boolean;
}

export const IsolationCheck = z.object({
  id: z.string(),
  ok: z.boolean(),
  detail: z.string(),
});
export type IsolationCheck = z.infer<typeof IsolationCheck>;

export const IsolationReport = z.object({
  ok: z.boolean(),
  checkedAt: z.string(),
  /** Every host-share mount (virtiofs, 9p, nfs, …) seen inside the sandbox. */
  hostMounts: z.array(z.string()),
  checks: z.array(IsolationCheck),
});
export type IsolationReport = z.infer<typeof IsolationReport>;

export { GitState } from './git-state';

/** A sandbox is `creating` until its machine is up, verified and bootstrapped; `failed` keeps the reason. */
export const SandboxState = z.enum(['creating', 'ready', 'failed']);
export type SandboxState = z.infer<typeof SandboxState>;

/**
 * A machine an agent works in. It belongs to a project; worktrees live in it
 * (`Worktree.sandboxId`), one per sandbox by default.
 */
export const Sandbox = z.object({
  id: z.string(),
  projectId: z.string(),
  /** Fixed for life: the isolation probe expects something different for each mode. */
  mode: WorkspaceMode,
  /** Survives its last worktree. False: deleted together with it. */
  keep: z.boolean(),
  ref: SandboxRef,
  /** The sandbox's default (non-root) user; Claude runs as this user. */
  guestUser: z.string().nullable(),
  isolation: IsolationReport.nullable(),
  state: SandboxState,
  /** Why it is `failed`. */
  lastError: z.string().nullable(),
  /** Someone opened a setup shell as root: it may differ from what HostBridge built. */
  customized: z.boolean(),
  createdAt: z.string(),
});
export type Sandbox = z.infer<typeof Sandbox>;
