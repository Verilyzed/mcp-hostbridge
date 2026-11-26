import { errors, type DomainError } from '../domain/errors';
import { err, ok, type Result } from '../domain/result';
import type { Worktree } from '../domain/worktree';
import type { CoreDeps } from './deps';
import { provisionWorktree } from './provision-worktree';
import { transition } from './shared';

/** failed -> creating, then runs the (idempotent) provisioning sequence again in the background. */
export function retryWorktree(deps: CoreDeps) {
  return async (worktreeId: string): Promise<Result<Worktree, DomainError>> => {
    const worktree = await deps.worktrees.get(worktreeId);
    if (!worktree) return err(errors.worktreeNotFound(worktreeId));
    if (worktree.state !== 'failed') return err(errors.worktreeBusy(worktreeId, worktree.state));
    const next = await transition(deps, worktree, 'creating');
    const provision = provisionWorktree(deps);
    deps.tasks.run(`provision ${worktreeId}`, async () => {
      await provision(worktreeId);
    });
    return ok(next);
  };
}
