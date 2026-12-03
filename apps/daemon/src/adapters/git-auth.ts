import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { SSH_KEY_PATH, type ProcessRunner, type ProjectRepository } from '@hostbridge/core';
import type { RemoteAuth, RemoteAuthPlan } from './git';

const NONE: RemoteAuthPlan = { env: {}, args: [] };

/**
 * Per-project git login for fetch, push and remote branch delete, from the
 * setting the user made in HostBridge (never from the repository's own config,
 * which the agent can write; that stays refused by HostGit).
 *
 * - ssh: `GIT_SSH_COMMAND` with exactly that key (`IdentitiesOnly`, so an agent
 *   offers only it; a key that is loaded in the agent still works).
 * - gh: for https remotes, a one-shot credential helper that answers with the
 *   token of that `gh auth` account. ssh remotes are left alone.
 */
export class ProjectRemoteAuth implements RemoteAuth {
  constructor(
    private readonly projects: ProjectRepository,
    private readonly runner: ProcessRunner,
    private readonly env: Record<string, string>,
    private readonly gh = 'gh',
    private readonly home = homedir(),
  ) {}

  async planFor(repo: string, remoteUrl: string): Promise<RemoteAuthPlan> {
    const project = (await this.projects.list()).find((p) => p.hostPath === repo);
    const auth = project?.gitAuth;
    if (!auth || auth.kind === 'default') return NONE;
    if (auth.kind === 'ssh') {
      if (!/^(ssh:\/\/|[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:)/.test(remoteUrl)) return NONE; // an https remote does not use ssh keys
      const key = await this.#keyFile(auth.keyPath);
      return { env: { GIT_SSH_COMMAND: `ssh -i '${key}' -o IdentitiesOnly=yes -o BatchMode=yes` }, args: [] };
    }
    const host = /^https:\/\/(?:[^@/]+@)?([^/:]+)/.exec(remoteUrl)?.[1]?.toLowerCase();
    if (!host) return NONE; // ssh remote: the gh account is not involved
    const token = await this.#ghToken(host, auth.account);
    const scope = `credential.https://${host}.helper`;
    return {
      env: { HB_GIT_USER: auth.account, HB_GIT_TOKEN: token },
      // The empty value drops helpers configured elsewhere for this host (osxkeychain, gh, ...).
      args: ['-c', `${scope}=`, '-c', `${scope}=!f() { echo "username=$HB_GIT_USER"; echo "password=$HB_GIT_TOKEN"; }; f`],
    };
  }

  /** An existing private key file inside the user's home folder, as a path safe to put in a quoted command. */
  async #keyFile(keyPath: string): Promise<string> {
    const wanted = keyPath.startsWith('~/') ? join(this.home, keyPath.slice(2)) : keyPath;
    if (!SSH_KEY_PATH.test(keyPath) || wanted.includes('..')) throw new Error(`the ssh key path ${keyPath} is not allowed`);
    let real: string;
    try {
      real = await realpath(wanted);
      if (!(await stat(real)).isFile()) throw new Error('not a file');
    } catch {
      throw new Error(`the ssh key ${keyPath} does not exist or is not a file`);
    }
    const home = await realpath(this.home);
    if (!real.startsWith(home + sep)) throw new Error(`the ssh key must be inside your home folder (${keyPath})`);
    if (real.includes("'") || /[\u0000-\u001f]/.test(real)) throw new Error(`the ssh key path ${keyPath} contains characters that are not allowed`);
    return real;
  }

  async #ghToken(host: string, account: string): Promise<string> {
    const r = await this.runner.run([this.gh, 'auth', 'token', '--hostname', host, '--user', account], {
      env: { ...this.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
      timeoutMs: 20_000,
      maxOutputBytes: 64 * 1024,
    });
    const token = r.stdout.trim();
    if (r.exitCode !== 0 || !token) throw new Error(`gh has no login for ${account} on ${host}: run gh auth login --hostname ${host}`);
    return token;
  }
}
