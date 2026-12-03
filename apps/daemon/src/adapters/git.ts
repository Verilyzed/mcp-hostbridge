import { mkdir, open, realpath, rmdir } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { BranchList, GitPort, ProcessRunner, PushOutcome, RepoInfo, WorktreeInspection } from '@hostbridge/core';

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
/**
 * Repo-level settings that make git start a program, or send credentials or
 * traffic elsewhere, during fetch and push. Signing (`gpg.*`, `push.gpgSign`)
 * and `core.alternateRefsCommand` run programs too; pushes also pass
 * `push.gpgSign=false` so a signing setting from any scope is never used.
 */
const DANGEROUS_LOCAL =
  /^(credential\.|core\.sshcommand$|core\.askpass$|core\.gitproxy$|core\.alternaterefs(command|prefixes)$|gpg\.|push\.gpgsign$|url\.|http\.|remote\.[^.]+\.(uploadpack|receivepack|proxy|vcs|pushsigned)$)/i;
/** Overrides on every push, whatever the config says. */
const PUSH_SAFE = ['-c', 'push.gpgSign=false'];
const REMOTE_URL = /^(https:\/\/|ssh:\/\/|[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:)/;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const REF_PREFIX = /^refs\/[A-Za-z0-9._/-]+\/$/;
/** Refs HostBridge bundles for a sandbox: branches, remote-tracking branches and tags. */
const SAFE_REF = /^refs\/(heads|remotes|tags)\/[A-Za-z0-9._][A-Za-z0-9._/-]*$/;

/** What a remote call adds for one project's git login (see ProjectRemoteAuth). */
export interface RemoteAuthPlan {
  env: Record<string, string>;
  /** `-c` overrides. */
  args: string[];
}
export interface RemoteAuth {
  /** `remoteUrl` is the remote's already-checked URL. May throw with a message for the user (missing key, no gh login). */
  planFor(repo: string, remoteUrl: string): Promise<RemoteAuthPlan>;
}

export class HostGit implements GitPort {
  constructor(
    private readonly runner: ProcessRunner,
    private readonly env: Record<string, string>,
    private readonly git = 'git',
    /** Tests only: allow a local bare repository as the remote (production accepts https and ssh only). */
    private readonly testing: { fileRemotes?: boolean } = {},
    /** The project's own git login for remote calls; absent = the host's defaults. */
    private readonly auth?: RemoteAuth,
  ) {}

  get #remoteExtra(): string[] {
    return this.testing.fileRemotes ? ['-c', 'protocol.file.allow=always'] : [];
  }

  async #raw(cwd: string, args: string[], extra: string[] = [], io: { stdin?: string; timeoutMs?: number; env?: Record<string, string> } = {}) {
    return this.runner.run([this.git, ...BASE, ...extra, '-C', cwd, ...args], {
      env: { ...this.env, ...io.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
      timeoutMs: io.timeoutMs ?? 120_000,
      maxOutputBytes: 8 * 1024 * 1024,
      ...(io.stdin !== undefined ? { stdin: io.stdin } : {}),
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

  async #git(cwd: string, args: string[], io: { stdin?: string; timeoutMs?: number; extra?: string[]; env?: Record<string, string> } = {}): Promise<string> {
    const r = await this.#raw(cwd, args, [...(await this.#filterOverrides(cwd)), ...(io.extra ?? [])], io);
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
    const up = await this.#raw(worktreePath, ['for-each-ref', '--format=%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)', ref]);
    const [remote, remoteRef, tracking] = up.stdout.trim().split('\0');
    const upstream = remote && remoteRef?.startsWith('refs/heads/') ? { remote, branch: remoteRef.slice(11) } : null;
    const head = (await this.#raw(worktreePath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).stdout.trim() || null;
    let ahead = 0;
    let behind = 0;
    if (head && upstream && tracking?.startsWith('refs/remotes/')) {
      const counts = await this.#raw(worktreePath, ['rev-list', '--left-right', '--count', `${ref}...${tracking}`]);
      if (counts.exitCode === 0) [ahead = 0, behind = 0] = counts.stdout.trim().split(/\s+/).map((n) => Number.parseInt(n, 10) || 0);
    }
    return { uncommitted, untracked, unpushed, merged, upstream, head, ahead, behind, sandboxOnly: null };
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
    const auth = await this.#authFor(repo, await this.#safeRemote(repo, remote, 'delete the remote branch'));
    await this.#git(repo, ['push', remote, '--delete', branch], { extra: [...PUSH_SAFE, ...auth.args], env: auth.env });
  }

  /**
   * Before talking to a remote with the user's credentials: the repository's own
   * config must not be able to run programs or redirect credentials, and the
   * remote must be plain https or ssh.
   */
  async #safeRemote(repo: string, remote: string, what: string): Promise<string> {
    if (!/^[A-Za-z0-9._-]+$/.test(remote)) throw new Error(`invalid remote name ${remote}`);
    const scoped = await this.#raw(repo, ['config', '--show-scope', '--name-only', '--get-regexp', '.']);
    const risky = scoped.stdout
      .split('\n')
      .map((l) => l.split('\t'))
      .filter(([scope, key]) => (scope === 'local' || scope === 'worktree') && key && DANGEROUS_LOCAL.test(key))
      .map(([, key]) => key);
    if (risky.length) {
      throw new Error(
        `the repository's own git config sets ${risky.join(', ')}, which could run programs or redirect credentials on the host; ${what} yourself after checking .git/config`,
      );
    }
    const allowed = (u: string) => REMOTE_URL.test(u) || (this.testing.fileRemotes === true && u.startsWith('/'));
    const url = (await this.#git(repo, ['remote', 'get-url', '--push', remote])).trim();
    if (!allowed(url)) throw new Error(`remote ${remote} has an unsupported URL (${url}); only https and ssh are used`);
    const fetchUrl = (await this.#git(repo, ['remote', 'get-url', remote])).trim();
    if (!allowed(fetchUrl)) throw new Error(`remote ${remote} has an unsupported URL (${fetchUrl}); only https and ssh are used`);
    return url;
  }

  async #authFor(repo: string, url: string): Promise<RemoteAuthPlan> {
    return this.auth ? this.auth.planFor(repo, url) : { env: {}, args: [] };
  }

  // --- the Git and pull requests host features ----------------------------

  async checkRemote(repo: string, remote: string) {
    const auth = await this.#authFor(repo, await this.#safeRemote(repo, remote, 'use the remote'));
    await this.#git(repo, ['ls-remote', '--heads', remote], { timeoutMs: 60_000, extra: [...this.#remoteExtra, ...auth.args], env: auth.env });
  }

  remoteUrl(repo: string, remote: string): Promise<string> {
    return this.#safeRemote(repo, remote, 'use the remote');
  }

  async identity(repo: string) {
    const get = async (key: string) => {
      const r = await this.#raw(repo, ['config', '--global', '--get', key]);
      return r.exitCode === 0 ? r.stdout.trim().slice(0, 200) : '';
    };
    return { name: await get('user.name'), email: await get('user.email') };
  }

  async fetchRemote(repo: string, remote: string) {
    const auth = await this.#authFor(repo, await this.#safeRemote(repo, remote, 'fetch'));
    await this.#git(repo, ['fetch', '--prune', '--no-recurse-submodules', remote], {
      timeoutMs: 10 * 60_000,
      extra: [...this.#remoteExtra, ...auth.args],
      env: auth.env,
    });
  }

  async listRefs(repo: string, prefix: string) {
    const out = await this.#git(repo, ['for-each-ref', '--format=%(objectname) %(refname) %(symref)', prefix]);
    const refs: { ref: string; sha: string }[] = [];
    for (const line of out.split('\n')) {
      const [sha, ref, symref] = line.split(' ');
      if (sha && ref && !symref) refs.push({ ref, sha });
    }
    return refs;
  }

  async knownCommits(repo: string, shas: readonly string[]) {
    const wanted = shas.filter((s) => SHA.test(s));
    if (!wanted.length) return [];
    const out = await this.#git(repo, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], { stdin: `${wanted.join('\n')}\n` });
    const known = new Set(
      out
        .split('\n')
        .map((l) => l.split(' '))
        .filter(([, type]) => type === 'commit')
        .map(([sha]) => sha),
    );
    return wanted.filter((s) => known.has(s));
  }

  async reachableFrom(repo: string, sha: string, prefixes: readonly string[]) {
    if (!SHA.test(sha)) return false;
    for (const p of prefixes) if (!REF_PREFIX.test(p) || p.includes('..')) throw new Error(`not a ref prefix: ${p}`);
    if (!prefixes.length) return false;
    // An unknown commit makes for-each-ref fail: that is "not reachable".
    const r = await this.#raw(repo, ['for-each-ref', '--count=1', '--format=%(refname)', `--contains=${sha}`, ...prefixes]);
    return r.exitCode === 0 && r.stdout.trim() !== '';
  }

  async createBundle(repo: string, file: string, refs: readonly string[], exclude: readonly string[]) {
    for (const ref of refs) if (!SAFE_REF.test(ref) || ref.includes('..')) throw new Error(`not a branch or tag ref: ${ref}`);
    const revs = [...refs, ...exclude.filter((s) => SHA.test(s)).map((s) => `^${s}`)];
    const r = await this.#raw(repo, ['bundle', 'create', '-q', file, '--stdin'], await this.#filterOverrides(repo), {
      stdin: `${revs.join('\n')}\n`,
      timeoutMs: 10 * 60_000,
    });
    if (r.exitCode === 0) return true;
    if (/empty bundle/i.test(r.stderr)) return false;
    throw new Error(`git bundle create failed: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ')}`);
  }

  async fetchBundle(repo: string, file: string, from: string, to: string, basesWithin: readonly string[]) {
    if (!/^refs\/heads\/[A-Za-z0-9._/-]+$/.test(from) || from.includes('..')) throw new Error(`not a branch ref: ${from}`);
    if (!/^refs\/hostbridge\/[A-Za-z0-9_-]+\/[a-z]+$/.test(to)) throw new Error(`not a HostBridge ref: ${to}`);
    // Data from the sandbox: verify it, take exactly one ref, check every object.
    await this.#git(repo, ['bundle', 'verify', '-q', file], { timeoutMs: 10 * 60_000 });
    const heads = await this.#git(repo, ['bundle', 'list-heads', file]);
    if (!heads.split('\n').some((l) => l.split(' ')[1] === from)) throw new Error(`the bundle from the sandbox has no ${from}`);
    for (const base of await bundlePrerequisites(file)) {
      if (!(await this.reachableFrom(repo, base, basesWithin))) {
        throw new Error(`the bundle from the sandbox builds on ${base.slice(0, 12)}, a commit the sandbox was never given`);
      }
    }
    await this.#git(repo, ['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', file, `+${from}:${to}`], {
      extra: ['-c', 'protocol.file.allow=always', '-c', 'transfer.fsckObjects=true', '-c', 'fetch.fsckObjects=true'],
      timeoutMs: 10 * 60_000,
    });
    return (await this.#git(repo, ['rev-parse', '--verify', `${to}^{commit}`])).trim();
  }

  async pushRef(repo: string, remote: string, from: string, branch: string, opts: { setUpstream?: boolean } = {}): Promise<PushOutcome> {
    if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes('..') || branch.startsWith('-')) throw new Error(`invalid branch ${branch}`);
    const own = from === `refs/heads/${branch}`;
    if (!SHA.test(from) && !own && !/^refs\/hostbridge\/[A-Za-z0-9_-]+\/[a-z]+$/.test(from)) throw new Error(`cannot push ${from}`);
    if (opts.setUpstream && !own) throw new Error('only a local branch pushed as itself can track its upstream');
    const auth = await this.#authFor(repo, await this.#safeRemote(repo, remote, 'push'));
    const sha = (await this.#git(repo, ['rev-parse', '--verify', `${from}^{commit}`])).trim();
    const extra = [...(await this.#filterOverrides(repo)), ...PUSH_SAFE, ...this.#remoteExtra, ...auth.args];
    // A branch pushed as itself goes by name (so it can track); anything else by commit id.
    const refspec = own ? `${from}:refs/heads/${branch}` : `${sha}:refs/heads/${branch}`;
    const args = ['push', '--porcelain', '--no-recurse-submodules', ...(opts.setUpstream ? ['--set-upstream'] : []), remote, refspec];
    const r = await this.#raw(repo, args, extra, { timeoutMs: 10 * 60_000, env: auth.env });
    if (r.exitCode === 0) return { ok: true, sha };
    const text = `${r.stdout}\n${r.stderr}`;
    const message = text.trim().split('\n').filter(Boolean).slice(-4).join(' ');
    if (/non-fast-forward|fetch first|\[rejected\]/.test(text)) return { ok: false, rejected: 'non-fast-forward', message };
    return { ok: false, rejected: 'other', message };
  }

  async deleteRefs(repo: string, prefix: string) {
    if (!/^refs\/hostbridge\/[A-Za-z0-9_-]+\/$/.test(prefix)) throw new Error(`not a HostBridge ref prefix: ${prefix}`);
    for (const { ref } of await this.listRefs(repo, prefix)) await this.#git(repo, ['update-ref', '-d', ref]);
  }
}

/**
 * The commits a bundle builds on: its header's `-<id>` lines (v2 and v3). The
 * header is text up to the first empty line; anything odd fails closed.
 */
async function bundlePrerequisites(file: string): Promise<string[]> {
  const handle = await open(file, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    const text = buf.subarray(0, bytesRead).toString('latin1');
    const end = text.indexOf('\n\n');
    if (end < 0) throw new Error('the bundle from the sandbox has no readable header');
    const lines = text.slice(0, end).split('\n');
    if (!/^# v[23] git bundle$/.test(lines[0] ?? '')) throw new Error('the bundle from the sandbox has an unknown format');
    const bases: string[] = [];
    for (const line of lines.slice(1)) {
      if (!line.startsWith('-')) continue;
      const sha = line.slice(1).split(' ')[0] ?? '';
      if (!SHA.test(sha)) throw new Error('the bundle from the sandbox lists a malformed prerequisite');
      bases.push(sha);
    }
    return bases;
  } finally {
    await handle.close();
  }
}
