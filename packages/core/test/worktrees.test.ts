import { describe, expect, it } from 'vitest';
import { branchNameProblem, parseIsolationProbe, worktreeFolder } from '../src';
import { harness } from './harness';

const NO_COUNTS = { head: null, ahead: 0, behind: 0, sandboxOnly: null };

async function project() {
  const h = harness();
  h.git.addRepo('/Users/dev/shop', ['main', 'existing']);
  const added = await h.uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
  await h.tasks.idle();
  if (!added.ok) throw new Error(added.error.message);
  return { ...h, projectId: added.value.id };
}

async function withWorktree(branch = 'feature/login') {
  const h = await project();
  const created = await h.uc.createWorktree(h.projectId, branch);
  if (!created.ok) throw new Error(created.error.message);
  await h.tasks.idle();
  return { ...h, worktreeId: created.value.id };
}

describe('createWorktree', () => {
  it('adds a git worktree next to the project and a sandbox that also mounts the repo .git', async () => {
    const { uc, git, provider, projectId, worktreeId } = await withWorktree();
    expect(git.calls).toEqual(['add /Users/dev/shop.worktrees/feature-login feature/login (new)']);
    const view = await uc.getProject(projectId);
    const wt = view.ok ? view.value.worktrees.find((w) => w.id === worktreeId) : undefined;
    expect(wt).toMatchObject({
      state: 'ready',
      branch: 'feature/login',
      hostPath: '/Users/dev/shop.worktrees/feature-login',
      gitCommonDir: '/Users/dev/shop/.git',
      completedSteps: ['git.worktree', 'sandbox.create', 'sandbox.start', 'sandbox.verify', 'sandbox.bootstrap'],
    });
    expect(wt?.sandbox?.ref.name).toMatch(/^hb-shop-feature-login-[0-9a-z]{4}$/);
    expect(wt?.sandbox?.isolation?.ok).toBe(true);
    const machine = [...provider.machines.values()].find((m) => m.ref.name === wt?.sandbox?.ref.name);
    expect(machine?.mounts).toEqual([
      { hostPath: '/Users/dev/shop.worktrees/feature-login', guestPath: '/workspace' },
      { hostPath: '/Users/dev/shop/.git', guestPath: '/Users/dev/shop/.git' },
    ]);
  });

  it('checks out an existing branch without creating it', async () => {
    const { git } = await withWorktree('existing');
    expect(git.calls[0]).toBe('add /Users/dev/shop.worktrees/existing existing');
  });

  it('checks out a branch that exists only on a remote, tracking it (origin first)', async () => {
    const h = await project();
    h.git.remoteBranches = [
      { remote: 'fork', branch: 'MEA-12-login' },
      { remote: 'origin', branch: 'MEA-12-login' },
    ];
    const created = await h.uc.createWorktree(h.projectId, 'MEA-12-login');
    await h.tasks.idle();
    expect(created.ok).toBe(true);
    expect(h.git.calls[0]).toBe('add /Users/dev/shop.worktrees/MEA-12-login MEA-12-login (tracks origin/MEA-12-login)');
  });

  it('starts a new branch from develop when the repo has one: local first, else origin/develop', async () => {
    const h = harness();
    h.git.addRepo('/Users/dev/shop', ['main', 'develop', 'existing']);
    const added = await h.uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
    await h.tasks.idle();
    const id = added.ok ? added.value.id : '';
    h.git.remoteBranches = [{ remote: 'origin', branch: 'develop' }];
    const fresh = await h.uc.createWorktree(id, 'MEA-5');
    const existing = await h.uc.createWorktree(id, 'existing');
    await h.tasks.idle();
    expect(fresh.ok && fresh.value.baseBranch).toEqual({ remote: null, branch: 'develop' });
    expect(existing.ok && existing.value.baseBranch).toBeNull();
    expect(h.git.calls).toEqual([
      'add /Users/dev/shop.worktrees/MEA-5 MEA-5 (new from refs/heads/develop)',
      'add /Users/dev/shop.worktrees/existing existing',
    ]);
    const overview = await h.uc.branchSuggestions(id);
    expect(overview.ok && overview.value.newBranchBase).toEqual({ remote: null, branch: 'develop' });

    h.git.repos.get('/Users/dev/shop')?.branches.delete('develop');
    const fromRemote = await h.uc.createWorktree(id, 'MEA-6');
    expect(fromRemote.ok && fromRemote.value.baseBranch).toEqual({ remote: 'origin', branch: 'develop' });
  });

  it('starts a new branch from a chosen local or remote base', async () => {
    const h = await project();
    h.git.remoteBranches = [{ remote: 'origin', branch: 'release/2' }];
    const fromLocal = await h.uc.createWorktree(h.projectId, 'MEA-1', { remote: null, branch: 'existing' });
    const fromRemote = await h.uc.createWorktree(h.projectId, 'MEA-2', { remote: 'origin', branch: 'release/2' });
    await h.tasks.idle();
    expect(fromLocal.ok && fromLocal.value.baseBranch).toEqual({ remote: null, branch: 'existing' });
    expect(fromRemote.ok).toBe(true);
    expect(h.git.calls).toEqual([
      'add /Users/dev/shop.worktrees/MEA-1 MEA-1 (new from refs/heads/existing)',
      'add /Users/dev/shop.worktrees/MEA-2 MEA-2 (new from refs/remotes/origin/release/2)',
    ]);
  });

  it('refuses a base for an existing branch, an unknown base, or a malformed one', async () => {
    const h = await project();
    h.git.remoteBranches = [{ remote: 'origin', branch: 'remote-only' }];
    const existing = await h.uc.createWorktree(h.projectId, 'existing', { remote: null, branch: 'main' });
    expect(!existing.ok && existing.error.message).toMatch(/already exists/);
    const remoteOnly = await h.uc.createWorktree(h.projectId, 'remote-only', { remote: null, branch: 'main' });
    expect(!remoteOnly.ok && remoteOnly.error.message).toMatch(/already exists/);
    const unknown = await h.uc.createWorktree(h.projectId, 'new', { remote: 'origin', branch: 'nope' });
    expect(!unknown.ok && unknown.error.message).toMatch(/no branch origin\/nope/);
    const malformed = await h.uc.createWorktree(h.projectId, 'new', { branch: 'main', ref: 'x' });
    expect(!malformed.ok && malformed.error.code).toBe('InvalidArguments');
    expect(h.git.calls).toEqual([]);
  });

  it('retry after a failed git step uses the same base', async () => {
    const h = await project();
    h.git.failOnce.add = 'fatal: boom';
    const created = await h.uc.createWorktree(h.projectId, 'MEA-3', { remote: null, branch: 'existing' });
    await h.tasks.idle();
    await h.uc.retryWorktree(created.ok ? created.value.id : '');
    await h.tasks.idle();
    expect(h.git.calls).toEqual([
      'add /Users/dev/shop.worktrees/MEA-3 MEA-3 (new from refs/heads/existing)',
      'add /Users/dev/shop.worktrees/MEA-3 MEA-3 (new from refs/heads/existing)',
    ]);
  });

  it.each([['../evil'], ['-rf'], ['a b'], ['x.lock'], ['']])('rejects branch name %j', async (branch) => {
    const { uc, projectId } = await project();
    const r = await uc.createWorktree(projectId, branch);
    expect(!r.ok && r.error.code).toBe('InvalidArguments');
  });

  it('needs a git repository and refuses duplicates', async () => {
    const h = harness();
    const added = await h.uc.addProject({ name: 'blog', hostPath: '/Users/dev/blog' });
    await h.tasks.idle();
    const r = await h.uc.createWorktree(added.ok ? added.value.id : '', 'x');
    expect(!r.ok && r.error.code).toBe('NotAGitRepository');

    const { uc, projectId } = await withWorktree('dup');
    const again = await uc.createWorktree(projectId, 'dup');
    expect(!again.ok && again.error.message).toMatch(/already exists/);
  });

  it('a failed git step leaves the worktree failed and retry continues', async () => {
    const { uc, git, tasks, projectId } = await project();
    git.failOnce.add = 'fatal: invalid reference';
    const created = await uc.createWorktree(projectId, 'feat');
    await tasks.idle();
    const id = created.ok ? created.value.id : '';
    let view = await uc.getProject(projectId);
    expect(view.ok && view.value.worktrees.find((w) => w.id === id)?.lastError).toMatch(/git.worktree failed: fatal/);
    await uc.retryWorktree(id);
    await tasks.idle();
    view = await uc.getProject(projectId);
    expect(view.ok && view.value.worktrees.find((w) => w.id === id)?.state).toBe('ready');
  });
});

