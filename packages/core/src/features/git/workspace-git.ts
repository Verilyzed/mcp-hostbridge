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
