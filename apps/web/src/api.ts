import type {
  ApprovalRequest,
  BaseBranch,
  BranchOverview,
  ClaudeLoginKind,
  CommandRequest,
  ClaudeLoginStatus,
  ClaudeSettings,
  CommandInfo,
  CommandOverride,
  CommandRun,
  ConfigReview,
  DeletePreview,
  FeatureInfo,
  FeatureSettings,
  GitAuth,
  GitAuthCheck,
  PullRequest,
  RemoteEditorTarget,
  FetchResult,
  PushResult,
  GitState,
  WorkspaceMode,
  CatalogEntry,
  InstalledPalette,
  MarketplaceSource,
  PaletteUpdate,
  IsolationReport,
  PaletteDiff,
  PalettePreview,
  RunningCommand,
  SandboxAction,
  SandboxImpact,
  SandboxView,
  ProjectView,
  ProviderInfo,
  Worktree,
} from '@hostbridge/core';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly title: string,
    detail: string,
  ) {
    super(detail);
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.title ?? 'Error', data.detail ?? res.statusText);
  return data as T;
}

export interface ChannelStatus {
  worktreeId: string;
  projectId: string;
  state: 'connecting' | 'connected' | 'retrying';
  sessions: number;
  lastError: string | null;
  since: string;
  relayPid: number | null;
}

/** What a sandbox action would reach; the daemon adds each worktree's Claude sessions. */
export type ImpactView = Omit<SandboxImpact, 'worktrees'> & { worktrees: (SandboxImpact['worktrees'][number] & { claudeSessions: number })[] };

/** Where a new worktree goes: a sandbox of its own, or one that exists. */
export type SandboxChoice = { kind: 'new'; keep?: boolean } | { kind: 'existing'; id: string };

export interface SignInState {
  state: 'idle' | 'running' | 'done' | 'failed';
  url: string | null;
  needsCode: boolean;
  error: string | null;
  startedAt: string | null;
}

/** A palette from a marketplace source, or a single file (pasted, picked or by https URL). */
export type PaletteChoice = { sourceId: string; id: string; version: string } | { palette: unknown; source?: string } | { url: string };

/** Output of a run from an offset (live while a background command runs). */
export interface RunOutput {
  runId: string;
  text: string;
  offset: number;
  total: number;
  running: boolean;
}

