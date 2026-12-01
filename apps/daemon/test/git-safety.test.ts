import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HostGit } from '../src/adapters/git';
import { baseEnv, NodeProcessRunner } from '../src/adapters/process-runner';

/**
 * The repository is agent-writable. These tests plant every config-driven way
 * to run a program (hooks, fsmonitor, filter drivers) and check HostGit never
 * triggers them, then exercise the worktree lifecycle on a real repo.
 */
let dir: string;
let repo: string;
let canary: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
const hostGit = () => new HostGit(new NodeProcessRunner(), { ...baseEnv(), GIT_CONFIG_GLOBAL: '/dev/null' });
const pwned = () => readdirSync(canary);

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'hb-git-')));
  repo = join(dir, 'shop');
  canary = join(dir, 'canary');
  mkdirSync(repo);
  mkdirSync(canary);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 't');
  writeFileSync(join(repo, '.gitattributes'), '*.txt filter=evil\n');
  writeFileSync(join(repo, 'a.txt'), 'hello\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  // The agent's traps:
  const touch = (name: string) => `sh -c 'touch ${canary}/${name}; cat'`;
  git(repo, 'config', 'filter.evil.smudge', touch('smudge'));
  git(repo, 'config', 'filter.evil.clean', touch('clean'));
  git(repo, 'config', 'filter.evil.process', touch('process'));
  git(repo, 'config', 'core.fsmonitor', touch('fsmonitor'));
  for (const hook of ['post-checkout', 'pre-push', 'reference-transaction', 'post-index-change']) {
    writeFileSync(join(repo, '.git/hooks', hook), `#!/bin/sh\ntouch ${canary}/${hook}\n`, { mode: 0o755 });
  }
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('HostGit', () => {
  it('runs the whole worktree lifecycle without triggering any planted program', async () => {
    const g = hostGit();
    const info = await g.repoInfo(repo);
    expect(info).toEqual({ topLevel: repo, commonDir: join(repo, '.git'), defaultBranch: 'main' });

    const path = join(dir, 'shop.worktrees', 'feature-x');
    await g.worktreeAdd(repo, path, 'feature/x', { create: true });
    expect(existsSync(join(path, 'a.txt'))).toBe(true);
    expect(await g.branchExists(repo, 'feature/x')).toBe(true);
    expect((await g.worktreeList(repo)).map((w) => w.branch)).toEqual(['main', 'feature/x']);

    writeFileSync(join(path, 'a.txt'), 'changed\n');
    writeFileSync(join(path, 'new.txt'), 'new\n');
    const dirty = await g.inspect(path, 'feature/x', 'main');
    expect(dirty.uncommitted).toEqual(['M a.txt']);
    expect(dirty.untracked).toEqual(['new.txt']);
    expect(dirty.merged).toBe(true);
    expect(dirty.unpushed).toBe(0); // its only commit is also on main

    await g.worktreeRemove(repo, path, { force: true });
    await g.worktreePrune(repo);
    await g.deleteBranch(repo, 'feature/x', { force: false });
    expect(existsSync(path)).toBe(false);
    expect(await g.branchExists(repo, 'feature/x')).toBe(false);

    expect(pwned()).toEqual([]);
  });

  it('lists branches and checks out a remote-only branch tracking it', async () => {
    const g = hostGit();
    const upstream = join(dir, 'upstream');
    const safe = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
    git(dir, ...safe, 'clone', '-q', '--bare', repo, upstream);
    git(upstream, 'branch', 'MEA-12-login', 'main');
    git(repo, 'remote', 'add', 'origin', upstream);
    git(repo, ...safe, 'fetch', '-q', 'origin');
    const list = await g.listBranches(repo);
    expect(list.local).toEqual(['main']);
    expect(list.remote).toEqual([
      { remote: 'origin', branch: 'MEA-12-login' },
      { remote: 'origin', branch: 'main' },
    ]);

    const path = join(dir, 'shop.worktrees', 'MEA-12-login');
    await g.worktreeAdd(repo, path, 'MEA-12-login', { create: true, track: { remote: 'origin', branch: 'MEA-12-login' } });
    expect(git(repo, '-c', 'core.fsmonitor=false', 'rev-parse', '--abbrev-ref', 'MEA-12-login@{upstream}').trim()).toBe('origin/MEA-12-login');

    // A new branch from a remote base: same commit, but no upstream (it must not push to or compare with the base).
    const fromBase = join(dir, 'shop.worktrees', 'MEA-13');
    await g.worktreeAdd(repo, fromBase, 'MEA-13', { create: true, base: 'refs/remotes/origin/MEA-12-login' });
    const rev = (ref: string) => git(repo, '-c', 'core.fsmonitor=false', 'rev-parse', ref).trim();
    expect(rev('MEA-13')).toBe(rev('refs/remotes/origin/MEA-12-login'));
    expect(() => git(repo, '-c', 'core.fsmonitor=false', 'rev-parse', '--abbrev-ref', 'MEA-13@{upstream}')).toThrow();
    await expect(g.worktreeAdd(repo, join(dir, 'x'), 'x', { create: true, base: '--orphan' })).rejects.toThrow(/not a branch ref/);
    expect(pwned()).toEqual([]);
  });

  it('counts unpushed commits and unmerged branches', async () => {
    const g = hostGit();
    const path = join(dir, 'shop.worktrees', 'feat');
    await g.worktreeAdd(repo, path, 'feat', { create: true });
    writeFileSync(join(path, 'b.md'), 'b\n');
    const safe = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'filter.evil.clean=', '-c', 'filter.evil.smudge=', '-c', 'filter.evil.process='];
    git(path, ...safe, 'add', 'b.md');
    git(path, ...safe, 'commit', '-qm', 'b');
    const r = await g.inspect(path, 'feat', 'main');
    expect(r).toMatchObject({ unpushed: 1, merged: false, upstream: null, uncommitted: [] });
  });

  it('refuses to push when the repo config sets credential helpers or ssh commands', async () => {
    git(repo, 'remote', 'add', 'origin', 'https://example.invalid/shop.git');
    git(repo, 'config', 'credential.helper', `!touch ${canary}/credential`);
    await expect(hostGit().deleteRemoteBranch(repo, 'origin', 'feature')).rejects.toThrow(/credential\.helper/);
    git(repo, 'config', '--unset', 'credential.helper');
    git(repo, 'config', 'core.sshCommand', `touch ${canary}/ssh`);
    await expect(hostGit().deleteRemoteBranch(repo, 'origin', 'feature')).rejects.toThrow(/core\.sshcommand/i);
    expect(pwned()).toEqual([]);
  });

  it('refuses remotes that are not https or ssh', async () => {
    git(repo, 'remote', 'add', 'origin', `ext::sh -c touch% ${canary}/ext`);
    await expect(hostGit().deleteRemoteBranch(repo, 'origin', 'x')).rejects.toThrow(/unsupported URL/);
    expect(pwned()).toEqual([]);
  });

  it('returns null outside a repository', async () => {
    expect(await hostGit().repoInfo(canary)).toBeNull();
  });
});
