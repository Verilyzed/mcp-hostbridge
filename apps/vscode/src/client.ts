import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ApprovalRequest, ProjectView, RemoteEditorTarget, WorkspaceMode, Worktree, WorktreeLookup } from '@hostbridge/core';

/** The API version this extension speaks; the daemon sends its own on every response. */
export const EXTENSION_API_VERSION = 1;

export interface Discovery {
  port: number;
  token: string;
  apiVersion: number;
  pid: number;
}

/** `~/.hostbridge/daemon.json`, written by the daemon on start (mode 0600). */
export async function readDiscovery(home = process.env.HB_HOME ?? join(homedir(), '.hostbridge')): Promise<Discovery | null> {
  try {
    const d = JSON.parse(await readFile(join(home, 'daemon.json'), 'utf8')) as Discovery;
    return typeof d.port === 'number' && typeof d.token === 'string' ? d : null;
  } catch {
    return null;
  }
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly title: string,
    message: string,
  ) {
    super(message);
  }
}

export type VersionCheck = { ok: true } | { ok: false; message: string };

export function checkVersion(daemonVersion: number): VersionCheck {
  if (daemonVersion === EXTENSION_API_VERSION) return { ok: true };
  return daemonVersion > EXTENSION_API_VERSION
    ? { ok: false, message: `HostBridge daemon speaks API ${daemonVersion}; update the HostBridge extension.` }
    : { ok: false, message: `The HostBridge extension needs API ${EXTENSION_API_VERSION}; update HostBridge (daemon has ${daemonVersion}).` };
}

/** Thin HTTP client for the local daemon. No VS Code imports, so it is unit-testable. */
export class HostBridgeClient {
  constructor(
    readonly discovery: Discovery,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  get baseUrl() {
    return `http://127.0.0.1:${this.discovery.port}`;
  }

  async #call<T>(method: string, path: string, body?: unknown): Promise<{ data: T; apiVersion: number }> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.discovery.token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const apiVersion = Number(res.headers.get('x-hostbridge-api-version') ?? 0);
    const data = res.status === 204 ? undefined : await res.json().catch(() => undefined);
    if (!res.ok) {
      const problem = (data ?? {}) as { title?: string; detail?: string };
      throw new ApiError(res.status, problem.title ?? 'Error', problem.detail ?? res.statusText);
    }
    return { data: data as T, apiVersion };
  }

  async health(): Promise<VersionCheck> {
    const { data } = await this.#call<{ apiVersion: number }>('GET', '/api/health');
    return checkVersion(data.apiVersion);
  }

  /** Worktree for a folder, or null if the folder is not part of a HostBridge project. */
  async lookup(path: string): Promise<WorktreeLookup | null> {
    try {
      return (await this.#call<WorktreeLookup>('GET', `/api/lookup?path=${encodeURIComponent(path)}`)).data;
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.status === 422)) return null;
      throw e;
    }
  }

  /** The worktree of a VS Code window that is connected to a sandbox over SSH, by the folder it has open there. */
  async lookupSshHost(sshHost: string, folder?: string): Promise<WorktreeLookup | null> {
    try {
      const query = `sshHost=${encodeURIComponent(sshHost)}${folder ? `&folder=${encodeURIComponent(folder)}` : ''}`;
      return (await this.#call<WorktreeLookup>('GET', `/api/lookup?${query}`)).data;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  }

  /** Where VS Code connects over SSH for an isolated worktree (the daemon checks the Mac's ssh config first). */
  async remoteEditor(worktreeId: string): Promise<RemoteEditorTarget> {
    return (await this.#call<RemoteEditorTarget>('GET', `/api/worktrees/${worktreeId}/remote-editor`)).data;
  }

  /** Runs the isolation probe again. */
  async verify(worktreeId: string) {
    return (await this.#call<unknown>('POST', `/api/worktrees/${worktreeId}/verify`)).data;
  }

  async startSandbox(worktreeId: string) {
    return (await this.#call<unknown>('POST', `/api/worktrees/${worktreeId}/start`)).data;
  }

  async approvals() {
    return (await this.#call<ApprovalRequest[]>('GET', '/api/approvals')).data;
  }

  async decide(id: string, approve: boolean, reason?: string) {
    return (await this.#call<ApprovalRequest>('POST', `/api/approvals/${id}`, { approve, reason })).data;
  }

  async projects() {
    return (await this.#call<ProjectView[]>('GET', '/api/projects')).data;
  }

  async createWorktree(projectId: string, branch: string, mode?: WorkspaceMode) {
    return (await this.#call<Worktree>('POST', `/api/projects/${projectId}/worktrees`, { branch, ...(mode ? { mode } : {}) })).data;
  }

  /** How to open Claude in a worktree's sandbox; works for isolated worktrees, which have no folder. */
  async terminal(worktreeId: string): Promise<WorktreeLookup> {
    return (await this.#call<WorktreeLookup>('GET', `/api/worktrees/${worktreeId}/terminal`)).data;
  }

  /** Server-sent events; calls `onEvent` with the event type until aborted. */
  async events(onEvent: (type: string) => void, signal: AbortSignal): Promise<void> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/events`, {
      headers: { authorization: `Bearer ${this.discovery.token}` },
      signal,
    });
    if (!res.ok || !res.body) throw new ApiError(res.status, 'Events', 'Cannot subscribe to events');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += decoder.decode(value, { stream: true });
      let i = buf.indexOf('\n\n');
      while (i >= 0) {
        const type = /^event: (.+)$/m.exec(buf.slice(0, i))?.[1];
        if (type) onEvent(type);
        buf = buf.slice(i + 2);
        i = buf.indexOf('\n\n');
      }
    }
  }
}
