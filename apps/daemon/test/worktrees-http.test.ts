import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HostGit } from '../src/adapters/git';
import { baseEnv, NodeProcessRunner } from '../src/adapters/process-runner';
import { buildApp } from '../src/http/app';
import { daemonDeps } from './helpers';

const TOKEN = 'b'.repeat(64);
const HOST = '127.0.0.1:7420';
const headers = { host: HOST, authorization: `Bearer ${TOKEN}` };
const env = { ...baseEnv(), GIT_CONFIG_GLOBAL: '/dev/null' };

let ctx: Awaited<ReturnType<typeof daemonDeps>>;
let app: Awaited<ReturnType<typeof buildApp>>;
let repo: string;

beforeAll(async () => {
  ctx = await daemonDeps({ realFolders: true, git: new HostGit(new NodeProcessRunner(), env) });
  ctx.deps.terminal = { attachArgv: (ref, cwd, cmd, user) => ['orb', '-m', ref.name, '-u', user ?? '', '-w', cwd, ...cmd] };
  repo = join(realpathSync(ctx.dir), 'shop');
  mkdirSync(repo);
  const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { env });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  app = await buildApp({ useCases: ctx.uc, events: ctx.events, security: { sessionToken: TOKEN, allowedHosts: [HOST], allowedOrigins: [] } });
});
afterAll(async () => {
  await app?.close();
  ctx?.cleanup();
});

describe('worktree lifecycle over HTTP (real git, fake sandboxes)', () => {
  it('creates a worktree + sandbox from a branch name, finds it from the editor, and deletes it in one call', async () => {
    const created = await app.inject({ method: 'POST', url: '/api/projects', headers, payload: { name: 'shop', hostPath: repo } });
    expect(created.statusCode).toBe(202);
    await ctx.tasks.idle();
    const projectId = created.json().id;

    const wt = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/worktrees`, headers, payload: { branch: 'feature/login' } });
    expect(wt.statusCode).toBe(202);
    await ctx.tasks.idle();
    const path = join(`${repo}.worktrees`, 'feature-login');
    expect(existsSync(join(path, '.git'))).toBe(true);

    const lookup = await app.inject({ method: 'GET', url: `/api/lookup?path=${encodeURIComponent(path)}`, headers });
    expect(lookup.json()).toMatchObject({
      projectName: 'shop',
      guestCwd: '/workspace',
      worktree: { branch: 'feature/login', state: 'ready', gitCommonDir: join(repo, '.git') },
    });
    expect(lookup.json().claudeArgv.at(-1)).toBe('/usr/local/bin/hostbridge-claude');

    writeFileSync(join(path, 'wip.txt'), 'unsaved work\n');
    const preview = await app.inject({ method: 'GET', url: `/api/worktrees/${wt.json().id}/delete-preview`, headers });
    expect(preview.json().inspection.untracked).toEqual(['wip.txt']);

    const refused = await app.inject({ method: 'POST', url: `/api/worktrees/${wt.json().id}/delete`, headers, payload: { deleteBranch: true } });
    expect(refused.statusCode).toBe(409);
    const deleted = await app.inject({
      method: 'POST',
      url: `/api/worktrees/${wt.json().id}/delete`,
      headers,
      payload: { deleteBranch: true, discardChanges: true },
    });
    expect(deleted.statusCode).toBe(200);
    expect(existsSync(path)).toBe(false);
    expect(execFileSync('git', ['-C', repo, 'branch', '--list', 'feature/login'], { env, encoding: 'utf8' })).toBe('');
    expect([...ctx.provider.machines.values()].map((m) => m.ref.name)).toEqual(['hb-shop']);
    expect((await app.inject({ method: 'GET', url: '/api/reconcile', headers })).json()).toEqual([]);
  });
});
