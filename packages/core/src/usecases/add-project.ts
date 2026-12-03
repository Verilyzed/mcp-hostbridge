import { errors, type DomainError } from '../domain/errors';
import { AddProjectInput, type Project, slugify } from '../domain/project';
import { err, ok, type Result } from '../domain/result';
import type { ProjectView } from '../domain/views';
import { emptyProjectConfig } from '../domain/project-config';
import { scanStack } from './stack';
import type { Worktree } from '../domain/worktree';
import type { CoreDeps } from './deps';
import { folderRejection, isInside } from './folder-rules';
import { provisionWorktree } from './provision-worktree';
import { WORKSPACE_GUEST_PATH } from '../domain/sandbox';
import { buildProjectView } from './shared';

/**
 * Registers a host folder as a project (its main folder is always mounted) and starts provisioning
 * its sandbox in the background. Returns as soon as the project is stored;
 * the default worktree is `creating` until provisioning finishes.
 */
export function addProject(deps: CoreDeps) {
  return async (raw: unknown): Promise<Result<ProjectView, DomainError>> => {
    const parsed = AddProjectInput.safeParse(raw);
    if (!parsed.success) {
      return err(
        errors.invalidArguments(parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))),
      );
    }
    const input = parsed.data;

    const folder = await deps.folders.inspect(input.hostPath);
    if (!folder.exists || !folder.isDirectory) return err(errors.folderNotFound(input.hostPath));
    const hostPath = folder.realPath;

    const rejection = folderRejection(hostPath, deps.folders.homeDir());
    if (rejection) return err(errors.folderNotAllowed(hostPath, rejection));

    const existing = await deps.projects.list();
    const clash = existing.find(
      (p) => p.hostPath === hostPath || isInside(hostPath, p.hostPath) || isInside(p.hostPath, hostPath),
    );
    if (clash) return err(errors.projectAlreadyExists(hostPath, clash.id));

    if (!deps.provider.capabilities().exclusiveMounts) return err(errors.providerNotIsolating(deps.provider.id));
    if (!(await deps.provider.detect())) return err(errors.providerUnavailable(deps.provider.id));

    const slug = await uniqueSlug(deps, slugify(input.name));
    const now = deps.clock.now().toISOString();
    const project: Project = {
      id: deps.ids.next('prj'),
      name: input.name,
      slug,
      hostPath,
      defaultMode: 'mounted',
      stack: await scanStack(deps, hostPath),
      // An existing .hostbridge/project.json is not trusted until the user reviews it.
      config: emptyProjectConfig(),
      configHash: null,
      sharedClaudeLogin: true,
      gitAuth: { kind: 'default' },
      features: { enabled: {}, approvals: {} },
      createdAt: now,
    };
    const worktree: Worktree = {
      id: deps.ids.next('wt'),
      projectId: project.id,
      branch: null,
      isDefault: true,
      mode: 'mounted',
      hostPath,
      gitCommonDir: null,
      baseBranch: null,
      sandboxId: null,
      guestPath: WORKSPACE_GUEST_PATH,
      git: null,
      state: 'creating',
      completedSteps: [],
      lastError: null,
      updatedAt: now,
    };
    await deps.projects.save(project);
    await deps.worktrees.save(worktree);
    deps.events.publish({ type: 'ProjectAdded', at: now, projectId: project.id });
    deps.events.publish({
      type: 'WorktreeStateChanged',
      at: now,
      projectId: project.id,
      worktreeId: worktree.id,
      from: null,
      to: 'creating',
      error: null,
    });

    const provision = provisionWorktree(deps);
    deps.tasks.run(`provision ${worktree.id}`, async () => {
      await provision(worktree.id);
    });

    return ok(await buildProjectView(deps, project));
  };
}

/** A slug no project uses and no existing sandbox would collide with. */
async function uniqueSlug(deps: CoreDeps, base: string): Promise<string> {
  const taken = new Set((await deps.provider.list()).map((ref) => ref.name));
  for (let n = 1; n < 1000; n++) {
    const candidate = n === 1 ? base : `${base.slice(0, 36)}-${n}`;
    if (!taken.has(`hb-${candidate}`) && !(await deps.projects.findBySlug(candidate))) return candidate;
  }
  throw new Error('Could not find a free project slug');
}