describe('branchSuggestions', () => {
  it('lists local then remote-only branches, without the ones already checked out', async () => {
    const h = await withWorktree('feature/login');
    h.git.remoteBranches = [
      { remote: 'origin', branch: 'main' },
      { remote: 'origin', branch: 'existing' },
      { remote: 'upstream', branch: 'release/2' },
      { remote: 'origin', branch: 'MEA-7' },
      { remote: 'origin', branch: 'bad..name' },
    ];
    const r = await h.uc.branchSuggestions(h.projectId);
    expect(r.ok && r.value).toEqual({
      defaultBranch: 'main',
      newBranchBase: null,
      branches: [
        { name: 'existing', local: true, remotes: ['origin'], checkedOut: false },
        { name: 'feature/login', local: true, remotes: [], checkedOut: true },
        { name: 'main', local: true, remotes: ['origin'], checkedOut: true },
        { name: 'MEA-7', local: false, remotes: ['origin'], checkedOut: false },
        { name: 'release/2', local: false, remotes: ['upstream'], checkedOut: false },
      ],
    });
  });

  it('fails for an unknown project', async () => {
    const h = harness();
    const r = await h.uc.branchSuggestions('nope');
    expect(!r.ok && r.error.code).toBe('ProjectNotFound');
  });
});

