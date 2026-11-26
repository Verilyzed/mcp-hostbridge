import { type DomainError, errors } from '../domain/errors';
import type { Project } from '../domain/project';
import type { ProjectView, WorktreeView } from '../domain/views';
import { canTransition, type Worktree, type WorktreeState } from '../domain/worktree';
import { SandboxProviderError } from '../ports/sandbox-provider';
import type { CoreDeps } from './deps';
import { driftOf } from './project-config';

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
    worktrees.map(async (wt) => ({ ...wt, sandbox: await deps.sandboxes.getByWorktree(wt.id) })),
  );
  views.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.hostPath.localeCompare(b.hostPath));
  const disk = await deps.configStore.read(project.hostPath);
  return { ...project, worktrees: views, configDrift: driftOf(project, disk) };
}

export function sandboxName(project: Project, worktree: Worktree): string {
  return worktree.isDefault ? `hb-${project.slug}` : `hb-${project.slug}-${worktree.id.slice(-6)}`;
}

export function toDomainError(step: string, error: unknown): DomainError {
  if (error instanceof SandboxProviderError) return errors.sandboxStepFailed(step, error.message);
  if (error instanceof Error) return errors.sandboxStepFailed(step, error.message);
  return errors.sandboxStepFailed(step, String(error));
}
