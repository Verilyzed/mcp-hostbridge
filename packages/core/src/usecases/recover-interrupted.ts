import type { CoreDeps } from './deps';
import { transition } from './shared';

/**
 * Run once on daemon start. Worktrees left `creating` or `deleting` by a crash
 * or restart become `failed`, so the user can retry or clean up explicitly.
 * Runs still marked `running` (a command or background command the old daemon
 * had) become `failed` too: nothing of them is left.
 */
export function recoverInterrupted(deps: CoreDeps) {
  return async (): Promise<number> => {
    const stuck = await deps.worktrees.listByState(['creating', 'deleting']);
    for (const wt of stuck) {
      await transition(deps, wt, 'failed', `Interrupted while ${wt.state}; retry or remove the project`);
    }
    const now = deps.clock.now().toISOString();
    for (const run of await deps.runs.listByStatus(['running'])) {
      await deps.runs.save({ ...run, status: 'failed', error: 'interrupted: HostBridge restarted while it ran', finishedAt: now });
    }
    return stuck.length;
  };
}
