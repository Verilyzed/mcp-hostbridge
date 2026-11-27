import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/http/app';
import { daemonDeps } from './helpers';

const TOKEN = 'c'.repeat(64);
const HOST = '127.0.0.1:7420';
const headers = { host: HOST, authorization: `Bearer ${TOKEN}` };

let ctx: Awaited<ReturnType<typeof daemonDeps>>;
let app: Awaited<ReturnType<typeof buildApp>>;
let projectId: string;
let worktreeId: string;

beforeAll(async () => {
  ctx = await daemonDeps({ realFolders: true });
  const folder = join(realpathSync(ctx.dir), 'shop');
  mkdirSync(folder);
  app = await buildApp({ useCases: ctx.uc, events: ctx.events, security: { sessionToken: TOKEN, allowedHosts: [HOST], allowedOrigins: [] } });
  const created = await app.inject({ method: 'POST', url: '/api/projects', headers, payload: { name: 'shop', hostPath: folder } });
  await ctx.tasks.idle();
  projectId = created.json().id;
  worktreeId = created.json().worktrees[0].id;
});
afterAll(async () => {
  await app?.close();
  ctx?.cleanup();
});

describe('phase 4 over HTTP', () => {
  it('lists a pending request, validates decisions, and keeps the command on "always"', async () => {
    const call = ctx.uc.requestCommand({ projectId, worktreeId }, {
      id: 'host_date',
      description: 'date',
      reason: 'need the time',
      exec: ['date'],
    });
    let pending: { id: string }[] = [];
    for (let i = 0; i < 50 && !pending.length; i++) {
      pending = (await app.inject({ method: 'GET', url: '/api/requests', headers })).json();
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(pending).toHaveLength(1);
    const id = pending[0]?.id;

    const bad = await app.inject({ method: 'POST', url: `/api/requests/${id}`, headers, payload: { decision: 'maybe' } });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: `/api/requests/${id}`, headers, payload: { decision: 'always' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().status).toBe('approved-always');
    expect((await call).ok).toBe(true);

    const again = await app.inject({ method: 'POST', url: `/api/requests/${id}`, headers, payload: { decision: 'deny' } });
    expect(again.statusCode).toBe(404);
    const history = (await app.inject({ method: 'GET', url: `/api/projects/${projectId}/requests`, headers })).json();
    expect(history[0]).toMatchObject({ status: 'approved-always', runId: expect.stringMatching(/^run_/) });

    const commands = (await app.inject({ method: 'GET', url: `/api/projects/${projectId}/commands`, headers })).json();
    expect(commands.commands.map((c: { id: string }) => c.id)).toContain('host_date');
    const removed = await app.inject({ method: 'DELETE', url: `/api/projects/${projectId}/commands/host_date`, headers });
    expect(removed.statusCode).toBe(204);
  });

  it('switches the shared Claude login per project', async () => {
    const bad = await app.inject({ method: 'PUT', url: `/api/projects/${projectId}/claude-login`, headers, payload: {} });
    expect(bad.statusCode).toBe(400);
    const off = await app.inject({ method: 'PUT', url: `/api/projects/${projectId}/claude-login`, headers, payload: { shared: false } });
    expect(off.json()).toEqual({ sharedClaudeLogin: false });
    expect((await app.inject({ method: 'GET', url: `/api/projects/${projectId}`, headers })).json().sharedClaudeLogin).toBe(false);
  });

  it('reports sign-in as unavailable without a sign-in service', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/settings/claude-login/sign-in', headers })).json().state).toBe('idle');
    expect((await app.inject({ method: 'POST', url: '/api/settings/claude-login/sign-in', headers })).statusCode).toBe(501);
  });
});
