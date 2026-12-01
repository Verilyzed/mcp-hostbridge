import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HostGit } from '../src/adapters/git';
import { localSandboxScripts } from '../src/adapters/local-sandbox-scripts';
import { baseEnv, NodeProcessRunner } from '../src/adapters/process-runner';
import { createMcpServer } from '../src/mcp/server';
import { daemonDeps } from './helpers';

/**
 * Isolated mode end to end with real git: a bare `origin`, the host repository,
 * and each fake sandbox's /workspace as a local folder where the in-sandbox git
 * scripts run for real. Nothing is mounted; code moves only as bundles.
 */
let ctx: Awaited<ReturnType<typeof daemonDeps>>;
let root: string;
let origin: string;
let repo: string;
let sandboxes: string;
let env: Record<string, string>;
let projectId: string;
let worktreeId: string;

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env }).trim();
const workspace = async () => {
  const sandbox = await ctx.deps.sandboxes.getByWorktree(worktreeId);
  if (!sandbox) throw new Error('no sandbox');
  return join(sandboxes, sandbox.ref.id);
};
/** What the agent does in the sandbox: edit and commit (it has no credentials). */
const agentCommits = async (file: string) => {
  const ws = await workspace();
  writeFileSync(join(ws, file), `${file}\n`);
  git(ws, 'add', file);
  git(ws, 'commit', '-qm', `add ${file}`);
  return git(ws, 'rev-parse', 'HEAD');
};
/** Someone else pushes to origin from their own clone. */
const otherPushes = (branch: string, file: string) => {
  const other = join(root, `other-${file}`);
  execFileSync('git', ['clone', '-q', origin, other], { env });
  git(other, 'checkout', '-q', branch);
  writeFileSync(join(other, file), 'x\n');
  git(other, 'add', file);
  git(other, 'commit', '-qm', `other ${file}`);
  git(other, 'push', '-q', 'origin', branch);
  return git(other, 'rev-parse', 'HEAD');
};

