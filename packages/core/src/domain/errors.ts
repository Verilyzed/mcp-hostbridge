import type { IsolationReport } from './sandbox';
import type { WorktreeState } from './worktree';

/**
 * Typed domain errors. Use cases return these instead of throwing; each inbound
 * adapter (REST, later MCP) has exactly one function that maps them.
 */
export type DomainError =
  | { code: 'InvalidArguments'; message: string; issues: { path: string; message: string }[] }
  | { code: 'FolderNotFound'; message: string; path: string }
  | { code: 'FolderNotAllowed'; message: string; path: string }
  | { code: 'ProjectAlreadyExists'; message: string; path: string; projectId: string }
  | { code: 'ProjectNotFound'; message: string; projectId: string }
  | { code: 'WorktreeNotFound'; message: string; worktreeId: string }
  | { code: 'WorktreeBusy'; message: string; worktreeId: string; state: WorktreeState }
  | { code: 'ProviderUnavailable'; message: string; providerId: string }
  | { code: 'ProviderNotIsolating'; message: string; providerId: string }
  | { code: 'SandboxNotRunning'; message: string; sandboxName: string }
  | { code: 'SandboxStepFailed'; message: string; step: string }
  | { code: 'IsolationViolated'; message: string; report: IsolationReport };

export type DomainErrorCode = DomainError['code'];

export const errors = {
  invalidArguments: (issues: { path: string; message: string }[]): DomainError => ({
    code: 'InvalidArguments',
    message: issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join('; ') || 'Invalid arguments',
    issues,
  }),
  folderNotFound: (path: string): DomainError => ({
    code: 'FolderNotFound',
    message: `Folder does not exist or is not a directory: ${path}`,
    path,
  }),
  folderNotAllowed: (path: string, reason: string): DomainError => ({
    code: 'FolderNotAllowed',
    message: `Folder cannot be used as a project: ${reason}`,
    path,
  }),
  projectAlreadyExists: (path: string, projectId: string): DomainError => ({
    code: 'ProjectAlreadyExists',
    message: `A project already uses this folder or overlaps with it: ${path}`,
    path,
    projectId,
  }),
  projectNotFound: (projectId: string): DomainError => ({
    code: 'ProjectNotFound',
    message: `Project not found: ${projectId}`,
    projectId,
  }),
  worktreeNotFound: (worktreeId: string): DomainError => ({
    code: 'WorktreeNotFound',
    message: `Worktree not found: ${worktreeId}`,
    worktreeId,
  }),
  worktreeBusy: (worktreeId: string, state: WorktreeState): DomainError => ({
    code: 'WorktreeBusy',
    message: `Worktree is ${state}; wait until it finishes`,
    worktreeId,
    state,
  }),
  providerUnavailable: (providerId: string): DomainError => ({
    code: 'ProviderUnavailable',
    message: `Sandbox provider "${providerId}" is not available on this machine`,
    providerId,
  }),
  providerNotIsolating: (providerId: string): DomainError => ({
    code: 'ProviderNotIsolating',
    message: `Sandbox provider "${providerId}" cannot mount only the project folder, so mounted mode is refused`,
    providerId,
  }),
  sandboxNotRunning: (sandboxName: string): DomainError => ({
    code: 'SandboxNotRunning',
    message: `Sandbox ${sandboxName} is not running`,
    sandboxName,
  }),
  sandboxStepFailed: (step: string, message: string): DomainError => ({
    code: 'SandboxStepFailed',
    message: `${step} failed: ${message}`,
    step,
  }),
  isolationViolated: (report: IsolationReport): DomainError => ({
    code: 'IsolationViolated',
    message: `Sandbox is not isolated: ${report.checks
      .filter((c) => !c.ok)
      .map((c) => c.detail)
      .join('; ')}`,
    report,
  }),
} as const;
