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
/** Host refs an isolated sandbox was given (see IsolatedWorkspaceGit). */
const GIVEN = ['refs/remotes/', 'refs/tags/', 'refs/hostbridge/wt_1/'];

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

  it('refuses to fetch or push when the repo config would run a program (signing, alternate refs)', async () => {
    git(repo, 'remote', 'add', 'origin', 'https://example.invalid/shop.git');
    for (const [key, value] of [
      ['push.gpgSign', 'true'],
      ['gpg.program', `${canary}/evil.sh`],
      ['gpg.ssh.program', `${canary}/evil.sh`],
      ['gpg.x509.program', `${canary}/evil.sh`],
      ['core.alternateRefsCommand', `touch ${canary}/alternates`],
      ['remote.origin.pushSigned', 'true'],
    ] as const) {
      git(repo, 'config', key, value);
      await expect(hostGit().fetchRemote(repo, 'origin')).rejects.toThrow(new RegExp(key.replace(/\./g, '\\.'), 'i'));
      await expect(hostGit().pushRef(repo, 'origin', 'refs/heads/main', 'main')).rejects.toThrow(/could run programs/);
      git(repo, 'config', '--unset', key);
    }
    expect(pwned()).toEqual([]);
  });

  it('refuses remotes that are not https or ssh', async () => {
    git(repo, 'remote', 'add', 'origin', `ext::sh -c touch% ${canary}/ext`);
    await expect(hostGit().deleteRemoteBranch(repo, 'origin', 'x')).rejects.toThrow(/unsupported URL/);
    expect(pwned()).toEqual([]);
  });

  it('moves bundles in and out of the trapped repo without running anything (isolated mode)', async () => {
    const g = hostGit();
    const safe = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'filter.evil.clean=', '-c', 'filter.evil.smudge=', '-c', 'filter.evil.process='];
    const main = git(repo, ...safe, 'rev-parse', 'main').trim();
    git(repo, ...safe, 'update-ref', 'refs/remotes/origin/main', main);
    expect(await g.listRefs(repo, 'refs/remotes/')).toEqual([{ ref: 'refs/remotes/origin/main', sha: main }]);
    expect(await g.knownCommits(repo, [main, 'f'.repeat(40), 'not-a-sha'])).toEqual([main]);

    // "Sandbox": a separate repo that got the host's commits and added one.
    const sandbox = join(dir, 'sandbox');
    const inBundle = join(dir, 'in.bundle');
    expect(await g.createBundle(repo, inBundle, ['refs/remotes/origin/main'], [])).toBe(true);
    expect(await g.createBundle(repo, join(dir, 'empty.bundle'), ['refs/remotes/origin/main'], [main])).toBe(false);
    git(dir, 'init', '-q', '-b', 'work', sandbox);
    git(sandbox, 'fetch', '-q', inBundle, '+refs/remotes/*:refs/remotes/*');
    git(sandbox, 'checkout', '-q', '-b', 'feature', 'refs/remotes/origin/main');
    writeFileSync(join(sandbox, 'c.md'), 'c\n');
    git(sandbox, 'add', 'c.md');
    git(sandbox, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'c');
    const head = git(sandbox, 'rev-parse', 'HEAD').trim();
    const out = join(dir, 'out.bundle');
    git(sandbox, 'bundle', 'create', '-q', out, 'refs/heads/feature', '--not', '--remotes');

    await expect(g.fetchBundle(repo, out, 'refs/heads/other', 'refs/hostbridge/wt_1/head', GIVEN)).rejects.toThrow(/has no refs\/heads\/other/);
    await expect(g.fetchBundle(repo, out, 'refs/heads/feature', 'refs/heads/main', GIVEN)).rejects.toThrow(/not a HostBridge ref/);
    expect(await g.reachableFrom(repo, head, GIVEN)).toBe(false);
    expect(await g.fetchBundle(repo, out, 'refs/heads/feature', 'refs/hostbridge/wt_1/head', GIVEN)).toBe(head);
    expect(await g.reachableFrom(repo, head, GIVEN)).toBe(true);
    expect(await g.reachableFrom(repo, main, ['refs/remotes/'])).toBe(true);
    expect(await g.reachableFrom(repo, 'f'.repeat(40), GIVEN)).toBe(false);
    await expect(g.reachableFrom(repo, main, ['--all'])).rejects.toThrow(/not a ref prefix/);

    // A host-only commit (another branch of the user's) that the sandbox claims to build on.
    git(repo, ...safe, 'checkout', '-q', '-b', 'secret', 'main');
    writeFileSync(join(repo, 's.md'), 'private\n');
    git(repo, ...safe, 'add', 's.md');
    git(repo, ...safe, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'private');
    git(repo, ...safe, 'checkout', '-q', 'main');
    const secret = git(repo, ...safe, 'rev-parse', 'secret').trim();
    expect(await g.reachableFrom(repo, secret, GIVEN)).toBe(false);
    git(sandbox, 'fetch', '-q', repo, `+refs/heads/secret:refs/heads/secret`);
    git(sandbox, 'checkout', '-q', '-b', 'sneaky', 'secret');
    writeFileSync(join(sandbox, 'd.md'), 'd\n');
    git(sandbox, 'add', 'd.md');
    git(sandbox, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'd');
    const sneaky = join(dir, 'sneaky.bundle');
    git(sandbox, 'bundle', 'create', '-q', sneaky, 'refs/heads/sneaky', '--not', 'refs/heads/secret');
    await expect(g.fetchBundle(repo, sneaky, 'refs/heads/sneaky', 'refs/hostbridge/wt_1/head', GIVEN)).rejects.toThrow(/never given/);
    expect(await g.listRefs(repo, 'refs/hostbridge/')).toEqual([{ ref: 'refs/hostbridge/wt_1/head', sha: head }]);
    expect(await g.listRefs(repo, 'refs/hostbridge/')).toEqual([{ ref: 'refs/hostbridge/wt_1/head', sha: head }]);
    expect((await g.listBranches(repo)).local).toEqual(['main', 'secret']); // HostBridge added no branch
    await g.deleteRefs(repo, 'refs/hostbridge/wt_1/');
    expect(await g.listRefs(repo, 'refs/hostbridge/')).toEqual([]);
    await expect(g.deleteRefs(repo, 'refs/heads/')).rejects.toThrow(/not a HostBridge ref prefix/);
    expect(pwned()).toEqual([]);
  });

  it('refuses to push or fetch with risky repo config, like remote branch delete', async () => {
    git(repo, 'remote', 'add', 'origin', 'https://example.invalid/shop.git');
    git(repo, 'config', 'url.ext::sh -c touch.insteadOf', 'https://');
    await expect(hostGit().fetchRemote(repo, 'origin')).rejects.toThrow(/url\./);
    await expect(hostGit().pushRef(repo, 'origin', 'f'.repeat(40), 'x')).rejects.toThrow(/url\./);
    await expect(hostGit().pushRef(repo, 'origin', 'HEAD', 'x')).rejects.toThrow(/cannot push HEAD/);
    expect(pwned()).toEqual([]);
  });

  it('returns null outside a repository', async () => {
    expect(await hostGit().repoInfo(canary)).toBeNull();
  });
});
