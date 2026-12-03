import { describe, expect, it } from 'vitest';
import { parseSandboxGitStatus, seedArgv } from '../src';
import { harness } from './harness';

const HEAD = 'a'.repeat(40);

/** What `hb-git-status` prints in a seeded sandbox with one commit on the branch. */
const statusOut = (head = HEAD, extra: string[] = []) =>
  // The parser keeps a key's first value, so the test's lines come first and win.
  ['status=v1', ...sandboxExtra.lines, ...extra, 'workspace=ok', 'current=feature/iso', `head=${head}`, 'unpushed=1', 'merged=no', 'end=v1'].join('\n');
/** Other work in the sandbox; a test may change it. */
const sandboxExtra = { lines: ['otherunpushed=0', 'stashes=0'] };

/** What the sandbox claims as its branch head (it may lie). */
const sandboxHead = { sha: HEAD };

async function project(defaultMode?: 'mounted' | 'isolated') {
  sandboxHead.sha = HEAD;
  sandboxExtra.lines = ['otherunpushed=0', 'stashes=0'];
  const h = harness({
    provider: {
      onScript: ({ name }) => (name === 'hb-git-status' ? { exitCode: 0, stdout: statusOut(sandboxHead.sha), stderr: '' } : undefined),
    },
  });
  h.git.addRepo('/Users/dev/shop', ['main', 'existing']);
  const added = await h.uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
  await h.tasks.idle();
  if (!added.ok) throw new Error(added.error.message);
  if (defaultMode) await h.uc.setDefaultMode(added.value.id, defaultMode);
  return { ...h, projectId: added.value.id };
}

async function isolated(branch = 'feature/iso') {
  const h = await project();
  const created = await h.uc.createWorktree(h.projectId, branch, undefined, 'isolated');
  if (!created.ok) throw new Error(created.error.message);
  await h.tasks.idle();
  return { ...h, worktreeId: created.value.id, agent: { projectId: h.projectId, worktreeId: created.value.id } };
}