export const api = {
  provider: () => call<ProviderInfo>('GET', '/api/provider'),
  claudeLogin: () => call<ClaudeLoginStatus>('GET', '/api/settings/claude-login'),
  claudeSettings: () => call<ClaudeSettings>('GET', '/api/settings/claude'),
  setClaudeSettings: (settings: ClaudeSettings) => call<ClaudeSettings>('PUT', '/api/settings/claude', settings),
  setClaudeLogin: (input: { secret: string; kind?: ClaudeLoginKind }) =>
    call<ClaudeLoginStatus>('PUT', '/api/settings/claude-login', input),
  clearClaudeLogin: () => call<void>('DELETE', '/api/settings/claude-login'),
  signInStatus: () => call<SignInState>('GET', '/api/settings/claude-login/sign-in'),
  startSignIn: () => call<SignInState>('POST', '/api/settings/claude-login/sign-in'),
  submitSignInCode: (code: string) => call<SignInState>('POST', '/api/settings/claude-login/sign-in/code', { code }),
  cancelSignIn: () => call<SignInState>('DELETE', '/api/settings/claude-login/sign-in'),
  setSharedLogin: (projectId: string, shared: boolean) =>
    call<{ sharedClaudeLogin: boolean }>('PUT', `/api/projects/${projectId}/claude-login`, { shared }),
  setGitAuth: (projectId: string, gitAuth: GitAuth) => call<{ gitAuth: GitAuth }>('PUT', `/api/projects/${projectId}/git-auth`, gitAuth),
  testGitAuth: (projectId: string) => call<GitAuthCheck>('POST', `/api/projects/${projectId}/git-auth/test`),
  requests: () => call<CommandRequest[]>('GET', '/api/requests'),
  projectRequests: (projectId: string) => call<CommandRequest[]>('GET', `/api/projects/${projectId}/requests`),
  decideRequest: (
    id: string,
    body: { decision: 'deny'; reason?: string } | { decision: 'once' | 'always'; spec?: unknown; approval?: 'auto' | 'ask' },
  ) => call<CommandRequest>('POST', `/api/requests/${id}`, body),
  removeProjectCommand: (projectId: string, commandId: string) =>
    call<void>('DELETE', `/api/projects/${projectId}/commands/${encodeURIComponent(commandId)}`),
  projects: () => call<ProjectView[]>('GET', '/api/projects'),
  project: (id: string) => call<ProjectView>('GET', `/api/projects/${id}`),
  addProject: (input: { name: string; hostPath: string }) => call<ProjectView>('POST', '/api/projects', input),
  removeProject: (id: string) => call<void>('DELETE', `/api/projects/${id}`),
  retry: (worktreeId: string) => call<Worktree>('POST', `/api/worktrees/${worktreeId}/retry`),
  verify: (worktreeId: string) => call<IsolationReport>('POST', `/api/worktrees/${worktreeId}/verify`),
  pickFolder: () => call<{ path: string | null }>('POST', '/api/host/pick-folder'),
  createWorktree: (projectId: string, branch: string, opts: { base?: BaseBranch | null; mode?: WorkspaceMode; sandbox?: SandboxChoice } = {}) =>
    call<Worktree>('POST', `/api/projects/${projectId}/worktrees`, { branch, ...(opts.base ? { base: opts.base } : {}), ...(opts.mode ? { mode: opts.mode } : {}), ...(opts.sandbox ? { sandbox: opts.sandbox } : {}) }),
  setDefaultMode: (projectId: string, mode: WorkspaceMode) => call<{ defaultMode: WorkspaceMode }>('PUT', `/api/projects/${projectId}/default-mode`, { mode }),
  /** Host features: the panel, and the same tools the agent has, started by the user (audited, no approval). */
  features: (projectId: string) => call<FeatureInfo[]>('GET', `/api/projects/${projectId}/features`),
  setFeatures: (projectId: string, settings: FeatureSettings) => call<FeatureSettings>('PUT', `/api/projects/${projectId}/features`, settings),
  gitFetch: (worktreeId: string) => call<FetchResult>('POST', `/api/worktrees/${worktreeId}/tools/git_fetch`, {}),
  gitPush: (worktreeId: string) => call<PushResult>('POST', `/api/worktrees/${worktreeId}/tools/git_push`, {}),
  refreshGit: (worktreeId: string) => call<{ git: GitState | null }>('POST', `/api/worktrees/${worktreeId}/git/refresh`),
  /** Isolated worktrees: where VS Code connects over SSH (the daemon checks the Mac's ssh config first). */
  remoteEditor: (worktreeId: string) => call<RemoteEditorTarget>('GET', `/api/worktrees/${worktreeId}/remote-editor`),
  pullRequest: (worktreeId: string) => call<{ pullRequest: PullRequest | null }>('GET', `/api/worktrees/${worktreeId}/pull-request`),
  deletePreview: (worktreeId: string) => call<DeletePreview>('GET', `/api/worktrees/${worktreeId}/delete-preview`),
  deleteWorktree: (worktreeId: string, opts: { deleteBranch: boolean; deleteRemoteBranch: boolean; discardChanges: boolean }) =>
    call<unknown>('POST', `/api/worktrees/${worktreeId}/delete`, opts),
  sandboxes: (projectId: string) => call<SandboxView[]>('GET', `/api/projects/${projectId}/sandboxes`),
  createSandbox: (projectId: string, input: { mode?: WorkspaceMode; keep?: boolean } = {}) => call<SandboxView>('POST', `/api/projects/${projectId}/sandboxes`, input),
  startSandboxById: (projectId: string, id: string) => call<SandboxView>('POST', `/api/projects/${projectId}/sandboxes/${id}/start`),
  stopSandboxById: (projectId: string, id: string) => call<unknown>('POST', `/api/projects/${projectId}/sandboxes/${id}/stop`),
  verifySandbox: (projectId: string, id: string) => call<IsolationReport>('POST', `/api/projects/${projectId}/sandboxes/${id}/verify`),
  deleteSandbox: (projectId: string, id: string) => call<unknown>('DELETE', `/api/projects/${projectId}/sandboxes/${id}`),
  setupShell: (projectId: string, id: string) => call<{ argv: string[]; customized: true }>('POST', `/api/projects/${projectId}/sandboxes/${id}/setup-shell`),
  sandboxImpact: (projectId: string, id: string, action: SandboxAction) => call<ImpactView>('GET', `/api/projects/${projectId}/sandboxes/${id}/impact?action=${action}`),
  startSandbox: (worktreeId: string) => call<unknown>('POST', `/api/worktrees/${worktreeId}/start`),
  stopSandbox: (worktreeId: string) => call<unknown>('POST', `/api/worktrees/${worktreeId}/stop`),
  branches: (projectId: string) => call<BranchOverview>('GET', `/api/projects/${projectId}/branches`),
  reconcile: () => call<{ kind: string; detail: string }[]>('GET', '/api/reconcile'),
  updates: (projectId: string) => call<PaletteUpdate[]>('GET', `/api/projects/${projectId}/updates`),
  sources: () => call<MarketplaceSource[]>('GET', '/api/marketplace/sources'),
  addSource: (input: { name: string; kind: 'folder' | 'git'; location: string }) =>
    call<MarketplaceSource>('POST', '/api/marketplace/sources', input),
  removeSource: (id: string) => call<void>('DELETE', `/api/marketplace/sources/${id}`),
  refreshSource: (id: string) => call<MarketplaceSource>('POST', `/api/marketplace/sources/${id}/refresh`),
  setSourceEnabled: (id: string, enabled: boolean) => call<MarketplaceSource>('PUT', `/api/marketplace/sources/${id}/enabled`, { enabled }),

  /** Palettes in a project: installed ones, the catalog of all enabled marketplaces, preview and install. */
  installed: (projectId: string) => call<InstalledPalette[]>('GET', `/api/projects/${projectId}/palettes`),
  catalog: (projectId: string) => call<{ entries: CatalogEntry[]; problems: string[] }>('GET', `/api/projects/${projectId}/catalog`),
  previewPalette: (projectId: string, choice: PaletteChoice) => call<PalettePreview>('POST', `/api/projects/${projectId}/palettes/preview`, choice),
  installPalette: (projectId: string, choice: PaletteChoice) => call<{ diff: PaletteDiff }>('POST', `/api/projects/${projectId}/palettes`, choice),

  /** Host commands the user runs, and background commands (flutter run …). */
  runCommand: (worktreeId: string, commandId: string, args: Record<string, unknown>) =>
    call<{ runId: string; exitCode: number | null; kind?: 'background' }>('POST', `/api/worktrees/${worktreeId}/commands/${encodeURIComponent(commandId)}`, { args }),
  running: (projectId: string) => call<RunningCommand[]>('GET', `/api/projects/${projectId}/running`),
  runOutput: (runId: string, offset: number) => call<RunOutput>('GET', `/api/runs/${runId}/output?offset=${offset}`),
  sendKey: (runId: string, key: string) => call<unknown>('POST', `/api/runs/${runId}/input`, { key }),
  stopRun: (runId: string) => call<unknown>('POST', `/api/runs/${runId}/stop`),

  commands: (id: string) => call<{ commands: CommandInfo[]; problems: string[] }>('GET', `/api/projects/${id}/commands`),
  runs: (id: string) => call<CommandRun[]>('GET', `/api/projects/${id}/runs?limit=100`),
  approvals: () => call<ApprovalRequest[]>('GET', '/api/approvals'),
  decide: (id: string, approve: boolean, reason?: string) =>
    call<ApprovalRequest>('POST', `/api/approvals/${id}`, { approve, reason }),
  channels: () => call<ChannelStatus[]>('GET', '/api/channels'),

  config: (id: string) => call<ConfigReview>('GET', `/api/projects/${id}/config`),
  acceptConfig: (id: string, hash: string | null) => call<unknown>('POST', `/api/projects/${id}/config/accept`, { hash }),
  revertConfig: (id: string) => call<unknown>('POST', `/api/projects/${id}/config/revert`),
  uninstall: (id: string, paletteId: string) => call<unknown>('DELETE', `/api/projects/${id}/palettes/${paletteId}`),
  setOverride: (id: string, commandId: string, override: CommandOverride | null) =>
    call<unknown>('PUT', `/api/projects/${id}/overrides/${commandId}`, override),
  setMcp: (id: string, commandTools: boolean) => call<unknown>('PUT', `/api/projects/${id}/mcp`, { commandTools }),

};
