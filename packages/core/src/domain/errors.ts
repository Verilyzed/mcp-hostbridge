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
  | { code: 'SandboxNotFound'; message: string; sandboxId: string }
  | { code: 'SandboxBusy'; message: string; sandboxId: string }
  | { code: 'SandboxInUse'; message: string; sandboxId: string }
  | { code: 'WorktreeBusy'; message: string; worktreeId: string; state: WorktreeState }
  | { code: 'ProviderUnavailable'; message: string; providerId: string }
  | { code: 'ProviderNotIsolating'; message: string; providerId: string }
  | { code: 'SandboxNotRunning'; message: string; sandboxName: string }
  | { code: 'SandboxStepFailed'; message: string; step: string }
  | { code: 'IsolationViolated'; message: string; report: IsolationReport }
  | { code: 'CommandNotAllowed'; message: string; commandId: string }
  | { code: 'ApprovalDenied'; message: string; approvalId: string; status: 'denied' | 'expired' }
  | { code: 'ApprovalNotFound'; message: string; approvalId: string }
  | { code: 'RunNotFound'; message: string; runId: string }
  | { code: 'PaletteInvalid'; message: string; issues: { path: string; message: string }[] }
  | { code: 'PaletteNotFound'; message: string; paletteId: string; version: string }
  | { code: 'PaletteInUse'; message: string; paletteId: string; projectIds: string[] }
  | { code: 'ConfigInvalid'; message: string; issues: { path: string; message: string }[] }
  | { code: 'ConfigChanged'; message: string }
  | { code: 'ConfigUnsafe'; message: string }
  | { code: 'NotAGitRepository'; message: string; path: string }
  | { code: 'WorktreeDirty'; message: string; worktreeId: string }
  | { code: 'WorktreeInUse'; message: string; worktreeId: string }
  | { code: 'SourceInvalid'; message: string }
  | { code: 'SourceNotFound'; message: string; sourceId: string }
  | { code: 'RequestNotFound'; message: string; requestId: string }
  | { code: 'RequestLimit'; message: string }
  | { code: 'PushRejected'; message: string; reason: 'non-fast-forward' | 'other' }
  | { code: 'FeatureUnavailable'; message: string; featureId: string }
  | { code: 'EditorUnavailable'; message: string };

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
  sandboxNotFound: (sandboxId: string): DomainError => ({ code: 'SandboxNotFound', message: `Sandbox not found: ${sandboxId}`, sandboxId }),
  /** Not `ready`: still being made, or failed. */
  sandboxBusy: (sandboxId: string, why: string): DomainError => ({ code: 'SandboxBusy', message: why, sandboxId }),
  sandboxInUse: (sandboxId: string, why: string): DomainError => ({ code: 'SandboxInUse', message: why, sandboxId }),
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
  commandNotAllowed: (commandId: string, reason: string): DomainError => ({
    code: 'CommandNotAllowed',
    message: `Command ${commandId} is not allowed: ${reason}`,
    commandId,
  }),
  approvalDenied: (approvalId: string, status: 'denied' | 'expired', reason: string | null): DomainError => ({
    code: 'ApprovalDenied',
    message:
      status === 'expired'
        ? 'The user did not approve the command in time'
        : `The user denied the command${reason ? `: ${reason}` : ''}`,
    approvalId,
    status,
  }),
  approvalNotFound: (approvalId: string): DomainError => ({
    code: 'ApprovalNotFound',
    message: `No pending approval ${approvalId}`,
    approvalId,
  }),
  runNotFound: (runId: string): DomainError => ({ code: 'RunNotFound', message: `No command run ${runId}`, runId }),
  paletteInvalid: (issues: { path: string; message: string }[]): DomainError => ({
    code: 'PaletteInvalid',
    message: `Invalid palette: ${issues
      .slice(0, 5)
      .map((i) => (i.path ? `${i.path}: ${i.message}` : i.message))
      .join('; ')}`,
    issues,
  }),
  paletteNotFound: (paletteId: string, version: string): DomainError => ({
    code: 'PaletteNotFound',
    message: `Palette ${paletteId}@${version} is not in the library`,
    paletteId,
    version,
  }),
  paletteInUse: (paletteId: string, projectIds: string[]): DomainError => ({
    code: 'PaletteInUse',
    message: `Palette ${paletteId} is installed in ${projectIds.length} project(s)`,
    paletteId,
    projectIds,
  }),
  configInvalid: (issues: { path: string; message: string }[]): DomainError => ({
    code: 'ConfigInvalid',
    message: `Invalid project.json: ${issues
      .slice(0, 5)
      .map((i) => (i.path ? `${i.path}: ${i.message}` : i.message))
      .join('; ')}`,
    issues,
  }),
  configChanged: (): DomainError => ({
    code: 'ConfigChanged',
    message: '.hostbridge/project.json changed on disk since you last saw it; review it first',
  }),
  configUnsafe: (reason: string): DomainError => ({ code: 'ConfigUnsafe', message: `project.json cannot be used: ${reason}` }),
  notAGitRepository: (path: string): DomainError => ({
    code: 'NotAGitRepository',
    message: `${path} is not the top folder of a git repository`,
    path,
  }),
  worktreeDirty: (worktreeId: string, what: string): DomainError => ({
    code: 'WorktreeDirty',
    message: `The worktree has ${what}. Confirm that you want to discard it.`,
    worktreeId,
  }),
  worktreeInUse: (worktreeId: string, why: string): DomainError => ({ code: 'WorktreeInUse', message: why, worktreeId }),
  sourceInvalid: (message: string): DomainError => ({ code: 'SourceInvalid', message }),
  requestNotFound: (requestId: string): DomainError => ({
    code: 'RequestNotFound',
    message: `Command request not found or already decided: ${requestId}`,
    requestId,
  }),
  requestLimit: (message: string): DomainError => ({ code: 'RequestLimit', message }),
  pushRejected: (reason: 'non-fast-forward' | 'other', message: string): DomainError => ({ code: 'PushRejected', message, reason }),
  featureUnavailable: (featureId: string, message: string): DomainError => ({ code: 'FeatureUnavailable', message, featureId }),
  editorUnavailable: (message: string): DomainError => ({ code: 'EditorUnavailable', message }),
  sourceNotFound: (sourceId: string): DomainError => ({
    code: 'SourceNotFound',
    message: `Marketplace source not found: ${sourceId}`,
    sourceId,
  }),
} as const;
