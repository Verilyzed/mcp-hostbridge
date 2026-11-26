import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CoreDeps, createUseCases, type DomainEvent, InProcessEventBus } from '@hostbridge/core';
import { FakeFolders, FixedClock, ManualTasks, SequentialIds } from '@hostbridge/core/testing';
import { FakeSandboxProvider } from '@hostbridge/provider-fake';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/adapters/sqlite/db';
import { SqliteProjects, SqliteSandboxes, SqliteWorktrees } from '../src/adapters/sqlite/repositories';
import { buildApp } from '../src/http/app';

const TOKEN = 'a'.repeat(64);
const HOST = '127.0.0.1:7420';
const ORIGIN = 'http://127.0.0.1:7420';
const auth = { host: HOST, authorization: `Bearer ${TOKEN}` };

let dir: string;
let close: () => void;
let tasks: ManualTasks;
let provider: FakeSandboxProvider;
let events: InProcessEventBus;
let app: Awaited<ReturnType<typeof buildApp>>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hb-daemon-'));
  const opened = await openDatabase(join(dir, 'test.db'));
  close = opened.close;
  tasks = new ManualTasks();
  provider = new FakeSandboxProvider();
  events = new InProcessEventBus();
  const deps: CoreDeps = {
    projects: new SqliteProjects(opened.db),
    worktrees: new SqliteWorktrees(opened.db),
    sandboxes: new SqliteSandboxes(opened.db),
    provider,
    folders: new FakeFolders({ '/Users/dev/shop': true, '/Users/dev': true }),
    events,
    clock: new FixedClock(),
    ids: new SequentialIds(),
    tasks,
    settings: { sandboxImage: 'ubuntu', isolateNetwork: true },
  };
  app = await buildApp({
    useCases: createUseCases(deps),
    events,
    security: { sessionToken: TOKEN, allowedHosts: [HOST], allowedOrigins: [ORIGIN] },
  });
});

afterEach(async () => {
  await app.close();
  close();
  rmSync(dir, { recursive: true, force: true });
});

describe('projects API (SQLite + fake provider)', () => {
  it('adds a project, provisions it in the background and persists the isolation report', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: auth,
      payload: { name: 'Shop', hostPath: '/Users/dev/shop' },
    });
    expect(created.statusCode).toBe(202);
    expect(created.headers['x-hostbridge-api-version']).toBe('1');
    const project = created.json();
    expect(project.worktrees[0].state).toBe('creating');

    await tasks.idle();
    const got = await app.inject({ method: 'GET', url: `/api/projects/${project.id}`, headers: auth });
    const wt = got.json().worktrees[0];
    expect(wt.state).toBe('ready');
    expect(wt.completedSteps).toEqual(['sandbox.create', 'sandbox.start', 'sandbox.verify']);
    expect(wt.sandbox.ref.name).toBe('hb-shop');
    expect(wt.sandbox.isolation.ok).toBe(true);

    const verify = await app.inject({ method: 'POST', url: `/api/worktrees/${wt.id}/verify`, headers: auth });
    expect(verify.json().ok).toBe(true);

    const del = await app.inject({ method: 'DELETE', url: `/api/projects/${project.id}`, headers: auth });
    expect(del.statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: '/api/projects', headers: auth })).json()).toEqual([]);
    expect(provider.machines.size).toBe(0);
  });

  it('maps domain errors to problem+json', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: auth,
      payload: { name: 'x', hostPath: '/Users/dev' },
    });
    expect(r.statusCode).toBe(422);
    expect(r.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(r.json()).toMatchObject({ title: 'FolderNotAllowed', status: 422 });

    const missing = await app.inject({ method: 'GET', url: '/api/projects/nope', headers: auth });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().title).toBe('ProjectNotFound');
  });

  it('reports the provider', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/provider', headers: auth });
    expect(r.json()).toMatchObject({ id: 'fake', available: true, capabilities: { exclusiveMounts: true } });
  });
});

describe('local security', () => {
  it('rejects a foreign Host header (DNS rebinding)', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/health', headers: { ...auth, host: 'evil.example:7420' } });
    expect(r.statusCode).toBe(403);
  });

  it('rejects a foreign Origin', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/health', headers: { ...auth, origin: 'https://evil.example' } });
    expect(r.statusCode).toBe(403);
  });

  it('requires the session token for /api', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/health', headers: { host: HOST } })).statusCode).toBe(401);
    const wrong = { host: HOST, authorization: `Bearer ${'b'.repeat(64)}` };
    expect((await app.inject({ method: 'GET', url: '/api/health', headers: wrong })).statusCode).toBe(401);
  });

  it('sets a SameSite=Strict session cookie on the UI page that then authenticates the API', async () => {
    const page = await app.inject({ method: 'GET', url: '/', headers: { host: HOST } });
    const cookie = String(page.headers['set-cookie']);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    const value = cookie.split(';')[0] as string;
    const ok = await app.inject({ method: 'GET', url: '/api/health', headers: { host: HOST, cookie: value } });
    expect(ok.statusCode).toBe(200);
  });

  it('requires a matching Origin for cookie-authenticated writes', async () => {
    const cookie = `hb_session=${TOKEN}`;
    const body = { name: 'Shop', hostPath: '/Users/dev/shop' };
    const noOrigin = await app.inject({ method: 'POST', url: '/api/projects', headers: { host: HOST, cookie }, payload: body });
    expect(noOrigin.statusCode).toBe(403);
    const withOrigin = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { host: HOST, cookie, origin: ORIGIN },
      payload: body,
    });
    expect(withOrigin.statusCode).toBe(202);
    await tasks.idle();
  });
});

describe('SSE', () => {
  it('streams domain events to an authenticated client', async () => {
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const text = await new Promise<string>((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port, path: '/api/events', headers: { host: HOST, authorization: `Bearer ${TOKEN}` } },
        (res) => {
          expect(res.statusCode).toBe(200);
          expect(res.headers['content-type']).toBe('text/event-stream');
          let body = '';
          res.on('data', (chunk) => {
            body += chunk;
            if (body.includes(': connected')) {
              events.publish({ type: 'ProjectRemoved', at: 'now', projectId: 'prj_1' } satisfies DomainEvent);
            }
            if (body.includes('ProjectRemoved')) {
              req.destroy();
              resolve(body);
            }
          });
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(text).toContain('event: ProjectRemoved');
    expect(text).toContain('"projectId":"prj_1"');
  });
});
