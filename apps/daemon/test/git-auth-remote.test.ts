import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { HostGit, type RemoteAuth } from '../src/adapters/git';
import { baseEnv, NodeProcessRunner } from '../src/adapters/process-runner';

/** A real git with a stand-in for ssh: proves the per-project login reaches the git process. */
let dir: string;
let repo: string;
let fakeSsh: string;
let log: string;
const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
const hostGit = (auth?: RemoteAuth) => new HostGit(new NodeProcessRunner(), { ...baseEnv(), GIT_CONFIG_GLOBAL: '/dev/null' }, 'git', {}, auth);

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'hb-gitauth-')));
  repo = join(dir, 'shop');
  mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'git@github.com:acme/shop.git');
  log = join(dir, 'ssh.log');
  fakeSsh = join(dir, 'fake-ssh');
  writeFileSync(fakeSsh, `#!/bin/sh\necho "$@" >> '${log}'\nexit 255\n`);
  chmodSync(fakeSsh, 0o755);
});

describe('HostGit with a project git login', () => {
  it('runs ls-remote with the environment and -c overrides the project login supplies', async () => {
    const seen: { repo: string; url: string }[] = [];
    const auth: RemoteAuth = {
      async planFor(r, url) {
        seen.push({ repo: r, url });
        return { env: { GIT_SSH_COMMAND: `${fakeSsh} -i /pinned/key -o IdentitiesOnly=yes` }, args: [] };
      },
    };
    await expect(hostGit(auth).checkRemote(repo, 'origin')).rejects.toThrow(/ls-remote failed/);
    expect(seen).toEqual([{ repo, url: 'git@github.com:acme/shop.git' }]);
    expect(readFileSync(log, 'utf8')).toContain('-i /pinned/key -o IdentitiesOnly=yes');
  });

  it('applies it to fetch, push and remote branch delete too', async () => {
    const auth: RemoteAuth = { planFor: async () => ({ env: { GIT_SSH_COMMAND: `${fakeSsh} -i /pinned/key` }, args: [] }) };
    git('-c', 'user.email=t@e.c', '-c', 'user.name=t', 'commit', '--allow-empty', '-qm', 'x');
    const g = hostGit(auth);
    await expect(g.fetchRemote(repo, 'origin')).rejects.toThrow();
    expect(await g.pushRef(repo, 'origin', 'refs/heads/main', 'main')).toMatchObject({ ok: false });
    await expect(g.deleteRemoteBranch(repo, 'origin', 'old')).rejects.toThrow();
    // git may probe an unknown ssh program before using it, so there can be more lines than operations.
    const lines = readFileSync(log, 'utf8').trim().split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(lines.every((l) => l.includes('-i /pinned/key'))).toBe(true);
    expect(lines.some((l) => l.includes('git-receive-pack'))).toBe(true);
    expect(lines.some((l) => l.includes('git-upload-pack'))).toBe(true);
  });

  it('uses the host defaults without a login, and still refuses a repo-local core.sshCommand', async () => {
    await expect(hostGit().checkRemote(repo, 'origin')).rejects.toThrow(); // real ssh, no network or key: fails, whatever the message
    git('config', 'core.sshCommand', `${fakeSsh} -i /agent/chose`);
    const auth: RemoteAuth = { planFor: async () => ({ env: { GIT_SSH_COMMAND: `${fakeSsh} -i /pinned/key` }, args: [] }) };
    await expect(hostGit(auth).checkRemote(repo, 'origin')).rejects.toThrow(/core\.sshcommand/i);
  });

  it('fails with the planner message and never starts git when the key is unusable', async () => {
    const auth: RemoteAuth = {
      planFor: async () => {
        throw new Error('the ssh key ~/.ssh/missing does not exist or is not a file');
      },
    };
    await expect(hostGit(auth).fetchRemote(repo, 'origin')).rejects.toThrow(/does not exist/);
  });
});
