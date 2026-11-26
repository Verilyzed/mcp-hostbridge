import { errors, type DomainError } from '../domain/errors';
import { err, ok, type Result } from '../domain/result';
import type { ProjectView } from '../domain/views';
import type { CoreDeps } from './deps';
import { buildProjectView } from './shared';

export function listProjects(deps: CoreDeps) {
  return async (): Promise<ProjectView[]> => {
    const projects = await deps.projects.list();
    projects.sort((a, b) => a.name.localeCompare(b.name));
    return Promise.all(projects.map((p) => buildProjectView(deps, p)));
  };
}

export function getProject(deps: CoreDeps) {
  return async (projectId: string): Promise<Result<ProjectView, DomainError>> => {
    const project = await deps.projects.get(projectId);
    if (!project) return err(errors.projectNotFound(projectId));
    return ok(await buildProjectView(deps, project));
  };
}

export interface ProviderInfo {
  id: string;
  available: boolean;
  capabilities: ReturnType<CoreDeps['provider']['capabilities']>;
  canPickFolder: boolean;
}

export function providerInfo(deps: CoreDeps) {
  return async (): Promise<ProviderInfo> => ({
    id: deps.provider.id,
    available: await deps.provider.detect(),
    capabilities: deps.provider.capabilities(),
    canPickFolder: deps.folderPicker !== undefined,
  });
}

/** Opens the host's folder dialog; null when cancelled or unsupported. */
export function pickFolder(deps: CoreDeps) {
  return async (): Promise<string | null> => (deps.folderPicker ? deps.folderPicker.pick() : null);
}