beforeAll(async () => {
  const runner = new NodeProcessRunner();
  ctx = await daemonDeps({ realFolders: true });
  root = realpathSync(ctx.dir);
  const globalConfig = join(root, 'gitconfig');
  writeFileSync(globalConfig, '[user]\n\tname = Dev Host\n\temail = dev@host.example\n[protocol "file"]\n\tallow = always\n');
  env = { ...baseEnv(), GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' };
  ctx.deps.git = new HostGit(runner, env, 'git', { fileRemotes: true });
  sandboxes = join(root, 'sandboxes');
  mkdirSync(sandboxes);
  ctx.provider.options.onScript = localSandboxScripts(runner, sandboxes);

  origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
  repo = join(root, 'shop');
  execFileSync('git', ['clone', '-q', origin, repo], { env });
  writeFileSync(join(repo, 'README.md'), 'shop\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'checkout', '-q', '-b', 'develop');
  writeFileSync(join(repo, 'dev.txt'), 'dev\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'develop work');
  git(repo, 'push', '-q', '-u', 'origin', 'develop');
  git(repo, 'checkout', '-q', 'main');

  const added = await ctx.uc.addProject({ name: 'shop', hostPath: repo });
  if (!added.ok) throw new Error(added.error.message);
  projectId = added.value.id;
  await ctx.tasks.idle();
});
afterAll(() => ctx?.cleanup());

describe('isolated mode (real git, fake sandboxes)', () => {
  it('creates a sandbox with its own clone: no mount, no host folder, branch from origin/develop', async () => {
    const created = await ctx.uc.createWorktree(projectId, 'feature/iso', undefined, 'isolated');
    if (!created.ok) throw new Error(created.error.message);
    worktreeId = created.value.id;
    await ctx.tasks.idle();

    const wt = await ctx.deps.worktrees.get(worktreeId);
    expect(wt).toMatchObject({ mode: 'isolated', hostPath: null, gitCommonDir: null, state: 'ready', lastError: null });
    expect(wt?.completedSteps).toEqual(['sandbox.create', 'sandbox.start', 'sandbox.verify', 'sandbox.bootstrap', 'workspace.seed']);
    const sandbox = await ctx.deps.sandboxes.getByWorktree(worktreeId);
    expect(ctx.provider.machines.get(sandbox?.ref.id ?? '')?.mounts).toEqual([]);
    expect(sandbox?.isolation?.checks.find((c) => c.id === 'no-host-folders')?.ok).toBe(true);
    // No git worktree and no branch on the host.
    expect((await ctx.deps.git.worktreeList(repo)).map((w) => w.path)).toEqual([repo]);
    expect(await ctx.deps.git.branchExists(repo, 'feature/iso')).toBe(false);

    const ws = await workspace();
    expect(git(ws, 'symbolic-ref', '--short', 'HEAD')).toBe('feature/iso');
    expect(git(ws, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'origin/develop'));
    expect(existsSync(join(ws, 'dev.txt'))).toBe(true);
    // The author comes from the host; nothing that could reach the remote does.
    expect(git(ws, 'config', 'user.name')).toBe('Dev Host');
    expect(git(ws, 'config', 'remote.origin.url')).toBe('hostbridge://origin');
    expect(git(ws, 'config', '--get-regexp', '.').split('\n').filter((l) => /credential|insteadof|sshcommand/i.test(l))).toEqual([]);
  });

  it('offers no host commands to an isolated sandbox', async () => {
    const agent = { projectId, worktreeId };
    expect(await ctx.uc.listAgentCommands(agent)).toEqual([]);
    const r = await ctx.uc.runCommand(agent, 'anything', {});
    expect(!r.ok && r.error.code).toBe('CommandNotAllowed');
    const config = await ctx.uc.agentProjectConfig(agent);
    expect(config.ok && config.value.mode).toBe('isolated');
  });

  it('gives the agent git tools instead of host commands over MCP', async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer(ctx.uc, { projectId, worktreeId });
    await server.connect(serverSide);
    const client = new Client({ name: 'agent', version: '1' });
    await client.connect(clientSide);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['git_fetch', 'git_push', 'get_project_config']);
    const fetched = await client.callTool({ name: 'git_fetch', arguments: {} });
    expect(fetched.isError).toBeFalsy();
    const run = await client.callTool({ name: 'run_command', arguments: { command: 'x' } });
    expect(run.isError).toBe(true);
    expect(JSON.stringify(run.content)).toContain('host commands are off in isolated worktrees');
    await client.close();
  });

  it('pushes the agent commit to origin after the user approves, with the host credentials', async () => {
    const head = await agentCommits('feature.txt');
    const refreshed = await ctx.uc.refreshSandboxGit(worktreeId);
    expect(refreshed.ok && refreshed.value).toMatchObject({ head, upstream: false, unpushed: 1, changed: 0 });

    const pushing = ctx.uc.agentGitPush({ projectId, worktreeId });
    let pending = await ctx.uc.listPendingApprovals();
    for (let i = 0; i < 50 && pending.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
      pending = await ctx.uc.listPendingApprovals();
    }
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ commandId: 'git_push', argv: ['git', 'push', 'origin', 'feature/iso:feature/iso'] });
    await ctx.uc.decideApproval(pending[0]?.id ?? '', true, null);
    const pushed = await pushing;
    if (!pushed.ok) throw new Error(pushed.error.message);
    expect(pushed.value).toMatchObject({ branch: 'feature/iso', sha: head });
    expect(git(origin, 'rev-parse', 'refs/heads/feature/iso')).toBe(head);
    // Kept in HostBridge's hidden namespace, never as a branch of the user's.
    expect(git(repo, 'rev-parse', `refs/hostbridge/${worktreeId}/head`)).toBe(head);
    expect(await ctx.deps.git.branchExists(repo, 'feature/iso')).toBe(false);
    // The sandbox now knows origin/feature/iso and tracks it.
    const ws = await workspace();
    expect(git(ws, 'rev-parse', 'origin/feature/iso')).toBe(head);
    expect(git(ws, 'rev-parse', '--abbrev-ref', 'feature/iso@{upstream}')).toBe('origin/feature/iso');
    expect(pushed.value.git).toMatchObject({ upstream: true, ahead: 0, unpushed: 0 });

    const runs = await ctx.uc.listRuns(projectId);
    expect(runs.find((r) => r.commandId === 'git_push')).toMatchObject({ decision: 'approved', status: 'finished', exitCode: 0 });
  });

  it('fetches what others pushed into the sandbox, sending only missing commits', async () => {
    const theirs = otherPushes('develop', 'theirs.txt');
    const fetched = await ctx.uc.agentGitFetch({ projectId, worktreeId });
    if (!fetched.ok) throw new Error(fetched.error.message);
    expect(fetched.value).toMatchObject({ remoteFetched: true, warning: null });
    expect(fetched.value.updatedRefs).toBeGreaterThan(0);
    expect(git(await workspace(), 'rev-parse', 'origin/develop')).toBe(theirs);
    // Nothing new: nothing to send.
    const again = await ctx.uc.fetchIntoSandbox(worktreeId);
    expect(again.ok && again.value.updatedRefs).toBe(0);
  });

  it('refuses a push that would overwrite someone else’s commits (never forced)', async () => {
    otherPushes('feature/iso', 'collide.txt');
    await agentCommits('mine.txt');
    const r = await ctx.uc.pushFromSandbox(worktreeId);
    expect(!r.ok && r.error).toMatchObject({ code: 'PushRejected', reason: 'non-fast-forward' });
    const runs = await ctx.uc.listRuns(projectId);
    expect(runs.find((x) => x.commandId === 'git_push' && x.decision === 'user')).toMatchObject({ status: 'finished', exitCode: 1 });
  });

  it('checks the sandbox before deleting and cleans up the hidden refs', async () => {
    const preview = await ctx.uc.previewWorktreeDeletion(worktreeId);
    if (!preview.ok) throw new Error(preview.error.message);
    expect(preview.value).toMatchObject({ inspectionError: null, suggest: { deleteBranch: false } });
    expect(preview.value.inspection.unpushed).toBe(1);

    const refused = await ctx.uc.deleteWorktree(worktreeId, { deleteBranch: false, deleteRemoteBranch: false, discardChanges: false });
    expect(!refused.ok && refused.error.code).toBe('WorktreeDirty');
    const deleted = await ctx.uc.deleteWorktree(worktreeId, { deleteBranch: false, deleteRemoteBranch: false, discardChanges: true });
    expect(deleted.ok).toBe(true);
    expect(ctx.provider.machines.size).toBe(1); // the main folder's sandbox only
    expect(git(repo, 'for-each-ref', 'refs/hostbridge/')).toBe('');
  });
});
