import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FetchResult, PushResult } from '@hostbridge/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMcpServer } from '../src/mcp/server';
import { type GitFixture, gitFixture } from './git-fixture';

/**
 * Isolated mode end to end with real git: a bare `origin`, the host repository,
 * and each fake sandbox's /workspace as a local folder where the in-sandbox git
 * scripts run for real. Nothing is mounted; code moves only as bundles.
 */
let f: GitFixture;
let ctx: GitFixture['ctx'];
let origin: string;
let repo: string;
let projectId: string;
let worktreeId: string;

const git = (cwd: string, ...args: string[]) => f.git(cwd, ...args);
const workspace = () => f.workspace(worktreeId);
/** What the agent does in the sandbox: edit and commit (it has no credentials). */
const agentCommits = async (file: string) => f.commit(await workspace(), file);
const otherPushes = (branch: string, file: string, tag?: string) => f.otherPushes(branch, file, tag);

beforeAll(async () => {
  f = await gitFixture();
  ({ ctx, origin, repo, projectId } = f);
});
afterAll(() => f?.ctx.cleanup());

describe('isolated mode (real git, fake sandboxes)', () => {
  it('creates a sandbox with its own clone: no mount, no host folder, branch from origin/develop', async () => {
    const created = await ctx.uc.createWorktree(projectId, 'feature/iso', undefined, 'isolated');
    if (!created.ok) throw new Error(created.error.message);
    worktreeId = created.value.id;
    await ctx.tasks.idle();

    const wt = await ctx.deps.worktrees.get(worktreeId);
    expect(wt).toMatchObject({ mode: 'isolated', hostPath: null, gitCommonDir: null, state: 'ready', lastError: null });
    expect(wt?.completedSteps).toEqual(['sandbox.create', 'sandbox.start', 'sandbox.verify', 'sandbox.bootstrap', 'workspace.seed']);
    const sandbox = wt?.sandboxId ? await ctx.deps.sandboxes.get(wt.sandboxId) : null;
    expect(wt).toMatchObject({ guestPath: '/workspace/feature-iso', sandboxId: sandbox?.id });
    expect(sandbox).toMatchObject({ mode: 'isolated', keep: false });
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

  it('stores git state and isolation report without one undoing the other (SQLite)', async () => {
    const wt = await ctx.deps.worktrees.get(worktreeId);
    const sandbox = wt?.sandboxId ? await ctx.deps.sandboxes.get(wt.sandboxId) : null;
    if (!sandbox?.isolation || !wt?.git) throw new Error('expected both');
    await ctx.deps.sandboxes.update(sandbox.id, { isolation: { ...sandbox.isolation, ok: false } });
    await ctx.deps.worktrees.update(worktreeId, { git: { ...wt.git, ahead: 7 } });
    expect(await ctx.deps.sandboxes.get(sandbox.id)).toMatchObject({ isolation: { ok: false }, guestUser: sandbox.guestUser });
    expect(await ctx.deps.worktrees.get(worktreeId)).toMatchObject({ git: { ahead: 7 }, state: 'ready', sandboxId: sandbox.id });
    await ctx.deps.sandboxes.update(sandbox.id, { isolation: sandbox.isolation });
    await ctx.deps.worktrees.update(worktreeId, { git: wt.git });
    await ctx.deps.worktrees.update('wt_gone', { git: wt.git }); // no-op
    // Saving the worktree (a state change) keeps the git state that came in meanwhile.
    await ctx.deps.worktrees.save({ ...wt, git: null });
    expect(await ctx.deps.worktrees.get(worktreeId)).toMatchObject({ git: wt.git });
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
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['git_fetch', 'git_push', 'pr_create', 'pr_view', 'pr_checks', 'pr_comment', 'get_project_config']);
    const fetched = await client.callTool({ name: 'git_fetch', arguments: {} });
    expect(fetched.isError).toBeFalsy();
    const run = await client.callTool({ name: 'run_command', arguments: { command: 'x' } });
    expect(run.isError).toBe(true);
    expect(JSON.stringify(run.content)).toContain('host commands are off in isolated worktrees');
    await client.close();
  });

  it('pushes the agent commit to origin after the user approves, with the host credentials', async () => {
    const head = await agentCommits('feature.txt');
    const refreshed = await ctx.uc.refreshWorktreeGit(worktreeId);
    expect(refreshed.ok && refreshed.value).toMatchObject({ head, upstream: false, unpushed: 1, changed: 0 });

    const pushing = ctx.uc.callFeatureTool({ projectId, worktreeId }, 'git_push', {});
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
    expect((pushed.value as PushResult).git).toMatchObject({ upstream: true, ahead: 0, unpushed: 0 });

    const runs = await ctx.uc.listRuns(projectId);
    expect(runs.find((r) => r.commandId === 'git_push')).toMatchObject({ decision: 'approved', status: 'finished', exitCode: 0 });
  });

  it('fetches what others pushed into the sandbox, sending only missing commits', async () => {
    const theirs = otherPushes('develop', 'theirs.txt', 'v1.0');
    const fetched = await ctx.uc.callFeatureTool({ projectId, worktreeId }, 'git_fetch', {});
    if (!fetched.ok) throw new Error(fetched.error.message);
    expect(fetched.value).toMatchObject({ remoteFetched: true, warning: null });
    expect((fetched.value as FetchResult).updatedRefs).toBeGreaterThan(0);
    expect(git(await workspace(), 'rev-parse', 'origin/develop')).toBe(theirs);
    expect(git(await workspace(), 'rev-parse', 'v1.0^{commit}')).toBe(theirs); // tags come along
    // Nothing new: nothing to send.
    const again = await ctx.uc.runFeatureTool(worktreeId, 'git_fetch', {});
    expect(again.ok && (again.value as FetchResult).updatedRefs).toBe(0);
  });

  it('refuses a push that would overwrite someone else’s commits (never forced)', async () => {
    otherPushes('feature/iso', 'collide.txt');
    await agentCommits('mine.txt');
    const r = await ctx.uc.runFeatureTool(worktreeId, 'git_push', {});
    expect(!r.ok && r.error).toMatchObject({ code: 'PushRejected', reason: 'non-fast-forward' });
    const runs = await ctx.uc.listRuns(projectId);
    expect(runs.find((x) => x.commandId === 'git_push' && x.decision === 'user')).toMatchObject({ status: 'finished', exitCode: 1 });
  });

  it('counts commits on other branches and stashes in the sandbox before deleting (it is the only copy)', async () => {
    const created = await ctx.uc.createWorktree(projectId, 'feature/side', undefined, 'isolated');
    if (!created.ok) throw new Error(created.error.message);
    await ctx.tasks.idle();
    const id = created.value.id;
    const ws = await f.workspace(id);
    const clean = await ctx.uc.previewWorktreeDeletion(id);
    expect(clean.ok && clean.value.inspection).toMatchObject({ unpushed: 0, sandboxOnly: { commits: 0, stashes: 0 } });

    // The agent commits on another branch, goes back, and stashes an edit.
    git(ws, 'checkout', '-q', '-b', 'experiment');
    await f.commit(ws, 'experiment.txt');
    git(ws, 'checkout', '-q', 'feature/side');
    await f.commit(ws, 'tracked.txt');
    git(ws, 'push', '-q', '.', 'feature/side:refs/remotes/origin/feature/side'); // as if pushed
    writeFileSync(join(ws, 'tracked.txt'), 'edited\n');
    git(ws, '-c', 'user.name=a', '-c', 'user.email=a@b', 'stash', '-q');

    const preview = await ctx.uc.previewWorktreeDeletion(id);
    if (!preview.ok) throw new Error(preview.error.message);
    expect(preview.value.inspection).toMatchObject({ unpushed: 0, uncommitted: [], sandboxOnly: { commits: 1, stashes: 1 } });
    const refused = await ctx.uc.deleteWorktree(id, { deleteBranch: false, deleteRemoteBranch: false, discardChanges: false });
    expect(!refused.ok && refused.error.message).toMatch(/1 commit\(s\) on other branches in the sandbox, 1 stash\(es\)/);
    expect((await ctx.uc.deleteWorktree(id, { deleteBranch: false, deleteRemoteBranch: false, discardChanges: true })).ok).toBe(true);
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
