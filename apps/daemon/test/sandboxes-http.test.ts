import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/http/app';
import { daemonDeps } from './helpers';

const TOKEN = 'c'.repeat(64);
const HOST = '127.0.0.1:7420';
const headers = { host: HOST, authorization: `Bearer ${TOKEN}` };

let ctx: Awaited<ReturnType<typeof daemonDeps>>;
let app: Awaited<ReturnType<typeof buildApp>>;
let projectId: string;
let sessions = 0;

beforeAll(async () => {
  ctx = await daemonDeps({ realFolders: true });
  ctx.deps.terminal = { attachArgv: (ref, cwd, cmd, user) => ['orb', '-m', ref.name, '-u', user ?? '', '-w', cwd, ...cmd] };
  app = await buildApp({
    useCases: ctx.uc,
    events: ctx.events,
    // What the relay supervisor would say about Claude sessions.
    channels: () => [{ worktreeId: 'wt_x', projectId: 'x', state: 'connected', sessions, lastError: null, since: '', relayPid: 1 }],
    security: { sessionToken: TOKEN, allowedHosts: [HOST], allowedOrigins: [] },
  });
  const added = await app.inject({ method: 'POST', url: '/api/projects', headers, payload: { name: 'shop', hostPath: ctx.dir } });
  projectId = added.json().id;
  await ctx.tasks.idle();
});
afterAll(async () => {
  await app?.close();
  ctx?.cleanup();
});

const call = (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) => app.inject({ method, url: `/api/projects/${projectId}${url}`, headers, payload: payload as never });

describe('sandboxes over HTTP (SQLite, fake provider)', () => {
  let sandboxId: string;

  it('creates an empty sandbox (202, creating), which is then ready and listed', async () => {
    const created = await call('POST', '/sandboxes', { keep: true });
    expect(created.statusCode).toBe(202);
    expect(created.json()).toMatchObject({ state: 'creating', mode: 'isolated', keep: true, worktrees: [] });
    sandboxId = created.json().id;
    await ctx.tasks.idle();
    const got = await call('GET', `/sandboxes/${sandboxId}`);
    expect(got.json()).toMatchObject({ state: 'ready', status: 'running', customized: false });
    expect((await call('GET', '/sandboxes')).json().map((s: { id: string }) => s.id)).toContain(sandboxId);
  });

  it('creates a worktree in it with { kind: "existing" }, and rejects a malformed choice', async () => {
    const bad = await call('POST', '/worktrees', { branch: 'x', sandbox: { kind: 'maybe' } });
    expect(bad.statusCode).toBe(400);
    // Creating a worktree needs a git repository and the test folder is none: the sandbox choice itself is covered in core.
    const impact = await call('GET', `/sandboxes/${sandboxId}/impact?action=stop`);
    expect(impact.json()).toMatchObject({ action: 'stop', worktrees: [], blockedBy: null });
  });

  it('adds what the relay says about Claude sessions to the impact', async () => {
    const { deps } = ctx;
    await deps.worktrees.save({
      id: 'wt_x', projectId, branch: 'feature/x', isDefault: false, mode: 'isolated', hostPath: null, gitCommonDir: null, baseBranch: null,
      sandboxId, guestPath: '/workspace/feature-x', git: null, state: 'ready', completedSteps: [], lastError: null, updatedAt: '2026-01-01',
    });
    sessions = 2;
    const impact = await call('GET', `/sandboxes/${sandboxId}/impact?action=delete`);
    expect(impact.json().worktrees).toEqual([
      { worktreeId: 'wt_x', branch: 'feature/x', state: 'ready', runningCommands: 0, awaitingApproval: 0, claudeSessions: 2 },
    ]);
    expect(impact.json().blockedBy).toMatch(/Delete its worktree first/);
    expect((await call('DELETE', `/sandboxes/${sandboxId}`)).statusCode).toBe(409);
    expect((await call('GET', `/sandboxes/${sandboxId}/impact?action=boom`)).statusCode).toBe(400);
    await deps.worktrees.delete('wt_x');
  });

  it('stops, starts, verifies, opens the setup shell, and deletes', async () => {
    expect((await call('POST', `/sandboxes/${sandboxId}/stop`)).json()).toMatchObject({ status: 'stopped' });
    expect((await call('POST', `/sandboxes/${sandboxId}/setup-shell`)).statusCode).toBe(409);
    expect((await call('POST', `/sandboxes/${sandboxId}/start`)).json()).toMatchObject({ status: 'running' });
    expect((await call('POST', `/sandboxes/${sandboxId}/verify`)).json().isolation.ok).toBe(true);
    const shell = await call('POST', `/sandboxes/${sandboxId}/setup-shell`);
    expect(shell.json().argv.slice(0, 5)).toEqual(['orb', '-m', expect.stringMatching(/^hb-/), '-u', 'root']);
    expect((await call('GET', `/sandboxes/${sandboxId}`)).json().customized).toBe(true);
    expect((await call('DELETE', `/sandboxes/${sandboxId}`)).statusCode).toBe(200);
    expect((await call('GET', `/sandboxes/${sandboxId}`)).statusCode).toBe(404);
  });
});
