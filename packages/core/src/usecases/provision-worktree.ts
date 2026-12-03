import { errors, type DomainError } from '../domain/errors';
import { err, ok, type Result } from '../domain/result';
import type { Sandbox, SandboxRef, SandboxSpec } from '../domain/sandbox';
import type { ProvisionStep, Worktree } from '../domain/worktree';
import type { CoreDeps } from './deps';
import { installGuestArgv, registerMcpArgv, rootBootstrapArgv } from '../sandbox/bootstrap';
import { runIsolationCheck } from './isolation';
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

      // 1. create (or reuse the sandbox this worktree already owns); isolated sandboxes get no mounts
      step = 'sandbox.create';
      const spec: SandboxSpec = {
        name: sandboxName(project, worktree),
        image: deps.settings.sandboxImage,
        mounts: sandboxMounts(worktree),
        isolateNetwork: deps.settings.isolateNetwork,
      };
      let sandbox = await sandboxOf(deps, worktree);
      if (!sandbox || (await deps.provider.status(sandbox.ref)) === 'missing') {
        const ref = await createSandbox(deps, spec);
        sandbox = {
          id: sandbox?.id ?? deps.ids.next('sbx'),
          projectId: project.id,
          mode: worktree.mode,
          keep: sandbox?.keep ?? false,
          ref,
          guestUser: null,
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
      if (worktree.sandboxId !== sandbox.id) {
        worktree = { ...worktree, sandboxId: sandbox.id };
        await deps.worktrees.save(worktree);
      }
      await done(step);

      // 2. start
      step = 'sandbox.start';
      if ((await deps.provider.status(sandbox.ref)) !== 'running') await deps.provider.start(sandbox.ref);
      await done(step);

      // 3. verify isolation; a sandbox that sees more than it should is never left running
      step = 'sandbox.verify';
      const report = await runIsolationCheck(deps, worktree, sandbox);
      if (!report.ok) {
        await deps.provider.stop(sandbox.ref).catch(() => {});
        const error = errors.isolationViolated(report);
        await transition(deps, worktree, 'failed', error.message);
        return err(error);
      }
      await done(step);

      // 4. bootstrap: Node, Claude Code, guest agent, MCP registration (only inside a proven-isolated sandbox)
      step = 'sandbox.bootstrap';
      // A sandbox another worktree already set up is not set up again.
      if (deps.settings.guestAgent !== null && sandbox.guestUser === null) {
        const guestUser = await bootstrap(deps, sandbox.ref, deps.settings.guestAgent, project.stack.aptPackages);
        sandbox = { ...sandbox, isolation: report, guestUser };
        await deps.sandboxes.update(sandbox.id, { guestUser });
      }
      await done(step);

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

async function bootstrap(
  deps: CoreDeps,
  ref: SandboxRef,
  guestSource: string,
  aptPackages: string[],
): Promise<string> {
  const check = async (label: string, r: { exitCode: number; stderr: string; stdout: string }) => {
    if (r.exitCode !== 0) {
      const detail = (r.stderr || r.stdout).trim().split('\n').slice(-5).join(' | ');
      throw new Error(`${label} exited with ${r.exitCode}: ${detail}`);
    }
    return r;
  };
  const who = await check('id', await deps.provider.exec(ref, ['id', '-un'], { timeoutMs: 30_000 }));
  const guestUser = who.stdout.trim() || 'root';
  await check(
    'bootstrap',
    await deps.provider.exec(ref, rootBootstrapArgv(aptPackages), { user: 'root', cwd: '/', timeoutMs: 20 * 60_000 }),
  );
  await check(
    'guest agent install',
    await deps.provider.exec(ref, installGuestArgv(), { user: 'root', cwd: '/', stdin: guestSource, timeoutMs: 60_000 }),
  );
  await check(
    'MCP registration',
    await deps.provider.exec(ref, registerMcpArgv(), { user: guestUser, timeoutMs: 120_000 }),
  );
  return guestUser;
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
