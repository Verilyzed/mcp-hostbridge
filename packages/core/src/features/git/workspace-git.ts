import { errors, type DomainError } from '../../domain/errors';
import { err, ok, type Result } from '../../domain/result';
import type { CoreDeps } from '../../usecases/deps';
import type { FeatureScope } from '../host-feature';
import type { WorkspaceGit } from './git-common';
import { IsolatedWorkspaceGit } from './isolated-git';
import { MountedWorkspaceGit } from './mounted-git';

export * from './git-common';

/**
 * Strategy: a mounted worktree's git is the host repository itself; an
 * isolated one's is a clone in the sandbox, reached with bundles. Callers
 * never branch on the mode.
 */
export function workspaceGit(deps: CoreDeps, scope: FeatureScope): WorkspaceGit {
  return scope.worktree.mode === 'isolated' ? new IsolatedWorkspaceGit(deps, scope) : new MountedWorkspaceGit(deps, scope);
}

/**
 * The worktree's git once whatever holds it is reachable: an isolated clone
 * lives in its sandbox, which must exist and run. Checked before the strategy
 * is built, so a missing sandbox is an error result, not a throw.
 */
export async function openWorkspaceGit(deps: CoreDeps, scope: FeatureScope): Promise<Result<WorkspaceGit, DomainError>> {
  if (scope.worktree.mode === 'isolated') {
    const status = scope.sandbox ? await deps.provider.status(scope.sandbox.ref).catch(() => 'unknown' as const) : 'missing';
    if (status !== 'running') return err(errors.sandboxNotRunning(scope.sandbox?.ref.name ?? scope.worktree.id));
  }
  return ok(workspaceGit(deps, scope));
}
