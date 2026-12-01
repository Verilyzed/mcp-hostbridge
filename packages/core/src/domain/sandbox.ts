import { z } from 'zod';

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

/**
 * Last known git state of a worktree's branch: read with host git from the
 * worktree folder (mounted), or reported by the sandbox about its clone
 * (isolated; untrusted, shown to the user, never used to decide what runs).
 */
export const GitState = z.object({
  checkedAt: z.string(),
  /** The worktree's branch head; null if the branch does not exist (yet). */
  head: z.string().nullable(),
  /** The checked-out branch, if it is not the worktree's. */
  otherBranch: z.string().nullable(),
  /** `origin/<branch>` exists in the sandbox (the branch was pushed or came from the remote). */
  upstream: z.boolean(),
  /** Commits to push. */
  ahead: z.number().int().nonnegative(),
  /** Commits on the remote branch the sandbox has not merged yet. */
  behind: z.number().int().nonnegative(),
  /** Commits on no remote: lost when the sandbox is deleted. */
  unpushed: z.number().int().nonnegative(),
  changed: z.number().int().nonnegative(),
  untracked: z.number().int().nonnegative(),
  merged: z.boolean(),
});
export type GitState = z.infer<typeof GitState>;

export const Sandbox = z.object({
  id: z.string(),
  worktreeId: z.string(),
  ref: SandboxRef,
  guestPath: z.string(),
  /** The sandbox's default (non-root) user; Claude runs as this user. */
  guestUser: z.string().nullable(),
  isolation: IsolationReport.nullable(),
  /** The worktree's last known git state (kept here: the sandbox record is per worktree). */
  git: GitState.nullable(),
  createdAt: z.string(),
});
export type Sandbox = z.infer<typeof Sandbox>;
