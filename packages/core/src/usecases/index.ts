import { addProject } from './add-project';
import { agentChannelUseCases } from './agent-channel';
import { claudeLoginUseCases } from './claude-login';
import { commandRequestUseCases } from './command-requests';
import { BackgroundRegistry, backgroundRunUseCases } from './background-runs';
import { commandUseCases } from './commands';
import { gitAuthUseCases } from './git-auth';
import { hostFeatureUseCases } from './host-features';
import { remoteEditorUseCases } from './remote-editor';
import { sandboxUseCases } from './sandboxes';
import { DecisionGate } from './run-engine';
import { marketplaceUseCases } from './marketplace';
import { worktreeUseCases } from './worktrees';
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
  // One gate for every approval: decideApproval settles host commands and feature tools alike.
  const approvals = new DecisionGate();
  // Background commands running now; they outlive single requests.
  const registry = new BackgroundRegistry();
  const background = backgroundRunUseCases(deps, registry);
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
    ...commandUseCases(deps, approvals, background),
    ...background,
    ...hostFeatureUseCases(deps, approvals),
    ...remoteEditorUseCases(deps),
    ...sandboxUseCases(deps, { isRunning: (id) => registry.entries.has(id), stopWorktreeCommands: background.stopWorktreeCommands }),
    ...agentChannelUseCases(deps),
    ...paletteUseCases(deps),
    ...projectConfigUseCases(deps),
    ...worktreeUseCases(deps, { isRunning: (id) => registry.entries.has(id), stopWorktreeCommands: background.stopWorktreeCommands }),
    ...marketplaceUseCases(deps),
    ...claudeLoginUseCases(deps),
    ...gitAuthUseCases(deps),
    ...commandRequestUseCases(deps),
  };
}

export type UseCases = ReturnType<typeof createUseCases>;