describe('deleteWorktree', () => {
  it('previews what would be lost and suggests deleting merged branches', async () => {
    const { uc, git, worktreeId } = await withWorktree();
    git.inspection = { uncommitted: ['M a.ts'], untracked: ['b.ts'], unpushed: 2, merged: false, upstream: { remote: 'origin', branch: 'feature/login' }, ...NO_COUNTS };
    const p = await uc.previewWorktreeDeletion(worktreeId);
    expect(p.ok && p.value).toMatchObject({ branch: 'feature/login', suggest: { deleteBranch: false, deleteRemoteBranch: false } });
  });

  it('removes sandbox, worktree and branches in one go when nothing is lost', async () => {
    const { uc, git, provider, projectId, worktreeId, events } = await withWorktree();
    git.inspection = { uncommitted: [], untracked: [], unpushed: 0, merged: true, upstream: { remote: 'origin', branch: 'feature/login' }, ...NO_COUNTS };
    const r = await uc.deleteWorktree(worktreeId, { deleteBranch: true, deleteRemoteBranch: true, discardChanges: false });
    expect(r.ok).toBe(true);
    expect(git.calls.slice(1)).toEqual([
      'remove /Users/dev/shop.worktrees/feature-login',
      'prune /Users/dev/shop',
      'branch -D feature/login',
      'push origin --delete feature/login',
    ]);
    expect([...provider.machines.values()].map((m) => m.ref.name)).toEqual(['hb-shop']);
    const view = await uc.getProject(projectId);
    expect(view.ok && view.value.worktrees.map((w) => w.branch)).toEqual([null]);
    expect(events.at(-1)?.type).toBe('WorktreeRemoved');
  });

  it('refuses to lose work unless confirmed, then forces', async () => {
    const { uc, git, worktreeId } = await withWorktree();
    git.inspection = { uncommitted: ['M a.ts'], untracked: [], unpushed: 1, merged: false, upstream: null, ...NO_COUNTS };
    const refused = await uc.deleteWorktree(worktreeId, { deleteBranch: true, deleteRemoteBranch: false, discardChanges: false });
    expect(!refused.ok && refused.error.message).toMatch(/1 uncommitted change\(s\), 1 commit\(s\) that exist only on this branch/);
    const forced = await uc.deleteWorktree(worktreeId, { deleteBranch: true, deleteRemoteBranch: false, discardChanges: true });
    expect(forced.ok).toBe(true);
    expect(git.calls).toContain('remove /Users/dev/shop.worktrees/feature-login --force');
    expect(git.calls).toContain('branch -D feature/login');
  });

  it('deletes a fresh branch that is not merged anywhere but has no commits of its own', async () => {
    const { uc, git, worktreeId } = await withWorktree();
    git.inspection = { uncommitted: [], untracked: [], unpushed: 0, merged: false, upstream: null, ...NO_COUNTS };
    const p = await uc.previewWorktreeDeletion(worktreeId);
    expect(p.ok && p.value.suggest.deleteBranch).toBe(true);
    const r = await uc.deleteWorktree(worktreeId, { deleteBranch: true, deleteRemoteBranch: false, discardChanges: false });
    expect(r.ok).toBe(true);
    expect(git.calls).toContain('branch -D feature/login');
  });

  it('keeps the branch when it gained commits of its own after the check', async () => {
    const { uc, git, worktreeId } = await withWorktree();
    git.inspection = { uncommitted: [], untracked: [], unpushed: 0, merged: false, upstream: null, ...NO_COUNTS };
    const origRemove = git.worktreeRemove.bind(git);
    git.worktreeRemove = async (...a) => {
      await origRemove(...a);
      git.inspection = { ...git.inspection, unpushed: 1 };
    };
    const r = await uc.deleteWorktree(worktreeId, { deleteBranch: true, deleteRemoteBranch: false, discardChanges: false });
    expect(!r.ok && r.error.message).toMatch(/1 commit\(s\) exist only on feature\/login/);
    expect(git.calls.some((c) => c.startsWith('branch -'))).toBe(false);
  });

  it('reports a git failure instead of an empty preview, and deletes only when forced', async () => {
    const { uc, git, worktreeId } = await withWorktree();
    git.failOnce.inspect = 'git status failed: fatal: bad index file';
    const p = await uc.previewWorktreeDeletion(worktreeId);
    expect(p.ok && p.value.inspectionError).toMatch(/bad index file/);
    git.failOnce.inspect = 'git status failed: fatal: bad index file';
    const refused = await uc.deleteWorktree(worktreeId, { deleteBranch: true, deleteRemoteBranch: false, discardChanges: false });
    expect(!refused.ok && refused.error.code).toBe('WorktreeDirty');
    expect(!refused.ok && refused.error.message).toMatch(/bad index file/);
    git.failOnce.inspect = 'git status failed: fatal: bad index file';
    const forced = await uc.deleteWorktree(worktreeId, { deleteBranch: true, deleteRemoteBranch: false, discardChanges: true });
    expect(forced.ok).toBe(true);
    expect(git.calls).toContain('branch -D feature/login');
  });

  it('is blocked while a command from the worktree waits for approval', async () => {
    const { uc, worktreeId, deps } = await withWorktree();
    await deps.runs.save({
      id: 'run_x', projectId: 'p', worktreeId, branch: 'feature/login', commandId: 'c', paletteId: 'p', paletteVersion: '1',
      args: {}, argv: [], cwd: '/', decision: 'pending', status: 'awaiting-approval', exitCode: null, stdout: '', stderr: '',
      truncated: false, error: null, startedAt: 'x', finishedAt: null, durationMs: null,
    });
    const r = await uc.deleteWorktree(worktreeId, { deleteBranch: false, deleteRemoteBranch: false, discardChanges: true });
    expect(!r.ok && r.error.code).toBe('WorktreeInUse');
  });

  it('a failed step leaves the worktree failed; deleting again finishes the job', async () => {
    const { uc, git, projectId, worktreeId } = await withWorktree();
    git.failOnce.deleteBranch = 'error: branch not fully merged';
    const first = await uc.deleteWorktree(worktreeId, { deleteBranch: true, deleteRemoteBranch: false, discardChanges: false });
    expect(!first.ok && first.error.message).toMatch(/git.branch-delete failed/);
    let view = await uc.getProject(projectId);
    expect(view.ok && view.value.worktrees.find((w) => w.id === worktreeId)?.state).toBe('failed');
    const second = await uc.deleteWorktree(worktreeId, { deleteBranch: true, deleteRemoteBranch: false, discardChanges: false });
    expect(second.ok).toBe(true);
    view = await uc.getProject(projectId);
    expect(view.ok && view.value.worktrees).toHaveLength(1);
  });

  it('never deletes the main folder this way, and project removal waits for branch worktrees', async () => {
    const { uc, projectId } = await withWorktree();
    const view = await uc.getProject(projectId);
    const main = view.ok ? view.value.worktrees.find((w) => w.isDefault) : undefined;
    const r = await uc.deleteWorktree(main?.id ?? '', { deleteBranch: false, deleteRemoteBranch: false, discardChanges: false });
    expect(!r.ok && r.error.code).toBe('WorktreeInUse');
    const removed = await uc.removeProject(projectId);
    expect(!removed.ok && removed.error.message).toMatch(/Delete the branch worktrees first/);
  });
});

