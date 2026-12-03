import { z } from 'zod';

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
