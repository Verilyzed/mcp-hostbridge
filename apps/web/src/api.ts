import type {
  ApprovalRequest,
  CommandInfo,
  CommandOverride,
  CommandRun,
  ConfigReview,
  IsolationReport,
  Palette,
  PaletteDiff,
  PalettePreview,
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

export interface StoredPalette {
  palette: Palette;
  source: string;
  importedAt: string;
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

export type PaletteInput = { palette: unknown; source?: string } | { url: string };

export const api = {
  provider: () => call<ProviderInfo>('GET', '/api/provider'),
  projects: () => call<ProjectView[]>('GET', '/api/projects'),
  project: (id: string) => call<ProjectView>('GET', `/api/projects/${id}`),
  addProject: (input: { name: string; hostPath: string }) => call<ProjectView>('POST', '/api/projects', input),
  removeProject: (id: string) => call<void>('DELETE', `/api/projects/${id}`),
  retry: (worktreeId: string) => call<Worktree>('POST', `/api/worktrees/${worktreeId}/retry`),
  verify: (worktreeId: string) => call<IsolationReport>('POST', `/api/worktrees/${worktreeId}/verify`),
  pickFolder: () => call<{ path: string | null }>('POST', '/api/host/pick-folder'),

  commands: (id: string) => call<{ commands: CommandInfo[]; problems: string[] }>('GET', `/api/projects/${id}/commands`),
  runs: (id: string) => call<CommandRun[]>('GET', `/api/projects/${id}/runs?limit=100`),
  approvals: () => call<ApprovalRequest[]>('GET', '/api/approvals'),
  decide: (id: string, approve: boolean, reason?: string) =>
    call<ApprovalRequest>('POST', `/api/approvals/${id}`, { approve, reason }),
  channels: () => call<ChannelStatus[]>('GET', '/api/channels'),

  config: (id: string) => call<ConfigReview>('GET', `/api/projects/${id}/config`),
  acceptConfig: (id: string, hash: string | null) => call<unknown>('POST', `/api/projects/${id}/config/accept`, { hash }),
  revertConfig: (id: string) => call<unknown>('POST', `/api/projects/${id}/config/revert`),
  install: (id: string, ref: { id: string; version: string }) =>
    call<{ diff: PaletteDiff }>('POST', `/api/projects/${id}/palettes`, ref),
  uninstall: (id: string, paletteId: string) => call<unknown>('DELETE', `/api/projects/${id}/palettes/${paletteId}`),
  setOverride: (id: string, commandId: string, override: CommandOverride | null) =>
    call<unknown>('PUT', `/api/projects/${id}/overrides/${commandId}`, override),
  setMcp: (id: string, commandTools: boolean) => call<unknown>('PUT', `/api/projects/${id}/mcp`, { commandTools }),

  palettes: () => call<StoredPalette[]>('GET', '/api/palettes'),
  previewPalette: (input: PaletteInput) => call<PalettePreview>('POST', '/api/palettes/preview', input),
  importPalette: (input: PaletteInput) => call<PalettePreview>('POST', '/api/palettes/import', input),
  removePalette: (id: string, version: string) => call<void>('DELETE', `/api/palettes/${id}/${version}`),
};
