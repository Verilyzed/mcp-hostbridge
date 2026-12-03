import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HostGit } from '../src/adapters/git';
import { localSandboxScripts } from '../src/adapters/local-sandbox-scripts';
import { baseEnv, NodeProcessRunner } from '../src/adapters/process-runner';
import { daemonDeps } from './helpers';

/**
 * Real git for the Git feature tests: a bare `origin` (main, develop), the host
 * repository cloned from it and added as a project, and fake sandboxes whose
 * /workspace is `<root>/sandboxes/<id>` with the in-sandbox git scripts run for real.
 */
export async function gitFixture() {
  const runner = new NodeProcessRunner();
  const ctx = await daemonDeps({ realFolders: true });
  const root = realpathSync(ctx.dir);
  const globalConfig = join(root, 'gitconfig');
  writeFileSync(globalConfig, '[user]\n\tname = Dev Host\n\temail = dev@host.example\n[protocol "file"]\n\tallow = always\n');
  const env = { ...baseEnv(), GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' };
  ctx.deps.git = new HostGit(runner, env, 'git', { fileRemotes: true });
  const sandboxes = join(root, 'sandboxes');
  mkdirSync(sandboxes);
  ctx.provider.options.onScript = localSandboxScripts(runner, sandboxes);

  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env }).trim();
  const commit = (cwd: string, file: string) => {
    writeFileSync(join(cwd, file), `${file}\n`);
    git(cwd, 'add', file);
    git(cwd, 'commit', '-qm', `add ${file}`);
    return git(cwd, 'rev-parse', 'HEAD');
  };

  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
  const repo = join(root, 'shop');
  execFileSync('git', ['clone', '-q', origin, repo], { env });
  commit(repo, 'README.md');
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'checkout', '-q', '-b', 'develop');
  commit(repo, 'dev.txt');
  git(repo, 'push', '-q', '-u', 'origin', 'develop');
  git(repo, 'checkout', '-q', 'main');

  const added = await ctx.uc.addProject({ name: 'shop', hostPath: repo });
  if (!added.ok) throw new Error(added.error.message);
  await ctx.tasks.idle();

  let others = 0;
  return {
    ctx,
    root,
    origin,
    repo,
    env,
    projectId: added.value.id,
    git,
    commit,
    /** The local folder that is this worktree's folder in its sandbox. */
    async workspace(worktreeId: string) {
      const wt = await ctx.deps.worktrees.get(worktreeId);
      const sandbox = wt?.sandboxId ? await ctx.deps.sandboxes.get(wt.sandboxId) : null;
      if (!wt || !sandbox) throw new Error('no sandbox');
      return join(sandboxes, sandbox.ref.id, wt.guestPath.slice('/workspace'.length));
    },
    /** Someone else pushes a commit (and optionally a tag) to origin from their own clone. */
    otherPushes(branch: string, file: string, tag?: string) {
      const other = join(root, `other-${++others}`);
      execFileSync('git', ['clone', '-q', origin, other], { env });
      git(other, 'checkout', '-q', branch);
      const sha = commit(other, file);
      git(other, 'push', '-q', 'origin', branch);
      if (tag) {
        git(other, 'tag', tag);
        git(other, 'push', '-q', 'origin', tag);
      }
      return sha;
    },
    /** Waits for the agent's call to ask, approves it, returns its result. */
    async approve<T>(call: Promise<T>): Promise<T> {
      for (let i = 0; i < 100 && (await ctx.uc.listPendingApprovals()).length === 0; i++) await new Promise((r) => setTimeout(r, 20));
      const [approval] = await ctx.uc.listPendingApprovals();
      if (!approval) throw new Error('nothing waits for approval');
      await ctx.uc.decideApproval(approval.id, true, null);
      return call;
    },
  };
}

export type GitFixture = Awaited<ReturnType<typeof gitFixture>>;
