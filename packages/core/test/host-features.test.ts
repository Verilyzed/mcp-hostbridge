import { describe, expect, it } from 'vitest';
import { FEATURE_TOOL_NAMES, parseGitHubRemote, RESERVED_TOOL_NAMES } from '../src';
import { createHostFeatures } from '../src/features/registry';
import { harness } from './harness';

async function project() {
  const h = harness();
  h.git.addRepo('/Users/dev/shop', ['main', 'develop']);
  const added = await h.uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
  await h.tasks.idle();
  if (!added.ok) throw new Error(added.error.message);
  const main = added.value.worktrees[0]?.id ?? '';
  return { ...h, projectId: added.value.id, mainId: main };
}

async function mounted(branch = 'feature/x') {
  const h = await project();
  const created = await h.uc.createWorktree(h.projectId, branch);
  if (!created.ok) throw new Error(created.error.message);
  await h.tasks.idle();
  return { ...h, worktreeId: created.value.id, agent: { projectId: h.projectId, worktreeId: created.value.id } };
}

/** Starts an agent call, approves its pending approval, returns the result. */
async function approved<T>(h: Awaited<ReturnType<typeof project>>, call: Promise<T>): Promise<T> {
  for (let i = 0; i < 20 && (await h.uc.listPendingApprovals()).length === 0; i++) await new Promise((r) => setTimeout(r, 0));
  const [approval] = await h.uc.listPendingApprovals();
  await h.uc.decideApproval(approval?.id ?? '', true, null);
  return call;
}

describe('host feature registry', () => {
  it('reserves exactly the tool names the features register', () => {
    const names = createHostFeatures(harness().deps).flatMap((f) => f.tools.map((t) => t.name));
    expect([...names].sort()).toEqual([...FEATURE_TOOL_NAMES].sort());
    for (const n of names) expect(RESERVED_TOOL_NAMES).toContain(n);
  });
});

describe('Git feature in mounted worktrees', () => {
  it('pushes the worktree branch as itself, tracking it, from the user without approval', async () => {
    const { uc, git, worktreeId } = await mounted();
    const r = await uc.runFeatureTool(worktreeId, 'git_push', {});
    expect(r.ok).toBe(true);
    expect(git.calls).toContain('push origin refs/heads/feature/x:feature/x -u');
    const runs = await uc.listRuns((await uc.listProjects())[0]?.id ?? '');
    expect(runs[0]).toMatchObject({ commandId: 'git_push', paletteId: 'feature:git', decision: 'user', exitCode: 0 });
  });

  it('asks before an agent push, unless the project set it to auto', async () => {
    const h = await mounted();
    const pushing = h.uc.callFeatureTool(h.agent, 'git_push', {});
    const r = await approved(h, pushing);
    expect(r.ok).toBe(true);

    expect((await h.uc.setFeatureSettings(h.projectId, { approvals: { git_push: 'auto' } })).ok).toBe(true);
    const auto = await h.uc.callFeatureTool(h.agent, 'git_push', {});
    expect(auto.ok).toBe(true);
    expect(await h.uc.listPendingApprovals()).toEqual([]);
  });

  it('gives the main folder git_fetch only', async () => {
    const h = await project();
    const tools = (await h.uc.listAgentFeatureTools({ projectId: h.projectId, worktreeId: h.mainId })).map((t) => t.name);
    expect(tools).toEqual(['git_fetch']);
    const push = await h.uc.runFeatureTool(h.mainId, 'git_push', {});
    expect(!push.ok && push.error.message).toMatch(/main folder/);
  });

  it('a feature turned off disappears from the tool list and refuses calls', async () => {
    const h = await mounted();
    await h.uc.setFeatureSettings(h.projectId, { enabled: { git: false } });
    const tools = (await h.uc.listAgentFeatureTools(h.agent)).map((t) => t.name);
    expect(tools).not.toContain('git_push');
    const r = await h.uc.callFeatureTool(h.agent, 'git_fetch', {});
    expect(!r.ok && r.error).toMatchObject({ code: 'FeatureUnavailable', featureId: 'git' });
  });

  it('refuses unknown settings and bad input', async () => {
    const h = await mounted();
    expect((await h.uc.setFeatureSettings(h.projectId, { enabled: { docker: true } })).ok).toBe(false);
    expect((await h.uc.setFeatureSettings(h.projectId, { approvals: { git_push: 'never' } })).ok).toBe(false);
    const r = await h.uc.runFeatureTool(h.worktreeId, 'git_fetch', { remote: 'evil' });
    expect(!r.ok && r.error.code).toBe('InvalidArguments');
  });

  it('describes tools with JSON schemas generated from their input', async () => {
    const h = await mounted();
    const create = (await h.uc.listAgentFeatureTools(h.agent)).find((t) => t.name === 'pr_create');
    expect(create?.inputSchema).toMatchObject({ type: 'object', required: ['title'], additionalProperties: false });
    expect(create?.inputSchema).not.toHaveProperty('$schema');
  });
});

