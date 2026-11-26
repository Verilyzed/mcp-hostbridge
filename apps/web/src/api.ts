import type { IsolationReport, ProjectView, ProviderInfo, Worktree } from '@hostbridge/core';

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

export const api = {
  provider: () => call<ProviderInfo>('GET', '/api/provider'),
  projects: () => call<ProjectView[]>('GET', '/api/projects'),
  addProject: (input: { name: string; hostPath: string }) => call<ProjectView>('POST', '/api/projects', input),
  removeProject: (id: string) => call<void>('DELETE', `/api/projects/${id}`),
  retry: (worktreeId: string) => call<Worktree>('POST', `/api/worktrees/${worktreeId}/retry`),
  verify: (worktreeId: string) => call<IsolationReport>('POST', `/api/worktrees/${worktreeId}/verify`),
  pickFolder: () => call<{ path: string | null }>('POST', '/api/host/pick-folder'),
};
