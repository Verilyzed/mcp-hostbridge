import { addProject } from './add-project';
import { agentChannelUseCases } from './agent-channel';
import { commandUseCases } from './commands';
import { paletteUseCases } from './palettes';
import { projectConfigUseCases } from './project-config';
import type { CoreDeps } from './deps';
import { getProject, listProjects, pickFolder, providerInfo } from './queries';
import { recoverInterrupted } from './recover-interrupted';
import { removeProject } from './remove-project';
import { retryWorktree } from './retry-worktree';
import { verifyIsolation } from './verify-isolation';

/** All use cases bound to one set of ports. Inbound adapters call only these. */
export function createUseCases(deps: CoreDeps) {
  return {
    addProject: addProject(deps),
    listProjects: listProjects(deps),
    getProject: getProject(deps),
    removeProject: removeProject(deps),
    retryWorktree: retryWorktree(deps),
    verifyIsolation: verifyIsolation(deps),
    recoverInterrupted: recoverInterrupted(deps),
    providerInfo: providerInfo(deps),
    pickFolder: pickFolder(deps),
    ...commandUseCases(deps),
    ...agentChannelUseCases(deps),
    ...paletteUseCases(deps),
    ...projectConfigUseCases(deps),
  };
}

export type UseCases = ReturnType<typeof createUseCases>;
