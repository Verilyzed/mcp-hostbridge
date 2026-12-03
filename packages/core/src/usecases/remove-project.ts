import { errors, type DomainError } from '../domain/errors';
import { err, ok, type Result } from '../domain/result';
import type { CoreDeps } from './deps';
import { releaseSandbox, toDomainError, transition } from './shared';

/**
 * Removes a project: every worktree's sandbox is removed, then the records.
 * The host folder itself is never touched. A failed step leaves the worktree
 * in `failed` so the user can try again.
 */
export function removeProject(deps: CoreDeps) {
  return async (projectId: string): Promise<Result<{ projectId: string }, DomainError>> => {
    const project = await deps.projects.get(projectId);
    if (!project) return err(errors.projectNotFound(projectId));
    const worktrees = await deps.worktrees.listByProject(projectId);
    const busy = worktrees.find((wt) => wt.state === 'creating' || wt.state === 'deleting');
    if (busy) return err(errors.worktreeBusy(busy.id, busy.state));
    const branch = worktrees.find((wt) => !wt.isDefault);
    if (branch) {
      return err(errors.worktreeInUse(branch.id, `Delete the branch worktrees first (${branch.branch}); they hold git state of their own`));
    }

    for (const wt of worktrees) {
      const deleting = await transition(deps, wt, 'deleting');
      try {
        await releaseSandbox(deps, wt);
        await deps.worktrees.delete(wt.id);
      } catch (e) {
        const error = toDomainError('sandbox.remove', e);
        await transition(deps, deleting, 'failed', error.message);
        return err(error);
      }
    }
    // Sandboxes the user kept, and any that no worktree points to any more.
    for (const sandbox of await deps.sandboxes.listByProject(projectId)) {
      try {
        await deps.provider.remove(sandbox.ref);
        await deps.sandboxes.delete(sandbox.id);
      } catch (e) {
        return err(toDomainError('sandbox.remove', e));
      }
    }
    await deps.projects.delete(projectId);
    deps.events.publish({ type: 'ProjectRemoved', at: deps.clock.now().toISOString(), projectId });
    return ok({ projectId });
  };
}