describe('isolated worktrees', () => {
  it('get a sandbox with no mounts, no host folder, and a clone seeded from a bundle', async () => {
    const { uc, git, provider, projectId, worktreeId, tempFiles } = await isolated();
    const view = await uc.getProject(projectId);
    const wt = view.ok ? view.value.worktrees.find((w) => w.id === worktreeId) : undefined;
    expect(wt).toMatchObject({ mode: 'isolated', hostPath: null, gitCommonDir: null, state: 'ready' });
    expect(wt?.completedSteps).toEqual(['sandbox.create', 'sandbox.start', 'sandbox.verify', 'sandbox.bootstrap', 'workspace.seed']);
    expect(git.calls.some((c) => c.startsWith('add '))).toBe(false);
    expect(git.calls).toContain('fetch origin');
    expect([...provider.machines.values()].find((m) => m.ref.name === wt?.sandbox?.ref.name)?.mounts).toEqual([]);
    const scripts = provider.scripts.map((s) => `${s.name}:${s.user}`);
    expect(scripts).toEqual(expect.arrayContaining(['hb-workspace-prepare:root', 'hb-git-seed:dev']));
    expect(wt?.git).toMatchObject({ head: HEAD, unpushed: 1, upstream: false });
    expect(tempFiles.open.size).toBe(0); // bundles are always cleaned up
  });

  it('may use a branch that is checked out in the main folder (no host folder involved)', async () => {
    const h = await project();
    const r = await h.uc.createWorktree(h.projectId, 'main', undefined, 'isolated');
    expect(r.ok).toBe(true);
    const mounted = await h.uc.createWorktree(h.projectId, 'existing');
    expect(mounted.ok).toBe(true);
    const clash = await h.uc.createWorktree(h.projectId, 'existing', undefined, 'isolated');
    expect(!clash.ok && clash.error.message).toMatch(/already exists/);
  });

  it('use the project default mode unless one is given, and reject unknown modes', async () => {
    const h = await project('isolated');
    const r = await h.uc.createWorktree(h.projectId, 'feature/a');
    expect(r.ok && r.value.mode).toBe('isolated');
    const m = await h.uc.createWorktree(h.projectId, 'feature/b', undefined, 'mounted');
    expect(m.ok && m.value.mode).toBe('mounted');
    const bad = await h.uc.createWorktree(h.projectId, 'feature/c', undefined, 'docker');
    expect(!bad.ok && bad.error.code).toBe('InvalidArguments');
    expect((await h.uc.setDefaultMode(h.projectId, 'shared')).ok).toBe(false);
  });

  it('get no host commands, and the MCP config says so', async () => {
    const { uc, agent } = await isolated();
    expect(await uc.listAgentCommands(agent)).toEqual([]);
    const run = await uc.runCommand(agent, 'flutter_build', {});
    expect(!run.ok && run.error).toMatchObject({ code: 'CommandNotAllowed' });
    const req = await uc.requestCommand(agent, { id: 'x', description: 'x', reason: 'x', exec: ['true'] });
    expect(!req.ok && req.error.code).toBe('CommandNotAllowed');
    const config = await uc.agentProjectConfig(agent);
    expect(config.ok && config.value).toMatchObject({ mode: 'isolated', commandTools: false, commands: [] });
  });

  it('push only after the user approves; a denied push pushes nothing', async () => {
    const { uc, git, agent } = await isolated();
    const pushing = uc.callFeatureTool(agent, 'git_push', {});
    await new Promise((r) => setTimeout(r, 0));
    const [approval] = await uc.listPendingApprovals();
    expect(approval).toMatchObject({ commandId: 'git_push', worktreeId: agent.worktreeId });
    await uc.decideApproval(approval?.id ?? '', false, 'not yet');
    const r = await pushing;
    expect(!r.ok && r.error.code).toBe('ApprovalDenied');
    expect(git.calls.filter((c) => c.startsWith('push '))).toEqual([]);
  });

  it('push from the user brings the sandbox commits in as a hidden ref and pushes them as the same branch', async () => {
    const { uc, git, worktreeId } = await isolated();
    const r = await uc.runFeatureTool(worktreeId, 'git_push', {});
    if (!r.ok) throw new Error(r.error.message);
    expect(git.calls).toEqual(
      expect.arrayContaining([`fetch-bundle refs/heads/feature/iso -> refs/hostbridge/${worktreeId}/head`, `push origin ${git.bundleHead.slice(0, 7)}:feature/iso`]),
    );
  });

  it('push a reported head as is only when the sandbox was given that commit', async () => {
    const { uc, git, worktreeId } = await isolated();
    git.remoteBranches.push({ remote: 'origin', branch: 'develop' });
    sandboxHead.sha = (await git.listRefs('', 'refs/remotes/')).find((r) => r.ref === 'refs/remotes/origin/develop')?.sha ?? '';
    const r = await uc.runFeatureTool(worktreeId, 'git_push', {});
    if (!r.ok) throw new Error(r.error.message);
    expect(git.calls).toContain(`push origin ${sandboxHead.sha.slice(0, 7)}:feature/iso`);
    expect(git.calls.some((c) => c.startsWith('fetch-bundle'))).toBe(false);
  });

  it('never push a host-only commit the sandbox only claims to have', async () => {
    const { uc, git, worktreeId } = await isolated();
    const secret = 'e'.repeat(40); // e.g. a commit on another local branch of the user's
    git.commits.add(secret);
    sandboxHead.sha = secret;
    git.bundleBases = [secret]; // a hand-made bundle that builds on it
    const r = await uc.runFeatureTool(worktreeId, 'git_push', {});
    expect(!r.ok && r.error.message).toMatch(/never given/);
    expect(git.calls.filter((c) => c.startsWith('push '))).toEqual([]);
  });

  it('report a push that reached the remote as done, even when updating the sandbox afterwards fails', async () => {
    const { uc, git, worktreeId, agent } = await isolated();
    git.remoteBranches.push({ remote: 'origin', branch: 'develop' }); // something to sync afterwards
    git.bundleHead = HEAD;
    const failing = () => Promise.reject(new Error('sandbox went away'));
    const real = git.createBundle.bind(git);
    let pushed = false;
    git.createBundle = async (...args) => (pushed ? failing() : real(...args));
    const realPush = git.pushRef.bind(git);
    git.pushRef = async (...args) => {
      pushed = true;
      return realPush(...args);
    };
    const r = await uc.runFeatureTool(worktreeId, 'git_push', {});
    expect(r.ok && r.value).toMatchObject({ branch: 'feature/iso', warning: expect.stringMatching(/sandbox went away/) });
    const runs = await uc.listRuns(agent.projectId);
    expect(runs.find((x) => x.commandId === 'git_push')).toMatchObject({ exitCode: 0 });
  });

  it('refuse to promise anything on delete when the sandbox cannot count its other work', async () => {
    const { uc, worktreeId } = await isolated();
    sandboxExtra.lines = [];
    const preview = await uc.previewWorktreeDeletion(worktreeId);
    expect(preview.ok && preview.value.inspectionError).toMatch(/could not be counted/);
    sandboxExtra.lines = ['otherunpushed=2', 'stashes=0'];
    const refused = await uc.deleteWorktree(worktreeId, { deleteBranch: false, deleteRemoteBranch: false, discardChanges: false });
    expect(!refused.ok && refused.error.message).toMatch(/2 commit\(s\) on other branches in the sandbox/);
  });

  it('never pre-tick deleting the remote branch on the sandbox’s word that it is merged', async () => {
    const { uc, worktreeId } = await isolated();
    sandboxExtra.lines = ['otherunpushed=0', 'stashes=0', 'upstream=origin/feature/iso', 'merged=yes'];
    const preview = await uc.previewWorktreeDeletion(worktreeId);
    expect(preview.ok && preview.value.inspection).toMatchObject({ merged: true, upstream: { remote: 'origin' } });
    expect(preview.ok && preview.value.suggest.deleteRemoteBranch).toBe(false);
  });

  it('answer a git refresh without a sandbox record with an error, not a crash', async () => {
    const { uc, deps, worktreeId } = await isolated();
    const sandbox = await deps.sandboxes.get((await deps.worktrees.get(worktreeId))?.sandboxId ?? '');
    await deps.sandboxes.delete(sandbox?.id ?? '');
    const r = await uc.refreshWorktreeGit(worktreeId);
    expect(!r.ok && r.error.code).toBe('SandboxNotRunning');
  });

  it('keep a fresh isolation report when the git state is saved (and the other way round)', async () => {
    const { deps, worktreeId } = await isolated();
    const wt = await deps.worktrees.get(worktreeId);
    const sandbox = await deps.sandboxes.get(wt?.sandboxId ?? '');
    if (!sandbox?.isolation || !wt?.git) throw new Error('expected both');
    const failed = { ...sandbox.isolation, ok: false };
    await deps.sandboxes.update(sandbox.id, { isolation: failed });
    await deps.worktrees.update(worktreeId, { git: { ...wt.git, ahead: 5 } });
    expect(await deps.sandboxes.get(sandbox.id)).toMatchObject({ isolation: { ok: false } });
    expect(await deps.worktrees.get(worktreeId)).toMatchObject({ git: { ahead: 5 } });
  });

  it('report a rejected push so the agent can fetch and rebase', async () => {
    const { uc, git, agent } = await isolated();
    git.pushOutcome = { ok: false, rejected: 'non-fast-forward', message: '! [rejected] (fetch first)' };
    const pushing = uc.callFeatureTool(agent, 'git_push', {});
    await new Promise((r) => setTimeout(r, 0));
    const [approval] = await uc.listPendingApprovals();
    await uc.decideApproval(approval?.id ?? '', true, null);
    const r = await pushing;
    expect(!r.ok && r.error).toMatchObject({ code: 'PushRejected', reason: 'non-fast-forward' });
  });

  it('need a running sandbox for git (the clone lives there)', async () => {
    const iso = await isolated();
    await iso.uc.stopSandbox(iso.worktreeId);
    const stopped = await iso.uc.runFeatureTool(iso.worktreeId, 'git_push', {});
    expect(!stopped.ok && stopped.error.code).toBe('SandboxNotRunning');
  });

  it('check the sandbox before deleting: a stopped one needs the discard tick', async () => {
    const { uc, worktreeId, git } = await isolated();
    const running = await uc.previewWorktreeDeletion(worktreeId);
    expect(running.ok && running.value).toMatchObject({ inspectionError: null, inspection: { unpushed: 1 }, suggest: { deleteBranch: false } });

    await uc.stopSandbox(worktreeId);
    const stopped = await uc.previewWorktreeDeletion(worktreeId);
    expect(stopped.ok && stopped.value.inspectionError).toMatch(/stopped/);
    const refused = await uc.deleteWorktree(worktreeId, { deleteBranch: true, deleteRemoteBranch: false, discardChanges: false });
    expect(!refused.ok && refused.error.code).toBe('WorktreeDirty');
    const ok = await uc.deleteWorktree(worktreeId, { deleteBranch: true, deleteRemoteBranch: false, discardChanges: true });
    expect(ok.ok).toBe(true);
    // No host worktree or branch was touched; only HostBridge's own refs.
    expect(git.calls.filter((c) => /^(remove|prune|branch)/.test(c))).toEqual([]);
    expect(git.calls).toContain(`delete-refs refs/hostbridge/${worktreeId}/`);
  });
});

