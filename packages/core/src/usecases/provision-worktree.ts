import { errors, type DomainError } from '../domain/errors';
import { err, ok, type Result } from '../domain/result';
import type { ProvisionStep, Worktree } from '../domain/worktree';
import type { CoreDeps } from './deps';
import { runSandboxSteps } from './provision-sandbox';
import { seedWorkspace } from '../features/git/isolated-git';
import { resolveBranchStart, sandboxName, sandboxOf, toDomainError, transition } from './shared';
import { sandboxMounts } from '../sandbox/workspace';

/**
 * Runs the create sequence for a worktree in state `creating`:
 * (mounted: git worktree) -> create sandbox -> start it -> prove it sees only
 * what its mode allows -> bootstrap -> (isolated: seed its clone).
 * Every step is idempotent, so a retry simply runs the sequence again.
 */
export function provisionWorktree(deps: CoreDeps) {
  return async (worktreeId: string): Promise<Result<Worktree, DomainError>> => {
    let worktree: Worktree | null = await deps.worktrees.get(worktreeId);
    if (!worktree) return err(errors.worktreeNotFound(worktreeId));
    if (worktree.state !== 'creating') return err(errors.worktreeBusy(worktreeId, worktree.state));
    const project = await deps.projects.get(worktree.projectId);
    if (!project) return err(errors.projectNotFound(worktree.projectId));

    let step: ProvisionStep = 'git.worktree';
    const done = async (s: ProvisionStep) => {
      worktree = { ...(worktree as Worktree), completedSteps: [...(worktree as Worktree).completedSteps, s] };
      await deps.worktrees.save(worktree);
    };

    try {
      // 0. mounted branch worktrees: `git worktree add` on the host (hardened git, see GitPort)
      if (worktree.mode === 'mounted' && !worktree.isDefault && worktree.branch && worktree.hostPath) {
        const existing = (await deps.git.worktreeList(project.hostPath)).find((w) => w.path === worktree?.hostPath);
        if (!existing) {
          const start = await resolveBranchStart(deps, project.hostPath, worktree);
          await deps.git.worktreeAdd(project.hostPath, worktree.hostPath, worktree.branch, start);
        }
        await done(step);
      }

      // 1-4. the sandbox: create (or reuse), start, verify, bootstrap
      step = 'sandbox.create';
      const existing = await sandboxOf(deps, worktree);
      const outcome = await runSandboxSteps(
        deps,
        project,
        {
          sandbox: existing,
          id: deps.ids.next('sbx'),
          mode: worktree.mode,
          keep: false,
          name: sandboxName(project, worktree),
          mounts: sandboxMounts(worktree),
          subject: worktree,
        },
        {
          worktreeId: worktree.id,
          before: (s) => {
            step = s;
          },
          after: async (s, sb) => {
            if (worktree && worktree.sandboxId !== sb.id) {
              worktree = { ...worktree, sandboxId: sb.id };
              await deps.worktrees.save(worktree);
            }
            await done(s);
          },
        },
      );
      if (outcome.kind === 'isolation') {
        await transition(deps, worktree, 'failed', outcome.error.message);
        return err(outcome.error);
      }
      const sandbox = outcome.sandbox;

      // 5. isolated: the sandbox's own clone, seeded with a git bundle from the host
      if (worktree.mode === 'isolated') {
        step = 'workspace.seed';
        await seedWorkspace(deps, project, worktree, sandbox);
        await done(step);
      }

      return ok(await transition(deps, worktree, 'ready'));
    } catch (e) {
      const error = toDomainError(step, e);
      await transition(deps, worktree, 'failed', error.message);
      return err(error);
    }
  };
}
