import { errors, type DomainError } from '../domain/errors';
import { err, ok, type Result } from '../domain/result';
import { type Sandbox, type SandboxRef, type SandboxSpec, WORKSPACE_GUEST_PATH } from '../domain/sandbox';
import type { ProvisionStep, Worktree } from '../domain/worktree';
import type { CoreDeps } from './deps';
import { runIsolationCheck } from './isolation';
import { sandboxName, toDomainError, transition } from './shared';

/**
 * Runs the create sequence for a worktree in state `creating`:
 * create sandbox -> start it -> prove it only sees /workspace.
 * Every step is idempotent, so a retry simply runs the sequence again.
 */
export function provisionWorktree(deps: CoreDeps) {
  return async (worktreeId: string): Promise<Result<Worktree, DomainError>> => {
    let worktree = await deps.worktrees.get(worktreeId);
    if (!worktree) return err(errors.worktreeNotFound(worktreeId));
    if (worktree.state !== 'creating') return err(errors.worktreeBusy(worktreeId, worktree.state));
    const project = await deps.projects.get(worktree.projectId);
    if (!project) return err(errors.projectNotFound(worktree.projectId));

    let step: ProvisionStep = 'sandbox.create';
    const done = async (s: ProvisionStep) => {
      worktree = { ...(worktree as Worktree), completedSteps: [...(worktree as Worktree).completedSteps, s] };
      await deps.worktrees.save(worktree);
    };

    try {
      // 1. create (or reuse the sandbox this worktree already owns)
      const spec: SandboxSpec = {
        name: sandboxName(project, worktree),
        image: deps.settings.sandboxImage,
        mounts: [{ hostPath: worktree.hostPath, guestPath: WORKSPACE_GUEST_PATH }],
        isolateNetwork: deps.settings.isolateNetwork,
      };
      let sandbox = await deps.sandboxes.getByWorktree(worktree.id);
      if (!sandbox || (await deps.provider.status(sandbox.ref)) === 'missing') {
        const ref = await createSandbox(deps, spec);
        sandbox = {
          id: sandbox?.id ?? deps.ids.next('sbx'),
          worktreeId: worktree.id,
          ref,
          guestPath: WORKSPACE_GUEST_PATH,
          isolation: null,
          createdAt: deps.clock.now().toISOString(),
        } satisfies Sandbox;
        await deps.sandboxes.save(sandbox);
        deps.events.publish({
          type: 'SandboxCreated',
          at: sandbox.createdAt,
          projectId: project.id,
          worktreeId: worktree.id,
          sandboxName: ref.name,
        });
      }
      await done(step);

      // 2. start
      step = 'sandbox.start';
      if ((await deps.provider.status(sandbox.ref)) !== 'running') await deps.provider.start(sandbox.ref);
      await done(step);

      // 3. verify isolation; a sandbox that sees more than /workspace is never left running
      step = 'sandbox.verify';
      const report = await runIsolationCheck(deps, project.id, worktree.id, sandbox);
      if (!report.ok) {
        await deps.provider.stop(sandbox.ref).catch(() => {});
        const error = errors.isolationViolated(report);
        await transition(deps, worktree, 'failed', error.message);
        return err(error);
      }
      await done(step);

      return ok(await transition(deps, worktree, 'ready'));
    } catch (e) {
      const error = toDomainError(step, e);
      await transition(deps, worktree, 'failed', error.message);
      return err(error);
    }
  };
}

async function createSandbox(deps: CoreDeps, spec: SandboxSpec): Promise<SandboxRef> {
  const clash = (await deps.provider.list()).find((ref) => ref.name === spec.name);
  if (clash) {
    // Never adopt a sandbox HostBridge has no record of: it may mount other folders.
    throw new Error(
      `A sandbox named ${spec.name} already exists but is not managed by this project. Remove it in ${deps.provider.id} and retry.`,
    );
  }
  return deps.provider.create(spec);
}