describe('in-sandbox git scripts', () => {
  it('parse status strictly and fail closed', () => {
    expect(parseSandboxGitStatus('')).toBeNull();
    expect(parseSandboxGitStatus('status=v1\nworkspace=ok')).toBeNull();
    const s = parseSandboxGitStatus(
      statusOut(HEAD, [
        'upstream=origin/feature/iso',
        'ahead=2',
        'behind=1',
        'file= M src/a.ts',
        'file=?? notes.txt',
        `ref=${HEAD} refs/remotes/origin/main`,
        `ref=${HEAD} refs/tags/v1.0`,
        'ref=zzz refs/remotes/origin/bad',
        `ref=${HEAD} refs/remotes/origin/HEAD`,
        `ref=${HEAD} refs/heads/sneaky`,
        `ref=${HEAD} refs/tags/../../heads/x`,
        'ahead=99',
      ]),
    );
    expect(s).toMatchObject({ head: HEAD, upstream: true, ahead: 2, behind: 1, uncommitted: ['M src/a.ts'], untracked: ['notes.txt'] });
    expect(s?.refs).toEqual([
      { ref: 'refs/remotes/origin/main', sha: HEAD },
      { ref: 'refs/tags/v1.0', sha: HEAD },
    ]);
    expect(parseSandboxGitStatus(statusOut('not-a-sha'))?.head).toBeNull();
  });

  it('pass every value as data', () => {
    const argv = seedArgv('/workspace', 'feature/x', { how: 'new', ref: 'refs/remotes/origin/develop' }, { name: '$(rm -rf /)', email: 'e' });
    expect(argv.slice(0, 2)).toEqual(['/bin/sh', '-c']);
    expect(argv[2]).not.toContain('rm -rf');
    expect(argv.slice(3)).toEqual(['hb-git-seed', '/workspace', 'feature/x', 'new', 'refs/remotes/origin/develop', '$(rm -rf /)', 'e']);
  });
});
