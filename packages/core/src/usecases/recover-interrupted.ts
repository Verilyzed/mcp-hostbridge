import type { CoreDeps } from './deps';
import { transition } from './shared';

/**
 * Run once on daemon start. Worktrees left `creating` or `deleting` by a crash
 * or restart become `failed`, so the user can retry or clean up explicitly.
 */
export function recoverInterrupted(deps: CoreDeps) {
  return async (): Promise<number> => {
    const stuck = await deps.worktrees.listByState(['creating', 'deleting']);
    for (const wt of stuck) {
      await transition(deps, wt, 'failed', `Interrupted while ${wt.state}; retry or remove the project`);
    }
    return stuck.length;
  };
}
