import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type GitFixture, gitFixture } from './git-fixture';

/**
 * Two isolated worktrees in one sandbox, with real git: one clone, a
 * `git worktree` per branch, each seen and removed on its own.
 */
let f: GitFixture;
let projectId: string;
let first: string;
let second: string;
let sandboxId: string;

beforeAll(async () => {
  f = await gitFixture();
  projectId = f.projectId;
});
afterAll(() => f?.ctx.cleanup());

const create = async (branch: string, joinSandbox?: string) => {
  const r = await f.ctx.uc.createWorktree(projectId, branch, undefined, 'isolated', joinSandbox);
  if (!r.ok) throw new Error(r.error.message);
  await f.ctx.tasks.idle();
  return r.value.id;
};

describe('two isolated worktrees in one sandbox (real git, fake sandbox)', () => {
  it('a second worktree joins the sandbox: no second machine, no second bootstrap', async () => {
    first = await create('feature/one');
    const a = await f.ctx.deps.worktrees.get(first);
    sandboxId = a?.sandboxId ?? '';
    const bootstraps = () => f.ctx.provider.scripts.filter((s) => s.name === 'hb-bootstrap').length;
    const before = bootstraps();
    const machines = f.ctx.provider.machines.size;

    second = await create('feature/two', sandboxId);
    const b = await f.ctx.deps.worktrees.get(second);
    expect(b).toMatchObject({ state: 'ready', lastError: null, sandboxId, guestPath: '/workspace/feature-two' });
    expect(a).toMatchObject({ guestPath: '/workspace/feature-one' });
    expect(f.ctx.provider.machines.size).toBe(machines);
    expect(bootstraps()).toBe(before);
    expect((await f.ctx.deps.worktrees.listBySandbox(sandboxId)).map((w) => w.id).sort()).toEqual([first, second].sort());
  });

  it('keeps one clone and a folder per branch, each on its own branch', async () => {
    const one = await f.workspace(first);
    const two = await f.workspace(second);
    expect(one).not.toBe(two);
    expect(f.git(one, 'symbolic-ref', '--short', 'HEAD')).toBe('feature/one');
    expect(f.git(two, 'symbolic-ref', '--short', 'HEAD')).toBe('feature/two');
    // One object store: the worktrees are linked to the same clone.
    expect(f.git(one, 'rev-parse', '--git-common-dir')).toBe(f.git(two, 'rev-parse', '--git-common-dir'));
    expect(existsSync(join(one, 'dev.txt')) && existsSync(join(two, 'dev.txt'))).toBe(true);
    expect(f.git(two, 'config', 'remote.origin.url')).toBe('hostbridge://origin');
  });

  it("reads each worktree's git state from its own folder", async () => {
    const head = f.commit(await f.workspace(second), 'two.txt');
    const refreshed = await f.ctx.uc.refreshWorktreeGit(second);
    expect(refreshed.ok && refreshed.value).toMatchObject({ head, unpushed: 1, changed: 0 });
    const other = await f.ctx.uc.refreshWorktreeGit(first);
    expect(other.ok && other.value).toMatchObject({ unpushed: 0, changed: 0 });
    expect(other.ok && other.value?.head).not.toBe(head);
  });

  it('refuses a clashing folder, another project, and a mounted worktree in an isolated sandbox', async () => {
    const clash = await f.ctx.uc.createWorktree(projectId, 'feature-one', undefined, 'isolated', sandboxId);
    expect(!clash.ok && clash.error.code).toBe('InvalidArguments');
    const unknown = await f.ctx.uc.createWorktree(projectId, 'feature/three', undefined, 'isolated', 'sbx_nope');
    expect(!unknown.ok && unknown.error.code).toBe('InvalidArguments');
    const wrongMode = await f.ctx.uc.createWorktree(projectId, 'feature/three', undefined, 'mounted', sandboxId);
    expect(!wrongMode.ok && wrongMode.error.code).toBe('InvalidArguments');
  });

  it('deleting one worktree leaves the other and the sandbox; the last one takes the sandbox with it', async () => {
    const two = await f.workspace(second);
    const discard = { deleteBranch: false, deleteRemoteBranch: false, discardChanges: true };
    // Its own unpushed commit is reported; the other worktree's branch is not "lost" with it.
    const preview = await f.ctx.uc.previewWorktreeDeletion(second);
    expect(preview.ok && preview.value.inspection).toMatchObject({ unpushed: 1, sandboxOnly: null });

    const removed = await f.ctx.uc.deleteWorktree(second, discard);
    if (!removed.ok) throw new Error(removed.error.message);
    expect(existsSync(two)).toBe(false);
    expect(await f.ctx.deps.worktrees.get(second)).toBeNull();
    expect(await f.ctx.deps.sandboxes.get(sandboxId)).not.toBeNull();
    expect(existsSync(await f.workspace(first))).toBe(true);
    expect(f.git(await f.workspace(first), 'worktree', 'list', '--porcelain')).not.toContain('feature-two');

    const machine = (await f.ctx.deps.sandboxes.get(sandboxId))?.ref.id ?? '';
    expect(f.ctx.provider.machines.has(machine)).toBe(true);
    const last = await f.ctx.uc.deleteWorktree(first, discard);
    if (!last.ok) throw new Error(last.error.message);
    expect(await f.ctx.deps.sandboxes.get(sandboxId)).toBeNull();
    expect(f.ctx.provider.machines.has(machine)).toBe(false);
  });
});
