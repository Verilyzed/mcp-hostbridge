import { z } from 'zod';

/** Fixed path where the project folder appears inside every mounted-mode sandbox. */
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
  cwd?: string;
  timeoutMs?: number;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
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

export const Sandbox = z.object({
  id: z.string(),
  worktreeId: z.string(),
  ref: SandboxRef,
  guestPath: z.string(),
  /** The sandbox's default (non-root) user; Claude runs as this user. */
  guestUser: z.string().nullable(),
  isolation: IsolationReport.nullable(),
  createdAt: z.string(),
});
export type Sandbox = z.infer<typeof Sandbox>;
