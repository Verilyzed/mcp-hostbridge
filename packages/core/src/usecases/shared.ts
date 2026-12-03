import { type DomainError, errors } from '../domain/errors';
import type { Project } from '../domain/project';
import type { Sandbox } from '../domain/sandbox';
import type { ProjectView, WorktreeView } from '../domain/views';
import { baseRef, canTransition, type Worktree, type WorktreeState } from '../domain/worktree';
import { SandboxProviderError } from '../ports/sandbox-provider';
import type { CoreDeps } from './deps';
import { driftOf } from './project-config';

/** The sandbox a worktree lives in, or null before provisioning has given it one. */
export async function sandboxOf(deps: CoreDeps, worktree: Pick<Worktree, 'sandboxId'>): Promise<Sandbox | null> {
  return worktree.sandboxId ? deps.sandboxes.get(worktree.sandboxId) : null;
}

/**
 * Before `worktree` is deleted: removes its sandbox when this was the last
 * worktree in it and the sandbox is not kept. Throws when the provider cannot
 * remove it, so the caller keeps the worktree record to retry.
 */
export async function releaseSandbox(deps: CoreDeps, worktree: Pick<Worktree, 'id' | 'sandboxId'>): Promise<void> {
  const sandbox = await sandboxOf(deps, worktree);
  if (!sandbox || sandbox.keep) return;
  const others = (await deps.worktrees.listBySandbox(sandbox.id)).filter((w) => w.id !== worktree.id);
  if (others.length > 0) return;
  await deps.provider.remove(sandbox.ref);
  await deps.sandboxes.delete(sandbox.id);
}

export async function transition(
  deps: CoreDeps,
  worktree: Worktree,
  to: WorktreeState,
  error: string | null = null,
): Promise<Worktree> {
  if (!canTransition(worktree.state, to)) {
    throw new Error(`Invalid worktree transition ${worktree.state} -> ${to}`);
  }
  const next: Worktree = {
    ...worktree,
    state: to,
    lastError: error,
    completedSteps: to === 'creating' || to === 'deleting' ? [] : worktree.completedSteps,
    updatedAt: deps.clock.now().toISOString(),
  };
  await deps.worktrees.save(next);
  deps.events.publish({
    type: 'WorktreeStateChanged',
    at: next.updatedAt,
    projectId: next.projectId,
    worktreeId: next.id,
    from: worktree.state,
    to,
    error,
  });
  return next;
}

export async function buildProjectView(deps: CoreDeps, project: Project): Promise<ProjectView> {
  const worktrees = await deps.worktrees.listByProject(project.id);
  const views: WorktreeView[] = await Promise.all(
    worktrees.map(async (wt) => ({ ...wt, sandbox: await sandboxOf(deps, wt) })),
  );
  views.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || (a.branch ?? '').localeCompare(b.branch ?? ''));
  const disk = await deps.configStore.read(project.hostPath);
  return { ...project, worktrees: views, configDrift: driftOf(project, disk) };
}

/** `hb-<project>` for the main folder, `hb-<project>-<branch>` (≤ 63 chars, hostname-safe) for branch worktrees. */
export function sandboxName(project: Project, worktree: Worktree): string {
  if (worktree.isDefault || !worktree.branch) return `hb-${project.slug}`;
  const branch = worktree.branch.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'branch';
  const suffix = worktree.id.slice(-4).toLowerCase();
  return `hb-${project.slug}-${branch}`.slice(0, 57).replace(/-+$/, '') + `-${suffix}`;
}

/** `hb-<project>-sbx-<id suffix>` for a sandbox made without a worktree. */
export function standaloneSandboxName(project: Project, sandboxId: string): string {
  return `hb-${project.slug}`.slice(0, 50).replace(/-+$/, '') + `-sbx-${sandboxId.slice(-4).toLowerCase()}`;
}

export function toDomainError(step: string, error: unknown): DomainError {
  if (error instanceof SandboxProviderError) return errors.sandboxStepFailed(step, error.message);
  if (error instanceof Error) return errors.sandboxStepFailed(step, error.message);
  return errors.sandboxStepFailed(step, String(error));
}

/**
 * Where a worktree's branch starts, decided on the host for both modes:
 * - an existing local branch is used as it is (`create: false`);
 * - a branch only on a remote tracks it (origin first);
 * - a new branch starts from `base` (the worktree's base branch), else from the default branch (`base` unset).
 */
export async function resolveBranchStart(
  deps: CoreDeps,
  repo: string,
  worktree: Worktree,
): Promise<{ create: boolean; track?: { remote: string; branch: string }; base?: string }> {
  const branch = worktree.branch;
  if (!branch) throw new Error('the main folder has no branch to start');
  if (await deps.git.branchExists(repo, branch)) return { create: false };
  if (worktree.baseBranch) return { create: true, base: baseRef(worktree.baseBranch) };
  const remote = (await deps.git.listBranches(repo)).remote.filter((r) => r.branch === branch);
  const track = remote.find((r) => r.remote === 'origin') ?? remote[0];
  return track ? { create: true, track } : { create: true };
}
