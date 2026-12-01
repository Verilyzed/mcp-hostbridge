import { mkdir, realpath, rmdir } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { BranchList, GitPort, ProcessRunner, RepoInfo, WorktreeInspection } from '@hostbridge/core';

/**
 * Git settings in the repository are written by the agent (mounted mode), so
 * they must never decide what runs on the host. Every call disables hooks and
 * fsmonitor and blanks every filter driver the repo configures. Remote calls
 * additionally refuse repo-local credential, ssh, proxy and URL rewrite settings.
 */
const BASE = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false',
  '-c', 'protocol.ext.allow=never',
  '-c', 'protocol.file.allow=never',
];
const DANGEROUS_LOCAL = /^(credential\.|core\.sshcommand$|core\.askpass$|core\.gitproxy$|url\.|http\.|remote\.[^.]+\.(uploadpack|receivepack|proxy|vcs)$)/i;
const REMOTE_URL = /^(https:\/\/|ssh:\/\/|[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:)/;

export class HostGit implements GitPort {
  constructor(
    private readonly runner: ProcessRunner,
    private readonly env: Record<string, string>,
    private readonly git = 'git',
  ) {}

  async #raw(cwd: string, args: string[], extra: string[] = []) {
    return this.runner.run([this.git, ...BASE, ...extra, '-C', cwd, ...args], {
      env: { ...this.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
      timeoutMs: 120_000,
      maxOutputBytes: 8 * 1024 * 1024,
    });
  }

  /** -c overrides that disable every filter driver configured for this repo. */
  async #filterOverrides(cwd: string): Promise<string[]> {
    const r = await this.#raw(cwd, ['config', '--name-only', '--get-regexp', '^filter\\.']);
    const names = new Set<string>();
    for (const key of r.stdout.split('\n')) {
      const m = /^filter\.(.+)\.[^.]+$/.exec(key.trim());
      if (m?.[1]) names.add(m[1]);
    }
    return [...names].flatMap((n) => [
      '-c', `filter.${n}.clean=`,
      '-c', `filter.${n}.smudge=`,
      '-c', `filter.${n}.process=`,
      '-c', `filter.${n}.required=false`,
    ]);
  }

  async #git(cwd: string, args: string[]): Promise<string> {
    const r = await this.#raw(cwd, args, await this.#filterOverrides(cwd));
    if (r.exitCode !== 0 || r.timedOut) {
      throw new Error(`git ${args[0]} failed: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ')}`);
    }
    return r.stdout;
  }

  async #ok(cwd: string, args: string[]): Promise<boolean> {
    return (await this.#raw(cwd, args)).exitCode === 0;
  }

  async repoInfo(path: string): Promise<RepoInfo | null> {
    const r = await this.#raw(path, ['rev-parse', '--show-toplevel', '--git-common-dir']);
    if (r.exitCode !== 0) return null;
    const [top, common] = r.stdout.trim().split('\n');
    if (!top || !common) return null;
    const topLevel = await realpath(top);
    const commonDir = await realpath(isAbsolute(common) ? common : resolve(path, common));
    let defaultBranch: string | null = null;
    const origin = await this.#raw(path, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
    if (origin.exitCode === 0) defaultBranch = origin.stdout.trim().replace(/^origin\//, '') || null;
    if (!defaultBranch) {
      const head = await this.#raw(topLevel, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
      defaultBranch = head.exitCode === 0 ? head.stdout.trim() || null : null;
    }
    return { topLevel, commonDir, defaultBranch };
  }

  branchExists(repo: string, branch: string): Promise<boolean> {
    return this.#ok(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
  }

  async worktreeList(repo: string) {
    const out = await this.#git(repo, ['worktree', 'list', '--porcelain']);
    const list: { path: string; branch: string | null }[] = [];
    for (const block of out.split('\n\n')) {
      const path = /^worktree (.+)$/m.exec(block)?.[1];
      if (!path) continue;
      const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] ?? null;
      list.push({ path, branch });
    }
    return list;
  }

  async listBranches(repo: string): Promise<BranchList> {
    const out = await this.#git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']);
    const list: BranchList = { local: [], remote: [] };
    for (const ref of out.split('\n')) {
      if (ref.startsWith('refs/heads/')) list.local.push(ref.slice(11));
      else if (ref.startsWith('refs/remotes/')) {
        const rest = ref.slice(13);
        const cut = rest.indexOf('/');
        if (cut <= 0) continue;
        const branch = rest.slice(cut + 1);
        if (branch && branch !== 'HEAD') list.remote.push({ remote: rest.slice(0, cut), branch });
      }
    }
    return list;
  }

  async worktreeAdd(
    repo: string,
    path: string,
    branch: string,
    opts: { create: boolean; track?: { remote: string; branch: string }; base?: string },
  ) {
    await mkdir(dirname(path), { recursive: true });
    if (opts.create && opts.track) {
      // Full ref name: never ambiguous with a tag or a local branch.
      const start = `refs/remotes/${opts.track.remote}/${opts.track.branch}`;
      await this.#git(repo, ['worktree', 'add', '--track', '-b', branch, path, start]);
    } else if (opts.create && opts.base) {
      if (!/^refs\/(heads|remotes)\/[^-]/.test(opts.base)) throw new Error(`not a branch ref: ${opts.base}`);
      // --no-track: a branch started from origin/main must not push to or compare with main.
      await this.#git(repo, ['worktree', 'add', '--no-track', '-b', branch, path, opts.base]);
    } else if (opts.create) {
      const info = await this.repoInfo(repo);
      await this.#git(repo, ['worktree', 'add', '-b', branch, path, info?.defaultBranch ?? 'HEAD']);
    } else {
      await this.#git(repo, ['worktree', 'add', path, branch]);
    }
  }

  async worktreeRemove(repo: string, path: string, opts: { force: boolean }) {
    await this.#git(repo, ['worktree', 'remove', ...(opts.force ? ['--force'] : []), path]);
    await rmdir(dirname(path)).catch(() => {}); // the <project>.worktrees folder, only once empty
  }

  async worktreePrune(repo: string) {
    await this.#git(repo, ['worktree', 'prune']);
  }

  async inspect(worktreePath: string, branch: string, defaultBranch: string | null): Promise<WorktreeInspection> {
    const status = await this.#git(worktreePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    const uncommitted: string[] = [];
    const untracked: string[] = [];
    const parts = status.split('\0');
    for (let i = 0; i < parts.length; i++) {
      const entry = parts[i];
      if (!entry) continue;
      const code = entry.slice(0, 2);
      const file = entry.slice(3);
      if (code === '??') untracked.push(file);
      else uncommitted.push(`${code.trim()} ${file}`);
      if (code.startsWith('R') || code.startsWith('C')) i++; // rename source follows
    }
    const ref = `refs/heads/${branch}`;
    const unpushed = await this.commitsOnlyOn(worktreePath, branch);
    let merged = false;
    if (defaultBranch && defaultBranch !== branch) {
      merged =
        (await this.#ok(worktreePath, ['merge-base', '--is-ancestor', ref, `refs/heads/${defaultBranch}`])) ||
        (await this.#ok(worktreePath, ['merge-base', '--is-ancestor', ref, `refs/remotes/origin/${defaultBranch}`]));
    }
    const up = await this.#raw(worktreePath, ['for-each-ref', '--format=%(upstream:remotename)%00%(upstream:remoteref)', ref]);
    const [remote, remoteRef] = up.stdout.trim().split('\0');
    const upstream = remote && remoteRef?.startsWith('refs/heads/') ? { remote, branch: remoteRef.slice(11) } : null;
    return { uncommitted, untracked, unpushed, merged, upstream };
  }

  /** Commits that exist only on this branch: deleting the branch would lose them. */
  async commitsOnlyOn(repo: string, branch: string) {
    const out = await this.#git(repo, ['rev-list', '--count', `refs/heads/${branch}`, '--not', `--exclude=${branch}`, '--branches', '--remotes']);
    return Number.parseInt(out.trim(), 10) || 0;
  }

  async deleteBranch(repo: string, branch: string, opts: { force: boolean }) {
    await this.#git(repo, ['branch', opts.force ? '-D' : '-d', branch]);
  }

  async deleteRemoteBranch(repo: string, remote: string, branch: string) {
    const scoped = await this.#raw(repo, ['config', '--show-scope', '--name-only', '--get-regexp', '.']);
    const risky = scoped.stdout
      .split('\n')
      .map((l) => l.split('\t'))
      .filter(([scope, key]) => (scope === 'local' || scope === 'worktree') && key && DANGEROUS_LOCAL.test(key))
      .map(([, key]) => key);
    if (risky.length) {
      throw new Error(
        `the repository's own git config sets ${risky.join(', ')}, which could run programs or redirect credentials on the host; delete the remote branch yourself after checking .git/config`,
      );
    }
    const url = (await this.#git(repo, ['remote', 'get-url', '--push', remote])).trim();
    if (!REMOTE_URL.test(url)) throw new Error(`remote ${remote} has an unsupported URL (${url}); only https and ssh are used`);
    await this.#git(repo, ['push', remote, '--delete', branch]);
  }
}
