import { z } from 'zod';

export const RunStatus = z.enum(['awaiting-approval', 'running', 'finished', 'denied', 'failed']);
export type RunStatus = z.infer<typeof RunStatus>;

/** How the run was allowed (or not). */
/** `user`: started by the user in HostBridge (e.g. the Push button), not by the agent. */
export const RunDecision = z.enum(['auto', 'approved', 'denied', 'expired', 'policy-deny', 'pending', 'user']);
export type RunDecision = z.infer<typeof RunDecision>;

/** One row of the audit log. Kept (archived) when the project is removed. */
export const CommandRun = z.object({
  id: z.string(),
  projectId: z.string(),
  worktreeId: z.string(),
  /** Branch of the worktree at the time; kept after the worktree is deleted (archived runs). */
  branch: z.string().nullable(),
  commandId: z.string(),
  paletteId: z.string(),
  paletteVersion: z.string(),
  args: z.record(z.string(), z.unknown()),
  argv: z.array(z.string()),
  cwd: z.string(),
  decision: RunDecision,
  status: RunStatus,
  exitCode: z.number().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  truncated: z.boolean(),
  error: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  durationMs: z.number().nullable(),
});
export type CommandRun = z.infer<typeof CommandRun>;

export const ApprovalStatus = z.enum(['pending', 'approved', 'denied', 'expired']);
export type ApprovalStatus = z.infer<typeof ApprovalStatus>;

export const ApprovalRequest = z.object({
  id: z.string(),
  runId: z.string(),
  projectId: z.string(),
  worktreeId: z.string(),
  commandId: z.string(),
  description: z.string(),
  argv: z.array(z.string()),
  cwd: z.string(),
  status: ApprovalStatus,
  reason: z.string().nullable(),
  createdAt: z.string(),
  expiresAt: z.string(),
  decidedAt: z.string().nullable(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequest>;