describe('editor support', () => {
  it('finds the worktree for a folder (deepest match) with the Claude command', async () => {
    const { uc, folders, worktreeId } = await withWorktree();
    folders.folders['/Users/dev/shop.worktrees/feature-login/src'] = true;
    const r = await uc.findWorktreeByPath('/Users/dev/shop.worktrees/feature-login/src');
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.worktree.id).toBe(worktreeId);
    expect(r.value.guestCwd).toBe('/workspace/src');
    expect(r.value.sandboxStatus).toBe('running');
    expect(r.value.claudeArgv).toEqual(['attach', r.value.worktree.sandbox?.ref.name, '/workspace/src', 'dev', '/usr/local/bin/hostbridge-claude']);
  });

  it('starts a stopped sandbox and proves isolation again', async () => {
    const { uc, provider, worktreeId } = await withWorktree();
    const machine = [...provider.machines.values()].find((m) => m.ref.name.includes('feature'));
    if (machine) machine.running = false;
    const r = await uc.startSandbox(worktreeId);
    expect(r.ok && r.value.sandbox?.isolation?.ok).toBe(true);
    expect(machine?.running).toBe(true);
  });

  it('stops a sandbox and says so, so its agent link is released', async () => {
    const { uc, provider, worktreeId, events } = await withWorktree();
    const machine = [...provider.machines.values()].find((m) => m.ref.name.includes('feature'));
    const r = await uc.stopSandbox(worktreeId);
    expect(r.ok).toBe(true);
    expect(machine?.running).toBe(false);
    expect(events.find((e) => e.type === 'SandboxStopped')).toMatchObject({ worktreeId });
    expect(events.at(-1)).toMatchObject({ type: 'SandboxStateChanged', change: 'stopped' });
  });

  it('reconcile reports orphans without changing anything', async () => {
    const { uc, provider, git } = await withWorktree();
    await provider.create({ name: 'hb-forgotten', image: 'ubuntu', mounts: [], isolateNetwork: true });
    git.repos.get('/Users/dev/shop')?.worktrees.set('/Users/dev/shop.worktrees/manual', 'manual');
    const findings = await uc.reconcile();
    expect(findings.map((f) => f.kind).sort()).toEqual(['sandbox-orphan', 'worktree-orphan']);
    expect(provider.machines.size).toBe(3);
  });
});

describe('helpers', () => {
  it('worktreeFolder', () => {
    expect(worktreeFolder('/Users/dev/shop', 'feature/login')).toBe('/Users/dev/shop.worktrees/feature-login');
  });
  it('branchNameProblem accepts normal names', () => {
    expect(branchNameProblem('feature/JIRA-123_login.v2')).toBeNull();
  });
  it('probe allows the extra .git mount, even under /Users', () => {
    const out = ['probe=v1', 'mount=/workspace', 'mount=/Users/dev/shop/.git', 'users=present', 'mntmac=empty', 'maccmd=absent', 'sshagent=absent', 'workspace=dir', 'end=v1'].join('\n');
    expect(parseIsolationProbe(out, { workspace: '/workspace', hostMounts: ['/workspace', '/Users/dev/shop/.git'] }, 'now').ok).toBe(true);
    expect(parseIsolationProbe(out, { workspace: '/workspace', hostMounts: ['/workspace'] }, 'now').ok).toBe(false);
  });
});
