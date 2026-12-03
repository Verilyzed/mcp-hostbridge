import { chmod, mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Project } from '@hostbridge/core';
import { RecordingRunner } from '@hostbridge/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { ProjectRemoteAuth } from '../src/adapters/git-auth';

const SSH_URL = 'git@github.com:acme/shop.git';
const HTTPS_URL = 'https://github.com/acme/shop.git';

describe('ProjectRemoteAuth', () => {
  let home: string;
  let gitAuth: Project['gitAuth'];
  let runner: RecordingRunner;
  const make = () =>
    new ProjectRemoteAuth({ list: async () => [{ hostPath: '/repo', gitAuth } as Project] } as never, runner, { PATH: '/bin' }, 'gh', home);

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'hb-auth-'));
    await mkdir(join(home, '.ssh'));
    await writeFile(join(home, '.ssh', 'id_work'), 'key');
    await chmod(join(home, '.ssh', 'id_work'), 0o600);
    gitAuth = { kind: 'default' };
    runner = new RecordingRunner((argv) => (argv.includes('token') ? { stdout: 'gho_secret\n' } : {}));
  });

  it('adds nothing by default or for an unknown repository', async () => {
    expect(await make().planFor('/repo', SSH_URL)).toEqual({ env: {}, args: [] });
    gitAuth = { kind: 'ssh', keyPath: '~/.ssh/id_work' };
    expect(await make().planFor('/elsewhere', SSH_URL)).toEqual({ env: {}, args: [] });
  });

  it('pins one ssh key for ssh remotes', async () => {
    gitAuth = { kind: 'ssh', keyPath: '~/.ssh/id_work' };
    const plan = await make().planFor('/repo', SSH_URL);
    expect(plan.env.GIT_SSH_COMMAND).toMatch(/^ssh -i '.*\/\.ssh\/id_work' -o IdentitiesOnly=yes -o BatchMode=yes$/);
    expect(plan.args).toEqual([]);
    expect((await make().planFor('/repo', 'ssh://git@github.com/acme/shop.git')).env.GIT_SSH_COMMAND).toBeDefined();
  });

  it('leaves https remotes alone for an ssh key', async () => {
    gitAuth = { kind: 'ssh', keyPath: '~/.ssh/id_work' };
    expect(await make().planFor('/repo', HTTPS_URL)).toEqual({ env: {}, args: [] });
  });

  it('refuses a missing key, a key outside the home folder and a symlink out of it', async () => {
    gitAuth = { kind: 'ssh', keyPath: '~/.ssh/missing' };
    await expect(make().planFor('/repo', SSH_URL)).rejects.toThrow(/does not exist/);
    gitAuth = { kind: 'ssh', keyPath: '/etc/hosts' };
    await expect(make().planFor('/repo', SSH_URL)).rejects.toThrow(/inside your home folder/);
    await symlink('/etc/hosts', join(home, '.ssh', 'link'));
    gitAuth = { kind: 'ssh', keyPath: '~/.ssh/link' };
    await expect(make().planFor('/repo', SSH_URL)).rejects.toThrow(/inside your home folder/);
  });

  it('answers https credential questions with the gh account token, once, without a shell-visible secret', async () => {
    gitAuth = { kind: 'gh', account: 'octo' };
    const plan = await make().planFor('/repo', HTTPS_URL);
    expect(runner.calls[0]?.argv).toEqual(['gh', 'auth', 'token', '--hostname', 'github.com', '--user', 'octo']);
    expect(plan.env).toEqual({ HB_GIT_USER: 'octo', HB_GIT_TOKEN: 'gho_secret' });
    expect(plan.args.join(' ')).not.toContain('gho_secret');
    expect(plan.args[0]).toBe('-c');
    expect(plan.args[1]).toBe('credential.https://github.com.helper=');
    expect(plan.args[3]).toContain('HB_GIT_TOKEN');
  });

  it('does not involve a gh account for ssh remotes', async () => {
    gitAuth = { kind: 'gh', account: 'octo' };
    expect(await make().planFor('/repo', SSH_URL)).toEqual({ env: {}, args: [] });
    expect(runner.calls).toHaveLength(0);
  });

  it('says how to log in when gh has no token for the account', async () => {
    gitAuth = { kind: 'gh', account: 'octo' };
    runner.reply = () => ({ exitCode: 1, stderr: 'no oauth token' });
    await expect(make().planFor('/repo', HTTPS_URL)).rejects.toThrow(/gh auth login --hostname github.com/);
  });
});
