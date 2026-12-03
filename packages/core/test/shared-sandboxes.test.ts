import { describe, expect, it } from 'vitest';
import type { GitState } from '../src/domain/git-state';
import type { Sandbox } from '../src/domain/sandbox';
import type { Worktree } from '../src/domain/worktree';
import { releaseSandbox } from '../src/usecases/shared';
import { harness } from './harness';

const GIT: GitState = { checkedAt: '2026-01-01T00:00:00.000Z', head: 'a'.repeat(40), otherBranch: null, upstream: true, ahead: 1, behind: 0, unpushed: 1, changed: 0, untracked: 0, merged: false };

const sandbox = (over: Partial<Sandbox> = {}): Sandbox => ({
  id: 'sbx_1',
  projectId: 'prj_1',
  mode: 'isolated',
  keep: false,
  ref: { providerId: 'fake', id: 'm1', name: 'hb-shop' },
  guestUser: 'dev',
  isolation: null,
  state: 'ready',
  lastError: null,
  customized: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  ...over,
});
const worktree = (id: string, over: Partial<Worktree> = {}): Worktree => ({
  id,
  projectId: 'prj_1',
  branch: id,
  isDefault: false,
  mode: 'isolated',
  hostPath: null,
  gitCommonDir: null,
  baseBranch: null,
  sandboxId: 'sbx_1',
  guestPath: '/workspace',
  git: null,
  state: 'ready',
  completedSteps: [],
  lastError: null,
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

describe('worktree git state', () => {
  it('is written by update only: saving a worktree never undoes it', async () => {
    const { deps } = harness();
    await deps.worktrees.save(worktree('wt_a'));
    await deps.worktrees.update('wt_a', { git: GIT });
    await deps.worktrees.save({ ...worktree('wt_a'), state: 'failed', git: null });
    expect(await deps.worktrees.get('wt_a')).toMatchObject({ state: 'failed', git: GIT });
  });

  it('lists the worktrees of one sandbox', async () => {
    const { deps } = harness();
    await deps.worktrees.save(worktree('wt_a'));
    await deps.worktrees.save(worktree('wt_b'));
    await deps.worktrees.save(worktree('wt_c', { sandboxId: 'sbx_2' }));
    expect((await deps.worktrees.listBySandbox('sbx_1')).map((w) => w.id).sort()).toEqual(['wt_a', 'wt_b']);
  });
});

describe('releasing a sandbox when its worktree goes', () => {
  async function setup(keep: boolean, extra: string[]) {
    const h = harness();
    await h.deps.sandboxes.save(sandbox({ keep }));
    await h.deps.worktrees.save(worktree('wt_a'));
    for (const id of extra) await h.deps.worktrees.save(worktree(id));
    return h;
  }

  it('removes the sandbox with its last worktree', async () => {
    const { deps } = await setup(false, []);
    await releaseSandbox(deps, { id: 'wt_a', sandboxId: 'sbx_1' });
    expect(await deps.sandboxes.get('sbx_1')).toBeNull();
  });

  it('keeps it while another worktree still lives in it', async () => {
    const { deps } = await setup(false, ['wt_b']);
    await releaseSandbox(deps, { id: 'wt_a', sandboxId: 'sbx_1' });
    expect(await deps.sandboxes.get('sbx_1')).not.toBeNull();
    await releaseSandbox(deps, { id: 'wt_b', sandboxId: 'sbx_1' }); // still wt_a's record exists
    expect(await deps.sandboxes.get('sbx_1')).not.toBeNull();
  });

  it('keeps a sandbox marked keep, even without worktrees', async () => {
    const { deps } = await setup(true, []);
    await releaseSandbox(deps, { id: 'wt_a', sandboxId: 'sbx_1' });
    expect(await deps.sandboxes.get('sbx_1')).not.toBeNull();
  });

  it('does nothing for a worktree that never got a sandbox', async () => {
    const { deps } = await setup(false, []);
    await expect(releaseSandbox(deps, { id: 'wt_x', sandboxId: null })).resolves.toBeUndefined();
    expect(await deps.sandboxes.get('sbx_1')).not.toBeNull();
  });
});
