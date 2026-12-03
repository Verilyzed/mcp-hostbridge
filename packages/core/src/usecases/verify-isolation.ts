import { errors, type DomainError } from '../domain/errors';
import { err, ok, type Result } from '../domain/result';
import type { IsolationReport } from '../domain/sandbox';
import type { CoreDeps } from './deps';
import { runIsolationCheck } from './isolation';
import { sandboxOf, transition } from './shared';

/**
 * Re-checks, on demand, that a ready worktree's sandbox still sees only /workspace.
 * A failed check stops the sandbox and moves the worktree to `failed`.
 */
export function verifyIsolation(deps: CoreDeps) {
  return async (worktreeId: string): Promise<Result<IsolationReport, DomainError>> => {
    const worktree = await deps.worktrees.get(worktreeId);
    if (!worktree) return err(errors.worktreeNotFound(worktreeId));
    if (worktree.state !== 'ready') return err(errors.worktreeBusy(worktreeId, worktree.state));
    const sandbox = await sandboxOf(deps, worktree);
    if (!sandbox) return err(errors.worktreeNotFound(worktreeId));
    if ((await deps.provider.status(sandbox.ref)) !== 'running') {
      return err(errors.sandboxNotRunning(sandbox.ref.name));
    }

    const report = await runIsolationCheck(deps, worktree, sandbox);
    if (!report.ok) {
      await deps.provider.stop(sandbox.ref).catch(() => {});
      // Every worktree in the sandbox is out of service with it.
      for (const other of await deps.worktrees.listBySandbox(sandbox.id)) {
        if (other.state === 'ready') await transition(deps, other, 'failed', errors.isolationViolated(report).message);
      }
    }
    return ok(report);
  };
}