describe('Pull requests feature', () => {
  const pushed = (h: Awaited<ReturnType<typeof mounted>>) => h.git.remoteBranches.push({ remote: 'origin', branch: 'feature/x' });

  it('opens a draft pull request for the pushed branch into its base, after approval', async () => {
    const h = await mounted();
    pushed(h);
    const creating = h.uc.callFeatureTool(h.agent, 'pr_create', { title: 'Login', body: 'Adds login' });
    for (let i = 0; i < 20 && (await h.uc.listPendingApprovals()).length === 0; i++) await new Promise((r) => setTimeout(r, 0));
    const [approval] = await h.uc.listPendingApprovals();
    expect(approval?.argv).toEqual(['gh', 'pr', 'create', '--repo', 'acme/shop', '--head', 'feature/x', '--base', 'develop', '--title', 'Login', '--draft']);
    expect(approval?.description).toContain('Adds login');
    await h.uc.decideApproval(approval?.id ?? '', true, null);
    const r = await creating;
    expect(r.ok && r.value).toMatchObject({ created: true, pullRequest: { number: 1, draft: true, base: 'develop', head: 'feature/x' } });

    // Again: the open one comes back, nothing new is created.
    await h.uc.setFeatureSettings(h.projectId, { approvals: { pr_create: 'auto' } });
    const again = await h.uc.callFeatureTool(h.agent, 'pr_create', { title: 'Login 2' });
    expect(again.ok && again.value).toMatchObject({ created: false, pullRequest: { number: 1 } });
    expect(h.pullRequests.calls.filter((c) => c.startsWith('create'))).toHaveLength(1);
  });

  it('needs the branch on origin first', async () => {
    const h = await mounted();
    await h.uc.setFeatureSettings(h.projectId, { approvals: { pr_create: 'auto' } });
    const r = await h.uc.callFeatureTool(h.agent, 'pr_create', { title: 'x' });
    expect(!r.ok && r.error.message).toMatch(/git_push first/);
  });

  it('views, lists checks and comments only on its own branch', async () => {
    const h = await mounted();
    pushed(h);
    expect((await h.uc.callFeatureTool(h.agent, 'pr_view', {})).ok).toBe(false);
    await h.uc.runFeatureTool(h.worktreeId, 'pr_create', { title: 'Login', draft: false });
    await h.pullRequests.create({ host: 'github.com', owner: 'acme', name: 'shop' }, { head: 'other', base: 'main', title: 'Other', body: '', draft: false });
    h.pullRequests.checksOf.set(1, [{ name: 'test', bucket: 'fail', state: 'FAILURE', link: 'https://ci/1' }]);

    const view = await h.uc.callFeatureTool(h.agent, 'pr_view', {});
    expect(view.ok && view.value).toMatchObject({ number: 1, head: 'feature/x', state: 'open' });
    const checks = await h.uc.callFeatureTool(h.agent, 'pr_checks', {});
    expect(checks.ok && checks.value).toEqual({ pullRequest: 1, checks: [{ name: 'test', bucket: 'fail', state: 'FAILURE', link: 'https://ci/1' }] });
    await approved(h, h.uc.callFeatureTool(h.agent, 'pr_comment', { body: 'Fixed the test' }));
    expect(h.pullRequests.calls).toContain('comment #1: Fixed the test');
    const pr = await h.uc.worktreePullRequest(h.worktreeId);
    expect(pr.ok && pr.value?.number).toBe(1);
  });

  it('is unavailable for a repository that is not on GitHub, and says why', async () => {
    const h = await mounted();
    h.git.remoteUrlValue = 'https://gitlab.example.com/acme/shop.git';
    const r = await h.uc.callFeatureTool(h.agent, 'pr_view', {});
    expect(!r.ok && r.error).toMatchObject({ code: 'FeatureUnavailable', featureId: 'pull-requests' });
    const features = await h.uc.listFeatures(h.projectId);
    const pr = features.ok ? features.value.find((f) => f.id === 'pull-requests') : undefined;
    expect(pr?.health).toMatchObject({ ok: false });
    expect(pr?.health?.detail).toMatch(/not a repository on github\.com/);
  });

  it('reports the gh login in the panel', async () => {
    const h = await mounted();
    h.pullRequests.healthValue = { ok: false, detail: 'Not logged in to github.com: run gh auth login' };
    const features = await h.uc.listFeatures(h.projectId);
    expect(features.ok && features.value.map((f) => [f.id, f.enabled, f.health?.ok ?? null])).toEqual([
      ['git', true, null],
      ['pull-requests', true, false],
    ]);
  });
});

describe('parseGitHubRemote', () => {
  const hosts = ['github.com', 'github.acme.com'];
  it.each([
    ['https://github.com/acme/shop.git', { host: 'github.com', owner: 'acme', name: 'shop' }],
    ['https://github.com/acme/shop', { host: 'github.com', owner: 'acme', name: 'shop' }],
    ['git@github.com:acme/shop.git', { host: 'github.com', owner: 'acme', name: 'shop' }],
    ['ssh://git@github.acme.com:2222/team/app.git', { host: 'github.acme.com', owner: 'team', name: 'app' }],
    ['https://token@GitHub.com/acme/shop.git', { host: 'github.com', owner: 'acme', name: 'shop' }],
  ])('%s', (url, repo) => expect(parseGitHubRemote(url, hosts)).toEqual(repo));
  it.each(['https://gitlab.com/acme/shop.git', 'https://github.com/acme', 'https://github.com/acme/shop/extra', 'git@github.com:../x.git', '/tmp/origin.git'])(
    'rejects %s',
    (url) => expect(parseGitHubRemote(url, hosts)).toBeNull(),
  );
});

describe('retired palettes', () => {
  it('ignores an installed git-host and tells the user to uninstall it', async () => {
    const h = await mounted();
    const p = await h.deps.projects.get(h.projectId);
    if (!p) throw new Error('no project');
    await h.deps.projects.save({ ...p, config: { ...p.config, palettes: [{ id: 'git-host', version: '1.1.0' }] } });
    const list = await h.uc.listProjectCommands(h.projectId);
    expect(list.ok && list.value.commands).toEqual([]);
    expect(list.ok && list.value.problems.join(' ')).toMatch(/git-host is retired.*Uninstall/);
  });
});
