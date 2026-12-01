import type { DomainError } from '../../domain/errors';
import type { Result } from '../../domain/result';
import type { GitState } from '../../domain/sandbox';
import type { WorktreeInspection } from '../../ports/git';
import type { CoreDeps } from '../../usecases/deps';
import type { FeatureScope } from '../host-feature';

/** The remote HostBridge fetches from and pushes to. */
export const REMOTE = 'origin';

export interface FetchResult {
  /** The host reached the remote; false: only what the host already had was used. */
  remoteFetched: boolean;
  warning: string | null;
  /** Remote-tracking refs and tags that changed for this worktree. */
  updatedRefs: number;
  git: GitState | null;
}

export interface PushResult {
  branch: string;
  sha: string;
  git: GitState | null;
}

/**
 * Git of one worktree, as the Git feature and the UI need it (see
 * `workspaceGit` for the two strategies).
 */
export interface WorkspaceGit {
  /** Isolated clones live in the sandbox, so it must run; mounted ones are on the host. */
  readonly needsRunningSandbox: boolean;
  /** Reads and records the branch's state; null for a worktree without a branch (the main folder). */
  state(): Promise<GitState | null>;
  /** Brings the remote's branches and tags to the worktree. */
  fetch(): Promise<FetchResult>;
  /** Pushes the worktree's own branch to `origin` as the same branch, never forced. */
  push(): Promise<Result<PushResult, DomainError>>;
  /** What deleting the worktree would lose. Throws when it cannot be checked. */
  inspect(): Promise<WorktreeInspection>;
}

/** Stores the state on the worktree's sandbox record and tells the UI. */
export async function recordGitState(deps: CoreDeps, scope: FeatureScope, git: GitState): Promise<void> {
  const fresh = await deps.sandboxes.getByWorktree(scope.worktree.id);
  if (fresh) await deps.sandboxes.save({ ...fresh, git });
  deps.events.publish({ type: 'SandboxGitChanged', at: git.checkedAt, projectId: scope.project.id, worktreeId: scope.worktree.id });
}

export async function storedGitState(deps: CoreDeps, worktreeId: string): Promise<GitState | null> {
  return (await deps.sandboxes.getByWorktree(worktreeId))?.git ?? null;
}
